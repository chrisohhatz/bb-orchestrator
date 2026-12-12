import { test, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../server.ts";
import { Engine } from "../core/engine.ts";
import { BB, DERIVED, KNOWN_TABLES, LIVE, NEXT_MOVES, OWNER_MAIL, PR_EVENTS, READS, STATUS, touches, type ChangeRead, type DerivedTable } from "../change-notice.ts";
import { statusParams } from "../core/status.ts";
import { cardAnswer, FOCUS_CHANNEL, FOCUS_MAX, rpcContract, WRITES, type Feed, type NeedsYou, type ViewPrefs, type WhatsLeft } from "../contract.ts";
import { ChangeTables, DerivedTables, recordWrites } from "../core/write-log.ts";
import { pr, seedBusy } from "./fixtures/busy-seed.ts";
import { withinKinds } from "./fixtures/derived-sql.ts";

const roots: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const close of cleanups.splice(0)) await close();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const tick = () => new Promise<void>((r) => setTimeout(r, 2));
const settle = (ms = 200) => new Promise<void>((r) => setTimeout(r, ms));
const WAIT_BOUND_MS = 15_000;
const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_r, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

const readTables = (sql: string) => [...sql.replace(/\s+/g, " ").matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/gi)].map((m) => m[1]!.toLowerCase());

type Handler = (input: unknown, ctx?: unknown) => unknown;

async function host(opts: { batchInbox?: boolean; kv?: unknown; githubLogin?: string; hostCall?: (method: string) => unknown; environment?: { id: string; hostId: string } } = {}) {
  const root = mkdtempSync(join(tmpdir(), "orch-reads-"));
  roots.push(root);
  const projects = join(root, "projects");
  mkdirSync(join(projects, "kite-app"), { recursive: true });
  writeFileSync(join(projects, "kite-app", "PROJECT.md"), "# kite-app\n");
  writeFileSync(join(projects, "kite-app", "project.json"), "{}");
  const proof = join(root, "proof.png");
  writeFileSync(proof, Buffer.from(PNG, "base64"));
  const raw = new DatabaseSync(join(root, "data.db"));
  raw.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF");
  const reads = new Set<string>();
  const sqls = new Set<string>();
  const db: any = {
    name: join(root, "data.db"),
    exec: (sql: string) => raw.exec(sql),
    prepare: (sql: string) => {
      const st = raw.prepare(sql);
      const t = readTables(sql);
      const mark = () => (t.forEach((x) => reads.add(x)), t.length && sqls.add(sql));
      return { run: (...a: any[]) => st.run(...a), get: (...a: any[]) => (mark(), st.get(...a)), all: (...a: any[]) => (mark(), st.all(...a)), iterate: (...a: any[]) => (mark(), st.iterate(...a)) };
    },
    close: () => raw.close(),
  };
  const clock = { t: Date.now() - 3 * 3_600_000 };
  const seedTables = new ChangeTables(KNOWN_TABLES);
  const seedEngine = new Engine(recordWrites(raw as never, (t) => seedTables.wrote(t)) as never, { now: () => clock.t, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: (t?: readonly string[]) => seedTables.call(t), log: () => {}, files: () => ({ dir: join(root, "state", "deliverables"), kept: join(root, "state", "threads") }) } as never, { batchInbox: opts.batchInbox ?? false, owner: "Robin" });
  const seeded = seedBusy(seedEngine, (ms) => (clock.t += ms), proof);
  const seedDerived = new DerivedTables(seedEngine.changePrints());
  const sdkCalls: string[] = [];
  const warnings: string[] = [];
  const prompts = new Map<string, unknown[]>();
  const slowThreads = new Set<string>();
  const threads = {
    get: async ({ threadId }: { threadId: string }) => (sdkCalls.push(`get:${threadId}`), await (slowThreads.has(threadId) ? new Promise((r) => setTimeout(r, 600)) : tick()), { id: threadId, title: `Made-up ${threadId}`, status: "idle", providerId: "claude", environment: { branchName: "main" }, environmentId: opts.environment?.id }),
    context: async ({ threadId }: { threadId: string }) => (sdkCalls.push(`context:${threadId}`), await tick(), { usage: { usedTokens: 1_000, modelContextWindow: 200_000, snapshot: { model: "made-up" } } }),
    interactions: {
      list: async ({ threadId }: { threadId: string }) => (sdkCalls.push(`interactions:${threadId}`), await tick(), [...(prompts.get(threadId) ?? [])]),
      get: async ({ threadId, interactionId }: { threadId: string; interactionId: string }) => {
        const r = (prompts.get(threadId) ?? []).find((x: any) => x.id === interactionId);
        if (!r) throw new Error("gone");
        return r;
      },
      resolve: async ({ threadId, interactionId }: { threadId: string; interactionId: string }) => void prompts.set(threadId, (prompts.get(threadId) ?? []).filter((x: any) => x.id !== interactionId)),
    },
    send: async () => ({ delivery: "sent" }),
    updatePluginMetadata: async () => ({}),
    list: async ({threadIds = []}: {threadIds?: string[]}) => {
      sdkCalls.push("list:" + threadIds.join(","));
      await (threadIds.some(id => slowThreads.has(id)) ? settle(600) : tick());
      return threadIds.map(id => ({id, status: "idle", title: `Made-up ${id}`, hasPendingInteraction: !!prompts.get(id)?.length}));
    },
  };
  const noop: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : noop), apply: () => noop });
  const sdk: any = { threads };
  if (opts.environment) {
    sdk.environments = { get: async ({ environmentId }: { environmentId: string }) => environmentId === opts.environment?.id ? opts.environment : null };
  }
  if (opts.hostCall) {
    sdk.hosts = { list: async () => [{ id: "host-1", type: "persistent", lifecycle: { phase: "active" }, status: "connected" }] };
  }
  let handlers: Record<string, Handler> = {};
  const events = new Map<string, (p: any) => unknown>();
  const routes = new Map<string, (c: any) => Promise<any>>();
  const services = new Map<string, { start: (s: AbortSignal) => Promise<void> }>();
  const disposers: (() => unknown)[] = [];
  const notices: unknown[] = [];
  const focusNotices: unknown[] = [];
  const tools = new Map<string, any>();
  const settingsChange: ((v: any) => void)[] = [];
  let settingsValues: any = {};
  const stop = new AbortController();
  let memoryRun: Promise<void> | null = null;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    stop.abort();
    for (const d of disposers) await withTimeout(Promise.resolve().then(() => d()), 5_000, "dispose did not finish");
    if (memoryRun) await withTimeout(memoryRun, 5_000, "memory service did not stop");
    try { raw.close(); } catch {}
  };
  cleanups.push(close);
  const bb: any = new Proxy(
    {},
    {
      get(_t, k) {
        if (k === "pluginId") return "orchestrator";
        if (k === "settings")
          return {
            define: (schema: Record<string, { default: unknown }>) => {
              const v: any = Object.fromEntries(Object.entries(schema).map(([key, d]) => [key, d.default]));
              Object.assign(v, { stateDir: join(root, "state"), projectsDir: projects, memoryConfig: "", diskPath: root, ownerName: "Robin", batchInbox: opts.batchInbox ?? false });
              if ("ownerName" in schema) {
                if (opts.githubLogin) v.githubLogin = opts.githubLogin;
                settingsValues = v;
              }
              return { get: async () => v, onChange: (f: (v: any) => void) => settingsChange.push(f), values: v };
            },
          };
        if (k === "storage") return { database: () => db, kv: opts.kv ?? noop };
        if (k === "rpc") return { register: (_c: unknown, h: Record<string, Handler>) => void (handlers = { ...handlers, ...h }), experimental_invalidate: () => {}, experimental_invalidateAll: () => {}, experimental_whileWatched: () => {} };
        if (k === "events") return { on: (n: string, f: (p: any) => unknown) => events.set(n, f) };
        if (k === "http") return { route: (m: string, p: string, f: (c: any) => Promise<any>) => routes.set(`${m} ${p}`, f), experimental_websocket: () => {} };
        if (k === "realtime") return { publish: (ch: string, p: unknown) => ch === "changed" ? notices.push(p) : ch === FOCUS_CHANNEL ? focusNotices.push(p) : undefined, subscribe: noop };
        if (k === "background") return { service: (n: string, s: { start: (s: AbortSignal) => Promise<void> }) => services.set(n, s) };
        if (k === "onDispose") return (f: () => unknown) => void disposers.push(f);
        if (k === "hosts" && opts.hostCall) return { experimental_client: () => ({ call: async (method: string) => opts.hostCall!(method) }) };
        if (k === "sdk") return sdk;
        if (k === "agents") return new Proxy({ registerTool: (t: { name: string }) => void tools.set(t.name, t) }, { get: (a: any, n) => a[n] ?? noop });
        if (k === "log") return { info: () => {}, warn: (m: string) => void warnings.push(m), error: () => {}, debug: () => {} };
        return noop;
      },
    },
  );
  await plugin(bb);
  const announce = async () => {
    memoryRun = services.get("memory")!.start(stop.signal);
    await settle();
    events.get("thread.active")!({ thread: { id: "thr_busy_cos" } });
    await calm();
    await quiet();
    notices.length = 0;
  };
  const calm = async (maxMs = WAIT_BOUND_MS) => {
    const deadline = performance.now() + maxMs;
    let n = -1;
    while (n !== sdkCalls.length) {
      if (performance.now() > deadline) throw new Error(`calm() did not settle within ${maxMs} ms (${sdkCalls.length} sdk calls)`);
      n = sdkCalls.length;
      await settle(300);
    }
  };
  const quiet = async (maxMs = WAIT_BOUND_MS) => {
    const deadline = performance.now() + maxMs;
    let n = -1;
    while (n !== notices.length) {
      if (performance.now() > deadline) throw new Error(`quiet() did not settle within ${maxMs} ms (${notices.length} notices)`);
      n = notices.length;
      await settle(400);
    }
  };
  const read = (m: string, input: unknown = null) => Promise.resolve((handlers[m] as Handler)(input, { experimental_caller: { kind: "client" }, experimental_signal: new AbortController().signal }));
  const post = async (path: string, body: unknown, expectedStatus = 200) => {
    const c = {
      req: { url: "http://127.0.0.1:1/x", header: (h: string) => (h === "origin" ? "http://127.0.0.1:1" : h === "sec-fetch-site" ? "same-origin" : undefined), json: async () => body },
      json: (o: unknown, status = 200) => ({ o, status }),
    };
    const r = await routes.get(`POST ${path}`)!(c);
    assert.equal(r.status, expectedStatus, JSON.stringify(r.o));
    return r.o;
  };
  const seedNotice = () => ({ tables: seedDerived.add(seedTables.take()) });
  seedNotice();
  const tool = async (name: string, raw: unknown, threadId: string, rawArgs = false) => {
    const t = tools.get(name)!;
    const r = await t.execute(rawArgs ? raw : t.parameters.parse(raw), { threadId });
    return { ok: !r.isError, text: r.content[0]!.text as string };
  };
  return { raw, reads, sqls, seeded, seedEngine, seedNotice, sdkCalls, warnings, slowThreads, prompts, read, events, post, tool, notices, focusNotices, announce, quiet, calm, stop, close, settingsChange, settingsValues: () => settingsValues };
}

