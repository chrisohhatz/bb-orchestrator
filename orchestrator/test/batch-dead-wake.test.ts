import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Engine, type DeliverResult } from "../core/engine.ts";
import type { Item } from "../core/model.ts";

function setup() {
  const db = new DatabaseSync(":memory:");
  const clock = { t: 100_000 };
  const sent: { threadId: string; text: string; item: Item }[] = [];
  const logs: string[] = [];
  let failFor = new Set<string>();
  let queue = false;
  const e = new Engine(
    db as never,
    {
      now: () => clock.t,
      deliver: async (threadId: string, text: string, item: Item): Promise<DeliverResult> => {
        if (failFor.has(threadId)) throw new Error("bb unreachable");
        sent.push({ threadId, text, item });
        return queue ? { delivery: "queued", queuedMessageId: `q-${sent.length}` } : { delivery: "sent" };
      },
      mirror: () => {},
      changed: () => {},
      log: (line) => logs.push(line),
    },
    { batchInbox: true, inboxDebounceMs: 2000, resendMs: 10_000 },
  );
  const cos = e.register("T-cos", "cos", null);
  const lead = e.register("T-lead", "lead", "demo");
  e.setStatus(cos.threadId, "idle");
  e.setStatus(lead.threadId, "idle");
  const run = async (n: number) => {
    for (let i = 0; i < n; i++) {
      clock.t += 11_000;
      await e.flush();
    }
  };
  const toCos = () => e.items().filter((i) => i.recipient === "cos" && i.sender === "orchestrator" && /inbox wake is dead/.test(i.body));
  return { db, e, clock, sent, logs, cos, lead, run, toCos, fail: (s: Set<string>) => (failFor = s), queued: () => (queue = true) };
}

