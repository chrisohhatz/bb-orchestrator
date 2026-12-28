// bb's archive takes a thread's children and removes their worktrees: the fake bb records every stop, archive and update.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import plugin from "../server.ts";
import { Engine, type DeliverResult } from "../core/engine.ts";
import { WRITES } from "../contract.ts";
import { moveSelection } from "../core/move.ts";
import { nudgeText } from "../core/batch-inbox.ts";
import { statusParams } from "../core/status.ts";
import { testScratchDir } from "./scratch.ts";

// Scratch space inside the worktree (git-ignored): never the system temp folder, never a real projects folder.
const SCRATCH = testScratchDir();
mkdirSync(SCRATCH, { recursive: true });
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

type Tool = { name: string; parameters: { parse(v: unknown): unknown }; execute(p: unknown, ctx: { threadId: string }): Promise<{ content: { text: string }[]; isError?: boolean }> };
type Cli = (argv: string[], ctx: { threadId: string | null; cwd: string | null }) => Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
type Route = (c: unknown) => Promise<Response>;
type BbThread = { id: string; projectId: string; environmentId: string | null; status: string; archivedAt: number | null; parentThreadId: string | null; parentNotifications: string; visibility: string; title: string; providerId: string; metadata: Record<string, unknown>; pinnedAt?: number | null };

const HOUR = 3_600_000;

/** The real server against a fake bb with a lead (two children in their own worktrees) and the CoS, all idle. */
async function server({ batchInbox = true, pluginHooks = true, keyed = false, settings = {} }: { batchInbox?: boolean; pluginHooks?: boolean; keyed?: boolean; settings?: Record<string, unknown> } = {}) {
  const root = realpathSync(mkdtempSync(join(SCRATCH, "move-")));
  roots.push(root);
  const projects = join(root, "projects");
  const repo = join(root, "repo");
  const lead = join(projects, "demo");
  const state = join(root, "state");
  const cosFolder = join(state, "cos");
  for (const d of [lead, repo, cosFolder, join(root, "wt1"), join(root, "wt2")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(lead, "PROJECT.md"), `# demo\n\n## Repos\n- \`${repo}\`, base \`main\`: the repo.\n`);
  writeFileSync(join(lead, "record.json"), JSON.stringify({ slug: "demo", archived_at: null }));
  const db = Object.assign(new DatabaseSync(join(root, "data.db")), { name: join(root, "data.db") });

  const threads = new Map<string, BbThread>();
  const envs = new Map<string, { path: string; hostId: string; status: string }>([
    ["env-lead", { path: lead, hostId: "host-1", status: "ready" }],
    ["env-cos", { path: cosFolder, hostId: "host-1", status: "ready" }],
    ["env-wt1", { path: join(root, "wt1"), hostId: "host-1", status: "ready" }],
    ["env-wt2", { path: join(root, "wt2"), hostId: "host-1", status: "ready" }],
  ]);
  const add = (t: Partial<BbThread> & { id: string }) =>
    threads.set(t.id, { projectId: "bbp-1", environmentId: null, status: "idle", archivedAt: null, parentThreadId: null, parentNotifications: "stuck", visibility: "visible", title: t.id, providerId: "claude-code", metadata: {}, ...t });
  add({ id: "T-cos", projectId: "bbp-home", environmentId: "env-cos", title: "Chief of Staff" });
  add({ id: "T-lead", environmentId: "env-lead", title: "Lead · demo" });
  add({ id: "T-kid1", environmentId: "env-wt1", parentThreadId: "T-lead" });
  add({ id: "T-kid2", environmentId: "env-wt2", parentThreadId: "T-lead", parentNotifications: "auto" });
  add({ id: "T-old", environmentId: "env-wt2", parentThreadId: "T-lead", archivedAt: 1 });

  const calls: { op: string; threadId: string; args?: unknown }[] = [];
  /** bb's Pinned section, top first. Like bb: a pin goes to the top, and a hidden thread is left out of the order. */
  const pinned: string[] = [];
  const pinOrder = () => pinned.filter((id) => threads.get(id)!.visibility === "visible");
  const pinAs = (ids: string[]) => {
    pinned.splice(0, pinned.length, ...ids);
    for (const id of ids) threads.get(id)!.pinnedAt = 1;
  };
  /** "pin:<id>", "unpin:<id>" or "reorder:<id>": that call fails. */
  const failPin = new Set<string>();
  const pinCall = (op: string, threadId: string, args?: unknown) => {
    calls.push({ op, threadId, args });
    if (failPin.has(`${op}:${threadId}`)) throw new Error("bb is busy");
  };
  const spawns: Record<string, any>[] = [];
  const sends: { threadId: string; text: string }[] = [];
  const failUpdate = new Set<string>();
  const ran = new Map<string, { model: string; reasoningLevel: string | null } | Error>();
  const hooks: { spawn?: (a: Record<string, any>) => void | Promise<void>; send?: (i: { threadId: string }) => void | Promise<void>; get?: (id: string) => void; stop?: (id: string) => void | Promise<void>; update?: (u: Record<string, any>) => void; meta?: (id: string) => void; listRunning?: () => void; queuedList?: (threadId: string) => void; eventsList?: (q: { threadId: string; order?: string }) => void } = {};
  const failStop = new Set<string>();
  const failDelete = new Set<string>();
  /** bb's queue per thread: what a dispatch the plugin held, a scheduled notice, or a typed message leaves there. */
  const queued = new Map<string, { id: string; content: { type: string; text: string; mentions: unknown[] }[]; senderThreadId: string | null }[]>();
  const dispatch: { handler?: (ctx: { thread: { id: string } }) => { action: string; reason?: string }; rechecks: number } = { rechecks: 0 };
  const unqueued: { threadId: string; queuedMessageId: string }[] = [];
  /** bb's event log per thread, and the threads bb counts as starting or running whatever their status says. */
  const events = new Map<string, { seq: number; threadId: string; type: string; data: Record<string, unknown> }[]>();
  let seq = 0;
  const event = (threadId: string, type: string, data: Record<string, unknown>) => events.set(threadId, [...(events.get(threadId) ?? []), { seq: ++seq, threadId, type, data }]);
  const turnRequested = (threadId: string, requestId: string, text: string, originPluginId?: string) =>
    event(threadId, "client/turn/requested", { requestId, input: [{ type: "text", text, mentions: [] }], senderThreadId: null, ...(originPluginId ? { originPluginId } : {}) });
  const running = new Set<string>();
  const services = new Map<string, { start: (signal: AbortSignal) => Promise<void> }>();
  const handlers = new Map<string, (ev: any) => unknown>();
  const tools = new Map<string, Tool>();
  const routes = new Map<string, Route>();
  let cliRun: Cli;
  const noop: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : noop), apply: () => noop });
  const rpc: Record<string, () => Promise<any>> = {};
  const warns: string[] = [];
  const logs: unknown[][] = [];
  const available = new Map([["claude-code", true], ["codex", true], ["pi", true], ["acp-agy", true]]);
  const usage = new Map<string, number | Error>();
  const modelErrors = new Map<string, string>();
  /** status: account-pool's status.get answer (null: no pool). list: what plugins.list does instead of listing the pool enabled. */
  const pool: { status: unknown; list?: unknown; signals: (AbortSignal | undefined)[] } = { status: null, signals: [] };
  const plugins = {
    list: ({ signal }: { signal?: AbortSignal } = {}) => {
      pool.signals.push(signal);
      if (pool.list === "throws") throw new Error("plugins are reloading");
      if (pool.list instanceof Error) return Promise.reject(pool.list);
      if (pool.list !== undefined) return Promise.resolve(pool.list);
      return Promise.resolve({ plugins: pool.status === null ? [] : [{ id: "account-pool", enabled: true }] });
    },
    callRpc: async ({ pluginId, method, outputSchema, signal }: { pluginId: string; method: string; outputSchema: { parse: (v: unknown) => unknown }; signal?: AbortSignal }) => {
      pool.signals.push(signal);
      if (pluginId !== "account-pool" || method !== "status.get" || pool.status === null) throw new Error(`no rpc ${pluginId}.${method}`);
      if (pool.status instanceof Error) throw pool.status;
      return outputSchema.parse(pool.status);
    },
  };
  const sdk = {
    get plugins() {
      return pool.list === "absent" ? undefined : plugins;
    },
    system: {
      version: async () => (keyed ? { capabilities: { threadCreateIdempotency: true } } : {}),
      config: async () => ({ primaryHostId: "host-1" }),
      usageLimits: async ({ providerId }: { providerId: string }) => {
        const used = usage.get(providerId);
        if (used instanceof Error) throw used;
        return used === undefined ? {} : { [providerId]: { status: "ok", accountEmail: null, planLabel: null, windows: [{ label: "5h", resetsAt: null, usedPercent: used }] } };
      },
    },
    environments: { get: async ({ environmentId }: { environmentId: string }) => ({ id: environmentId, ...envs.get(environmentId) }) },
    providers: {
      models: async ({ providerId }: { providerId: string }) => ({
        modelLoadError: modelErrors.has(providerId) ? { code: modelErrors.get(providerId), detail: null, providerId } : null,
        permissionCeiling: "full",
        providers: [...available].map(([id, ok]) => ({ id, available: ok, capabilities: { permissionModes: id === "acp-agy" ? ["accept-edits", "full"] : ["accept-edits", "auto", "full"] } })),
        models:
          providerId === "pi"
            ? [{ id: "baseten/zai-org/GLM-5.4", model: "baseten/zai-org/GLM-5.4", routeProviderId: "baseten", isDefault: true, reasoningDiscovery: "known", defaultReasoningEffort: "medium", supportedReasoningEfforts: ["low", "medium", "high"].map((reasoningEffort) => ({ reasoningEffort })) }]
            : providerId === "acp-agy"
              ? [{ id: "gemini-4-neon", model: "gemini-4-neon", isDefault: true, reasoningDiscovery: "known", defaultReasoningEffort: "high", supportedReasoningEfforts: ["low", "medium", "high"].map((reasoningEffort) => ({ reasoningEffort })) }]
              : ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6-astra", ...(providerId === "codex" ? ["gpt-6.3-astra"] : [])].map((model) => ({ id: model, model, reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "xhigh" }, { reasoningEffort: "medium" }] })),
      }),
    },
    hosts: { list: async () => [{ id: "host-1", status: "connected", lifecycle: { phase: "active" } }] },
    projects: { list: async () => [{ id: "bbp-1", name: "repo", sources: [{ hostId: "host-1", path: repo }] }], create: noop, get: async () => ({ id: "bbp-home", sources: [{ hostId: "host-1", path: state, isDefault: true }] }) },
    threads: {
      spawn: async (a: Record<string, any>) => {
        await hooks.spawn?.(a);
        spawns.push(a);
        const id = `T-new${spawns.length}`;
        const env = `env-new${spawns.length}`;
        envs.set(env, { path: a.environment.workspace.path, hostId: a.environment.hostId, status: "ready" });
        add({ id, projectId: a.projectId, environmentId: env, status: "active", title: a.title, providerId: a.providerId, parentThreadId: a.parentThreadId ?? null, parentNotifications: a.parentNotifications ?? "stuck", metadata: { ...a.pluginMetadata } });
        return { id, environmentId: env };
      },
      send: async (input: { threadId: string; input: { text: string }[] }) => {
        await Promise.resolve();
        await hooks.send?.(input);
        sends.push({ threadId: input.threadId, text: input.input.map((i) => i.text).join("") });
        return { delivery: "sent" };
      },
      defaultExecutionOptions: async ({ threadId }: { threadId: string }) => {
        const r = ran.get(threadId);
        if (r instanceof Error) throw r;
        return r ? { ...r, permissionMode: null, serviceTier: null, source: "turn" } : null;
      },
      listRunning: async () => {
        hooks.listRunning?.();
        return [...running].map((id) => ({ id, hostId: "host-1" }));
      },
      events: {
        list: async (q: { threadId: string; afterSeq?: string; types?: string[]; order?: "asc" | "desc"; limit?: string }) => {
          hooks.eventsList?.(q);
          const rows = (events.get(q.threadId) ?? []).filter((e) => (!q.afterSeq || e.seq > Number(q.afterSeq)) && (!q.types || q.types.includes(e.type)));
          return (q.order === "desc" ? rows.reverse() : rows).slice(0, Number(q.limit ?? 100));
        },
      },
      queuedMessages: {
        list: async ({ threadId }: { threadId: string }) => {
          hooks.queuedList?.(threadId);
          return [...(queued.get(threadId) ?? [])];
        },
        delete: async (q: { threadId: string; queuedMessageId: string }) => {
          if (failDelete.has(q.queuedMessageId)) throw new Error("bb is busy");
          queued.set(q.threadId, (queued.get(q.threadId) ?? []).filter((r) => r.id !== q.queuedMessageId));
          unqueued.push(q);
          return {};
        },
      },
      updatePluginMetadata: async (p: { threadId: string; set: Record<string, unknown> }) => {
        hooks.meta?.(p.threadId);
        Object.assign(threads.get(p.threadId)!.metadata, p.set);
        return {};
      },
      experimental_listPluginMetadata: async ({ threadIds }: { threadIds: string[] }) => ({ threads: threadIds.map((id) => ({ threadId: id, metadata: threads.get(id)?.metadata ?? {} })) }),
      update: async (u: { threadId: string } & Partial<BbThread>) => {
        calls.push({ op: "update", threadId: u.threadId, args: u });
        hooks.update?.(u);
        if (failUpdate.has(u.threadId)) throw new Error("bb is busy");
        const { threadId, ...rest } = u;
        Object.assign(threads.get(threadId)!, rest);
        return {};
      },
      stop: async ({ threadId }: { threadId: string }) => {
        calls.push({ op: "stop", threadId });
        await hooks.stop?.(threadId);
        if (failStop.has(threadId)) throw new Error("bb is busy");
        threads.get(threadId)!.status = "idle";
        return {};
      },
      pin: async ({ threadId }: { threadId: string }) => {
        pinCall("pin", threadId);
        if (!pinned.includes(threadId)) pinned.unshift(threadId);
        threads.get(threadId)!.pinnedAt = Date.now();
        return { ...threads.get(threadId)! };
      },
      unpin: async ({ threadId }: { threadId: string }) => {
        pinCall("unpin", threadId);
        if (pinned.includes(threadId)) pinned.splice(pinned.indexOf(threadId), 1);
        threads.get(threadId)!.pinnedAt = null;
        return { ...threads.get(threadId)! };
      },
      reorderPinned: async ({ threadId, previousThreadId, nextThreadId }: { threadId: string; previousThreadId: string | null; nextThreadId: string | null }) => {
        pinCall("reorder", threadId, { previousThreadId, nextThreadId });
        const order = pinOrder();
        if (!order.includes(threadId)) throw new Error("Thread is not pinned");
        for (const n of [previousThreadId, nextThreadId]) if (n !== null && (n === threadId || !order.includes(n))) throw new Error("Pinned thread order changed");
        pinned.splice(pinned.indexOf(threadId), 1);
        // bb's key between the two neighbours: with one left out it can land at that end, past the pins beyond the other
        pinned.splice(!previousThreadId ? 0 : nextThreadId ? pinned.indexOf(nextThreadId) : pinned.length, 0, threadId);
        return pinOrder().map((id) => ({ id }));
      },
      archive: async ({ threadId }: { threadId: string }) => {
        calls.push({ op: "archive", threadId });
        return {};
      },
      get: async ({ threadId }: { threadId: string }) => {
        hooks.get?.(threadId);
        const t = threads.get(threadId);
        if (!t) throw new Error(`no thread ${threadId}`);
        return { ...t };
      },
      list: async (q: { parentThreadId?: string; projectId?: string; hasParent?: boolean; includeHidden?: boolean; limit?: number; offset?: number }) =>
        [...threads.values()]
          .filter((t) => (q.parentThreadId === undefined || t.parentThreadId === q.parentThreadId) && (q.projectId === undefined || t.projectId === q.projectId))
          .filter((t) => (q.hasParent === undefined || !!t.parentThreadId === q.hasParent) && (q.includeHidden || t.visibility !== "hidden"))
          .slice(q.offset ?? 0, (q.offset ?? 0) + (q.limit ?? 50))
          .map((t) => ({ ...t })),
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
              const v: any = Object.fromEntries(Object.entries(schema).map(([key, d]) => [key, d.default]));
              Object.assign(v, { batchInbox, stateDir: state, projectsDir: projects, projectRecord: "record.json", memoryConfig: "", diskPath: root, ownerName: "", homeProjectId: "bbp-home" }, settings);
              return { get: async () => v, onChange: () => {} };
            },
          };
        if (k === "storage") return { database: () => db, kv: noop };
        if (k === "cli") return { register: (c: { run: Cli }) => { cliRun = c.run; } };
        if (k === "agents") return new Proxy({ registerTool: (t: Tool) => tools.set(t.name, t) }, { get: (a: any, n) => a[n] ?? noop });
        if (k === "http") return { route: (_m: string, path: string, h: Route) => routes.set(path, h) };
        if (k === "rpc") return new Proxy({ register: (_c: unknown, h: Record<string, () => Promise<any>>) => void Object.assign(rpc, h) }, { get: (r: any, n) => r[n] ?? noop });
        if (k === "events") return { on: (name: string, fn: (ev: any) => unknown) => handlers.set(name, fn) };
        if (k === "sdk") return new Proxy(sdk, { get: (s: any, n) => (n in s ? s[n] : noop) });
        if (k === "background") return { service: (name: string, def: { start: (signal: AbortSignal) => Promise<void> }) => services.set(name, def) };
        if (k === "log") return { info: (...a: unknown[]) => void logs.push(a), warn: (m: string) => void warns.push(m), error: (...a: unknown[]) => void logs.push(a) };
        if (k === "experimental_hooks" && !pluginHooks) return undefined;
        if (k === "experimental_hooks")
          return {
            on: (name: string, fn: NonNullable<typeof dispatch.handler>) => {
              if (name === "message.dispatch") dispatch.handler = fn;
            },
            recheck: async () => void dispatch.rechecks++,
          };
        return noop;
      },
    },
  );
  await plugin(bb);
  const engine = new Engine(db as never, { now: () => Date.now(), deliver: async (): Promise<DeliverResult> => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} }, { batchInbox });
  engine.register("T-cos", "cos", null);
  engine.register("T-lead", "lead", "demo");
  engine.register("T-kid1", "thread", "demo", "T-lead");
  engine.register("T-kid2", "thread", "demo", "T-lead");
  for (const id of ["T-cos", "T-lead", "T-kid1", "T-kid2"]) engine.setStatus(id, "idle");

  const post = async (path: string, body: unknown) => {
    const c = {
      req: { url: "http://app.test/x", header: (n: string) => ({ origin: "http://app.test", "sec-fetch-site": "same-origin" })[n.toLowerCase()], json: async () => body },
      json: (res: unknown, status = 200) => new Response(JSON.stringify(res), { status }),
    };
    return (await (await routes.get(path)!(c)).json()) as { ok: boolean; result?: any; error?: { kind: string; message: string } };
  };
  const move = (threadId: string) => post(WRITES.moveFresh, { threadId });
  const cli = (argv: string[], threadId: string | null = null) => cliRun(argv, { threadId, cwd: null });
  const call = async (name: string, raw: unknown, threadId: string) => {
    const t = tools.get(name)!;
    const r = await t.execute(t.parameters.parse(raw), { threadId });
    return { ok: !r.isError, text: r.content[0]!.text };
  };
  const handoff = (folder: string, ageMs = 0) => {
    const f = join(folder, "handoff-2026-12-01.md");
    writeFileSync(f, "# handoff\nNext: carry on.\n");
    const t = new Date(Date.now() - ageMs);
    utimesSync(f, t, t);
    return f;
  };
  /** bb asks the plugin before it starts a turn on `threadId`. */
  const dispatches = (threadId: string) => dispatch.handler!({ thread: { id: threadId } }).action;
  return { available, usage, modelErrors, pool, logs, root, lead, cosFolder, repo, db, engine, threads, envs, calls, add, pinned, pinOrder, pinAs, failPin, spawns, sends, failUpdate, failStop, failDelete, queued, dispatch, dispatches, warns, ran, hooks, unqueued, services, handlers, rpc, post, move, cli, call, handoff, event, events, turnRequested, running };
}

