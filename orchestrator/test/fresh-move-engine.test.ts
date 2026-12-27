// Both holders share the address, so each test checks the thread id that mail and wakes reach.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Engine, MOVE_CLEANUP_PENDING, type DeliverResult, type Settings } from "../core/engine.ts";
import type { Item } from "../core/model.ts";
import { readPersonaPack, type PersonaPack } from "../personas.ts";
import { statusParams } from "../core/status.ts";
import { MultiplayerStore } from "../multiplayer/core/store.ts";

function setup(settings: Partial<Settings> = {}) {
  const db = new DatabaseSync(":memory:");
  const clock = { t: Date.parse("2026-12-01T10:00:00Z") };
  const woke: { threadId: string; item: Item; text: string }[] = [];
  const queue: string[] = [];
  const ports = {
    now: () => clock.t,
    deliver: async (threadId: string, text: string, item: Item): Promise<DeliverResult> => {
      woke.push({ threadId, item, text });
      const q = queue.shift();
      return q ? { delivery: "queued", queuedMessageId: q } : { delivery: "sent" };
    },
    mirror: () => {},
    changed: () => {},
    log: () => {},
  };
  const e = new Engine(db as never, ports, { batchInbox: true, inboxDebounceMs: 0, resendMs: 10_000, inboxGapMs: 0, ...settings });
  const cos = e.register("T-cos", "cos", null);
  const lead = e.register("T-lead", "lead", "demo");
  const kid1 = e.register("T-kid1", "thread", "demo", "T-lead");
  const kid2 = e.register("T-kid2", "thread", "demo", "T-lead");
  for (const a of [cos, lead, kid1, kid2]) e.setStatus(a.threadId, "idle");
  const tick = async () => {
    clock.t += 1000;
    await e.flush();
  };
  return { db, e, clock, woke, queue, cos, lead, kid1, kid2, tick };
}

const wokeAt = (woke: { threadId: string; text: string }[], threadId: string, text: string | RegExp) => woke.some((w) => w.threadId === threadId && (typeof text === "string" ? w.text.includes(text) : text.test(w.text)));

test("the successor takes the lead's address and its unread mail; the next wake reaches the new thread, never the old", async () => {
  const s = setup();
  s.queue.push("q-1");
  s.e.send(s.cos, s.lead.address, "unread before the move", null, null, { severity: "ACTION" });
  await s.tick();
  assert.ok(wokeAt(s.woke, "T-lead", "unread before the move"), "a wake bb holds queued on the old thread");
  s.woke.length = 0;
  s.clock.t += 1000;
  const succ = s.e.moveRole(s.lead.threadId, "T-lead2", "handoff-2026-12-01.md");
  assert.equal(succ.address, "lead:demo");
  assert.equal(s.e.agentByAddress("lead:demo")!.threadId, "T-lead2");
  assert.equal(s.e.agentByThread("T-lead"), null, "the old holder is retired");
  assert.equal(s.e.items().filter((i) => i.state === "dead").length, 0, "its mail is kept, not dead-lettered");
  await s.tick();
  assert.ok(wokeAt(s.woke, "T-lead2", "unread before the move"), "the wake carries it to the new thread");
  assert.match(s.e.batch.read(succ).text, /unread before the move/, "the successor reads the mail the old holder never read");
  assert.ok(!s.woke.some((w) => w.threadId === "T-lead"), "nothing goes to the old thread");
  assert.deepEqual(s.e.batch.queuedOn("T-lead"), ["q-1"], "the queued wake is named for the server to remove from bb");
  s.e.batch.dispatched("q-1");
  s.clock.t += 60_000;
  await s.tick();
  assert.equal(s.e.batch.read(succ).count, 1, "bb running the old wake anyway reads nothing for the successor");
});

