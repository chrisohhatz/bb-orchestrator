import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Engine, type DeliverResult } from "../core/engine.ts";
import { ALWAYS_HIGH_KINDS, DEFAULT_LOW_WINDOW_MINUTES } from "../core/wake-rules.ts";
import type { Agent, Item } from "../core/model.ts";

const T0 = Date.parse("2026-12-01T10:00:00Z");
const DEBOUNCE = 2000;

function setup(opts: { gapMs?: number } = {}) {
  const clock = { t: T0 };
  const sent: { threadId: string; text: string; item: Item; at: number }[] = [];
  const db = new DatabaseSync(":memory:");
  const e = new Engine(
    db as never,
    {
      now: () => clock.t,
      deliver: async (threadId: string, text: string, item: Item): Promise<DeliverResult> => {
        sent.push({ threadId, text, item, at: clock.t });
        return { delivery: "sent" };
      },
      mirror: () => {},
      changed: () => {},
      log: () => {},
    },
    { owner: "Robin", batchInbox: true, inboxDebounceMs: DEBOUNCE, resendMs: 600_000, inboxGapMs: opts.gapMs ?? 0 },
  );
  const cos = e.register("T-cos", "cos", null);
  const steward = e.register("T-steward", "steward", null);
  const lead = e.register("T-lead", "lead", "kite");
  const otherLead = e.register("T-lead2", "lead", "wren");
  const worker = e.register("T-w1", "thread", "kite", "T-lead");
  for (const a of [cos, steward, lead, otherLead, worker]) e.setStatus(a.threadId, "idle");

  const step = async (ms = DEBOUNCE) => {
    await e.flush();
    clock.t += ms;
    await e.flush();
  };
  const wakesOf = (a: Agent) => sent.filter((x) => x.threadId === a.threadId && x.item.id.startsWith("wake:"));
  const cursorOf = (text: string) => text.match(/through="([0-9a-f]{64})"/)?.[1] ?? null;
  const ackLatest = (a: Agent) => {
    const w = wakesOf(a).at(-1);
    const c = w ? cursorOf(w.text) : e.batch.read(a).cursor;
    assert.ok(c, `expected cursor for ${a.address}`);
    return e.batch.ack(a, c);
  };
  return { db, e, clock, sent, cos, steward, lead, otherLead, worker, step, wakesOf, cursorOf, ackLatest };
}

