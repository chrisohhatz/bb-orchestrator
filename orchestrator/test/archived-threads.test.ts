import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Engine } from "../core/engine.ts";

function setup() {
  const db = new DatabaseSync(":memory:");
  const e = new Engine(db as never, { now: () => Date.parse("2026-11-15T01:00:00Z"), deliver: async () => ({ delivery: "held", why: "test" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const lead = e.register("T-la", "lead", "alpha");
  const w = e.register("T-w1", "thread", "alpha", "T-la");
  return { e, db, lead, w };
}

test("an archive observation retires a worker and keeps its closed mail in the audit trail", () => {
  const s = setup();
  const it = s.e.send(s.lead, s.w.address, "Still there?", null);
  s.e.setStatus("T-w1", "archived");
  assert.equal(s.e.agentByAddress(s.w.address), null, "the address is free");
  assert.equal(s.e.agents().some((a) => a.threadId === "T-w1"), false);
  const closed = s.e.items().find((item) => item.id === it.id);
  assert.equal(closed?.state, "closed");
  assert.match(closed?.note ?? "", /archived/);
  assert.ok(s.e.board().some((b) => b.kind === "archived" && b.ref === "T-w1"), "the Board says why it went");
  assert.equal(s.e.board().some((b) => b.kind === "resolved" && b.ref === "T-w1"), false, "no Archive button for a thread bb archived already");
  assert.match(s.e.resolve(s.lead, s.w.address, { holder: null, prMerged: false, lastReadAt: null }), /already resolved/);
});

test("re-registering a resolved worker gives its new address open mail", () => {
  const s = setup();
  const first = s.e.send(s.lead, s.w.address, "Earlier work", null);
  s.e.resolve(s.lead, s.w.address, {
    holder: s.w.threadId, prMerged: true, lastReadAt: null, worktree: { clean: true, inBase: true, why: "merged" },
  });
  assert.equal(s.e.items().find((item) => item.id === first.id)!.state, "closed");
  assert.equal(s.e.send(s.lead, s.w.address, "Late follow-up", null).state, "closed");
  const next = s.e.register(s.w.threadId, "thread", "alpha", s.lead.threadId);
  assert.notEqual(next.address, s.w.address);
  const pending = s.e.send(s.lead, next.address, "New work", null);
  s.e.tick();
  assert.equal(s.e.items().find((item) => item.id === pending.id)!.state, "pending");
  s.e.setStatus(next.threadId, "archived");
  const closed = s.e.items().find((item) => item.id === pending.id);
  assert.equal(closed?.state, "closed");
  assert.match(closed?.note ?? "", /archived/);
  assert.throws(() => s.e.send(s.lead, next.address, "Check new work", null), /no agent at/);
});

test("the orphan sweep keeps independent mail recoverable even at an explicitly retired address", () => {
  const s = setup();
  s.e.retire(s.w.threadId);
  s.db.prepare(`INSERT INTO items (id, sender, recipient, kind, body, needs_ack, state, attempts, created_at)
    VALUES ('i-orphan', ?, ?, 'message', 'Waiting mail', 1, 'pending', 0, 1)`).run(s.lead.address, s.w.address);
  s.e.tick();
  assert.equal(s.e.deadLetters()[0]!.id, "i-orphan");
});

test("an archived lead keeps its role: a project's lead comes back with its project", () => {
  const s = setup();
  s.e.setStatus("T-la", "archived");
  assert.equal(s.e.agentByThread("T-la")?.status, "archived");
});

test("a closed PR is no substitute for the thread's report: with none, resolve is refused", () => {
  const s = setup();
  assert.throws(() => s.e.resolve(s.lead, s.w.address, { holder: s.w.threadId, prMerged: false, prClosed: true, lastReadAt: null, worktree: { clean: true, inBase: false, why: "its branch is pushed (origin/feat)" } }), /closed and it has no report/);
  s.e.report(s.w, "Dropped", "Closed 9: the fix landed in 8.", null);
  assert.match(s.e.resolve(s.lead, s.w.address, { holder: s.w.threadId, prMerged: false, prClosed: true, lastReadAt: null, worktree: { clean: true, inBase: false, why: "its branch is pushed (origin/feat)" } }), /closed without merging/);
});
