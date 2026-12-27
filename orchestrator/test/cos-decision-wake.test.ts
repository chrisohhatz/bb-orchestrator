import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Engine, type DeliverResult } from "../core/engine.ts";
import { NUDGE_RE } from "../core/batch-inbox.ts";
import type { Item } from "../core/model.ts";

const STEER = 180_000;
const ESCALATE = 5 * 60_000;
const RESEND = 10 * 60_000;
const opts = [{ label: "Go" }, { label: "Wait" }];

function setup(settings: Record<string, unknown> = {}) {
  const clock = { t: 1_000_000 };
  const sent: { threadId: string; text: string; item: Item }[] = [];
  const logs: string[] = [];
  let delivery: (threadId: string, item: Item) => Promise<DeliverResult> = async () => ({ delivery: "sent" });
  const db = new DatabaseSync(":memory:");
  const e = new Engine(
    db as never,
    {
      now: () => clock.t,
      deliver: async (threadId: string, text: string, item: Item) => {
        sent.push({ threadId, text, item });
        return delivery(threadId, item);
      },
      mirror: () => {},
      changed: () => {},
      log: (m) => logs.push(m),
    },
    {
      batchInbox: true,
      inboxDebounceMs: 2000,
      resendMs: RESEND,
      inboxGapMs: 120_000,
      inboxSteerAfterMs: STEER,
      escalateMs: ESCALATE,
      ...settings,
    },
  );
  const cos = e.register("T-cos", "cos", null);
  const steward = e.register("T-st", "steward", null);
  const lead = e.register("T-lead", "lead", "demo");
  const other = e.register("T-other", "lead", "other");
  const worker = e.register("T-w", "thread", "demo", "T-lead");
  for (const a of [cos, steward, lead, other, worker]) e.setStatus(a.threadId, "idle");
  const nudges = (threadId?: string) => sent.filter((x) => x.item.id.startsWith("nudge:") && (!threadId || x.threadId === threadId));
  const wakes = (threadId?: string) => sent.filter((x) => x.item.id.startsWith("wake:") && (!threadId || x.threadId === threadId));
  const run = async (ms: number) => {
    clock.t += ms;
    await e.flush();
    await e.batch.nudgesSettled();
  };
  return {
    db,
    e,
    cos,
    steward,
    lead,
    other,
    worker,
    clock,
    sent,
    logs,
    nudges,
    wakes,
    run,
    delivery: (f: typeof delivery) => (delivery = f),
  };
}

test("idle CoS gets decision.new immediately with no debounce wait behind other mail", async () => {
  const s = setup();
  s.e.send(s.lead, "cos", "regular high mail", null, null, { severity: "ACTION" });
  await s.run(0);
  assert.equal(s.wakes(s.cos.threadId).length, 0, "regular mail waits for debounceMs");

  const d = s.e.ask(s.lead, { title: "Approve plan?", question: "Start worker?", options: opts });
  await s.run(0);
  assert.equal(s.wakes(s.cos.threadId).length, 1, "decision.new wakes idle CoS immediately with 0ms debounce");
  assert.ok(s.wakes(s.cos.threadId)[0]!.text.includes(d.id));
});