const touched = (calls: { op: string; threadId: string }[], op: string) => calls.filter((c) => c.op === op).map((c) => c.threadId);

test("resolve refuses to retire a successor that takes over while the predecessor is being checked", async () => {
  const s = await server();
  const to = "thread:demo:1";
  const lead = s.engine.agentByThread("T-lead")!;
  s.threads.get("T-kid1")!.environmentId = null;
  let mailId: string | undefined;
  s.hooks.get = (id) => {
    if (id !== "T-kid1" || mailId) return;
    s.engine.takeOver(id, "T-next", "test handoff");
    mailId = s.engine.send(lead, to, "Follow up after the handoff", null, null, { severity: "INFO" }).id;
  };
  const result = await s.call("orch_resolve", { to, handed_off: { owner: "Morgan", pr: "https://github.com/example/demo/pull/10" } }, "T-lead");
  assert.equal(result.ok, false);
  assert.match(result.text, /holder changed while resolving/);
  assert.equal(s.engine.agentByAddress(to)!.threadId, "T-next");
  assert.equal(s.engine.items().find((i) => i.id === mailId)?.state, "pending");
  assert.deepEqual(touched(s.calls, "archive"), []);
});

test("a stale startup archive lookup preserves work for the worker that has already returned", async () => {
  const s = await server();
  const role = s.engine.agentByThread("T-kid1")!;
  const lead = s.engine.agentByThread("T-lead")!;
  const worker = s.threads.get(role.threadId)!;
  const mail = s.engine.send(lead, role.address, "Work to resume", null, null, { severity: "INFO" });
  worker.archivedAt = 1;
  s.hooks.get = (id) => {
    if (id !== "T-kid2") return;
    s.hooks.get = undefined;
    worker.archivedAt = null;
    worker.status = "active";
    s.handlers.get("thread.active")!({ thread: worker });
  };
  await restart(s);
  assert.equal(worker.status, "active");
  assert.equal(s.engine.agentByThread(role.threadId), null);
  assert.equal(s.engine.deadLetters().find((item) => item.id === mail.id)?.state, "dead");
  s.handlers.get("thread.idle")!({ thread: worker });
  assert.equal(s.engine.agentByAddress(role.address)!.threadId, role.threadId);
  const resend = await s.call("orch_dead_letters", { action: "resend", id: mail.id }, "T-cos");
  assert.equal(resend.ok, true, resend.text);
  const inbox = await s.call("orch_inbox", {}, role.threadId);
  assert.match(inbox.text, /Work to resume/);
});

test("dead-letter previews run with another writer holding the database", async () => {
  const s = await server({ batchInbox: false });
  const mail = s.engine.send(s.engine.agentByAddress("cos")!, "lead:demo", "Review the report", null);
  s.db.prepare("UPDATE items SET state = 'dead' WHERE id = ?").run(mail.id);
  const writer = new DatabaseSync(join(s.root, "data.db"));
  writer.exec("BEGIN IMMEDIATE");
  try {
    for (const selector of [{ id: mail.id }, { recipient: "lead:demo" }]) {
      const result = await s.call("orch_dead_letters", { action: "close", ...selector, dry_run: true }, "T-cos");
      assert.equal(result.ok, true, result.text);
      assert.match(result.text, /Would close 1/);
    }
    assert.equal(s.engine.deadLetters()[0]!.id, mail.id);
    assert.deepEqual(s.sends, []);
  } finally {
    writer.close();
  }
});

test("a move is refused without a fresh handoff file, while the lead is mid-turn, or on hold; nothing is started or stopped", async () => {
  const s = await server();
  let r = await s.move("T-lead");
  assert.equal(r.ok, false);
  assert.match(r.error!.message, /no handoff-<UTC date>\.md from the last 24 h in .*projects\/demo: have it write one first/);
  s.handoff(s.lead, 25 * HOUR);
  r = await s.move("T-lead");
  assert.match(r.error!.message, /no handoff-<UTC date>\.md from the last 24 h/, "a day-old file is not this move's handoff");
  s.handoff(s.lead);
  s.threads.get("T-lead")!.status = "active";
  r = await s.move("T-lead");
  assert.equal(r.error!.message, "bad_state: lead:demo is mid-turn (active): wait for idle, then move it");
  s.threads.get("T-lead")!.status = "idle";
  s.engine.setHold("demo", true);
  r = await s.move("T-lead");
  assert.match(r.error!.message, /demo is on hold: resume it first/);
  r = await s.move("T-kid1");
  assert.match(r.error!.message, /only the CoS or a lead moves to a fresh thread/);
  assert.equal(s.spawns.length, 0);
  assert.deepEqual(s.calls, [], "no stop, no archive, no update");
  assert.equal(s.engine.agentByAddress("lead:demo")!.threadId, "T-lead");
});

test("on a bb with create idempotency a move's create carries a key for the moving address, and the move completes the same way", async () => {
  const s = await server({ keyed: true });
  s.handoff(s.lead);
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(s.spawns.length, 1);
  assert.match(s.spawns[0]!.idempotencyKey, /^orch:lead:demo:[0-9a-f-]{36}$/);
  assert.equal(s.engine.agentByAddress("lead:demo")!.threadId, "T-new1");
  assert.equal(s.engine.pendingIntents().length, 0);
});

test("moving a lead starts the successor in the same folder with the lead's settings, re-parents its threads, and stops the old one without archiving", async () => {
  const s = await server();
  const file = s.handoff(s.lead);
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(s.spawns.length, 1);
  const sp = s.spawns[0]!;
  assert.deepEqual(sp.environment, { type: "host", hostId: "host-1", workspace: { type: "unmanaged", path: s.lead } }, "the lead's own folder, unmanaged");
  assert.equal(sp.projectId, "bbp-1");
  assert.equal(sp.title, "Lead · demo");
  assert.deepEqual(sp.pluginMetadata, { role: "lead", project: "demo", successorOf: "T-lead" });
  assert.ok(sp.prompt.startsWith("You are lead:demo") || /lead:demo/.test(sp.prompt.split("\n")[0]), "the lead brief");
  assert.ok(sp.prompt.trimEnd().endsWith(`Read ${file} before anything else.`), "then the handoff file");
  assert.equal(sp.providerId, "claude-code");
  const succ = s.engine.agentByAddress("lead:demo")!;
  assert.equal(succ.threadId, "T-new1");
  assert.deepEqual(r.result, {
    address: "lead:demo",
    threadId: "T-new1",
    from: "T-lead",
    handoff: file,
    already: false,
    children: [
      { threadId: "T-kid1", ok: true, why: null },
      { threadId: "T-kid2", ok: true, why: null },
    ],
    stop: "stopped",
    hidden: true,
    failed: [],
  });
  assert.deepEqual(touched(s.calls, "archive"), [], "nothing is archived");
  assert.deepEqual(touched(s.calls, "stop"), ["T-lead"], "only the old lead is stopped");
  // sidebar placement (placeSections, as after any start) only sets a thread's section
  const kidUpdates = s.calls.filter((c) => c.op === "update" && c.threadId.startsWith("T-kid")).map((c) => c.args as Record<string, unknown>).filter((u) => Object.keys(u).some((k) => k !== "threadId" && k !== "sectionId"));
  assert.deepEqual(
    kidUpdates,
    [
      { threadId: "T-kid1", parentThreadId: "T-new1" },
      { threadId: "T-kid2", parentNotifications: "stuck" },
      { threadId: "T-kid2", parentThreadId: "T-new1" },
      { threadId: "T-kid2", parentNotifications: "auto" },
    ],
    "children: only their parent changes; an auto child is off auto while it moves, so bb queues no removal notice on the old thread",
  );
  assert.equal(s.threads.get("T-kid2")!.parentNotifications, "auto", "each child keeps its notify level");
  assert.equal(s.threads.get("T-kid1")!.environmentId, "env-wt1", "and its worktree");
  assert.equal(s.threads.get("T-old")!.parentThreadId, "T-lead", "an archived child is left alone");
  assert.equal(s.threads.get("T-lead")!.visibility, "hidden");
  assert.equal(s.threads.get("T-lead")!.archivedAt, null, "the old thread is still there to read");
  assert.deepEqual(s.threads.get("T-new1")!.metadata, { role: "lead", project: "demo", successorOf: "T-lead", address: "lead:demo" });
});