test("every always-high kind wakes at once and cannot be lowered by rules", async () => {
  const s = setup();
  for (const k of ALWAYS_HIGH_KINDS) {
    assert.throws(() => s.e.setWakeRuleTier(k.id, "low"), /always high/);
    assert.throws(() => s.e.proposeWakeRuleChange(k.id, "low", "try lowering", "cos"), /always high/);
  }

  // 1. Thread question (decision.new) -> lead
  const d1 = s.e.ask(s.worker, { title: "Use v2?", question: "Use v2?", options: [{ label: "Yes" }, { label: "No" }] });
  await s.step();
  assert.equal(s.wakesOf(s.lead).length, 1, "thread question wakes lead");
  assert.match(s.wakesOf(s.lead)[0]!.text, /Use v2\?/);
  s.ackLatest(s.lead);

  // 2. Forwarded decision (decision.new) -> CoS
  s.e.forward(s.lead, d1.id, null);
  await s.step();
  assert.equal(s.wakesOf(s.cos).length, 1, "forwarded decision wakes CoS");
  s.ackLatest(s.cos);

  // 3. Decision answer -> lead
  s.e.triageAskPerson(s.cos, d1.id, { question: "Use v2?", options: [{ label: "Yes" }, { label: "No" }], allowText: true });
  s.e.personAnswer(d1.id, s.e.decision(d1.id)!.rev, "1", null, "desktop");
  await s.step();
  assert.equal(s.wakesOf(s.lead).length, 2, "decision answer wakes lead");
  s.ackLatest(s.lead);
  assert.equal(s.wakesOf(s.cos).length, 2, "the owner's decision-answer copy wakes CoS");
  const answerCopy = s.wakesOf(s.cos)[1]!;
  assert.match(answerCopy.text, /Robin answered.*option 1 "Yes"/);

  // 4. Decision relay (orch_send with ref=d-..., even without severity) -> thread
  s.e.send(s.lead, s.worker.address, "Owner said yes.", null, d1.id);
  await s.step();
  assert.equal(s.wakesOf(s.worker).length, 1, "decision relay wakes thread even without explicit severity");
  s.ackLatest(s.worker);
  assert.equal(s.wakesOf(s.cos).length, 2);

  // 5. Owner direct message -> lead
  s.e.ownerMessage("kite", "Pause the migration.");
  await s.step();
  assert.equal(s.wakesOf(s.lead).length, 3, "owner direct message wakes lead");
  assert.match(s.wakesOf(s.lead).at(-1)!.text, /Pause the migration/);
  s.ackLatest(s.lead);
  assert.equal(s.wakesOf(s.cos).length, 3, "the new owner-message copy wakes CoS while the answer copy remains unread");
  const directCopy = s.wakesOf(s.cos)[2]!;
  assert.notEqual(directCopy.item.id, answerCopy.item.id);
  assert.match(directCopy.text, /copy of Robin's direct message.*Pause the migration/);

  // 6. Owner message to CoS -> CoS
  s.e.ownerCosMessage("What is the status?");
  await s.step();
  assert.equal(s.wakesOf(s.cos).length, 4, "owner.cos wakes CoS while the earlier copies remain unread");
  const ownerWake = s.wakesOf(s.cos)[3]!;
  assert.notEqual(ownerWake.item.id, directCopy.item.id);
  assert.match(ownerWake.text, /What is the status\?/);
  s.ackLatest(s.cos);

  // 7. Deliverable approved, changes, and next steps -> lead
  const proof = [{ kind: "link" as const, caption: "run", url: "https://example.com/1" }];
  const del1 = s.e.deliver(s.lead, { title: "Ship A", summary: "Ready", proof }, { roots: [] });
  s.e.personApprove(del1.id, del1.rev, "Looks good");
  await s.step();
  assert.equal(s.wakesOf(s.lead).length, 4, "deliverable.approved wakes lead");
  s.ackLatest(s.lead);

  const del2 = s.e.deliver(s.lead, { title: "Ship B", summary: "Ready", proof }, { roots: [] });
  s.e.personRequestChanges(del2.id, del2.rev, "Fix heading");
  await s.step();
  assert.equal(s.wakesOf(s.lead).length, 5, "deliverable.changes wakes lead");
  s.ackLatest(s.lead);

  const del3 = s.e.deliver(s.lead, { title: "Ship C", summary: "Ready", proof }, { roots: [] });
  s.e.personApprove(del3.id, del3.rev, null, "Merge it now");
  await s.step();
  assert.equal(s.wakesOf(s.lead).length, 6, "deliverable.next wakes lead");
  s.ackLatest(s.lead);

  // 8. needs_reply=true even with INFO
  s.e.send(s.cos, s.lead.address, "Please confirm", null, null, { severity: "INFO", needsReply: true });
  await s.step();
  assert.equal(s.wakesOf(s.lead).length, 7, "needs_reply wakes lead immediately");
  s.ackLatest(s.lead);

  // 9. due_at wakes at deadline
  const dueAt = s.clock.t + 15_000;
  s.e.send(s.cos, s.lead.address, "Deadline item", null, null, { severity: "INFO", dueAt });
  await s.step(10_000);
  assert.equal(s.wakesOf(s.lead).length, 7, "does not wake before due_at");
  s.clock.t = dueAt;
  await s.step();
  assert.equal(s.wakesOf(s.lead).length, 8, "wakes at due_at");
  s.ackLatest(s.lead);

  // 10. Failure/stuck alert and Steward alarm
  s.e.alarm("warn", { disk: 92 }, "Disk at 92%");
  await s.step();
  assert.equal(s.wakesOf(s.steward).length, 1, "alarm wakes steward");
  s.ackLatest(s.steward);

  s.e.notifySupervisor(s.worker, "failed: crash", true);
  await s.step();
  assert.equal(s.wakesOf(s.lead).length, 9, "failure notice wakes lead");
  s.ackLatest(s.lead);

  // 11. Thread report
  s.e.report(s.worker, "Done", "All green", null);
  await s.step();
  assert.equal(s.wakesOf(s.lead).length, 10, "thread report wakes lead");
});

test("orch_send with no severity is low and waits for the window; explicit ACTION wakes immediately", async () => {
  const s = setup();
  assert.equal(s.e.wakeRules().lowWindowMinutes, DEFAULT_LOW_WINDOW_MINUTES);

  const low = s.e.send(s.worker, s.lead.address, "Progress note with lots of detail ".repeat(10), null);
  await s.step(60_000);
  assert.equal(s.wakesOf(s.lead).length, 0, "default orch_send is low and does not wake at 1 min");
  assert.equal(s.e.nextWakeAt(), low.createdAt + DEFAULT_LOW_WINDOW_MINUTES * 60_000, "timer is armed for the 60-minute window");

  // Explicit ACTION wakes at once and carries the low item as one line.
  const high = s.e.send(s.cos, s.lead.address, "Urgent request that must stay intact in full", null, null, { severity: "ACTION" });
  await s.step();
  assert.equal(s.wakesOf(s.lead).length, 1, "explicit ACTION upgrades the pending low wake immediately");
  const digest = s.wakesOf(s.lead)[0]!.text;
  assert.ok(digest.includes(high.body), "high item is never shortened");
  assert.ok(digest.includes(low.id) && digest.includes(`orch_inbox(id="${low.id}")`), "low item is one line with on-demand id");
  assert.ok(!digest.includes(low.body), "low item body is not dumped in full into the digest");
  assert.ok(s.e.readItem(s.lead, low.id).includes(low.body), "full low item text is readable by id");
  assert.equal(s.e.ack(s.lead, low.id, "done", "noted"), `${low.id} closed: done`);
});

test("a low item is delivered by the end of its window even if nothing else ever arrives", async () => {
  const s = setup();
  s.e.setWakeWindowMinutes(10);
  const low = s.e.send(s.worker, s.lead.address, "Standalone low note", null);
  await s.e.flush();
  s.clock.t += 9 * 60_000;
  await s.e.flush();
  assert.equal(s.wakesOf(s.lead).length, 0, "waits before window ends");
  s.clock.t += 60_000;
  await s.e.flush();
  assert.equal(s.wakesOf(s.lead).length, 1, "delivers when window expires even with no other mail");
  assert.ok(s.wakesOf(s.lead)[0]!.text.includes(low.id));
  assert.equal(s.ackLatest(s.lead), 1);
  assert.equal(s.e.batch.read(s.lead).count, 0);
});

test("a low-window wake never delays a subsequent high item through lead gapMs", async () => {
  const s = setup({ gapMs: 120_000 });
  s.e.setWakeWindowMinutes(5);
  s.e.send(s.worker, s.lead.address, "Low status note", null);
  await s.e.flush();
  s.clock.t += 5 * 60_000;
  await s.e.flush();
  assert.equal(s.wakesOf(s.lead).length, 1);
  s.ackLatest(s.lead);

  // 10 seconds later (well inside 120s gapMs), a high item arrives: it must wake after debounce (2s), not wait 110s.
  s.clock.t += 10_000;
  const highAt = s.clock.t;
  s.e.send(s.cos, s.lead.address, "High item right after low batch", null, null, { severity: "ACTION" });
  await s.step(DEBOUNCE);
  assert.equal(s.wakesOf(s.lead).length, 2, "high item wakes immediately after debounce");
  assert.equal(s.wakesOf(s.lead)[1]!.at - highAt, DEBOUNCE);
});

test("ack notices with no note fold into one line and superseded passive notices drop from the digest", async () => {
  const s = setup();
  // Insert three no-note ack notices directly via notify/put path (simulating receipts with no note)
  const insertNoNoteAck = (id: string, ref: string, body: string) => {
    s.db.prepare(`INSERT INTO items(id,recipient,sender,kind,ref,body,send_key,needs_ack,state,attempts,queued_message_id,created_at) VALUES(?,?,?,?,?,?,?,?, 'pending', 0, NULL, ?)`).run(
      id, s.lead.address, s.worker.address, "notice", ref, body, `acknote:${ref}`, 0, s.clock.t,
    );
    s.e.batch.sync();
  };
  insertNoNoteAck("i-0101", "i-aaa", `${s.worker.address} acked your message i-aaa: done`);
  insertNoNoteAck("i-0102", "i-bbb", `${s.worker.address} acked your message i-bbb: done`);
  insertNoNoteAck("i-0103", "i-ccc", `${s.worker.address} acked your message i-ccc: done`);

  // Two turn-end notices for the same thread, then a report from that thread superseding both
  s.e.notifySupervisor(s.worker, `finished a turn. Last words: "step 1"`);
  s.e.notifySupervisor(s.worker, `finished a turn. Last words: "step 2"`);
  s.e.report(s.worker, "Final report", "Everything done", null);

  await s.step();
  const w = s.wakesOf(s.lead)[0]!;
  assert.ok(w, "report wakes lead");
  assert.match(w.text, /\[ack notices\] 3 acks/, "no-note ack notices fold into one digest line");
  assert.doesNotMatch(w.text, /step 1|step 2/, "superseded turn-end notices are dropped from digest");
  assert.match(w.text, /Final report/, "report stays in full");

  // Every dropped/folded item is still readable by id and covered by the cursor ack.
  assert.match(s.e.readItem(s.lead, "i-0101"), /acked your message i-aaa/);
  assert.equal(s.ackLatest(s.lead), 6, "cursor ack closes all 6 unread items cleanly");
  assert.equal(s.e.batch.read(s.lead).count, 0);
});

test("wake rule changes and CoS proposals persist with history", () => {
  const s = setup();
  const p = s.e.proposeWakeRuleChange("turn_end", "high", "Watch turns closely during release", "cos");
  assert.equal(p.state, "open");
  assert.equal(s.e.wakeRuleProposals().length, 1);

  const applied = s.e.decideWakeRuleProposal(p.id, "apply", "person");
  assert.equal(applied.proposal.state, "applied");
  assert.equal(applied.rules.tiers.turn_end, "high");

  const p2 = s.e.proposeWakeRuleChange("low_window_minutes", "15", "Tighter batching", "cos");
  const dismissed = s.e.decideWakeRuleProposal(p2.id, "dismiss", "person");
  assert.equal(dismissed.proposal.state, "dismissed");
  assert.equal(dismissed.rules.lowWindowMinutes, 60);

  s.e.setWakeWindowMinutes(45, "person");
  assert.equal(s.e.wakeRules().lowWindowMinutes, 45);

  const hist = s.e.wakeRuleHistory(10);
  assert.ok(hist.length >= 5);
  assert.equal(hist[0]!.action, "set_window");
});

test("fix 1: engine needs_ack messages (PR waits, owner-action recheck, sync backfill) wake immediately and agree across digest and orch_inbox", async () => {
  const s = setup();
  // PR wait completion via checkWaits writes a needs_ack message from "orchestrator" with no explicit policy
  s.e.watchAdd(s.cos, { to: s.lead.address, pr: "https://github.com/example-org/demo/pull/12", when: "green", note: "merge when green" });
  s.e.waitPrSeen({
    outcome: "available",
    pullRequest: { url: "https://github.com/example-org/demo/pull/12", number: 12, state: "open", attention: "none", checks: { state: "passing" }, review: { state: "approved" }, mergeability: { mergeable: "MERGEABLE", state: "clean" } },
  } as never);
  await s.step(2000);
  const wakes = s.wakesOf(s.lead);
  assert.equal(wakes.length, 1, "PR wait completion must wake the lead immediately");
  assert.match(wakes[0]!.text, /message from orchestrator; ref=w-[a-f0-9]+; ACTION; outcome\nPR #12 is green/, "PR wait digest keeps full high-urgency text");
  assert.match(s.e.inbox(s.lead).text, /Carry it out now, then ack this/, "orch_inbox agrees and keeps full high-urgency text");
  assert.equal(s.ackLatest(s.lead), 2);

  // Even if the owner lowers message_action, engine needs_ack messages still wake immediately
  s.e.setWakeRuleTier("message_action", "low", "person");
  s.e.watchAdd(s.cos, { to: s.lead.address, pr: "https://github.com/example-org/demo/pull/13", when: "merged", note: "deploy after merge" });
  s.e.waitPrSeen({
    outcome: "available",
    pullRequest: { url: "https://github.com/example-org/demo/pull/13", number: 13, state: "merged", attention: "none", checks: { state: "passing" }, review: { state: "approved" }, mergeability: { mergeable: "MERGEABLE", state: "clean" } },
  } as never);
  await s.step(2000);
  assert.equal(s.wakesOf(s.lead).length, 2, "engine needs_ack message still wakes immediately");
  s.ackLatest(s.lead);

  // sync() backfill of an engine needs_ack message classifies via the same classifier and wakes immediately
  s.db.prepare(`INSERT INTO items(id,recipient,sender,kind,ref,body,send_key,needs_ack,state,attempts,queued_message_id,created_at) VALUES('i-feed01',?,'orchestrator','message','w-backfill','Backfilled wait action. Carry it out now, then ack this.',NULL,1,'pending',0,NULL,?)`).run(s.lead.address, s.clock.t);
  s.e.batch.sync();
  await s.step(2000);
  assert.equal(s.wakesOf(s.lead).length, 3, "sync()-backfilled engine needs_ack message wakes immediately");
  assert.match(s.wakesOf(s.lead)[2]!.text, /Backfilled wait action/);
});

test("fix 3: needs_reply with INFO severity and future due_at still wakes immediately", async () => {
  const s = setup();
  const futureDue = s.clock.t + 60 * 60_000;
  s.e.send(s.cos, s.lead.address, "Please reply before tomorrow's deadline", null, null, {
    severity: "INFO",
    needsReply: true,
    dueAt: futureDue,
  });
  await s.step(2000);
  assert.equal(s.wakesOf(s.lead).length, 1, "needs_reply with future due_at must wake at once, not wait for due_at");
  assert.match(s.wakesOf(s.lead)[0]!.text, /Please reply before tomorrow's deadline/);
});

test("fix 4: nextDue low-window query uses index without temp b-tree or full scan", () => {
  const s = setup();
  s.e.send(s.worker, s.lead.address, "Low passive note", null);
  const plans: string[] = [];
  const origPrepare = s.db.prepare.bind(s.db);
  s.db.prepare = ((sql: string) => {
    if (/FROM inbox_entries/i.test(sql) && /arrived_at/i.test(sql)) {
      const p = (origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(" | ");
      plans.push(p);
    }
    return origPrepare(sql);
  }) as typeof s.db.prepare;

  const due = s.e.batch.nextDue(s.clock.t);
  s.db.prepare = origPrepare;
  assert.ok(due !== null && due > s.clock.t, "nextDue finds low window expiry");
  assert.ok(plans.length > 0, "low-window query was executed");
  for (const p of plans) {
    assert.doesNotMatch(p, /TEMP B-TREE/i, `query plan must not build a temp b-tree: ${p}`);
    assert.match(p, /USING (COVERING )?INDEX/i, `query plan must use an index: ${p}`);
  }
});

test("fix 5: rule changes resolve tier dynamically from wake_kind with zero bulk rewrite of inbox_entries and never downgrade a pending high wake", async () => {
  const s = setup();
  // Create a low default message first
  const lowMsg = s.e.send(s.worker, s.lead.address, "Default passive message", null);
  await s.step(2000);
  assert.equal(s.wakesOf(s.lead).length, 0, "starts low and waits");

  // Trace SQL writes during setWakeRuleTier: must not UPDATE inbox_entries
  let rewroteEntries = 0;
  const origPrepare = s.db.prepare.bind(s.db);
  s.db.prepare = ((sql: string) => {
    if (/UPDATE\s+inbox_entries/i.test(sql)) rewroteEntries++;
    return origPrepare(sql);
  }) as typeof s.db.prepare;

  s.e.setWakeRuleTier("message_default", "high", "person");
  s.db.prepare = origPrepare;
  assert.equal(rewroteEntries, 0, "refreshRules must not bulk-rewrite inbox_entries");

  // Existing unread message_default entry now resolves as high and wakes immediately!
  await s.step(2000);
  assert.equal(s.wakesOf(s.lead).length, 1, "existing unread entry reflects new rule tier dynamically");
  assert.match(s.wakesOf(s.lead)[0]!.text, new RegExp(lowMsg.id));
  s.ackLatest(s.lead);

  // Pending high wake must not be downgraded to low and fired early when rule changes to low
  s.e.send(s.worker, s.lead.address, "Explicit action", null, null, { severity: "ACTION" });
  await s.e.flush(); // creates pending high wake due at t + 2000
  s.e.setWakeRuleTier("message_action", "low", "person");
  await s.e.flush(); // still at t (before debounce)
  assert.equal(s.wakesOf(s.lead).length, 1, "demoting a rule must not downgrade a pending high wake and fire it immediately");
});

test("fix 6: status_echo superseding keys on sender+ref+send_key, never collapsing distinct PR wait notices that share a 40-char prefix", async () => {
  const s = setup();
  const insertStatus = (id: string, ref: string, sendKey: string | null, body: string) => {
    s.db.prepare(`INSERT INTO items(id,recipient,sender,kind,ref,body,send_key,needs_ack,state,attempts,queued_message_id,created_at) VALUES(?,?,?,?,?,?,?,0,'pending',0,NULL,?)`).run(
      id, s.lead.address, "orchestrator", "notice", ref, body, sendKey, s.clock.t,
    );
    s.e.batch.sync();
  };
  insertStatus("i-0201", "w-pr101", "wait-nudge:w-pr101:1", "Still waiting (2h 0m 0s ago): https://github.com/example-org/demo/pull/101 — Chase it.");
  insertStatus("i-0202", "w-pr102", "wait-nudge:w-pr102:1", "Still waiting (2h 0m 0s ago): https://github.com/example-org/demo/pull/102 — Chase it.");
  const pageBefore = s.e.batch.read(s.lead);
  assert.match(pageBefore.text, /i-0201/, "first PR wait notice must NOT be dropped by a distinct PR wait sharing a 40-char prefix");
  assert.match(pageBefore.text, /i-0202/, "second PR wait notice must be shown");
  // Repeated notice for the SAME PR wait (same sender + ref) SHOULD supersede the earlier one
  insertStatus("i-0203", "w-pr101", "wait-nudge:w-pr101:2", "Still waiting (4h 0m 0s ago): https://github.com/example-org/demo/pull/101 — Chase it now.");

  const page = s.e.batch.read(s.lead);
  assert.match(page.text, /i-0202/, "second PR wait notice must NOT be dropped despite identical 40-char prefix");
  assert.match(page.text, /i-0203/, "latest notice for first PR wait must be shown");
  assert.doesNotMatch(page.text, /i-0201/, "earlier notice for the same PR wait is superseded");
});