const INPUTS: Record<ChangeRead, unknown> = {
  config: null,
  needsYou: { zone: "UTC" },
  board: null,
  projects: null,
  plans: null,
  agents: null,
  projectAgents: null,
  scope: null,
  deliverables: null,
  deliverable: null,
  deliverableIndex: null,
  outputs: null,
  projectOrder: null,
  projectOrderPref: null,
  projectOrderPreviews: null,
  deliverableFolders: null,
  directHistory: { slug: "kite-app" },
  projectBook: { slug: "kite-app" },
  projectHistory: { slug: "kite-app" },
  feed: { cursor: null, filter: "all" },
  feedThread: null,
  cosLine: { before: null },
  workBoard: { since: 0, project: null },
  boardSince: { since: 0, project: null },
  boardShipped: { project: "demo" },
  viewPrefs: null,
  whatsLeft: { projects: ["kite-app"] },
  profiles: null,
  wakeRules: null,
};

const inputOf = (h: { raw: unknown }, m: ChangeRead) => {
  if (m !== "deliverable" && m !== "feedThread") return INPUTS[m];
  const { id } = (h.raw as { prepare: (q: string) => { get: (t: string) => unknown } }).prepare("SELECT id FROM deliverables WHERE title = ?").get("Made-up deliverable with a next move") as { id: string };
  return m === "deliverable" ? { id } : { about: `deliverable:${id}`, before: null };
};

test("open card views survive a strict JSON round trip", async (tc) => {
  const h = await host();
  tc.after(() => h.close());
  for (const method of ["feed", "needsYou", "scope", "board"] as const) {
    const view = await h.read(method, INPUTS[method]);
    const json = JSON.stringify(view, (key, value) => {
      assert.notEqual(value, undefined, `${method} returned undefined at ${key}`);
      return value;
    });
    assert.deepEqual(JSON.parse(json), view, method);
  }
});

test("the answer endpoint requires the superseded ids from the owner's card", async (tc) => {
  const h = await host();
  tc.after(() => h.close());
  const e = h.seedEngine;
  const lead = e.register("T-reports", "lead", "reports");
  const { cos } = h.seeded;
  const evidence = ["weekly", "monthly"].map((period) => {
    const question = `Publish the ${period} report?`;
    const options = [{ label: "Publish report" }, { label: "Hold" }];
    const d = e.ask(lead, { title: question, question, options });
    const card = e.triageAskPerson(cos, d.id, { question, options, allowText: false });
    return e.personAnswer(card.id, card.rev, "1", null, "desktop").id;
  });
  const old = e.addRule({ text: "Publish weekly reports", project: "reports", kinds: ["question"], source: "owner", expiresAt: null });
  const proposal = e.proposeRule(cos, null, "Publish ready reports", { from: [lead.address], words: ["report"], option: ["publish"] }, evidence, [old.id]);
  const needs = await h.read("needsYou", INPUTS.needsYou) as NeedsYou;
  const feed = await h.read("feed", { cursor: null, filter: "needs" }) as Feed;
  const card = needs.cards.find((c) => c.id === proposal.id)!;
  const poll = feed.posts.find((p) => p.card?.id === proposal.id)!.card!;
  assert.deepEqual(card.supersedes, [old.id]);
  assert.deepEqual(poll.supersedes, card.supersedes);
  assert.ok(poll.replacement?.includes(old.id) && poll.replacement.includes(old.text));
  const stale = { id: poll.id, rev: poll.rev, option: "1", text: null, via: "phone" };
  const refused = await h.post(WRITES.answer, stale, 409);
  assert.match(refused.error.message, /refresh to see which rules this replaces/);
  await h.post(WRITES.answer, cardAnswer(poll, "1", null, "phone"));
  assert.ok(e.rules().find((r) => r.id === old.id)?.revokedAt);
});

for (const batchInbox of [false, true])
test(`every read reads only the tables its READS entry declares${batchInbox ? " (batched inbox on)" : ""}`, async (tc) => {
  const h = await host({ batchInbox, kv: { get: async () => ({ focus: ["kite-app"], looks: { "kite-app": { since: 0, seen: 0, shownAt: 0 } } }) } });
  tc.after(() => h.close());
  const missing: string[] = [];
  for (const m of Object.keys(READS) as ChangeRead[]) {
    const declared = READS[m];
    if (!declared) continue;
    h.reads.clear();
    h.sqls.clear();
    await h.read(m, inputOf(h, m));
    const derived = (Object.keys(DERIVED) as DerivedTable[]).filter((d) => (declared as readonly string[]).includes(d));
    for (const t of h.reads) {
      // sqlite_master is the schema: no write names it, a schema change refetches all
      if (t === "sqlite_master" || (declared as readonly string[]).includes(t)) continue;
      const kinds = derived.map((d) => (DERIVED[d] as Record<string, readonly string[]>)[t]).find((k) => k !== undefined);
      if (kinds === undefined) missing.push(`${m} reads ${t}`);
      else for (const q of h.sqls) if (readTables(q).includes(t) && !withinKinds(q, kinds)) missing.push(`${m} reads ${t} beyond ${kinds.join(", ")}: ${q.slice(0, 120)}`);
    }
  }
  assert.deepEqual(missing, [], "add each to change-notice.ts READS, or the screen misses that change");
});

const shownOf = (h: Awaited<ReturnType<typeof host>>, m: ChangeRead) => h.read(m, inputOf(h, m)).then((o) => JSON.stringify(o, (k, v) => (k === "now" || k === "presets" ? undefined : v)));

test("a read whose answer shows a thread's status declares STATUS, or LIVE when it shows only archived or not", async (tc) => {
  const h = await host();
  tc.after(() => h.close());
  const { cos, leads, threads } = h.seeded;
  const who = [cos, leads[0]!, ...threads.filter((t) => t.project === "kite-app")];
  const steps: [string, boolean][] = [["active", false], ["error", false], ["idle", false], ["active", false], ["stopped", false], ["active", false], ["idle", false]];
  const undeclared: string[] = [];
  for (const m of Object.keys(READS) as ChangeRead[]) {
    const declared = READS[m] as readonly string[] | null;
    if (!declared || declared.includes(STATUS)) continue;
    for (const a of who) h.seedEngine.setStatus(a.threadId, "idle");
    let before = await shownOf(h, m);
    assert.equal(await shownOf(h, m), before, `${m} reads the same twice with no change`);
    for (const [to] of steps) {
      for (const a of who) h.seedEngine.setStatus(a.threadId, to);
      const now = await shownOf(h, m);
      if (now !== before) undeclared.push(`${m} shows ${to}`);
      before = now;
    }
    for (const to of ["archived", "active"]) {
      for (const a of [cos, leads[0]!]) h.seedEngine.setStatus(a.threadId, to);
      const now = await shownOf(h, m);
      if (now !== before && !declared.includes(LIVE)) undeclared.push(`${m} shows ${to}`);
      before = now;
    }
  }
  assert.deepEqual(undeclared, [], "these show a status: declare STATUS (or LIVE) in change-notice.ts READS");
});

test("a second agents read asks bb nothing; bb's news of one thread re-reads only that thread", async (tc) => {
  // Freeze Date before host() so ReadCache's 5 s TTL doesn't expire across 7 calm() waits under CPU load.
  tc.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await host();
  tc.after(() => h.close());
  await h.announce();
  await h.calm();
  h.sdkCalls.length = 0;
  const live = (await h.read("agents")) as { threadId: string }[];
  assert.ok(live.length >= 30, `${live.length} agents`);
  assert.deepEqual(h.sdkCalls, ["list:" + live.map(a => a.threadId).join(",")]);
  h.sdkCalls.length = 0;
  await h.read("agents");
  assert.deepEqual(h.sdkCalls, [], "kept: no bb call");
  const t = h.seeded.threads[3]!.threadId;
  for (const ev of ["thread.active", "thread.idle", "thread.failed", "thread.unarchived", "thread.deleted", "experimental_thread.read"]) {
    await h.events.get(ev)!({ thread: { id: t }, lastAssistantText: "", error: null });
    await h.calm();
    h.sdkCalls.length = 0;
    await h.read("agents");
    assert.deepEqual(h.sdkCalls.sort(), [`list:${t}`], `after ${ev}`);
  }
  await h.events.get("thread.archived")!({ thread: { id: t } });
  await h.calm();
  h.sdkCalls.length = 0;
  const left = (await h.read("agents")) as { threadId: string }[];
  assert.ok(!left.some((a) => a.threadId === t));
  assert.deepEqual(h.sdkCalls, []);
});

