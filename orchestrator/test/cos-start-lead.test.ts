import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, mock, test } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import plugin from "../server.ts";
import { Engine, type DeliverResult } from "../core/engine.ts";
import { EngineError } from "../core/model.ts";
import { liveProjects } from "../core/memory.ts";
import { newProject, type NewProjectPorts, writeAutocompactSetting } from "../core/new-project.ts";
import { primaryRepo } from "../core/start.ts";
import { WRITES } from "../contract.ts";
import { checkBaseBranch } from "../host.ts";
import { registerSettingDescriptors } from "@get-bb/plugin-sdk/internal/host-policy";
import { z } from "zod";
import { testScratchDir } from "./scratch.ts";

// Scratch space inside the worktree (git-ignored): never the system temp folder, never a real projects folder.
const SCRATCH = testScratchDir();
mkdirSync(SCRATCH, { recursive: true });
const roots: string[] = [];
const scratch = (name: string) => {
  const d = mkdtempSync(join(SCRATCH, `${name}-`));
  roots.push(d);
  return d;
};
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const RECORD = "record.json";
const ports = { now: () => Date.parse("2026-11-16T10:00:00Z"), deliver: async (): Promise<DeliverResult> => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} };

function projectFolder(root: string, slug: string, repo: string | null, base = "dev"): void {
  mkdirSync(join(root, slug), { recursive: true });
  writeFileSync(join(root, slug, "PROJECT.md"), `# ${slug}\n\n## Goal\nTest.\n\n${repo ? `## Repos\n- \`${repo}\`, base \`${base}\`: the repo.\n` : "## Scope\nNo repo yet.\n"}`);
  writeFileSync(join(root, slug, RECORD), JSON.stringify({ slug, archived_at: null }));
}

type Tool = { name: string; parameters: { parse(v: unknown): unknown }; execute(p: unknown, ctx: { threadId: string }): Promise<{ content: { text: string }[]; isError?: boolean }> };
type Route = (c: unknown) => Promise<Response>;

async function server(settings: Record<string, unknown> = {}, hasCatalogDefault = true) {
  const root = scratch("server");
  const projects = join(root, "projects");
  const repo = join(root, "repo");
  mkdirSync(projects, { recursive: true });
  mkdirSync(repo);
  const db = Object.assign(new DatabaseSync(join(root, "data.db")), { name: join(root, "data.db") });
  const tools = new Map<string, Tool>();
  const routes = new Map<string, Route>();
  const spawns: Record<string, any>[] = [];
  const sends: Record<string, any>[] = [];
  const catalogTargets: unknown[] = [];
  const permissionLookups: string[] = [];
  const projectsInBb = [{ id: "bbp-1", name: "repo", sources: [{ hostId: "host-1", path: repo }] }];
  const hostsInBb = ["host-1"];
  const permissions = { machine: new Map<string, string>(), provider: ["accept-edits", "auto", "full"], parent: new Map<string, string>() };
  const environmentHosts = new Map<string, string>();
  let cli: any;
  let instructions: (c: { threadId: string }) => string | null = () => null;
  const threadRows = new Map<string, any>();
  const metadata: any[] = [];
  const updates: any[] = [];
  const noop: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : noop), apply: () => noop });
  const sdk = {
    environments: { get: async ({ environmentId }: { environmentId: string }) => ({ hostId: environmentHosts.get(environmentId) ?? "host-1", path: repo }) },
    system: { config: async () => {
      permissionLookups.push("primary host");
      return { primaryHostId: "host-1" };
    } },
    providers: {
      models: async (target: { providerId: string; hostId?: string; environmentId?: string }) => {
        catalogTargets.push(target);
        const { providerId } = target;
        const catalogs: Record<string, string[]> = {
          "claude-code": ["claude-sonnet-5-5", "claude-opus-5-5"],
          codex: ["gpt-test-default", "gpt-6-astra", "unknown-reasoning-model", "low-only-model"],
        };
        return {
          modelLoadError: null,
          get permissionCeiling() {
            permissionLookups.push("machine ceiling");
            return permissions.machine.get(target.hostId ?? environmentHosts.get(target.environmentId ?? "") ?? "host-1") ?? "full";
          },
          providers: Object.keys(catalogs).map((id) => ({ id, available: true, capabilities: { permissionModes: permissions.provider } })),
          models: (catalogs[providerId] ?? []).map((model, i) => ({
            id: model, model, isDefault: hasCatalogDefault && i === 0,
            defaultReasoningEffort: model === "low-only-model" ? "low" : "medium",
            reasoningDiscovery: model === "unknown-reasoning-model" ? "unknown" : "known",
            supportedReasoningEfforts: (model === "low-only-model" ? ["low"] : ["high", "medium"]).map((reasoningEffort) => ({ reasoningEffort })),
          })),
        };
      },
    },
    hosts: {
      list: async () => hostsInBb.map((id) => ({ id, type: "persistent", status: "connected", lifecycle: { phase: "active" } })),
      directory: async ({ hostId, path }: { hostId: string; path: string }) => {
        assert.equal(hostId, "host-1");
        return { directory: realpathSync(path) };
      },
    },
    projects: {
      list: async () => projectsInBb,
      create: async ({ name, source }: { name: string; source: { hostId: string; path: string } }) => {
        const p = { id: `bbp-${projectsInBb.length + 1}`, name, sources: [source] };
        projectsInBb.push(p);
        return p;
      },
      get: async ({ projectId }: { projectId: string }) => ({ ...projectsInBb.find((p) => p.id === projectId)!, kind: "standard" }),
      branches: async () => ({ checkout: { kind: "branch" }, defaultWorktreeBaseBranch: "main" }),
    },
    threads: {
      spawn: async (a: Record<string, any>) => {
        spawns.push(a);
        return { id: `T-${spawns.length}`, environmentId: `env-${spawns.length}` };
      },
      send: async (input: Record<string, any>) => { sends.push(input); return { delivery: "sent" }; },
      stop: async () => {},
      defaultExecutionOptions: async ({ threadId }: { threadId: string }) => {
        permissionLookups.push("thread execution options");
        return { permissionMode: permissions.parent.get(threadId) ?? "full" };
      },
      queuedMessages: { list: async () => [] },
      updatePluginMetadata: async (p: any) => { metadata.push(p); return {}; },
      update: async (u: any) => { updates.push(u); Object.assign(threadRows.get(u.threadId) ?? {}, { parentThreadId: u.parentThreadId, parentNotifications: u.parentNotifications }); return {}; },
      get: async ({ threadId }: { threadId: string }) => threadRows.get(threadId) ?? ({ id: threadId, projectId: "bbp-1", environmentId: "env-lead", status: "idle", archivedAt: null, parentThreadId: null }),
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
              Object.assign(v, { batchInbox: false, stateDir: join(root, "state"), projectsDir: projects, projectRecord: RECORD, memoryConfig: "", diskPath: root, ownerName: "", ...settings });
              return { get: async () => v, onChange: () => {} };
            },
          };
        if (k === "storage") return { database: () => db, kv: noop };
        if (k === "agents") return new Proxy({ registerTool: (t: Tool) => tools.set(t.name, t), contributeInstructions: (f: any) => { instructions = f; } }, { get: (a: any, n) => a[n] ?? noop });
        if (k === "cli") return { register: (c: any) => { cli = c.run; } };
        if (k === "http") return { route: (_m: string, path: string, h: Route) => routes.set(path, h) };
        if (k === "hosts") return { experimental_client: () => ({
          call: (method: string, input: Parameters<typeof checkBaseBranch>[0], { hostId }: { hostId: string }) => {
            if (method !== "repo.checkBaseBranch") return noop;
            assert.equal(hostId, "host-1");
            return checkBaseBranch(input);
          },
        }) };
        if (k === "sdk") return new Proxy(sdk, { get: (s: any, n) => s[n] ?? noop });
        if (k === "background") return { service: () => {} };
        if (k === "log") return { info: () => {}, warn: () => {}, error: () => {} };
        return noop;
      },
    },
  );
  await plugin(bb);
  const engine = new Engine(db as never, ports, { batchInbox: false });
  const post = async (path: string, body: unknown) => {
    const c = {
      req: { url: "http://app.test/x", header: (n: string) => ({ origin: "http://app.test", "sec-fetch-site": "same-origin" })[n.toLowerCase()], json: async () => body },
      json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
    };
    return (await routes.get(path)!(c)).json();
  };
  const button = (slug: string): Promise<{ ok: boolean; result?: { address: string }; error?: { kind: string; message: string } }> => post(WRITES.startLead, { slug });
  const call = async (name: string, raw: unknown, threadId: string) => {
    const t = tools.get(name)!;
    const r = await t.execute(t.parameters.parse(raw), { threadId });
    return { ok: !r.isError, text: r.content[0]!.text };
  };
  return { root, projects, repo, engine, tools, spawns, sends, db, button, call, post, catalogTargets, permissionLookups, projectsInBb, hostsInBb, permissions, environmentHosts, instructions: (threadId: string) => instructions({ threadId }), threadRows, metadata, updates, cli: (args: string[], threadId: string | null = null) => cli(args, { threadId, cwd: root }) };
}

