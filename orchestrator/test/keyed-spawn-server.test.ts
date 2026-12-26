import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import plugin from "../server.ts";
import { Engine } from "../core/engine.ts";
import { checkBaseBranch } from "../host.ts";
import { registerSettingDescriptors } from "@get-bb/plugin-sdk/internal/host-policy";
import { testScratchDir } from "./scratch.ts";

const SCRATCH = testScratchDir();
mkdirSync(SCRATCH, { recursive: true });
const roots: string[] = [];
const stops: AbortController[] = [];
after(() => {
  for (const s of stops) s.abort();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

type Tool = { name: string; parameters: { parse(v: unknown): unknown }; execute(p: unknown, ctx: { threadId: string }): Promise<{ content: { text: string }[]; isError?: boolean }> };
type Step = "ok" | "500" | "lost" | "400";
const httpError = (status: number, code: string) => Object.assign(new Error(`${status} ${code}`), { status, code, body: { code } });
const ports = { now: Date.now, deliver: async () => ({ delivery: "sent" as const }), mirror: () => {}, changed: () => {}, log: () => {} };

/**
 * bb with or without the create-idempotency capability, shared across plugin boots (a restart is a new boot on the same
 * database and the same bb). A keyed create emits thread.created at insert, as bb does, before it answers.
 */
function bbCore() {
  const root = mkdtempSync(join(SCRATCH, "keyed-server-"));
  roots.push(root);
  const projects = join(root, "projects");
  const repo = join(root, "repo");
  mkdirSync(projects, { recursive: true });
  mkdirSync(repo);
  const db = Object.assign(new DatabaseSync(join(root, "data.db")), { name: join(root, "data.db") });
  const state = {
    keyed: true,
    script: [] as Step[],
    spawns: [] as Record<string, any>[],
    threads: new Map<string, Record<string, any>>(),
    keys: new Map<string, string>(),
    metadata: [] as Record<string, any>[],
    hang: null as string | null,
    stopped: [] as string[],
    updates: [] as Record<string, any>[],
    envReads: 0,
  };
  return { root, projects, repo, db, state };
}

async function boot(core: ReturnType<typeof bbCore>, settings: Record<string, unknown> = {}) {
  const { root, projects, repo, db, state } = core;
  const tools = new Map<string, Tool>();
  const services = new Map<string, { start(signal: AbortSignal): Promise<void> }>();
  const created: ((e: { thread: unknown }) => Promise<void> | void)[] = [];
  const active: ((e: { thread: unknown }) => Promise<void> | void)[] = [];
  let cli: any;
  const noop: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : noop), apply: () => noop });
  const insert = (a: Record<string, any>) => {
    const id = `T-${state.threads.size + 1}`;
    const t = { id, projectId: a.projectId, environmentId: `env-${id}`, status: "active", archivedAt: null, parentThreadId: a.parentThreadId ?? null, originPluginId: "orchestrator", pluginMetadata: a.pluginMetadata, title: a.title };
    state.threads.set(id, t);
    return t;
  };
  const sdk = {
    system: {
      config: async () => ({ primaryHostId: "host-1" }),
      version: async () => ({ version: "0.49.0", ...(state.keyed ? { capabilities: { threadCreateIdempotency: true } } : {}) }),
    },
    environments: { get: async () => (state.envReads++, { hostId: "host-1", path: repo }) },
    providers: {
      models: async () => ({
        modelLoadError: null,
        permissionCeiling: "full",
        providers: [{ id: "codex", available: true, capabilities: { permissionModes: ["auto", "full"] } }, { id: "claude-code", available: true, capabilities: { permissionModes: ["auto", "full"] } }, { id: "acp-ember", available: true, capabilities: { permissionModes: ["accept-edits", "full"] } }],
        models: [{ id: "gpt-6-astra", model: "gpt-6-astra", isDefault: true, defaultReasoningEffort: "medium", reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "medium" }] }],
      }),
    },
    hosts: {
      list: async () => [{ id: "host-1", type: "persistent", status: "connected", lifecycle: { phase: "active" } }],
      directory: async ({ path }: { path: string }) => ({ directory: realpathSync(path) }),
    },
    projects: {
      list: async () => [{ id: "bbp-1", name: "repo", sources: [{ hostId: "host-1", path: repo }] }],
      get: async () => ({ id: "bbp-1", name: "repo", sources: [{ hostId: "host-1", path: repo }], kind: "standard" }),
      branches: async () => ({ checkout: { kind: "branch" }, defaultWorktreeBaseBranch: "main" }),
    },
    threads: {
      spawn: async (a: Record<string, any>) => {
        state.spawns.push(a);
        const step = state.script.shift() ?? "ok";
        if (step === "500") throw httpError(500, "internal_error");
        if (step === "400") throw httpError(400, "invalid_request");
        const key = a.idempotencyKey as string | undefined;
        if (key && state.keys.has(key)) return state.threads.get(state.keys.get(key)!);
        const t = insert(a);
        if (key) state.keys.set(key, t.id);
        if (state.keyed) for (const h of created) await h({ thread: t });
        for (const h of active) await h({ thread: t });
        if (step === "lost") throw new Error("socket hang up");
        return t;
      },
      experimental_getByIdempotencyKey: async ({ idempotencyKey }: { idempotencyKey: string }) => {
        const id = state.keys.get(idempotencyKey);
        if (!id) throw httpError(404, "thread_not_found");
        return state.threads.get(id);
      },
      send: async () => ({ delivery: "sent" }),
      stop: async ({ threadId }: { threadId: string }) => void state.stopped.push(threadId),
      defaultExecutionOptions: async () => ({ permissionMode: "full" }),
      queuedMessages: { list: async () => [] },
      updatePluginMetadata: async (p: Record<string, any>) => {
        if (state.hang === "metadata") return new Promise(() => {});
        state.metadata.push(p);
        return {};
      },
      update: async (u: Record<string, any>) => (state.updates.push(u), {}),
      get: async ({ threadId }: { threadId: string }) => state.threads.get(threadId) ?? { id: threadId, projectId: "bbp-1", environmentId: "env-lead", status: "idle", archivedAt: null, parentThreadId: null },
      list: async () => [],
    },
  };
  const bb: any = new Proxy(
    {},
    {
      get(_t, k) {
        if (k === "pluginId") return "orchestrator";
        if (k === "settings")
          return {
            define: (schema: Record<string, { default: unknown }>) => {
              registerSettingDescriptors({}, schema);
              const v: any = Object.fromEntries(Object.entries(schema).map(([key, d]) => [key, d.default]));
              Object.assign(v, { batchInbox: false, stateDir: join(root, "state"), projectsDir: projects, projectRecord: "record.json", memoryConfig: "", diskPath: root, ownerName: "", threadProvider: "codex", threadModel: "gpt-6-astra", ...settings });
              return { get: async () => v, onChange: () => {} };
            },
          };
        if (k === "storage") return { database: () => db, kv: noop };
        if (k === "agents") return new Proxy({ registerTool: (t: Tool) => tools.set(t.name, t) }, { get: (a: any, n) => a[n] ?? noop });
        if (k === "cli") return { register: (c: any) => { cli = c.run; } };
        if (k === "events") return { on: (name: string, h: any) => { if (name === "thread.created") created.push(h); if (name === "thread.active") active.push(h); } };
        if (k === "hosts") return { experimental_client: () => ({ call: (m: string, input: Parameters<typeof checkBaseBranch>[0]) => (m === "repo.checkBaseBranch" ? checkBaseBranch(input) : noop) }) };
        if (k === "sdk") return new Proxy(sdk, { get: (s: any, n) => s[n] ?? noop });
        if (k === "background") return { service: (name: string, s: any) => services.set(name, s) };
        if (k === "log") return { info: () => {}, warn: () => {}, error: () => {} };
        return noop;
      },
    },
  );
  await plugin(bb);
  const engine = new Engine(db as never, ports, { batchInbox: false });
  const call = async (name: string, raw: unknown, threadId: string) => {
    const t = tools.get(name)!;
    const r = await t.execute(t.parameters.parse(raw), { threadId });
    return { ok: !r.isError, text: r.content[0]!.text };
  };
  /** The plugin's start-time pass over pending intents. */
  const resume = async () => {
    const stop = new AbortController();
    stops.push(stop);
    void services.get("spawn-intents")!.start(stop.signal);
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  };
  /** The plugin stopping, as bb stops it before a restart: its service's signal aborts. */
  const down = async () => {
    const stop = new AbortController();
    void services.get("spawn-intents")!.start(stop.signal);
    stop.abort();
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  return { engine, call, resume, down, cli: (args: string[]) => cli(args, { threadId: null, cwd: root }) };
}