test("a new prompt shows on Needs you at once, and the owner's answer takes it off at once", async (tc) => {
  tc.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await host();
  tc.after(() => h.close());
  const t = h.seeded.threads[5]!.threadId;
  await h.read("needsYou", { zone: "UTC" });
  h.sdkCalls.length = 0;
  assert.deepEqual(((await h.read("needsYou", { zone: "UTC" })) as { interactions: unknown[] }).interactions, []);
  assert.deepEqual(h.sdkCalls, [], "a second read within the TTL asks bb nothing");
  const ask = { id: "ix-1", status: "pending", kind: "user_question", createdAt: Date.now(), payload: { kind: "user_question", questions: [{ id: "q1", prompt: "Made-up: which one?", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }] }] } };
  h.prompts.set(t, [ask]);
  await h.events.get("interaction.pending")!({ thread: { id: t }, interaction: ask });
  const shown = ((await h.read("needsYou", { zone: "UTC" })) as { interactions: { id: string }[] }).interactions;
  assert.equal(await h.read("needsYouCount"), ((await h.read("needsYou", { zone: "UTC" })) as NeedsYou).badge);
  assert.deepEqual(shown.map((i) => i.id), ["ix-1"]);
  await h.post(WRITES.interactionAnswer, { threadId: t, interactionId: "ix-1", answers: { q1: { selected: ["a"] } } });
  assert.deepEqual(((await h.read("needsYou", { zone: "UTC" })) as { interactions: unknown[] }).interactions, []);
});

for (const read of ["needsYou", "needsYouCount"])
test(`a lead's prompt answered in bb leaves the feed when ${read} refreshes`, async (tc) => {
  const h = await host();
  tc.after(() => h.close());
  await h.announce();
  const lead = h.seeded.leads[1]!.threadId;
  const ask = { id: "ix-feed", status: "pending", kind: "prompt", createdAt: Date.now(), payload: { kind: "prompt" } };
  h.prompts.set(lead, [ask]);
  await h.events.get("interaction.pending")!({ thread: { id: lead }, interaction: ask });
  await h.read(read, read === "needsYou" ? { zone: "UTC" } : null);
  await h.quiet();
  assert.ok(JSON.stringify(await h.read("feed", INPUTS.feed)).includes("ix-feed"), "the lead's prompt is on the feed");
  h.notices.length = 0;
  h.prompts.set(lead, []);
  await h.events.get("thread.active")!({ thread: { id: lead } });
  await h.calm();
  await h.quiet();
  assert.ok(h.notices.some((n) => touches(n, "needsYou")) && !h.notices.some((n) => touches(n, "feed")), JSON.stringify(h.notices));
  h.notices.length = 0;
  await h.read(read, read === "needsYou" ? { zone: "UTC" } : null);
  await h.quiet();
  assert.ok(h.notices.some((n) => touches(n, "feed")), `a notice the feed refetches on: ${JSON.stringify(h.notices)}`);
  assert.ok(!JSON.stringify(await h.read("feed", INPUTS.feed)).includes("ix-feed"), "gone from the feed");
  h.notices.length = 0;
  await h.read(read, read === "needsYou" ? { zone: "UTC" } : null);
  await h.quiet();
  assert.deepEqual(h.notices, []);
});

test("concurrent reads of the same RPC wait on one computation: one batched bb call", async (tc) => {
  tc.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await host();
  tc.after(() => h.close());
  const [a, b, c] = await Promise.all([h.read("agents"), h.read("agents"), h.read("agents")]);
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
  assert.equal(h.sdkCalls.length, 1);
  h.sdkCalls.length = 0;
  await Promise.all([h.read("needsYou", { zone: "UTC" }), h.read("needsYou", { zone: "UTC" })]);
  assert.deepEqual(h.sdkCalls, []);
});

const touched = (n: unknown) => (Object.keys(READS) as ChangeRead[]).filter((m) => touches(n, m));

test("the notice after each change refetches the reads that show it, and not the others", async (tc) => {
  const h = await host();
  tc.after(() => h.close());
  await h.announce();
  const last = () => h.notices.at(-1) as { tables: string[] | null };
  const t = h.seeded.threads[7]!;

  await h.events.get("thread.active")!({ thread: { id: t.threadId } });
  await h.calm();
  await h.quiet();
  assert.deepEqual(last().tables, [STATUS]);
  for (const m of ["board", "projects", "agents", "scope", "projectHistory", "needsYou"] as ChangeRead[]) assert.ok(touches(last(), m), `${m} shows a status`);
  for (const m of ["deliverables", "config", "projectOrder", "feed", "directHistory"] as ChangeRead[]) assert.ok(!touches(last(), m), `${m} shows no status`);

  h.notices.length = 0;
  await h.events.get("thread.idle")!({ thread: { id: t.threadId }, lastAssistantText: "Made-up: done" });
  await h.calm();
  await h.quiet();
  assert.ok(!h.notices.some((n) => touches(n, "feed") || touches(n, "cosLine")), `mail between agents leaves alerts and CoS replies alone: ${JSON.stringify(h.notices)}`);
  assert.ok(h.notices.some((n: any) => Array.isArray(n.tables) && n.tables.includes("items")) && !h.notices.some((n) => touches(n, "deliverables") || touches(n, "deliverable")), `mail that is no next move leaves Delivered: ${JSON.stringify(h.notices)}`);
  assert.ok(!h.notices.some((n) => touches(n, "config")));

  const card = h.seeded.open[0]!;
  h.notices.length = 0;
  await h.post(WRITES.answer, { id: card.id, rev: card.rev, option: card.ask!.options[0]!.id, text: null, via: "desktop" });
  await h.calm();
  await h.quiet();
  assert.ok(h.notices.some((n) => touches(n, "needsYou")) && h.notices.some((n) => touches(n, "feed")) && h.notices.some((n) => touches(n, "board")), JSON.stringify(h.notices));
  assert.ok(h.notices.every((n: any) => Array.isArray(n.tables)), JSON.stringify(h.notices));
  assert.ok(!h.notices.some((n) => touches(n, "config")), JSON.stringify(h.notices));
  const open = ((await h.read("needsYou", { zone: "UTC" })) as { cards: { id: string }[] }).cards.map((c) => c.id);
  assert.ok(!open.includes(card.id), "answered: off Needs you");

  const d = h.seeded.delivered[0]!;
  h.notices.length = 0;
  await h.post(WRITES.approve, { id: d.id, rev: d.rev, note: null, next: "Made-up: send it to the team" });
  await h.calm();
  await h.quiet();
  assert.ok(h.notices.some((n) => touches(n, "deliverables")), JSON.stringify(h.notices));
  assert.ok(h.notices.every((n: any) => Array.isArray(n.tables) && !n.tables.includes("*")), JSON.stringify(h.notices));
  type Next = { next: { item: string; state: string; note: string | null } };
  const move = ((await h.read("deliverable", { id: d.id })) as Next).next;
  assert.equal(move.state, "open");
  h.notices.length = 0;
  assert.ok((await h.tool("orch_ack", { id: move.item, outcome: "done", note: "Made-up: sent" }, h.seeded.leads[0]!.threadId)).ok);
  await h.calm();
  await h.quiet();
  assert.ok(h.notices.some((n) => touches(n, "deliverables")) && h.notices.some((n) => touches(n, "deliverable")), `the lead's ack of a next move: ${JSON.stringify(h.notices)}`);
  assert.deepEqual(((await h.read("deliverable", { id: d.id })) as Next).next.note, "Made-up: sent", "Delivered shows the move's outcome");

  h.notices.length = 0;
  await h.events.get("interaction.pending")!({ thread: { id: t.threadId }, interaction: { id: "ix-2" } });
  await h.calm();
  await h.quiet();
  assert.ok(h.notices.some((n: any) => Array.isArray(n.tables) && n.tables.includes(BB)), JSON.stringify(h.notices));
  assert.ok(h.notices.some((n) => touches(n, "needsYou")) && h.notices.some((n) => touches(n, "feed")) && !h.notices.some((n) => touches(n, "config")));

  h.notices.length = 0;
  for (const f of h.settingsChange) f({ ...h.settingsValues(), cosTitle: "Made-up title" });
  await h.quiet();
  assert.equal(last().tables, null);
  assert.deepEqual(touched(last()), Object.keys(READS));
});

test("the since lens refetches on a move and on a PR linked to a task, and not on a thread's status or a rule", async (tc) => {
  const h = await host();
  tc.after(() => h.close());
  await h.announce();
  const board = (await h.read("workBoard", INPUTS.workBoard)) as { projects: { tasks: { id: string; column: string; state: string }[] }[] };
  const t = board.projects.flatMap((p) => p.tasks).find((x) => x.state === "open" && x.column !== "blocked")!;
  h.notices.length = 0;
  await h.post(WRITES.boardMove, { task: t.id, to: "blocked" });
  await h.calm();
  await h.quiet();
  assert.ok(h.notices.some((n) => touches(n, "boardSince")), JSON.stringify(h.notices));
  const st = (await h.read("boardSince", INPUTS.boardSince)) as { moved: Record<string, { to: string }> };
  assert.equal(st.moved[t.id]?.to, "blocked", "the refetched strip shows the move");
  assert.ok(touches({ tables: ["task_prs"] }, "boardSince"));
  h.notices.length = 0;
  await h.post(WRITES.ruleAdd, { text: "Made-up rule", project: null, kinds: ["question"], expiresInDays: null, source: "test" });
  await h.quiet();
  assert.ok(h.notices.length > 0 && !h.notices.some((n) => touches(n, "boardSince")), JSON.stringify(h.notices));
  assert.ok(!touches({ tables: [STATUS] }, "boardSince") && !touches({ tables: [STATUS, LIVE] }, "boardSince"));
});