const cosStarted = (e: Engine, address: string) => e.board().find((b) => b.title === `cos started ${address}`);

test("the CoS gets both tools; nobody else can use them", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null);
  s.engine.register("T-lead", "lead", "other");
  projectFolder(s.projects, "alpha", s.repo);
  for (const [tool, args] of [["orch_start_lead", { slug: "alpha" }], ["orch_new_project", { brief: { slug: "beta", title: "B", repo: s.repo, goal: "g" } }]] as const) {
    assert.deepEqual(await s.call(tool, args, "T-lead"), { ok: false, text: "forbidden: CoS only" }, `${tool}: a lead is refused`);
    assert.match((await s.call(tool, args, "T-stranger")).text, /^forbidden: this thread has no orchestrator role/, `${tool}: a thread with no role is refused`);
  }
  assert.equal(s.spawns.length, 0, "nothing started");
  assert.ok(!existsSync(join(s.projects, "beta")), "nothing created");
  // bb turns each tool's parameters into JSON Schema for the agent (io: input); a schema it can't convert fails activation
  for (const name of ["orch_start_lead", "orch_new_project"]) {
    const js = z.toJSONSchema(s.tools.get(name)!.parameters as never, { io: "input" }) as { required?: string[] };
    assert.deepEqual(js.required ?? [], [], `${name}: every parameter is optional, so a stale or partial call reaches the tool's own refusal`);
  }
});

test("orch_start_lead refuses exactly what the Start lead button refuses, with the same reason, before any spawn", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null);
  projectFolder(s.projects, "norepo", null);
  projectFolder(s.projects, "gone", join(s.root, "no-such-repo"));
  projectFolder(s.projects, "held", s.repo);
  s.engine.ensureProject("held", null);
  s.engine.setHold("held", true);
  projectFolder(s.projects, "running", s.repo);
  s.engine.register("T-running", "lead", "running");
  const cases: [string, string, RegExp][] = [
    ["nofolder", "not_found", /nofolder has no project folder/],
    ["norepo", "bad_state", /PROJECT\.md names no repo/],
    ["gone", "bad_state", /repo .*no-such-repo isn't on this machine/],
    ["held", "bad_state", /held is on hold: resume it first/],
    ["running", "conflict", /lead:running is already running/],
    ["Not A Slug", "invalid", /bad project slug/],
  ];
  for (const [slug, kind, why] of cases) {
    const viaButton = await s.button(slug);
    const viaCos = await s.call("orch_start_lead", { slug }, "T-cos");
    assert.equal(viaButton.ok, false, `${slug}: the button refuses`);
    assert.equal(viaButton.error!.kind, kind, `${slug}: the button's refusal kind`);
    assert.match(viaButton.error!.message, why, `${slug}: the button's reason`);
    assert.deepEqual(viaCos, { ok: false, text: viaButton.error!.message }, `${slug}: the CoS gets the button's refusal word for word`);
  }
  assert.equal(s.spawns.length, 0, "no refusal spawned anything");
});

test("a CoS start and an owner start spawn the same lead; only who started it differs, on the board and in the history", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null);
  projectFolder(s.projects, "alpha", s.repo);
  projectFolder(s.projects, "beta", s.repo);

  const r = await s.call("orch_start_lead", { slug: "alpha" }, "T-cos");
  assert.ok(r.ok, r.text);
  assert.match(r.text, /^Started lead:alpha \(T-1\)/);
  const b = await s.button("beta");
  assert.ok(b.ok && b.result!.address === "lead:beta");

  const [cos, person] = s.spawns;
  for (const [sp, slug] of [[cos, "alpha"], [person, "beta"]] as const) {
    assert.deepEqual(sp!.environment, { type: "host", hostId: "host-1", workspace: { type: "unmanaged", path: join(s.projects, slug) } }, `${slug}: runs in its project folder`);
    assert.equal(sp!.projectId, "bbp-1", `${slug}: in the repo's bb project`);
    assert.deepEqual(sp!.pluginMetadata, { role: "lead", project: slug });
    assert.match(sp!.prompt, new RegExp(`worktree of ${s.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\. Base branch: dev\\.`), `${slug}: the lead brief names its repo and base`);
  }
  assert.equal(cos!.prompt.replaceAll("alpha", "X"), person!.prompt.replaceAll("beta", "X"), "the same brief either way");
  assert.equal(cos!.model, person!.model);

  const n = cosStarted(s.engine, "lead:alpha");
  assert.ok(n, "the board shows cos started lead:alpha");
  assert.equal(n!.from, "cos");
  assert.equal(n!.project, "alpha");
  const own = s.engine.board().find((x) => x.title === "Started lead:beta");
  assert.ok(own && own.from === "person", "the button's notice is unchanged");
  assert.ok(!cosStarted(s.engine, "lead:beta"));

  const db = (s.engine as unknown as { db: DatabaseSync }).db;
  const note = (address: string) => (db.prepare(`SELECT note FROM events WHERE kind = 'spawn' AND address = ?`).get(address) as { note: string }).note;
  assert.equal(note("lead:alpha"), "started by cos");
  assert.equal(note("lead:beta"), "started by person");

  assert.deepEqual(await s.call("orch_start_lead", { slug: "alpha" }, "T-cos"), { ok: false, text: `conflict: lead:alpha is already running (unknown, thread T-1)` }, "a second start is refused");
  assert.equal(s.spawns.length, 2);
});

test("a CoS start of an archived project's lead brings the project back, said as the CoS's doing", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null);
  projectFolder(s.projects, "alpha", s.repo);
  s.engine.register("T-old", "lead", "alpha");
  s.engine.archiveProject("alpha");
  assert.ok((await s.call("orch_start_lead", { slug: "alpha" }, "T-cos")).ok);
  const back = s.engine.board().find((x) => x.title === "alpha brought back");
  assert.equal(back?.from, "cos");
});

test("orch_start_lead with no slug says what to give, and stale schemas' JSON-string briefs still create a project", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null);
  assert.deepEqual(await s.call("orch_start_lead", {}, "T-cos"), { ok: false, text: "invalid: give slug: the project to start the lead of" });
  assert.match((await s.call("orch_new_project", {}, "T-cos")).text, /^invalid: give brief/);

  const brief = JSON.stringify({ slug: "gamma", title: "Gamma", repo: s.repo, goal: "Ship gamma.", constraints: JSON.stringify(["No prod changes.", "No /tmp caches."]), priority: "high" });
  const r = await s.call("orch_new_project", { brief }, "T-cos");
  assert.ok(r.ok, r.text);
  assert.match(r.text, /^Created gamma \(priority high\)/);
  assert.match(readFileSync(join(s.projects, "gamma", "PROJECT.md"), "utf8"), /## Limits\n- No prod changes\.\n- No \/tmp caches\./);
  assert.equal(s.engine.project("gamma")?.priority, "high");
  const n = s.engine.board().find((x) => x.title === "cos created project gamma");
  assert.equal(n?.from, "cos");
  assert.equal(s.spawns.length, 0, "creating a project starts no lead");

  const started = await s.call("orch_start_lead", { slug: "gamma" }, "T-cos");
  assert.ok(started.ok, started.text);
  assert.equal(s.spawns[0]!.environment.workspace.path, join(s.projects, "gamma"));
});


function core(over: Partial<NewProjectPorts> = {}) {
  const root = scratch("core");
  const repo = join(root, "repo");
  mkdirSync(repo);
  const engine = new Engine(new DatabaseSync(":memory:") as never, ports, { batchInbox: false });
  const p: NewProjectPorts = { engine, root: join(root, "projects"), record: RECORD, memoryFolder: () => undefined, now: ports.now(), by: "cos", ...over };
  const brief = { slug: "delta", title: "Delta", repo, goal: "Build delta.", base: "main", constraints: ["No prod."], priority: "normal" };
  return { root, repo, engine, p, brief };
}

const refused = (kind: string, why: RegExp) => (e: unknown) => e instanceof EngineError && e.kind === kind && why.test(e.message);

