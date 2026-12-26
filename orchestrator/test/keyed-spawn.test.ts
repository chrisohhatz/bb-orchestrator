import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Engine } from "../core/engine.ts";
import { FINISH_TRIES, INTENT_WINDOW_MS, IntentRunner, intentKey, threadCreateIdempotency, type CreatedThread, type IntentPorts } from "../core/keyed-spawn.ts";
import { testScratchDir } from "./scratch.ts";

const SCRATCH = testScratchDir();
mkdirSync(SCRATCH, { recursive: true });
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const httpError = (status: number, code: string, body?: unknown) => Object.assign(new Error(`${status} ${code}`), { status, code, body: body ?? { code } });

type Step = "ok" | "500" | "lost" | "502" | "400" | "409" | "deferred";
type BbThread = { id: string; status: string; turns: number; queued: number; key: string | null };

/** bb core's keyed create as the contract states it: a thread row per live key; same key and body answer that thread. */
class Core {
  threads = new Map<string, BbThread>();
  keys = new Map<string, { id: string; body: string }>();
  creates: { key: string; body: Record<string, unknown> }[] = [];
  sends: { threadId: string; body: Record<string, unknown> }[] = [];
  reads: string[] = [];
  script: Step[] = [];
  /** A created thread starts its first turn at once, unless it is left pending as a crash between insert and dispatch leaves it. */
  dispatch = true;
  byKeyFails = false;
  release: (() => void) | null = null;
  private n = 0;

  private insert(key: string, body: Record<string, unknown>): BbThread {
    const t: BbThread = { id: `T-${++this.n}`, status: this.dispatch ? "active" : "pending", turns: this.dispatch ? 1 : 0, queued: 0, key };
    this.threads.set(t.id, t);
    this.keys.set(key, { id: t.id, body: JSON.stringify(body) });
    return t;
  }
  view = (t: BbThread): CreatedThread => ({ id: t.id, status: t.status, environmentId: `env-${t.id}`, idempotencyKey: t.key });

  async create(body: Record<string, unknown>, key: string): Promise<CreatedThread> {
    this.creates.push({ key, body });
    const step = this.script.shift() ?? "ok";
    if (step === "500") throw httpError(500, "internal_error");
    if (step === "400") throw httpError(400, "invalid_request");
    const held = this.keys.get(key);
    if (step === "409") {
      const t = held ? this.threads.get(held.id)! : this.insert(key, body);
      throw httpError(409, "thread_create_key_conflict", { code: "thread_create_key_conflict", details: { thread: this.view(t) } });
    }
    if (held) {
      if (held.body !== JSON.stringify(body)) throw httpError(409, "thread_create_key_conflict", { details: { thread: this.view(this.threads.get(held.id)!) } });
      return this.view(this.threads.get(held.id)!);
    }
    if (step === "deferred") return new Promise((resolve) => (this.release = () => resolve(this.view(this.insert(key, body)))));
    const t = this.insert(key, body);
    if (step === "lost") throw new Error("socket hang up");
    if (step === "502") {
      this.threads.delete(t.id);
      this.keys.delete(key);
      throw httpError(502, "dispatch_hook_failed");
    }
    return this.view(t);
  }
  async byKey(key: string): Promise<CreatedThread> {
    this.reads.push(key);
    if (this.byKeyFails) throw new Error("connect ECONNREFUSED");
    const held = this.keys.get(key);
    if (!held) throw httpError(404, "thread_not_found");
    return this.view(this.threads.get(held.id)!);
  }
  async get(id: string): Promise<CreatedThread> {
    const t = this.threads.get(id);
    if (!t) throw httpError(404, "thread_not_found");
    return this.view(t);
  }
  async queued(id: string): Promise<unknown[]> {
    return Array.from({ length: this.threads.get(id)?.queued ?? 0 });
  }
  async send(threadId: string, body: Record<string, unknown>): Promise<void> {
    this.sends.push({ threadId, body });
    const t = this.threads.get(threadId)!;
    t.status = "active";
    t.turns++;
  }
}

