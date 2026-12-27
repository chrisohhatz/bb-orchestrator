import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import plugin, { isOwnInboxNotice } from "../server.ts";
import { Engine } from "../core/engine.ts";
import { BatchInbox, INBOX_READ_BUDGET, REARM_COOLDOWN_MS, WAKE_DIGEST_CAP, WAKE_VISIBLE_CAP, inboxResponseBytes } from "../core/batch-inbox.ts";
import { WRITES } from "../contract.ts";
import { testScratchDir } from "./scratch.ts";

const SCRATCH = testScratchDir();
mkdirSync(SCRATCH, { recursive: true });
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

type InputPart = { type: string; text?: string; path?: string; visibility?: string; mentions?: unknown[] };
type SentCall = { threadId: string; mode: string; input: InputPart[] };
type QueuedUpdate = { threadId: string; queuedMessageId: string; expectedUpdatedAt: number; input: InputPart[] };

function host(opts: {
  status?: string | ((threadId: string) => string);
  delivery?: "sent" | "queued" | ((threadId: string) => "sent" | "queued");
  steerAfterMs?: number;
  imagePath?: string;
  updateThrowsSync?: boolean;
  archivedAt?: (threadId: string) => number | null;
  environmentId?: (threadId: string) => string | null;
  environment?: (environmentId: string) => { path?: string; hostId: string; isWorktree: boolean };
  workspaceStatus?: () => unknown;
} = {}) {
  const root = mkdtempSync(join(SCRATCH, "quiet-wakes-"));
  roots.push(root);
  mkdirSync(join(root, "projects", "demo"), { recursive: true });
  writeFileSync(join(root, "projects", "demo", "PROJECT.md"), "# demo\n");
  writeFileSync(join(root, "projects", "demo", "project.json"), JSON.stringify({ slug: "demo", archived_at: null }));
  const db = Object.assign(new DatabaseSync(":memory:"), { name: ":memory:" });
  const sends: SentCall[] = [];
  const updates: QueuedUpdate[] = [];
  const warnings: string[] = [];
  const info: string[] = [];
  const listeners = new Map<string, ((ev: any) => void)[]>();
  const tools: Record<string, { execute: (p: unknown, ctx: { threadId: string }) => Promise<any> }> = {};
  let contribute: ((ctx: { threadId?: string }) => string | null) | undefined;
  const routes = new Map<string, (c: any) => Promise<Response>>();
  const statusOf = (id: string) => (typeof opts.status === "function" ? opts.status(id) : (opts.status ?? "idle"));
  const deliveryOf = (id: string) => (typeof opts.delivery === "function" ? opts.delivery(id) : (opts.delivery ?? (statusOf(id) === "idle" || statusOf(id) === "error" ? "sent" : "queued")));
  const services = new Map<string, { start: (signal: AbortSignal) => Promise<void> }>();
  const sdk = (path: string[]): any =>
    new Proxy(function () {}, {
      get: (_t, k) => (k === "then" ? undefined : sdk([...path, String(k)])),
      apply: (_t, _this, args: any[]) => {
        const p = path.join(".");
        if (p === "threads.send") {
          sends.push({ threadId: args[0].threadId, mode: args[0].mode, input: args[0].input });
          return Promise.resolve(
            deliveryOf(args[0].threadId) === "sent"
              ? { delivery: "sent", ok: true }
              : { delivery: "queued", ok: true, queuedMessage: { id: `q-${sends.length}`, updatedAt: 12345 } },
          );
        }
        if (p === "threads.queuedMessages.update") {
          if (opts.updateThrowsSync) throw new Error("sync queued update boom");
          updates.push(args[0]);
          return Promise.resolve({ ok: true });
        }
        if (p === "threads.get") {
          const threadId = args[0].threadId;
          return Promise.resolve({ id: threadId, status: statusOf(threadId), archivedAt: opts.archivedAt?.(threadId) ?? null, projectId: "bbp-1", environmentId: opts.environmentId?.(threadId) ?? null });
        }
        if (p === "environments.get") return Promise.resolve().then(() => opts.environment?.(args[0].environmentId));
        if (p === "system.config") return Promise.resolve({ primaryHostId: "host-1" });
        if (p === "plugins.callRpc" && args[0].method === "workspaceStatus") return Promise.resolve(opts.workspaceStatus?.());
        if (p === "threads.list") return Promise.resolve([]);
        if (p === "threads.uploadImage" && opts.imagePath) return Promise.resolve({ type: "localImage", path: opts.imagePath });
        if (/\.list$/.test(p)) return Promise.resolve([]);
        return Promise.resolve({});
      },
    });
  const noop: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : noop), apply: () => noop });
  const bb: any = new Proxy(
    {},
    {
      get(_t, k) {
        if (k === "pluginId") return "orchestrator";
        if (k === "settings")
          return {
            define: (schema: Record<string, { default: unknown }>) => {
              const v: any = Object.fromEntries(Object.entries(schema).map(([key, d]) => [key, d.default]));
              Object.assign(v, {
                stateDir: join(root, "state"),
                projectsDir: join(root, "projects"),
                memoryConfig: "",
                diskPath: root,
                batchInbox: true,
                inboxDebounceMs: 200,
                inboxGapMs: 0,
                inboxSteerAfterMs: opts.steerAfterMs ?? 0,
                prPollMinutes: 0,
                integrationRoutes: '{"fleet":["lead:demo"]}',
              });
              return { get: async () => v, onChange: () => {} };
            },
          };
        if (k === "storage") return { database: () => db, kv: { get: async () => null, set: async () => {}, delete: async () => {} } };
        if (k === "sdk") return sdk([]);
        if (k === "agents")
          return new Proxy(
            { registerTool: (t: any) => (tools[t.name] = t), contributeInstructions: (fn: (ctx: { threadId?: string }) => string | null) => (contribute = fn) } as any,
            { get: (o, kk) => o[kk] ?? (() => {}) },
          );
        if (k === "events")
          return {
            on: (name: string, fn: (ev: any) => void) => {
              const list = listeners.get(name) ?? [];
              list.push(fn);
              listeners.set(name, list);
            },
          };
        if (k === "http") return { route: (_m: string, path: string, handler: (c: any) => Promise<Response>) => routes.set(path, handler) };
        if (k === "background") return { service: (name: string, s: { start: (signal: AbortSignal) => Promise<void> }) => services.set(name, s) };
        if (k === "log") return { info: (m: string) => info.push(String(m)), warn: (m: string) => warnings.push(String(m)), error: () => {} };
        return noop;
      },
    },
  );
  const emit = (name: string, ev: any) => {
    for (const fn of listeners.get(name) ?? []) fn(ev);
  };
  const post = async (path: string, body: unknown) => {
    const h = routes.get(path);
    assert.ok(h, `route ${path}`);
    const res = await h({
      req: {
        url: `http://127.0.0.1:1${path}`,
        json: async () => body,
        header: (n: string) => (n === "origin" ? "http://127.0.0.1:1" : n === "sec-fetch-site" ? "same-origin" : undefined),
      },
      json: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s }),
    });
    return (await res.json()) as { ok: boolean; result?: any; error?: { message: string } };
  };
  return { bb, db, sends, updates, warnings, info, emit, tools, post, services, root, instructions: (threadId: string) => contribute?.({ threadId }) ?? null };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flushUntil = async (h: ReturnType<typeof host>, tid: string, check: () => boolean) => {
  for (let i = 0; i < 60 && !check(); i++) {
    await sleep(50);
    await h.tools.orch_inbox!.execute({}, { threadId: tid });
  }
};
const visibleParts = (s: SentCall) => s.input.filter((p) => p.visibility !== "agent-only");
const hiddenParts = (s: SentCall) => s.input.filter((p) => p.visibility === "agent-only");