test("a card moved on the work board refetches the board; a write it doesn't show leaves the board alone", async (tc) => {
  const h = await host();
  tc.after(() => h.close());
  await h.announce();
  const board = (await h.read("workBoard", INPUTS.workBoard)) as { projects: { tasks: { id: string; column: string; state: string }[] }[] };
  const t = board.projects.flatMap((p) => p.tasks).find((x) => x.state === "open" && x.column !== "blocked")!;
  h.notices.length = 0;
  await h.post(WRITES.boardMove, { task: t.id, to: "blocked" });
  await h.calm();
  await h.quiet();
  assert.ok(h.notices.some((n: any) => Array.isArray(n.tables) && n.tables.includes("tasks")), JSON.stringify(h.notices));
  assert.ok(h.notices.some((n) => touches(n, "workBoard")), JSON.stringify(h.notices));
  const moved = ((await h.read("workBoard", INPUTS.workBoard)) as typeof board).projects.flatMap((p) => p.tasks).find((x) => x.id === t.id)!;
  assert.equal(moved.column, "blocked", "the refetched board shows the move");
  h.notices.length = 0;
  await h.post(WRITES.ruleAdd, { text: "Made-up rule", project: null, kinds: ["question"], expiresInDays: null, source: "test" });
  await h.quiet();
  assert.ok(h.notices.length > 0 && h.notices.every((n: any) => Array.isArray(n.tables)), JSON.stringify(h.notices));
  assert.ok(h.notices.some((n) => touches(n, "board")), "the rule shows on the main board");
  assert.ok(!h.notices.some((n) => touches(n, "workBoard")), JSON.stringify(h.notices));
});

test("each CoS tidy refetches the work board and its since lens; a write neither shows leaves both alone", async (tc) => {
  const h = await host();
  tc.after(() => h.close());
  await h.announce();
  const th = h.seeded.threads[0]!;
  const project = th.project!;
  const lead = h.seeded.leads.find((l) => l.project === project)!;
  const publish = (titles: string[]) => h.seedEngine.publishStatus(lead, statusParams.parse({ goal: "Made-up goal", steps: titles.map((title, i) => ({ title, state: i === 0 ? "current" : "next" })) }));
  const [a, b, c] = publish(["Made-up keep", "Made-up twin", "Made-up spare"]).steps.map((x) => x.id!);
  await h.quiet();
  const both = async (what: string, args: Record<string, unknown>) => {
    h.notices.length = 0;
    const r = await h.tool("orch_board_tidy", args, "thr_busy_cos");
    assert.ok(r.ok, `${what}: ${r.text}`);
    await h.quiet();
    assert.ok(h.notices.some((n) => touches(n, "workBoard")), `${what} refetches the board: ${JSON.stringify(h.notices)}`);
    assert.ok(h.notices.some((n) => touches(n, "boardSince")), `${what} refetches the lens: ${JSON.stringify(h.notices)}`);
  };
  await both("file a PR no thread holds", { action: "file", kind: "pr", ref: "https://github.com/made-up/repo/pull/5", task: a });
  await both("merge", { action: "merge", task: b, into: a });
  await both("file a thread", { action: "file", kind: "thread", ref: th.address, task: c });
  publish(["Made-up keep"]);
  await h.quiet();
  await both("confirm", { action: "confirm", task: c });
  await both("restore", { action: "restore", task: c });
  h.notices.length = 0;
  await h.tool("orch_board_tidy", { action: "list" }, "thr_busy_cos");
  await h.quiet();
  assert.ok(!h.notices.some((n) => touches(n, "workBoard") || touches(n, "boardSince")), JSON.stringify(h.notices));
  h.notices.length = 0;
  await h.post(WRITES.ruleAdd, { text: "Made-up rule", project: null, kinds: ["question"], expiresInDays: null, source: "test" });
  await h.quiet();
  assert.ok(h.notices.length > 0 && !h.notices.some((n) => touches(n, "workBoard") || touches(n, "boardSince")), JSON.stringify(h.notices));
});

test("each change's notice touches every read whose answer it changed", async (tc) => {
  const h = await host();
  tc.after(() => h.close());
  await h.announce();
  const reads = (Object.keys(READS) as ChangeRead[]).filter((m) => READS[m]);
  const since = Date.now() - 1_000;
  const clockFree = (k: string, v: unknown) => (k === "now" || k === "presets" ? undefined : typeof v === "number" && v >= since && v < since + 3_600_000 ? "t" : v);
  const snap = async () => {
    const out = {} as Record<ChangeRead, string>;
    for (const m of reads) out[m] = JSON.stringify(await h.read(m, inputOf(h, m)), clockFree);
    return out;
  };
  const first = await snap();
  await h.quiet();
  const again = await snap();
  for (const m of reads) assert.equal(again[m], first[m], `${m} reads the same twice with no change`);
  const missed: string[] = [];
  const change = async (what: string, run: () => unknown) => {
    const before = await snap();
    await h.quiet();
    h.notices.length = 0;
    h.seedNotice();
    await run();
    await h.calm();
    await h.quiet();
    const notices = [...h.notices, h.seedNotice()];
    const after = await snap();
    const moved = reads.filter((m) => after[m] !== before[m]);
    for (const m of moved) if (!notices.some((n) => touches(n, m))) missed.push(`${what}: ${m} changed, but no notice touched it (${JSON.stringify(notices)})`);
    return moved;
  };
  const { cos, leads, threads } = h.seeded;
  type Post = { line?: string | null; lineLive: boolean };
  const lineLive = async (address: string) => {
    const page = (await h.read("feed", INPUTS.feed)) as { posts: Post[] };
    const p = page.posts.find((x) => x.line === address);
    assert.ok(p, `a feed post on ${address}'s line`);
    return p.lineLive;
  };
  type CardPr = { checks: string | null };
  const cardChecks = async () => ((await h.read("needsYou", INPUTS.needsYou)) as { cards: { prs: CardPr[] }[] }).cards.flatMap((c) => c.prs).map((p) => p.checks);

  const lead = leads[2]!;
  assert.equal(await lineLive(lead.address), true);
  assert.ok((await change("lead archived", () => h.events.get("thread.archived")!({ thread: { id: lead.threadId } }))).includes("feed"));
  assert.equal(await lineLive(lead.address), false, "no reply to an archived lead");
  assert.ok((await change("lead back", () => h.events.get("thread.active")!({ thread: { id: lead.threadId } }))).includes("feed"));
  assert.equal(await lineLive(lead.address), true);
  await change("CoS archived", () => h.events.get("thread.archived")!({ thread: { id: cos.threadId } }));
  await change("CoS back", () => h.events.get("thread.active")!({ thread: { id: cos.threadId } }));

  assert.deepEqual(await cardChecks(), ["passing"]);
  assert.ok((await change("a card's PR fails its checks", () => h.seedEngine.prSeen(threads[10]!, "env-busy-10", pr(110, "open", "failing")))).includes("needsYou"));
  assert.deepEqual(await cardChecks(), ["failing"], "Needs you shows the PR's new checks");
  await change("a waited PR fails its checks in bb", () => h.seedEngine.prSeen(threads[5]!, "env-busy-5", pr(105, "open", "failing")));

  const t = threads[8]!;
  await change("thread failed", () => h.events.get("thread.failed")!({ thread: { id: t.threadId }, error: { message: "Made-up failure" } }));
  await change("thread active", () => h.events.get("thread.active")!({ thread: { id: t.threadId } }));
  await change("thread idle", () => h.events.get("thread.idle")!({ thread: { id: t.threadId }, lastAssistantText: "Made-up: done" }));
  await change("thread archived", () => h.events.get("thread.archived")!({ thread: { id: threads[9]!.threadId } }));
  await change("XP", () => h.seedEngine.gainXp(threads[3]!.threadId, 50_000_000, 1));
  const d = h.seeded.delivered[1]!;
  await change("approved with a next move", () => h.post(WRITES.approve, { id: d.id, rev: d.rev, note: null, next: "Made-up: hand it over" }));
  const item = (h.raw.prepare("SELECT id FROM items WHERE kind = 'deliverable.next' AND ref = ?").get(d.id) as { id: string }).id;
  assert.ok((await change("the lead acks the next move", () => h.seedEngine.ack(h.seeded.leads[1]!, item, "done", "Made-up: handed over"))).includes("deliverables"), "Delivered shows the outcome");
  await change("mail to a lead", () => h.seedEngine.send(cos, leads[1]!.address, "Made-up note", null));
  assert.ok((await change("an output recorded", () => h.seedEngine.addOutput(leads[1]!, { title: "Made-up link output", kind: "link", url: "https://example.test/made-up" }, { roots: [], hostId: null }))).includes("outputs"), "Files lists it");
  assert.deepEqual(missed, [], "add the table each names to that read's change-notice.ts READS entry");
});

test("a read slower than 500 ms logs one line, with the event loop's delay", async (tc) => {
  const h = await host();
  tc.after(() => h.close());
  await h.announce();
  let fastChecked = false;
  for (let i = 0; i < 5 && !fastChecked; i++) {
    h.warnings.length = 0;
    const t0 = performance.now();
    await h.read("agents");
    if (performance.now() - t0 < 450) {
      assert.deepEqual(h.warnings.filter((w) => w.startsWith("slow read")), [], "a fast read logs nothing");
      fastChecked = true;
    }
  }
  assert.ok(fastChecked, "a cached agents read finishes under 450 ms");
  h.warnings.length = 0;
  const t = h.seeded.threads[4]!.threadId;
  h.slowThreads.add(t);
  await h.events.get("thread.active")!({ thread: { id: t } });
  await h.read("agents");
  const slow = h.warnings.filter((w) => w.startsWith("slow read"));
  assert.equal(slow.length, 1, JSON.stringify(slow));
  assert.match(slow[0]!, /^slow read agents: \d+ ms \(event loop delay since the last slow read: p99 \d+ ms, max \d+ ms\)$/);
});