/** A lead with an approved one-thread plan, on a clock the test moves. */
function world() {
  const root = mkdtempSync(join(SCRATCH, "keyed-"));
  roots.push(root);
  const db = Object.assign(new DatabaseSync(join(root, "data.db")), { name: join(root, "data.db") });
  const clock = { t: Date.parse("2026-12-09T10:00:00Z") };
  const engine = new Engine(db as never, { now: () => clock.t, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} }, { batchInbox: false });
  const cos = engine.register("T-cos", "cos", null);
  const lead = engine.register("T-lead", "lead", "demo");
  const plan = (threads = 1) => {
    const d = engine.ask(lead, { title: "Plan", question: "Start?", options: [{ label: "Go" }, { label: "Wait" }], kind: "plan", threads });
    engine.triageAskPerson(cos, d.id, { question: "Start?", options: [{ label: "Go" }, { label: "Wait" }], allowText: true });
    engine.personAnswer(d.id, engine.needsYou().cards.find((c) => c.id === d.id)!.rev, "1", null, "desktop");
    return d.id;
  };
  const begin = (planId: string) =>
    engine.intentForPlan(lead, planId, null, { title: "Worker", prompt: "Do it." }, { key: intentKey, body: { prompt: "Do it.", title: "Worker", model: "m1" }, context: {} });
  const slots = (planId: string) => db.prepare(`SELECT thread_id FROM spawns WHERE plan_id = ?`).all(planId) as { thread_id: string }[];
  const roles = () => engine.agents().filter((a) => a.role === "thread");
  return { root, db, engine, clock, lead, plan, begin, slots, roles };
}

/** The runner's ports on `core`; `hang` names the one await (by label) that never returns, as a plugin killed there. */
function runner(w: ReturnType<typeof world>, core: Core, hang: string | null = null, broken: { finish: number } = { finish: 0 }) {
  const at = (label: string) => (label === hang ? new Promise<never>(() => {}) : Promise.resolve());
  const ports: IntentPorts = {
    engine: w.engine,
    now: () => w.clock.t,
    sleep: async (ms) => {
      await at("sleep");
      w.clock.t += ms;
    },
    stopped: () => false,
    create: (body, key) => core.create(body, key),
    byKey: (key) => core.byKey(key),
    get: async (id) => (await at("get"), core.get(id)),
    queued: async (id) => (await at("queued"), core.queued(id)),
    sendFirst: async (id, body) => {
      await core.send(id, body);
      await at("after-send");
    },
    finish: async (it, t) => {
      if (broken.finish > 0 && broken.finish--) throw new Error("bb is busy");
      w.engine.confirmSpawn(it.slot!, t.id);
      await at("before-register");
      const a = w.engine.agentByThread(t.id) ?? w.engine.register(t.id, "thread", "demo", "T-lead", null, Number(it.address.split(":")[2]));
      await at("metadata");
      return `Started ${a.address} (${t.id})`;
    },
    log: () => {},
  };
  return new IntentRunner(ports);
}

const mailTo = (w: ReturnType<typeof world>) => w.engine.items(1000).filter((i) => i.recipient === "lead:demo");
const settled = (w: ReturnType<typeof world>, key: string) => w.engine.intent(key)!.state;

test("the capability is read from one field, and only true counts", () => {
  assert.equal(threadCreateIdempotency({ capabilities: { threadCreateIdempotency: true } }), true);
  for (const v of [{}, null, undefined, { capabilities: {} }, { capabilities: { threadCreateIdempotency: "true" } }, { capabilities: { threadCreateIdempotency: 1 } }, { threadCreateIdempotency: true }])
    assert.equal(threadCreateIdempotency(v), false, JSON.stringify(v));
});

test("a lost create reply is replayed with the same key and body: bb answers the same thread, one thread and one role in all", async () => {
  const w = world();
  const core = new Core();
  core.script = ["lost"];
  const it = w.begin(w.plan());
  assert.match(it.key, /^orch:thread:demo:1:[0-9a-f-]{36}$/);
  const r = await runner(w, core).run(it.key);
  assert.equal(r.state, "done");
  assert.equal(core.creates.length, 2);
  assert.equal(core.creates[1]!.key, core.creates[0]!.key);
  assert.deepEqual(core.creates[1]!.body, core.creates[0]!.body, "the stored body, never a rebuilt one");
  assert.equal(core.threads.size, 1);
  assert.deepEqual(w.roles().map((a) => [a.address, a.threadId]), [["thread:demo:1", "T-1"]]);
});

test("a 500 before bb kept anything is replayed and creates exactly one thread", async () => {
  const w = world();
  const core = new Core();
  core.script = ["500", "500"];
  const it = w.begin(w.plan());
  assert.equal((await runner(w, core).run(it.key)).state, "done");
  assert.equal(core.creates.length, 3);
  assert.equal(core.threads.size, 1);
  assert.equal(w.roles().length, 1);
});