test("idle CoS with an earlier wake delivered or failed and unacked still gets a prompt wake for a new decision.new", async () => {
  const s = setup();
  s.e.send(s.lead, "cos", "earlier mail", null, null, { severity: "ACTION" });
  await s.run(0);
  await s.run(2000);
  assert.equal(s.wakes(s.cos.threadId).length, 1);
  assert.equal(s.e.batch.wakeState("cos"), "sent");

  const d1 = s.e.ask(s.lead, { title: "Card one?", question: "Ship one?", options: opts });
  await s.run(0);
  assert.equal(s.wakes(s.cos.threadId).length, 1, "re-wake after a sent wake coalesces within debounceMs");
  assert.equal(s.e.nextWakeAt(), s.clock.t + 2000, "wake timer schedules coalesced re-wake at last_at + debounceMs");
  const d1b = s.e.ask(s.other, { title: "Card one B?", question: "Ship one B?", options: opts });
  await s.run(2000);
  assert.equal(s.wakes(s.cos.threadId).length, 2, "burst of cards after sent wake coalesces into one prompt re-wake after debounceMs");
  assert.ok(s.wakes(s.cos.threadId)[1]!.text.includes(d1.id) && s.wakes(s.cos.threadId)[1]!.text.includes(d1b.id));

  await s.run(5000);
  assert.equal(s.wakes(s.cos.threadId).length, 2, "same unacked decision.new does not re-wake in a loop");

  const page = s.e.batch.read(s.cos);
  s.e.batch.ack(s.cos, page.cursor!);
  s.delivery(async () => {
    throw new Error("transient send failure");
  });
  const d2 = s.e.ask(s.other, { title: "Card two?", question: "Ship two?", options: opts });
  await s.run(0);
  assert.equal(s.e.batch.wakeState("cos"), "uncertain");

  s.delivery(async () => ({ delivery: "sent" }));
  const d3 = s.e.ask(s.other, { title: "Card three?", question: "Ship three?", options: opts });
  await s.run(0);
  assert.equal(s.wakes(s.cos.threadId).length, 3, "an uncertain send still counts toward the debounce");
  assert.equal(s.e.nextWakeAt(), s.clock.t + 2000);
  await s.run(2000);
  assert.equal(s.wakes(s.cos.threadId).length, 4, "new decision.new wakes idle CoS at the debounce boundary");
  assert.ok(s.wakes(s.cos.threadId)[3]!.text.includes(d2.id) && s.wakes(s.cos.threadId)[3]!.text.includes(d3.id));
});

test("lead decision.new to mid-turn CoS gets a steered line naming the card within steerAfterMs, and a second card gets another", async () => {
  const s = setup();
  s.e.setStatus(s.cos.threadId, "active");
  await s.run(60_000);

  const d1 = s.e.ask(s.lead, { title: "First plan?", question: "Start one?", options: opts });
  await s.run(0);
  assert.equal(s.nudges(s.cos.threadId).length, 0, "before steerAfterMs");
  const activeAt = s.e.agentByAddress("cos")!.activeAt!;
  assert.equal(s.e.nextWakeAt(), activeAt + STEER, "wake timer targets steerAfterMs");
  const wakeToken = s.e.batch.wakes().find((w) => w.recipient === "cos")!.token;
  assert.equal(s.e.nudgeDue(s.cos.threadId, wakeToken), true, "nudgeDue accepts unread CoS decision.new");

  await s.run(STEER - 60_000);
  assert.equal(s.nudges(s.cos.threadId).length, 1);
  const n1 = s.nudges(s.cos.threadId)[0]!;
  assert.ok(n1.text.includes(d1.id), "steered line names card id");
  assert.ok(n1.text.includes(s.lead.address), "steered line names sender");
  assert.match(n1.text, NUDGE_RE);

  const d2 = s.e.ask(s.steward, { title: "Second?", question: "Clean disk?", options: opts });
  await s.run(0);
  assert.equal(s.nudges(s.cos.threadId).length, 2, "second card gets its own steered line on the same wake token");
  const n2 = s.nudges(s.cos.threadId)[1]!;
  assert.ok(n2.text.includes(d2.id));
  assert.ok(n2.text.includes(s.steward.address));
  assert.match(n2.text, NUDGE_RE);

  const page = s.e.batch.read(s.cos);
  s.e.batch.ack(s.cos, page.cursor!);
  assert.equal(s.e.nudgeDue(s.cos.threadId, wakeToken), false, "nudgeDue is false once CoS acked the cards");
});

test("mid-turn CoS with an earlier wake delivered and unacked gets a steered line for a new decision.new within steerAfterMs", async () => {
  const s = setup();
  s.e.send(s.lead, "cos", "earlier mail", null, null, { severity: "ACTION" });
  await s.run(0);
  await s.run(2000);
  assert.equal(s.wakes(s.cos.threadId).length, 1);
  assert.equal(s.e.batch.wakeState("cos"), "sent");

  s.e.setStatus(s.cos.threadId, "active");
  await s.run(30_000);
  const d1 = s.e.ask(s.lead, { title: "Mid-turn card?", question: "Approve?", options: opts });
  await s.run(0);
  assert.equal(s.nudges(s.cos.threadId).length, 0);

  await s.run(STEER - 30_000);
  assert.equal(s.nudges(s.cos.threadId).length, 1, "steered despite earlier wake delivered and unacked");
  assert.ok(s.nudges(s.cos.threadId)[0]!.text.includes(d1.id));

  const d2 = s.e.ask(s.other, { title: "Another card?", question: "Approve two?", options: opts });
  await s.run(0);
  assert.equal(s.nudges(s.cos.threadId).length, 2, "second card steers even after first nudge on same delivered wake");
  assert.ok(s.nudges(s.cos.threadId)[1]!.text.includes(d2.id));
});