test("a lead moved to Codex on purpose stays on Codex with its model and reasoning, whatever the configured default", async () => {
  for (const keyed of [false, true])
    for (const used of [undefined, 40, new Error("usage unreadable")]) {
      const s = await server({ keyed });
      s.threads.get("T-lead")!.providerId = "codex";
      s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "xhigh" });
      if (used !== undefined) s.usage.set("codex", used);
      s.handoff(s.lead);
      const r = await s.move("T-lead");
      assert.ok(r.ok, JSON.stringify(r));
      const sp = s.spawns[0]!;
      assert.deepEqual([sp.providerId, sp.model, sp.reasoningLevel], ["codex", "gpt-6-astra", "xhigh"], `keyed ${keyed}, usage ${used}`);
    }
});

// A successor on a capped or missing provider couldn't run, so the move starts on the configured provider instead.
for (const reason of ["at cap", "missing", "disabled", "missing its executable", "signed out"]) {
  test(`a Codex lead whose provider is ${reason} moves to the configured provider with its model and reasoning`, async () => {
    for (const keyed of [false, true]) {
      const s = await server({ keyed });
      s.threads.get("T-lead")!.providerId = "codex";
      s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "xhigh" });
      if (reason === "at cap") s.usage.set("codex", 100);
      if (reason === "missing") s.available.delete("codex");
      if (reason === "disabled") s.available.set("codex", false);
      if (reason === "missing its executable") s.modelErrors.set("codex", "missing_executable");
      if (reason === "signed out") s.modelErrors.set("codex", "auth_required");
      s.handoff(s.lead);
      const r = await s.move("T-lead");
      assert.ok(r.ok, JSON.stringify(r));
      const sp = s.spawns[0]!;
      assert.deepEqual([sp.providerId, sp.model, sp.reasoningLevel], ["claude-code", "claude-opus-5-5", "high"], `keyed ${keyed}`);
      assert.equal(s.engine.agentByAddress("lead:demo")!.threadId, "T-new1");
    }
  });
}

test("a retried move that takes the successor an interrupted fallback started records that successor's provider", async () => {
  const s = await server();
  s.threads.get("T-lead")!.providerId = "codex";
  s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "xhigh" });
  s.usage.set("codex", 100);
  s.handoff(s.lead);
  s.hooks.spawn = () => void (s.threads.get("T-lead")!.status = "active");
  assert.equal((await s.move("T-lead")).ok, false);
  s.hooks.spawn = undefined;
  s.threads.get("T-lead")!.status = "idle";
  s.usage.set("codex", 40);
  const again = await s.move("T-lead");
  assert.ok(again.ok, JSON.stringify(again));
  assert.equal(s.spawns.length, 1);
  const moved = s.db.prepare(`SELECT value, note FROM events WHERE kind = 'handoff'`).all();
  assert.deepEqual(moved.map((e: any) => [e.note, e.value]), [["codex", "claude-code"]]);
});

test("a capped Codex lead falling back to a pi model whose reasoning list lacks the old level starts on pi's own settings", async () => {
  for (const [leadReasoning, expected] of [["high", "high"], ["", undefined]] as const) {
    const s = await server({ settings: { leadProvider: "pi", leadModel: "baseten/zai-org/GLM-5.4", leadReasoning } });
    s.threads.get("T-lead")!.providerId = "codex";
    s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "xhigh" });
    s.usage.set("codex", 100);
    s.handoff(s.lead);
    const r = await s.move("T-lead");
    assert.ok(r.ok, JSON.stringify(r));
    const sp = s.spawns[0]!;
    assert.deepEqual([sp.providerId, sp.model, sp.reasoningLevel], ["pi", "baseten/zai-org/GLM-5.4", expected], "never the old thread's xhigh");
  }
});

const poolAccount = (provider: string, status: string, windows: [number, number | null][] = [], enabled = status !== "disabled") => ({
  id: `${provider}-${status}-${windows.length}`, provider, kind: "oauth", label: provider, email: "someone@example.com", enabled, priority: null, status, inFlight: 0,
  limitWindows: windows.map(([utilization, resetAt]) => ({ slot: "primary", windowMinutes: 300, utilization, status: null, resetAt })),
});
const later = () => Date.now() + 3_600_000;

// With the account pool, the host's own Codex login says little: the pool routes Codex to whichever enabled account is usable.
test("with the account pool, a Codex lead stays on Codex while one enabled pool account is usable, even if bb reads Codex as capped", async () => {
  for (const keyed of [false, true]) {
    const s = await server({ keyed });
    s.threads.get("T-lead")!.providerId = "codex";
    s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "xhigh" });
    s.usage.set("codex", 100);
    s.pool.status = { accounts: [poolAccount("codex", "exhausted"), poolAccount("codex", "ready", [[0.4, later()]]), poolAccount("claude", "exhausted")] };
    s.handoff(s.lead);
    const r = await s.move("T-lead");
    assert.ok(r.ok, JSON.stringify(r));
    const sp = s.spawns[0]!;
    assert.deepEqual([sp.providerId, sp.model, sp.reasoningLevel], ["codex", "gpt-6-astra", "xhigh"], `keyed ${keyed}`);
  }
});

test("with the account pool, a Codex lead moves to the configured provider when no enabled pool account is usable", async () => {
  for (const keyed of [false, true]) {
    const s = await server({ keyed });
    s.threads.get("T-lead")!.providerId = "codex";
    s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "xhigh" });
    s.pool.status = { accounts: [poolAccount("codex", "exhausted"), poolAccount("codex", "ready", [[0.2, null], [1, later()]]), poolAccount("codex", "disabled", [[0, null]]), poolAccount("claude", "ready")] };
    s.handoff(s.lead);
    const r = await s.move("T-lead");
    assert.ok(r.ok, JSON.stringify(r));
    const sp = s.spawns[0]!;
    assert.deepEqual([sp.providerId, sp.model, sp.reasoningLevel], ["claude-code", "claude-opus-5-5", "high"], `keyed ${keyed}`);
    assert.ok(s.pool.signals.length === 2 && s.pool.signals.every((x) => x instanceof AbortSignal && x === s.pool.signals[0]), "one deadline covers the list and the pool read");
    const logged = JSON.stringify([s.warns, s.logs, s.db.prepare(`SELECT * FROM events`).all(), s.sends]);
    assert.ok(!logged.includes("someone@example.com") && !logged.includes("codex-exhausted"), "the pool's account identities never reach a log, an event or a message");
  }
});

// A pool that can't be read says nothing about Codex: moving off it on a guess would undo the owner's choice.
test("with the account pool, a Codex lead stays on Codex when the pool can't be read or answers in an unexpected shape", async () => {
  for (const status of [new Error("pool is busy"), { accounts: [{ provider: "codex", enabled: "yes" }] }]) {
    const s = await server();
    s.threads.get("T-lead")!.providerId = "codex";
    s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "xhigh" });
    s.usage.set("codex", 100);
    s.pool.status = status;
    s.handoff(s.lead);
    const r = await s.move("T-lead");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(s.spawns[0]!.providerId, "codex", String(status));
  }
});

test("without the account pool, or with no enabled pool account for Codex, bb's own Codex usage decides as before", async () => {
  for (const [status, used, expected] of [
    [null, 100, "claude-code"], [null, 40, "codex"],
    [{ accounts: [poolAccount("claude", "ready"), poolAccount("codex", "disabled")] }, 100, "claude-code"],
    [{ accounts: [poolAccount("codex", "disabled")] }, 40, "codex"],
  ] as const) {
    const s = await server();
    s.threads.get("T-lead")!.providerId = "codex";
    s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "xhigh" });
    s.usage.set("codex", used);
    s.pool.status = status;
    s.handoff(s.lead);
    const r = await s.move("T-lead");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(s.spawns[0]!.providerId, expected, `pool ${JSON.stringify(status)}, usage ${used}`);
  }
});

test("a claude-code lead is judged on the pool's Claude accounts, not its Codex ones", async () => {
  for (const [accounts, used, expected] of [
    [[poolAccount("claude", "exhausted"), poolAccount("claude", "ready", [[1, later()]]), poolAccount("codex", "ready")], undefined, "codex"],
    [[poolAccount("claude", "exhausted"), poolAccount("claude", "ready", [[0.3, later()]]), poolAccount("codex", "exhausted")], 100, "claude-code"],
  ] as const) {
    const s = await server({ settings: { leadProvider: "codex", leadModel: "gpt-6-astra", leadReasoning: "high" } });
    s.ran.set("T-lead", { model: "claude-opus-5-5", reasoningLevel: "high" });
    if (used !== undefined) s.usage.set("claude-code", used);
    s.pool.status = { accounts };
    s.handoff(s.lead);
    const r = await s.move("T-lead");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(s.spawns[0]!.providerId, expected, JSON.stringify(accounts.map((a) => a.status)));
  }
});

test("a pool plugin that is installed but disabled leaves the decision to bb's own usage reading", async () => {
  for (const [used, expected] of [[100, "claude-code"], [40, "codex"]] as const) {
    const s = await server();
    s.threads.get("T-lead")!.providerId = "codex";
    s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "xhigh" });
    s.usage.set("codex", used);
    s.pool.status = { accounts: [poolAccount("codex", "ready", [[0.1, later()]])] };
    s.pool.list = { plugins: [{ id: "account-pool", enabled: false }] };
    s.handoff(s.lead);
    const r = await s.move("T-lead");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(s.spawns[0]!.providerId, expected, `usage ${used}`);
  }
});

// bb's plugin list failing can't tell "no pool" from "pool unreadable", so it keeps the provider like any failed read.
test("a plugin list that rejects, throws, answers without a plugins field, or is missing keeps a Codex lead on Codex", async () => {
  for (const list of [new Error("bb is busy"), "throws", {}, { plugins: null }, "absent"]) {
    const s = await server();
    s.threads.get("T-lead")!.providerId = "codex";
    s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "xhigh" });
    s.usage.set("codex", 100);
    s.pool.status = { accounts: [poolAccount("codex", "exhausted")] };
    s.pool.list = list;
    s.handoff(s.lead);
    const r = await s.move("T-lead");
    assert.ok(r.ok, `${String(list)}: ${JSON.stringify(r)}`);
    assert.equal(s.spawns[0]!.providerId, "codex", String(list));
  }
});

test("a full pool window whose reset has passed is usable again, and an account without windows is judged on its status", async () => {
  for (const [accounts, expected] of [
    [[poolAccount("codex", "ready", [[1, Date.now() - 60_000]])], "codex"],
    [[poolAccount("codex", "exhausted"), { ...poolAccount("codex", "ready"), kind: "api-key", limitWindows: undefined }], "codex"],
    [[poolAccount("codex", "exhausted"), { ...poolAccount("codex", "exhausted"), id: "key", kind: "api-key", limitWindows: undefined }], "claude-code"],
  ] as const) {
    const s = await server();
    s.threads.get("T-lead")!.providerId = "codex";
    s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "xhigh" });
    s.usage.set("codex", 100);
    s.pool.status = { accounts };
    s.handoff(s.lead);
    const r = await s.move("T-lead");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(s.spawns[0]!.providerId, expected, JSON.stringify(accounts));
  }
});

// bb reports a reasoning level for a thread whose model lists none of it (pi's default "medium"); carrying it refused the move.
test("a lead kept on its provider drops a carried reasoning level its model doesn't list, and keeps one it does", async () => {
  for (const settings of [{}, { leadProvider: "pi", leadModel: "baseten/zai-org/GLM-5.4", leadReasoning: "" }])
    for (const [carried, expected] of [["xhigh", undefined], ["high", "high"]] as const) {
      const s = await server({ settings });
      s.threads.get("T-lead")!.providerId = "pi";
      s.ran.set("T-lead", { model: "baseten/zai-org/GLM-5.4", reasoningLevel: carried });
      s.handoff(s.lead);
      const r = await s.move("T-lead");
      assert.ok(r.ok, JSON.stringify(r));
      const sp = s.spawns[0]!;
      assert.deepEqual([sp.providerId, sp.model, sp.reasoningLevel], ["pi", "baseten/zai-org/GLM-5.4", expected], `${JSON.stringify(settings)} carrying ${carried}`);
      assert.equal(s.warns.some((w) => w.includes(`reasoning ${carried}`)), expected === undefined, "a dropped level is never silent");
    }
});

test("a configured reasoning level the model doesn't list is still refused, whether the move falls back or keeps the provider", async () => {
  const pi = { leadProvider: "pi", leadModel: "baseten/zai-org/GLM-5.4", leadReasoning: "xhigh" };
  const cases: [string, string, { model: string; reasoningLevel: string | null } | Error, number][] = [
    ["capped codex falling back to pi", "codex", { model: "gpt-6-astra", reasoningLevel: "high" }, 100],
    ["pi kept, old level unread", "pi", { model: "baseten/zai-org/GLM-5.4", reasoningLevel: null }, 0],
    ["pi kept, old thread unread", "pi", new Error("bb is busy"), 0],
  ];
  for (const [name, provider, ran, used] of cases) {
    const s = await server({ settings: pi });
    s.threads.get("T-lead")!.providerId = provider;
    s.ran.set("T-lead", ran);
    s.usage.set("codex", used);
    s.handoff(s.lead);
    const r = await s.move("T-lead");
    assert.equal(r.ok, false, name);
    assert.match(JSON.stringify(r), /reasoning xhigh is unsupported/, name);
    assert.equal(s.spawns.length, 0, name);
  }
});