test("a 502 after bb rolled its child back is replayed: one fresh thread, and no role for the deleted one", async () => {
  const w = world();
  const core = new Core();
  core.script = ["502"];
  const plan = w.plan();
  const it = w.begin(plan);
  assert.equal((await runner(w, core).run(it.key)).state, "done");
  assert.deepEqual([...core.threads.keys()], ["T-2"]);
  assert.deepEqual(w.roles().map((a) => a.threadId), ["T-2"]);
  assert.deepEqual(w.slots(plan).map((s) => s.thread_id), ["T-2"]);
});

test("409 thread_create_key_conflict adopts the thread bb names, through the same registration", async () => {
  const w = world();
  const core = new Core();
  core.script = ["409"];
  const it = w.begin(w.plan());
  assert.equal((await runner(w, core).run(it.key)).state, "done");
  assert.equal(core.creates.length, 1);
  assert.deepEqual(w.roles().map((a) => [a.address, a.threadId]), [["thread:demo:1", "T-1"]]);
  assert.equal(w.engine.intent(it.key)!.threadId, "T-1");
});

test("any other 4xx is a definite failure: the slot and the role go back, the lead hears it, and the plan starts one on retry", async () => {
  const w = world();
  const core = new Core();
  core.script = ["400"];
  const plan = w.plan();
  const it = w.begin(plan);
  const r = await runner(w, core).run(it.key);
  assert.equal(r.state, "failed");
  assert.equal(core.creates.length, 1, "never replayed");
  assert.equal(settled(w, it.key), "failed");
  assert.deepEqual(w.slots(plan), []);
  assert.equal(w.roles().length, 0);
  assert.ok(mailTo(w).some((m) => /The start of thread:demo:1 failed: 400 invalid_request/.test(m.body)));
  const again = w.begin(plan);
  assert.equal((await runner(w, core).run(again.key)).state, "done");
  assert.equal(core.threads.size, 1);
  assert.equal(w.slots(plan).length, 1);
});

test("an inline start that gets a definite failure answers the lead directly, without mail", async () => {
  const w = world();
  const core = new Core();
  core.script = ["400"];
  const it = w.begin(w.plan());
  assert.equal((await runner(w, core).run(it.key, true)).state, "failed");
  assert.equal(mailTo(w).filter((m) => /failed/.test(m.body)).length, 0);
});

test("an unknown outcome inline answers pending at once and leaves the intent holding its slot", async () => {
  const w = world();
  const core = new Core();
  core.script = ["lost"];
  const plan = w.plan();
  const it = w.begin(plan);
  const r = runner(w, core);
  assert.equal((await r.run(it.key, true)).state, "pending");
  r.stop();
  assert.equal(settled(w, it.key), "pending");
  assert.equal(w.slots(plan).length, 1);
  assert.equal(w.engine.sweepStaleSpawns(w.clock.t + 1), 0, "the stale-reservation sweep leaves a pending intent's slot");
});

test("an intent past the window is never replayed: a read by key that finds its thread adopts it", async () => {
  const w = world();
  const core = new Core();
  const it = w.begin(w.plan());
  await core.create(it.body as Record<string, unknown>, it.key);
  core.creates.length = 0;
  w.clock.t += INTENT_WINDOW_MS + 1;
  assert.equal((await runner(w, core).run(it.key)).state, "done");
  assert.equal(core.creates.length, 0);
  assert.deepEqual(core.reads, [it.key]);
  assert.deepEqual(w.roles().map((a) => a.threadId), ["T-1"]);
});

