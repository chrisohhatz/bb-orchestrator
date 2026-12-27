import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Engine, STUCK_MS, type DeliverResult } from "../core/engine.ts";
import { INBOX_READ_BUDGET, REARM_CAP, REARM_COOLDOWN_MS, REARM_WINDOW_MS } from "../core/batch-inbox.ts";
import type { Item } from "../core/model.ts";
import { DAY_MS, prune } from "../core/retention.ts";
import { statusParams } from "../core/status.ts";

const inboxResponseBytes = (text: string) => Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text }] }));

const MIN = 60_000;

function setup() {
  const clock = { t: Date.parse("2026-11-20T10:00:00Z") };
  const sent: { threadId: string; text: string; item: Item }[] = [];
  const pushed: string[] = [];
  const failFor = new Set<string>();
  const removedWorktrees = new Set<string>();
  const db = new DatabaseSync(":memory:");
  const ports = {
      now: () => clock.t,
      deliver: async (threadId: string, text: string, item: Item): Promise<DeliverResult> => {
        if (removedWorktrees.has(threadId)) return { delivery: "held", why: "worktree folder removed" };
        if (failFor.has(threadId)) throw new Error("bb unreachable");
        sent.push({ threadId, text, item });
        return { delivery: "sent" };
      },
      mirror: () => {},
      changed: () => {},
      log: () => {},
      cardUp: (d: { id: string }) => pushed.push(d.id),
  };
  const settings = { batchInbox: true, inboxDebounceMs: 2000, resendMs: 10 * MIN, inboxGapMs: 0 };
  const e = new Engine(db as never, ports, settings);
  const restart = (over: Partial<typeof settings> = {}) => new Engine(db as never, ports, { ...settings, ...over });
  const cos = e.register("T-cos", "cos", null);
  const lead = e.register("T-lead", "lead", "demo");
  for (const a of [cos, lead]) e.setStatus(a.threadId, "idle");
  const wakesTo = (threadId: string) => sent.filter((x) => x.threadId === threadId && x.item.id.startsWith("wake:"));
  const wake = (address: string) => e.batch.wakes().find((w) => w.recipient === address);
  const run = async (n: number, ms = 11 * MIN) => {
    for (let i = 0; i < n; i++) {
      clock.t += ms;
      await e.flush();
    }
  };
  const kill = async (address: string) => {
    for (let i = 0; i < 8 && wake(address)?.state !== "dead"; i++) await run(1);
    assert.equal(wake(address)?.state, "dead");
  };
  const tick = () => {
    clock.t += MIN;
    e.tick();
  };
  const stuckCards = () => e.needsYou().cards.filter((c) => c.request_key?.startsWith("inbox-stuck:"));
  const stuckCosNotices = () => e.items(5000).filter((i) => i.recipient === "cos" && i.sender === "orchestrator" && /no wake got read/.test(i.body));
  const openNotices = () => stuckCosNotices().filter((i) => i.state !== "closed");
  const allStuckCards = () => (db.prepare(`SELECT COUNT(*) AS n FROM decisions WHERE json_extract(json, '$.request_key') LIKE 'inbox-stuck:%'`).get() as { n: number }).n;
  const rearmCount = (address: string) => (db.prepare("SELECT COUNT(*) AS n FROM inbox_wake_rearms WHERE recipient=?").get(address) as { n: number }).n;
  const item = (id: string) => e.items(5000).find((i) => i.id === id);
  return { item, db, e, clock, sent, pushed, failFor, removedWorktrees, cos, lead, wakesTo, wake, run, kill, tick, stuckCards, stuckCosNotices, openNotices, allStuckCards, rearmCount, restart };
}