test("which change refetches which read", () => {
  const reads = (...names: string[]) => Object.keys(READS).filter((m) => names.includes(m) || READS[m as ChangeRead] === null);
  assert.deepEqual(touched({}), Object.keys(READS));
  assert.deepEqual(touched({ tables: null }), Object.keys(READS));
  assert.deepEqual(touched({ tables: [] }), ["projectBook"], "Delivered's file lists read again on each opening, not on every notice");
  assert.deepEqual(touched({ tables: ["outputs"] }), reads("outputs"));
  assert.deepEqual(touched({ tables: [STATUS] }), reads("needsYou", "board", "projects", "agents", "projectAgents", "scope", "projectOrderPreviews", "projectHistory", "workBoard", "whatsLeft"));
  assert.deepEqual(touched({ tables: ["deliverables"] }), reads("projects", "scope", "deliverables", "deliverable", "deliverableIndex", "projectOrder", "projectOrderPreviews", "deliverableFolders", "feed", "feedThread", "cosLine", "workBoard", "boardSince", "boardShipped"));
  assert.deepEqual(touched({ tables: ["decisions"] }), reads("needsYou", "board", "projects", "scope", "projectOrder", "projectOrderPreviews", "projectHistory", "feed", "feedThread", "cosLine", "workBoard", "boardSince", "whatsLeft"), "an owner card on a PR is its wait");
  assert.deepEqual(touched({ tables: [BB] }), reads("needsYou", "agents", "projectAgents", "scope", "feed"));
  assert.deepEqual(touched({ tables: ["items"] }), reads("board", "projects", "directHistory", "projectHistory"), "mail: Delivered only on a next move's, alerts and CoS replies only on owner mail");
  assert.deepEqual(touched({ tables: ["inbox_entries"] }), reads("projects", "projectHistory"));
  assert.deepEqual(touched({ tables: [NEXT_MOVES] }), reads("deliverables", "deliverable"));
  assert.deepEqual(touched({ tables: [OWNER_MAIL] }), reads("feed", "feedThread", "cosLine"), "an open conversation shows the owner's mail too");
  assert.deepEqual(touched({ tables: ["prs"] }), reads("needsYou", "board", "projects", "projectAgents", "scope", "deliverables", "deliverable", "projectHistory", "workBoard", "boardSince", "boardShipped", "whatsLeft"));
  assert.deepEqual(touched({ tables: ["xp"] }), reads("needsYou", "board", "projects", "agents", "projectAgents", "scope", "deliverables", "deliverable", "feed", "feedThread", "cosLine"), "a Digimon agent's shown name follows its level");
  assert.deepEqual(touched({ tables: ["pr_readings"] }), reads("needsYou", "board", "projects", "projectAgents", "scope", "deliverables", "deliverable", "projectHistory", "workBoard", "boardSince", "boardShipped", "whatsLeft"), "a gh reading settles a PR on the board, its project card, lane and thread flow");
  assert.deepEqual(touched({ tables: [PR_EVENTS] }), reads("needsYou", "projectAgents", "scope", "deliverables", "deliverable"));
  assert.ok(!touched({ tables: ["events"] }).includes("projectAgents"));
  assert.deepEqual(touched({ tables: ["tasks", "task_moves"] }), reads("plans", "workBoard", "boardSince", "boardShipped", "whatsLeft"), "a task's column moves its project's plan, not the whole Projects read");
  assert.deepEqual(touched({ tables: ["task_prs", "task_pr_owners"] }), reads("workBoard", "boardSince", "boardShipped", "whatsLeft"));
  assert.deepEqual(touched({ tables: ["task_moves"] }), reads("boardSince", "boardShipped"));
  assert.deepEqual(touched({ tables: [STATUS, LIVE] }), reads("needsYou", "board", "projects", "agents", "projectAgents", "scope", "deliverables", "deliverable", "projectOrderPreviews", "projectHistory", "feed", "feedThread", "cosLine", "workBoard", "whatsLeft"));
});

test("mail between agents leaves the alerts list and CoS replies alone; the owner's mail, its answer and its receipt refetch them", async (tc) => {
  const h = await host({ batchInbox: true });
  tc.after(() => h.close());
  await h.announce();
  const lead = h.seeded.leads[0]!;
  const thread = h.seeded.threads[0]!;
  type Page = { leftOutSince: number; posts: { key: string; self: { id: string; state: string | null } | null; thread: { who: string; text: string }[] }[] };
  const page = async () => (await h.read("feed", INPUTS.feed)) as Page;
  const list = async () => JSON.stringify((await page()).posts);
  const settled = async () => {
    await h.calm();
    await h.quiet();
  };
  const before = { list: await list() };

  h.notices.length = 0;
  assert.ok((await h.tool("orch_send", { to: lead.address, text: "Made-up progress note" }, thread.threadId)).ok);
  await settled();
  assert.ok(!h.notices.some((n) => touches(n, "feed") || touches(n, "cosLine")), `neither list moves: ${JSON.stringify(h.notices)}`);
  assert.equal(await list(), before.list, "the list shows nothing new");

  h.notices.length = 0;
  await h.post(WRITES.directMessage, { slug: lead.project!, text: "Made-up question for the lead", followUp: null });
  await settled();
  assert.ok(h.notices.some((n) => touches(n, "feed")), `the owner's message: ${JSON.stringify(h.notices)}`);
  const id = (h.raw.prepare("SELECT id FROM items WHERE kind = 'owner.message' AND body LIKE ?").get("%Made-up question for the lead%") as { id: string }).id;
  assert.ok((await page()).posts.some((p) => p.self?.id === id), "its post is on the Feed");

  h.notices.length = 0;
  assert.ok((await h.tool("orch_ack", { id, outcome: "done", note: "Made-up answer" }, lead.threadId)).ok);
  await settled();
  assert.ok(h.notices.some((n) => touches(n, "feed") && touches(n, "feedThread")), `the lead's answer, which an open conversation shows too: ${JSON.stringify(h.notices)}`);
  assert.ok((await page()).posts.some((p) => p.self?.id === id && p.thread.some((m) => m.text === "Made-up answer")), "the answer shows under it");

  await h.post(WRITES.cosMessage, { text: "Made-up question for the CoS" });
  await settled();
  const toCos = (h.raw.prepare("SELECT id FROM items WHERE kind = 'owner.cos' AND body LIKE ?").get("%Made-up question for the CoS%") as { id: string }).id;
  const cosState = async () => (await page()).posts.find((p) => p.self?.id === toCos)!.self!.state;
  assert.equal(await cosState(), "delivered");
  const { cursor } = JSON.parse((await h.tool("orch_inbox", {}, h.seeded.cos.threadId)).text) as { cursor: string };
  await settled();
  h.notices.length = 0;
  assert.ok((await h.tool("orch_ack", { through: cursor }, h.seeded.cos.threadId)).ok);
  await settled();
  assert.ok(h.notices.some((n) => touches(n, "feed")), `the CoS read it: ${JSON.stringify(h.notices)}`);
  assert.equal(await cosState(), "read");

  const cos = h.seeded.cos.threadId;
  const replies = async () => (await page()).posts.find((p) => p.self?.id === toCos)!.thread.map((m) => m.text);
  assert.ok((await h.tool("orch_reply_owner", { ref: toCos, text: "Made-up reply" }, cos)).ok);
  await settled();
  h.notices.length = 0;
  assert.ok((await h.tool("orch_reply_owner", { ref: toCos, text: "Made-up second reply" }, cos)).ok);
  await settled();
  assert.ok(h.notices.some((n) => touches(n, "feed") && touches(n, "feedThread")), `a second reply to a closed message writes only the reply: ${JSON.stringify(h.notices)}`);
  assert.deepEqual((await replies()).slice(-2), ["Made-up reply", "Made-up second reply"]);

  await h.post(WRITES.cosMessage, { text: "Made-up question delivered before batching" });
  await settled();
  const early = (h.raw.prepare("SELECT id FROM items WHERE kind = 'owner.cos' AND body LIKE ?").get("%delivered before batching%") as { id: string }).id;
  const digest = (JSON.parse((await h.tool("orch_inbox", {}, cos)).text) as { cursor: string }).cursor;
  // delivered one by one before batching was on, so the digest's ack writes only the entry's acked_at
  h.raw.prepare("UPDATE items SET state = 'delivered', delivered_at = created_at WHERE id = ?").run(early);
  assert.ok((await h.tool("orch_send", { to: lead.address, text: "Made-up note" }, thread.threadId)).ok);
  await settled();
  h.notices.length = 0;
  assert.ok((await h.tool("orch_ack", { through: digest }, cos)).ok);
  await settled();
  assert.ok(h.notices.some((n) => touches(n, "feed")), `the CoS read a delivered message: ${JSON.stringify(h.notices)}`);
  assert.equal((await page()).posts.find((p) => p.self?.id === early)!.self!.state, "read");
});