test("a wake that fails until it dies is told to the CoS once, and that notice wakes the CoS", async () => {
  const s = setup();
  s.fail(new Set(["T-lead"]));
  s.e.send(s.cos, s.lead.address, "please review", null, null, { severity: "ACTION" });
  await s.run(6);
  assert.equal(s.e.batch.wakes().find((w) => w.recipient === "lead:demo")!.state, "dead");
  assert.equal(s.toCos().length, 1, "once, not on every flush");
  assert.match(s.toCos()[0]!.body, /lead:demo's inbox wake is dead.*orch_inbox\(retry_wake="lead:demo"\)/);
  assert.ok(s.sent.some((x) => x.threadId === "T-cos" && x.item.id.startsWith("wake:")), "the CoS is woken for it, not left to find it");
  assert.equal(s.e.batch.read(s.lead).count, 1, "the lead's mail is still unread");
});

test("a queued wake removed before it went is told to the CoS", async () => {
  const s = setup();
  s.queued();
  s.e.send(s.cos, s.lead.address, "please review", null, null, { severity: "ACTION" });
  await s.run(2);
  const wake = s.e.batch.wakes().find((w) => w.recipient === "lead:demo")!;
  assert.equal(wake.state, "queued");
  s.e.cancelled(wake.queued_id!);
  assert.equal(s.toCos().length, 1);
  assert.match(s.toCos()[0]!.body, /queued wake cancelled/);
});

test("an idle inline digest resurfaces urgent mail once and escapes dead-wake notices", async () => {
  for (const end of ["idle", "error"] as const) {
    const s = setup();
    const worker = s.e.register("T-w", "thread", "demo", s.lead.threadId);
    s.e.setStatus(worker.threadId, "idle");
    const mail = s.e.send(s.lead, worker.address, "handle this", null, null, { severity: "ACTION" });
    await s.run(2);
    assert.match(s.sent.find(({ threadId }) => threadId === worker.threadId)?.text ?? "", new RegExp(mail.id));
    s.e.setStatus(worker.threadId, "active");
    s.e.setStatus(worker.threadId, end);
    await s.run(5);
    assert.equal(s.sent.filter((x) => x.threadId === worker.threadId && x.text.includes(mail.id)).length, 2,
      `urgent mail comes back once when the inline turn ends ${end}`);
    assert.equal(s.toCos().length, end === "idle" ? 0 : 1, `turn ended ${end}`);
    assert.equal(s.e.batch.readAt(mail.id), null, "no cursor ack");
    if (end === "idle") {
      s.e.setStatus(worker.threadId, "active");
      assert.match(s.e.batch.read(worker).text, new RegExp(mail.id));
      s.e.setStatus(worker.threadId, "idle");
      await s.run(5);
      assert.equal(s.sent.filter((x) => x.threadId === worker.threadId && x.text.includes(mail.id)).length, 2);
      assert.equal(s.toCos().length, 0);
    }
  }
});

for (const end of ["idle", "error", "restart", "acknowledged", "queued"] as const) {
  test(`an explicit urgent read followed by ${end} resurfaces only when unacked`, async () => {
    const s = setup();
    const mail = s.e.send(s.cos, s.lead.address, "urgent review", null, null, { severity: "ACTION" });
    const wakes = () => s.sent.filter((x) => x.threadId === s.lead.threadId && x.text.includes(mail.id));
    await s.run(2);
    assert.equal(wakes().length, 1);
    s.e.setStatus(s.lead.threadId, "active");
    assert.match(s.e.batch.read(s.lead).text, new RegExp(mail.id));
    if (end === "acknowledged") s.e.ack(s.lead, mail.id, "done", "reviewed");
    if (end === "queued") s.queued();
    if (end === "restart") {
      s.e.setStatus(s.lead.threadId, "stopped");
      await s.run(4);
      assert.equal(wakes().length, 1, "the wake waits for Start");
      s.e.setStatus(s.lead.threadId, "active");
    }
    s.e.setStatus(s.lead.threadId, end === "error" ? "error" : "idle");
    await s.run(5);
    const expected = end === "acknowledged" ? 1 : 2;
    assert.equal(wakes().length, expected, `urgent wake count after ${end}`);
    if (end === "queued") {
      const wake = s.e.batch.wakes().find((w) => w.recipient === s.lead.address)!;
      assert.equal(wake.state, "queued");
      s.e.dispatched(wake.queued_id!);
    }
    if (end !== "acknowledged") {
      s.e.setStatus(s.lead.threadId, "active");
      assert.match(s.e.batch.read(s.lead).text, new RegExp(mail.id));
      s.e.setStatus(s.lead.threadId, "idle");
    }
    await s.run(5);
    assert.equal(wakes().length, expected, "no repeated resurfacing after the second turn");
    assert.equal(s.toCos().length, 0);
    if (end === "idle" || end === "acknowledged") {
      const fresh = s.e.send(s.cos, s.lead.address, "new urgent review", null, null, { severity: "ACTION" });
      const freshWakes = () => s.sent.filter((x) => x.threadId === s.lead.threadId && x.text.includes(fresh.id));
      for (let i = 0; i < 14 && freshWakes().length === 0; i++) await s.run(1);
      assert.equal(freshWakes().length, 1, "new urgent mail wakes independently");
      if (end === "acknowledged") assert.equal(wakes().length, 1, "acknowledged mail stays out of the new digest");
      s.e.setStatus(s.lead.threadId, "active");
      assert.match(s.e.batch.read(s.lead).text, new RegExp(fresh.id));
      s.e.setStatus(s.lead.threadId, "idle");
      await s.run(5);
      assert.equal(freshWakes().length, 2, "the previously unseen item gets its own read-based resurfacing");
      await s.run(5);
      assert.equal(freshWakes().length, 2);
    }
  });
}

test("a read low-urgency item stays silent when its turn ends", async () => {
  const s = setup();
  const mail = s.e.send(s.cos, s.lead.address, "low urgency", null, null, { severity: "INFO" });
  const wakes = () => s.sent.filter((x) => x.threadId === s.lead.threadId && x.text.includes(mail.id));
  s.clock.t += 60 * 60_000;
  await s.run(1);
  assert.equal(wakes().length, 1);
  s.e.setStatus(s.lead.threadId, "active");
  assert.match(s.e.batch.read(s.lead).text, new RegExp(mail.id));
  s.e.setStatus(s.lead.threadId, "idle");
  await s.run(5);
  assert.equal(wakes().length, 1);
});

test("a replacement holder never inherits the old holder's dead wake: its own mail wakes it", async () => {
  const s = setup();
  s.fail(new Set(["T-lead"]));
  s.e.send(s.cos, s.lead.address, "please review", null, null, { severity: "ACTION" });
  await s.run(6);
  assert.equal(s.e.batch.wakes().find((w) => w.recipient === "lead:demo")!.state, "dead");
  s.e.setStatus(s.lead.threadId, "archived");
  const next = s.e.registerStarted("T-lead2", "lead", "demo");
  s.e.setStatus(next.threadId, "idle");
  assert.equal(s.e.batch.wakes().find((w) => w.recipient === "lead:demo"), undefined);
  await s.run(2);
  assert.ok(s.sent.some((x) => x.threadId === "T-lead2" && x.item.id.startsWith("wake:")), "the new lead is woken for the mail it took over");
  assert.equal(s.e.batch.read(next).count, 1);
});

for (const [state, attempts, acknowledged] of [
  ["sent", 2, false], ["sending", 2, false], ["uncertain", 2, false], ["dead", 2, false], ["sending", 1, true],
] as const) {
  const oldWake = acknowledged ? "a sending wake whose covered mail was acknowledged" : `an exhausted ${state} wake`;
  test(`fresh high mail replaces ${oldWake} for the same worker`, async () => {
    const s = setup();
    const worker = s.e.register("T-pr-zero-54", "thread", "demo", s.lead.threadId, null, 54);
    s.e.setStatus(worker.threadId, "idle");
    s.e.send(s.lead, worker.address, "earlier mail", null, null, { severity: "ACTION" });
    await s.e.flush();
    const wake = () => s.e.batch.wakes().find((w) => w.recipient === worker.address)!;
    const old = wake();
    s.db.prepare("UPDATE inbox_wakes SET state=?, attempts=?, last_at=?, note=? WHERE recipient=?")
      .run(state, attempts, s.clock.t, state === "dead" ? "thread errors when woken" : null, worker.address);
    if (acknowledged) {
      s.e.batch.ack(worker, s.e.batch.read(worker).cursor!);
      assert.equal(wake().state, "sending");
      s.e.setStatus(worker.threadId, "active");
    }
    if (state === "dead") s.e.setStatus(worker.threadId, "error");
    s.clock.t += 11_000;
    if (acknowledged) s.e.setStatus(worker.threadId, "idle");
    s.e.send(s.lead, worker.address, "new needs-reply mail", null, null, { severity: "ACTION", needsReply: true });
    await s.e.flush();
    assert.notEqual(wake().token, old.token, "new mail gets a fresh token");
    assert.ok(wake().through_seq > old.through_seq);
    s.clock.t += 2000;
    await s.e.flush();
    const sends = s.sent.filter((x) => x.threadId === worker.threadId);
    assert.equal(sends.length, 1);
    assert.match(sends[0]!.text, /new needs-reply mail/);
    assert.equal(wake().attempts, 1, "first send uses a clean attempt budget");
    assert.equal(s.toCos().length, 0);
    assert.ok(!s.logs.some((line) => line.includes(`inbox wake dead for ${worker.address}`)));
  });
}

test("mail to an archived worker closes with an audit reason and a sender notice", async () => {
  const s = setup();
  const worker = s.e.register("T-w", "thread", "demo", "T-lead");
  const m = s.e.send(s.lead, worker.address, "do the thing", null, null, { severity: "ACTION" });
  const second = s.e.send(s.lead, worker.address, "one more thing", null, null, { severity: "ACTION" });
  const other = s.e["put"]({ recipient: worker.address, sender: s.cos.address, kind: "notice", body: "from the CoS", needsAck: true });
  s.e.setStatus(worker.threadId, "archived");
  s.e.tick();
  s.e.tick();
  const items = s.e.items();
  for (const mail of [m, second, other]) {
    const closed = items.find((item) => item.id === mail.id);
    assert.equal(closed?.state, "closed");
    assert.match(closed?.note ?? "", /archived/);
    const receipt = items.find((item) => item.recipient === mail.sender && item.kind === "notice" && item.body.includes(mail.id));
    assert.ok(receipt);
    assert.ok(!receipt.body.includes(mail.body), "the sender notice omits the archived mail's text");
  }
  for (const [sender, mail] of [[s.lead, m], [s.cos, other]] as const) {
    const notices = items.filter((i) => i.recipient === sender.address && i.body.includes(mail.id));
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.body, /archived/);
    assert.doesNotMatch(notices[0]!.body, /\n/);
  }
  assert.equal(s.e.batch.wakes().some((wake) => wake.recipient === worker.address), false);
  assert.equal(s.toCos().length, 0);
});

