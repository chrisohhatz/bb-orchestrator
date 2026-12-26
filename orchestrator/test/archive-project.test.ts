// Archiving a project when the owner is done with it. bb's archive takes every descendant with it and removes their
// worktrees after a grace period, so the bb step may archive a thread only when nothing would be lost: uncommitted
// work, unpushed commits and an open PR keep the worktree, and the lead is never archived while a child is left (that
// would archive the child too). Work in flight refuses the archive unless forced, and restoring starts the lead on its
// newest handoff.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Engine, type DeliverResult } from "../core/engine.ts";
import { type Candidate, cascadeFrom, type Facts, inFlightLines, inFlightRefusal, type Link, restoreLead, settleInBb } from "../core/archive-project.ts";
import type { Verdict } from "../core/clean.ts";
import { testScratchDir } from "./scratch.ts";

const SCRATCH = testScratchDir();
mkdirSync(SCRATCH, { recursive: true });
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const CLEAN: Verdict = { clean: true, inBase: true, why: "its branch is in main" };
const DIRTY: Verdict = { clean: false, kind: "dirty", why: "uncommitted changes in 1 file(s): a.ts" };
const UNPUSHED: Verdict = { clean: false, kind: "unpushed", why: "2 commit(s) not in main and feat isn't pushed: c0, c1" };

type World = { facts: Record<string, Partial<Facts>>; children: Record<string, string[]>; refuse?: Set<string>; noStop?: Set<string> };

/** A fake bb: archiving a thread drops it from its parent's children, as bb's archive does. */
function bb(w: World) {
  const calls: string[] = [];
  const archivedNow = new Set<string>();
  const ports = {
    facts: async (c: Candidate): Promise<Facts> => {
      calls.push(`facts ${c.threadId}`);
      return { archived: false, status: "idle", worktree: c.lead ? null : CLEAN, worktreePath: c.lead ? null : `/wt/${c.threadId}`, openPr: null, prUnread: null, ...w.facts[c.threadId] };
    },
    dependents: async (id: string) => (w.children[id] ?? []).filter((k) => !archivedNow.has(k)),
    archive: async (id: string) => {
      if (w.refuse?.has(id)) throw new Error("bb said no");
      calls.push(`archive ${id}`);
      archivedNow.add(id);
    },
    stop: async (id: string) => {
      if (w.noStop?.has(id)) throw new Error("host unreachable");
      calls.push(`stop ${id}`);
    },
    hide: async (id: string) => void calls.push(`hide ${id}`),
  };
  return { ports, calls };
}

const lead: Candidate = { threadId: "L", address: "lead:demo", lead: true };
const t = (n: number): Candidate => ({ threadId: `T${n}`, address: `thread:demo:${n}`, lead: false });

test("a clean merged thread is archived; a dirty one keeps its worktree, stopped and hidden; the lead is hidden, not archived", async () => {
  const { ports, calls } = bb({ facts: { T2: { worktree: DIRTY } }, children: { L: ["T1", "T2"] } });
  const r = await settleInBb([lead, t(1), t(2)], ports);
  assert.deepEqual(r.archived, ["T1"]);
  assert.deepEqual(r.kept.map((k) => [k.threadId, k.reason.split(":")[0]]), [["T2", "dirty"], ["L", "live children"]]);
  assert.equal(r.kept[0]!.worktree, "/wt/T2", "the Steward is told which worktree stays");
  assert.match(r.kept[1]!.reason, /live children: T2/);
  assert.ok(!calls.includes("archive T2"), "archiving the dirty thread would remove its uncommitted work");
  assert.ok(!calls.includes("archive L"), "archiving the lead would archive its kept child with it");
  for (const id of ["T2", "L"]) assert.ok(calls.includes(`stop ${id}`) && calls.includes(`hide ${id}`), `${id} is stopped and hidden`);
});

test("an unpushed branch and an open PR keep the thread", async () => {
  const pr = "https://github.com/o/r/pull/7";
  const { ports, calls } = bb({ facts: { T1: { worktree: UNPUSHED }, T2: { openPr: pr } }, children: { L: ["T1", "T2"] } });
  const r = await settleInBb([lead, t(1), t(2)], ports);
  assert.deepEqual(r.archived, []);
  assert.match(r.kept.find((k) => k.threadId === "T1")!.reason, /^unpushed: 2 commit/);
  assert.equal(r.kept.find((k) => k.threadId === "T2")!.reason, `open PR ${pr}`);
  assert.ok(!calls.some((c) => c.startsWith("archive")));
});