test("an intent past the window whose key no thread holds releases its role and slot, and the lead is told", async () => {
  const w = world();
  const core = new Core();
  const plan = w.plan();
  const it = w.begin(plan);
  w.clock.t += INTENT_WINDOW_MS + 1;
  assert.equal((await runner(w, core).run(it.key)).state, "released");
  assert.equal(core.creates.length, 0);
  assert.equal(settled(w, it.key), "released");
  assert.deepEqual(w.slots(plan), []);
  assert.ok(mailTo(w).some((m) => /The start of thread:demo:1 didn't happen/.test(m.body)));
  assert.equal(w.engine.pendingIntentFor("thread:demo:1"), null);
});

test("an intent past the window whose read fails stays pending and is never replayed", async () => {
  const w = world();
  const core = new Core();
  core.byKeyFails = true;
  const plan = w.plan();
  const it = w.begin(plan);
  w.clock.t += INTENT_WINDOW_MS + 1;
  const r = runner(w, core);
  assert.equal((await r.run(it.key)).state, "pending");
  r.stop();
  assert.equal(core.creates.length, 0);
  assert.equal(settled(w, it.key), "pending");
  assert.equal(w.slots(plan).length, 1);
});

test("while its own create is still outstanding, nothing reads by key or releases, even past the window", async () => {
  const w = world();
  const core = new Core();
  core.script = ["deferred"];
  const plan = w.plan();
  const it = w.begin(plan);
  const r = runner(w, core);
  const first = r.run(it.key);
  await new Promise((res) => setImmediate(res));
  w.clock.t += INTENT_WINDOW_MS + 1;
  assert.equal((await Promise.race([r.run(it.key), new Promise((res) => setImmediate(() => res("waiting")))])), "waiting");
  assert.deepEqual(core.reads, []);
  assert.equal(settled(w, it.key), "pending");
  assert.equal(w.slots(plan).length, 1);
  core.release!();
  assert.equal((await first).state, "done");
  assert.equal(core.threads.size, 1);
  assert.deepEqual(core.reads, []);
});

test("a keyed 201 for a pending thread with no turn and no queued message gets its first message, exactly once", async () => {
  const w = world();
  const core = new Core();
  core.dispatch = false;
  const it = w.begin(w.plan());
  assert.equal((await runner(w, core).run(it.key)).state, "done");
  assert.equal(core.sends.length, 1);
  assert.deepEqual(core.sends[0], { threadId: "T-1", body: it.body });
  assert.equal(w.engine.intent(it.key)!.firstSent, true);
  assert.equal((await runner(w, core).run(it.key)).state, "pending", "a settled intent does nothing more");
  assert.equal(core.sends.length, 1);
});

test("a pending thread that already has a queued message gets no first message from us", async () => {
  const w = world();
  const core = new Core();
  core.dispatch = false;
  const it = w.begin(w.plan());
  const orig = core.create.bind(core);
  core.create = async (b, k) => {
    const t = await orig(b, k);
    core.threads.get(t.id)!.queued = 1;
    return t;
  };
  const before = w.clock.t;
  assert.equal((await runner(w, core).run(it.key)).state, "done");
  assert.equal(core.sends.length, 0);
  assert.equal(w.clock.t, before, "bb's normal answer under the concurrency limit costs no settle wait");
});

test("an intent that registered its thread and then lost it past the window gives back the slot and retires the role it made", async () => {
  const w = world();
  const core = new Core();
  const plan = w.plan();
  const it = w.begin(plan);
  const r = runner(w, core, "metadata");
  void r.run(it.key);
  for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
  assert.deepEqual(w.slots(plan).map((s) => s.thread_id), ["T-1"]);
  assert.equal(w.roles().length, 1);
  core.threads.clear();
  core.keys.clear();
  w.clock.t += INTENT_WINDOW_MS + 1;
  assert.equal((await runner(w, core).run(it.key)).state, "released");
  assert.deepEqual(w.slots(plan), []);
  assert.equal(w.roles().length, 0);
  assert.equal(w.engine.agentByThread("T-1"), null);
});

test("a registration the engine refuses for good settles failed at once instead of retrying", async () => {
  const w = world();
  const core = new Core();
  const plan = w.plan();
  const it = w.begin(plan);
  w.engine.register("T-squat", "thread", "demo", "T-lead", null, 1);
  const r = runner(w, core);
  const out = await r.run(it.key);
  r.stop();
  assert.equal(out.state, "failed");
  assert.match((out as { note: string }).note, /bb made T-1 but it can't take thread:demo:1: thread:demo:1 is already taken/);
  assert.equal(settled(w, it.key), "failed");
  assert.deepEqual(w.slots(plan), []);
  assert.ok(mailTo(w).some((m) => /Archive T-1 in bb/.test(m.body)));
});

test("a registration that keeps failing for an unknown reason settles failed after a bounded number of tries, and the lead is told", async () => {
  const w = world();
  const core = new Core();
  const plan = w.plan();
  const it = w.begin(plan);
  const r = runner(w, core, null, { finish: Infinity });
  let runs = 0;
  while (settled(w, it.key) === "pending" && runs < 50) {
    await r.run(it.key);
    runs++;
  }
  r.stop();
  assert.equal(settled(w, it.key), "failed");
  assert.equal(runs, FINISH_TRIES);
  assert.deepEqual(w.slots(plan), []);
  assert.equal(core.threads.size, 1, "one thread, never a second");
  assert.ok(mailTo(w).some((m) => /Archive T-1 in bb/.test(m.body) && /bb is busy/.test(m.body)));
});

test("a registration that fails one try short of the cap and then works still ends done", async () => {
  const w = world();
  const core = new Core();
  const it = w.begin(w.plan());
  const r = runner(w, core, null, { finish: FINISH_TRIES - 1 });
  for (let i = 0; i < FINISH_TRIES && settled(w, it.key) === "pending"; i++) await r.run(it.key);
  r.stop();
  assert.equal(settled(w, it.key), "done");
  assert.deepEqual(w.roles().map((a) => a.threadId), ["T-1"]);
});

test("a background pass that throws is logged and retried, never an unhandled rejection", async () => {
  const w = world();
  const core = new Core();
  const it = w.begin(w.plan());
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const attempt = w.engine.intentAttempt.bind(w.engine);
  let broken = true;
  w.engine.intentAttempt = (key: string) => {
    if (broken) throw new Error("database is locked");
    return attempt(key);
  };
  const r = runner(w, core);
  r.resumeAll();
  for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);
  assert.equal(settled(w, it.key), "pending");
  broken = false;
  await r.run(it.key);
  r.stop();
  assert.equal(settled(w, it.key), "done");
});

test("a registration that fails a few times and then works still ends done", async () => {
  const w = world();
  const core = new Core();
  const it = w.begin(w.plan());
  const r = runner(w, core, null, { finish: 3 });
  for (let i = 0; i < 4; i++) await r.run(it.key);
  r.stop();
  assert.equal(settled(w, it.key), "done");
  assert.deepEqual(w.roles().map((a) => a.threadId), ["T-1"]);
});

for (const dispatch of [true, false]) {
  for (const hang of ["before-register", "metadata", ...(dispatch ? [] : ["sleep", "get", "queued", "after-send"])]) {
    test(`killed at "${hang}" after bb's 201${dispatch ? "" : " (thread left pending)"}: a restart ends with one thread, one role${dispatch ? "" : " and one first message"}`, async () => {
      const w = world();
      const core = new Core();
      core.dispatch = dispatch;
      const plan = w.plan();
      const it = w.begin(plan);
      void runner(w, core, hang).run(it.key);
      for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
      assert.equal(settled(w, it.key), "pending", "done only after every await registration needs");
      const after = runner(w, core);
      after.resumeAll();
      for (let i = 0; i < 50 && settled(w, it.key) === "pending"; i++) await new Promise((res) => setImmediate(res));
      assert.equal(settled(w, it.key), "done");
      assert.equal(core.threads.size, 1);
      assert.deepEqual(w.roles().map((a) => [a.address, a.threadId]), [["thread:demo:1", "T-1"]]);
      assert.deepEqual(w.slots(plan).map((s) => s.thread_id), ["T-1"]);
      assert.equal(core.sends.length, dispatch ? 0 : 1);
    });
  }
}

test("bb's create is called only through the one adapter: plainSpawn and the runner's create", () => {
  const dir = join(import.meta.dirname, "..");
  const sources = ["server.ts", ...readdirSync(join(dir, "core")).filter((f) => f.endsWith(".ts")).map((f) => join("core", f))];
  const hits = sources.flatMap((f) => (readFileSync(join(dir, f), "utf8").match(/\bthreads\.spawn\(/g) ?? []).map(() => f));
  assert.deepEqual(hits, ["server.ts", "server.ts"]);
  const server = readFileSync(join(dir, "server.ts"), "utf8");
  assert.match(server, /const plainSpawn = \(body: SpawnArgs\) => bb\.sdk\.threads\.spawn\(body\);/);
  assert.match(server, /create: \(body, key\) => bb\.sdk\.threads\.spawn\(\{ \.\.\.body, idempotencyKey: key \}/);
  for (const site of ["orch_spawn_thread", "orch_handoff", "spawnStarted", "takeOver", "\"spawn\""]) assert.ok(server.includes(site), site);
  assert.equal((server.match(/plainSpawn\(body\)/g) ?? []).length, 5, "each of the five create sites falls back to the plain create only without the capability");
});

test("a start no lead asked for that settles later tells the CoS", async () => {
  const w = world();
  const core = new Core();
  const it = w.engine.intentBegin({ key: intentKey("lead:other"), kind: "start", body: { prompt: "Lead." }, address: "lead:other", slot: null, lead: null, context: {} });
  w.clock.t += INTENT_WINDOW_MS + 1;
  assert.equal((await runner(w, core).run(it.key)).state, "released");
  assert.ok(w.engine.items(1000).some((i) => i.recipient === "cos" && /The start of lead:other didn't happen/.test(i.body)));
});
