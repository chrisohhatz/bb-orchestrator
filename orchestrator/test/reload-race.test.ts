// A reload leaves nothing of the old plugin running. bb disposes a plugin in this order: abort its services, wait for
// them (up to a timeout), run its dispose hooks, close its database, invalidate its API handle. Work deferred past the
// hooks (a flush awaiting a delivery, mail behind it, a wake timer, a service pass a stopped service stopped waiting on)
// must not touch the closed database or the stale handle, and must never surface as an uncaught error.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import plugin from "../server.ts";
import { Engine, type DeliverResult } from "../core/engine.ts";
import { testScratchDir } from "./scratch.ts";

const SCRATCH = testScratchDir();
mkdirSync(SCRATCH, { recursive: true });
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

type Service = { start: (signal: AbortSignal) => Promise<void> };
type Tool = { name: string; parameters: { parse(v: unknown): unknown }; execute(p: unknown, ctx: { threadId: string }): Promise<{ content: { text: string }[]; isError?: boolean }> };

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
}

/** A fake bb that disposes like bb does, and counts every database and SDK use after the close. */
function fakeBb() {
  const root = mkdtempSync(join(SCRATCH, "reload-race-"));
  roots.push(root);
  mkdirSync(join(root, "projects", "demo"), { recursive: true });
  writeFileSync(join(root, "projects", "demo", "PROJECT.md"), "# demo\n");
  const file = join(root, "data.db");
  const real = new DatabaseSync(file);
  let closed = false;
  let live = true;
  const late = { db: [] as string[], sdk: [] as string[] };
  const counted = <T extends object>(o: T, what: string): T =>
    new Proxy(o, {
      get(t, k) {
        const v = Reflect.get(t, k, t);
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          if (closed) late.db.push(`${what}.${String(k)}${typeof args[0] === "string" ? ` ${args[0].slice(0, 60)}` : ""}`);
          const r = (v as (...a: unknown[]) => unknown).apply(t, args);
          return k === "prepare" && r && typeof r === "object" ? counted(r, "stmt") : r;
        };
      },
    });
  const db = counted(Object.assign(real, { name: file }), "db");

  const sends = gate();
  const xp = gate();
  const sent: string[] = [];
  const xpReads: string[] = [];
  const sdk: any = {
    hosts: { list: async () => [] },
    threads: {
      get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle", archivedAt: null }),
      send: async ({ threadId }: { threadId: string }) => (sent.push(threadId), await sends.opened, { delivery: "sent" }),
      queuedMessages: { list: async () => [] },
      list: async () => [],
      events: { list: async ({ threadId }: { threadId: string }) => (xpReads.push(threadId), await xp.opened, [{ seq: 1, data: { tokenUsage: { last: { totalTokens: 500 } } } }]) },
    },
  };
  const anything: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : anything), apply: () => Promise.resolve({}) });
  const sdkLive = (node: any): any =>
    new Proxy(function () {}, {
      get: (_t, k) => (k === "then" ? undefined : typeof node?.[k] === "function" ? node[k] : sdkLive(node?.[k])),
      apply: () => Promise.resolve({}),
    });
  const stale = (what: string) => {
    late.sdk.push(what);
    throw new Error(`plugin "orchestrator" used a stale API handle (${what})`);
  };
  const rec = { services: new Map<string, Service>(), dispose: [] as (() => unknown)[], tools: new Map<string, Tool>(), logs: [] as string[] };
  const bb: any = new Proxy(
    {},
    {
      get(_t, k) {
        if (k === "pluginId") return "orchestrator";
        if (k === "settings")
          return {
            define: (schema: Record<string, { default: unknown }>) => {
              const v: Record<string, unknown> = Object.fromEntries(Object.entries(schema).map(([key, d]) => [key, d.default]));
              Object.assign(v, { stateDir: join(root, "state"), projectsDir: join(root, "projects"), memoryConfig: "", diskPath: root, inboxDebounceMs: 30, prPollMinutes: 0 });
              return { get: async () => v, onChange: () => {} };
            },
          };
        if (k === "storage") return { database: () => db, kv: anything };
        if (k === "sdk") return live ? sdkLive(sdk) : stale("sdk");
        if (k === "realtime") return { publish: () => (live ? undefined : stale("realtime.publish")), subscribe: anything };
        if (k === "background") return { service: (name: string, s: Service) => rec.services.set(name, s) };
        if (k === "onDispose") return (h: () => unknown) => rec.dispose.push(h);
        if (k === "agents") return new Proxy({ registerTool: (t: Tool) => rec.tools.set(t.name, t) }, { get: (a: any, n) => a[n] ?? anything });
        if (k === "log") return { info: (m: string) => rec.logs.push(m), warn: (m: string) => rec.logs.push(m), error: (m: string) => rec.logs.push(m) };
        return anything;
      },
    },
  );
  const running: { stop: AbortController; done: Promise<void> }[] = [];
  return {
    bb,
    real,
    rec,
    late,
    sent,
    xpReads,
    sends,
    xp,
    start(name: string) {
      const stop = new AbortController();
      running.push({ stop, done: rec.services.get(name)!.start(stop.signal) });
    },
    async tool(name: string, threadId: string, p: unknown) {
      const t = rec.tools.get(name)!;
      return t.execute(t.parameters.parse(p), { threadId });
    },
    /** bb's own order (disposePluginInstance). */
    async dispose() {
      for (const s of running) s.stop.abort();
      await Promise.all(running.map((s) => s.done));
      for (const h of [...rec.dispose].reverse()) await h();
      real.close();
      closed = true;
      live = false;
    },
  };
}