test("when the old thread's model can't be read, the move falls back to the configured model and reasoning", async () => {
  for (const unread of [null, new Error("bb is busy")]) {
    const s = await server();
    if (unread) s.ran.set("T-lead", unread);
    s.handoff(s.lead);
    const r = await s.move("T-lead");
    assert.ok(r.ok, JSON.stringify(r));
    const sp = s.spawns[0]!;
    assert.deepEqual([sp.providerId, sp.model, sp.reasoningLevel], ["claude-code", "claude-opus-5-5", "high"], String(unread));
  }
});

test("config fills only what the old thread doesn't say, and never another provider's model", () => {
  const cfg = { provider: "claude-code", model: "claude-opus-5-5", reasoning: "high" };
  assert.deepEqual(moveSelection("codex", { model: "gpt-6-astra", reasoningLevel: "xhigh" }, cfg), { provider: "codex", model: "gpt-6-astra", reasoning: "xhigh", carried: true });
  assert.deepEqual(moveSelection("codex", null, cfg), { provider: "codex", model: "", reasoning: "", carried: false }, "codex's own default, not claude-opus-5-5");
  assert.deepEqual(moveSelection("claude-code", { model: "claude-sonnet-5-5", reasoningLevel: null }, cfg), { provider: "claude-code", model: "claude-sonnet-5-5", reasoning: "high", carried: false }, "the configured level is not the old thread's");
  assert.deepEqual(moveSelection(null, { model: "gpt-6-astra", reasoningLevel: "xhigh" }, cfg), { ...cfg, carried: false }, "no provider read: all of config");
});

test("with no configured provider, a move carries the old provider and what it ran over", async () => {
  const none = { provider: "", model: "", reasoning: "" };
  assert.deepEqual(moveSelection("codex", { model: "gpt-6-astra", reasoningLevel: "xhigh" }, none), { provider: "codex", model: "gpt-6-astra", reasoning: "xhigh", carried: true });
  assert.deepEqual(moveSelection("codex", null, none), { provider: "codex", model: "", reasoning: "", carried: false });
  const s = await server({ settings: { leadProvider: "", leadModel: "", leadReasoning: "" } });
  s.threads.get("T-lead")!.providerId = "codex";
  s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "xhigh" });
  s.handoff(s.lead);
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  const sp = s.spawns[0]!;
  assert.deepEqual([sp.providerId, sp.model, sp.reasoningLevel], ["codex", "gpt-6-astra", "xhigh"]);
});

test("after the move a child's orch_report and orch_ask reach the new lead thread", async () => {
  const s = await server();
  s.handoff(s.lead);
  assert.ok((await s.move("T-lead")).ok);
  assert.ok((await s.call("orch_report", { title: "Built it", body: "tests pass" }, "T-kid1")).ok);
  const asked = await s.call("orch_ask", { title: "Which?", question: "A or B?", options: [{ label: "A" }, { label: "B" }] }, "T-kid2");
  assert.ok(asked.ok, asked.text);
  const inbox = (JSON.parse((await s.call("orch_inbox", {}, "T-new1")).text) as { text: string }).text;
  assert.match(inbox, /report: "Built it"/);
  assert.match(inbox, /A or B\?/);
  assert.deepEqual(s.sends.filter((x) => x.threadId === "T-lead"), [], "nothing reaches the old lead");
  const kidAsks = await s.call("orch_send", { to: "lead:demo", text: "a note" }, "T-kid1");
  assert.ok(kidAsks.ok, kidAsks.text);
});

test("a retry finishes the same move: no second successor, and a child bb refused the first time is re-parented", async () => {
  const s = await server();
  s.handoff(s.lead);
  s.failUpdate.add("T-kid2");
  const first = await s.move("T-lead");
  assert.ok(first.ok);
  assert.deepEqual(first.result.children[1], { threadId: "T-kid2", ok: false, why: "bb is busy" });
  assert.deepEqual(first.result.failed, ["T-kid2 not under the new thread: bb is busy"], "the route names what failed");
  assert.deepEqual(s.engine.unfinishedMoves().map((m) => [m.from, m.failed]), [["T-lead", ["T-kid2 not under the new thread: bb is busy"]]], "and it is kept for the Retry");
  assert.ok(s.engine.board().some((b) => b.title === "lead:demo: the move to a fresh thread didn't finish"));
  assert.deepEqual((await s.rpc.board!()).moves, [{ from: "T-lead", to: "T-new1", address: "lead:demo", failed: ["T-kid2 not under the new thread: bb is busy"] }], "the Projects page gets it, keyed to the old thread");
  s.failUpdate.clear();
  const again = await s.move("T-lead");
  assert.ok(again.ok);
  assert.equal(again.result.already, true);
  assert.equal(again.result.threadId, "T-new1");
  assert.deepEqual(
    again.result.children,
    [
      { threadId: "T-kid2", ok: true, why: null },
      { threadId: "T-kid1", ok: true, why: null },
    ],
    "the child bb refused is re-parented, and the one moved the first time is checked again",
  );
  const kid1 = s.calls.filter((c) => c.op === "update" && c.threadId === "T-kid1" && ("parentThreadId" in (c.args as object) || "parentNotifications" in (c.args as object)));
  assert.equal(kid1.length, 1, "without being changed again");
  assert.deepEqual(again.result.failed, []);
  assert.deepEqual(s.engine.unfinishedMoves(), [], "a finished retry clears it");
  assert.deepEqual((await s.rpc.board!()).moves, []);
  assert.equal(s.spawns.length, 1, "one successor");
  assert.equal(s.threads.get("T-kid2")!.parentThreadId, "T-new1");
  assert.deepEqual(touched(s.calls, "archive"), []);
  s.threads.get("T-new1")!.status = "idle";
  const byCos = await s.call("orch_move_fresh", { who: "lead:demo" }, "T-cos");
  assert.deepEqual(byCos, { ok: false, text: "bad_state: lead:demo is already on a fresh thread (T-new1); its handoff file is older than that thread" }, "the same handoff file can't move the successor again");
  assert.equal(s.spawns.length, 1);
});

test("a successor bb started for a move the plugin never finished is taken, not started again", async () => {
  const s = await server();
  s.handoff(s.lead);
  s.threads.set("T-orphan", { id: "T-orphan", projectId: "bbp-1", environmentId: "env-lead", status: "idle", archivedAt: null, parentThreadId: null, parentNotifications: "stuck", visibility: "visible", title: "Lead · demo", providerId: "claude-code", metadata: { role: "lead", project: "demo", successorOf: "T-lead" } });
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(s.spawns.length, 0);
  assert.equal(s.engine.agentByAddress("lead:demo")!.threadId, "T-orphan");
});

test("the CoS moves a lead with orch_move_fresh; nobody else can", async () => {
  const s = await server();
  s.handoff(s.lead);
  assert.deepEqual(await s.call("orch_move_fresh", { who: "lead:demo" }, "T-lead"), { ok: false, text: "forbidden: CoS only" });
  const r = await s.call("orch_move_fresh", { who: "lead:demo" }, "T-cos");
  assert.ok(r.ok, r.text);
  assert.match(r.text, /^lead:demo is now T-new1, told to read .*handoff-2026-12-01\.md first\. 2 of 2 thread\(s\) now report under it in bb\. T-lead is stopped and hidden, never archived\.$/);
});

const cliMove = ["move-fresh", "lead:demo"];
const codexSuccessor = ["--provider", "codex", "--model", "gpt-6.3-astra", "--reasoning", "high"];

test("CLI move-fresh from a terminal uses the existing successor selection", async () => {
  const s = await server();
  s.ran.set("T-lead", { model: "claude-sonnet-5-5", reasoningLevel: "medium" });
  s.handoff(s.lead);
  const r = await s.cli(cliMove);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout!, /^lead:demo is now T-new1, told to read .*handoff-2026-12-01\.md first\. 2 of 2 thread\(s\) now report under it in bb\. T-lead is stopped and hidden, never archived\.\n$/);
  assert.equal(s.engine.liveAt("lead:demo")!.threadId, "T-new1");
  assert.equal(s.spawns.length, 1);
  const { providerId, model, reasoningLevel } = s.spawns[0]!;
  assert.deepEqual([providerId, model, reasoningLevel], ["claude-code", "claude-sonnet-5-5", "medium"]);
});

test("CLI move-fresh starts on the explicit provider, model and reasoning even when the provider is capped", async () => {
  const s = await server();
  s.usage.set("codex", 100);
  s.handoff(s.lead);
  const r = await s.cli([...cliMove, ...codexSuccessor]);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(s.spawns.length, 1);
  const { providerId, model, reasoningLevel } = s.spawns[0]!;
  assert.deepEqual([providerId, model, reasoningLevel], ["codex", "gpt-6.3-astra", "high"]);
});

test("CLI move-fresh validates explicit selections and flag pairs before creating threads", async () => {
  const s = await server();
  s.handoff(s.lead);
  for (const [flags, message] of [
    [["--provider", "codex", "--model", "unknown-model"], /model unknown-model is unavailable for codex/],
    [["--provider", "unknown-provider", "--model", "gpt-6.3-astra"], /provider unknown-provider is unavailable/],
    [["--provider", "codex", "--model", "gpt-6.3-astra", "--reasoning", "unknown-level"], /reasoning unknown-level is unsupported/],
    [["--provider", "codex"], /--provider.*--model/],
    [["--model", "gpt-6.3-astra"], /--provider.*--model/],
    [["--reasoning", "high"], /--provider.*--model/],
    [[...codexSuccessor.slice(0, 4), "--reasoning"], /--reasoning/],
  ] as const) {
    const r = await s.cli([...cliMove, ...flags]);
    assert.equal(r.exitCode, 1, flags.join(" "));
    assert.match(r.stderr!, message);
  }
  assert.equal(s.spawns.length, 0);
  assert.equal(s.engine.moveOf("T-lead"), null);
  const r = await s.cli([...cliMove, ...codexSuccessor.slice(0, 4)]);
  assert.equal(r.exitCode, 0, r.stderr);
  assert.deepEqual([s.spawns[0]!.providerId, s.spawns[0]!.model, s.spawns[0]!.reasoningLevel], ["codex", "gpt-6.3-astra", undefined]);
});

test("CLI move-fresh refuses lead and unregistered callers and allows the live CoS", async () => {
  const s = await server();
  s.handoff(s.lead);
  for (const from of ["T-lead", "T-kid1", "T-unregistered"]) {
    const r = await s.cli(cliMove, from);
    assert.equal(r.exitCode, 1, from);
    assert.match(r.stderr!, /forbidden/);
  }
  assert.equal(s.spawns.length, 0);
  const r = await s.cli(cliMove, "T-cos");
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(s.engine.liveAt("lead:demo")!.threadId, "T-new1");
});

test("CLI move-fresh accepts only a live lead address", async () => {
  const s = await server();
  s.handoff(s.lead);
  s.handoff(s.cosFolder);
  s.engine.register("T-archived", "lead", "archived");
  s.engine.setStatus("T-archived", "archived");
  for (const args of [[], ["cos"], ["T-lead"], ["thread:demo:1"], ["steward"], ["lead:missing"], ["lead:archived"]]) {
    const r = await s.cli(["move-fresh", ...args]);
    assert.equal(r.exitCode, 1, args.join(" "));
    assert.equal(r.stdout, "");
  }
  assert.equal(s.spawns.length, 0);
  assert.deepEqual(s.calls, []);
});

test("CLI move-fresh reports the existing handoff, mid-turn, hold and batchInbox refusals on stderr", async () => {
  const s = await server();
  const withoutBatch = await server({ batchInbox: false });
  const refused = async (host: typeof s, message: RegExp) => {
    const r = await host.cli(cliMove);
    assert.equal(r.exitCode, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr!, message);
  };
  await refused(s, /no handoff-<UTC date>\.md from the last 24 h/);
  s.handoff(s.lead);
  s.threads.get("T-lead")!.status = "active";
  await refused(s, /lead:demo is mid-turn \(active\): wait for idle, then move it/);
  s.threads.get("T-lead")!.status = "idle";
  s.engine.setHold("demo", true);
  await refused(s, /demo is on hold: resume it first/);
  await refused(withoutBatch, /turn on batchInbox to move/);
  assert.equal(s.spawns.length + withoutBatch.spawns.length, 0);
  assert.deepEqual(s.calls, []);
});

test("CLI move-fresh audits successful and refused calls on the Board", async () => {
  const s = await server();
  await s.cli(cliMove, "T-lead");
  s.handoff(s.lead);
  await s.cli(cliMove);
  const notices = s.engine.board().filter((row) => row.kind === "notice" && row.title.startsWith("CLI: bb orchestrator move-fresh"));
  assert.equal(notices.length, 2);
  assert.ok(notices.some((row) => row.body.includes("lead:demo")));
  assert.ok(notices.some((row) => row.body.includes("terminal")));
});

test("CLI move-fresh retries the same successor when the move is interrupted before or after takeover", async () => {
  for (const afterTakeover of [false, true]) {
    const s = await server();
    s.handoff(s.lead);
    if (afterTakeover) s.failUpdate.add("T-kid2");
    else s.hooks.spawn = () => void s.running.add("T-lead");
    const first = await s.cli([...cliMove, ...codexSuccessor]);
    assert.equal(first.exitCode, afterTakeover ? 0 : 1, first.stderr);
    if (afterTakeover) assert.match(first.stdout!, /Not finished/);
    else assert.match(first.stderr!, /went mid-turn/);
    s.failUpdate.clear();
    s.running.clear();
    const retry = await s.cli([...cliMove, "--provider", "claude-code", "--model", "claude-opus-5-5"]);
    assert.equal(retry.exitCode, 0, retry.stderr);
    assert.equal(s.spawns.length, 1);
    assert.equal(s.engine.liveAt("lead:demo")!.threadId, "T-new1");
    assert.equal(s.engine.successorOf("T-lead")!.threadId, "T-new1");
    assert.deepEqual(s.engine.unfinishedMoves(), []);
  }
});