test("newProject writes the folder in the existing projects' shape, the row and one notice", () => {
  const { engine, p, brief, repo } = core();
  const r = newProject(p, { ...brief, repo_url: "https://git.example.com/acme/delta.git" });
  const folder = join(p.root, "delta");
  assert.equal(r.folder, folder);
  assert.deepEqual(readdirSync(folder).sort(), [".claude", "PROJECT.md", "library", "memory", RECORD, "scratch"]);
  const rec = JSON.parse(readFileSync(join(folder, RECORD), "utf8"));
  assert.deepEqual(Object.keys(rec), ["slug", "name", "dir", "repo", "created_at", "archived_at", "on_hold"], "the record's keys, in the real records' order");
  assert.deepEqual(rec, { slug: "delta", name: "Delta", dir: folder, repo: { path: repo, base: "main" }, created_at: "2026-11-16T10:00:00.000Z", archived_at: null, on_hold: null });
  const md = readFileSync(join(folder, "PROJECT.md"), "utf8");
  assert.match(md, /^# Delta \(delta\)\n\n## Goal\nBuild delta\.\n\n## Repos\n/);
  assert.match(md, /Remote: https:\/\/git\.example\.com\/acme\/delta\.git\./);
  assert.match(md, /## Limits\n- No prod\.\n/);
  assert.deepEqual(primaryRepo(md), { path: repo, base: "main" }, "Start lead reads back the repo and base");
  assert.deepEqual(liveProjects(p.root, RECORD), ["delta"], "it shows in Projects with its Start lead button");
  assert.equal(engine.project("delta")?.priority, "normal");
  const notices = engine.board().filter((b) => b.project === "delta");
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.title, "cos created project delta");
  assert.equal(notices[0]!.from, "cos");
});


const SETTINGS = ".claude/settings.local.json";
const modeOf = (f: string) => statSync(f).mode & 0o777;

test("a new project's lead compacts at 50% like every other lead: its folder gets the settings file, 0600", () => {
  const { p, brief } = core();
  newProject(p, brief);
  const file = join(p.root, "delta", SETTINGS);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" } });
  assert.equal(modeOf(file), 0o600, "a settings file is private to its owner");
  assert.deepEqual(readdirSync(join(p.root, "delta", ".claude")), ["settings.local.json"], "no temporary file left behind");
});

test("an existing settings file keeps its permission rules and every other key exactly; only the env key is added", () => {
  // Some folders' files carry permission rules: losing them would make the lead ask for every command again.
  const folder = scratch("settings-perms");
  mkdirSync(join(folder, ".claude"));
  const file = join(folder, SETTINGS);
  const before = { permissions: { allow: ["Bash(npm test:*)", "Read(//srv/**)"], deny: ["Bash(rm -rf:*)"] }, env: { OTHER: "1" }, model: "opus" };
  writeFileSync(file, JSON.stringify(before));
  chmodSync(file, 0o640);
  const warnings: string[] = [];
  writeAutocompactSetting(folder, (m) => warnings.push(m));
  const after = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(after, { ...before, env: { OTHER: "1", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" } });
  assert.equal(modeOf(file), 0o640, "the file keeps its mode");
  assert.deepEqual(warnings, []);
});

test("a different auto-compaction value is replaced with 50, so every lead compacts at the same point", () => {
  const folder = scratch("settings-other");
  mkdirSync(join(folder, ".claude"));
  writeFileSync(join(folder, SETTINGS), JSON.stringify({ env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "30" } }));
  writeAutocompactSetting(folder, () => assert.fail("no warning for a valid file"));
  assert.deepEqual(JSON.parse(readFileSync(join(folder, SETTINGS), "utf8")), { env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" } });
});

test("a settings file that isn't a JSON object is left byte-identical with one warning, and doesn't fail", () => {
  // Rewriting a file we can't read would destroy whatever the owner put there; the project still gets made.
  for (const [i, content] of ["{ not json,", "[1, 2]", "null", JSON.stringify({ env: "x" })].entries()) {
    const folder = scratch(`settings-bad-${i}`);
    mkdirSync(join(folder, ".claude"));
    const file = join(folder, SETTINGS);
    writeFileSync(file, content);
    chmodSync(file, 0o644);
    const warnings: string[] = [];
    assert.doesNotThrow(() => writeAutocompactSetting(folder, (m) => warnings.push(m)));
    assert.equal(readFileSync(file, "utf8"), content, "byte-identical");
    assert.equal(modeOf(file), 0o644);
    assert.equal(warnings.length, 1, "exactly one warning");
    assert.match(warnings[0]!, /settings\.local\.json/);
    assert.deepEqual(readdirSync(join(folder, ".claude")), ["settings.local.json"], "no temporary file left behind");
  }
});

test("a failing settings write (chmod, write or rename) never stops the project: it is created, with one warning", () => {
  // The setting is a convenience: a filesystem that refuses chmod (EPERM, EOPNOTSUPP) must not cost the owner the project.
  for (const op of ["chmodSync", "writeFileSync", "renameSync"] as const) {
    const real = fs[op] as (...a: unknown[]) => unknown;
    mock.method(fs, op, (...a: unknown[]) => {
      if (String(a[0]).includes("settings.local.json")) throw Object.assign(new Error(`${op} refused`), { code: "EPERM" });
      return real(...a);
    });
    syncBuiltinESMExports(); // the core imports node:fs by name
    const warnings: string[] = [];
    const { engine, p, brief } = core({ log: (m) => warnings.push(m) });
    try {
      assert.doesNotThrow(() => newProject(p, brief), op);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    const folder = join(p.root, "delta");
    assert.ok(existsSync(join(folder, "PROJECT.md")), `${op}: the folder is in place`);
    assert.ok(engine.project("delta"), `${op}: the row exists`);
    assert.equal(warnings.length, 1, `${op}: exactly one warning`);
    assert.match(warnings[0]!, new RegExp(`${op} refused`));
    assert.ok(!existsSync(join(folder, SETTINGS)), `${op}: no half-written settings file`);
    assert.deepEqual(readdirSync(join(folder, ".claude")), [], `${op}: no temporary file left behind`);
  }
});

test("a logger that throws on that warning costs only the warning, never the project", () => {
  const { engine, p, brief } = core({ log: () => { throw new Error("log down"); } });
  const real = fs.chmodSync;
  mock.method(fs, "chmodSync", (...a: Parameters<typeof fs.chmodSync>) => {
    if (String(a[0]).includes("settings.local.json")) throw new Error("chmod refused");
    return real(...a);
  });
  syncBuiltinESMExports();
  try {
    assert.doesNotThrow(() => newProject(p, brief));
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.ok(engine.project("delta"));
  assert.ok(existsSync(join(p.root, "delta", "PROJECT.md")));
});

test("newProject refuses an incomplete or malformed brief, naming the field", () => {
  const { p, brief, root } = core();
  writeFileSync(join(root, "a-file"), "");
  const cases: [Record<string, unknown>, string, RegExp][] = [
    [{}, "invalid", /the brief needs slug, title, repo, goal/],
    [{ ...brief, goal: "  " }, "invalid", /the brief needs goal/],
    [{ ...brief, slug: "Bad Slug" }, "invalid", /slug Bad Slug/],
    [{ ...brief, slug: "x".repeat(41) }, "invalid", /at most 40 characters/],
    [{ ...brief, title: "two\nlines" }, "invalid", /title: one line/],
    [{ ...brief, repo: "https://git.example.com/acme/delta.git" }, "invalid", /is a URL: clone it first and pass the local path/],
    [{ ...brief, repo: "git@example.com:acme/delta.git" }, "invalid", /is a URL: clone it first/],
    [{ ...brief, repo: "relative/path" }, "invalid", /absolute path/],
    [{ ...brief, repo: join(root, "no-such-repo") }, "not_found", /no-such-repo doesn't exist on this machine/],
    [{ ...brief, repo: join(root, "a-file") }, "invalid", /isn't a folder/],
    [{ ...brief, repo_url: "not a url" }, "invalid", /repo_url/],
    [{ ...brief, base: "bad branch" }, "invalid", /base: a branch name/],
    [{ ...brief, goal: "Do it.\n## Repos\n- `/elsewhere`" }, "invalid", /goal: no markdown headings/],
    [{ ...brief, constraints: [1, 2] }, "invalid", /constraints: a list/],
    [{ ...brief, constraints: ["fine", "two\n## Repos\n- `/elsewhere`"] }, "invalid", /constraints: a list of one-line strings/],
    [{ ...brief, constraints: "[not json" }, "invalid", /constraints: a list/],
    [{ ...brief, priority: "asap" }, "invalid", /priority is one of urgent, high, normal, low/],
  ];
  for (const [b, kind, why] of cases) assert.throws(() => newProject(p, b), refused(kind, why), JSON.stringify(b).slice(0, 80));
  assert.throws(() => newProject({ ...p, record: "../x.json" }, brief), refused("bad_state", /projectRecord/));
  assert.ok(!existsSync(p.root) || readdirSync(p.root).length === 0, "a refused brief leaves nothing behind");
});

test("newProject never takes a slug that is already used: a folder (even empty), a memory project, or a project row (archived too)", () => {
  const { engine, p, brief, root } = core();
  mkdirSync(join(p.root, "delta"), { recursive: true });
  assert.throws(() => newProject(p, brief), refused("conflict", /delta already exists/), "an empty folder is not overwritten");
  rmSync(join(p.root, "delta"), { recursive: true });

  const mem = join(root, "memory-root", "delta");
  assert.throws(() => newProject({ ...p, memoryFolder: (s) => (s === "delta" ? mem : undefined) }, brief), refused("conflict", /already a memory project/));

  engine.register("T-old", "lead", "delta");
  engine.archiveProject("delta");
  assert.throws(() => newProject(p, brief), refused("conflict", /delta is already a project/), "an archived project keeps its slug");
  assert.deepEqual(readdirSync(p.root), [], "no folder, no temporary folder left behind");
  assert.equal(engine.board().filter((b) => b.title.startsWith("cos created")).length, 0, "no notice for a refusal");
});

test("a second newProject for the same slug is refused and leaves the first untouched", () => {
  const { p, brief } = core();
  newProject(p, brief);
  const before = readFileSync(join(p.root, "delta", "PROJECT.md"), "utf8");
  assert.throws(() => newProject(p, { ...brief, title: "Other", goal: "Other." }), refused("conflict", /already exists/));
  assert.equal(readFileSync(join(p.root, "delta", "PROJECT.md"), "utf8"), before);
});

test("constraints given as lines, and no base, still make a project Start lead can read", () => {
  const { p, brief, repo } = core();
  const { base: _b, ...rest } = brief;
  newProject(p, { ...rest, constraints: "- one\n* two\n\nthree" });
  const md = readFileSync(join(p.root, "delta", "PROJECT.md"), "utf8");
  assert.match(md, /## Limits\n- one\n- two\n- three\n/);
  assert.deepEqual(primaryRepo(md), { path: repo, base: null });
  assert.equal(JSON.parse(readFileSync(join(p.root, "delta", RECORD), "utf8")).repo.base, null);
});


test("batchInbox on: quiet INFO, snapshot ack and non-steering wake", async () => {
  const s = await server({ batchInbox: true });
  s.engine.register("T-cos", "cos", null);
  s.engine.register("T-lead", "lead", "demo");
  s.engine.setStatus("T-lead", "idle");
  assert.equal((await s.call("orch_send", {to:"lead:demo",text:"quiet",severity:"INFO"}, "T-cos")).ok,true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.sends.length,0);
  await s.call("orch_send", {to:"lead:demo",text:"action",ref:"proof-ref",severity:"ACTION"}, "T-cos");
  s.db.prepare("UPDATE inbox_wakes SET due_at=0").run();
  const digest = JSON.parse((await s.call("orch_inbox", {}, "T-lead")).text);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(digest.count,2); assert.match(digest.text,/proof-ref/);
  assert.equal(s.sends.length,1); assert.equal(s.sends[0]!.mode,"queue-if-active");
  assert.equal((await s.call("orch_ack", {through:digest.cursor}, "T-cos")).ok,false);
  assert.equal((await s.call("orch_ack", {through:digest.cursor}, "T-lead")).ok,true);
  assert.equal(JSON.parse((await s.call("orch_inbox", {}, "T-lead")).text).count,0);
  assert.equal((await s.call("orch_inbox", {wakes:true}, "T-lead")).ok,false);
  assert.equal((await s.call("orch_inbox", {wakes:true}, "T-cos")).ok,true);
});

test("by default the server keeps per-message delivery and today's inbox instructions", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null); s.engine.register("T-lead", "lead", "demo");
  await s.call("orch_send",{to:"lead:demo",text:"legacy"},"T-cos");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.sends.length,1); assert.equal(s.sends[0]!.mode,"steer-if-active");
  assert.match((await s.call("orch_inbox",{},"T-lead")).text,/Open items/);
  assert.match(s.instructions("T-lead") ?? "", /^\[orchestrator\] Your current inbox \(as of [^)]+\):\nYou are lead:demo\./, "the same instructions as before batching existed");
  assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM inbox_entries").get() as { n: number }).n, 0, "nothing goes into the batch ledger");
  assert.equal((await s.call("orch_ack", { through: "x" }, "T-lead")).ok, false, "no cursor acks while batching is off");
});

for (const by of ["cos", "person"] as const) {
  test(`${by} starts a Codex lead with the exact configured model and existing gates`, async () => {
    const s = await server({ leadProvider: "codex", leadModel: "gpt-6-astra", leadReasoning: "high" });
    s.engine.register("T-cos", "cos", null);
    projectFolder(s.projects, "alpha", s.repo);
    const start = () => by === "cos" ? s.call("orch_start_lead", { slug: "alpha" }, "T-cos") : s.button("alpha");
    assert.ok((await start()).ok);
    assert.equal(s.spawns[0]!.providerId, "codex");
    assert.equal(s.spawns[0]!.model, "gpt-6-astra");
    assert.equal(s.spawns[0]!.reasoningLevel, "high");
    assert.equal((await start()).ok, false, "a second live lead is still refused");
    assert.equal(s.spawns.length, 1);
  });
}

test("an unavailable configured model does not spawn a fallback lead", async () => {
  const s = await server({ leadProvider: "codex", leadModel: "missing-model" });
  s.engine.register("T-cos", "cos", null);
  projectFolder(s.projects, "alpha", s.repo);
  const result = await s.call("orch_start_lead", { slug: "alpha" }, "T-cos");
  assert.equal(result.ok, false);
  assert.match(result.text, /model missing-model is unavailable/);
  assert.equal(s.spawns.length, 0);
  assert.equal(s.engine.agentByAddress("lead:alpha"), null);
});

test("worker spawn preserves provider, parent and approved-plan count; unavailable model releases reservation", async () => {
  const s = await server();
  const cos = s.engine.register("T-cos", "cos", null);
  const lead = s.engine.register("T-lead", "lead", "alpha");
  const d = s.engine.ask(lead, { title: "Plan", question: "Start one?", options: [{ label: "Go" }, { label: "Wait" }], kind: "plan", threads: 1 });
  const args = { plan: d.id, title: "Worker", prompt: "Test", provider: "codex", model: "gpt-6-astra" };
  assert.equal((await s.call("orch_spawn_thread", args, lead.threadId)).ok, false);
  assert.equal(s.spawns.length, 0);
  s.engine.triageAskPerson(cos, d.id, { question: "Start?", options: [{ label: "Go" }, { label: "Wait" }], allowText: true });
  s.engine.personAnswer(d.id, s.engine.needsYou().cards[0]!.rev, "1", null, "desktop");
  assert.equal((await s.call("orch_spawn_thread", { ...args, model: "missing" }, lead.threadId)).ok, false);
  assert.equal(s.spawns.length, 0);
  const result = await s.call("orch_spawn_thread", args, lead.threadId);
  assert.ok(result.ok, result.text);
  assert.equal(s.spawns[0]!.providerId, "codex");
  assert.equal(s.spawns[0]!.model, "gpt-6-astra");
  assert.equal(s.spawns[0]!.parentThreadId, lead.threadId);
  assert.equal(s.spawns[0]!.environment.workspace.type, "managed-worktree");
  assert.equal((await s.call("orch_spawn_thread", args, lead.threadId)).ok, false);
  assert.equal(s.spawns.length, 1);
});

const workerDefaults = { threadProvider: "codex", threadModel: "gpt-6-astra", threadReasoning: "high" };

async function workerSpawn(settings?: Record<string, unknown>, hasCatalogDefault?: boolean) {
  const s = await server(settings, hasCatalogDefault);
  const cos = s.engine.register("T-cos", "cos", null);
  const lead = s.engine.register("T-lead", "lead", "alpha");
  const plan = s.engine.ask(lead, { title: "Plan", question: "Start one?", options: [{ label: "Go" }, { label: "Wait" }], kind: "plan", threads: 1 });
  s.engine.triageAskPerson(cos, plan.id, { question: "Start?", options: [{ label: "Go" }, { label: "Wait" }], allowText: true });
  s.engine.personAnswer(plan.id, s.engine.needsYou().cards[0]!.rev, "1", null, "desktop");
  return {
    ...s,
    spawn: (choice = {}) => s.call("orch_spawn_thread", { plan: plan.id, title: "Worker", prompt: "Test", ...choice }, lead.threadId),
  };
}

function workerRepo(path: string) {
  execFileSync("git", ["init", "-q", "-b", "main", path]);
  execFileSync("git", ["-C", path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "Fixture"]);
  return path;
}

test("empty thread settings preserve the default spawn even without a catalog default", async () => {
  const { spawn, spawns, permissionLookups } = await workerSpawn({}, false);
  const result = await spawn();
  assert.ok(result.ok, result.text);
  assert.equal(spawns[0]!.providerId, "claude-code");
  assert.equal(spawns[0]!.model, undefined);
  assert.equal(spawns[0]!.reasoningLevel, undefined);
  assert.equal(spawns[0]!.projectId, "bbp-1");
  assert.equal("permissionMode" in spawns[0]!, false);
  assert.deepEqual(permissionLookups, []);
});

test("a listed repo selects the matching BB project and keeps the worker under its orchestrator lead", async () => {
  const s = await workerSpawn();
  const second = workerRepo(join(s.root, "secondary"));
  execFileSync("git", ["-C", second, "branch", "topic"]);
  projectFolder(s.projects, "alpha", s.repo);
  const md = join(s.projects, "alpha", "PROJECT.md");
  writeFileSync(md, readFileSync(md, "utf8") + `- \`${second}/\`, base \`main\`: secondary.\n`);

  for (const repo of ["secondary", join(s.root, "unlisted")]) {
    const refused = await s.spawn({ repo });
    assert.equal(refused.ok, false);
    assert.ok(refused.text.includes("Allowed repos:"), refused.text);
    assert.ok(refused.text.includes(s.repo) && refused.text.includes(second), refused.text);
  }
  assert.equal(s.spawns.length, 0);
  assert.equal(s.projectsInBb.length, 1);

  const badModel = await s.spawn({ repo: second, model: "unavailable" });
  assert.match(badModel.text, /model unavailable is unavailable/);
  assert.equal(s.projectsInBb.length, 1);

  const result = await s.spawn({ repo: `${second}/../secondary/.`, base_branch: "topic" });
  assert.ok(result.ok, result.text);
  assert.deepEqual(s.projectsInBb[1]?.sources.map(({ hostId, path }) => ({ hostId, path })), [{ hostId: "host-1", path: second }]);
  assert.equal(s.spawns[0]!.projectId, "bbp-2");
  assert.deepEqual(s.catalogTargets.at(-1), { hostId: "host-1", providerId: "claude-code", preferCached: false });
  assert.deepEqual(s.spawns[0]!.environment.workspace, { type: "managed-worktree", baseBranch: { kind: "named", name: "topic" } });
  assert.equal(s.spawns[0]!.parentThreadId, "T-lead");
  assert.equal(s.engine.project("alpha")?.bbProjectId, "bbp-1");

  const worker = s.engine.agentByThread("T-1");
  assert.equal(worker?.project, "alpha");
  s.threadRows.set("T-1", { id: "T-1", projectId: "bbp-2", status: "active" });
  const preview = await s.post(WRITES.archiveProject, { slug: "alpha", force: false });
  assert.equal(preview.ok, true);
  assert.ok(preview.result.inFlight.some((line: string) => line.includes(worker!.address)));
  assert.equal(s.engine.project("alpha")?.archivedAt, null);
});

test("an invalid or missing base branch refuses the worker before creating its BB project", async () => {
  const s = await workerSpawn();
  const second = workerRepo(join(s.root, "secondary"));
  projectFolder(s.projects, "alpha", second);
  for (const [base_branch, error] of [["bad branch", /invalid base branch/], ["missing", /does not exist/]] as const) {
    const result = await s.spawn({ repo: second, base_branch });
    assert.equal(result.ok, false);
    assert.match(result.text, error);
    assert.equal(s.projectsInBb.length, 1);
    assert.equal(s.spawns.length, 0);
  }
  const valid = await s.spawn({ repo: second, base_branch: "main" });
  assert.ok(valid.ok, valid.text);
  assert.equal(s.projectsInBb.length, 2);
  assert.equal(s.spawns.length, 1);
});

test("a listed repo in a BB project on another machine is refused", async () => {
  const s = await workerSpawn();
  const second = join(s.root, "secondary");
  mkdirSync(second);
  projectFolder(s.projects, "alpha", second);
  s.projectsInBb.push({ id: "bbp-2", name: "secondary", sources: [{ hostId: "host-2", path: second }] });
  const result = await s.spawn({ repo: second });
  assert.equal(result.ok, false);
  assert.match(result.text, /different machine from the lead/);
  assert.equal(s.spawns.length, 0);
  assert.equal(s.catalogTargets.length, 0);
});

test("two projects with the same checkout path select the project on the lead's machine", async () => {
  const s = await workerSpawn();
  const second = join(s.root, "secondary");
  mkdirSync(second);
  projectFolder(s.projects, "alpha", second);
  s.projectsInBb.push(
    { id: "bbp-2", name: "secondary-other-host", sources: [{ hostId: "host-2", path: second }] },
    { id: "bbp-3", name: "secondary", sources: [{ hostId: "host-1", path: `${second}/.` }] },
  );
  const result = await s.spawn({ repo: second });
  assert.ok(result.ok, result.text);
  assert.equal(s.projectsInBb.length, 3);
  assert.equal(s.spawns[0]!.projectId, "bbp-3");
  assert.deepEqual(s.catalogTargets, [{ hostId: "host-1", projectId: "bbp-3", providerId: "claude-code", preferCached: false }]);
});

test("a listed symlink cannot choose an unlisted checkout", async () => {
  const s = await workerSpawn();
  const alias = join(s.root, "alias");
  const elsewhere = join(s.root, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, alias);
  projectFolder(s.projects, "alpha", alias);
  const result = await s.spawn({ repo: alias });
  assert.equal(result.ok, false);
  assert.ok(result.text.includes("Allowed repos:") && result.text.includes(alias), result.text);
  assert.equal(s.projectsInBb.length, 1);
  assert.equal(s.spawns.length, 0);
});

for (const [name, settings, args, expected] of [
  ["all omitted", workerDefaults, {}, ["codex", "gpt-6-astra", "high"]],
  ["model override", workerDefaults, { model: "low-only-model" }, ["codex", "low-only-model", "low"]],
  ["model override with no settings", {}, { provider: "codex", model: "low-only-model" }, ["codex", "low-only-model", undefined]],
  ["reasoning with an explicit model and an empty model setting", { threadProvider: "codex", threadReasoning: "high" }, { model: "gpt-test-default" }, ["codex", "gpt-test-default", "high"]],
  ["unsupported configured reasoning", { ...workerDefaults, threadReasoning: "max" }, {}, ["codex", "gpt-6-astra", "medium"]],
  ["invalid configured reasoning", { ...workerDefaults, threadReasoning: "typo" }, {}, ["codex", "gpt-6-astra", "medium"]],
  ["unknown reasoning support", { ...workerDefaults, threadModel: "unknown-reasoning-model" }, {}, ["codex", "unknown-reasoning-model", "medium"]],
  ["explicit matching model", workerDefaults, { model: "gpt-6-astra" }, ["codex", "gpt-6-astra", "high"]],
  ["explicit model and reasoning", workerDefaults, { model: "low-only-model", reasoning: "low" }, ["codex", "low-only-model", "low"]],
  ["reasoning override", workerDefaults, { reasoning: "medium" }, ["codex", "gpt-6-astra", "medium"]],
  ["provider override", workerDefaults, { provider: "claude-code" }, ["claude-code", "claude-sonnet-5-5", undefined]],
  ["provider and model override", workerDefaults, { provider: "claude-code", model: "claude-opus-5-5" }, ["claude-code", "claude-opus-5-5", "medium"]],
  ["legacy provider", { threadModel: "claude-opus-5-5", threadReasoning: "high" }, {}, ["claude-code", "claude-opus-5-5", "high"]],
  ["override of legacy provider", { threadModel: "claude-opus-5-5", threadReasoning: "high" }, { provider: "codex" }, ["codex", "gpt-test-default", undefined]],
] as const) {
  test(`worker selection applies matching defaults with ${name}`, async () => {
    const { spawn, spawns } = await workerSpawn(settings);
    const result = await spawn(args);
    assert.ok(result.ok, result.text);
    const { providerId, model, reasoningLevel } = spawns[0]!;
    assert.deepEqual([providerId, model, reasoningLevel], expected);
  });
}

for (const [settings, error] of [
  [{ ...workerDefaults, threadProvider: "missing-provider" }, /provider missing-provider is unavailable/],
  [{ ...workerDefaults, threadModel: "missing-model" }, /model missing-model is unavailable/],
  [{ threadProvider: "claude-code" }, /no default model for claude-code/],
] as const) {
  test(`a configured worker selection is refused on catalog error ${error}`, async () => {
    const { spawn, spawns } = await workerSpawn(settings, false);
    const result = await spawn();
    assert.equal(result.ok, false);
    assert.match(result.text, error);
    assert.equal(spawns.length, 0);
  });
}

test("CLI spawn applies thread settings only to workers", async () => {
  const s = await server(workerDefaults);
  const file = join(s.root, "prompt.md");
  writeFileSync(file, "Test");
  const args = ["alpha", "--project-id", "bbp-1", "--prompt-file", file];
  for (const [role, flags, expected] of [
    ["thread", [], ["codex", "gpt-6-astra", "high"]],
    ["thread", ["--provider", "claude-code"], ["claude-code", "claude-sonnet-5-5", undefined]],
    ["lead", [], ["claude-code", "claude-sonnet-5-5", undefined]],
    ["steward", ["--provider", "codex", "--model", "gpt-6-astra"], ["codex", "gpt-6-astra", undefined]],
  ] as const) {
    const result = await s.cli(["spawn", role, ...args, ...flags]);
    assert.equal(result.exitCode ?? 0, 0, result.stderr);
    const { providerId, model, reasoningLevel } = s.spawns.at(-1)!;
    assert.deepEqual([providerId, model, reasoningLevel], expected);
    assert.deepEqual(s.spawns.at(-1)!.environment, { type: "project-default" });
    assert.equal("permissionMode" in s.spawns.at(-1)!, false);
  }
  assert.deepEqual(s.permissionLookups, []);
});

test("handoff fills missing fields only for its matching explicit provider", async () => {
  for (const [provider, expected] of [
    ["codex", ["codex", "gpt-6-astra", "high"]],
    ["claude-code", ["claude-code", "claude-sonnet-5-5", undefined]],
  ] as const) {
    const s = await server(workerDefaults);
    const lead = s.engine.register("T-lead", "lead", "alpha");
    const old = s.engine.register("T-worker", "thread", "alpha", lead.threadId);
    const file = "handoff-test.md";
    writeFileSync(join(s.repo, file), "Test");
    const result = await s.call("orch_handoff", { to: old.address, file, provider }, lead.threadId);
    assert.ok(result.ok, result.text);
    const { providerId, model, reasoningLevel } = s.spawns[0]!;
    assert.deepEqual([providerId, model, reasoningLevel], expected);
    assert.equal("permissionMode" in s.spawns[0]!, false);
    assert.deepEqual(s.permissionLookups, []);
  }
});

test("an unlisted explicit provider inherits BB's mode even with a configured worker mode", async () => {
  const s = await workerSpawn({ threadProvider: "codex", threadPermissionMode: "full", threadPermissionProviders: " codex , other-provider " });
  s.permissions.machine.set("host-1", "auto");
  const result = await s.spawn({ provider: "claude-code" });
  assert.ok(result.ok, result.text);
  assert.equal(s.spawns[0]!.providerId, "claude-code");
  assert.equal("permissionMode" in s.spawns[0]!, false);
  assert.deepEqual(s.permissionLookups, []);
});

test("a configured starting mode is checked before a listed repo creates a BB project", async () => {
  const s = await workerSpawn({ threadPermissionMode: "full" });
  const repo = join(s.root, "secondary");
  mkdirSync(repo);
  projectFolder(s.projects, "alpha", repo);
  s.permissions.parent.set("T-lead", "auto");
  s.permissions.machine.set("host-1", "accept-edits");
  assert.match((await s.spawn({ repo })).text, /full exceeds the machine's permission limit \(accept-edits\)/);
  s.permissions.machine.set("host-1", "full");
  s.permissions.provider = ["auto"];
  assert.match((await s.spawn({ repo })).text, /provider claude-code does not support threadPermissionMode full/);
  assert.equal(s.projectsInBb.length, 1);
  assert.equal(s.spawns.length, 0);
  s.permissions.provider.push("full");
  const result = await s.spawn({ repo });
  assert.ok(result.ok, result.text);
  assert.equal(s.spawns[0]!.permissionMode, "full");
  assert.equal(s.spawns[0]!.projectId, "bbp-2");
  assert.ok(!s.permissionLookups.includes("thread execution options"));
});

test("handoff validates the listed provider's starting mode on the reused environment", async () => {
  const s = await server({ threadPermissionMode: "full", threadPermissionProviders: "codex" });
  const lead = s.engine.register("T-lead", "lead", "alpha");
  const old = s.engine.register("T-worker", "thread", "alpha", lead.threadId);
  const file = "handoff-test.md";
  writeFileSync(join(s.repo, file), "Test");
  s.threadRows.set(old.threadId, { id: old.threadId, projectId: "bbp-1", environmentId: "env-worker", status: "idle" });
  s.environmentHosts.set("env-worker", "host-2");
  s.permissions.machine.set("host-2", "auto");
  const args = { to: old.address, file, provider: "codex" };
  assert.match((await s.call("orch_handoff", args, lead.threadId)).text, /full exceeds the machine's permission limit \(auto\)/);
  assert.equal(s.spawns.length, 0);
  s.permissions.machine.set("host-2", "full");
  const result = await s.call("orch_handoff", args, lead.threadId);
  assert.ok(result.ok, result.text);
  assert.equal(s.spawns[0]!.permissionMode, "full");
  assert.deepEqual(s.spawns[0]!.environment, { type: "reuse", environmentId: "env-worker" });
  assert.ok(!s.permissionLookups.includes("thread execution options"));
});

test("CLI checks and pins the worker destination machine with and without a parent", async () => {
  const s = await server({ threadProvider: "codex", threadPermissionMode: "full", threadPermissionProviders: "codex" });
  const file = join(s.root, "prompt.md");
  writeFileSync(file, "Test");
  s.hostsInBb.push("host-2");
  s.projectsInBb[0]!.sources.push({ hostId: "host-2", path: s.repo });
  s.projectsInBb.push({ id: "bbp-2", name: "other", sources: [{ hostId: "host-2", path: s.repo }] });
  s.environmentHosts.set("env-lead", "host-2");
  s.permissions.machine.set("host-2", "auto");
  const withParent = ["spawn", "thread", "alpha", "--project-id", "bbp-1", "--prompt-file", file, "--parent", "T-lead"];
  const withoutParent = ["spawn", "thread", "beta", "--project-id", "bbp-2", "--prompt-file", file];
  for (const args of [withParent, withoutParent]) {
    const refused = await s.cli(args);
    assert.equal(refused.exitCode, 1);
    assert.match(refused.stderr, /full exceeds the machine's permission limit \(auto\)/);
  }
  assert.equal(s.spawns.length, 0);
  s.permissions.machine.set("host-2", "full");
  for (const args of [withParent, withoutParent]) {
    const result = await s.cli(args);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(s.spawns.at(-1)!.permissionMode, "full");
    assert.equal(s.spawns.at(-1)!.environment.hostId, "host-2");
  }
  const before = s.permissionLookups.length;
  for (const [role, provider] of [["lead", "codex"], ["cos", "codex"], ["steward", "codex"], ["thread", "claude-code"]]) {
    const other = await s.cli(["spawn", role!, "gamma", "--project-id", "bbp-1", "--prompt-file", file, "--provider", provider!]);
    assert.equal(other.exitCode, 0, other.stderr);
    assert.equal("permissionMode" in s.spawns.at(-1)!, false);
    assert.deepEqual(s.spawns.at(-1)!.environment, { type: "project-default" });
  }
  assert.equal(s.permissionLookups.length, before);
  assert.ok(!s.permissionLookups.includes("thread execution options"));
});

for (const batchInbox of [false, true]) {
  test(`a worker's starting mode is absent from ${batchInbox ? "inbox wake" : "immediate"} sends`, async () => {
    const s = await workerSpawn({ threadProvider: "codex", threadPermissionMode: "full", threadPermissionProviders: "other-provider, codex ", batchInbox });
    const start = await s.spawn();
    assert.ok(start.ok, start.text);
    assert.equal(s.spawns[0]!.permissionMode, "full");
    const worker = s.engine.agentByThread("T-1")!;
    s.threadRows.set(worker.threadId, { id: worker.threadId, status: "idle", originPluginId: "orchestrator", parentThreadId: "T-lead", environmentId: "env-1" });
    s.engine.setStatus(worker.threadId, "idle");

    assert.ok((await s.call("orch_send", { to: worker.address, text: "Worker mail", severity: "ACTION" }, "T-lead")).ok);
    if (batchInbox) {
      await new Promise((resolve) => setImmediate(resolve));
      s.db.prepare("UPDATE inbox_wakes SET due_at=0").run();
      await s.call("orch_inbox", {}, worker.threadId);
    }
    await new Promise((resolve) => setImmediate(resolve));
    const delivery = s.sends.find((message) => message.threadId === worker.threadId);
    assert.ok(delivery);
    assert.equal(delivery.mode, batchInbox ? "queue-if-active" : "steer-if-active");
    assert.equal("permissionMode" in delivery, false);
  });
}

test("integration CLI is opt-in, rejects agent callers and preserves idempotent receipts", async () => {
  const s = await server({ integrationRoutes: '{"fleet":["cos"]}' });
  s.engine.register("T-cos", "cos", null);
  const file = join(s.root, "import.json");
  writeFileSync(file, JSON.stringify({ source: "fleet", id: "one", to: "cos", sender: "worker", task: "task", severity: "INFO", summary: "Quiet", createdAt: 1 }));
  assert.equal((await s.cli(["integration", "import", file], "unregistered-agent")).exitCode, 1);
  const first = await s.cli(["integration", "import", file]);
  assert.equal(first.exitCode, 0, first.stderr);
  const second = await s.cli(["integration", "import", file]);
  assert.equal(JSON.parse(first.stdout).itemId, JSON.parse(second.stdout).itemId);
  const receipts = await s.cli(["integration", "receipts", "fleet"]);
  assert.equal(JSON.parse(receipts.stdout).length, 1);
  const disabled = await server();
  assert.equal((await disabled.cli(["integration", "import", file])).exitCode, 1);
  assert.equal((await s.cli(["adopt", "T-worker", "thread", "--project", "alpha", "--parent", "T-lead", "--approval", "test"], "unregistered-agent")).exitCode, 1);
});

test("operator adopts existing parented lead and worker through the CLI without spawning or reparenting", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null);
  for (const [id, parent] of [["T-lead", "T-cos"], ["T-worker", "T-lead"]]) s.threadRows.set(id, { id, parentThreadId: parent, parentNotifications: "auto", projectId: "bbp-1", environmentId: `env-${id}`, status: "idle", archivedAt: null });
  for (const [id, role, parent] of [["T-lead", "lead", "T-cos"], ["T-worker", "thread", "T-lead"]]) {
    const args = ["adopt", id!, role!, "--project", "alpha", "--parent", parent!, "--approval", "approved-map"];
    const first = await s.cli(args);
    assert.equal(first.exitCode, 0, first.stderr);
    assert.equal((await s.cli(args)).stdout, first.stdout);
    assert.equal(s.engine.agentByThread(id!)!.parentThreadId, parent);
    assert.equal(s.engine.agentByThread(id!)!.environmentId, `env-${id}`);
  }
  assert.equal(s.spawns.length, 0);
  assert.equal(s.engine.board().filter((b) => b.title.startsWith("Adopted ")).length, 2);
  assert.equal(s.metadata.length, 4);
  assert.match((await s.cli(["status"])).stdout, /T-worker parent=T-lead/);
  assert.deepEqual(s.updates, [{ threadId: "T-worker", parentThreadId: "T-lead", parentNotifications: "stuck" }]);
});


test("orch_new_project with mode scoping creates a scoping project; without it, the project is active", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null);
  const scoping = await s.call("orch_new_project", { brief: { slug: "kite", title: "Kite", repo: s.repo, goal: "Export invoices.", mode: "scoping" } }, "T-cos");
  assert.ok(scoping.ok, scoping.text);
  assert.match(scoping.text, /^Created kite \(priority normal, scoping mode\)/);
  assert.equal(s.engine.project("kite")?.mode, "scoping");
  assert.match(readFileSync(join(s.projects, "kite", "PROJECT.md"), "utf8"), /It starts in scoping mode/);
  const plain = await s.call("orch_new_project", { brief: JSON.stringify({ slug: "otter", title: "Otter", repo: s.repo, goal: "Ship otter." }) }, "T-cos");
  assert.ok(plain.ok, plain.text);
  assert.equal(s.engine.project("otter")?.mode, "active", "no mode: active, as every project before");
  assert.doesNotMatch(readFileSync(join(s.projects, "otter", "PROJECT.md"), "utf8"), /scoping/);
  const bad = await s.call("orch_new_project", { brief: { slug: "wren", title: "Wren", repo: s.repo, goal: "g", mode: "draft" } }, "T-cos");
  assert.deepEqual(bad, { ok: false, text: "invalid: mode is one of scoping, active (default active)" });
  assert.ok(!existsSync(join(s.projects, "wren")), "a refused mode leaves nothing behind");
});

test("a scoping project's lead is told at its start; an active project's start brief is unchanged", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null);
  assert.ok((await s.call("orch_new_project", { brief: { slug: "kite", title: "Kite", repo: s.repo, goal: "g", mode: "scoping" } }, "T-cos")).ok);
  assert.ok((await s.call("orch_new_project", { brief: { slug: "otter", title: "Otter", repo: s.repo, goal: "g" } }, "T-cos")).ok);
  assert.ok((await s.call("orch_start_lead", { slug: "kite" }, "T-cos")).ok);
  assert.ok((await s.button("otter")).ok);
  const [kite, otter] = s.spawns;
  assert.match(kite!.prompt, /## kite is in scoping mode/);
  assert.match(kite!.prompt, /Start no build threads\. Read-only investigation is fine\./);
  assert.match(kite!.prompt, new RegExp(`scoping_done=\\{summary, project_md: "${join(s.projects, "kite").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/PROJECT\\.md"\\}`));
  assert.doesNotMatch(otter!.prompt, /scoping/);
  assert.equal(kite!.prompt.slice(0, kite!.prompt.indexOf("## kite is in scoping mode")).trimEnd().replaceAll("kite", "X"), otter!.prompt.trimEnd().replaceAll("otter", "X"), "the same brief, plus the scoping part");
  assert.match(s.instructions("T-1") ?? "", /SCOPING with the owner/);
  assert.doesNotMatch(s.instructions("T-2") ?? "", /SCOPING/);
});

test("orch_project_mode: the CoS sets and clears scoping; nobody else can; its parameters are optional", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null);
  s.engine.register("T-lead", "lead", "otter");
  assert.deepEqual(await s.call("orch_project_mode", { slug: "otter", mode: "scoping" }, "T-lead"), { ok: false, text: "forbidden: CoS only" });
  assert.deepEqual(await s.call("orch_project_mode", {}, "T-cos"), { ok: false, text: "invalid: give slug and mode (scoping | active)" });
  assert.deepEqual(await s.call("orch_project_mode", { slug: "otter", mode: "paused" }, "T-cos"), { ok: false, text: "invalid: mode is one of scoping, active" });
  assert.match((await s.call("orch_project_mode", { slug: "nope", mode: "scoping" }, "T-cos")).text, /^not_found/);
  const set = await s.call("orch_project_mode", { slug: "otter", mode: "scoping" }, "T-cos");
  assert.ok(set.ok, set.text);
  assert.match(set.text, /^otter is scoping now/);
  assert.equal(s.engine.project("otter")?.mode, "scoping");
  assert.match((await s.call("orch_project_mode", { slug: "otter", mode: "scoping" }, "T-cos")).text, /^otter is already scoping; nothing changed/);
  const q = { title: "Which format?", question: "Markdown or HTML?", options: [{ label: "Markdown" }, { label: "HTML" }] };
  assert.match((await s.call("orch_ask", q, "T-lead")).text, /on the project's card in Projects \(otter is scoping/);
  s.engine.register("T-t1", "thread", "otter", "T-lead");
  const asked = await s.call("orch_ask", { ...q, title: "Thread asks?" }, "T-t1");
  const tid = /Filed (d-\S+)/.exec(asked.text)![1]!;
  assert.match((await s.call("orch_forward", { id: tid }, "T-lead")).text, new RegExp(`^Filed ${tid} on the project's card in Projects`));
  assert.match((await s.call("orch_project_mode", { slug: "otter", mode: "active" }, "T-cos")).text, /^otter is active now/);
  assert.match((await s.call("orch_ask", { ...q, title: "Which format now?" }, "T-lead")).text, /with the CoS/);
  const js = z.toJSONSchema(s.tools.get("orch_project_mode")!.parameters as never, { io: "input" }) as { required?: string[] };
  assert.deepEqual(js.required ?? [], [], "every parameter is optional");
});

test("orch_ask scoping_done: an object or its JSON string; its PROJECT.md must exist; the new parameter is optional", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null);
  assert.ok((await s.call("orch_new_project", { brief: { slug: "kite", title: "Kite", repo: s.repo, goal: "g", mode: "scoping" } }, "T-cos")).ok);
  s.engine.register("T-kite", "lead", "kite");
  const md = join(s.projects, "kite", "PROJECT.md");
  const q = { title: "Scoping done?", question: "Is kite scoped?", options: [{ label: "a" }, { label: "b" }] };
  const missing = await s.call("orch_ask", { ...q, scoping_done: { summary: "Goal, limits, plan.", project_md: join(s.projects, "kite", "NOPE", "PROJECT.md") } }, "T-kite");
  assert.match(missing.text, /^not_found: scoping_done\.project_md .* doesn't exist/);
  const r = await s.call("orch_ask", { ...q, scoping_done: JSON.stringify({ summary: "Goal, limits, plan.", project_md: md }) }, "T-kite");
  assert.ok(r.ok, r.text);
  const id = /Filed (d-\S+)/.exec(r.text)![1]!;
  const d = s.engine.decision(id)!;
  assert.deepEqual(d.orchestrator.scoping_done, { summary: "Goal, limits, plan.", project_md: md });
  assert.equal(d.request.options[0]!.label, "Yes, scoping is done", "the options are the fixed ones");
  const js = z.toJSONSchema(s.tools.get("orch_ask")!.parameters as never, { io: "input" }) as { required?: string[] };
  assert.ok(!(js.required ?? []).includes("scoping_done"));
});


test("orch_scope_task opens and drops a lead's task; only a lead may; its parameters are optional", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null);
  const lead = s.engine.register("T-lead", "lead", "otter");
  s.engine.register("T-t1", "thread", "otter", "T-lead");
  assert.deepEqual(await s.call("orch_scope_task", { action: "open", name: "Export format" }, "T-cos"), { ok: false, text: "forbidden: lead only" });
  assert.deepEqual(await s.call("orch_scope_task", { action: "open", name: "Export format" }, "T-t1"), { ok: false, text: "forbidden: lead only" }, "a thread asks its lead instead");
  assert.deepEqual(await s.call("orch_scope_task", {}, "T-lead"), { ok: false, text: 'invalid: give action: "open" (with name) or "drop" (with task)' });
  assert.deepEqual(await s.call("orch_scope_task", { action: "open" }, "T-lead"), { ok: false, text: "invalid: give name: the part of the project to scope, in one line" });
  const opened = await s.call("orch_scope_task", { action: "open", name: "Export format" }, "T-lead");
  assert.ok(opened.ok, opened.text);
  const id = /Opened scoping task (st-\S+)/.exec(opened.text)![1]!;
  assert.match(opened.text, new RegExp(`scope_task="${id}"`));
  assert.deepEqual(s.engine.openTasks("otter").map((t) => t.id), [id]);
  assert.match((await s.call("orch_scope_task", { action: "open", name: "export format" }, "T-lead")).text, /^conflict: otter already has an open scoping task/);
  const dropped = await s.call("orch_scope_task", { action: "drop", task: JSON.stringify(id) }, "T-lead");
  assert.ok(dropped.ok, dropped.text);
  assert.match(dropped.text, new RegExp(`^Dropped scoping task ${id} "Export format"`));
  assert.match((await s.call("orch_scope_task", { action: "drop", task: id }, "T-lead")).text, /^bad_state: scoping task .* is dropped/);
  assert.equal(s.engine.task(id)!.openedBy, lead.address);
  const js = z.toJSONSchema(s.tools.get("orch_scope_task")!.parameters as never, { io: "input" }) as { required?: string[] };
  assert.deepEqual(js.required ?? [], [], "every parameter is optional");
});