const until = async (what: string, ok: () => boolean, ms = 3_000) => {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));

function watchUncaught() {
  const seen: string[] = [];
  const onErr = (e: unknown) => seen.push(e instanceof Error ? e.message : String(e));
  process.on("uncaughtException", onErr);
  process.on("unhandledRejection", onErr);
  return {
    seen,
    stop() {
      process.off("uncaughtException", onErr);
      process.off("unhandledRejection", onErr);
    },
  };
}

test("a reload with a flush mid-delivery, mail behind it and a service mid-await: nothing throws or touches the closed database", async () => {
  const uncaught = watchUncaught();
  try {
    const h = fakeBb();
    const seed = new Engine(h.real as never, { now: Date.now, deliver: async (): Promise<DeliverResult> => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
    seed.register("T-cos", "cos", null);
    seed.register("T-a", "lead", "demo");
    seed.register("T-b", "lead", "other");
    await plugin(h.bb);
    h.start("memory");
    h.start("clock");
    // the clock's first pass collects XP and waits there: a pass the stopped service will stop waiting on
    await until("the clock's pass to wait on bb", () => h.xpReads.length > 0);

    const r = await h.tool("orch_send", "T-cos", { to: "lead:demo", text: "please look", needs_reply: true });
    assert.ok(!r.isError, r.content[0]!.text);
    await until("the wake to lead:demo to be on its way", () => h.sent.includes("T-a"));
    // mail while that delivery is in flight: the flush runs again once it ends
    await h.tool("orch_send", "T-cos", { to: "lead:other", text: "and this", needs_reply: true });
    // a deadline still to come: a wake timer would be armed for it
    await h.tool("orch_send", "T-cos", { to: "lead:other", text: "later", severity: "INFO", due_at: Date.now() + 150 });

    await h.dispose();
    h.sends.open();
    h.xp.open();
    await quiet(400);

    assert.deepEqual(h.late.db, [], "nothing reads or writes the database after bb closed it");
    assert.deepEqual(h.late.sdk, [], "nothing calls bb after bb invalidated the handle");
    assert.deepEqual(uncaught.seen, [], "no uncaught error");
  } finally {
    uncaught.stop();
  }
});

test("a closed engine's deferred entry points do nothing and never throw", async () => {
  const root = mkdtempSync(join(SCRATCH, "reload-race-"));
  roots.push(root);
  for (const how of ["close()", "the database closed under it"] as const) {
    const db = new DatabaseSync(join(root, `${how.length}.db`));
    let delivered = 0;
    const e = new Engine(db as never, { now: Date.now, deliver: async (): Promise<DeliverResult> => (delivered++, { delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} }, { batchInbox: true, inboxDebounceMs: 0 });
    const cos = e.register("T-cos", "cos", null);
    e.register("T-a", "lead", "demo");
    e.send(cos, "lead:demo", "hi", null, null, { needsReply: true });
    if (how === "close()") e.close();
    db.close();
    assert.equal(e.closed, true, how);
    await assert.doesNotReject(e.flush(), how);
    assert.doesNotThrow(() => e.tick(), how);
    assert.equal(e.nextWakeAt(), null, how);
    assert.doesNotThrow(() => e.ensureProject("later", null), how);
    assert.equal(delivered, 0, how);
  }
});

test("an engine closed while a delivery is in flight stops there: no write, no next delivery", async () => {
  const root = mkdtempSync(join(SCRATCH, "reload-race-"));
  roots.push(root);
  const db = new DatabaseSync(join(root, "data.db"));
  const g = gate();
  const to: string[] = [];
  const e = new Engine(db as never, { now: Date.now, deliver: async (threadId): Promise<DeliverResult> => (to.push(threadId), await g.opened, { delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} }, { batchInbox: true, inboxDebounceMs: 0 });
  const cos = e.register("T-cos", "cos", null);
  e.register("T-a", "lead", "demo");
  e.register("T-b", "lead", "other");
  e.send(cos, "lead:demo", "one", null, null, { needsReply: true });
  e.send(cos, "lead:other", "two", null, null, { needsReply: true });
  await new Promise((r) => setTimeout(r, 5));
  const flushing = e.flush();
  await until("the first delivery", () => to.length === 1);
  e.close();
  db.close();
  g.open();
  await assert.doesNotReject(flushing);
  assert.equal(to.length, 1, "the second recipient is not woken by a closed engine");
});