test("a child's report and question reach the successor's thread; an answer to a question the old lead forwarded reaches the successor, which relays it", async () => {
  const s = setup();
  const fwd = s.e.ask(s.kid1, { title: "Ship?", question: "Ship it now?", options: [{ label: "Yes" }, { label: "No" }] });
  s.e.forward(s.lead, fwd.id, null);
  s.e.triageAskPerson(s.cos, fwd.id, { question: "demo: ship it now?", options: [{ label: "Yes" }, { label: "No" }], allowText: false });
  const lead2 = s.e.moveRole(s.lead.threadId, "T-lead2", "handoff.md");
  s.woke.length = 0;
  s.e.report(s.kid1, "Done", "it works", null);
  const d = s.e.ask(s.kid2, { title: "Which?", question: "A or B?", options: [{ label: "A" }, { label: "B" }] });
  await s.tick();
  assert.ok(wokeAt(s.woke, "T-lead2", 'report: "Done"'), "orch_report wakes the successor");
  assert.ok(wokeAt(s.woke, "T-lead2", d.id), "orch_ask's decision.new reaches the successor");
  s.e.personAnswer(fwd.id, s.e.needsYou().cards.find((c) => c.id === fwd.id)!.rev, "1", null, "desktop");
  s.clock.t += 60_000;
  await s.tick();
  assert.ok(wokeAt(s.woke, "T-lead2", `decision.answer from person; ref=${fwd.id}`), "the owner's answer goes to the lead that forwarded it, now the successor");
  assert.ok(wokeAt(s.woke, "T-lead2", `relay it with send(to="thread:demo:1", ref="${fwd.id}")`));
  const relay = s.e.send(lead2, "thread:demo:1", "The owner says ship it.", null, fwd.id);
  s.clock.t += 60_000;
  await s.tick();
  assert.ok(wokeAt(s.woke, "T-kid1", "The owner says ship it."), "the relay reaches the thread that asked");
  s.e.ack(s.e.agentByThread("T-kid1")!, relay.id, "done", "shipped");
  s.e.ack(lead2, fwd.id, "done", "relayed");
  assert.equal(s.e.decision(fwd.id)!.state, "acked");
  assert.equal(s.e.decision(fwd.id)!.ack!.by, "lead:demo");
  assert.ok(!s.woke.some((w) => w.threadId === "T-lead"), "nothing reaches the old lead");
});

test("a stuck-inbox card raised by the old CoS thread's re-armed wake is withdrawn once the successor's wake is healthy, and the episode ends when it reads", async () => {
  const s = setup();
  s.e.send(s.lead, "cos", "for the CoS", null, null, { severity: "ACTION" });
  await s.tick();
  s.db.prepare(`INSERT INTO inbox_wake_rearms (recipient, thread_id, at) VALUES ('cos', 'T-cos', ?)`).run(s.clock.t);
  s.clock.t += 61_000;
  s.e.tick();
  const card = () => s.db.prepare(`SELECT state FROM decisions WHERE json_extract(json, '$.request_key') LIKE 'inbox-stuck:%' ORDER BY rowid DESC LIMIT 1`).get() as { state: string } | undefined;
  assert.equal(card()?.state, "asked", "the old thread's failing wake raises the card");
  const cos2 = s.e.moveRole("T-cos", "T-cos2", "handoff.md");
  s.e.setStatus("T-cos2", "idle");
  await s.tick();
  assert.ok(wokeAt(s.woke, "T-cos2", "for the CoS"));
  s.clock.t += 61_000;
  s.e.tick();
  assert.equal(card()?.state, "withdrawn", "no stuck card against a successor whose wake is healthy");
  assert.match(s.e.batch.read(cos2).text, /for the CoS/);
  s.clock.t += 61_000;
  s.e.tick();
  assert.equal(s.db.prepare(`SELECT 1 FROM inbox_stuck_members`).get(), undefined, "the episode ends once the successor reads");
});

test("the lead's threads name the successor as their parent; the old thread is nobody's parent any more", () => {
  const s = setup();
  s.e.moveRole(s.lead.threadId, "T-lead2", "handoff.md");
  assert.deepEqual(
    s.e.agents().filter((a) => a.role === "thread").map((a) => [a.threadId, a.parentThreadId]),
    [["T-kid1", "T-lead2"], ["T-kid2", "T-lead2"]],
  );
  assert.equal(s.e.supervisorOf(s.e.agentByThread("T-kid1")!), "lead:demo");
  assert.equal(s.e.bbTellsSupervisor(s.e.agentByThread("T-kid1")!, "T-lead2", "stuck", "failure"), true, "bb's own failure notice, under the new parent, is the successor's");
  assert.equal(s.e.bbTellsSupervisor(s.e.agentByThread("T-kid1")!, "T-lead", "stuck", "failure"), true, "while bb still names the old parent, bb's notice goes there and is forwarded: the plugin adds no second one");
  assert.equal(s.e.bbTellsSupervisor(s.e.agentByThread("T-kid1")!, "T-lead", "stuck", "turn"), false, "a turn end bb doesn't report at stuck is still the plugin's to tell");
  s.e.takeOver("T-kid2", "T-kid2b", "handoff");
  assert.equal(s.e.bbTellsSupervisor(s.e.agentByThread("T-kid1")!, "T-kid2", "auto", "turn"), false, "a parent retired by an ordinary handoff forwards nothing");
});

test("the owner's open direct messages become unread for the successor, which acks them", async () => {
  const s = setup();
  const m = s.e.ownerMessage("demo", "please look at the build");
  await s.tick();
  const cursor = s.e.batch.read(s.lead).cursor!;
  s.e.batch.ack(s.lead, cursor);
  assert.equal(s.e.batch.read(s.lead).count, 0, "the old holder read it, but never acked it with a note");
  const succ = s.e.moveRole(s.lead.threadId, "T-lead2", "handoff.md");
  await s.tick();
  assert.ok(wokeAt(s.woke, "T-lead2", "please look at the build"));
  assert.match(s.e.batch.read(succ).text, /please look at the build/, "unread again for the new reader");
  s.e.ack(succ, m.id, "done", "on it");
  assert.equal(s.e.items().find((i) => i.id === m.id)!.state, "closed");
});