test("the viewer's pick of Board and a board's folds are kept by the plugin and read back after a restart, each save with the next revision", async () => {
  const kept = new Map<string, unknown>();
  const kv = { get: async (k: string) => kept.get(k) ?? null, set: async (k: string, v: unknown) => void kept.set(k, structuredClone(v)), delete: async (k: string) => void kept.delete(k) };
  const first = await host({ kv });
  try {
    assert.deepEqual(await first.read("viewPrefs"), { projectsView: null, boardFolds: {}, focus: [], rev: 0 }, "a fresh install holds nothing: List, and Shipped folded");
    assert.deepEqual(await first.post(WRITES.viewPref, { projectsView: "board" }), { ok: true, result: { rev: 1 } }, "a save answers with its revision, so the page can tell a read holding it from one before it");
    await first.post(WRITES.viewPref, { board: "-", folded: [] });
    assert.deepEqual(await first.post(WRITES.viewPref, { board: "kite-app", folded: ["planned", "shipped"] }), { ok: true, result: { rev: 3 } });
    assert.deepEqual(await first.read("viewPrefs"), { projectsView: "board", boardFolds: { "-": [], "kite-app": ["planned", "shipped"] }, focus: [], rev: 3 });
  } finally {
    await first.close();
  }
  const again = await host({ kv });
  try {
    assert.deepEqual(await again.read("viewPrefs"), { projectsView: "board", boardFolds: { "-": [], "kite-app": ["planned", "shipped"] }, focus: [], rev: 3 }, "the plugin started again (a reload, a new window): Board, Shipped open on all projects, kite-app's folds");
    assert.deepEqual(await again.post(WRITES.viewPref, { projectsView: "list" }), { ok: true, result: { rev: 4 } }, "the revision goes on across a restart");
    assert.deepEqual(await again.read("viewPrefs"), { projectsView: "list", boardFolds: { "-": [], "kite-app": ["planned", "shipped"] }, focus: [], rev: 4 }, "a new pick changes the pick alone");
    kept.set("viewPrefs", { projectsView: "grid", boardFolds: { "-": ["blocked"] } });
    assert.deepEqual(await again.read("viewPrefs"), { projectsView: null, boardFolds: { "-": ["blocked"] }, focus: [], rev: 0 }, "an unreadable field is no choice, the rest stands");
    kept.set("viewPrefs", "junk");
    assert.deepEqual(await again.read("viewPrefs"), { projectsView: null, boardFolds: {}, focus: [], rev: 0 }, "something unreadable is no choice, never an error");
  } finally {
    await again.close();
  }
});

test("the board's Group by and its open lane are kept per person beside the folds, and a junk value reads as no choice", async () => {
  const kept = new Map<string, unknown>();
  const kv = { get: async (k: string) => kept.get(k) ?? null, set: async (k: string, v: unknown) => void kept.set(k, structuredClone(v)), delete: async (k: string) => void kept.delete(k) };
  const h = await host({ kv });
  try {
    await h.post(WRITES.viewPref, { board: "-", folded: ["shipped"] });
    assert.deepEqual(await h.post(WRITES.viewPref, { boardGroup: "stage" }), { ok: true, result: { rev: 2 } });
    assert.deepEqual(await h.post(WRITES.viewPref, { lanes: { open: "kite-app", quiet: true } }), { ok: true, result: { rev: 3 } });
    const read = (await h.read("viewPrefs")) as ViewPrefs;
    assert.deepEqual([read.boardGroup, read.boardLanes, read.boardFolds], ["stage", { open: "kite-app", quiet: true }, { "-": ["shipped"] }], "each save changes its own choice, never a board's folds");
    assert.ok(!Object.keys((kept.get("viewPrefs") as { boardFolds: object }).boardFolds).includes("undefined"), "a Group by or lane save is never taken for a board's folds");
    const long = `p${"-x".repeat(31)}a`;
    assert.equal(long.length, 64, "folder discovery takes a slug up to 64 characters");
    assert.deepEqual(await h.post(WRITES.viewPref, { lanes: { open: long, quiet: false } }), { ok: true, result: { rev: 4 } });
    assert.equal(((await h.read("viewPrefs")) as ViewPrefs).boardLanes?.open, long, "the longest project slug's lane stays open");
    kept.set("viewPrefs", { ...(kept.get("viewPrefs") as object), boardGroup: "grid", boardLanes: { open: 7 } });
    const junk = (await h.read("viewPrefs")) as ViewPrefs;
    assert.deepEqual([junk.boardGroup, junk.boardLanes, junk.boardFolds], [undefined, undefined, { "-": ["shipped"] }], "an unreadable choice is none, the rest stands");
  } finally {
    await h.close();
  }
});

test("saves of different choices at once all survive: the pick, and two boards' folds", async () => {
  const kept = new Map<string, unknown>();
  let failNext = false;
  const kv = {
    get: async (k: string) => {
      const v = structuredClone(kept.get(k) ?? null);
      await settle(20);
      return v;
    },
    set: async (k: string, v: unknown) => {
      if (failNext) {
        failNext = false;
        throw new Error("disk full");
      }
      kept.set(k, structuredClone(v));
    },
    delete: async (k: string) => void kept.delete(k),
  };
  const h = await host({ kv });

  try {
    await Promise.all([
      h.post(WRITES.viewPref, { projectsView: "board" }),
      h.post(WRITES.viewPref, { board: "-", folded: ["planned", "shipped"] }),
      h.post(WRITES.viewPref, { board: "kite-app", folded: ["blocked"] }),
    ]);
    assert.deepEqual(await h.read("viewPrefs"), { projectsView: "board", boardFolds: { "-": ["planned", "shipped"], "kite-app": ["blocked"] }, focus: [], rev: 3 });
    failNext = true;
    const [failed, next] = await Promise.allSettled([h.post(WRITES.viewPref, { projectsView: "list" }), h.post(WRITES.viewPref, { board: "-", folded: [] })]);
    assert.equal(failed.status, "rejected", "the save that failed says so");
    assert.equal(next.status, "fulfilled", "the save after it still runs");
    assert.deepEqual(next.status === "fulfilled" && next.value, { ok: true, result: { rev: 4 } }, "a failed save takes no revision");
    assert.deepEqual(await h.read("viewPrefs"), { projectsView: "board", boardFolds: { "-": [], "kite-app": ["blocked"] }, focus: [], rev: 4 });
  } finally {
    await h.close();
  }
});

test("the server persists per-project looks, ignores legacy client times and repairs future values", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000_000 });
  const kept = new Map<string, unknown>();
  const kv = { get: async (k: string) => kept.get(k) ?? null, set: async (k: string, v: unknown) => void kept.set(k, structuredClone(v)), delete: async (k: string) => void kept.delete(k) };
  kept.set("viewPrefs", { projectsView: "left", boardFolds: { "-": ["shipped"] }, focus: ["kite-app"], look: { since: 1, seen: 90_000_000 }, rev: 9 });
  const first = await host({ kv });
  const looks = () => (kept.get("viewPrefs") as { looks: Record<string, { since: number; seen: number; shownAt: number; version: number }> }).looks;
  const read = () => first.read("whatsLeft", { projects: ["kite-app"] }) as Promise<{ shown: string }>;
  try {
    assert.deepEqual(await first.read("viewPrefs"), { projectsView: "left", boardFolds: { "-": ["shipped"] }, focus: ["kite-app"], rev: 9 });
    assert.deepEqual(looks()["kite-app"], { since: 10_000_000, seen: 10_000_000, shownAt: 10_000_000, version: 0 });
    t.mock.timers.tick(60_000);
    const firstRead = await read();
    assert.equal(looks()["kite-app"]?.seen, 10_000_000);
    assert.equal((await first.post(WRITES.whatsLeftShown, { shown: firstRead.shown + "z" })).result, false);
    await first.post(WRITES.whatsLeftShown, { shown: firstRead.shown });
    assert.equal(looks()["kite-app"]?.seen, 10_060_000);
    t.mock.timers.tick(31 * 60_000);
    const next = await read();
    await first.post(WRITES.whatsLeftShown, { shown: next.shown });
    assert.equal((await first.post(WRITES.whatsLeftShown, { shown: firstRead.shown })).result, false);
    assert.equal(looks()["kite-app"]?.since, 10_060_000);
    await first.post(WRITES.viewPref, { focusPick: { slug: "kite-app", selected: false } });
    await first.post(WRITES.viewPref, { focusPick: { slug: "pine-api", selected: true } });
    assert.equal(looks()["pine-api"]?.since, Date.now());
    await first.post(WRITES.viewPref, { focusPick: { slug: "kite-app", selected: true } });
    assert.equal(looks()["kite-app"]?.since, 10_060_000);
  } finally {
    await first.close();
  }
  const stored = kept.get("viewPrefs") as { looks: ReturnType<typeof looks> };
  stored.looks["pine-api"] = { since: 80_000_000, seen: 90_000_000, shownAt: 90_000_000, version: 0 };
  const again = await host({ kv });
  try {
    assert.deepEqual(await again.read("viewPrefs"), { projectsView: "left", boardFolds: { "-": ["shipped"] }, focus: ["pine-api", "kite-app"], rev: 12 });
    assert.deepEqual(looks()["pine-api"], { since: Date.now(), seen: Date.now(), shownAt: Date.now(), version: 1 });
  } finally {
    await again.close();
  }
});


test("an Unfiled PR refreshes on holder stop and resume", async (t) => {
  const kv = { get: async () => ({ focus: ["kite-app"], looks: { "kite-app": { since: 0, seen: 0, shownAt: 0 } } }) };
  const h = await host({ kv });
  t.after(() => h.close());
  const e = h.seedEngine;
  const agent = e.register("thr_unfiled", "thread", "kite-app", h.seeded.leads[0]!.threadId);
  e.setEnvironment(agent.threadId, "env-unfiled");
  e.prSeen(agent, "env-unfiled", pr(912, "open", "passing"));
  const hasPr = async () => (await h.read("whatsLeft", INPUTS.whatsLeft) as WhatsLeft).open.some((p) => p.number === 912);
  assert.equal(await hasPr(), true);
  for (const [status, open] of [["stopped", false], ["active", true]] as const) {
    h.seedNotice();
    e.setStatus(agent.threadId, status);
    assert.ok(touches(h.seedNotice(), "whatsLeft"), status);
    assert.equal(await hasPr(), open);
  }
});