test("when the CoS's own wake dies, the owner's Needs you gets it", async () => {
  const s = setup();
  s.fail(new Set(["T-cos"]));
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  await s.run(6);
  assert.equal(s.e.batch.wakes().find((w) => w.recipient === "cos")!.state, "dead");
  assert.equal(s.toCos().length, 0, "not into the inbox that can't be woken");
  assert.ok(s.e.needsYou().cards.some((c) => c.request_key?.startsWith("inbox-stuck:")));
});

test("a dead letter from before batching was switched on is not backfilled into the next holder's unread", async () => {
  const db = new DatabaseSync(":memory:");
  const ports = { now: () => 100_000, deliver: async (): Promise<DeliverResult> => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} };
  let e = new Engine(db as never, ports, { batchInbox: false });
  const cos = e.register("T-cos", "cos", null);
  const lead = e.register("T-lead", "lead", "demo");
  const m = e.send(cos, lead.address, "please review", null, null, { severity: "ACTION" });
  e.retire(lead.threadId);
  assert.equal(e.items().find((i) => i.id === m.id)!.state, "dead");
  e = new Engine(db as never, ports, { batchInbox: true }); // the owner switches batching on: the backfill runs
  const next = e.registerStarted("T-lead2", "lead", "demo");
  assert.equal(e.batch.read(next).count, 0, "the dead letter is the CoS's to handle, not the new holder's mail");
  e.resend(m.id, cos.address);
  assert.equal(e.batch.read(next).count, 1, "once the CoS resends it, it is unread again");
});