test("CLI status --json reports live lead fields and each source of open work", async () => {
  const s = await server();
  s.handoff(s.lead);
  s.ran.set("T-lead", { model: "claude-sonnet-5-5", reasoningLevel: "medium" });
  s.add({ id: "T-busy", environmentId: "env-wt1", providerId: "codex", status: "starting" });
  const busy = s.engine.register("T-busy", "lead", "busy");
  s.engine.setStatus("T-busy", "idle");
  s.engine.setHold("busy", true);
  s.ran.set("T-busy", { model: "gpt-6.3-astra", reasoningLevel: "high" });
  s.add({ id: "T-archived", archivedAt: 1 });
  s.engine.register("T-archived", "lead", "archived");
  s.engine.setStatus("T-archived", "archived");
  const status = async () => {
    const r = await s.cli(["status", "--json"]);
    assert.equal(r.exitCode, 0, r.stderr);
    const result = JSON.parse(r.stdout!);
    result.leads.sort((a: { address: string }, b: { address: string }) => a.address.localeCompare(b.address));
    return result;
  };
  const leads = [
    { address: "lead:busy", threadId: "T-busy", threadStatus: "starting", midTurn: true, held: true, openWork: false, handoffFresh: false, provider: "codex", model: "gpt-6.3-astra" },
    { address: "lead:demo", threadId: "T-lead", threadStatus: "idle", midTurn: false, held: false, openWork: true, handoffFresh: true, provider: "claude-code", model: "claude-sonnet-5-5" },
  ];
  assert.deepEqual(await status(), { leads });
  s.engine.publishStatus(busy, statusParams.parse({ goal: "Ship it", steps: [{ title: "Build", state: "current" }] }));
  s.engine.setStatus("T-kid1", "archived");
  s.engine.setStatus("T-kid2", "archived");
  s.handoff(s.lead, HOUR);
  leads[0]!.openWork = true;
  leads[1]!.openWork = false;
  leads[1]!.handoffFresh = false;
  assert.deepEqual(await status(), { leads });
  s.engine.send(s.engine.liveAt("cos")!, "lead:demo", "Follow up", null, null, { severity: "INFO" });
  leads[1]!.openWork = true;
  assert.deepEqual(await status(), { leads });
});

test("a pinned lead's successor takes its place in Pinned, wherever it sat, and the old thread is unpinned", async () => {
  for (const order of [["T-cos", "T-lead", "T-side"], ["T-lead", "T-cos", "T-side"], ["T-cos", "T-side", "T-lead"], ["T-lead"]]) {
    const s = await server();
    s.add({ id: "T-side" });
    s.pinAs(order);
    s.handoff(s.lead);
    const r = await s.call("orch_move_fresh", { who: "lead:demo" }, "T-cos");
    assert.ok(r.ok, r.text);
    assert.match(r.text, / T-new1 is pinned in its place\.$/, `${order}`);
    assert.deepEqual(s.pinOrder(), order.map((id) => (id === "T-lead" ? "T-new1" : id)), `${order}: the successor sits where the old lead sat`);
    assert.deepEqual(s.pinned, s.pinOrder(), `${order}: the old lead, now hidden, holds no pin`);
    assert.equal(s.threads.get("T-lead")!.pinnedAt, null, `${order}`);
    assert.deepEqual(touched(s.calls, "pin"), ["T-new1"], `${order}: pinned once`);
    assert.deepEqual(touched(s.calls, "unpin"), ["T-lead"], `${order}`);
    assert.deepEqual(s.calls.filter((c) => c.op === "reorder").at(-1)!.args, { previousThreadId: "T-lead", nextThreadId: order[order.indexOf("T-lead") + 1] ?? null }, `${order}: keyed between both real neighbours`);
    assert.equal(s.engine.agentByAddress("lead:demo")!.threadId, "T-new1");
  }
});

test("a lead that wasn't pinned leaves no pin: bb's pins aren't touched", async () => {
  const s = await server();
  s.pinAs(["T-cos"]);
  s.handoff(s.lead);
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal("pin" in r.result, false);
  assert.deepEqual(s.pinned, ["T-cos"]);
  assert.deepEqual(s.calls.filter((c) => ["pin", "unpin", "reorder"].includes(c.op)), []);
});

test("a pin bb refuses never fails the move: the result says why, and a retry carries the pin", async () => {
  const s = await server();
  s.add({ id: "T-side" });
  s.pinAs(["T-cos", "T-lead", "T-side"]);
  s.handoff(s.lead);
  s.failPin.add("pin:T-new1");
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.result.pin, "T-new1 is not pinned: bb is busy; T-lead keeps its pin.");
  assert.deepEqual([r.result.failed, r.result.stop, r.result.hidden], [[], "stopped", true], "the rest of the move finished");
  assert.deepEqual(s.engine.unfinishedMoves(), []);
  assert.equal(s.engine.agentByAddress("lead:demo")!.threadId, "T-new1");
  assert.equal(typeof s.threads.get("T-lead")!.pinnedAt, "number", "the old pin stays for a retry");
  assert.deepEqual(touched(s.calls, "unpin"), []);
  s.failPin.clear();
  const again = await s.move("T-lead");
  assert.ok(again.ok && again.result.already, JSON.stringify(again));
  assert.equal(again.result.pin, "T-new1 is pinned, but not in T-lead's place: Pinned thread order changed.", "the hidden old thread is out of bb's order");
  assert.deepEqual(s.pinOrder(), ["T-new1", "T-cos", "T-side"]);
  assert.equal(s.threads.get("T-lead")!.pinnedAt, null);
});

test("a reorder or unpin bb refuses leaves the successor pinned, and the move finished", async () => {
  for (const [fail, pin, order] of [
    ["reorder:T-new1", "T-new1 is pinned, but not in T-lead's place: bb is busy.", ["T-new1", "T-cos", "T-side"]],
    ["unpin:T-lead", "T-new1 is pinned in its place; T-lead is still pinned: bb is busy.", ["T-cos", "T-new1", "T-side"]],
  ] as const) {
    const s = await server();
    s.add({ id: "T-side" });
    s.pinAs(["T-cos", "T-lead", "T-side"]);
    s.handoff(s.lead);
    s.failPin.add(fail);
    const r = await s.move("T-lead");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.result.pin, pin);
    assert.deepEqual(r.result.failed, [], fail);
    assert.deepEqual(s.pinOrder(), order, fail);
  }
});

test("a retry of a move that carried the pin pins nothing twice", async () => {
  const s = await server();
  s.add({ id: "T-side" });
  s.pinAs(["T-cos", "T-lead", "T-side"]);
  s.handoff(s.lead);
  s.failUpdate.add("T-kid2");
  const first = await s.move("T-lead");
  assert.equal(first.result.pin, "T-new1 is pinned in its place.");
  assert.equal(first.result.failed.length, 1);
  s.failUpdate.clear();
  const pinCalls = s.calls.filter((c) => ["pin", "unpin", "reorder"].includes(c.op)).length;
  const again = await s.move("T-lead");
  assert.ok(again.ok && again.result.already && again.result.failed.length === 0, JSON.stringify(again));
  assert.equal("pin" in again.result, false, "the old thread holds no pin any more");
  assert.equal(s.calls.filter((c) => ["pin", "unpin", "reorder"].includes(c.op)).length, pinCalls, "no second pin");
  assert.deepEqual(s.pinOrder(), ["T-cos", "T-new1", "T-side"]);
});

test("the CoS moves itself mid-turn: the old CoS is stopped only when that turn ends", async () => {
  const s = await server();
  s.handoff(s.cosFolder);
  s.threads.get("T-cos")!.status = "active";
  const r = await s.call("orch_move_fresh", { who: "cos" }, "T-cos");
  assert.ok(r.ok, r.text);
  assert.match(r.text, /T-cos is stopped when this turn ends and hidden/);
  const sp = s.spawns[0]!;
  assert.deepEqual(sp.environment, { type: "host", hostId: "host-1", workspace: { type: "unmanaged", path: s.cosFolder } });
  assert.equal(sp.projectId, "bbp-home");
  assert.match(sp.prompt, /Chief of Staff/);
  assert.equal(s.engine.agentByAddress("cos")!.threadId, "T-new1");
  assert.deepEqual(touched(s.calls, "stop"), [], "its own turn is not cut off");
  await s.handlers.get("message.dispatched")!({ entry: { id: "q-steer", threadId: "T-cos", content: [{ type: "text", text: "steer", mentions: [] }], senderThreadId: null } });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(touched(s.calls, "stop"), [], "nor by a message joining that turn");
  await s.handlers.get("thread.idle")!({ thread: { id: "T-cos", status: "idle" }, lastAssistantText: "moved" });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(touched(s.calls, "stop"), ["T-cos"], "stopped at the end of its turn");
  await s.handlers.get("thread.idle")!({ thread: { id: "T-kid1", status: "idle" }, lastAssistantText: "" });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(touched(s.calls, "stop"), ["T-cos"], "another thread's turn end stops nothing");
  assert.deepEqual(touched(s.calls, "archive"), []);
});

test("a thread retired by an ordinary handoff is never stopped or re-parented by a move retry", async () => {
  const s = await server();
  s.engine.takeOver("T-kid1", "T-kid1b", "handoff");
  s.engine.takeOver("T-lead", "T-lead-h", "handoff");
  for (const id of ["T-kid1", "T-lead"]) {
    const r = await s.move(id);
    assert.equal(r.ok, false, id);
  }
  assert.match((await s.move("T-kid1")).error!.message, /only the CoS or a lead/);
  assert.match((await s.move("T-lead")).error!.message, /not the thread of a live CoS or lead/);
  assert.deepEqual(s.calls, [], "nothing stopped, hidden or re-parented");
  assert.equal(s.spawns.length, 0);
});

test("a lead that starts a turn while the move spawns keeps its role; the next move takes the stopped thread and sends its first prompt again", async () => {
  const s = await server();
  const file = s.handoff(s.lead);
  s.hooks.spawn = () => {
    s.threads.get("T-lead")!.status = "active";
  };
  let promptAtStop: string | undefined;
  s.hooks.stop = (id) => {
    if (id === "T-new1") promptAtStop = s.engine.moveOf("T-lead")!.prompt;
  };
  const r = await s.move("T-lead");
  assert.equal(r.ok, false);
  assert.match(r.error!.message, /lead:demo went mid-turn \(active\) during the move: wait for idle/);
  assert.equal(promptAtStop, "interrupted", "the resend is on record before the successor is stopped, so a reload in between still resends");
  assert.equal(s.dispatches("T-lead"), "proceed", "bb starts turns on the lead again");
  assert.equal(s.dispatch.rechecks, 1, "and re-attempts what it held during the move");
  assert.equal(s.engine.agentByAddress("lead:demo")!.threadId, "T-lead", "the takeover never committed");
  assert.deepEqual(touched(s.calls, "stop"), ["T-new1"], "the unregistered successor is stopped, the busy lead is not");
  assert.equal(s.threads.get("T-new1")!.visibility, "hidden");
  assert.equal(s.engine.moveOf("T-lead")!.prompt, "interrupted");
  s.hooks.spawn = undefined;
  s.threads.get("T-lead")!.status = "idle";
  const again = await s.move("T-lead");
  assert.ok(again.ok, JSON.stringify(again));
  assert.equal(s.spawns.length, 1, "no second successor");
  assert.equal(again.result.threadId, "T-new1");
  assert.equal(s.threads.get("T-new1")!.visibility, "visible");
  const resent = s.sends.filter((x) => x.threadId === "T-new1").map((x) => x.text);
  assert.equal(resent.length, 1, "its cut-off first prompt is sent once, after it took the role");
  assert.ok(resent[0]!.trimEnd().endsWith(`Read ${file} before anything else.`));
  assert.equal(s.engine.moveOf("T-lead")!.prompt, "resent");
});

test("with per-message delivery a move is refused before anything starts", async () => {
  const s = await server({ batchInbox: false });
  s.handoff(s.lead);
  const r = await s.move("T-lead");
  assert.match(r.error!.message, /turn on batchInbox to move/);
  assert.equal(s.spawns.length, 0);
  assert.deepEqual(s.calls, []);
});

test("a wake bb still holds queued on the old thread is removed, so it never runs there", async () => {
  const s = await server();
  s.handoff(s.lead);
  s.db
    .prepare(`INSERT INTO inbox_wake_log (recipient, thread_id, token, attempt, at, delivery, queued_id, items, actionable) VALUES ('lead:demo', 'T-lead', 'tok', 1, ?, 'queued', 'q-7', 1, 1)`)
    .run(Date.now());
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(s.unqueued, [{ threadId: "T-lead", queuedMessageId: "q-7" }]);
  assert.equal((s.db.prepare(`SELECT delivery FROM inbox_wake_log WHERE queued_id = 'q-7'`).get() as { delivery: string }).delivery, "cancelled");
});

test("a lead the CoS adopted keeps the CoS as its bb parent, at the same notify level", async () => {
  const s = await server();
  Object.assign(s.threads.get("T-lead")!, { parentThreadId: "T-cos", parentNotifications: "off" });
  s.handoff(s.lead);
  assert.ok((await s.move("T-lead")).ok);
  assert.deepEqual([s.spawns[0]!.parentThreadId, s.spawns[0]!.parentNotifications], ["T-cos", "off"]);
});