test("an unreadable git status or PR state keeps the thread: a false clean would lose work", async () => {
  const { ports } = bb({ facts: { T1: { worktree: { clean: false, kind: "unread", why: "its git status couldn't be read (boom)" } }, T2: { prUnread: "gh isn't logged in" } }, children: { L: ["T1", "T2"] } });
  const r = await settleInBb([lead, t(1), t(2)], ports);
  assert.match(r.kept[0]!.reason, /^git status unread/);
  assert.equal(r.kept[1]!.reason, "PR state unread: gh isn't logged in", "an open PR it couldn't see would go with the worktree");
  assert.deepEqual(r.archived, []);
});

test("work that appears after the first read is caught by the read just before the archive", async () => {
  const { ports, calls } = bb({ facts: {}, children: { L: ["T1"] } });
  const facts = ports.facts;
  let reads = 0;
  ports.facts = async (c) => (c.threadId === "T1" && reads++ > 0 ? { ...(await facts(c)), worktree: DIRTY } : facts(c));
  const r = await settleInBb([lead, t(1)], ports);
  assert.deepEqual(r.archived, []);
  assert.match(r.kept[0]!.reason, /^dirty/);
  assert.ok(!calls.includes("archive T1"));
});

test("a thread that couldn't be stopped is kept, and a failed stop of a kept thread is reported, not called stopped", async () => {
  const { ports, calls } = bb({ facts: {}, children: { L: ["T1"] }, noStop: new Set(["T1"]) });
  const r = await settleInBb([lead, t(1)], ports);
  assert.deepEqual(r.archived, []);
  assert.equal(r.kept[0]!.reason, "its stop failed before the checks (host unreachable); not stopped (host unreachable)");
  assert.ok(!calls.includes("archive T1"), "a turn could still start in it and write to its worktree");
});

test("the lead stays while a child bb refused to archive, or a child outside the project's agents is left", async () => {
  {
    const { ports, calls } = bb({ facts: {}, children: { L: ["T1"] }, refuse: new Set(["T1"]) });
    const r = await settleInBb([lead, t(1)], ports);
    assert.match(r.kept.find((k) => k.threadId === "T1")!.reason, /not archived \(bb said no\)/);
    assert.match(r.kept.find((k) => k.threadId === "L")!.reason, /live children: T1/);
    assert.ok(!calls.includes("archive L"));
  }
  {
    // a hidden handoff predecessor is still the lead's bb child
    const { ports, calls } = bb({ facts: {}, children: { L: ["T1", "OLD"] } });
    const r = await settleInBb([lead, t(1)], ports);
    assert.deepEqual(r.archived, ["T1"]);
    assert.equal(r.kept[0]!.reason, "live children: OLD");
    assert.ok(!calls.includes("archive L"));
  }
});

test("when every child is safe, children go first and the lead is archived last", async () => {
  // T1 is T2's bb parent and comes first in the list: it waits for T2
  const { ports, calls } = bb({ facts: {}, children: { L: ["T1"], T1: ["T2"] } });
  const r = await settleInBb([lead, t(1), t(2)], ports);
  assert.deepEqual(r.archived, ["T2", "T1", "L"]);
  assert.deepEqual(r.kept, []);
  assert.deepEqual(calls.filter((c) => c.startsWith("archive")), ["archive T2", "archive T1", "archive L"]);
});

test("every agent is stopped before anything is read, and one still mid-turn after its stop is kept", async () => {
  const { ports, calls } = bb({ facts: { T2: { status: "stopping" } }, children: { L: ["T1", "T2"] } });
  const r = await settleInBb([lead, t(1), t(2)], ports);
  const firstRead = calls.findIndex((c) => c.startsWith("facts"));
  for (const id of ["T1", "T2", "L"]) assert.ok(calls.indexOf(`stop ${id}`) < firstRead, `${id} stopped before the checks: no new turn can dirty a checked worktree`);
  assert.deepEqual(r.archived, ["T1"]);
  assert.equal(r.kept.find((k) => k.threadId === "T2")!.reason, "mid-turn (stopping)");
});