test("a dead wake re-arms by itself after the cooldown, at most REARM_CAP times in the window", async () => {
  const s = setup();
  s.e.send(s.cos, s.lead.address, "please review", null, null, { severity: "ACTION" });
  await s.kill(s.lead.address);
  const deaths = () => s.e.items(5000).filter((i) => i.recipient === "cos" && /lead:demo's inbox wake is dead/.test(i.body)).length;
  assert.equal(deaths(), 1);
  let before = s.wakesTo("T-lead").length;
  await s.run(1, REARM_COOLDOWN_MS - 2 * MIN);
  assert.equal(s.wake(s.lead.address)?.state, "dead", "not before the cooldown");
  assert.equal(s.wakesTo("T-lead").length, before);
  await s.run(1, 2 * MIN);
  assert.ok(s.wakesTo("T-lead").length > before, "after the cooldown the lead is woken again, with no one retrying it");
  for (let r = 1; r < REARM_CAP; r++) {
    await s.kill(s.lead.address);
    await s.run(1, REARM_COOLDOWN_MS);
  }
  await s.kill(s.lead.address);
  before = s.wakesTo("T-lead").length;
  await s.run(6, REARM_COOLDOWN_MS);
  assert.equal(s.wakesTo("T-lead").length, before, `no re-arm past ${REARM_CAP} in the window: no wake storm`);
  assert.equal(s.wake(s.lead.address)?.state, "dead");
  assert.equal(deaths(), 1, "the CoS hears of the death once; a re-armed wake dying again is the stuck-inbox alarm's");
  s.e.setStatus(s.lead.threadId, "error");
  s.e.setStatus(s.lead.threadId, "active");
  s.e.setStatus(s.lead.threadId, "idle");
  assert.equal(s.wake(s.lead.address)?.state, "pending", "back from an error it is woken even with the cap spent");
  await s.kill(s.lead.address);
  s.e.setStatus(s.lead.threadId, "error");
  s.e.setStatus(s.lead.threadId, "idle");
  assert.equal(s.wake(s.lead.address)?.state, "dead", "the same unread episode cannot bypass the cap again");
  assert.equal(s.rearmCount(s.lead.address), REARM_CAP + 1);
  before = s.wakesTo("T-lead").length;
  s.clock.t += REARM_WINDOW_MS;
  await s.run(1);
  assert.ok(s.wakesTo("T-lead").length > before, "once the window has passed it re-arms again");
  s.e.batch.retry(s.lead.address);
  await s.kill(s.lead.address);
  assert.equal(deaths(), 2, "a wake the CoS retried by hand that dies again is told again");
  assert.equal(s.e.batch.read(s.lead).count, 1, "the mail was never closed by any of it");
});

test("a dead wake whose agent comes back from an error goes at once; a stopped agent's stays dead", async () => {
  const s = setup();
  const worker = s.e.register("T-w", "thread", "demo", "T-lead");
  s.e.setStatus(worker.threadId, "idle");
  s.e.send(s.lead, worker.address, "do the thing", null, null, { severity: "ACTION" });
  s.e.send(s.cos, s.lead.address, "please review", null, null, { severity: "ACTION" });
  s.failFor.add("T-w");
  await s.kill(worker.address);
  s.failFor.delete("T-w");
  s.e.setStatus(worker.threadId, "error");
  s.e.setStatus(worker.threadId, "idle");
  assert.equal(s.wake(worker.address)?.state, "pending", "back from its error, it is woken without waiting out the cooldown");
  await s.run(1, 3000);
  assert.ok(s.wakesTo("T-w").length >= 1);

  await s.kill(s.lead.address);
  s.e.setStatus(s.lead.threadId, "stopped");
  const before = s.wakesTo("T-lead").length;
  await s.run(3, REARM_COOLDOWN_MS);
  assert.equal(s.wakesTo("T-lead").length, before);
  assert.equal(s.wake(s.lead.address)?.state, "dead");
  assert.equal(s.rearmCount(s.lead.address), 0);
});

for (const recovery of [null, "idle", "active"] as const) {
  test(`two rapid active-to-error wake failures (recovery between attempts: ${recovery ?? "none"})`, async () => {
    const s = setup();
    const worker = s.e.register("T-hatzguard-263", "thread", "demo", s.lead.threadId, null, 263);
    s.e.setStatus(worker.threadId, "idle");
    const mail = s.e.send(s.lead, worker.address, "do the thing", null, null, { severity: "ACTION" });
    const deaths = () => s.e.items(5000).filter((i) => i.recipient === "cos" && i.body.includes(`${worker.address}'s inbox wake is dead`));
    const failTurn = () => {
      s.e.setStatus(worker.threadId, "active");
      s.clock.t += 1000;
      s.e.setStatus(worker.threadId, "error");
    };
    await s.e.flush();
    await s.run(1, 2000);
    assert.equal(s.wakesTo(worker.threadId).length, 1);
    failTurn();
    await s.e.flush();
    assert.equal(deaths().length, 0);
    if (recovery) {
      s.e.setStatus(worker.threadId, recovery);
      if (recovery === "active") {
        s.clock.t += 1000;
        s.e.setStatus(worker.threadId, "error");
      }
    }
    await s.run(1);
    assert.equal(s.wakesTo(worker.threadId).length, 2);
    failTurn();
    await s.e.flush();
    if (recovery) {
      assert.equal(s.wake(worker.address)?.state, "sent");
      assert.equal(deaths().length, 0);
      await s.run(1);
      assert.match(s.wake(worker.address)?.note ?? "", /unacknowledged/);
      await s.run(1, REARM_COOLDOWN_MS);
      assert.equal(s.wakesTo(worker.threadId).length, 3);
      return;
    }
    assert.equal(s.wake(worker.address)?.state, "dead");
    assert.match(s.wake(worker.address)?.note ?? "", /thread errors when woken/);
    assert.equal(deaths().length, 1);
    assert.match(deaths()[0]!.body, /thread errors when woken/);
    await s.run(3, REARM_COOLDOWN_MS);
    assert.equal(s.wakesTo(worker.threadId).length, 2);
    assert.equal(s.wake(worker.address)?.state, "dead");
    assert.equal(deaths().length, 1);
    assert.equal(s.e.batch.readAt(mail.id), null);
    s.e.setStatus(worker.threadId, "active");
    await s.e.flush();
    s.e.setStatus(worker.threadId, "idle");
    await s.e.flush();
    assert.equal(s.wakesTo(worker.threadId).length, 3);
  });
}

test("when the CoS's own wake dies, the owner gets a Needs-you card at once, never pushed; it closes once the CoS reads again", async () => {
  const s = setup();
  s.failFor.add("T-cos");
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  await s.kill("cos");
  const cards = s.stuckCards();
  assert.equal(cards.length, 1, "on Needs you, not a quiet board row");
  assert.match(cards[0]!.ask!.question, /CoS's inbox wake is failing/);
  assert.equal(s.pushed.length, 0, "never a push");
  assert.equal(s.stuckCosNotices().length, 0, "not into the inbox that can't be woken");
  s.failFor.delete("T-cos");
  await s.run(1, REARM_COOLDOWN_MS);
  const w = s.wakesTo("T-cos").at(-1)!;
  s.e.batch.ack(s.cos, w.text.match(/orch_ack\(through="([0-9a-f]+)"\)/)![1]!);
  s.tick();
  assert.equal(s.stuckCards().length, 0, "it closes itself once the CoS reads its mail");
  assert.equal(s.e.decision(cards[0]!.id)!.state, "withdrawn");
});

test("a 2,000-item backlog pages under the read budget; each cursor covers only its page, and the pages drain it", () => {
  const s = setup();
  const ids = new Set<string>();
  for (let n = 0; n < 2000; n++) ids.add(s.e.send(s.lead, "cos", `report ${n} ${(n % 3 ? "x" : "é✓").repeat(300 + (n % 7) * 100)}`, null).id);
  const seen = new Set<string>();
  let pages = 0;
  for (;;) {
    const r = s.e.batch.read(s.cos);
    if (!r.cursor) break;
    pages++;
    const bytes = inboxResponseBytes(JSON.stringify(r));
    assert.ok(bytes <= INBOX_READ_BUDGET, `page ${pages} is ${bytes} bytes`);
    assert.equal(r.count + r.more, 2000 - seen.size);
    const shown = [...r.text.matchAll(/\[(i-[0-9a-f]+)\]/g)].map((m) => m[1]!);
    assert.equal(shown.length, r.count);
    if (r.more) assert.match(r.text, new RegExp(`${r.more} more unread, not shown here and not covered by this cursor`));
    const again = s.e.batch.read(s.cos);
    assert.deepEqual([...again.text.matchAll(/\[(i-[0-9a-f]+)\]/g)].map((m) => m[1]), shown, "unacked, a read shows the same page");
    assert.equal(s.e.batch.ack(s.cos, r.cursor), r.count, "the ack covers exactly what the page showed");
    for (const id of shown) {
      assert.ok(!seen.has(id), "no item shown twice once acked");
      seen.add(id);
    }
    assert.equal([...ids].filter((id) => s.e.batch.readAt(id) !== null).length, seen.size, "nothing past the page is marked read");
  }
  assert.ok(pages > 10, `${pages} pages`);
  assert.equal(seen.size, 2000);
});

test("inboxes stuck for an hour: one ACTION notice to the CoS, revised in place as they join and leave, and no owner card", () => {
  const s = setup();
  const threads = [1, 2, 3, 4].map((n) => {
    const t = s.e.register(`T-w${n}`, "thread", "demo", "T-lead");
    s.e.setStatus(t.threadId, "error");
    return t;
  });
  for (const t of threads.slice(0, 3)) s.e.send(s.lead, t.address, "do the thing", null, null, { severity: "ACTION" });
  s.e.setStatus(s.cos.threadId, "active");
  s.tick();
  assert.equal(s.stuckCosNotices().length, 0, "not before an hour");
  s.clock.t += STUCK_MS;
  s.tick();
  assert.equal(s.stuckCosNotices().length, 1, "one notice for the whole burst");
  const notice = s.stuckCosNotices()[0]!;
  for (const t of threads.slice(0, 3)) assert.match(notice.body, new RegExp(`${t.address}: error`));
  assert.equal(s.stuckCards().length, 0, "the CoS has them: nothing reaches the owner");
  const page = s.e.batch.read(s.cos);
  assert.match(page.text, new RegExp(`\\[${notice.id}\\] notice from orchestrator; ACTION`), "an ACTION notice, which wakes the CoS");

  s.e.send(s.lead, threads[3]!.address, "and this", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  assert.deepEqual(s.stuckCosNotices().map((i) => i.id), [notice.id], "a newly stuck inbox revises the notice, it never files another");
  assert.match(s.stuckCosNotices()[0]!.body, /^4 inboxes/);
  s.e.batch.ack(s.cos, page.cursor!);
  assert.equal(s.e.batch.readAt(notice.id), null, "a cursor read before the revision doesn't ack it unseen");
  const body = s.stuckCosNotices()[0]!.body;
  s.tick();
  assert.equal(s.stuckCosNotices()[0]!.body, body, "an unchanged list leaves it alone");

  s.e.batch.ack(threads[0]!, s.e.batch.read(threads[0]!).cursor!);
  s.tick();
  assert.match(s.stuckCosNotices()[0]!.body, /^3 inboxes/, "one that reads again leaves the list");
  assert.doesNotMatch(s.stuckCosNotices()[0]!.body, new RegExp(`${threads[0]!.address}:`));
  for (const t of threads.slice(1)) s.e.batch.ack(t, s.e.batch.read(t).cursor!);
  s.tick();
  assert.equal(s.openNotices().length, 0, "it closes once every one reads again");
  assert.equal(s.e.batch.readAt(notice.id), null, "dropped, never counted as the CoS reading it");
  assert.equal(s.pushed.length, 0);
});

test("when the only stuck inbox is the CoS's, only the owner hears", () => {
  const s = setup();
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS + MIN;
  s.tick();
  assert.equal(s.stuckCards().length, 1);
  assert.match(s.stuckCards()[0]!.ask!.question, /CoS's inbox/);
  assert.equal(s.stuckCosNotices().length, 0);
});

test("a thread mid-turn is never stuck, however long its turn runs, nor until it has been out of it for an hour", () => {
  const s = setup();
  const busy = s.e.register("T-busy", "thread", "demo", "T-lead");
  s.e.setStatus(busy.threadId, "active");
  s.e.send(s.lead, busy.address, "when you're done", null, null, { severity: "ACTION" });
  for (let h = 0; h < 8; h++) {
    s.clock.t += STUCK_MS;
    s.tick();
  }
  assert.equal(s.stuckCosNotices().length, 0, "an 8 h turn is normal: the digest comes when it ends");
  assert.equal(s.stuckCards().length, 0);
  s.e.setStatus(busy.threadId, "idle");
  s.tick();
  assert.equal(s.stuckCosNotices().length, 0, "its wake goes now that the turn has ended");
  s.clock.t += STUCK_MS;
  s.tick();
  assert.equal(s.openNotices().length, 1, "idle for an hour with its mail still unread: stuck");
  s.e.setStatus(busy.threadId, "active");
  s.tick();
  assert.equal(s.openNotices().length, 0, "a thread that starts a turn leaves the alarm");
});

test("a stopped thread never makes the notice, and a genuinely stuck idle thread still does", async () => {
  const s = setup();
  const idle = s.e.register("T-w1", "thread", "demo", "T-lead");
  const stopped = s.e.register("T-w2", "thread", "demo", "T-lead");
  const ended = s.e.register("T-w3", "thread", "demo", "T-lead");
  const task = s.e.ownerScopeThread(ended.threadId, { name: "Finished work" }).task;
  s.e.setStatus(idle.threadId, "idle");
  s.e.setStatus(stopped.threadId, "stopped");
  s.e.setStatus(ended.threadId, "stopped");
  s.e.send(s.lead, idle.address, "do the thing", null, null, { severity: "ACTION" });
  const restartable = s.e.send(s.lead, stopped.address, "and this", null, null, { severity: "ACTION" });
  const finished = s.e.send(s.lead, ended.address, "and that", null, null, { severity: "ACTION" });
  assert.throws(() => s.e.dropTask(ended, task.id), /only a lead/);
  s.e.dropTask(s.lead, task.id);
  s.failFor.add("T-w1");
  await s.kill(idle.address);
  s.e.batch.ack(s.cos, s.e.batch.read(s.cos).cursor!);
  s.clock.t += STUCK_MS;
  s.tick();
  s.tick();
  assert.equal(s.stuckCosNotices().length, 1);
  assert.match(s.stuckCosNotices()[0]!.body, new RegExp(`${idle.address}: idle\n`));
  assert.doesNotMatch(s.stuckCosNotices()[0]!.body, new RegExp(stopped.address));
  assert.doesNotMatch(s.stuckCosNotices()[0]!.body, new RegExp(ended.address));
  assert.equal(s.item(restartable.id)?.state, "pending");
  assert.match(s.item(finished.id)?.note ?? "", /task.*dropped/);
  const droppedReceipt = s.e.items().find((item) => item.recipient === finished.sender && item.kind === "notice" && item.body.includes(finished.id));
  assert.ok(droppedReceipt);
  assert.match(droppedReceipt.body, /task.*dropped/);
  assert.ok(!droppedReceipt.body.includes(finished.body), "the sender notice omits the dropped task mail's text");
  assert.equal(s.stuckCards().length, 0);
  s.e.setStatus(s.cos.threadId, "archived");
  s.tick();
  assert.match(s.stuckCards()[0]?.ask?.question ?? "", new RegExp(idle.address));
  assert.doesNotMatch(s.stuckCards()[0]!.ask!.question, new RegExp(stopped.address));
  s.e.setStatus(stopped.threadId, "active");
  s.e.setStatus(stopped.threadId, "idle");
  s.clock.t += STUCK_MS;
  s.tick();
  assert.match(s.stuckCards()[0]?.ask?.question ?? "", new RegExp(stopped.address));
});

test("a removed-worktree error and a done task close the existing notice and stuck card", async () => {
  const s = setup();
  const removed = s.e.register("T-gone", "thread", "demo", "T-lead");
  const finished = s.e.register("T-done", "thread", "demo", "T-lead");
  const task = s.e.ownerScopeThread(finished.threadId, { name: "Scoping is done" }).task;
  s.e.setStatus(removed.threadId, "error");
  s.e.setStatus(finished.threadId, "idle");
  const goneMail = s.e.send(s.lead, removed.address, "worktree mail", null, null, { severity: "ACTION" });
  const doneMail = s.e.send(s.lead, finished.address, "task mail", null, null, { severity: "ACTION" });
  const cosMail = s.e.send(s.lead, "cos", "CoS mail", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  assert.equal(s.openNotices().length, 1);
  const stuckCard = s.stuckCards()[0]!;
  assert.match(stuckCard.ask!.question, new RegExp(removed.address));
  assert.match(stuckCard.ask!.question, new RegExp(finished.address));

  const card = s.e.ask(s.lead, {
    title: "Scoping done?",
    question: "Approve?",
    options: [{ label: "Approve" }, { label: "Wait" }],
    scopingDone: { task: task.id, summary: "Finished", doc: "/project/findings.md" },
  });
  s.e.personAnswer(card.id, s.e.decision(card.id)!.rev, "1", null, "desktop");
  assert.equal(s.e.task(task.id)?.state, "done");
  s.removedWorktrees.add(removed.threadId);
  s.e.batch.readOne(cosMail.id);
  await s.run(3, MIN);
  const leadCursor = s.e.batch.read(s.lead).cursor;
  if (leadCursor) s.e.batch.ack(s.lead, leadCursor);
  s.tick();
  assert.match(s.item(goneMail.id)?.note ?? "", /worktree.*removed/);
  assert.match(s.item(doneMail.id)?.note ?? "", /task.*done/);
  for (const [mail, reason] of [[goneMail, /worktree.*removed/], [doneMail, /task.*done/]] as const) {
    const receipt = s.e.items().find((item) => item.recipient === mail.sender && item.kind === "notice" && item.body.includes(mail.id));
    assert.ok(receipt);
    assert.match(receipt.body, reason);
    assert.ok(!receipt.body.includes(mail.body), "the sender notice omits the closed mail's text");
  }
  assert.deepEqual(s.stuckCards().map((d) => d.ask!.question), []);
  assert.equal(s.openNotices().length, 0);
  const followUp = s.e.send(s.lead, finished.address, "follow up on the completed scope", null, null, { severity: "ACTION" });
  s.failFor.add(finished.threadId);
  await s.kill(finished.address);
  assert.equal(s.item(followUp.id)?.state, "pending");
  assert.ok(s.e.items().some((i) => i.recipient === "cos" && i.body.includes(`${finished.address}'s inbox wake is dead`)));
  s.clock.t += STUCK_MS;
  s.tick();
  assert.ok(s.openNotices().some((i) => i.body.includes(finished.address)));
});

test("shipping closes a previously arrived notice and wakes the thread for later ACTION mail", async () => {
  const s = setup();
  const worker = s.e.register("T-shipped", "thread", "demo", "T-lead");
  const title = "Ship the fix";
  const task = s.e.publishStatus(s.lead, statusParams.parse({ goal: title, steps: [{ title, state: "current" }] })).steps[0]!.id!;
  s.e.boardTidy(s.cos, { action: "file", kind: "thread", ref: worker.address, task });
  s.e.setStatus(worker.threadId, "idle");
  const old = s.e["put"]({ recipient: worker.address, sender: s.lead.address, kind: "notice", body: "before shipping", needsAck: false });
  s.e.publishStatus(s.lead, statusParams.parse({ goal: title, steps: [{ id: task, title, state: "done" }] }));
  s.clock.t += 1;
  const followUp = s.e.send(s.lead, worker.address, "check the Dev rows", null, null, { severity: "ACTION" });
  await s.run(2);
  assert.match(s.item(old.id)?.note ?? "", /task.*shipped/);
  assert.match(s.wakesTo(worker.threadId)[0]?.text ?? "", new RegExp(followUp.id), "post-ship ACTION wakes the worker");
  assert.doesNotMatch(s.wakesTo(worker.threadId)[0]!.text, new RegExp(old.id));
  s.e.setStatus(worker.threadId, "active");
  assert.match(s.e.batch.read(worker).text, new RegExp(followUp.id));
  s.e.setStatus(worker.threadId, "idle");
  await s.run(3);
  assert.equal(s.wakesTo(worker.threadId).length, 2, "a post-ship read can still resurface once");
});

test("a reopened task uses its newest ship time and an undated ship preserves mail", async () => {
  const s = setup();
  const worker = s.e.register("T-reshipped", "thread", "demo", "T-lead");
  const title = "Ship and revisit";
  const publish = (state: "current" | "done", id?: string) =>
    s.e.publishStatus(s.lead, statusParams.parse({ goal: title, steps: [{ id, title, state }] })).steps[0]!.id!;
  const task = publish("current");
  s.e.boardTidy(s.cos, { action: "file", kind: "thread", ref: worker.address, task });
  s.e.setStatus(worker.threadId, "idle");
  publish("done", task);
  s.clock.t += 1;
  const beforeReopen = s.e.send(s.lead, worker.address, "arrived before reopen", null, null, { severity: "ACTION" });
  publish("current", task);
  s.clock.t += 1;
  publish("done", task);
  s.clock.t += 1;
  const afterReship = s.e.send(s.lead, worker.address, "arrived after reship", null, null, { severity: "ACTION" });
  await s.run(2);
  assert.match(s.item(beforeReopen.id)?.note ?? "", /task.*shipped/);
  assert.match(s.wakesTo(worker.threadId)[0]?.text ?? "", new RegExp(afterReship.id), "mail after the newest ship wakes the worker");
  s.e.ack(worker, afterReship.id, "done", null);
  s.e.batch.ack(worker, s.e.batch.read(worker).cursor!);
  s.db.prepare("UPDATE tasks SET shipped_at = NULL WHERE id = ?").run(task);
  const undated = s.e.send(s.lead, worker.address, "legacy ship with no date", null, null, { severity: "ACTION" });
  await s.run(2);
  assert.match(s.wakesTo(worker.threadId).at(-1)?.text ?? "", new RegExp(undated.id), "an undated ship leaves mail deliverable");
});

test("an agent that reads part of its mail after its wake died is woken again for the rest at once", async () => {
  const s = setup();
  for (let n = 0; n < 20; n++) s.e.send(s.lead, "cos", `step ${n} ${"x".repeat(450)}`, null, null, { severity: "ACTION" });
  s.e.send(s.lead, "cos", "the real question", null, null, { severity: "ACTION" });
  s.failFor.add("T-cos");
  await s.kill("cos");
  s.failFor.delete("T-cos");
  const page = s.e.batch.read(s.cos, 4000);
  assert.ok(page.more > 0);
  s.e.batch.ack(s.cos, page.cursor!);
  const before = s.wakesTo("T-cos").length;
  await s.run(2, 3000);
  assert.ok(s.wakesTo("T-cos").length > before, "its read showed it is alive: the rest wakes it within the debounce");
});

test("with no CoS, the owner gets the card; Retry wakes every listed inbox and closes it", async () => {
  const s = setup();
  s.e.setStatus(s.cos.threadId, "archived");
  const t = s.e.register("T-w1", "thread", "demo", "T-lead");
  s.e.setStatus(t.threadId, "idle");
  s.e.send(s.lead, t.address, "do the thing", null, null, { severity: "ACTION" });
  s.failFor.add("T-w1");
  await s.kill(t.address);
  s.failFor.delete("T-w1");
  s.clock.t += STUCK_MS;
  s.tick();
  const card = s.stuckCards()[0]!;
  assert.match(card.ask!.question, new RegExp(t.address));
  assert.match(card.ask!.context, /no CoS/);
  s.e.personAnswer(card.id, card.rev, "1", null, "desktop");
  s.tick();
  assert.equal(s.wake(t.address)?.state, "pending", "woken at once, as Resend does");
  assert.equal(s.stuckCards().length, 0);
  assert.notEqual(s.e.decision(card.id)!.state, "answered", "closed, not left answered");
});

test("a CoS whose wake dies reaches the owner, with the inboxes it can no longer act on", async () => {
  const s = setup();
  const t = s.e.register("T-w1", "thread", "demo", "T-lead");
  s.e.setStatus(t.threadId, "error");
  s.e.send(s.lead, t.address, "do the thing", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  assert.equal(s.stuckCards().length, 0, "the CoS has it");
  assert.equal(s.openNotices().length, 1);
  s.failFor.add("T-cos");
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  await s.kill("cos");
  const cards = s.stuckCards();
  assert.equal(cards.length, 1, "the CoS is stuck: now the owner hears");
  assert.match(cards[0]!.ask!.question, /cos/);
  assert.match(cards[0]!.ask!.question, new RegExp(t.address));
});

test("delivery errors on an automatic re-arm retain its origin and do not send another death notice", async () => {
  const s = setup();
  s.e.send(s.cos, s.lead.address, "please review", null, null, { severity: "ACTION" });
  await s.kill(s.lead.address);
  const deaths = () => s.e.items(5000).filter((i) => i.recipient === "cos" && /lead:demo's inbox wake is dead/.test(i.body)).length;
  assert.equal(deaths(), 1);
  s.failFor.add("T-lead");
  await s.run(1, REARM_COOLDOWN_MS);
  assert.equal(s.wake(s.lead.address)?.state, "uncertain");
  assert.match(s.wake(s.lead.address)?.note ?? "", /bb unreachable/);
  await s.kill(s.lead.address);
  assert.equal(s.rearmCount(s.lead.address), 1);
  assert.equal(deaths(), 1);
});

test("a shared outage paces re-arms and carries the remaining wakes forward", async () => {
  const s = setup();
  const workers = Array.from({ length: 5 }, (_, i) => {
    const t = s.e.register(`T-w${i}`, "thread", "demo", s.lead.threadId);
    s.e.setStatus(t.threadId, "idle");
    s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
    return t;
  });
  await s.run(4);
  assert.ok(workers.every((t) => s.wake(t.address)?.state === "dead"));
  const count = () => workers.reduce((n, t) => n + s.rearmCount(t.address), 0);
  await s.run(1, REARM_COOLDOWN_MS);
  assert.equal(count(), 2);
  await s.e.flush();
  assert.equal(count(), 2);
  await s.run(1, 5_000);
  assert.equal(count(), 4);
  await s.run(1, 5_000);
  assert.equal(count(), 5);
});

test("a thread that leaves the alarm by starting a turn comes back in a new notice only after another quiet hour", () => {
  const s = setup();
  const t = s.e.register("T-w", "thread", "demo", s.lead.threadId);
  s.e.setStatus(t.threadId, "error");
  s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  const first = s.openNotices()[0]!;
  assert.match(first.body, new RegExp(t.address));
  s.e.setStatus(t.threadId, "active");
  s.tick();
  assert.equal(s.openNotices().length, 0);
  s.e.setStatus(t.threadId, "error");
  s.tick();
  assert.equal(s.openNotices().length, 0, "just out of its turn: not yet");
  s.clock.t += STUCK_MS;
  s.tick();
  assert.equal(s.openNotices().length, 1);
  assert.notEqual(s.openNotices()[0]!.id, first.id, "a new episode, a new notice");
  assert.equal(s.stuckCards().length, 0);
});

test("a CoS that starts a turn leaves the owner card, a Retry then never reopens it, and its return reopens the same card", async () => {
  const s = setup();
  s.failFor.add("T-cos");
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  await s.kill("cos");
  const card = s.stuckCards()[0]!;
  s.e.setStatus(s.cos.threadId, "active");
  s.tick();
  assert.equal(s.stuckCards().length, 0, "mid-turn: off Needs you");
  s.e.setStatus(s.cos.threadId, "idle");
  s.tick();
  assert.deepEqual(s.stuckCards().map((c) => c.id), [card.id], "idle again with its wake still dead: the same card");
  s.e.setStatus(s.cos.threadId, "active");
  s.e.personAnswer(card.id, s.e.decision(card.id)!.rev, "1", null, "desktop");
  assert.equal(s.stuckCards().length, 0, "a Retry while the CoS is mid-turn does not put the card back");
  assert.equal(s.e.items(5000).filter((i) => i.recipient === "orchestrator" && i.ref === card.id && i.state !== "closed").length, 0);
  const entries = () => Object.values(s.e.needsYou()).flat().filter((d) => d.id === card.id).length;
  for (let turn = 0; turn < 5; turn++) {
    s.e.setStatus(s.cos.threadId, "idle");
    s.tick();
    assert.deepEqual(s.stuckCards().map((c) => c.id), [card.id]);
    assert.equal(entries(), 1, "one Needs-you entry, never a second");
    s.e.setStatus(s.cos.threadId, "active");
    s.tick();
    assert.equal(entries(), 0);
  }
  assert.equal(s.pushed.length, 0, "withdrawing and reopening never pushes");
  s.e.setStatus(s.cos.threadId, "idle");
  s.tick();
  s.failFor.delete("T-cos");
  s.e.personAnswer(card.id, s.e.decision(card.id)!.rev, "1", null, "desktop");
  assert.equal(s.wake("cos")?.state, "pending", "the reopened card takes an answer");
  assert.equal(s.stuckCards().length, 0);
  assert.equal(s.allStuckCards(), 1, "five turns, one card");
});

test("a failing wake skips the hour only while its thread is out of a turn", async () => {
  const s = setup();
  s.e.setStatus(s.cos.threadId, "archived");
  const t = s.e.register("T-w1", "thread", "demo", "T-lead");
  s.e.setStatus(t.threadId, "idle");
  s.e.send(s.lead, t.address, "do the thing", null, null, { severity: "ACTION" });
  s.failFor.add("T-w1");
  await s.kill(t.address);
  s.tick();
  assert.equal(s.stuckCards().length, 1, "no CoS: an idle thread whose wake died reaches the owner before the hour");
  s.e.setStatus(t.threadId, "active");
  s.tick();
  assert.equal(s.stuckCards().length, 0, "mid-turn, its dead wake raises nothing");
});

test("an inbox that reads part of its mail leaves the alarm; its unread already listed brings the card back only with new mail", () => {
  const s = setup();
  const t = s.e.register("T-w1", "thread", "demo", "T-lead");
  s.e.setStatus(t.threadId, "idle");
  const first = s.e.send(s.lead, t.address, "one", null, null, { severity: "ACTION" });
  s.e.send(s.lead, t.address, "two", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  assert.equal(s.openNotices().length, 1);
  s.e.batch.readOne(first.id);
  s.tick();
  assert.equal(s.openNotices().length, 0, "a fresh read takes it off, though some mail is still unread");

  s.e.setStatus(s.cos.threadId, "archived");
  s.clock.t += STUCK_MS;
  s.tick();
  const card = s.stuckCards()[0]!;
  s.e.personAnswer(card.id, card.rev, "2", null, "desktop");
  s.e.setStatus(t.threadId, "active");
  s.tick();
  s.e.setStatus(t.threadId, "idle");
  s.clock.t += STUCK_MS;
  s.tick();
  assert.equal(s.stuckCards().length, 0, "the same unread the owner already answered for files nothing");
  s.e.send(s.lead, t.address, "three", null, null, { severity: "ACTION" });
  s.tick();
  assert.deepEqual(s.stuckCards().map((c) => c.id), [card.id], "new mail brings back the same card");
  assert.equal(s.allStuckCards(), 1);
});

test("one owner card per episode: inboxes that leave and return, or join later, reuse it", () => {
  const s = setup();
  s.e.setStatus(s.cos.threadId, "archived");
  const [a, b, c] = [1, 2, 3].map((n) => {
    const t = s.e.register(`T-w${n}`, "thread", "demo", "T-lead");
    s.e.setStatus(t.threadId, "idle");
    return t;
  });
  for (const t of [a!, b!]) s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  const card = s.stuckCards()[0]!;
  s.e.personAnswer(card.id, card.rev, "2", null, "desktop");
  s.e.setStatus(a!.threadId, "active");
  s.e.send(s.lead, c!.address, "and this", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  assert.deepEqual(s.stuckCards().map((x) => x.id), [card.id], "a newly stuck inbox reopens the episode's card");
  assert.match(s.stuckCards()[0]!.ask!.question, new RegExp(`${b!.address}, ${c!.address}`));
  s.e.personAnswer(card.id, s.e.decision(card.id)!.rev, "2", null, "desktop");
  s.e.setStatus(a!.threadId, "idle");
  s.clock.t += STUCK_MS;
  s.tick();
  assert.equal(s.stuckCards().length, 0, "back with the same unread: nothing new");
  assert.equal(s.allStuckCards(), 1);
});

test("an inbox already with the CoS reaches the owner once the CoS is archived or stopped", () => {
  for (const gone of ["archived", "stopped"]) {
    const s = setup();
    const t = s.e.register("T-w1", "thread", "demo", "T-lead");
    s.e.setStatus(t.threadId, "error");
    s.e.send(s.lead, t.address, "do the thing", null, null, { severity: "ACTION" });
    s.clock.t += STUCK_MS;
    s.tick();
    assert.equal(s.openNotices().length, 1);
    assert.equal(s.stuckCards().length, 0);
    s.e.setStatus(s.cos.threadId, gone);
    s.tick();
    assert.match(s.stuckCards()[0]?.ask?.question ?? "", new RegExp(t.address), `the CoS ${gone}: the owner hears`);
    s.restart();
    s.tick();
    assert.equal(s.allStuckCards(), 1);
  }
});

test("a stopped inbox, the CoS's included, reaches the owner marked needs a Start, and Retry reports it", () => {
  const s = setup();
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  s.e.setStatus(s.cos.threadId, "stopped");
  s.clock.t += STUCK_MS + MIN;
  s.tick();
  const card = s.stuckCards()[0]!;
  const items = s.e.decision(card.id)!.request.blocks!.flatMap((b) => (b.kind === "list" ? b.items : []));
  assert.deepEqual(items.map((i) => [i.label, i.meta]), [["cos", "stopped: needs a Start"]]);
  s.e.personAnswer(card.id, card.rev, "1", null, "desktop");
  const after = s.e.decision(card.id)!;
  assert.equal(after.state, "asked");
  assert.equal(after.request.blocks![0]!.kind === "list" && after.request.blocks![0]!.items[0]!.meta, "stopped: needs a Start; last retry: unavailable", "the Start stays beside the retry result");
});

test("a CoS notice revised after it was read stays read unless an inbox joins; unread, it takes a fresh place", () => {
  const s = setup();
  const [a, b] = [1, 2].map((n) => {
    const t = s.e.register(`T-w${n}`, "thread", "demo", "T-lead");
    s.e.setStatus(t.threadId, "idle");
    s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
    return t;
  });
  s.e.setStatus(s.cos.threadId, "active");
  s.clock.t += STUCK_MS;
  s.tick();
  const notice = s.openNotices()[0]!;
  const page = s.e.batch.read(s.cos);
  s.e.batch.ack(a!, s.e.batch.read(a!).cursor!);
  s.tick();
  assert.match(s.stuckCosNotices()[0]!.body, /^1 inbox has/);
  s.e.batch.ack(s.cos, page.cursor!);
  assert.equal(s.e.batch.readAt(notice.id), null, "a cursor from before a departure doesn't ack the revision unseen");

  s.e.batch.ack(s.cos, s.e.batch.read(s.cos).cursor!);
  const readAt = s.e.batch.readAt(notice.id);
  assert.ok(readAt);
  s.e.setStatus(b!.threadId, "error");
  s.clock.t += STUCK_MS;
  s.tick();
  assert.match(s.stuckCosNotices()[0]!.body, new RegExp(`${b!.address}: error`));
  assert.equal(s.e.batch.readAt(notice.id), readAt, "read already: a status change leaves it read");
});

test("the CoS notice follows current members and statuses, also across a new CoS", () => {
  const s = setup();
  const [a, b] = [1, 2].map((n) => {
    const t = s.e.register(`T-w${n}`, "thread", "demo", "T-lead");
    s.e.setStatus(t.threadId, "idle");
    return t;
  });
  s.e.send(s.lead, a!.address, "please review", null, null, { severity: "ACTION" });
  s.e.setStatus(s.cos.threadId, "active");
  s.clock.t += STUCK_MS;
  s.tick();
  s.e.setStatus(a!.threadId, "stopped");
  s.clock.t += STUCK_MS;
  s.tick();
  assert.ok(s.openNotices().every((i) => !i.body.includes(a!.address)));
  s.e.setStatus(s.cos.threadId, "archived");
  s.e.batch.ack(a!, s.e.batch.read(a!).cursor!);
  s.e.send(s.lead, b!.address, "and this", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  s.e.retire(s.cos.threadId);
  const cos2 = s.e.register("T-cos2", "cos", null);
  s.e.setStatus(cos2.threadId, "active");
  s.tick();
  const body = s.openNotices().at(-1)!.body;
  assert.match(body, new RegExp(`${b!.address}: idle`));
  assert.doesNotMatch(body, new RegExp(`${a!.address}:`));
});

test("a deadline before arrival cannot make an inbox stuck on arrival", () => {
  const s = setup();
  s.e.send(s.cos, s.lead.address, "late arrival", null, null, { severity: "INFO", dueAt: s.clock.t - 2 * STUCK_MS });
  s.tick();
  assert.equal(s.stuckCosNotices().length, 0);
  s.clock.t += STUCK_MS;
  s.tick();
  assert.equal(s.stuckCosNotices().length, 1);
});

test("a wide incident lists every inbox and does not reopen after the owner answers", () => {
  const s = setup();
  s.e.setStatus(s.cos.threadId, "archived");
  const addresses = Array.from({ length: 51 }, (_, i) => {
    const t = s.e.register(`T-w${i}`, "thread", "demo", s.lead.threadId);
    s.e.setStatus(t.threadId, "idle");
    s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
    return t.address;
  }).sort();
  s.clock.t += STUCK_MS;
  s.tick();
  const card = s.stuckCards()[0]!;
  const items = s.e.decision(card.id)!.request.blocks!.flatMap((b) => b.kind === "list" ? b.items.map((i) => i.label) : []);
  assert.deepEqual([...items].sort(), addresses);
  s.e.personAnswer(card.id, card.rev, "2", null, "desktop");
  s.tick();
  s.tick();
  assert.equal(s.stuckCards().length, 0);
  assert.equal(s.allStuckCards(), 1);
});

test("a failed re-arm ledger insert rolls back the wake reset", async () => {
  const s = setup();
  s.e.send(s.cos, s.lead.address, "please review", null, null, { severity: "ACTION" });
  await s.kill(s.lead.address);
  const dead = s.wake(s.lead.address);
  s.db.exec(`CREATE TRIGGER fail_rearm BEFORE INSERT ON inbox_wake_rearms
    BEGIN SELECT RAISE(ABORT, 'ledger write failed'); END`);
  await assert.rejects(s.run(1, REARM_COOLDOWN_MS), /ledger write failed/);
  assert.deepEqual(s.wake(s.lead.address), dead);
  assert.equal(s.rearmCount(s.lead.address), 0);
});

test("simultaneous recovery to idle shares the cooldown pacing budget", async () => {
  const s = setup();
  const workers = Array.from({ length: 4 }, (_, i) => {
    const t = s.e.register(`T-recover${i}`, "thread", "demo", s.lead.threadId);
    s.e.setStatus(t.threadId, "idle");
    s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
    return t;
  });
  await s.run(4);
  for (const t of workers) assert.equal(s.wake(t.address)?.state, "dead");
  for (const t of workers.slice(0, 3)) {
    s.e.setStatus(t.threadId, "error");
    s.e.setStatus(t.threadId, "active");
    s.e.setStatus(t.threadId, "idle");
  }
  const [first, second, deferred, cooldown] = workers;
  assert.equal(s.wake(first!.address)?.state, "pending");
  assert.equal(s.wake(second!.address)?.state, "pending");
  assert.equal(s.wake(deferred!.address)?.state, "dead");
  assert.equal(s.rearmCount(deferred!.address), 0);
  s.db.prepare("UPDATE inbox_wakes SET due_at=? WHERE recipient=?").run(s.clock.t - REARM_COOLDOWN_MS, cooldown!.address);
  await s.e.flush();
  assert.equal(s.wake(cooldown!.address)?.state, "dead");
  await s.run(1, 5_000);
  assert.equal(s.wake(deferred!.address)?.state, "sent");
  assert.equal(s.wake(cooldown!.address)?.state, "sent");
  assert.equal(s.rearmCount(deferred!.address), 1);
});

test("archiving projects drops their unread mail and revises or closes the stuck notice", () => {
  const s = setup();
  const other = s.e.register("T-other", "lead", "other");
  const worker = s.e.register("T-demo-w", "thread", "demo", s.lead.threadId);
  const mail = [
    s.e.send(s.cos, s.lead.address, "demo lead", null, null, { severity: "ACTION" }),
    s.e.send(s.lead, worker.address, "demo thread", null, null, { severity: "ACTION" }),
    s.e.send(s.cos, other.address, "other lead", null, null, { severity: "ACTION" }),
  ];
  s.clock.t += STUCK_MS;
  s.tick();
  const notice = s.openNotices()[0]!;
  assert.match(notice.body, /^3 inboxes/);
  s.e.archiveProject("demo");
  assert.deepEqual(s.openNotices().map((i) => i.id), [notice.id]);
  assert.match(s.openNotices()[0]!.body, /lead:other/);
  assert.doesNotMatch(s.openNotices()[0]!.body, /demo/);
  assert.equal(s.e.batch.read(s.lead).count, 0);
  assert.equal(s.e.batch.read(worker).count, 0);
  assert.equal(s.e.batch.readAt(mail[0]!.id), null);
  s.e.archiveProject("other");
  assert.equal(s.openNotices().length, 0);
  assert.equal(s.stuckCards().length, 0);
});

test("a Retry that changes nothing keeps the same card open at a new revision and files no other", () => {
  const s = setup();
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS + MIN;
  s.tick();
  const card = s.stuckCards()[0]!;
  assert.equal(s.allStuckCards(), 1);
  let rev = card.rev;
  for (let press = 0; press < 5; press++) {
    s.e.personAnswer(card.id, s.e.decision(card.id)!.rev, "1", null, "desktop");
    const after = s.e.decision(card.id)!;
    assert.equal(after.state, "asked", "back on Needs you, not closed");
    assert.ok(after.rev > rev, "its revision moves");
    rev = after.rev;
    assert.equal(after.request.blocks![0]!.kind === "list" && after.request.blocks![0]!.items[0]!.meta, "Last retry: no wake to retry");
    assert.deepEqual(s.stuckCards().map((c) => c.id), [card.id]);
    s.tick();
  }
  assert.equal(s.allStuckCards(), 1, "five Retries that change nothing: still the one card");
  assert.equal(s.e.items(5000).filter((i) => i.recipient === "orchestrator" && i.ref === card.id && i.state !== "closed").length, 0);
});

test("with no CoS, a Retry that restarts something closes the card, and the inboxes it couldn't restart file no new one", async () => {
  const s = setup();
  s.e.setStatus(s.cos.threadId, "archived");
  const workers = Array.from({ length: 3 }, (_, i) => {
    const t = s.e.register(`T-w${i}`, "thread", "demo", s.lead.threadId);
    s.e.setStatus(t.threadId, "idle");
    s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
    return t;
  });
  const [ready, pending, queued] = workers;
  await s.run(4);
  s.db.prepare("UPDATE inbox_wakes SET state='pending' WHERE recipient=?").run(pending!.address);
  s.db.prepare("UPDATE inbox_wakes SET state='queued', queued_id='queue-1' WHERE recipient=?").run(queued!.address);
  s.clock.t += STUCK_MS;
  s.tick();
  const card = s.stuckCards()[0]!;
  s.e.personAnswer(card.id, s.e.decision(card.id)!.rev, "1", null, "desktop");
  s.tick();
  assert.equal(s.wake(ready!.address)?.state, "pending");
  assert.equal(s.e.decision(card.id)!.ack!.note, `${ready!.address} retried; ${pending!.address} already pending; ${queued!.address} queued`);
  for (let i = 0; i < 3; i++) s.tick();
  assert.equal(s.stuckCards().length, 0);
  assert.equal(s.allStuckCards(), 1, "the same unread files no second card");
  assert.equal(s.pushed.length, 0);
});

test("the CoS notice's own revisions never count as new mail for an answered card; new mail brings it back once", () => {
  const s = setup();
  const [a, b, c] = [1, 2, 3].map((n) => {
    const t = s.e.register(`T-w${n}`, "thread", "demo", "T-lead");
    s.e.setStatus(t.threadId, "idle");
    return t;
  });
  for (const t of [a!, b!]) s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  const card = s.stuckCards()[0]!;
  assert.match(card.ask!.question, new RegExp(`cos, ${a!.address}, ${b!.address}`));
  s.e.personAnswer(card.id, card.rev, "2", null, "desktop");
  s.e.batch.ack(a!, s.e.batch.read(a!).cursor!);
  s.tick();
  s.tick();
  assert.equal(s.stuckCards().length, 0, "the notice taking a fresh place in the CoS's inbox is not new mail");

  s.e.send(s.lead, c!.address, "and this", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  assert.deepEqual(s.stuckCards().map((x) => x.id), [card.id]);
  s.e.personAnswer(card.id, s.e.decision(card.id)!.rev, "2", null, "desktop");
  s.tick();
  s.tick();
  assert.equal(s.stuckCards().length, 0, "answered before the next scan: it does not bounce back");

  const before = s.e.decision(card.id)!.rev;
  for (let n = 0; n < 5; n++) {
    s.e.send(s.lead, "cos", `more ${n}`, null, null, { severity: "ACTION" });
    s.tick();
  }
  assert.deepEqual(s.stuckCards().map((x) => x.id), [card.id], "new mail brings the same card back");
  assert.equal(s.e.decision(card.id)!.rev, before + 1, "five new mails while it is open: one reopen, no other revision");
});

test("a CoS handed over after reading the notice gets it unread", () => {
  const s = setup();
  const t = s.e.register("T-w1", "thread", "demo", "T-lead");
  s.e.setStatus(t.threadId, "idle");
  s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
  s.e.setStatus(s.cos.threadId, "active");
  s.clock.t += STUCK_MS;
  s.tick();
  const notice = s.openNotices()[0]!;
  s.e.batch.ack(s.cos, s.e.batch.read(s.cos).cursor!);
  assert.ok(s.e.batch.readAt(notice.id));
  s.clock.t += MIN;
  s.e.takeOver(s.cos.threadId, "T-cos2", "handover");
  s.tick();
  assert.equal(s.e.batch.readAt(notice.id), null, "the new holder never read it");
  assert.match(s.e.batch.read(s.e.agentByAddress("cos")!).text, new RegExp(notice.id));
});

test("an inbox that leaves and returns within one episode reopens the same CoS notice", () => {
  const s = setup();
  const t = s.e.register("T-w1", "thread", "demo", "T-lead");
  s.e.setStatus(t.threadId, "idle");
  s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  assert.equal(s.stuckCards().length, 1, "the CoS is stuck too: the episode goes on");
  const notice = s.openNotices()[0]!;
  s.e.setStatus(t.threadId, "active");
  s.tick();
  s.e.setStatus(t.threadId, "idle");
  assert.equal(s.openNotices().length, 0);
  s.clock.t += STUCK_MS;
  s.tick();
  assert.deepEqual(s.stuckCosNotices().map((i) => i.id), [notice.id], "one notice id for the episode");
  assert.deepEqual(s.openNotices().map((i) => i.id), [notice.id]);
  assert.equal(s.e.batch.readAt(notice.id), null, "reopened unread");
});

test("a notice the CoS has read reopens, same id and unread, when an inbox rejoins in the episode", () => {
  const s = setup();
  const t = s.e.register("T-w1", "thread", "demo", "T-lead");
  s.e.setStatus(t.threadId, "idle");
  s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  assert.equal(s.stuckCards().length, 1);
  const notice = s.openNotices()[0]!;
  const seq = () => (s.db.prepare("SELECT seq FROM inbox_entries WHERE item_id = ?").get(notice.id) as { seq: number }).seq;
  const before = seq();
  s.e.batch.ack(s.cos, s.e.batch.read(s.cos).cursor!);
  assert.ok(s.e.batch.readAt(notice.id));
  s.e.setStatus(t.threadId, "active");
  s.tick();
  s.e.setStatus(t.threadId, "idle");
  s.clock.t += STUCK_MS;
  s.tick();
  assert.deepEqual(s.stuckCosNotices().map((i) => i.id), [notice.id], "one notice id for the episode");
  assert.deepEqual(s.openNotices().map((i) => i.id), [notice.id], "reopened");
  assert.equal(s.e.batch.readAt(notice.id), null, "unread again");
  assert.ok(seq() > before, "at a fresh place in the inbox");
  assert.match(s.e.batch.read(s.cos).text, new RegExp(notice.id));
});

test("on start, old per-recipient stuck notices close once, and nothing else does", () => {
  const s = setup();
  const put = (key: string) => {
    const it = (s.e as unknown as { put(i: object): Item }).put({ recipient: "cos", sender: "orchestrator", kind: "notice", body: "old alarm", key, needsAck: false });
    s.e.batch.policy(it.id, { severity: "ACTION" });
    return it.id;
  };
  const legacy = put("inbox-stuck:thread:demo:1:42");
  const answered = put("inbox-stuck:thread:demo:2:43");
  s.db.prepare("UPDATE items SET state = 'closed', closed_at = ?, outcome = 'done' WHERE id = ?").run(s.clock.t, answered);
  const current = put("inbox-stuck:1764600000000");
  s.restart();
  assert.equal(s.item(legacy)!.state, "closed");
  const digest = s.e.batch.read(s.cos).text;
  for (const id of [legacy, answered]) assert.doesNotMatch(digest, new RegExp(id), "an old notice, closed or not, leaves the digest");
  assert.match(digest, new RegExp(current));
  assert.notEqual(s.item(current)!.state, "closed");
  const note = s.item(legacy)!.note;
  s.restart();
  assert.equal(s.item(legacy)!.note, note, "a second start changes nothing");
});

test("retention never prunes the open episode's owner card or CoS notice", () => {
  const s = setup();
  const t = s.e.register("T-w1", "thread", "demo", "T-lead");
  s.e.setStatus(t.threadId, "idle");
  s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
  s.e.setStatus(s.cos.threadId, "active");
  s.clock.t += STUCK_MS;
  s.tick();
  const notice = s.openNotices()[0]!;
  s.e.batch.ack(s.cos, s.e.batch.read(s.cos).cursor!);
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  s.e.setStatus(s.cos.threadId, "archived");
  s.tick();
  const card = s.stuckCards()[0]!;
  s.e.personAnswer(card.id, card.rev, "2", null, "desktop");
  s.tick();
  assert.equal(s.e.decision(card.id)!.state, "acked");
  s.clock.t += 3 * DAY_MS;
  s.db.prepare("UPDATE items SET state = 'closed', closed_at = ? WHERE ref = ?").run(s.clock.t - 2 * DAY_MS, card.id);
  prune(s.db as never, s.clock.t, { retentionDays: 1, activityRetentionDays: 0 });
  s.tick();
  assert.ok(s.e.decision(card.id), "the answered card of an open episode stays");
  assert.equal(s.stuckCards().length, 0, "and no second card for the same unread");
  assert.equal(s.allStuckCards(), 1);
  assert.ok(s.item(notice.id), "the episode's notice stays");
});

for (const how of ["setting", "restart"] as const) test(`leaving batch mode (${how}) ends the episode, so retention can prune its finished card and notice`, () => {
  const s = setup();
  const t = s.e.register("T-w1", "thread", "demo", "T-lead");
  s.e.setStatus(t.threadId, "idle");
  s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
  s.e.setStatus(s.cos.threadId, "active");
  s.clock.t += STUCK_MS;
  s.tick();
  const notice = s.openNotices()[0]!;
  s.e.setStatus(s.cos.threadId, "archived");
  s.tick();
  const card = s.stuckCards()[0]!;
  s.e.personAnswer(card.id, card.rev, "2", null, "desktop");
  s.tick();
  s.e.batch.ack(t, s.e.batch.read(t).cursor!);
  if (how === "setting") s.e.settings = { ...s.e.settings, batchInbox: false };
  else s.restart({ batchInbox: false });
  s.clock.t += 3 * DAY_MS;
  s.db.prepare("UPDATE items SET state = 'closed', closed_at = ? WHERE ref = ? OR id = ?").run(s.clock.t - 2 * DAY_MS, card.id, notice.id);
  prune(s.db as never, s.clock.t, { retentionDays: 1, activityRetentionDays: 0 });
  assert.equal(s.e.decision(card.id), null, "the finished card is pruned");
  assert.equal(s.item(notice.id), undefined, "and so is the notice");
});

test("a card reopened after an answer drops its old ack", () => {
  const s = setup();
  s.e.setStatus(s.cos.threadId, "archived");
  const t = s.e.register("T-w1", "thread", "demo", "T-lead");
  s.e.setStatus(t.threadId, "idle");
  s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  const card = s.stuckCards()[0]!;
  s.e.personAnswer(card.id, card.rev, "2", null, "desktop");
  s.tick();
  assert.ok(s.e.decision(card.id)!.ack);
  s.e.send(s.lead, t.address, "and this", null, null, { severity: "ACTION" });
  s.tick();
  assert.equal(s.e.decision(card.id)!.state, "asked");
  assert.equal(s.e.decision(card.id)!.ack, null);
});

test("after a restart the first scan withdraws, with the scan's own rules, every owner card they would not file now", async () => {
  const s = setup();
  const busy = s.e.register("T-busy", "thread", "demo", s.lead.threadId);
  s.e.setStatus(busy.threadId, "active");
  const file = (episode: number, address: string) => {
    const d = s.e.orchestratorAsk({
      title: "Inboxes not waking",
      question: `1 inbox has unread mail that no wake got read: ${address}. Retry their wakes now?`,
      options: [{ label: "Retry their wakes now" }, { label: "Leave them to recover" }],
      key: `inbox-stuck:${episode}`,
      allowText: false,
      blocks: [{ kind: "list", title: "Not waking", items: [{ label: address }] }],
    });
    s.db.prepare("INSERT INTO cursors(name, value) VALUES('inbox.stuck.episode', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(episode);
    return d.id;
  };
  const older = file(1, busy.address);
  const read = file(2, "cos");
  s.restart();
  s.tick();
  assert.equal(s.e.decision(older)!.state, "withdrawn");
  assert.equal(s.e.decision(read)!.state, "withdrawn", "the CoS has no unread: its card goes too");

  s.failFor.add("T-cos");
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  await s.kill("cos");
  const live = s.stuckCards()[0]!.id;
  s.db.prepare("UPDATE agents SET status = 'active' WHERE thread_id = 'T-cos'").run();
  const e = s.restart();
  assert.equal(e.decision(live)!.state, "asked", "a status from before the restart decides nothing");
  e.setStatus(s.cos.threadId, "idle");
  e.tick();
  assert.equal(e.decision(live)!.state, "asked", "once statuses are reconciled, the CoS is idle with a dead wake: kept");
  const revs = e.decision(live)!.rev;
  s.restart().tick();
  assert.equal(e.decision(live)!.rev, revs, "a second start changes nothing");
});

test("a Retry that restarts some inboxes keeps the same card open for a stopped CoS until it is started", async () => {
  const s = setup();
  const t = s.e.register("T-w1", "thread", "demo", s.lead.threadId);
  s.e.setStatus(t.threadId, "idle");
  s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  await s.run(4);
  s.e.setStatus(s.cos.threadId, "stopped");
  s.clock.t += STUCK_MS;
  s.tick();
  const card = s.stuckCards()[0]!;
  s.e.personAnswer(card.id, s.e.decision(card.id)!.rev, "1", null, "desktop");
  s.tick();
  assert.equal(s.wake(t.address)?.state, "pending", "the worker's wake was restarted");
  assert.deepEqual(s.stuckCards().map((c) => c.id), [card.id], "the stopped CoS still needs the owner");
  s.e.batch.ack(t, s.e.batch.read(t).cursor!);
  s.tick();
  assert.deepEqual(s.stuckCards().map((c) => c.id), [card.id]);
  const items = s.e.decision(card.id)!.request.blocks!.flatMap((b) => (b.kind === "list" ? b.items : []));
  assert.deepEqual(items.map((i) => i.label), ["cos"]);
  assert.match(items[0]!.meta!, /needs a Start/);
  assert.equal(s.allStuckCards(), 1);
  assert.equal(s.pushed.length, 0);
});

for (const how of ["setting", "restart"] as const) test(`turning batching off (${how}) and on mid-episode withdraws the card and closes the notice, and files one notice`, () => {
  const s = setup();
  const t = s.e.register("T-w1", "thread", "demo", "T-lead");
  s.e.setStatus(t.threadId, "idle");
  s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
  s.e.send(s.lead, "cos", "need a hand", null, null, { severity: "ACTION" });
  s.clock.t += STUCK_MS;
  s.tick();
  const card = s.stuckCards()[0]!;
  const notice = s.openNotices()[0]!;
  if (how === "setting") s.e.settings = { ...s.e.settings, batchInbox: false };
  else s.restart({ batchInbox: false });
  assert.equal(s.e.decision(card.id)!.state, "withdrawn");
  assert.equal(s.item(notice.id)!.state, "closed");
  s.e.settings = { ...s.e.settings, batchInbox: true };
  s.tick();
  const digest = s.e.batch.read(s.cos).text;
  assert.equal(digest.match(/no wake got read/g)?.length, 1, "one notice in the digest");
  assert.doesNotMatch(digest, new RegExp(notice.id));
  assert.equal(s.stuckCards().length, 1);
});

test("a notice the CoS closed unread with an outcome never makes the CoS look stuck once its list empties", () => {
  const s = setup();
  const t = s.e.register("T-w1", "thread", "demo", "T-lead");
  s.e.setStatus(t.threadId, "idle");
  s.e.send(s.lead, t.address, "please review", null, null, { severity: "ACTION" });
  s.e.setStatus(s.cos.threadId, "active");
  s.clock.t += STUCK_MS;
  s.tick();
  const notice = s.openNotices()[0]!;
  s.e.ack(s.cos, notice.id, "done", null);
  assert.equal(s.item(notice.id)!.state, "closed");
  s.e.batch.ack(t, s.e.batch.read(t).cursor!);
  s.tick();
  s.e.setStatus(s.cos.threadId, "idle");
  s.clock.t += STUCK_MS;
  s.tick();
  assert.equal(s.e.batch.read(s.cos).count, 0, "nothing left unread for the CoS");
  assert.equal(s.stuckCards().length, 0, "no owner card for a CoS with nothing to read");
});