test("a thread the old lead was starting as the move committed is registered and parented under the successor", async () => {
  const s = await server();
  s.handoff(s.lead);
  const lead = s.engine.agentByThread("T-lead")!;
  const plan = s.engine.ask(lead, { title: "Plan", question: "Start one?", options: [{ label: "Go" }, { label: "Wait" }], kind: "plan", threads: 1 });
  s.engine.triageAskPerson(s.engine.agentByThread("T-cos")!, plan.id, { question: "Start one?", options: [{ label: "Go" }, { label: "Wait" }], allowText: false });
  s.engine.personAnswer(plan.id, s.engine.needsYou().cards[0]!.rev, "1", null, "desktop");
  s.hooks.spawn = () => {
    s.hooks.spawn = undefined;
    s.engine.moveRole("T-lead", "T-lead2", "handoff");
  };
  const r = await s.call("orch_spawn_thread", { plan: plan.id, title: "kid", prompt: "do it", model: "claude-opus-5-5" }, "T-lead");
  assert.ok(r.ok, r.text);
  const kid = s.engine.agentByThread("T-new1")!;
  assert.equal(kid.parentThreadId, "T-lead2");
  assert.equal(s.threads.get("T-new1")!.parentThreadId, "T-lead2");
});

test("a CoS that moved itself and whose turn end the plugin missed is stopped at the next start", async () => {
  const s = await server();
  s.handoff(s.cosFolder);
  s.threads.get("T-cos")!.status = "active";
  assert.ok((await s.call("orch_move_fresh", { who: "cos" }, "T-cos")).ok);
  assert.deepEqual(s.engine.pendingMoveStops(), ["T-cos"]);
  const start = async () => {
    const stop = new AbortController();
    const clock = s.services.get("clock")!.start(stop.signal);
    await new Promise((r) => setTimeout(r, 300));
    stop.abort();
    await clock;
  };
  await start();
  assert.deepEqual(touched(s.calls, "stop"), [], "still mid-turn: left to its turn end");
  s.threads.get("T-cos")!.status = "idle";
  await start();
  assert.deepEqual(touched(s.calls, "stop"), ["T-cos"]);
  assert.deepEqual(s.engine.pendingMoveStops(), []);
});

/** Lets every flush and send the handlers started run to the end. */
const settle = () => new Promise((r) => setTimeout(r, 50));

test("a flush that starts between the commit-time idle check and the takeover never sends to the old lead, and the successor gets the mail once", async () => {
  const s = await server();
  s.handoff(s.lead);
  const cos = s.engine.agentByAddress("cos")!;
  s.engine.send(cos, "lead:demo", "mail for whichever thread holds the lead", null, null, { severity: "ACTION" });
  s.engine.batch.sync();
  s.db.prepare(`INSERT INTO inbox_wakes (recipient, token, state, due_at, through_seq) VALUES ('lead:demo', 'race', 'pending', 0, 1)`).run();
  // A child's event lands in each gap the move awaits around reading the old thread: it flushes the inbox right then.
  s.hooks.get = (id) => {
    if (id !== "T-lead") return;
    let hop: () => void = () => void s.handlers.get("thread.active")!({ thread: { id: "T-kid1" } });
    for (let i = 0; i < 4; i++) {
      const next = hop;
      hop = () => queueMicrotask(next);
    }
    hop();
  };
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  s.hooks.get = undefined;
  s.db.prepare(`UPDATE inbox_wakes SET due_at = 0`).run();
  s.threads.get("T-new1")!.status = "idle";
  await s.handlers.get("thread.idle")!({ thread: { id: "T-new1", status: "idle" }, lastAssistantText: "" });
  await settle();
  const got = (id: string) => s.sends.filter((x) => x.threadId === id && x.text.includes("mail for whichever thread holds the lead")).length;
  assert.equal(got("T-lead"), 0, "no digest to the retired thread");
  assert.equal(got("T-new1"), 1, "one digest to the successor");
});

test("a child's notice bb holds for the lead during the move goes to the successor and never starts the old thread", async () => {
  const s = await server();
  s.handoff(s.lead);
  const notice = (id: string, text: string) => ({ id, content: [{ type: "text", text, mentions: [] }], senderThreadId: null });
  s.hooks.spawn = () => {
    assert.equal(s.dispatches("T-lead"), "wait", "bb holds a turn for the lead while it moves");
    assert.equal(s.dispatches("T-kid1"), "proceed", "and nobody else's");
    s.queued.set("T-lead", [notice("q-fail", "[bb system] child-b failed")]);
  };
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.result.failed, []);
  assert.equal(s.dispatches("T-lead"), "wait", "the retired lead never starts again");
  assert.equal(s.dispatches("T-new1"), "proceed");
  const to = (id: string) => s.sends.filter((x) => x.threadId === id).map((x) => x.text);
  assert.ok(to("T-new1").includes("[bb system] child-b failed"), "the held notice reaches the successor");
  assert.deepEqual(s.queued.get("T-lead"), [], "and is gone from the old thread");

  s.failDelete.add("q-late");
  s.queued.set("T-lead", [notice("q-late", "[bb system] child-a needs attention")]);
  await s.handlers.get("message.queued")!({ entry: { id: "q-late", threadId: "T-lead" } });
  await settle();
  assert.deepEqual(s.engine.unfinishedMoves().map((m) => m.failed), [["message q-late held on T-lead: bb is busy"]], "a row bb wouldn't let go of is kept for the Retry");
  s.failDelete.clear();
  const again = await s.move("T-lead");
  assert.ok(again.ok && again.result.failed.length === 0, JSON.stringify(again));
  assert.equal(to("T-new1").filter((t) => t === "[bb system] child-a needs attention").length, 1, "a notice that came later is sent once, even though its first removal failed");
  assert.deepEqual(s.queued.get("T-lead"), []);
  assert.deepEqual(to("T-lead"), [], "nothing is ever sent to the old thread");
});

test("a nudge bb holds on the old thread with no logged id is known by its origin and text: removed, never forwarded", async () => {
  const s = await server();
  s.handoff(s.lead);
  const row = (id: string, text: string, originPluginId?: string) => ({ id, content: [{ type: "text", text, mentions: [] }], senderThreadId: null, ...(originPluginId ? { originPluginId } : {}) });
  const nudge = nudgeText(1, ["cos"]);
  s.hooks.spawn = () => void s.queued.set("T-lead", [row("q-nudge", nudge, "orchestrator"), row("q-typed", nudge)]);
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  const to = (id: string) => s.sends.filter((x) => x.threadId === id).map((x) => x.text);
  assert.equal(to("T-new1").filter((t) => t === nudge).length, 1, "only the copy someone typed is forwarded, not the plugin's own");
  assert.deepEqual(s.queued.get("T-lead"), [], "the plugin's nudge is gone from the old thread too");
});

test("a dispatched nudge from the old thread with no logged id is not forwarded as mail", async () => {
  const s = await server();
  s.handoff(s.lead);
  assert.ok((await s.move("T-lead")).ok);
  s.db.prepare(`UPDATE role_moves SET cut_seq = NULL WHERE from_thread = 'T-lead'`).run();
  const text = nudgeText(2, ["lead:demo", "cos"]);
  await s.handlers.get("message.dispatched")!({ entry: { id: "q-n", threadId: "T-lead", content: [{ type: "text", text, mentions: [] }], senderThreadId: null, originPluginId: "orchestrator" } });
  await settle();
  assert.equal(s.sends.filter((x) => x.threadId === "T-new1" && x.text === text).length, 0);
});