test("the cascade bb's archive would take: lifecycle dependents, children and hidden source threads, through archived ones", async () => {
  const live: Link[] = [
    { id: "R" },
    { id: "kid", parentThreadId: "R" },
    { id: "side", lifecycleOwnerThreadId: "R" },
    { id: "fork", sourceThreadId: "R", visibility: "hidden" },
    { id: "shown", sourceThreadId: "R", visibility: "visible" },
    { id: "deep", parentThreadId: "ARCH" },
    { id: "gone", parentThreadId: "DELETED" },
    { id: "other", parentThreadId: "X" },
  ];
  const others: Record<string, Link | null> = { ARCH: { id: "ARCH", parentThreadId: "R" }, DELETED: null, X: { id: "X" } };
  const got = await cascadeFrom("R", live, async (id) => others[id]!);
  assert.deepEqual(got.sort(), ["deep", "fork", "kid", "side"], "a visible thread forked from it stays; one under an archived child goes");
  await assert.rejects(
    cascadeFrom("R", [{ id: "a", parentThreadId: "P" }], async () => {
      throw new Error("bb is down");
    }),
    /bb is down/,
    "an unreadable link keeps the root: it might lead to it",
  );
});

test("a thread bb already archived is counted, not archived again", async () => {
  const { ports, calls } = bb({ facts: { T1: { archived: true } }, children: { L: [] } });
  const r = await settleInBb([lead, t(1)], ports);
  assert.deepEqual(r.already, ["T1"]);
  assert.deepEqual(r.archived, ["L"]);
  assert.ok(!calls.includes("archive T1"));
});

function setup() {
  const db = new DatabaseSync(":memory:");
  const e = new Engine(db as never, { now: () => Date.parse("2026-12-02T10:00:00Z"), deliver: async (): Promise<DeliverResult> => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} }, { batchInbox: false });
  e.register("T-cos", "cos", null);
  e.register("T-st", "steward", null);
  const la = e.register("T-la", "lead", "alpha");
  const lb = e.register("T-lb", "lead", "beta");
  const w = e.register("T-w1", "thread", "alpha", "T-la");
  return { e, la, lb, w };
}