test("triage timeout counts from wake or steer delivery, never expires unseen, and ceiling still escalates", async () => {
  const s = setup();
  s.e.setStatus(s.cos.threadId, "stopped");
  const unseen = s.e.ask(s.lead, { title: "Unseen card?", question: "Dead CoS?", options: opts });
  await s.run(0);
  assert.equal(s.wakes(s.cos.threadId).length, 0);

  s.clock.t += ESCALATE;
  s.e.tick();
  assert.equal(s.e.decision(unseen.id)!.state, "open", "never expires after escalateMs when no wake was delivered");

  s.clock.t += 10 * 60_000;
  s.e.tick();
  assert.equal(s.e.decision(unseen.id)!.state, "open", "still within ceiling grace period");

  s.clock.t += 5 * 60_000;
  s.e.tick();
  assert.equal(s.e.decision(unseen.id)!.state, "asked", "hard ceiling (escalateMs + 15m grace) escalates when CoS stays dead");

  const deliveredLater = s.e.ask(s.other, { title: "Delayed wake?", question: "Late delivery?", options: opts });
  s.clock.t += ESCALATE + 60_000;
  s.e.tick();
  assert.equal(s.e.decision(deliveredLater.id)!.state, "open", "past escalateMs from creation, not delivered yet");

  s.e.setStatus(s.cos.threadId, "active");
  s.e.setStatus(s.cos.threadId, "idle");
  await s.run(0);
  assert.equal(s.wakes(s.cos.threadId).length, 1, "wake delivered now");
  s.clock.t += ESCALATE - 1;
  s.e.tick();
  assert.equal(s.e.decision(deliveredLater.id)!.state, "open", "1ms before window from delivery");

  s.clock.t += 1;
  s.e.tick();
  assert.equal(s.e.decision(deliveredLater.id)!.state, "asked", "escalates once escalateMs passes after wake delivery");

  const steered = s.e.ask(s.lead, { title: "Steered card?", question: "Mid-turn triage?", options: opts });
  s.e.setStatus(s.cos.threadId, "active");
  await s.run(STEER);
  assert.ok(s.nudges(s.cos.threadId).some((n) => n.text.includes(steered.id)));

  s.clock.t += ESCALATE - 1;
  s.e.tick();
  assert.equal(s.e.decision(steered.id)!.state, "open", "steered card gets full escalateMs from steer delivery");
  s.clock.t += 1;
  s.e.tick();
  assert.equal(s.e.decision(steered.id)!.state, "asked", "steered card escalates once escalateMs passes after steer delivery");
});

test("queued wake starts triage window only on dispatch, not when queued", async () => {
  const s = setup();
  s.delivery(async (_t, it) => (it.id.startsWith("wake:") ? { delivery: "queued", queuedMessageId: "q-cos-1" } : { delivery: "sent" }));
  const d = s.e.ask(s.lead, { title: "Queued card?", question: "Approve?", options: opts });
  await s.run(0);
  assert.equal(s.e.batch.wakeState("cos"), "queued");

  s.clock.t += ESCALATE + 60_000;
  s.e.tick();
  assert.equal(s.e.decision(d.id)!.state, "open", "queued wake has not been delivered yet");

  s.e.dispatched("q-cos-1");
  s.clock.t += ESCALATE - 1;
  s.e.tick();
  assert.equal(s.e.decision(d.id)!.state, "open", "1ms before window from dispatch");

  s.clock.t += 1;
  s.e.tick();
  assert.equal(s.e.decision(d.id)!.state, "asked", "escalates once escalateMs passes after dispatch");
});