test("idle wakes hold for archived or missing worktrees and deliver agent-only when available", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let worktree = "";
  let archivedAt: number | null = 1;
  let workspaceReads = 0;
  const h = host({
    status: "idle",
    archivedAt: (id) => id === "T-w1" ? archivedAt : null,
    environmentId: (threadId) => threadId,
    environment: (id) => {
      if (id === "T-cos") throw new Error("bb environment lookup unavailable");
      return { hostId: "host-1", isWorktree: true, path: id === "T-lead" ? undefined : worktree };
    },
    workspaceStatus: () => {
      workspaceReads++;
      return { outcome: "unavailable", failure: { code: "path_not_found", workspacePath: worktree } };
    },
  });
  worktree = join(h.root, "removed-worktree");
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos = e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  const worker = e.register("T-w1", "thread", "demo", "T-lead");
  for (const a of [cos, lead, worker]) e.setStatus(a.threadId, "idle");
  await plugin(h.bb);

  await h.tools.orch_send!.execute({ to: worker.address, text: "task from lead", severity: "ACTION" }, { threadId: lead.threadId });
  const wake = () => h.db.prepare("SELECT state, attempts, due_at FROM inbox_wakes WHERE recipient=?").get(worker.address);
  const flush = async () => { await h.tools.orch_inbox!.execute({}, { threadId: cos.threadId }); };
  const expectHeld = async (reason: string, backoff: number) => {
    const due = wake()!.due_at as number;
    t.mock.timers.setTime(due);
    await flushUntil(h, cos.threadId, () => (wake()?.state === "pending" && wake()?.due_at !== due) || h.sends.length > 0);
    assert.equal(h.sends.length, 0, `bb must receive no send for ${reason}`);
    assert.equal(wake()?.state, "pending");
    assert.equal(wake()?.attempts, 0);
    assert.equal(wake()?.due_at, Date.now() + backoff, reason);
  };
  await expectHeld("the archived thread", 200);
  assert.equal(workspaceReads, 0);
  archivedAt = null;
  await expectHeld("the removed worktree", REARM_COOLDOWN_MS);
  const removedDue = wake()!.due_at as number;
  t.mock.timers.setTime(Date.now() + 200);
  await flush();
  assert.equal(workspaceReads, 1);
  assert.equal(wake()?.due_at, removedDue);
  mkdirSync(worktree);
  t.mock.timers.setTime(removedDue - 1);
  await flush();
  assert.equal(h.sends.length, 0);
  const removedLogs = () => [...h.info, ...h.warnings].filter((line) => line.includes(worker.threadId) && line.includes("worktree folder removed"));
  assert.equal(removedLogs().length, 1);
  assert.ok(!h.warnings.some((line) => line.includes("failed")));

  await h.tools.orch_send!.execute({ to: "cos", text: "status update from lead", severity: "ACTION" }, { threadId: lead.threadId });
  await h.tools.orch_send!.execute({ to: "lead:demo", text: "plan from cos", severity: "ACTION" }, { threadId: cos.threadId });
  t.mock.timers.setTime(removedDue);
  await flushUntil(h, cos.threadId, () => h.sends.some((x) => x.threadId === worker.threadId));
  assert.equal(h.sends.filter((x) => x.threadId === worker.threadId).length, 1);
  t.mock.timers.setTime(Date.now() + 200);
  await flushUntil(h, cos.threadId, () => [cos, lead].every((a) => h.sends.some((x) => x.threadId === a.threadId)));
  assert.equal(removedLogs().length, 1);

  for (const [tid, expected] of [
    ["T-cos", "status update from lead"],
    ["T-lead", "plan from cos"],
    ["T-w1", "task from lead"],
  ] as const) {
    const w = h.sends.find((x) => x.threadId === tid && x.input.some((p) => p.text?.includes("Inbox wake")));
    assert.ok(w, `wake sent to ${tid}`);
    assert.equal(visibleParts(w!).length, 0, `${tid}: zero visible parts`);
    assert.equal(hiddenParts(w!).length, 1, `${tid}: one agent-only part`);
    assert.ok(hiddenParts(w!)[0]!.text?.includes(expected), `${tid}: digest body in agent-only part`);
    const cur = /orch_ack\(through="([0-9a-f]{64})"\)/.exec(hiddenParts(w!)[0]!.text ?? "")?.[1];
    assert.ok(cur, `${tid}: cursor present in agent-only digest`);
    const ack = await h.tools.orch_ack!.execute({ through: cur }, { threadId: tid });
    assert.equal(ack.isError, undefined, `${tid}: cursor ack works`);
  }
});