test("work in flight refuses the archive and lists it: a PR wait, a go given and not carried out; unanswered cards and another project's don't count", () => {
  const s = setup();
  assert.deepEqual(inFlightLines({ midTurn: [], unread: [], ...s.e.archiveInFlight("alpha") }), []);
  const msg = s.e.send(s.w, "lead:alpha", "PR is up", null);
  s.e.ack(s.la, msg.id, "done", "merge when green", { pr: "https://github.com/o/r/pull/9", when: "green" });
  const plan = s.e.ask(s.la, { title: "Plan", question: "Start two?", options: [{ label: "Go" }, { label: "Wait" }], kind: "plan", threads: 2 });
  const q = s.e.ask(s.la, { title: "Publish?", question: "Publish the page?", options: [{ label: "Yes" }, { label: "No" }] });
  s.e.ask(s.lb, { title: "Beta plan", question: "Start one?", options: [{ label: "Go" }, { label: "Wait" }], kind: "plan", threads: 1 });
  assert.deepEqual(s.e.archiveInFlight("alpha").gos, [], "an unanswered card is withdrawn by the archive, not a go in flight");
  for (const d of [plan, q]) {
    s.e.triageAskPerson(s.e.agentByAddress("cos")!, d.id, { question: d.request.question, options: d.request.options.map((o) => ({ label: o.label })), allowText: false });
    s.e.personAnswer(d.id, s.e.needsYou().cards.find((c) => c.id === d.id)!.rev, "1", null, "desktop");
  }
  const f = s.e.archiveInFlight("alpha");
  assert.equal(f.waits.length, 1);
  assert.deepEqual(f.gos.map((g) => [g.id, g.why]), [
    [plan.id, "approved, 2 of its 2 thread(s) not started"],
    [q.id, "answered, not yet acked by lead:alpha"],
  ]);
  s.e.ack(s.la, q.id, "done", "published");
  s.e.ack(s.la, plan.id, "done", "started");
  assert.deepEqual(s.e.archiveInFlight("alpha").gos.map((g) => g.id), [plan.id], "acked, but its threads aren't all started: still a go in flight");
  const one = s.e.reserveSpawn(s.la, plan.id);
  s.e.confirmSpawn(one, "T-w2");
  s.e.reserveSpawn(s.la, plan.id);
  assert.equal(s.e.archiveInFlight("alpha").gos[0]!.why, "approved, 1 of its 2 thread(s) not started (1 being spawned)", "a reservation is a spawn in flight, not a started thread");
  const why = inFlightRefusal("alpha", inFlightLines({ midTurn: [{ address: "thread:alpha:1", status: "active" }], unread: [{ address: "thread:alpha:2", why: "bb is down" }], ...f }));
  assert.match(why, /thread:alpha:1 is mid-turn \(active\)/);
  assert.match(why, /thread:alpha:2's state couldn't be read \(bb is down\)/);
  assert.match(why, /lead:alpha's PR wait w-\w+ on https:\/\/github.com\/o\/r\/pull\/9/);
  assert.match(why, new RegExp(`${plan.id} "Plan": approved`));
  assert.match(why, /force=true/);
});

test("archiving closes the project's PR waits, and tells the other leads and the Steward which worktrees were kept", () => {
  const s = setup();
  const msg = s.e.send(s.w, "lead:alpha", "PR is up", null);
  s.e.ack(s.la, msg.id, "done", "merge when green", { pr: "https://github.com/o/r/pull/9", when: "green" });
  s.e.archiveProject("alpha", "cos");
  assert.deepEqual(s.e.archiveInFlight("alpha").waits, [], "a retired owner's wait would wake nobody");
  s.e.archiveNotices("alpha", "cos", "alpha is archived.", ["thread:alpha:1 (T-w1): dirty: x; worktree /wt/1"]);
  const items = s.e.items();
  assert.ok(items.some((i) => i.recipient === "lead:beta" && i.body === "alpha is archived." && !i.needsAck));
  assert.ok(!items.some((i) => i.recipient === "lead:alpha" && i.body === "alpha is archived."));
  const st = items.find((i) => i.recipient === "steward" && i.body.includes("/wt/1"));
  assert.ok(st && st.needsAck, "the Steward acts on it under its card rules");
});

test("restore starts the lead in its project folder on its newest handoff, and refuses a project that isn't archived", async () => {
  const root = mkdtempSync(join(SCRATCH, "restore-"));
  roots.push(root);
  const repo = join(root, "repo");
  const folder = join(root, "projects", "alpha");
  mkdirSync(repo);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "PROJECT.md"), `# alpha\n\n## Repos\n- \`${repo}\`, base \`main\`\n`);
  writeFileSync(join(folder, "handoff-2026-11-30.md"), "old");
  writeFileSync(join(folder, "handoff-2026-12-01.md"), "new");
  utimesSync(join(folder, "handoff-2026-11-30.md"), new Date("2026-11-30"), new Date("2026-11-30"));
  utimesSync(join(folder, "handoff-2026-12-01.md"), new Date("2026-12-01"), new Date("2026-12-01"));
  let archivedAt: number | null = null;
  const spawned: { folder: string; prompt: string }[] = [];
  const ports = {
    engine: { checkStart: () => "lead:alpha", monForStart: () => null, project: () => ({ mode: "active" as const, archivedAt }) },
    projectsDir: join(root, "projects"),
    memoryFolder: () => undefined,
    memoryState: "off",
    briefDir: join(import.meta.dirname, "..", "briefs"),
    owner: "Robin",
    bbProject: async () => ({ projectId: "p", hostId: "h" }),
    spawn: async (x: { folder: string; prompt: string }) => (spawned.push(x), { threadId: "T-new", address: "lead:alpha", mon: null }),
  };
  await assert.rejects(restoreLead(ports, "alpha"), /isn't archived/);
  assert.equal(spawned.length, 0);
  archivedAt = 1;
  await restoreLead(ports, "alpha");
  assert.equal(spawned[0]!.folder, folder);
  assert.ok(spawned[0]!.prompt.trimEnd().endsWith(`Read ${join(folder, "handoff-2026-12-01.md")} before anything else.`), "the newest handoff, whatever its age");
});