function approvedPlan(engine: Engine, threads = 1) {
  const cos = engine.agentByAddress("cos") ?? engine.register("T-cos", "cos", null);
  const lead = engine.agentByAddress("lead:alpha") ?? engine.register("T-lead", "lead", "alpha");
  const d = engine.ask(lead, { title: "Plan", question: "Start?", options: [{ label: "Go" }, { label: "Wait" }], kind: "plan", threads });
  engine.triageAskPerson(cos, d.id, { question: "Start?", options: [{ label: "Go" }, { label: "Wait" }], allowText: true });
  engine.personAnswer(d.id, engine.needsYou().cards.find((c) => c.id === d.id)!.rev, "1", null, "desktop");
  return { lead, plan: d.id };
}
const slots = (core: ReturnType<typeof bbCore>, plan: string) => (core.db.prepare(`SELECT thread_id FROM spawns WHERE plan_id = ?`).all(plan) as { thread_id: string }[]).map((r) => ({ ...r }));
const workers = (engine: Engine) => engine.agents().filter((a) => a.role === "thread").map((a) => [a.address, a.threadId]);
const KEY = (address: string) => new RegExp(`^orch:${address.replace(/[:]/g, "\\:")}:[0-9a-f-]{36}$`);

test("on a capable core a plan start sends a key, takes the role number it reserved, and isn't taken by the auto-register", async () => {
  const core = bbCore();
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine);
  const r = await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId);
  assert.ok(r.ok, r.text);
  assert.match(r.text, /^Started thread:alpha:1 \(T-1/);
  assert.match(core.state.spawns[0]!.idempotencyKey, KEY("thread:alpha:1"));
  assert.deepEqual(workers(s.engine), [["thread:alpha:1", "T-1"]]);
  assert.deepEqual(slots(core, plan), [{ thread_id: "T-1" }]);
});