test("a failed successor metadata write after the takeover keeps the move for Retry, and the CoS's pending stop", async () => {
  const s = await server();
  s.handoff(s.cosFolder);
  s.threads.get("T-cos")!.status = "active";
  s.hooks.meta = (id) => {
    if (id === "T-new1") throw new Error("metadata unavailable");
  };
  const first = await s.call("orch_move_fresh", { who: "cos" }, "T-cos");
  assert.equal(s.engine.agentByAddress("cos")!.threadId, "T-new1");
  assert.match(first.text, /Not finished: T-new1's role metadata: metadata unavailable/);
  assert.deepEqual(s.engine.unfinishedMoves().map((m) => m.from), ["T-cos"]);
  assert.deepEqual(s.engine.pendingMoveStops(), ["T-cos"]);
  s.hooks.meta = undefined;
  const again = await s.move("T-cos");
  assert.ok(again.ok && again.result.failed.length === 0, JSON.stringify(again));
  assert.equal(s.threads.get("T-new1")!.metadata.address, "cos");
  assert.deepEqual(s.engine.unfinishedMoves(), []);
});

test("a child whose notify level wasn't restored gets it back on Retry, though it already reports to the successor", async () => {
  const s = await server();
  s.handoff(s.lead);
  s.hooks.update = (u) => {
    if (u.threadId === "T-kid2" && u.parentNotifications === "auto") throw new Error("restore failed");
  };
  const first = await s.move("T-lead");
  assert.ok(first.ok);
  assert.deepEqual(first.result.failed, ["T-kid2 not under the new thread: restore failed"]);
  assert.equal(s.threads.get("T-kid2")!.parentThreadId, "T-new1");
  assert.equal(s.threads.get("T-kid2")!.parentNotifications, "stuck");
  s.hooks.update = undefined;
  const again = await s.move("T-lead");
  assert.ok(again.ok && again.result.failed.length === 0, JSON.stringify(again));
  assert.equal(s.threads.get("T-kid2")!.parentNotifications, "auto", "the level from before the move");
});

test("an old thread bb wouldn't stop, or wouldn't hide, is kept for Retry, and Retry finishes it", async () => {
  for (const [what, fail] of [
    ["stopped", (s: Awaited<ReturnType<typeof server>>) => s.failStop.add("T-lead")],
    ["hidden", (s: Awaited<ReturnType<typeof server>>) => s.failUpdate.add("T-lead")],
  ] as const) {
    const s = await server();
    s.handoff(s.lead);
    fail(s);
    const first = await s.move("T-lead");
    assert.ok(first.ok, what);
    assert.deepEqual(first.result.failed, [`T-lead not ${what}`], what);
    assert.deepEqual(s.engine.unfinishedMoves().map((m) => m.failed), [[`T-lead not ${what}`]], what);
    assert.ok(s.engine.board().some((b) => b.title === "lead:demo: the move to a fresh thread didn't finish"), what);
    assert.deepEqual(s.engine.pendingMoveStops(), what === "stopped" ? ["T-lead"] : [], `${what}: the stop is still owed only when it failed`);
    s.failStop.clear();
    s.failUpdate.clear();
    const again = await s.move("T-lead");
    assert.ok(again.ok && again.result.failed.length === 0, `${what}: ${JSON.stringify(again)}`);
    assert.equal(again.result.stop, "stopped", what);
    assert.equal(again.result.hidden, true, what);
    assert.equal(s.threads.get("T-lead")!.visibility, "hidden", what);
    assert.deepEqual(s.engine.unfinishedMoves(), [], what);
    assert.deepEqual(s.engine.pendingMoveStops(), [], what);
    assert.deepEqual(touched(s.calls, "archive"), [], what);
  }
});

/** Unread mail for lead:demo with its wake due now. */
function mailForLead(s: Awaited<ReturnType<typeof server>>, text: string) {
  s.engine.send(s.engine.agentByAddress("cos")!, "lead:demo", text, null, null, { severity: "ACTION" });
  s.engine.batch.sync();
  s.db.prepare(`INSERT INTO inbox_wakes (recipient, token, state, due_at, through_seq) VALUES ('lead:demo', ?, 'pending', 0, 1)`).run(text);
}

test("a digest already on its way to the old lead when the move begins lands before the takeover, never after it", async () => {
  const s = await server();
  s.handoff(s.lead);
  mailForLead(s, "mail sent as the move begins");
  let first = true;
  s.hooks.get = (id) => {
    if (id !== "T-lead" || !first) return;
    first = false;
    void s.handlers.get("thread.active")!({ thread: { id: "T-kid1" } });
  };
  const landed: boolean[] = [];
  s.hooks.send = async ({ threadId }) => {
    if (threadId !== "T-lead") return;
    await new Promise((r) => setTimeout(r, 40));
    landed.push(!!s.engine.agentByThread("T-lead"));
  };
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(landed, [true], "the move waited for that send: it reached T-lead while T-lead still held the role");
});

test("a move refused part-way lifts its fence: mail held during it reaches the unchanged lead", async () => {
  const s = await server();
  s.handoff(s.lead);
  mailForLead(s, "mail held during a refused move");
  const got = () => s.sends.filter((x) => x.threadId === "T-lead" && x.text.includes("mail held during a refused move")).length;
  let during = -1;
  s.hooks.spawn = async () => {
    await s.handlers.get("thread.active")!({ thread: { id: "T-kid1" } });
    await settle();
    during = got();
    s.threads.get("T-lead")!.status = "active";
  };
  const r = await s.move("T-lead");
  assert.equal(during, 0, "a flush while the move runs holds the lead's wake");
  assert.equal(r.ok, false);
  assert.equal(s.engine.agentByAddress("lead:demo")!.threadId, "T-lead");
  await settle();
  assert.equal(got(), 1, "the flush after the refusal wakes the lead it held back");
});

test("on a bb without plugin hooks the plugin says so at start: a moved thread is then only stopped, never held", async () => {
  const s = await server({ pluginHooks: false });
  assert.ok(s.warns.some((w) => w.startsWith("move: no message.dispatch hook") && w.endsWith("this bb has no plugin hooks")), JSON.stringify(s.warns));
  const hooked = await server();
  assert.ok(!hooked.warns.some((w) => w.startsWith("move: no message.dispatch hook")));
});

const turnEnds = (s: Awaited<ReturnType<typeof server>>, child: string) =>
  (s.db.prepare(`SELECT COUNT(*) AS n FROM items WHERE recipient = 'lead:demo' AND sender = 'orchestrator' AND body LIKE ?`).get(`${child}: finished a turn%`) as { n: number }).n;

test("a child that finishes after the commit but before it is re-parented reaches the successor once: bb's notice, forwarded, and no orchestrator copy", async () => {
  const s = await server();
  s.handoff(s.lead);
  let fired = false;
  s.hooks.update = (u) => {
    if (fired || u.threadId !== "T-kid1" || !("parentThreadId" in u)) return;
    fired = true;
    // child-b (notify auto, still under the old lead in bb) ends its turn now: bb queues its notice for the old lead
    s.queued.set("T-lead", [{ id: "q-done", content: [{ type: "text", text: "[bb system] @thread:T-kid2 completed: ok", mentions: [] }], senderThreadId: null }]);
    void s.handlers.get("message.queued")!({ entry: { id: "q-done", threadId: "T-lead" } });
    void s.handlers.get("thread.idle")!({ thread: { id: "T-kid2", status: "idle", parentThreadId: "T-lead", parentNotifications: "auto" }, lastAssistantText: "ok" });
  };
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  await settle();
  assert.ok(fired);
  assert.equal(s.sends.filter((x) => x.threadId === "T-new1" && x.text.includes("@thread:T-kid2 completed")).length, 1, "bb's notice, forwarded once");
  assert.equal(turnEnds(s, "thread:demo:2"), 0, "the orchestrator adds no second copy of the same turn end");
  assert.deepEqual(s.sends.filter((x) => x.threadId === "T-lead"), []);
});

test("a turn bb admitted but not yet started refuses the move at the commit: bb lists it as starting while the lead still reads idle", async () => {
  const s = await server();
  s.handoff(s.lead);
  s.hooks.spawn = () => void s.running.add("T-lead");
  const r = await s.move("T-lead");
  assert.equal(r.ok, false);
  assert.match(r.error!.message, /lead:demo went mid-turn \(starting\) during the move/);
  assert.equal(s.engine.agentByAddress("lead:demo")!.threadId, "T-lead");
  assert.deepEqual(touched(s.calls, "stop"), ["T-new1"], "only the unused successor is stopped");
});

test("a turn bb admits on the old lead after the commit's check is stopped as it starts, and what started it reaches the successor once", async () => {
  const s = await server();
  s.handoff(s.lead);
  s.turnRequested("T-lead", "r-before", "a turn the lead ran before the move");
  assert.ok((await s.move("T-lead")).ok);
  const stops = () => touched(s.calls, "stop").filter((id) => id === "T-lead").length;
  const before = stops();
  s.turnRequested("T-lead", "r-wake", "[orchestrator] Inbox wake 3f9a1c. Actionable unread mail is waiting.", "orchestrator");
  s.turnRequested("T-lead", "r-nudge", nudgeText(2, ["cos", "the owner"]), "orchestrator");
  s.turnRequested("T-lead", "r-stray", "typed into the old lead as it moved");
  await s.handlers.get("thread.active")!({ thread: { id: "T-lead", status: "active" } });
  await settle();
  assert.ok(stops() > before, "the stray turn is stopped as it starts");
  const got = (text: string) => s.sends.filter((x) => x.threadId === "T-new1" && x.text === text).length;
  assert.equal(got("typed into the old lead as it moved"), 1);
  assert.equal(got("a turn the lead ran before the move"), 0, "a turn from before the commit is not the move's to forward");
  assert.equal(got("[orchestrator] Inbox wake 3f9a1c. Actionable unread mail is waiting."), 0, "nor the plugin's own wake");
  assert.equal(got(nudgeText(2, ["cos", "the owner"])), 0, "nor its mid-turn nudge: the successor gets its own");
  await s.handlers.get("message.dispatched")!({ entry: { id: "q-stray", threadId: "T-lead", content: [{ type: "text", text: "typed into the old lead as it moved", mentions: [] }], senderThreadId: null } });
  await settle();
  assert.equal(got("typed into the old lead as it moved"), 2, "bb's row for the same turn goes too: bb links neither to the other");
  assert.deepEqual(s.engine.unfinishedMoves(), []);
});

test("a stray turn that fails to reach the successor is sent by Retry from the saved copy, once, after bb pruned its event", async () => {
  const s = await server();
  s.handoff(s.lead);
  assert.ok((await s.move("T-lead")).ok);
  const text = "[bb system] @thread:T-kid1 failed: crashed";
  s.turnRequested("T-lead", "r-notice", text);
  s.hooks.send = ({ threadId }) => {
    if (threadId === "T-new1") throw new Error("bb is busy");
  };
  await s.handlers.get("message.dispatched")!({ entry: { id: "q-consumed", threadId: "T-lead", content: [{ type: "text", text, mentions: [] }], senderThreadId: null } });
  await settle();
  assert.deepEqual(s.engine.unfinishedMoves().map((m) => m.failed), [["message q-consumed that started T-lead: bb is busy", "the turn r-notice that started T-lead: bb is busy"]], "both routes failed: neither copy counts as delivered");
  s.hooks.send = undefined;
  s.events.delete("T-lead");
  const again = await s.move("T-lead");
  assert.ok(again.ok && again.result.failed.length === 0, JSON.stringify(again));
  assert.equal(s.sends.filter((x) => x.threadId === "T-new1" && x.text === text).length, 2, "bb holds neither the row nor the event: the saved copy of each route is what reaches the successor");
  await s.move("T-lead");
  assert.equal(s.sends.filter((x) => x.threadId === "T-new1" && x.text === text).length, 2, "and only once each");
});

test("on a move with no cut (the CoS's own, or one committed before the cut existed) a dispatched stray notice still reaches the successor from bb's row", async () => {
  const s = await server();
  s.handoff(s.lead);
  assert.ok((await s.move("T-lead")).ok);
  s.db.prepare(`UPDATE role_moves SET cut_seq = NULL WHERE from_thread = 'T-lead'`).run();
  const text = "[bb system] @thread:T-kid1 needs attention";
  await s.handlers.get("message.dispatched")!({ entry: { id: "q-nocut", threadId: "T-lead", content: [{ type: "text", text, mentions: [] }], senderThreadId: null } });
  await settle();
  assert.equal(s.sends.filter((x) => x.threadId === "T-new1" && x.text === text).length, 1);
});

test("a turn whose forward failed is still sent by Retry after a later message with the same words from the same sender went through", async () => {
  const s = await server();
  s.handoff(s.lead);
  assert.ok((await s.move("T-lead")).ok);
  const text = "please look at the build";
  s.event("T-lead", "client/turn/requested", { requestId: "r-direct", input: [{ type: "text", text, mentions: [{ start: 0, end: 6, resource: { kind: "thread", threadId: "T-kid1", label: "kid" } }] }], senderThreadId: "T-kid1" });
  s.hooks.send = ({ threadId }) => {
    if (threadId === "T-new1") throw new Error("bb is busy");
  };
  await s.handlers.get("thread.active")!({ thread: { id: "T-lead", status: "active" } });
  await settle();
  s.hooks.send = undefined;
  await s.handlers.get("message.dispatched")!({ entry: { id: "q-later", threadId: "T-lead", content: [{ type: "text", text, mentions: [] }], senderThreadId: "T-kid1" } });
  await settle();
  const again = await s.move("T-lead");
  assert.ok(again.ok && again.result.failed.length === 0, JSON.stringify(again));
  assert.equal(s.sends.filter((x) => x.threadId === "T-new1" && x.text === text).length, 2, "two messages: neither stands in for the other");
});

test("every stray turn after the cut reaches the successor, past bb's first page of events", async () => {
  const s = await server();
  s.handoff(s.lead);
  assert.ok((await s.move("T-lead")).ok);
  for (let i = 0; i < 150; i++) s.turnRequested("T-lead", `r-${i}`, `stray ${i}`);
  await s.handlers.get("thread.active")!({ thread: { id: "T-lead", status: "active" } });
  await settle();
  assert.equal(s.sends.filter((x) => x.threadId === "T-new1" && x.text.startsWith("stray ")).length, 150);
});

test("a forward into a successor that is itself moving reaches its own successor: only the plugin's inbox wakes are skipped", async () => {
  const s = await server();
  s.handoff(s.lead);
  assert.ok((await s.move("T-lead")).ok);
  s.turnRequested("T-lead", "r-forwarded", "a notice the first move forwarded", "orchestrator");
  await s.handlers.get("thread.active")!({ thread: { id: "T-lead", status: "active" } });
  await settle();
  assert.equal(s.sends.filter((x) => x.threadId === "T-new1" && x.text === "a notice the first move forwarded").length, 1);
});

test("a stray scan ends though turns keep arriving on the old thread while it reads: those are the next sweep's", async () => {
  const s = await server();
  s.handoff(s.lead);
  assert.ok((await s.move("T-lead")).ok);
  s.turnRequested("T-lead", "r-first", "the stray that started it");
  let late = 0;
  s.hooks.eventsList = (q) => {
    if (q.threadId === "T-lead" && q.order === "asc" && late < 300) s.turnRequested("T-lead", `r-late-${late}`, `late ${late++}`);
  };
  await s.handlers.get("thread.active")!({ thread: { id: "T-lead", status: "active" } });
  await settle();
  const got = (p: (t: string) => boolean) => s.sends.filter((x) => x.threadId === "T-new1" && p(x.text)).length;
  assert.equal(got((t) => t === "the stray that started it"), 1);
  assert.equal(got((t) => t.startsWith("late ")), 0);
});

test("a move whose pre-commit read of bb fails is refused, never committed unchecked", async () => {
  const s = await server();
  s.handoff(s.lead);
  s.hooks.listRunning = () => {
    throw new Error("bb is busy");
  };
  const r = await s.move("T-lead");
  assert.equal(r.ok, false);
  assert.match(r.error!.message, /bb is busy/);
  assert.equal(s.engine.agentByAddress("lead:demo")!.threadId, "T-lead");
  assert.deepEqual(touched(s.calls, "stop"), ["T-new1"]);
});

test("a turn bb admits on the old lead and cancels with the move's own stop, before it raises thread.active, still reaches the successor", async () => {
  const s = await server();
  s.handoff(s.lead);
  s.hooks.stop = (id) => {
    if (id === "T-lead") s.turnRequested("T-lead", "r-starting", "sent to the old lead as the cleanup stopped it");
  };
  const r = await s.move("T-lead");
  assert.ok(r.ok && r.result.failed.length === 0, JSON.stringify(r));
  assert.equal(s.sends.filter((x) => x.threadId === "T-new1" && x.text === "sent to the old lead as the cleanup stopped it").length, 1);
});

test("a stray turn that started while the plugin was down reaches the successor at the next start", async () => {
  const s = await server();
  s.handoff(s.lead);
  assert.ok((await s.move("T-lead")).ok);
  s.turnRequested("T-lead", "r-down", "typed into the old lead while the plugin reloaded");
  const stop = new AbortController();
  const clock = s.services.get("clock")!.start(stop.signal);
  await new Promise((r) => setTimeout(r, 300));
  stop.abort();
  await clock;
  assert.equal(s.sends.filter((x) => x.threadId === "T-new1" && x.text === "typed into the old lead while the plugin reloaded").length, 1);
});

async function restart(s: Awaited<ReturnType<typeof server>>) {
  const stop = new AbortController();
  const clock = s.services.get("clock")!.start(stop.signal);
  await new Promise((r) => setTimeout(r, 300));
  stop.abort();
  await clock;
}

test("a stray turn from while the plugin was down that fails to reach the successor at the next start goes on Retry, once however often it starts, and Retry sends it", async () => {
  const s = await server();
  s.handoff(s.lead);
  assert.ok((await s.move("T-lead")).ok);
  const text = "typed into the old lead while the plugin reloaded";
  s.turnRequested("T-lead", "r-down", text);
  s.hooks.send = ({ threadId }) => {
    if (threadId === "T-new1") throw new Error("bb is busy");
  };
  await restart(s);
  await restart(s);
  assert.deepEqual(s.engine.unfinishedMoves().map((m) => m.failures.map((f) => f.why)), [["the turn r-down that started T-lead: bb is busy"]]);
  s.hooks.send = undefined;
  const again = await s.move("T-lead");
  assert.ok(again.ok && again.result.failed.length === 0, JSON.stringify(again));
  assert.equal(s.sends.filter((x) => x.threadId === "T-new1" && x.text === text).length, 1);
});

test("at start, a saved message that fails to send goes on Retry even when bb can't list the old thread; that read alone only logs", async () => {
  const s = await server();
  s.handoff(s.lead);
  assert.ok((await s.move("T-lead")).ok);
  s.hooks.queuedList = (id) => {
    if (id === "T-lead") throw new Error("thread not found");
  };
  await restart(s);
  assert.deepEqual(s.engine.unfinishedMoves(), [], "a thread bb no longer lists does not reopen a finished move");
  s.db.prepare(`INSERT INTO role_move_forwards (queued_id, from_thread, to_thread, at, payload, via) VALUES ('q-saved', 'T-lead', 'T-new1', 0, ?, 'held')`).run(JSON.stringify({ content: [{ type: "text", text: "a notice bb already consumed", mentions: [] }], senderThreadId: null }));
  s.hooks.send = ({ threadId }) => {
    if (threadId === "T-new1") throw new Error("bb is busy");
  };
  await restart(s);
  assert.deepEqual(s.engine.unfinishedMoves().map((m) => m.failed), [["message q-saved held on T-lead: bb is busy"]]);
});

test("a notice that fails to forward while the move's cleanup runs keeps its Retry entry", async () => {
  const s = await server();
  s.handoff(s.lead);
  s.hooks.stop = async (id) => {
    if (id !== "T-lead") return;
    s.failDelete.add("q-late");
    s.queued.set("T-lead", [{ id: "q-late", content: [{ type: "text", text: "[bb system] late notice", mentions: [] }], senderThreadId: null }]);
    await s.handlers.get("message.queued")!({ entry: { id: "q-late", threadId: "T-lead" } });
    await settle();
  };
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(s.engine.unfinishedMoves().map((m) => m.failed), [["message q-late held on T-lead: bb is busy"]]);
  s.hooks.stop = undefined;
  s.failDelete.clear();
  const again = await s.move("T-lead");
  assert.ok(again.ok && again.result.failed.length === 0, JSON.stringify(again));
  assert.equal(s.sends.filter((x) => x.threadId === "T-new1" && x.text === "[bb system] late notice").length, 1);
});

test("a profile mapped to job cos moves CoS to that profile and rolls it back via the same mechanism", async () => {
  const s = await server();
  s.ran.set("T-cos", { model: "claude-opus-5-5", reasoningLevel: "high" });
  const pNeon = await s.call("orch_profiles", {
    action: "set_profile",
    name: "cos-neon",
    provider: "acp-agy",
    model: "gemini-4-neon",
    reasoning: "high",
    permission_mode: "full",
  }, "T-cos");
  assert.ok(pNeon.ok, pNeon.text);
  const pOpus = await s.call("orch_profiles", {
    action: "set_profile",
    name: "cos-opus",
    provider: "claude-code",
    model: "claude-opus-5-5",
    reasoning: "high",
  }, "T-cos");
  assert.ok(pOpus.ok, pOpus.text);
  const mapNeon = await s.call("orch_profiles", { action: "set_job", job: "cos", profile: "cos-neon" }, "T-cos");
  assert.ok(mapNeon.ok, mapNeon.text);

  s.handoff(s.cosFolder);
  s.threads.get("T-cos")!.status = "active";
  const moved = await s.call("orch_move_fresh", { who: "cos" }, "T-cos");
  assert.ok(moved.ok, moved.text);
  assert.equal(s.engine.agentByAddress("cos")!.threadId, "T-new1");
  const sp1 = s.spawns[0]!;
  assert.deepEqual([sp1.providerId, sp1.model, sp1.reasoningLevel, sp1.permissionMode], ["acp-agy", "gemini-4-neon", "high", "full"]);
  assert.equal(sp1.pluginMetadata.profile, "cos-neon");
  assert.equal(sp1.pluginMetadata.job, "cos");
  assert.equal(s.threads.get("T-cos")!.visibility, "hidden");
  assert.deepEqual(touched(s.calls, "archive"), []);
  await s.handlers.get("thread.idle")!({ thread: { id: "T-cos", status: "idle" }, lastAssistantText: "moved" });
  await settle();
  assert.deepEqual(touched(s.calls, "stop"), ["T-cos"]);

  const mapOpus = await s.call("orch_profiles", { action: "set_job", job: "cos", profile: "cos-opus" }, "T-new1");
  assert.ok(mapOpus.ok, mapOpus.text);
  s.handoff(s.cosFolder);
  s.threads.get("T-new1")!.status = "idle";
  const back = await s.move("T-new1");
  assert.ok(back.ok, JSON.stringify(back));
  assert.equal(s.engine.agentByAddress("cos")!.threadId, "T-new2");
  const sp2 = s.spawns[1]!;
  assert.deepEqual([sp2.providerId, sp2.model, sp2.reasoningLevel, sp2.permissionMode], ["claude-code", "claude-opus-5-5", "high", undefined]);
  assert.equal(sp2.pluginMetadata.profile, "cos-opus");
  assert.equal(sp2.pluginMetadata.job, "cos");
  assert.equal(s.threads.get("T-new1")!.visibility, "hidden");
  assert.deepEqual(touched(s.calls, "stop"), ["T-cos", "T-new1"]);
  assert.deepEqual(touched(s.calls, "archive"), []);
});

test("roleStart honours a profile mapped to job cos", async () => {
  const s = await server();
  s.engine.saveProfile({ name: "cos-neon", provider: "acp-agy", model: "gemini-4-neon", reasoning: "high", permissionMode: "full", cachePolicy: null }, "owner");
  s.engine.setJobMapping("cos", "cos-neon", "owner");
  s.engine.retire("T-cos");
  const started = await s.post(WRITES.roleStart, { role: "cos" });
  assert.ok(started.ok, JSON.stringify(started));
  const sp = s.spawns[0]!;
  assert.deepEqual([sp.providerId, sp.model, sp.reasoningLevel, sp.permissionMode], ["acp-agy", "gemini-4-neon", "high", "full"]);
  assert.equal(sp.pluginMetadata.profile, "cos-neon");
  assert.equal(sp.pluginMetadata.job, "cos");
});

test("an unavailable profile mapped to job cos refuses orch_move_fresh before spawning", async () => {
  const s = await server();
  s.engine.saveProfile({ name: "cos-neon", provider: "acp-agy", model: "gemini-4-neon", reasoning: "high", permissionMode: "full", cachePolicy: null }, "owner");
  s.engine.setJobMapping("cos", "cos-neon", "owner");
  s.available.set("acp-agy", false);
  s.handoff(s.cosFolder);
  const res = await s.call("orch_move_fresh", { who: "cos" }, "T-cos");
  assert.equal(res.ok, false);
  assert.match(res.text, /acp-agy.*unavailable/i);
  assert.equal(s.spawns.length, 0);
  assert.equal(s.engine.agentByAddress("cos")!.threadId, "T-cos");
  assert.deepEqual(touched(s.calls, "stop"), []);
  assert.equal(s.threads.get("T-cos")!.visibility, "visible");
  assert.equal(s.dispatches("T-cos"), "proceed");
});

test("cos-opus rollback profile matches legacy CoS spawn payload field for field", async () => {
  const legacy = await server();
  legacy.engine.retire("T-cos");
  const legacyStart = await legacy.post(WRITES.roleStart, { role: "cos" });
  assert.ok(legacyStart.ok, JSON.stringify(legacyStart));

  const profiled = await server();
  profiled.engine.saveProfile({ name: "cos-opus", provider: "claude-code", model: "claude-opus-5-5", reasoning: "high", permissionMode: null, cachePolicy: null }, "owner");
  profiled.engine.setJobMapping("cos", "cos-opus", "owner");
  profiled.engine.retire("T-cos");
  const profStart = await profiled.post(WRITES.roleStart, { role: "cos" });
  assert.ok(profStart.ok, JSON.stringify(profStart));

  const { environment: _le, prompt: _lp, pluginMetadata: legacyMeta, ...legacyRest } = legacy.spawns[0]!;
  const { environment: _pe, prompt: _pp, pluginMetadata: profMeta, ...profRest } = profiled.spawns[0]!;
  assert.deepEqual(profRest, legacyRest);
  assert.deepEqual(profMeta, { ...legacyMeta, profile: "cos-opus", job: "cos" });

  const legacyMove = await server();
  legacyMove.ran.set("T-cos", { model: "claude-opus-5-5", reasoningLevel: "high" });
  legacyMove.handoff(legacyMove.cosFolder);
  assert.ok((await legacyMove.move("T-cos")).ok);

  const profMove = await server();
  profMove.threads.get("T-cos")!.providerId = "acp-agy";
  profMove.ran.set("T-cos", { model: "gemini-4-neon", reasoningLevel: "high" });
  profMove.engine.saveProfile({ name: "cos-opus", provider: "claude-code", model: "claude-opus-5-5", reasoning: "high", permissionMode: null, cachePolicy: null }, "owner");
  profMove.engine.setJobMapping("cos", "cos-opus", "owner");
  profMove.handoff(profMove.cosFolder);
  assert.ok((await profMove.move("T-cos")).ok);

  const { environment: _lme, prompt: _lmp, pluginMetadata: legacyMoveMeta, ...legacyMoveRest } = legacyMove.spawns[0]!;
  const { environment: _pme, prompt: _pmp, pluginMetadata: profMoveMeta, ...profMoveRest } = profMove.spawns[0]!;
  assert.deepEqual(profMoveRest, legacyMoveRest);
  assert.deepEqual(profMoveMeta, { ...legacyMoveMeta, profile: "cos-opus", job: "cos" });
});

test("a job named lead does not override lead moves or bypass capped-provider fallback", async () => {
  const s = await server();
  s.engine.saveProfile({ name: "neon", provider: "acp-agy", model: "gemini-4-neon", reasoning: "high", permissionMode: "full", cachePolicy: null }, "owner");
  s.engine.setJobMapping("lead", "neon", "owner");
  s.threads.get("T-lead")!.providerId = "codex";
  s.ran.set("T-lead", { model: "gpt-6-astra", reasoningLevel: "high" });
  s.usage.set("codex", 100);
  s.handoff(s.lead);
  const r = await s.move("T-lead");
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(s.spawns[0]!.providerId, "claude-code");
  assert.equal(s.spawns[0]!.pluginMetadata.profile, undefined);
  assert.equal(s.spawns[0]!.pluginMetadata.job, undefined);
});

test("owner-side rollback works without the old CoS acting once stopped and given a fresh handoff", async () => {
  const s = await server();
  s.threads.get("T-cos")!.providerId = "acp-agy";
  s.threads.get("T-cos")!.status = "active";
  s.ran.set("T-cos", { model: "gemini-4-neon", reasoningLevel: "high" });
  assert.ok((await s.post(WRITES.profileSave, { name: "cos-opus", provider: "claude-code", model: "claude-opus-5-5", reasoning: "high", permissionMode: null, cachePolicy: null })).ok);
  assert.ok((await s.post(WRITES.jobMapSet, { job: "cos", profile: "cos-opus" })).ok);

  const midTurn = await s.move("T-cos");
  assert.equal(midTurn.ok, false);
  assert.match(midTurn.error!.message, /mid-turn/i);

  s.threads.get("T-cos")!.status = "idle";
  const noHandoff = await s.move("T-cos");
  assert.equal(noHandoff.ok, false);
  assert.match(noHandoff.error!.message, /no handoff-<UTC date>\.md/i);

  s.handoff(s.cosFolder);
  const rolledBack = await s.move("T-cos");
  assert.ok(rolledBack.ok, JSON.stringify(rolledBack));
  assert.equal(s.spawns.length, 1);
  assert.deepEqual([s.spawns[0]!.providerId, s.spawns[0]!.model, s.spawns[0]!.reasoningLevel], ["claude-code", "claude-opus-5-5", "high"]);
  assert.equal(s.threads.get("T-cos")!.visibility, "hidden");
  assert.deepEqual(touched(s.calls, "stop"), ["T-cos"]);
  assert.deepEqual(touched(s.calls, "archive"), []);
});

test("roleStart with mapped cos profile reasoning null does not leak legacy cosReasoning or trailing space", async () => {
  for (const keyed of [false, true]) {
    const s = await server({ keyed });
    s.engine.saveProfile({ name: "cos-bare", provider: "acp-agy", model: "gemini-4-neon", reasoning: null, permissionMode: "full", cachePolicy: null }, "owner");
    s.engine.setJobMapping("cos", "cos-bare", "owner");
    s.engine.retire("T-cos");
    const started = await s.post(WRITES.roleStart, { role: "cos" });
    assert.ok(started.ok, JSON.stringify(started));
    const notice = s.engine.board().find((b) => b.body.includes("Thread T-new1"));
    assert.ok(notice, `expected start notice (keyed=${keyed})`);
    assert.match(notice.body, /\(gemini-4-neon\) in /, `no legacy reasoning or trailing space (keyed=${keyed}): ${notice.body}`);
    assert.doesNotMatch(notice.body, /high/);
    if (keyed) {
      const row = s.db.prepare("SELECT context FROM spawn_intents WHERE address = 'cos'").get() as { context: string } | undefined;
      assert.ok(row);
      const ctx = JSON.parse(row.context) as { model: string; reasoning: string };
      assert.equal(ctx.model, "gemini-4-neon");
      assert.equal(ctx.reasoning, "");
    }
  }
});

test("existing-successor retry with a mapped cos profile on claude-code keeps profile fields instead of legacy cos settings", async () => {
  const s = await server();
  s.engine.saveProfile({ name: "cos-sonnet", provider: "claude-code", model: "claude-sonnet-5-5", reasoning: null, permissionMode: null, cachePolicy: null }, "owner");
  s.engine.setJobMapping("cos", "cos-sonnet", "owner");
  s.handoff(s.cosFolder);
  s.threads.set("T-orphan-cos", {
    id: "T-orphan-cos",
    projectId: "bbp-home",
    environmentId: "env-cos",
    status: "idle",
    archivedAt: null,
    parentThreadId: null,
    parentNotifications: "stuck",
    visibility: "visible",
    title: "Chief of Staff",
    providerId: "claude-code",
    metadata: { role: "cos", project: null, successorOf: "T-cos" },
  });
  const r = await s.move("T-cos");
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(s.spawns.length, 0);
  assert.equal(s.engine.agentByAddress("cos")!.threadId, "T-orphan-cos");
  const movedNotice = s.engine.board().find((b) => b.title.includes("cos moved"));
  assert.ok(movedNotice, "expected move notice on board");
  assert.match(movedNotice.body, /claude-code claude-sonnet-5-5;/);
  assert.doesNotMatch(movedNotice.body, /claude-opus-5-5/);
});

test("roleStart and startLead ignore steward and lead job mappings", async () => {
  const s = await server();
  s.engine.saveProfile({ name: "neon", provider: "acp-agy", model: "gemini-4-neon", reasoning: "high", permissionMode: "full", cachePolicy: null }, "owner");
  s.engine.setJobMapping("steward", "neon", "owner");
  s.engine.setJobMapping("lead", "neon", "owner");

  const st = await s.post(WRITES.roleStart, { role: "steward" });
  assert.ok(st.ok, JSON.stringify(st));
  assert.equal(s.spawns[0]!.providerId, "claude-code");
  assert.equal(s.spawns[0]!.model, "claude-sonnet-5-5");
  assert.equal(s.spawns[0]!.pluginMetadata.profile, undefined);
  assert.equal(s.spawns[0]!.pluginMetadata.job, undefined);

  s.engine.retire("T-lead");
  const ld = await s.post(WRITES.startLead, { slug: "demo" });
  assert.ok(ld.ok, JSON.stringify(ld));
  assert.equal(s.spawns[1]!.providerId, "claude-code");
  assert.equal(s.spawns[1]!.model, "claude-opus-5-5");
  assert.equal(s.spawns[1]!.pluginMetadata.profile, undefined);
  assert.equal(s.spawns[1]!.pluginMetadata.job, undefined);
});