test("low-tier mail to CoS is still batched and lead mail is unchanged", async () => {
  const s = setup();
  s.e.send(s.lead, "cos", "passive update", null, null, { severity: "INFO" });
  s.e.send(s.lead, "cos", "default mail", null, null);
  await s.run(0);
  await s.run(10_000);
  assert.equal(s.wakes(s.cos.threadId).length, 0, "low-tier mail to CoS stays batched");

  s.e.setStatus(s.cos.threadId, "active");
  s.e.send(s.lead, "cos", "non-decision action", null, null, { severity: "ACTION" });
  await s.run(STEER);
  assert.equal(s.nudges(s.cos.threadId).length, 0, "non-decision lead mail does not steer busy CoS");

  const leadDec = s.e.ask(s.worker, { title: "Worker Q?", question: "Ask lead?", options: opts });
  await s.run(0);
  assert.equal(s.wakes(s.lead.threadId).length, 0, "lead decision.new still waits for debounceMs");
  await s.run(2000);
  assert.equal(s.wakes(s.lead.threadId).length, 1);
  assert.ok(s.wakes(s.lead.threadId)[0]!.text.includes(leadDec.id));

  s.e.setStatus(s.lead.threadId, "active");
  s.e.send(s.other, s.lead.address, "peer lead mail", null, null, { severity: "ACTION" });
  await s.run(STEER);
  assert.equal(s.nudges(s.lead.threadId).length, 0, "peer lead mail still does not steer a busy lead");
});

test("wake delivery failure logs a single redacted line without bodies or secrets", async () => {
  const s = setup();
  s.delivery(async () => {
    throw new Error("RPC timeout\nAuthorization: Bearer fake-token-012345\n[orchestrator] Inbox wake abc. secret body text");
  });
  s.e.ask(s.lead, { title: "Card?", question: "Approve?", options: opts });
  await s.run(0);
  const line = s.logs.find((l) => l.startsWith("inbox wake failed for cos:"));
  assert.ok(line, "failure logged with message");
  assert.ok(!line.includes("\n"), "single line");
  assert.match(line, /RPC timeout/);
  assert.ok(!line.includes("fake-token-012345"), "secret redacted");
  assert.ok(!line.includes("secret body text"), "echoed digest body omitted");
});

test("a throwing steer clears nudged_at so the next flush re-steers the card", async () => {
  const s = setup();
  s.e.setStatus(s.cos.threadId, "active");
  const d = s.e.ask(s.lead, { title: "Retry steer?", question: "Approve?", options: opts });
  s.delivery(async (_t, it) => {
    if (it.id.startsWith("nudge:")) throw new Error("transient steer failure");
    return { delivery: "sent" };
  });
  await s.run(STEER);
  assert.equal(s.nudges(s.cos.threadId).length, 1);

  s.delivery(async () => ({ delivery: "sent" }));
  await s.run(1000);
  assert.equal(s.nudges(s.cos.threadId).length, 2, "cleared nudged_at lets the next flush re-steer the card");
  assert.ok(s.nudges(s.cos.threadId)[1]!.text.includes(d.id));
});