test("without the capability no create carries a key, and a failed create is not retried", async () => {
  const core = bbCore();
  core.state.keyed = false;
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine, 2);
  assert.ok((await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId)).ok);
  core.state.script = ["500"];
  const r = await s.call("orch_spawn_thread", { plan, title: "Second", prompt: "Do it." }, lead.threadId);
  assert.equal(r.ok, false);
  assert.equal(core.state.spawns.length, 2);
  for (const sp of core.state.spawns) assert.equal("idempotencyKey" in sp, false);
  assert.deepEqual(slots(core, plan), [{ thread_id: "T-1" }]);
});

test("every create site sends a key on a capable core: plan, CLI, lead start and handoff", async () => {
  const core = bbCore();
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine);
  assert.ok((await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId)).ok);
  const file = join(core.root, "prompt.md");
  writeFileSync(file, "Test");
  const cli = await s.cli(["spawn", "thread", "alpha", "--project-id", "bbp-1", "--prompt-file", file]);
  assert.equal(cli.exitCode ?? 0, 0, cli.stderr);
  mkdirSync(join(core.projects, "beta"));
  writeFileSync(join(core.projects, "beta", "PROJECT.md"), `# beta\n\n## Goal\nTest.\n\n## Repos\n- \`${core.repo}\`, base \`dev\`: the repo.\n`);
  writeFileSync(join(core.projects, "beta", "record.json"), JSON.stringify({ slug: "beta", archived_at: null }));
  const started = await s.call("orch_start_lead", { slug: "beta" }, "T-cos");
  assert.ok(started.ok, started.text);
  writeFileSync(join(core.repo, "handoff-2026-12-09.md"), "# handoff\n");
  const handed = await s.call("orch_handoff", { to: "thread:alpha:1", file: "handoff-2026-12-09.md", provider: "codex" }, lead.threadId);
  assert.ok(handed.ok, handed.text);
  const keys = core.state.spawns.map((sp) => sp.idempotencyKey as string);
  assert.match(keys[0]!, KEY("thread:alpha:1"));
  assert.match(keys[1]!, KEY("thread:alpha:2"));
  assert.match(keys[2]!, KEY("lead:beta"));
  assert.match(keys[3]!, KEY("thread:alpha:1"));
  assert.equal(new Set(keys).size, 4);
  assert.equal(s.engine.agentByAddress("thread:alpha:1")!.threadId, "T-4", "the successor holds the address");
});

test("a handoff takes a profile, so a thread can move to an ACP provider such as Ember", async () => {
  const core = bbCore();
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine);
  assert.ok((await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId)).ok);
  assert.ok((await s.call("orch_profiles", { action: "set_profile", name: "ember", provider: "acp-ember", model: "gpt-6-astra" }, "T-cos")).ok);
  writeFileSync(join(core.repo, "handoff-2026-12-10.md"), "# handoff\n");
  const handed = await s.call("orch_handoff", { to: "thread:alpha:1", file: "handoff-2026-12-10.md", profile: "ember" }, lead.threadId);
  assert.ok(handed.ok, handed.text);
  const last = core.state.spawns.at(-1)!;
  assert.equal(last.providerId, "acp-ember");
  assert.equal(last.model, "gpt-6-astra");
  assert.match(handed.text, /on acp-ember/);
  assert.match(last.prompt as string, /bb thread tell T-lead/);
  const neither = await s.call("orch_handoff", { to: "thread:alpha:1", file: "handoff-2026-12-10.md" }, lead.threadId);
  assert.equal(neither.ok, false, "a handoff needs a provider or a profile");
});