test("owner.message and owner.cos riding inside a wake keep the owner's words visible and the envelope/cursor agent-only", async () => {
  const h = host({ status: "idle" });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos = e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  const worker = e.register("T-w1", "thread", "demo", "T-lead");
  for (const a of [cos, lead, worker]) e.setStatus(a.threadId, "idle");
  await plugin(h.bb);

  // An agent message and an owner Talk-to-lead message arrive in the same wake to the lead.
  await h.tools.orch_send!.execute({ to: "lead:demo", text: "worker internal note" }, { threadId: worker.threadId });
  // Post both owner messages concurrently so the copy and owner.cos enqueue before the debounce window fires.
  const [dmRes, cosRes] = await Promise.all([
    h.post(WRITES.directMessage, { slug: "demo", text: "Hold the release until noon.", followUp: null }),
    h.post(WRITES.cosMessage, { text: "Give me the midday check-in." }),
  ]);
  assert.equal(dmRes.ok, true);
  assert.equal(cosRes.ok, true);
  await flushUntil(
    h,
    worker.threadId,
    () =>
      h.sends.some((x) => x.threadId === lead.threadId && x.input.some((p) => p.text?.includes("Inbox wake"))) &&
      h.sends.some((x) => x.threadId === cos.threadId && x.input.some((p) => p.text?.includes("Give me the midday check-in."))),
  );

  const leadWake = h.sends.find((x) => x.threadId === lead.threadId && x.input.some((p) => p.text?.includes("Inbox wake")));
  assert.ok(leadWake, "lead woken");
  assert.deepEqual(
    visibleParts(leadWake!).map((p) => p.text),
    ["Hold the release until noon."],
    "only the owner's own words are visible; no envelope, cursor, rules, or worker note",
  );
  assert.equal(hiddenParts(leadWake!).length, 1);
  assert.match(hiddenParts(leadWake!)[0]!.text ?? "", /Inbox wake/);
  assert.match(hiddenParts(leadWake!)[0]!.text ?? "", /worker internal note/);
  assert.match(hiddenParts(leadWake!)[0]!.text ?? "", /orch_ack\(through="/);

  const cosWake = h.sends.find((x) => x.threadId === cos.threadId && x.input.some((p) => p.text?.includes("Give me the midday check-in.")));
  assert.ok(cosWake, "CoS woken");
  assert.deepEqual(
    visibleParts(cosWake!).map((p) => p.text),
    ["Give me the midday check-in."],
    "only the owner's own message to the CoS is visible; the copy of the lead DM stays hidden",
  );
  assert.match(hiddenParts(cosWake!)[0]!.text ?? "", /orch_reply_owner/);
});

test("a read-only copy to the CoS (sender=person, kind=copy) stays 100% agent-only", async () => {
  const h = host({ status: "idle" });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos = e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  for (const a of [cos, lead]) e.setStatus(a.threadId, "idle");
  await plugin(h.bb);

  assert.equal((await h.post(WRITES.directMessage, { slug: "demo", text: "Lead-only note.", followUp: null })).ok, true);
  await h.tools.orch_send!.execute({ to: "cos", text: "ping cos", severity: "ACTION" }, { threadId: lead.threadId });
  await flushUntil(h, lead.threadId, () => h.sends.some((x) => x.threadId === cos.threadId && x.input.some((p) => p.text?.includes("Inbox wake"))));

  const cosWake = h.sends.find((x) => x.threadId === cos.threadId && x.input.some((p) => p.text?.includes("Inbox wake")));
  assert.ok(cosWake, "CoS woken");
  assert.equal(visibleParts(cosWake!).length, 0, "copy of lead DM must not render as an owner bubble in CoS chat");
  assert.match(hiddenParts(cosWake!)[0]!.text ?? "", /copy of .*direct message/);
});

test("queued non-owner wakes get a short visible line so bb's queue bar never shows (empty message)", async () => {
  const h = host({ status: "active" });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos = e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  e.setStatus(lead.threadId, "idle");
  await plugin(h.bb);

  await Promise.all([
    h.tools.orch_send!.execute({ to: lead.address, text: "first", severity: "ACTION" }, { threadId: cos.threadId }),
    h.tools.orch_send!.execute({ to: lead.address, text: "second", severity: "ACTION" }, { threadId: cos.threadId }),
  ]);
  await flushUntil(h, cos.threadId, () => h.sends.some((x) => x.threadId === lead.threadId));

  const w = h.sends.find((x) => x.threadId === lead.threadId);
  assert.ok(w);
  assert.equal(w!.mode, "queue-if-active");
  assert.deepEqual(
    visibleParts(w!).map((p) => p.text),
    ["Orchestrator · 2 items"],
  );
  assert.equal(hiddenParts(w!).length, 1);
  assert.match(hiddenParts(w!)[0]!.text ?? "", /Read unread with orch_inbox a page at a time/);
});

test("race-queued wake (idle at threads.get, queued at threads.send) updates its queued row to add the short visible label", async () => {
  const h = host({ status: "idle", delivery: "queued" });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos = e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  e.setStatus(lead.threadId, "idle");
  await plugin(h.bb);

  await h.tools.orch_send!.execute({ to: lead.address, text: "hello", severity: "ACTION" }, { threadId: cos.threadId });
  await flushUntil(h, cos.threadId, () => h.updates.length > 0);

  assert.equal(h.updates.length, 1, "queued row updated with visible label");
  assert.equal(h.updates[0]!.expectedUpdatedAt, 12345);
  assert.equal(h.updates[0]!.input[0]!.text, "Orchestrator · 1 item");
  assert.equal(h.updates[0]!.input[0]!.visibility, undefined);
  assert.equal(h.updates[0]!.input[1]!.visibility, "agent-only");
  assert.match(h.updates[0]!.input[1]!.text ?? "", /Read unread with orch_inbox/);
});

test("multi-part bodies still work end-to-end when the wake goes agent-only", async () => {
  const h = host({ status: "idle" });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos = e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  e.setStatus(lead.threadId, "idle");
  const body = "你好世界".repeat(5000);
  const big = e.importMail({
    source: "fleet",
    id: "big-quiet",
    originalId: "big-quiet",
    to: lead.address,
    sender: "worker",
    task: "multi-part",
    severity: "NEEDS-COS",
    summary: "Large payload",
    body,
    refs: [],
    re: null,
    createdAt: Date.now(),
    dueAt: null,
    needsReply: true,
  });
  await plugin(h.bb);

  await flushUntil(h, cos.threadId, () => h.sends.some((x) => x.threadId === lead.threadId && x.input.some((p) => p.text?.includes("Inbox wake"))));

  const wake = h.sends.find((x) => x.threadId === lead.threadId && x.input.some((p) => p.text?.includes("Inbox wake")));
  assert.ok(wake, "lead woken for multi-part item");
  assert.equal(visibleParts(wake!).length, 0, "multi-part wake is still hidden from transcript");
  const wakeText = hiddenParts(wake!)[0]!.text ?? "";
  assert.ok(inboxResponseBytes(wakeText) <= WAKE_DIGEST_CAP);
  assert.match(wakeText, /part=1/);
  assert.doesNotMatch(wakeText, /through="/);

  const countMatch = /Read all (\d+) parts/.exec(wakeText);
  assert.ok(countMatch, "part count advertised");
  const totalParts = Number(countMatch![1]);
  assert.ok(totalParts >= 4, `expected >= 4 parts, got ${totalParts}`);
  let reassembled = "";
  for (let p = 1; p <= totalParts; p++) {
    const r = await h.tools.orch_inbox!.execute({ id: big.id, part: p }, { threadId: lead.threadId });
    assert.equal(r.isError, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(r)) <= INBOX_READ_BUDGET);
    reassembled += r.content[0]!.text;
  }
  assert.ok(reassembled.includes("你好世界"), "parts carried the body");

  const pageRes = await h.tools.orch_inbox!.execute({}, { threadId: lead.threadId });
  const page = JSON.parse(pageRes.content[0]!.text) as { cursor: string | null; count: number; text: string };
  assert.ok(page.cursor, "cursor issued after all parts read");
  assert.equal(page.count, 1);
  assert.match(page.text, /All parts read with orch_inbox/);
  const ackRes = await h.tools.orch_ack!.execute({ through: page.cursor }, { threadId: lead.threadId });
  assert.equal(ackRes.isError, undefined);
});

test("queued wake carrying an owner.message shows the owner's words (not the generic Orchestrator label)", async () => {
  const h = host({ status: "active" });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  e.setStatus(lead.threadId, "idle");
  await plugin(h.bb);

  assert.equal((await h.post(WRITES.directMessage, { slug: "demo", text: "Pause the rollout now.", followUp: null })).ok, true);
  await flushUntil(h, "T-cos", () => h.sends.some((x) => x.threadId === lead.threadId));

  const w = h.sends.find((x) => x.threadId === lead.threadId);
  assert.ok(w);
  assert.deepEqual(
    visibleParts(w!).map((p) => p.text),
    ["Pause the rollout now."],
  );
  assert.equal(hiddenParts(w!).length, 1);
  assert.match(hiddenParts(w!)[0]!.text ?? "", /Read unread with orch_inbox a page at a time/);
});

test("mid-turn nudge goes 100% agent-only with steer-if-active", async () => {
  const h = host({ status: (id) => (id === "T-lead" ? "active" : "idle"), steerAfterMs: 100 });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos = e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  e.setStatus(lead.threadId, "active");
  await plugin(h.bb);

  const stop = new AbortController();
  const clock = h.services.get("clock")!.start(stop.signal);
  try {
    await sleep(150);
    await h.tools.orch_send!.execute({ to: lead.address, text: "urgent check", severity: "ACTION" }, { threadId: cos.threadId });
    for (let i = 0; i < 60 && !h.sends.some((x) => x.threadId === lead.threadId); i++) await sleep(50);
    const nudge = h.sends.find((x) => x.threadId === lead.threadId);
    assert.ok(nudge, "nudge sent");
    assert.equal(nudge!.mode, "steer-if-active");
    assert.equal(visibleParts(nudge!).length, 0, "nudge has zero visible parts");
    assert.equal(hiddenParts(nudge!).length, 1);
    assert.match(hiddenParts(nudge!)[0]!.text ?? "", /actionable item waiting \(cos\): call orch_inbox now/);
  } finally {
    stop.abort();
    await clock;
  }
});

test("attached images on an owner.message riding inside a wake stay visible before the agent-only digest", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
  const imgPath = join(SCRATCH, "wake-owner-img.png");
  writeFileSync(imgPath, png);
  const h = host({ status: "idle", imagePath: imgPath });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  e.setStatus(lead.threadId, "idle");
  await plugin(h.bb);

  const up = await h.post(WRITES.directImage, { slug: "demo", name: "shot.png", mime: "image/png", data: png.toString("base64") });
  assert.equal(up.ok, true, JSON.stringify(up));
  const sent = await h.post(WRITES.directMessage, { slug: "demo", text: "Look at this.", followUp: null, images: [up.result] });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  await flushUntil(h, "T-cos", () => h.sends.some((x) => x.threadId === lead.threadId));

  const w = h.sends.find((x) => x.threadId === lead.threadId);
  assert.ok(w);
  assert.equal(visibleParts(w!).length, 2, "owner text + image stay visible");
  assert.match(visibleParts(w!)[0]!.text ?? "", /^Look at this\./);
  assert.equal(visibleParts(w!)[1]!.type, "localImage");
  assert.equal(hiddenParts(w!).length, 1);
  assert.match(hiddenParts(w!)[0]!.text ?? "", /Inbox wake/);
  rmSync(imgPath, { force: true });
});

test("agent instructions tell roles to keep wake replies silent or one short line", async () => {
  const h = host({ status: "idle" });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos = e.register("T-cos", "cos", null);
  await plugin(h.bb);
  const text = h.instructions(cos.threadId) ?? "";
  assert.match(text, /silent or to one short line/i);
  assert.match(text, /hidden from the owner's transcript/i);
});

test("owner words stay visible even when past the 16 KB first page or behind a stubbed first item", async () => {
  const h = host({ status: "idle" });
  let clock = 1_000_000;
  const e = new Engine(h.db as never, { now: () => clock, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  const w = e.register("T-w1", "thread", "demo", "T-lead");
  e.setStatus(lead.threadId, "idle");

  // Fill >16 KB with high-urgency worker items so the owner's message lands past page 1.
  for (let i = 0; i < 6; i++) e.send(w, lead.address, `worker payload ${i}: ${"x".repeat(3500)}`, null, null, { severity: "ACTION" });
  e.ownerMessage("demo", "Ship the hotfix before 5pm.");

  const delivered: { text: string; visibleText: string; ownerItemIds: string[] }[] = [];
  const batch = new BatchInbox(h.db as never, () => clock);
  await batch.flush({
    debounceMs: 0,
    retryMs: 60_000,
    agent: (addr) => (addr === lead.address ? lead : null),
    held: () => false,
    deliver: async (_a, text, _tok, _bare, meta) => {
      delivered.push({ text, visibleText: meta?.visibleText ?? "", ownerItemIds: meta?.ownerItemIds ?? [] });
      return { delivery: "sent" };
    },
    log: () => {},
  });
  assert.equal(delivered.length, 1);
  assert.match(delivered[0]!.text, /more unread, not shown here/, "owner item is past page 1");
  assert.equal(delivered[0]!.visibleText, "Ship the hotfix before 5pm.");
  assert.equal(delivered[0]!.ownerItemIds.length, 1);

  // Stub case: an oversized 60 KB item first (count=0, more=2), followed by an owner message.
  const h2 = host({ status: "idle" });
  const e2 = new Engine(h2.db as never, { now: () => clock, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  e2.register("T-cos", "cos", null);
  e2.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead2 = e2.register("T-lead", "lead", "demo");
  e2.setStatus(lead2.threadId, "idle");
  e2.importMail({
    source: "fleet",
    id: "huge-first",
    originalId: "huge-first",
    to: lead2.address,
    sender: "worker",
    task: "stub",
    severity: "NEEDS-COS",
    summary: "Huge",
    body: "你好世界".repeat(5000),
    refs: [],
    re: null,
    createdAt: clock,
    dueAt: null,
    needsReply: true,
  });
  e2.ownerMessage("demo", "Check the stubbed alert right away.");
  const delivered2: { text: string; visibleText: string }[] = [];
  const batch2 = new BatchInbox(h2.db as never, () => clock);
  await batch2.flush({
    debounceMs: 0,
    retryMs: 60_000,
    agent: (addr) => (addr === lead2.address ? lead2 : null),
    held: () => false,
    deliver: async (_a, text, _tok, _bare, meta) => {
      delivered2.push({ text, visibleText: meta?.visibleText ?? "" });
      return { delivery: "sent" };
    },
    log: () => {},
  });
  assert.equal(delivered2.length, 1);
  assert.match(delivered2[0]!.text, /No ack cursor yet/, "first item triggered stub case");
  assert.equal(delivered2[0]!.visibleText, "Check the stubbed alert right away.");
});

test("oversized pasted owner messages and bursts are capped to WAKE_VISIBLE_CAP with an orch_inbox pointer", async () => {
  const h = host({ status: "idle" });
  let clock = 1_000_000;
  const e = new Engine(h.db as never, { now: () => clock, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  e.setStatus(lead.threadId, "idle");

  // 1) Single huge pasted owner message (>32 KB, multi-part) with multi-byte UTF-8 characters.
  const huge = "Start of huge paste: " + "你好世界".repeat(5000);
  const batch = new BatchInbox(h.db as never, () => clock);
  h.db
    .prepare(
      `INSERT INTO items(id,kind,sender,recipient,ref,body,state,needs_ack,send_key,created_at) VALUES('i-huge-owner','owner.cos','person',?,NULL,?,'pending',0,NULL,?)`,
    )
    .run(lead.address, huge, clock);
  batch.record(
    { id: "i-huge-owner", kind: "owner.cos", sender: "person", recipient: lead.address, ref: null, body: huge, state: "pending", needsAck: false, sendKey: null, attempts: 0, queuedMessageId: null, createdAt: clock, deliveredAt: null, closedAt: null, outcome: null, note: null, deadAt: null, onBoard: false, about: null },
    { severity: "ACTION" },
  );
  const seen: string[] = [];
  await batch.flush({
    debounceMs: 0,
    retryMs: 60_000,
    agent: (addr) => (addr === lead.address ? lead : null),
    held: () => false,
    deliver: async (_a, _text, _tok, _bare, meta) => {
      seen.push(meta?.visibleText ?? "");
      return { delivery: "sent" };
    },
    log: () => {},
  });
  assert.equal(seen.length, 1);
  assert.ok(Buffer.byteLength(seen[0]!) <= WAKE_VISIBLE_CAP, `visibleText capped (${Buffer.byteLength(seen[0]!)} <= ${WAKE_VISIBLE_CAP})`);
  assert.ok(seen[0]!.startsWith("Start of huge paste:"));
  assert.match(seen[0]!, /orch_inbox\(id="i-huge-owner", part=1\)/);

  // 2) Medium-large owner message (between WAKE_VISIBLE_CAP and INBOX_READ_BUDGET) points to orch_inbox(id=...).
  const med = "Medium paste: " + "你好世界".repeat(990);
  const medItem = e.ownerMessage("demo", med);
  clock += 1000;
  h.db.prepare(`DELETE FROM inbox_wakes WHERE recipient=?`).run(lead.address);
  await batch.flush({
    debounceMs: 0,
    retryMs: 60_000,
    agent: (addr) => (addr === lead.address ? lead : null),
    held: () => false,
    deliver: async (_a, _text, _tok, _bare, meta) => {
      seen.push(meta?.visibleText ?? "");
      return { delivery: "sent" };
    },
    log: () => {},
  });
  assert.equal(seen.length, 2);
  assert.ok(Buffer.byteLength(seen[1]!) <= WAKE_VISIBLE_CAP);
  assert.match(seen[1]!, new RegExp(`orch_inbox\\(id="${medItem.id}"\\)`));

  // 3) Burst of many owner messages never exceeds WAKE_VISIBLE_CAP and notes remaining count.
  for (let i = 0; i < 12; i++) e.ownerMessage("demo", `Owner note #${i}: ${"q".repeat(600)}`);
  h.db.prepare(`DELETE FROM inbox_wakes WHERE recipient=?`).run(lead.address);
  await batch.flush({
    debounceMs: 0,
    retryMs: 60_000,
    agent: (addr) => (addr === lead.address ? lead : null),
    held: () => false,
    deliver: async (_a, _text, _tok, _bare, meta) => {
      seen.push(meta?.visibleText ?? "");
      return { delivery: "sent" };
    },
    log: () => {},
  });
  assert.equal(seen.length, 3);
  assert.ok(Buffer.byteLength(seen[2]!) <= WAKE_VISIBLE_CAP);
  assert.match(seen[2]!, /\(\+\d+ more — read with orch_inbox\)/);
});

test("re-sent and re-armed wakes never repeat owner words once shown, persisted across restarts", async () => {
  const h = host({ status: "idle" });
  let clock = 1_000_000;
  const e = new Engine(h.db as never, { now: () => clock, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  e.setStatus(lead.threadId, "idle");
  const dm = e.ownerMessage("demo", "Deploy only after staging passes.");

  const batch1 = new BatchInbox(h.db as never, () => clock);
  const attempts: { visibleText: string; ownerItemIds: string[]; delivery: "held" | "sent" }[] = [];

  // Attempt 0: held -> must NOT mark owner_shown_at.
  await batch1.flush({
    debounceMs: 0,
    retryMs: 60_000,
    agent: (addr) => (addr === lead.address ? lead : null),
    held: () => false,
    deliver: async (_a, _text, _tok, _bare, meta) => {
      attempts.push({ visibleText: meta?.visibleText ?? "", ownerItemIds: meta?.ownerItemIds ?? [], delivery: "held" });
      return { delivery: "held", why: "stopped" };
    },
    log: () => {},
  });
  assert.equal(attempts[0]!.visibleText, "Deploy only after staging passes.");
  assert.equal((h.db.prepare(`SELECT owner_shown_at FROM inbox_entries WHERE item_id=?`).get(dm.id) as { owner_shown_at: number | null }).owner_shown_at, null);

  // Attempt 1: sent -> shows owner words once and persists owner_shown_at.
  await batch1.flush({
    debounceMs: 0,
    retryMs: 60_000,
    agent: (addr) => (addr === lead.address ? lead : null),
    held: () => false,
    deliver: async (_a, _text, _tok, _bare, meta) => {
      attempts.push({ visibleText: meta?.visibleText ?? "", ownerItemIds: meta?.ownerItemIds ?? [], delivery: "sent" });
      return { delivery: "sent" };
    },
    log: () => {},
  });
  assert.equal(attempts[1]!.visibleText, "Deploy only after staging passes.");
  assert.ok((h.db.prepare(`SELECT owner_shown_at FROM inbox_entries WHERE item_id=?`).get(dm.id) as { owner_shown_at: number | null }).owner_shown_at !== null);

  // Attempt 2 (retry after retryMs, on a fresh BatchInbox instance simulating plugin restart): must NOT repeat owner words.
  clock += 120_000;
  const batch2 = new BatchInbox(h.db as never, () => clock);
  await batch2.flush({
    debounceMs: 0,
    retryMs: 60_000,
    agent: (addr) => (addr === lead.address ? lead : null),
    held: () => false,
    deliver: async (_a, _text, _tok, _bare, meta) => {
      attempts.push({ visibleText: meta?.visibleText ?? "", ownerItemIds: meta?.ownerItemIds ?? [], delivery: "sent" });
      return { delivery: "sent" };
    },
    log: () => {},
  });
  assert.equal(attempts.length, 3);
  assert.equal(attempts[2]!.visibleText, "", "retry wake must not repeat already-shown owner words");
  assert.deepEqual(attempts[2]!.ownerItemIds, []);

  // Attempt 3 (dead -> re-armed after cooldown): still must NOT repeat owner words.
  clock += 120_000;
  await batch2.flush({
    debounceMs: 0,
    retryMs: 60_000,
    agent: (addr) => (addr === lead.address ? lead : null),
    held: () => false,
    deliver: async () => ({ delivery: "sent" }),
    log: () => {},
  });
  clock += 20 * 60_000;
  await batch2.flush({
    debounceMs: 0,
    retryMs: 60_000,
    agent: (addr) => (addr === lead.address ? lead : null),
    held: () => false,
    deliver: async (_a, _text, _tok, _bare, meta) => {
      attempts.push({ visibleText: meta?.visibleText ?? "", ownerItemIds: meta?.ownerItemIds ?? [], delivery: "sent" });
      return { delivery: "sent" };
    },
    log: () => {},
  });
  assert.equal(attempts.length, 4);
  assert.equal(attempts[3]!.visibleText, "", "re-armed wake must not repeat already-shown owner words");
});

test("isOwnInboxNotice and message.dispatched match mixed owner+agent-only wakes and ignore plain owner messages", async () => {
  const mixedWake = [
    { type: "text", text: "Hold the release until noon.", mentions: [] },
    { type: "text", text: "[orchestrator] Inbox wake abc123. This is your digest: ...", mentions: [], visibility: "agent-only" },
  ];
  const labeledNudge = [
    { type: "text", text: "Orchestrator · 1 item", mentions: [] },
    { type: "text", text: "[orchestrator] 1 actionable item waiting (cos): call orch_inbox now.", mentions: [], visibility: "agent-only" },
  ];
  const plainOwner = [{ type: "text", text: "Hold the release until noon.", mentions: [] }];

  assert.equal(isOwnInboxNotice("orchestrator", "orchestrator", mixedWake), true);
  assert.equal(isOwnInboxNotice("orchestrator", "orchestrator", labeledNudge), true);
  assert.equal(isOwnInboxNotice("orchestrator", "orchestrator", plainOwner), false);
  assert.equal(isOwnInboxNotice("orchestrator", null, mixedWake), false);
  assert.equal(isOwnInboxNotice("orchestrator", "other-plugin", mixedWake), false);
  assert.equal(isOwnInboxNotice("orchestrator", "orchestrator", undefined), false);

  // Drive the live message.dispatched handler on a moved thread: own mixed wake is not forwarded; plain owner message is forwarded.
  const h = host({ status: "idle" });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  e.register("T-lead-old", "lead", "demo");
  e.moveRole("T-lead-old", "T-lead-new", "test move");
  await plugin(h.bb);

  h.emit("message.dispatched", {
    entry: { id: "q-wake-mixed", threadId: "T-lead-old", originPluginId: "orchestrator", content: mixedWake, senderThreadId: null },
  });
  await sleep(60);
  assert.equal(
    h.sends.filter((s) => s.threadId === "T-lead-new").length,
    0,
    "dispatched mixed owner+agent-only wake on retired thread is recognized as ours and not forwarded",
  );

  h.emit("message.dispatched", {
    entry: { id: "q-plain-owner", threadId: "T-lead-old", originPluginId: null, content: plainOwner, senderThreadId: null },
  });
  for (let i = 0; i < 40 && !h.sends.some((s) => s.threadId === "T-lead-new"); i++) await sleep(25);
  const forwarded = h.sends.find((s) => s.threadId === "T-lead-new");
  assert.ok(forwarded, "plain owner message on retired thread is forwarded to successor");
  assert.ok(forwarded!.input.some((p) => p.text?.includes("Hold the release until noon.")));
});

test("synchronous throw from queuedMessages.update logs a warning and still returns queued", async () => {
  const h = host({ status: "idle", delivery: "queued", updateThrowsSync: true });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos = e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  e.setStatus(lead.threadId, "idle");
  await plugin(h.bb);

  await h.tools.orch_send!.execute({ to: lead.address, text: "hello", severity: "ACTION" }, { threadId: cos.threadId });
  await flushUntil(h, cos.threadId, () => h.warnings.some((w) => w.includes("queued label update failed")));

  assert.ok(h.warnings.some((w) => w.includes("sync queued update boom")), "sync error logged as warning");
  const row = h.db.prepare(`SELECT state, queued_id FROM inbox_wakes WHERE recipient=?`).get(lead.address) as { state: string; queued_id: string | null } | undefined;
  assert.equal(row?.state, "queued", "wake recorded as queued, not uncertain");
  assert.ok(row?.queued_id, "queued_id recorded");
});

test("queued mid-turn nudge gets a short visible label so bb's queue bar never shows (empty message)", async () => {
  const h = host({ status: (id) => (id === "T-lead" ? "active" : "idle"), delivery: "queued", steerAfterMs: 100 });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos = e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  e.setStatus(lead.threadId, "active");
  await plugin(h.bb);

  const stop = new AbortController();
  const clock = h.services.get("clock")!.start(stop.signal);
  try {
    await sleep(150);
    await h.tools.orch_send!.execute({ to: lead.address, text: "urgent check", severity: "ACTION" }, { threadId: cos.threadId });
    for (let i = 0; i < 60 && h.updates.length === 0; i++) await sleep(50);
    assert.equal(h.updates.length, 1, "queued nudge row updated with visible label");
    assert.equal(h.updates[0]!.input[0]!.text, "Orchestrator · 1 item");
    assert.equal(h.updates[0]!.input[0]!.visibility, undefined);
    assert.equal(h.updates[0]!.input[1]!.visibility, "agent-only");
    assert.match(h.updates[0]!.input[1]!.text ?? "", /actionable item waiting \(cos\): call orch_inbox now/);
  } finally {
    stop.abort();
    await clock;
  }
});

test("CoS per-card decision steer stays 100% agent-only and marking owner_shown_at never interferes with card woken_at", async () => {
  // 1) Active CoS receiving a new decision card gets a 100% agent-only per-card decision steer (and matches isOwnInboxNotice).
  const h = host({ status: (id) => (id === "T-cos" ? "active" : "idle"), steerAfterMs: 100 });
  const e = new Engine(h.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos = e.register("T-cos", "cos", null);
  e.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead = e.register("T-lead", "lead", "demo");
  e.setStatus(cos.threadId, "active");
  await plugin(h.bb);

  const stop = new AbortController();
  const clock = h.services.get("clock")!.start(stop.signal);
  try {
    await sleep(150);
    const askRes = await h.tools.orch_ask!.execute(
      {
        title: "Ship quiet wakes",
        question: "Ship quiet wakes together with 215?",
        options: [{ label: "(Recommended) Yes" }, { label: "Wait" }],
      },
      { threadId: lead.threadId },
    );
    assert.equal(askRes.isError, undefined, JSON.stringify(askRes));
    const cardId = /d-\S+/.exec(askRes.content[0]!.text)?.[0];
    assert.ok(cardId, "decision id returned");
    for (let i = 0; i < 60 && !h.sends.some((x) => x.threadId === cos.threadId); i++) await sleep(50);
    const steer = h.sends.find((x) => x.threadId === cos.threadId);
    assert.ok(steer, "CoS decision steer sent");
    assert.equal(steer!.mode, "steer-if-active");
    assert.equal(visibleParts(steer!).length, 0, "per-card CoS decision steer has zero visible parts");
    assert.equal(hiddenParts(steer!).length, 1);
    assert.match(hiddenParts(steer!)[0]!.text ?? "", new RegExp(`1 new decision waiting \\(${cardId} from lead:demo\\): call orch_inbox now\\.`));
    assert.equal(isOwnInboxNotice("orchestrator", "orchestrator", steer!.input), true);
  } finally {
    stop.abort();
    await clock;
  }

  // 2) Idle CoS wake carrying both an owner.cos message and a decision.new card marks owner_shown_at on the owner message
  //    and woken_at + triage.delivered_at on the decision card independently.
  const h2 = host({ status: "idle" });
  const e2 = new Engine(h2.db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos2 = e2.register("T-cos", "cos", null);
  e2.createProject("demo", "normal", "cos", "demo", "Demo.");
  const lead2 = e2.register("T-lead", "lead", "demo");
  e2.setStatus(cos2.threadId, "idle");
  const card2 = e2.ask(lead2, {
    title: "Release window",
    question: "Cut 1.45.75 now?",
    options: [{ label: "(Recommended) Cut now" }, { label: "Hold" }],
  });
  await plugin(h2.bb);
  const cosMsgRes = await h2.post(WRITES.cosMessage, { text: "Check the release card first." });
  assert.equal(cosMsgRes.ok, true);
  await flushUntil(h2, lead2.threadId, () => h2.sends.some((x) => x.threadId === cos2.threadId));

  const wake = h2.sends.find((x) => x.threadId === cos2.threadId);
  assert.ok(wake);
  assert.deepEqual(visibleParts(wake!).map((p) => p.text), ["Check the release card first."]);
  assert.match(hiddenParts(wake!)[0]!.text ?? "", new RegExp(card2.id));

  const ownerItemId = typeof cosMsgRes.result === "string" ? cosMsgRes.result : cosMsgRes.result?.id;
  const ownerRow = h2.db.prepare(`SELECT owner_shown_at, woken_at FROM inbox_entries WHERE item_id=?`).get(ownerItemId) as { owner_shown_at: number | null; woken_at: number | null };
  const cardRow = h2.db.prepare(`SELECT e.owner_shown_at, e.woken_at FROM inbox_entries e JOIN items i ON i.id=e.item_id WHERE i.ref=? AND e.recipient='cos'`).get(card2.id) as { owner_shown_at: number | null; woken_at: number | null };
  assert.ok(ownerRow.owner_shown_at !== null, "owner.cos entry marked owner_shown_at");
  assert.equal(cardRow.owner_shown_at, null, "decision.new entry not marked owner_shown_at");
  assert.ok(cardRow.woken_at !== null, "decision.new entry marked woken_at");
  const dAfter = JSON.parse((h2.db.prepare(`SELECT json FROM decisions WHERE id=?`).get(card2.id) as { json: string }).json);
  assert.ok(dAfter.orchestrator.triage.delivered_at, "decision triage.delivered_at stamped on wake delivery");
});