test("a re-routed dead letter keeps its own policy: an INFO with a deadline doesn't wake its new recipient early", async () => {
  const s = setup();
  const worker = s.e.register("T-w", "thread", "demo", "T-lead");
  const m = s.e.send(s.lead, worker.address, "fyi, due tomorrow", null, null, { severity: "INFO", needsReply: false, dueAt: s.clock.t + 100_000 });
  s.db.prepare("UPDATE items SET state = 'dead' WHERE id = ?").run(m.id);
  s.e.setStatus(worker.threadId, "archived");
  assert.equal(s.e.items().find((i) => i.id === m.id)!.state, "dead");
  s.e.reroute(s.cos, m.id, s.lead.address, "worker gone");
  for (let i = 0; i < 3; i++) {
    s.clock.t += 3000;
    await s.e.flush();
  }
  assert.equal(s.sent.filter((x) => x.threadId === "T-lead" && x.item.id.startsWith("wake:")).length, 0, "not before its deadline");
  assert.equal(s.e.batch.read(s.lead).count, 1, "but it is unread for the lead");
});

test("a thread that can't call orch tools gets its digest marked read on delivery, told how to answer, and its wake never dies", async () => {
  const db = new DatabaseSync(":memory:");
  const clock = { t: 100_000 };
  const sent: { threadId: string; text: string }[] = [];
  const e = new Engine(
    db as never,
    {
      now: () => clock.t,
      deliver: async (threadId: string, text: string): Promise<DeliverResult> => (sent.push({ threadId, text }), { delivery: "sent" }),
      mirror: () => {},
      changed: () => {},
      log: () => {},
      ackForThem: (threadId: string) => (threadId === "T-ember" ? "Answer your lead with: bb thread tell T-lead '<message>'." : null),
    },
    { batchInbox: true, inboxDebounceMs: 2000, resendMs: 10_000 },
  );
  const lead = e.register("T-lead", "lead", "demo");
  const ember = e.register("T-ember", "thread", "demo", "T-lead", null, 1);
  const codex = e.register("T-codex", "thread", "demo", "T-lead", null, 2);
  for (const a of [lead, ember, codex]) e.setStatus(a.threadId, "idle");
  e.send(lead, ember.address, "rebase onto dev and rerun the proof", null, null, { severity: "ACTION" });
  e.send(lead, codex.address, "rebase onto dev and rerun the proof", null, null, { severity: "ACTION" });
  for (let i = 0; i < 6; i++) {
    clock.t += 11_000;
    await e.flush();
  }
  const toEmber = sent.filter((x) => x.threadId === "T-ember");
  assert.equal(toEmber.length, 1, "one wake, not a resend loop");
  assert.match(toEmber[0]!.text, /rebase onto dev and rerun the proof/);
  assert.match(toEmber[0]!.text, /bb thread tell T-lead/);
  assert.doesNotMatch(toEmber[0]!.text, /orch_ack with its cursor/);
  assert.equal(e.batch.read(ember).count, 0, "marked read on delivery");
  assert.notEqual(e.batch.wakes().find((w) => w.recipient === ember.address)?.state, "dead");
  assert.equal(e.batch.read(codex).count, 1, "a thread with orch tools still acks for itself");
});