test("a thread spawned on an ACP provider is told to ask its lead with bb thread tell, and stays on stuck notifications", async () => {
  const core = bbCore();
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine, 2);
  assert.ok((await s.call("orch_profiles", { action: "set_profile", name: "ember", provider: "acp-ember", model: "gpt-6-astra" }, "T-cos")).ok);
  const r = await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it.", profile: "ember" }, lead.threadId);
  assert.ok(r.ok, r.text);
  const sp = core.state.spawns.at(-1)!;
  assert.equal(sp.providerId, "acp-ember");
  assert.equal(sp.parentNotifications, "stuck");
  assert.match(sp.prompt as string, /under 400 characters/);
  assert.match(sp.prompt as string, /^Do it\./);
  assert.match(sp.prompt as string, new RegExp(`bb thread tell ${lead.threadId}`));
  const plain = await s.call("orch_spawn_thread", { plan, title: "Second", prompt: "Do it." }, lead.threadId);
  assert.ok(plain.ok, plain.text);
  assert.doesNotMatch(core.state.spawns.at(-1)!.prompt as string, /bb thread tell/);
});

test("a lost create reply answers pending; a restart replays the same key and body, and one thread holds the role", async () => {
  const core = bbCore();
  core.state.script = ["lost"];
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine);
  const r = await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId);
  assert.ok(r.ok, r.text);
  assert.match(r.text, /The start of thread:alpha:1 is pending/);
  assert.equal(s.engine.agentByAddress("thread:alpha:1"), null);
  const again = await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId);
  assert.equal(again.ok, false, "a pending intent holds the plan's only slot");
  await s.down();
  const after = await boot(core);
  await after.resume();
  assert.equal(core.state.spawns.length, 2);
  assert.equal(core.state.spawns[1]!.idempotencyKey, core.state.spawns[0]!.idempotencyKey);
  assert.deepEqual(core.state.spawns[1], core.state.spawns[0]);
  assert.equal(core.state.threads.size, 1);
  assert.deepEqual(workers(after.engine), [["thread:alpha:1", "T-1"]]);
  assert.deepEqual(slots(core, plan), [{ thread_id: "T-1" }]);
});

test("killed after bb's 201 while registering: a restart ends with one thread and one role", async () => {
  const core = bbCore();
  core.state.hang = "metadata";
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine);
  void s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId);
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  assert.equal(core.state.threads.size, 1);
  core.state.hang = null;
  await s.down();
  const after = await boot(core);
  await after.resume();
  assert.equal(core.state.threads.size, 1);
  assert.deepEqual(workers(after.engine), [["thread:alpha:1", "T-1"]]);
  assert.equal(after.engine.pendingIntents().length, 0);
  assert.ok(core.state.metadata.some((m) => m.threadId === "T-1" && m.set.address === "thread:alpha:1"));
});

test("a 4xx rolls the start back in full: no role, the slot free, and the plan starts one on retry", async () => {
  const core = bbCore();
  core.state.script = ["400"];
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine);
  const r = await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId);
  assert.equal(r.ok, false);
  assert.match(r.text, /bb refused the start: 400 invalid_request/);
  assert.deepEqual(slots(core, plan), []);
  assert.deepEqual(workers(s.engine), []);
  const retry = await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId);
  assert.ok(retry.ok, retry.text);
  assert.equal(core.state.threads.size, 1);
  assert.equal(slots(core, plan).length, 1);
});

test("a pending intent on a core that lost the capability is held: no replay, no read, one notice to its lead naming it and its age", async () => {
  const core = bbCore();
  core.state.script = ["500"];
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine);
  assert.match((await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId)).text, /pending/);
  core.state.keyed = false;
  await s.down();
  const after = await boot(core);
  await after.resume();
  await after.resume();
  assert.equal(core.state.spawns.length, 1, "never replayed without the capability");
  const notes = after.engine.items(1000).filter((i) => i.recipient === "lead:alpha" && /is held/.test(i.body));
  assert.equal(notes.length, 1);
  assert.match(notes[0]!.body, /The start of thread:alpha:1 \(0 min old\) is held/);
  assert.match(notes[0]!.body, /orch_resolve\(to="thread:alpha:1"\)/);
  assert.equal(after.engine.pendingIntents().length, 1);
  assert.equal(slots(core, plan).length, 1);
});