test("a stale picker adds just its selected project and publishes the current focus", async (t) => {
  const kept = new Map<string, unknown>([["viewPrefs", { focus: ["kite-app", "pine-api"] }]]);
  const h = await host({ kv: { get: async (k: string) => kept.get(k), set: async (k: string, v: unknown) => { kept.set(k, v); } } });
  t.after(() => h.close());
  assert.deepEqual((await h.read("viewPrefs") as ViewPrefs).focus, ["kite-app", "pine-api"]);
  await Promise.all([
    h.post(WRITES.viewPref, { focusPick: { slug: "pine-api", selected: false } }),
    h.post(WRITES.viewPref, { focusPick: { slug: "fjord-mobile", selected: true } }),
  ]);
  assert.deepEqual((await h.read("viewPrefs") as ViewPrefs).focus, ["kite-app", "fjord-mobile"]);
  assert.equal(h.focusNotices.length, 2);
});

test("archiving frees a saved focus slot and keeps that project's last look", async (t) => {
  const focus = Array.from({length: FOCUS_MAX - 1}, (_, i) => `made-up-${i}`);
  const old = { since: 1, seen: 2, shownAt: 3 };
  const kept = new Map<string, any>([["viewPrefs", { focus: ["kite-app", ...focus], looks: { "kite-app": old } }]]);
  const h = await host({ kv: { get: async (k: string) => kept.get(k), set: async (k: string, v: unknown) => { kept.set(k, v); } } });
  t.after(() => h.close());
  for (const slug of focus) h.seedEngine.register(`lead-${slug}`, "lead", slug);
  await h.post(WRITES.viewPref, { focusPick: { slug: "pine-api", selected: true } });
  assert.equal((await h.read("viewPrefs") as ViewPrefs).focus.length, FOCUS_MAX);
  assert.ok(!(await h.read("viewPrefs") as ViewPrefs).focus.includes("pine-api"));
  h.raw.prepare("UPDATE projects SET archived_at = ? WHERE slug = ?").run(Date.now(), "kite-app");
  assert.deepEqual((await h.read("viewPrefs") as ViewPrefs).focus, focus);
  assert.deepEqual(kept.get("viewPrefs").focus, focus);
  await h.post(WRITES.viewPref, { focusPick: { slug: "pine-api", selected: true } });
  assert.deepEqual((await h.read("viewPrefs") as ViewPrefs).focus, [...focus, "pine-api"]);
  h.raw.prepare("UPDATE projects SET archived_at = NULL WHERE slug = ?").run("kite-app");
  await h.post(WRITES.viewPref, { focusPick: { slug: "pine-api", selected: false } });
  await h.post(WRITES.viewPref, { focusPick: { slug: "kite-app", selected: true } });
  assert.deepEqual(kept.get("viewPrefs").looks["kite-app"], { ...old, version: 0 });
});

test("an ineligible focus makes zero GitHub calls", async (t) => {
  const calls: string[] = [];
  const kv = { get: async (key: string) => key === "viewPrefs" ? { focus: ["kite-app"], looks: { "kite-app": { since: 0, seen: 0, shownAt: 0 } } } : null };
  const h = await host({ kv, githubLogin: "dev-one", hostCall: (method) => {
    calls.push(method);
    return { prs: [], more: false };
  } });
  t.after(() => h.close());
  const e = h.seedEngine;
  const agent = e.register("thr_unfiled", "thread", "kite-app", h.seeded.leads[0]!.threadId);
  e.setEnvironment(agent.threadId, "env-unfiled");
  e.prSeen(agent, "env-unfiled", pr(912, "open", "passing"));
  await h.read("whatsLeft", { projects: [] });
  const { open } = await h.read("whatsLeft", INPUTS.whatsLeft) as WhatsLeft;
  assert.ok(open.length && open.every((p) => p.wait.kind !== "review"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, []);
  await h.read("openPrs", null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["prs.open"]);
  await h.calm();
});


test("a snapshot opened just before the visit cutoff can finish painting just after it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000_000 });
  const look = { since: 7_000_000, seen: 8_000_000, shownAt: Date.now() - 30 * 60_000 + 1000 };
  const kept = new Map<string, any>([["viewPrefs", { focus: ["kite-app"], looks: { "kite-app": look } }]]);
  const h = await host({ kv: { get: async (k: string) => kept.get(k), set: async (k: string, v: unknown) => { kept.set(k, v); } } });
  t.after(() => h.close());
  const snapshot = (await h.read("whatsLeft", INPUTS.whatsLeft)) as WhatsLeft;
  t.mock.timers.tick(2000);
  const afterCutoff = await h.read("whatsLeft", INPUTS.whatsLeft) as WhatsLeft;
  assert.equal((await h.post(WRITES.whatsLeftShown, { shown: snapshot.shown })).result, true);
  assert.equal((await h.post(WRITES.whatsLeftShown, { shown: afterCutoff.shown })).result, false);
  assert.deepEqual(kept.get("viewPrefs").looks["kite-app"], { since: look.since, seen: 10_000_000, shownAt: Date.now(), version: 0 });
});

test("clock repair invalidates a receipt even when the cutoff stays the same", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000_000 });
  const look = { since: 9_000_000, seen: 9_100_000, shownAt: 9_500_000, version: 0 };
  const kept = new Map<string, any>([["viewPrefs", { focus: ["kite-app"], looks: { "kite-app": look } }]]);
  const h = await host({ kv: { get: async (k: string) => kept.get(k), set: async (k: string, v: unknown) => { kept.set(k, v); } } });
  t.after(() => h.close());
  const snapshot = await h.read("whatsLeft", INPUTS.whatsLeft) as WhatsLeft;
  t.mock.timers.setTime(9_250_000);
  await h.read("viewPrefs");
  const repaired = { ...look, shownAt: Date.now(), version: 1 };
  assert.deepEqual(kept.get("viewPrefs").looks["kite-app"], repaired);
  t.mock.timers.setTime(10_100_000);
  assert.equal((await h.post(WRITES.whatsLeftShown, { shown: snapshot.shown })).result, false);
  assert.deepEqual(kept.get("viewPrefs").looks["kite-app"], repaired);
});

test("My actions stays on Needs You through owner acceptance, agent takeover and crossed-off history", async () => {
  const h = await host({ environment: { id: "demo-environment", hostId: "demo-host" } });
  try {
    const read = async () => await h.read("needsYou", { zone: "UTC" }) as import("../contract.ts").NeedsYou;
    const initial = (await read()).badge;
    const thread = h.seeded.leads[0]!.threadId;
    const request = { op: "request", key: "demo-sample", human_only: "owner_terminal", title: "Upload the sample file" };
    const worker = h.seeded.threads[0]!.threadId;
    const workerStatus = await h.tool("orch_status", { owner_actions: [{ key: request.key, title: request.title, url: "https://example.com/preview" }] }, worker);
    assert.equal(workerStatus.ok, false);
    assert.match(workerStatus.text, /only a lead/);
    const refused = await h.tool("orch_owner_action", request, thread);
    assert.ok(!refused.ok);
    assert.match(refused.text, /action\.command.*action\.url.*manual/);
    const create = await h.tool("orch_owner_action", { ...request, action: { kind: "command", command: "printf sample" } }, thread);
    assert.ok(create.ok, create.text);
    const requested = await read();
    assert.equal(requested.badge, initial + 1);
    const row = requested.actions![0]!;
    assert.deepEqual(row.action, { kind: "command", command: "printf sample", host: "demo-host" });
    await h.post(WRITES.ownerAction, { id: row.id, rev: row.rev, state: "accepted" });
    await h.post(WRITES.ownerAction, { id: row.id, rev: row.rev, state: "accepted" }, 409);
    const accepted = (await read()).actions![0]!;
    assert.equal(accepted.state, "accepted");
    assert.equal(accepted.requested_at, row.requested_at);
    assert.equal(accepted.requester, row.requester);
    assert.ok((await h.tool("orch_owner_action", { op: "take_over", id: row.id, rev: 1, note: "Access granted" }, thread)).ok);
    assert.equal((await read()).badge, initial);
    assert.ok((await h.tool("orch_owner_action", { op: "complete", id: row.id, rev: 2, note: "Sample file verified" }, thread)).ok);
    const done = await read();
    assert.equal(done.badge, initial);
    assert.equal(done.actions![0]!.state, "done");
    assert.equal(done.actions![0]!.note, "Sample file verified");
  } finally {
    await h.close();
  }
});