test("later real digest extends triage window past an earlier steer, and ack after a cursor-less digest moves due to ack + escalateMs", async () => {
  const s = setup();
  s.e.setStatus(s.cos.threadId, "active");
  const d = s.e.ask(s.lead, { title: "Steer then digest?", question: "Approve?", options: opts });
  await s.run(STEER);
  assert.equal(s.nudges(s.cos.threadId).length, 1);
  const steerAt = s.clock.t;
  assert.equal(Date.parse(s.e.decision(d.id)!.orchestrator.triage.due_at!), steerAt + ESCALATE);

  s.e.setStatus(s.cos.threadId, "idle");
  await s.run(60_000);
  const digestAt = s.clock.t;
  assert.equal(s.wakes(s.cos.threadId).length, 1, "real idle digest delivered after steer");
  assert.equal(Date.parse(s.e.decision(d.id)!.orchestrator.triage.due_at!), digestAt + ESCALATE, "later real digest extends the triage window");

  s.clock.t = steerAt + ESCALATE;
  s.e.tick();
  assert.equal(s.e.decision(d.id)!.state, "open", "does not expire on the earlier steer's window");
  s.clock.t = digestAt + ESCALATE;
  s.e.tick();
  assert.equal(s.e.decision(d.id)!.state, "asked", "expires once escalateMs passes after the real digest");

  const s2 = setup();
  const big = s2.e.send(s2.lead, "cos", "placeholder", null, null, { severity: "ACTION" });
  s2.db.prepare(`UPDATE items SET body = ? WHERE id = ?`).run("x".repeat(20_000), big.id);
  const afterBig = s2.e.ask(s2.lead, { title: "Behind huge mail?", question: "Approve?", options: opts });
  await s2.run(0);
  assert.equal(s2.wakes(s2.cos.threadId).length, 1);
  assert.ok(!/orch_ack\(through=/.test(s2.wakes(s2.cos.threadId)[0]!.text), "stubbed digest carries no cursor");
  assert.equal(s2.e.decision(afterBig.id)!.orchestrator.triage.delivered_at, null, "cursor-less stubbed digest did not deliver the card behind it");

  s2.clock.t += 60_000;
  const fullItem = s2.e.items(100).find((i) => i.id === big.id)!;
  const totalParts = Math.ceil(fullItem.body.length / 4096);
  for (let p = 1; p <= totalParts; p++) {
    s2.e.batch.readItem(s2.cos, fullItem, fullItem.body, fullItem.body, p);
  }
  const page = s2.e.batch.read(s2.cos);
  assert.ok(page.cursor);
  const ackAt = s2.clock.t;
  s2.e.batch.ack(s2.cos, page.cursor);
  assert.equal(Date.parse(s2.e.decision(afterBig.id)!.orchestrator.triage.due_at!), ackAt + ESCALATE, "ack after cursor-less digest moves due to ack + escalateMs");
});

test("card filed between queued wake and dispatch stays un-woken", async () => {
  const s = setup();
  s.delivery(async (_t, it) => (it.id.startsWith("wake:") ? { delivery: "queued", queuedMessageId: "q-cos-2" } : { delivery: "sent" }));
  const before = s.e.ask(s.lead, { title: "Before queue?", question: "Approve?", options: opts });
  await s.run(0);
  assert.equal(s.e.batch.wakeState("cos"), "queued");

  const after = s.e.ask(s.other, { title: "After queue?", question: "Approve?", options: opts });
  s.clock.t += 60_000;
  s.e.dispatched("q-cos-2");
  const dispatchAt = s.clock.t;

  assert.equal(Date.parse(s.e.decision(before.id)!.orchestrator.triage.due_at!), dispatchAt + ESCALATE, "card covered by queued wake starts window on dispatch");
  assert.equal(s.e.decision(after.id)!.orchestrator.triage.delivered_at, null, "card filed after queued wake stays un-woken");
  s.clock.t += ESCALATE;
  s.e.tick();
  assert.equal(s.e.decision(before.id)!.state, "asked");
  assert.equal(s.e.decision(after.id)!.state, "open", "un-woken card filed after queue does not expire on earlier wake's dispatch");
});

test("repeated failing CoS deliveries still reach dead state and trip wakeFailing", async () => {
  const s = setup();
  s.delivery(async () => {
    throw new Error("CoS unreachable");
  });
  s.e.ask(s.lead, { title: "Fail 1?", question: "Approve?", options: opts });
  await s.run(0);
  assert.equal(s.e.batch.wakeState("cos"), "uncertain");
  assert.equal(s.e.batch.wakes()[0]!.attempts, 1);

  const firstToken = s.e.batch.wakes()[0]!.token;
  s.e.ask(s.other, { title: "Fail 2?", question: "Approve?", options: opts });
  await s.run(0);
  assert.equal(s.e.batch.wakeState("cos"), "pending");
  assert.notEqual(s.e.batch.wakes()[0]!.token, firstToken);
  assert.equal(s.e.batch.wakes()[0]!.attempts, 0);

  s.e.ask(s.lead, { title: "Fail 3?", question: "Approve?", options: opts });
  await s.run(0);
  assert.equal(s.e.batch.wakes()[0]!.attempts, 0, "repeated new cards coalesce during the debounce");
  await s.run(2000);
  assert.equal(s.e.batch.wakes()[0]!.attempts, 1);
  await s.run(RESEND);
  assert.equal(s.e.batch.wakes()[0]!.attempts, 2, "the same mail still exhausts the retry budget");
  await s.run(RESEND);
  assert.equal(s.e.batch.wakeState("cos"), "dead", "wake transitions to dead after retryMs");
  assert.equal(s.e.batch.wakeFailing("cos", s.cos.threadId, s.clock.t), true, "stuck-inbox alarm sees failing wake");
});