test("orch_resolve on a held start releases its slot, closes it as abandoned and says what stray thread to look for", async () => {
  const core = bbCore();
  core.state.script = ["500"];
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine);
  await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId);
  const pendingOnKeyed = await s.call("orch_resolve", { to: "thread:alpha:1" }, lead.threadId);
  assert.equal(pendingOnKeyed.ok, false);
  assert.match(pendingOnKeyed.text, /still pending; it settles on its own/);
  core.state.keyed = false;
  await s.down();
  const after = await boot(core);
  const r = await after.call("orch_resolve", { to: "thread:alpha:1" }, lead.threadId);
  assert.ok(r.ok, r.text);
  assert.match(r.text, /Resolved thread:alpha:1 .*Its plan slot is free\. Check bb for a stray thread created around \S+ with plugin metadata \{"role":"thread","project":"alpha","plan":"d-[^"]+"\}/);
  assert.deepEqual(slots(core, plan), []);
  assert.equal(after.engine.pendingIntents().length, 0);
  assert.equal((core.db.prepare(`SELECT state FROM spawn_intents`).get() as { state: string }).state, "abandoned");
  assert.ok((await after.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId)).ok, "the plan starts one again");
  assert.equal(core.state.spawns.length, 2);
});

test("a thread bb reports active before its create answers is left running and takes that status with its role", async () => {
  const core = bbCore();
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine);
  assert.ok((await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId)).ok);
  assert.deepEqual(core.state.stopped, []);
  assert.equal(s.engine.agentByAddress("thread:alpha:1")!.status, "active");
});

test("a held start no lead asked for is told to the CoS, and the CLI settles it by hand", async () => {
  const core = bbCore();
  const s = await boot(core);
  s.engine.register("T-cos", "cos", null);
  mkdirSync(join(core.projects, "beta"));
  writeFileSync(join(core.projects, "beta", "PROJECT.md"), `# beta\n\n## Goal\nTest.\n\n## Repos\n- \`${core.repo}\`, base \`dev\`: the repo.\n`);
  writeFileSync(join(core.projects, "beta", "record.json"), JSON.stringify({ slug: "beta", archived_at: null }));
  core.state.script = ["500"];
  assert.match((await s.call("orch_start_lead", { slug: "beta" }, "T-cos")).text, /lead:beta's start is pending/);
  await s.down();
  core.state.keyed = false;
  const after = await boot(core);
  await after.resume();
  const note = after.engine.items(1000).find((i) => i.recipient === "cos" && /is held/.test(i.body));
  assert.match(note!.body, /The start of lead:beta .*`bb orchestrator intent abandon lead:beta` frees it/);
  assert.equal((await after.call("orch_start_lead", { slug: "beta" }, "T-cos")).ok, false, "a held start still blocks its address");
  const r = await after.cli(["intent", "abandon", "lead:beta"]);
  assert.match(r.stdout, /Resolved lead:beta/);
  assert.ok((await after.call("orch_start_lead", { slug: "beta" }, "T-cos")).ok);
  assert.equal(core.state.spawns.length, 2);
});

test("on a capable core a plan past its count is refused before bb is touched, as without the capability", async () => {
  const core = bbCore();
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine);
  assert.ok((await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId)).ok);
  const reads = core.state.envReads;
  const r = await s.call("orch_spawn_thread", { plan, title: "Second", prompt: "Do it." }, lead.threadId);
  assert.equal(r.ok, false);
  assert.match(r.text, /allows 1 thread\(s\); all started/);
  assert.equal(core.state.envReads, reads, "no bb call before the refusal");
  assert.equal(core.state.spawns.length, 1);
});

test("on a capable core the CLI won't abandon a pending start: the runner settles it, and its slot stays held", async () => {
  const core = bbCore();
  core.state.script = ["500"];
  const s = await boot(core);
  const { lead, plan } = approvedPlan(s.engine);
  await s.call("orch_spawn_thread", { plan, title: "Worker", prompt: "Do it." }, lead.threadId);
  const r = await s.cli(["intent", "abandon", "thread:alpha:1"]);
  assert.notEqual(r.exitCode ?? 0, 0);
  assert.match(r.stderr, /settles on its own/);
  assert.equal(s.engine.pendingIntents().length, 1);
  assert.equal(slots(core, plan).length, 1);
  await s.down();
});