test("the lead's plan slots, status, deliverables and Pokémon carry over; no spawn row is added for it", () => {
  const s = setup({ pokemon: true });
  const lead = s.e.agentByThread("T-lead")!;
  const plan = s.e.ask(lead, { title: "Plan", question: "Start two?", options: [{ label: "Go" }, { label: "Wait" }], kind: "plan", threads: 2 });
  s.e.triageAskPerson(s.cos, plan.id, { question: "Start two?", options: [{ label: "Go" }, { label: "Wait" }], allowText: false });
  s.e.personAnswer(plan.id, s.e.needsYou().cards[0]!.rev, "1", null, "desktop");
  s.e.confirmSpawn(s.e.reserveSpawn(lead, plan.id), "T-kid3");
  s.e.publishStatus(lead, statusParams.parse({ goal: "Ship it", steps: [{ title: "Build", state: "current" }] }));
  const shipped = s.e.deliver(lead, { title: "Fix", summary: "Done.", proof: [{ kind: "link", caption: "the run", url: "https://example.com/run/1" }] }, { roots: [] });
  const mon = lead.mon;
  const succ = s.e.moveRole("T-lead", "T-lead2", "handoff.md");
  assert.equal(succ.mon, mon, "the same Pokémon");
  assert.equal(s.e.hasSpawn("T-lead2"), false, "a lead has no spawn row: it would count as an unplanned thread");
  s.e.confirmSpawn(s.e.reserveSpawn(succ, plan.id), "T-kid4");
  assert.throws(() => s.e.reserveSpawn(succ, plan.id), /no slot|used|all/i, "two slots: one used by the old holder, one by the successor");
  assert.equal(s.e.leadStatus("demo")?.goal, "Ship it", "the status stays the project's");
  assert.equal(s.e.withdrawDeliverable(succ, shipped.id, "superseded").id, shipped.id, "the successor holds the old holder's deliverables");
});

test("the CoS's successor owes the open cards and gets its mail; the old CoS is retired, not dead-lettered", async () => {
  const s = setup();
  const d = s.e.ask(s.lead, { title: "Merge?", question: "Merge it?", options: [{ label: "Yes" }, { label: "No" }] });
  await s.tick();
  const cos2 = s.e.moveRole("T-cos", "T-cos2", "handoff.md");
  assert.equal(cos2.address, "cos");
  assert.match(s.e.inbox(cos2).text, new RegExp(d.id), "the successor's recovery view lists the card to triage");
  s.e.triageAskPerson(cos2, d.id, { question: "Merge it?", options: [{ label: "Yes" }, { label: "No" }], allowText: false });
  assert.equal(s.e.decision(d.id)!.state, "asked", "and it can triage it");
  s.e.send(s.lead, "cos", "after the move", null, null, { severity: "ACTION" });
  await s.tick();
  assert.ok(wokeAt(s.woke, "T-cos2", "after the move"));
  assert.ok(!s.woke.some((w) => w.threadId === "T-cos" && w.text.includes("after the move")));
});

test("only the CoS or a lead moves; the successor must be a new thread; successorOf links the two", () => {
  const s = setup();
  assert.throws(() => s.e.moveRole("T-kid1", "T-x", "h"), /only the CoS or a lead/);
  assert.throws(() => s.e.moveRole("T-lead", "T-kid1", "h"), /already has a role/);
  assert.equal(s.e.agentByThread("T-lead")!.address, "lead:demo", "a refused move changes nothing");
  assert.equal(s.e.successorOf("T-lead"), null);
  s.e.moveRole("T-lead", "T-lead2", "h");
  assert.equal(s.e.successorOf("T-lead")!.threadId, "T-lead2");
  assert.throws(() => s.e.moveRole("T-lead", "T-lead3", "h"), /no live role/, "the old thread can't be moved twice");
  assert.ok(s.e.board().some((b) => b.title === "lead:demo moved to a fresh thread"));
});