test("orch_ask, orch_forward and orch_deliver file into a task with scope_task, and say where it went; a closed task is refused", async () => {
  const s = await server();
  s.engine.register("T-cos", "cos", null);
  const lead = s.engine.register("T-lead", "lead", "otter");
  const t = s.engine.openTask(lead, "Export format");
  const q = { title: "Which format?", question: "CSV or JSON?", options: [{ label: "CSV" }, { label: "JSON" }] };
  const asked = await s.call("orch_ask", { ...q, scope_task: "Export format" }, "T-lead");
  assert.match(asked.text, new RegExp(`on the project's card in Projects \\(scoping task ${t.id} "Export format": no CoS triage`));
  assert.match((await s.call("orch_ask", { ...q, title: "Plain?" }, "T-lead")).text, /with the CoS/, "without it, the normal route");
  s.engine.register("T-t1", "thread", "otter", "T-lead");
  const tid = /Filed (d-\S+)/.exec((await s.call("orch_ask", { ...q, title: "Thread asks?" }, "T-t1")).text)![1]!;
  assert.match((await s.call("orch_forward", { id: tid, scope_task: t.id }, "T-lead")).text, new RegExp(`^Filed ${tid} on the project's card in Projects \\(scoping task ${t.id}`));
  const dl = await s.call("orch_deliver", { title: "Export spike", summary: "What each format costs.", proof: [{ kind: "link", caption: "notes", url: "https://example.com/n" }], scope_task: t.id }, "T-lead");
  assert.match(dl.text, new RegExp(`on the project's card in Projects \\(scoping task ${t.id} "Export format"; the CoS gets a read-only copy\\)`));
  const doc = join(s.root, "export-findings.md");
  const missing = await s.call("orch_ask", { ...q, title: "Scoping done?", scoping_done: { summary: "CSV for finance.", doc, task: t.id } }, "T-lead");
  assert.match(missing.text, /^not_found: scoping_done\.doc .* doesn't exist: write the task's findings there first/);
  writeFileSync(doc, "# Export format\n\nCSV for finance.\n");
  const r = await s.call("orch_ask", { ...q, title: "Scoping done?", scoping_done: JSON.stringify({ summary: "CSV for finance.", doc, task: t.id }) }, "T-lead");
  assert.ok(r.ok, r.text);
  const d = s.engine.decision(/Filed (d-\S+)/.exec(r.text)![1]!)!;
  assert.deepEqual(d.orchestrator.scoping_done, { summary: "CSV for finance.", doc, task: t.id });
  assert.equal(d.orchestrator.scope_task, t.id);
  s.engine.dropTask(lead, t.id);
  assert.match((await s.call("orch_ask", { ...q, title: "Late?", scope_task: t.id }, "T-lead")).text, /^bad_state: scoping task .* is dropped .*: leave scope_task out, or open a new task/);
  for (const name of ["orch_ask", "orch_forward", "orch_deliver"]) {
    const js = z.toJSONSchema(s.tools.get(name)!.parameters as never, { io: "input" }) as { required?: string[] };
    assert.ok(!(js.required ?? []).includes("scope_task"), `${name}: scope_task is optional`);
  }
});