test("orch_status preserves a legacy owner request while publishing new steps", async () => {
  const h = await host();
  try {
    const lead = h.seeded.leads[0]!;
    const legacy = { key: "sample-review", title: "Review the sample" };
    h.raw.prepare("INSERT INTO owner_actions (id, project, key, title, actor, updated, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("legacy", lead.project, legacy.key, legacy.title, lead.address, 1, 1);
    const readRow = () => h.raw.prepare("SELECT * FROM owner_actions WHERE id = 'legacy'").get();
    const before = readRow();
    const replay = {
      owner_actions: [legacy],
      steps: [{ title: "Check the preview", state: "current" }],
    };
    const published = await h.tool("orch_status", replay, lead.threadId);
    assert.ok(published.ok, published.text);
    assert.equal(h.seedEngine.leadStatus(lead.project!)?.steps[0]?.title, "Check the preview");
    assert.deepEqual(readRow(), before);
    const refused = await h.tool("orch_status", {
      ...replay,
      owner_actions: [{ ...legacy, key: "another-review" }],
      steps: [{ title: "Replace the preview", state: "current" }],
    }, lead.threadId);
    assert.ok(!refused.ok);
    assert.match(refused.text, /another-review.*manual/);
    assert.equal(h.seedEngine.leadStatus(lead.project!)?.steps[0]?.title, "Check the preview");
  } finally {
    await h.close();
  }
});

test("both owner request tools accept human steps from old schemas and persist the category", async (t) => {
  const h = await host();
  t.after(() => h.close());
  const lead = h.seeded.leads[0]!.threadId;
  const shell = { host: "sample-machine", undo: "Restore the previous setting" };
  const command = { kind: "command", ...shell, command: "example install" };
  const interactive = { kind: "interactive", command: "example login --device", host: shell.host, steps: ["Open the sign-in page", "Enter the device code"] };
  const fixtures = [
    ["signin_mfa", "Sign in with a device code", interactive],
    ["settings_install", "Install the local extension", command],
    ["settings_install", "Change the local setting", { ...command, command: "example config enable" }],
    ["owner_permission", "Grant access in the picker", { kind: "bb", target: { kind: "thread", threadId: "sample-thread" }, step: "Select the permission and grant it", undo: "Revoke the grant" }],
    ["owner_terminal", "Run in your local shell", { ...command, command: "example connect", cwd: "/sample" }],
    ["settings_install", "Automated review: FAIL", { ...command, cwd: "/sample" }],
    ["settings_install", "Failed review requires an install", { ...interactive, ...shell, command: "example setup", cwd: "/sample", steps: ["Choose install"] }],
    ["owner_permission", "Grant project access", { kind: "link", url: "https://example.org/plugins/orchestrator/home/projects/artifacts" }],
    ["settings_install", "Configure the repository", { kind: "link", url: "https://github.com/example/artifacts/settings" }],
    ["secrets_paste", "Enter the setup code", { kind: "paste", name: "sample-code" }],
  ] as const;
  for (const [index, [human_only, title, action]] of fixtures.entries()) {
    const request = { key: `sample-${index}`, title, human_only: JSON.stringify(human_only), action };
    const created = await h.tool("orch_owner_action", { ...request, action: JSON.stringify(action), op: "request" }, lead, true);
    assert.ok(created.ok, created.text);
    const retry = await h.tool("orch_status", { owner_actions: JSON.stringify([request, { ...request, key: `status-${index}` }]) }, lead, true);
    assert.ok(retry.ok, retry.text);
    assert.equal(JSON.parse(created.text).human_only, human_only);
  }
});

test("both request tools refuse review destinations, unclassified work and empty actions", async (t) => {
  const h = await host();
  t.after(() => h.close());
  const lead = h.seeded.leads[0]!.threadId;
  const pr = "https://github.com/example/repo/pull/1";
  const link = { kind: "link", url: pr };
  const fixtures = [
    { title: "Request reviewer approval", action: link, url: pr, human_only: "owner_permission" },
    { title: "Approve the revised design", url: "https://example.org/work/issue/sample" },
    { title: "Confirm when the head is pushed", url: pr, human_only: "owner_terminal" },
    { title: "Prepare the update", human_only: "settings_install" },
    { title: "Open the request", action: link, human_only: "signin_mfa" },
    { title: "Approval", manual: "Approve PR #1 before merge" },
    { title: "Check progress", manual: "Read the update", human_only: "status" },
    { title: "Open the issue", url: "https://github.com/example/repo/issues/1", human_only: "owner_permission" },
    { title: "Open the proof", url: "https://example.org/deliverables/sample", action: { kind: "link", url: "https://example.org/settings" }, human_only: "settings_install" },
    { title: "Read the patch", url: "https://github.com/example/repo/pull/1.diff", human_only: "settings_install" },
    { title: "Read the issue", url: "https://api.github.com/repos/example/repo/issues/1", human_only: "owner_permission" },
    { title: "Read the proof", url: "https://example.org/api/v1/plugins/orchestrator/http/proof?output=sample", human_only: "owner_permission" },
    { title: "Review in bb", action: { kind: "bb", target: { kind: "page", subPath: "deliverables" }, step: "Review the output" }, human_only: "owner_permission" },
    { title: "Check the delivered item", url: "https://example.org/plugins/orchestrator/home/home/all/deliverable%25253Asample", human_only: "owner_permission" },
    { title: "Run the local command", action: { kind: "command", command: "example connect" } },
    { title: "Read the delivered item", url: "https://example.org/plugins/orchestrator/home/home/all/deliverable%253Asample", human_only: "owner_permission" },
    { title: "Open the artifact", action: { kind: "link", url: "https://example.org/artifacts/sample" }, url: "https://example.org/settings", human_only: "settings_install" },
  ];
  for (const fixture of fixtures) {
    const request = { key: "invalid", ...fixture };
    for (const [tool, args] of [["orch_owner_action", { op: "request", ...request }], ["orch_status", { owner_actions: [request] }]] as const) {
      const result = await h.tool(tool, args, lead);
      assert.equal(result.ok, false, fixture.title);
      assert.ok(result.text.includes("Owner actions are only for steps only a human can do. Send approvals, reviews and decisions to the CoS as a message (orch_send)."), result.text);
      if (!fixture.human_only || fixture.human_only === "status") assert.match(result.text, /signin_mfa.*owner_terminal.*settings_install.*secrets_paste.*owner_permission/);
    }
  }
  assert.equal(h.raw.prepare("SELECT COUNT(*) AS n FROM owner_actions").get()!.n, 0);
});

test("a legacy ack and an owner dismissal retire the current recheck through their public routes", async (t) => {
  const h = await host();
  t.after(() => h.close());
  const lead = h.seeded.leads[0]!;
  const request = { key: "permission", title: "Grant preview access", manual: "An owner must grant the permission", human_only: "owner_permission", due_at: '"2020-01-01T00:00:00Z"' };
  const status = await h.tool("orch_status", { owner_actions: JSON.stringify([request]) }, lead.threadId, true);
  assert.ok(status.ok, status.text);
  const read = async () => await h.read("needsYou", { zone: "UTC" }) as import("../contract.ts").NeedsYou;
  const first = (await read()).actions![0]!;
  assert.equal(first.due_at, Date.UTC(2020, 0, 1));
  await h.post(WRITES.ownerAction, { id: first.id, rev: first.rev, state: "withdrawn" }, 422);
  h.seedEngine.tick();
  const item = h.seedEngine.items(100).find(item => item.ref === first.id)!;
  assert.ok((await h.tool("orch_ack", { id: item.id, outcome: "done" }, lead.threadId)).ok);
  const confirmed = (await read()).actions![0]!;
  assert.ok(confirmed.confirmed_at);
  assert.ok((await h.tool("orch_owner_action", { ...request, op: "request", rev: confirmed.rev, due_at: 1 }, lead.threadId)).ok);
  h.seedEngine.settings.ownerActionStaleMs = 0;
  h.seedEngine.tick();
  const stale = (await read()).actions![0]!;
  assert.equal(stale.stale, true);
  await h.post(WRITES.ownerAction, { id: stale.id, rev: stale.rev, state: "withdrawn" });
  const retry = await h.tool("orch_status", { owner_actions: [{ ...request, due_at: 1 }] }, lead.threadId, true);
  assert.ok(retry.ok, retry.text);
  const closed = await read();
  assert.ok(!closed.actions!.some(row => row.id === stale.id));
  assert.equal(closed.recentlyWithdrawn![0]?.actor, "owner");
  assert.match(closed.recentlyWithdrawn![0]!.note, /no longer needed/);
});

// A lead status is stored JSON a lead (or an old version) wrote; one damaged row must not take Projects or the board down
// for every other project. Every reader treats it as no status.
test("a damaged lead status reads as no status, and the healthy projects beside it still show on every read", async (tc) => {
  const h = await host();
  tc.after(() => h.close());
  const raw = h.raw as unknown as DatabaseSync;
  const set = raw.prepare(`UPDATE lead_status SET json = ? WHERE project = ?`);
  set.run(`{"goal":"Half wri`, "fjord-mobile");
  set.run(JSON.stringify({ goal: "Ship", steps: null, waitingOn: { kind: "none", ref: null, label: null }, blockers: [], updatedAt: 1, by: "lead:pine-api" }), "pine-api");
  set.run(JSON.stringify({ goal: "Ship", steps: [null], waitingOn: { kind: "none", ref: null, label: null }, blockers: [], updatedAt: 1, by: "lead:mesa-web" }), "mesa-web");
  const healthy = JSON.parse((raw.prepare(`SELECT json FROM lead_status WHERE project = 'kite-app'`).get() as { json: string }).json);
  set.run(JSON.stringify({ ...healthy, steps: [{ title: "Odd", state: "bogus" }] }), "harbor-docs");
  set.run(JSON.stringify({ ...healthy, waits: [{ kind: "bogus", ref: null, label: null, who: null, since: 1 }] }), "otter-cli");
  raw.prepare(`UPDATE projects SET archived_at = ? WHERE slug = 'mesa-web'`).run(Date.now());
  for (const m of Object.keys(READS) as ChangeRead[]) {
    const out = await h.read(m, inputOf(h, m));
    const parsed = (rpcContract as unknown as Record<string, { output: { safeParse(v: unknown): { success: boolean; error?: unknown } } }>)[m]!.output.safeParse(out);
    assert.ok(parsed.success, `${m} still reads and still matches its contract: ${String(parsed.error)}`);
  }
  const projects = (await h.read("projects", null)) as { slug: string; status: { goal: string } | null }[];
  const bySlug = new Map(projects.map((p) => [p.slug, p]));
  assert.equal(bySlug.get("kite-app")?.status?.goal, "Made-up goal 1", "the healthy project keeps its status");
  for (const slug of ["fjord-mobile", "pine-api", "harbor-docs", "otter-cli"]) assert.equal(bySlug.get(slug)?.status, null, `${slug}'s damaged status reads as none`);
  const plans = (await h.read("plans", null)) as { slug: string; plan: { total: number } }[];
  assert.equal(plans.find((p) => p.slug === "kite-app")?.plan.total, 3);
  assert.ok(!plans.some((p) => ["fjord-mobile", "pine-api", "mesa-web"].includes(p.slug)), "no plan from a damaged status");
  const board = (await h.read("workBoard", INPUTS.workBoard)) as { projects: { slug: string; tasks: { step: unknown }[] }[] };
  const kite = board.projects.find((p) => p.slug === "kite-app")!;
  assert.ok(kite.tasks.some((t) => t.step !== null), "the healthy project's tasks keep their steps on the board");
  assert.ok(board.projects.some((p) => p.slug === "fjord-mobile"), "the damaged project's tasks still show, without steps");
});