test("a moved lead keeps its persona: it counts from its first holder's start, not the fresh thread's", () => {
  const PACK = readPersonaPack(join(import.meta.dirname, "fixtures", "personas-pack.json"));
  const db = new DatabaseSync(":memory:");
  let t = Date.parse("2026-12-01T10:00:00Z");
  const probe = new Engine(db as never, { now: () => t, deliver: async () => ({ delivery: "sent" }), mirror() {}, changed() {}, log() {} }, {});
  probe.register("T-a", "lead", "alpha");
  t += 1000;
  probe.register("T-b", "lead", "beta");
  const types = [probe.typeFor("alpha"), probe.typeFor("beta")] as string[];
  // both projects' types prefer the same two personas, so the first lead to start takes the first one
  const pack: PersonaPack = { ...PACK, byProject: {}, byType: Object.fromEntries(types.map((ty) => [ty, ["vesna", "pell"]])) };
  const e = new Engine(db as never, { now: () => t, deliver: async () => ({ delivery: "sent" }), mirror() {}, changed() {}, log() {} }, { pokemon: true, personas: pack });
  const who = () => [e.personaOf(e.agentByAddress("lead:alpha")!)?.name, e.personaOf(e.agentByAddress("lead:beta")!)?.name];
  assert.deepEqual(who(), ["Vesna", "Pell"]);
  t += 1000;
  e.moveRole("T-a", "T-a2", "handoff.md");
  assert.deepEqual(who(), ["Vesna", "Pell"], "moving alpha's lead keeps both personas");
  e.setStatus("T-a2", "archived");
  t += 1000;
  e.registerStarted("T-a3", "lead", "alpha");
  assert.deepEqual(who(), ["Pell", "Vesna"], "a lead started after an archived one still starts last, as before");
});

test("the lead's review records are the successor's to update", () => {
  const s = setup();
  const store = new MultiplayerStore(s.db as never, () => s.clock.t);
  const board = store.addBoard({ channel: "CFAKE00001", link: null, watcher: null, name: "Reviews", purpose: "Team reviews", setup: null });
  const { record } = store.file(s.lead, { board: board.id, wake: "w-1" });
  const succ = s.e.moveRole(s.lead.threadId, "T-lead2", "handoff.md");
  assert.equal(store.file(succ, { id: record.id, wake: "w-1" }).record.id, record.id);
  assert.throws(() => store.file(s.cos, { id: record.id }), /lead:demo's record/, "still nobody else's");
});

test("the takeover records the cleanup and the stop it still owes, so a plugin that stops right after it leaves a Retry and a stop to finish", () => {
  const s = setup();
  s.e.moveBegin("T-lead", "first prompt");
  s.e.moveRole("T-lead", "T-new", "test");
  assert.deepEqual(s.e.unfinishedMoves().map((m) => [m.from, m.failed]), [["T-lead", [MOVE_CLEANUP_PENDING]]]);
  assert.deepEqual(s.e.pendingMoveStops(), ["T-lead"]);
  assert.deepEqual(s.e.committedMoves(), [{ from: "T-lead", to: "T-new" }]);
});

test("a cleanup pass clears only the failures it took at its start: the same failure hit again meanwhile keeps its Retry", () => {
  const s = setup();
  s.e.moveRole("T-lead", "T-new", "test");
  s.e.moveFailed("T-lead", "message q-1 held on T-lead: bb is busy");
  const taken = new Set(s.e.moveOf("T-lead")!.failures.map((f) => f.id));
  s.e.moveFailed("T-lead", "message q-1 held on T-lead: bb is busy");
  s.e.moveCleanup("T-lead", [], false, taken);
  assert.deepEqual(s.e.moveOf("T-lead")!.failed, ["message q-1 held on T-lead: bb is busy"], "the second occurrence is not the one the pass resolved");
  s.e.moveCleanup("T-lead", [], false, new Set(s.e.moveOf("T-lead")!.failures.map((f) => f.id)));
  assert.equal(s.e.moveOf("T-lead")!.failed, null);
  s.db.prepare(`UPDATE role_moves SET failed = ? WHERE from_thread = 'T-lead'`).run(JSON.stringify(["written before failures had ids"]));
  assert.deepEqual(s.e.moveOf("T-lead")!.failed, ["written before failures had ids"]);
  s.e.moveCleanup("T-lead", [], false, new Set(s.e.moveOf("T-lead")!.failures.map((f) => f.id)));
  assert.equal(s.e.moveOf("T-lead")!.failed, null, "an old row's failures clear on Retry too");
});

test("while a move takes the lead over, no flush wakes its old thread; the mail waits for the successor", async () => {
  const s = setup();
  s.e.send(s.cos, "lead:demo", "mail during the move", null, null, { severity: "ACTION" });
  s.e.fence("T-lead");
  assert.equal(s.e.moveHolds("T-lead"), true);
  await s.tick();
  assert.equal(wokeAt(s.woke, "T-lead", "mail during the move"), false);
  s.e.moveRole("T-lead", "T-new", "test");
  s.e.unfence("T-lead");
  s.e.setStatus("T-new", "idle");
  await s.tick();
  assert.equal(wokeAt(s.woke, "T-new", "mail during the move"), true);
  assert.equal(s.e.moveHolds("T-lead"), true, "the retired thread stays held: its address lives on");
  assert.equal(s.e.moveHolds("T-new"), false);
});