test("orch_spawn_thread with scope_task starts the task's scoping thread: its brief says so, and its questions file under the task", async () => {
  const s = await server();
  const cos = s.engine.register("T-cos", "cos", null);
  const lead = s.engine.register("T-lead", "lead", "alpha");
  const t = s.engine.openTask(lead, "Export format");
  const plan = s.engine.ask(lead, { title: "Plan: research", question: "Start one read-only thread?", options: [{ label: "Go" }, { label: "Wait" }], kind: "plan", threads: 2 });
  s.engine.triageAskPerson(cos, plan.id, { question: "Start?", options: [{ label: "Go" }, { label: "Wait" }], allowText: true });
  s.engine.personAnswer(plan.id, s.engine.needsYou().cards[0]!.rev, "1", null, "desktop");
  assert.match((await s.call("orch_spawn_thread", { plan: plan.id, title: "Scout", prompt: "Look.", scope_task: "st-nope" }, lead.threadId)).text, /^not_found: alpha has no scoping task "st-nope"/);
  assert.equal(s.spawns.length, 0, "a refused task starts nothing and holds no slot");
  const r = await s.call("orch_spawn_thread", { plan: plan.id, title: "Scout", prompt: "Look at the export code.", scope_task: "Export format" }, lead.threadId);
  assert.ok(r.ok, r.text);
  assert.match(r.text, new RegExp(`the scoping thread for task ${t.id} "Export format"`));
  const sp = s.spawns[0]!;
  assert.match(sp.prompt, /^Look at the export code\.\n\n## You are the scoping thread for alpha's task "Export format"/);
  assert.match(sp.prompt, /read-only investigation.*change nothing/);
  assert.match(sp.prompt, /Ask lead:alpha with orch_ask/);
  assert.equal(sp.pluginMetadata.scope_task, t.id);
  const th = s.engine.agentByThread("T-1")!;
  const q = s.engine.ask(th, { title: "Which format?", question: "CSV or JSON?", options: [{ label: "CSV" }, { label: "JSON" }] });
  assert.match((await s.call("orch_forward", { id: q.id }, lead.threadId)).text, new RegExp(`on the project's card in Projects \\(scoping task ${t.id}`), "inherited from the thread");
  assert.ok((await s.call("orch_spawn_thread", { plan: plan.id, title: "Builder", prompt: "Build." }, lead.threadId)).ok);
  assert.equal(s.spawns[1]!.prompt, "Build.");
  assert.equal(s.spawns[1]!.pluginMetadata.scope_task, undefined);
});
