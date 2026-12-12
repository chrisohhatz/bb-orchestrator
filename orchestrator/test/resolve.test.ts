import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../server.ts";
import { Engine, ORPHAN_SETTLE_MS } from "../core/engine.ts";
import { prune } from "../core/retention.ts";

type Thread = { id: string; projectId: string; environmentId: string | null; providerId?: string; title: string; lastReadAt: number | null; latestAttentionAt: null; status: string; archivedAt: number | null };
type Tool = { name: string; execute: (p: unknown, ctx: { threadId: string }) => Promise<{ content: { text: string }[]; isError?: boolean }> };

/** bb--git workspaceStatus for a worktree with these uncommitted files and this many commits not in `base`. */
const status = (files: string[], ahead: number, base = "main") => ({
  outcome: "available",
  workspace: {
    workingTree: { hasUncommittedChanges: files.length > 0, state: files.length ? "dirty" : "clean", fileCount: files.length, files: files.map((path) => ({ path })) },
    checkout: { kind: "branch", branchName: "feat" },
    branch: { currentBranch: "feat", defaultBranch: "main" },
    mergeBase: { mergeBaseBranch: base, aheadCount: ahead, hasCommittedUnmergedChanges: ahead > 0, squashMergeCheckComplete: true, commits: Array.from({ length: ahead }, (_, i) => ({ shortSha: `c${i}`, subject: `work ${i}` })) },
  },
});

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** The real plugin on a fake host: lead T-lead and its thread T-w (thread:demo:1) in env E1, merged locally into main. */
async function host({ reported = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "orch-resolve-"));
  roots.push(root);
  const worktree = join(root, "wt");
  mkdirSync(worktree);
  execFileSync("git", ["-C", worktree, "init", "-q"]);
  const db = Object.assign(new DatabaseSync(join(root, "data.db")), { name: join(root, "data.db") });
  const pre = new Engine(db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  pre.register("T-lead", "lead", "demo");
  pre.register("T-w", "thread", "demo", "T-lead");
  pre.setEnvironment("T-w", "E1");
  if (reported) pre.report(pre.agentByThread("T-w")!, "Done", "merged into main", null); // a local merge resolves once the thread reported
  const threads = new Map<string, Thread>();
  const gone = new Set<string>(); // bb answers 404 for these; any other unknown id is a plain lookup failure
  const th = (id: string, environmentId: string | null) => threads.set(id, { id, projectId: "P1", environmentId, title: id, lastReadAt: null, latestAttentionAt: null, status: "idle", archivedAt: null });
  th("T-lead", "E0");
  th("T-w", "E1");
  // a reading, or a function of the workspaceStatus input (the base it compares with)
  const git = { E1: status([], 0) as unknown };
  const remotes: string[] = []; // none: a local-only repo
  const cap = { n: 1000 };
  const env = { mergeBaseBranch: null as string | null, status: "ready" as string | undefined, path: worktree as string | null, hostId: "H1" as string | null, missing: false, error: null as unknown };
  let primaryHost: string | null | Error = "H1";
  const prs: Record<string, unknown> = {}; // no PR: this project merges locally
  const rec = { archived: [] as string[], hidden: [] as string[], stopped: [] as string[], prompts: [] as string[], parented: [] as { threadId: string; parentThreadId: string; parentNotifications?: string }[], gitCalls: [] as string[], spawns: [] as { providerId: string; prompt: string; environment: { type: string; hostId?: string } }[], targets: [] as { hostId?: string; projectId?: string }[] };
  const tools = new Map<string, Tool>();
  let cliRun: ((argv: string[], ctx: { threadId: string | null; cwd: string | null }) => Promise<{ exitCode: number; stdout: string; stderr?: string }>) | null = null;
  const noop: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : noop), apply: () => noop });
  const sdk = {
    system: {
      config: async () => {
        if (primaryHost instanceof Error) throw primaryHost;
        return { primaryHostId: primaryHost };
      },
    },
    providers: { models: async (target: { hostId?: string; projectId?: string }) => { rec.targets.push(target); return { modelLoadError: null, providers: [{ id: "codex", available: true }, { id: "claude-code", available: true }], models: [{ id: "gpt-6-astra", model: "gpt-6-astra", isDefault: true, routeProviderId: "codex" }, { id: "claude-opus-5-5", model: "claude-opus-5-5", isDefault: true, routeProviderId: "claude-code" }] }; } },
    threads: {
      get: async ({ threadId }: { threadId: string }) => {
        const t = threads.get(threadId);
        if (gone.has(threadId)) throw Object.assign(new Error("Thread not found"), { status: 404, code: "thread_not_found" });
        if (!t) throw new Error(`no thread ${threadId}`);
        return t;
      },
      list: async ({ archived, offset = 0 }: { archived?: boolean; offset?: number }) => (offset ? [] : [...threads.values()].filter((t) => archived === undefined || !!t.archivedAt === archived)),
      archive: async ({ threadId }: { threadId: string }) => {
        rec.archived.push(threadId);
        threads.get(threadId)!.archivedAt = Date.now();
        return { ok: true, archivedThreadIds: [threadId] };
      },
      update: async (u: { threadId: string; visibility?: string; parentThreadId?: string; parentNotifications?: string }) => {
        if (u.visibility === "hidden") rec.hidden.push(u.threadId);
        if (u.parentThreadId) rec.parented.push({ threadId: u.threadId, parentThreadId: u.parentThreadId, parentNotifications: u.parentNotifications });
        return {};
      },
      stop: async ({ threadId }: { threadId: string }) => void rec.stopped.push(threadId),
      spawn: async (request: { providerId: string; prompt: string; environment: { type: string; hostId?: string } }) => {
        rec.spawns.push(request);
        rec.prompts.push(request.prompt);
        th("T-succ", "E1");
        return { id: "T-succ" };
      },
      updatePluginMetadata: async () => ({}),
    },
    environments: {
      get: async ({ environmentId }: { environmentId: string }) => {
        if (environmentId === "E1" && env.error) throw env.error;
        if (environmentId === "E1" && env.missing) throw Object.assign(new Error("HTTP 404: Environment not found"), { status: 404, code: "environment_not_found" });
        return { id: environmentId, path: environmentId === "E1" ? env.path : worktree, hostId: environmentId === "E1" ? env.hostId : "H1", mergeBaseBranch: env.mergeBaseBranch, status: env.status };
      },
    },
    hosts: { list: async () => [
      { id: "H1", name: "Mac", status: "connected", lifecycle: { phase: "active" } },
      { id: "H2", name: "Factory", status: "connected", lifecycle: { phase: "active" } },
      { id: "H3", name: "Offline", status: "disconnected", lifecycle: { phase: "active" } },
      { id: "H4", name: "Twin", status: "connected", lifecycle: { phase: "active" } },
      { id: "H5", name: "Twin", status: "connected", lifecycle: { phase: "active" } },
    ] },
    plugins: {
      callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: { environmentId?: string } }) => {
        if (pluginId === "bb--github-pr-status") return prs;
        if (pluginId !== "bb--git") throw new Error(`unexpected rpc ${pluginId}.${method}`);
        rec.gitCalls.push(method);
        if (method === "refresh") return { ok: true };
        // like bb--git: at most `cap` rows unless a query names the branch
        if (method === "branches") return { branches: ["main", "feat"], remoteBranches: (input as { query?: string }).query ? remotes.filter((r) => r.includes((input as { query: string }).query)) : remotes.slice(0, cap.n) };
        if (method === "workspaceStatus") {
          const g = git[input.environmentId as "E1"];
          return typeof g === "function" ? g(input) : g;
        }
        throw new Error(`unexpected ${method}`);
      },
    },
  };
  const bb: any = new Proxy(
    {},
    {
      get(_t, k) {
        if (k === "pluginId") return "orchestrator";
        if (k === "settings")
          return {
            define: (schema: Record<string, { default: unknown }>) => {
              const v: any = Object.fromEntries(Object.entries(schema).map(([key, d]) => [key, d.default]));
              Object.assign(v, { stateDir: join(root, "state"), projectsDir: join(root, "projects"), memoryConfig: "", diskPath: root });
              return { get: async () => v, onChange: () => {} };
            },
          };
        if (k === "storage") return { database: () => db, kv: noop };
        if (k === "agents") return { registerTool: (t: Tool) => tools.set(t.name, t), configure: () => {}, contributeInstructions: () => {} };
        if (k === "sdk") return sdk;
        if (k === "cli") return { register: (c: { run: typeof cliRun }) => (cliRun = c.run) };
        return noop;
      },
    },
  );
  await plugin(bb);
  const call = async (name: string, p: unknown) => (await tools.get(name)!.execute(p, { threadId: "T-lead" })).content[0]!.text;
  const roleOf = (id: string) => (db.prepare("SELECT retired_at FROM agents WHERE thread_id = ?").get(id) as { retired_at: number | null }).retired_at === null;
  const cli = async (argv: string[], threadId: string | null) => {
    const r = await cliRun!(argv, { threadId, cwd: null });
    return { stdout: r.stdout, stderr: r.stderr ?? "" };
  };
  return { call, cli, rec, git, remotes, cap, env, prs, roleOf, worktree, threads, gone, pre, db, root, setPrimaryHost: (v: string | null | Error) => (primaryHost = v) };
}

test("a dirty worktree is refused with the reason, and nothing is archived", async () => {
  const h = await host();
  h.git.E1 = status(["src/a.ts"], 2);
  const out = await h.call("orch_resolve", { to: "thread:demo:1" });
  assert.match(out, /isn't clean: uncommitted changes in 1 file\(s\): src\/a\.ts/);
  assert.deepEqual(h.rec.archived, []);
  assert.equal(h.roleOf("T-w"), true, "the thread keeps its role to finish the work");
  h.git.E1 = status([], 2);
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /2 commit\(s\) not in main and there is no remote: c0 work 0, c1 work 1/);
  assert.deepEqual(h.rec.archived, []);
});

test("a clean thread merged locally, with no PR and its report unread, is resolved and archived", async () => {
  const h = await host();
  const out = await h.call("orch_resolve", { to: "thread:demo:1" });
  assert.match(out, /Resolved thread:demo:1 \(its branch is in main/);
  assert.deepEqual(h.rec.archived, ["T-w"]);
  assert.equal(h.roleOf("T-w"), false);
});

const reviewReport = "Review complete\nNo issues found.";
const resolveWithReportCases = [
  { name: "ACP with no PR and a report", expected: /Resolved thread:demo:1/, resolves: true },
  { name: "ACP with no PR and no report", omitReport: true, expected: /has no report: it reports with orch_report first/ },
  { name: "non-ACP with a report", providerId: "codex", expected: /report= is only for ACP threads; the thread must call orch_report/ },
  { name: "ACP with an open PR and a report", pr: "open", expected: /open PR.*merged or closed.*handed_off/ },
  { name: "ACP with an open PR and its branch in base", pr: "open", inBase: true, expected: /open PR.*merged or closed.*handed_off/ },
  { name: "ACP with no PR reading and a report", unreadablePr: true, expected: /PR state couldn't be confirmed/ },
  { name: "ACP with a dirty worktree and a report", dirty: true, expected: /isn't clean: uncommitted changes in 1 file\(s\): src\/a\.ts/ },
  { name: "ACP with a closed PR and a report", pr: "closed", expected: /its PR was closed without merging and it has reported/, resolves: true },
  { name: "ACP with a merged PR and a report", pr: "merged", expected: /its PR is merged/, resolves: true },
  { name: "ACP with a handed-off PR and a report", pr: "open", handoff: true, expected: /its open PR is handed off to Morgan/, resolves: true },
];

for (const c of resolveWithReportCases) {
  test(`orch_resolve report: ${c.name}`, async () => {
    const h = await host({ reported: false });
    const to = "thread:demo:1";
    h.threads.get("T-w")!.providerId = c.providerId ?? "acp-muse-ember-sbx";
    const pr = "https://github.com/o/r/pull/9";
    if (!c.unreadablePr) h.prs.E1 = c.pr ? { outcome: "available", pullRequest: { url: pr, number: 9, state: c.pr } } : { outcome: "absent" };
    if (c.pr && !c.inBase) {
      h.remotes.push("origin/feat");
      h.git.E1 = (input: { mergeBaseBranch?: string }) => (input.mergeBaseBranch === "origin/feat" ? status([], 0, "origin/feat") : status([], 3));
    }
    if (c.dirty) h.git.E1 = status(["src/a.ts"], 0);
    const out = await h.call("orch_resolve", { to, report: c.omitReport ? undefined : reviewReport, handed_off: c.handoff ? { pr, owner: "Morgan" } : undefined });
    assert.match(out, c.expected);
    assert.deepEqual(h.rec.archived, c.resolves ? ["T-w"] : []);
    assert.equal(h.roleOf("T-w"), !c.resolves);
    const reports = h.pre.board().filter((row) => row.kind === "report" && row.from === to);
    assert.deepEqual(reports.map((row) => row.body), c.resolves ? [reviewReport] : []);
    assert.equal(h.pre.lastReport(to), c.resolves ? "Review complete" : null);
    assert.deepEqual(h.pre.projectBook("demo").done.filter((row) => row.kind === "report").map((row) => row.text), c.resolves ? ["Review complete"] : []);
  });
}

test("role clear leaves a running worker's waiting mail and later sends as dead letters", async () => {
  const h = await host();
  const to = "thread:demo:1";
  h.threads.get("T-w")!.status = "active";
  h.pre.setStatus("T-w", "active");
  const waiting = h.pre.send(h.pre.agentByThread("T-lead")!, to, "Waiting work", null, null, { severity: "INFO" });
  const cleared = await h.cli(["role", "clear", "T-w"], null);
  assert.match(cleared.stdout, /cleared T-w/);
  assert.equal(h.roleOf("T-w"), false);
  assert.equal(h.threads.get("T-w")!.status, "active");
  assert.deepEqual(h.rec.stopped, []);
  assert.deepEqual(h.rec.archived, []);
  assert.match(await h.call("orch_send", { to, text: "Later work" }), /CoS's dead letters/);
  const letters = h.pre.deadLetters().filter((item) => item.recipient === to);
  assert.deepEqual(new Set(letters.map((item) => item.body)), new Set(["Waiting work", "Later work"]));
  assert.ok(letters.every((item) => item.outcome === null && item.note?.endsWith("(its role was cleared)")));
  assert.ok(letters.some((item) => item.id === waiting.id));
});

test("untracked handoff-*.md and report.md don't block resolve; archiving keeps copies of them and of outputs recorded in the worktree", async () => {
  const h = await host();
  writeFileSync(join(h.worktree, "handoff-2026-11-14.md"), "# handoff\n");
  writeFileSync(join(h.worktree, "report.md"), "# report\n");
  writeFileSync(join(h.worktree, "proof.png"), "png");
  const notes = [{ path: "handoff-2026-11-14.md", status: "??" }, { path: "report.md", status: "??" }];
  const s = status([], 0) as any;
  Object.assign(s.workspace.workingTree, { hasUncommittedChanges: true, state: "untracked", fileCount: 2, files: notes });
  h.git.E1 = s;
  const { output } = h.pre.addOutput(h.pre.agentByThread("T-w")!, { title: "proof", kind: "image", path: join(h.worktree, "proof.png"), url: null, note: null }, { roots: [h.worktree], hostId: "H1" });
  const out = await h.call("orch_resolve", { to: "thread:demo:1" });
  assert.match(out, /Resolved thread:demo:1 .*Archived T-w\./);
  // bb removes the worktree about 5 minutes after the archive: the notes and the output must survive it
  const kept = join(h.root, "state", "threads", "T-w");
  assert.equal(readFileSync(join(kept, "handoff-2026-11-14.md"), "utf8"), "# handoff\n");
  assert.equal(readFileSync(join(kept, "report.md"), "utf8"), "# report\n");
  const moved = (h.db.prepare("SELECT path FROM outputs WHERE id = ?").get(output.id) as { path: string }).path;
  assert.equal(moved, join(kept, "outputs", "proof.png"), "the Outputs tab opens the copy, not the worktree");
  assert.equal(readFileSync(moved, "utf8"), "png");
  const row = h.db.prepare("SELECT body FROM board WHERE kind = 'archived' AND ref = 'T-w'").get() as { body: string };
  assert.match(row.body, /Kept handoff-2026-11-14\.md, report\.md, 1 output\(s\) in .*threads\/T-w\./);
  rmSync(h.worktree, { recursive: true });
  assert.ok(existsSync(moved), "the copy outlives the worktree");
});

test("any other untracked file still refuses, naming it, and nothing is copied or archived", async () => {
  const h = await host();
  const s = status([], 0) as any;
  Object.assign(s.workspace.workingTree, { hasUncommittedChanges: true, state: "untracked", fileCount: 2, files: [{ path: "report.md", status: "??" }, { path: "scratch.log", status: "??" }] });
  h.git.E1 = s;
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: uncommitted changes in 1 file\(s\): scratch\.log/);
  assert.deepEqual(h.rec.archived, []);
  assert.equal(existsSync(join(h.root, "state", "threads", "T-w")), false);
});

test("a thread bb already archived, or with no worktree, isn't refused for good: nothing there is left to lose", async () => {
  const h = await host();
  h.git.E1 = { outcome: "unavailable", reason: "missing", message: "the worktree is gone" };
  h.threads.get("T-w")!.lastReadAt = Date.now() + 1000; // the owner read its report: the gate passes, only the worktree check is left
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: its git status is unavailable \(the worktree is gone\)/);
  h.threads.get("T-w")!.archivedAt = Date.now();
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /Resolved thread:demo:1 .*bb already archived it.*\. bb had already archived it\. Post an update with orch_status/);
  assert.deepEqual(h.rec.archived, [], "bb archived it already: no second archive");
  assert.equal(h.roleOf("T-w"), false);
});

test("a handoff hides its predecessor at once; resolving the successor archives both, predecessor first", async () => {
  const h = await host();
  writeFileSync(join(h.worktree, "handoff-2026-11-14.md"), "# handoff\n");
  const out = await h.call("orch_handoff", { to: "thread:demo:1", file: "handoff-2026-11-14.md", provider: "codex" });
  assert.match(out, /T-w is stopped and hidden/);
  assert.deepEqual(h.rec.stopped, ["T-w"]);
  assert.deepEqual(h.rec.hidden, ["T-w"], "the stopped predecessor leaves the sidebar now, not at resolve");
  assert.deepEqual(h.rec.archived, [], "and is not archived: it shares the successor's worktree");
  assert.doesNotMatch(h.rec.prompts[0]!, /scoping thread/, "a thread started for no scoping task isn't told it is one");
  // the successor gets the level orch_spawn_thread sets: under "auto", bb woke the lead at every turn end of a
  // handed-off successor (seen live, 2026-11-24), outside the plugin's inbox and its wake gap
  assert.deepEqual(h.rec.parented, [{ threadId: "T-succ", parentThreadId: "T-lead", parentNotifications: "stuck" }]);
  const res = await h.call("orch_resolve", { to: "thread:demo:1" });
  assert.match(res, /Archived T-w, T-succ/);
  assert.deepEqual(h.rec.archived, ["T-w", "T-succ"]);
});

// 1.13.0: a scoping thread handed to another provider must still know it is one (read-only, questions to its lead,
// findings in one file); without the section the successor would take the handoff file as build work.
test("a handoff of a scoping thread keeps the scoping text in its successor's prompt, and the successor plans the task", async () => {
  const h = await host();
  const lead = h.pre.agentByThread("T-lead")!;
  const t = h.pre.openTask(lead, "Export format");
  h.db.prepare(`INSERT INTO spawns (thread_id, plan_id, via, lead, created_at, scope_task) VALUES ('T-w', NULL, 'plan', 'lead:demo', ?, ?)`).run(Date.now(), t.id);
  assert.equal(h.pre.taskPlanner(t.id)?.threadId, "T-w");
  writeFileSync(join(h.worktree, "handoff-2026-11-14.md"), "# handoff\n");
  assert.match(await h.call("orch_handoff", { to: "thread:demo:1", file: "handoff-2026-11-14.md", provider: "codex" }), /T-w is stopped/);
  const prompt = h.rec.prompts[0]!;
  assert.match(prompt, /^You take over thread:demo:1 \(from thread T-w\)/, "the takeover text comes first");
  assert.match(prompt, new RegExp(`## You are the scoping thread for demo's task "Export format" \\(${t.id}\\)`));
  assert.match(prompt, /read-only investigation/);
  assert.equal(h.pre.taskPlanner(t.id)?.threadId, "T-succ", "the planner the owner sees moves to the successor");
});

test("a handoff of a thread whose scoping task is closed gets no scoping text", async () => {
  const h = await host();
  const lead = h.pre.agentByThread("T-lead")!;
  const t = h.pre.openTask(lead, "Export format");
  h.db.prepare(`INSERT INTO spawns (thread_id, plan_id, via, lead, created_at, scope_task) VALUES ('T-w', NULL, 'plan', 'lead:demo', ?, ?)`).run(Date.now(), t.id);
  h.pre.dropTask(lead, t.id);
  writeFileSync(join(h.worktree, "handoff-2026-11-14.md"), "# handoff\n");
  await h.call("orch_handoff", { to: "thread:demo:1", file: "handoff-2026-11-14.md", provider: "codex" });
  assert.doesNotMatch(h.rec.prompts[0]!, /scoping thread/, "the task is over: the thread is an ordinary one now");
});

test("lead spawn resolves a connected host before provider validation and releases rejected reservations", async () => {
  const h = await host();
  const lead = h.pre.agentByThread("T-lead")!;
  const cos = h.pre.register("T-cos", "cos", null);
  const plan = h.pre.ask(lead, { title: "Plan", question: "Start a thread?", options: [{ label: "Go" }, { label: "Wait" }], kind: "plan", threads: 1 });
  h.pre.triageAskPerson(cos, plan.id, { question: "Start a thread?", options: [{ label: "Go" }, { label: "Wait" }], allowText: false });
  h.pre.personAnswer(plan.id, h.pre.needsYou().cards[0]!.rev, "1", null, "desktop");
  const args = { plan: plan.id, title: "Factory work", prompt: "Do the work", provider: "codex", host: "Factory" };
  assert.match(await h.call("orch_spawn_thread", { ...args, host: "unknown" }), /unknown.*Mac \(H1\).*Factory \(H2\)/);
  assert.match(await h.call("orch_spawn_thread", { ...args, host: "H3" }), /H3.*Mac \(H1\).*Factory \(H2\)/);
  assert.match(await h.call("orch_spawn_thread", { ...args, host: "Twin" }), /Twin.*Twin \(H4\).*Twin \(H5\)/);
  assert.equal(h.rec.spawns.length, 0);
  assert.equal(h.rec.targets.length, 0);
  assert.match(await h.call("orch_spawn_thread", args), /Started thread:demo:/);
  assert.equal(h.rec.spawns.length, 1);
  assert.equal(h.rec.spawns[0]!.providerId, "codex");
  assert.equal(h.rec.spawns[0]!.environment.hostId, "H2");
  assert.equal(h.rec.targets[0]!.hostId, "H2");
});

test("omitting host keeps lead spawn on its own machine", async () => {
  const h = await host();
  const lead = h.pre.agentByThread("T-lead")!;
  const cos = h.pre.register("T-cos", "cos", null);
  const plan = h.pre.ask(lead, { title: "Plan", question: "Start a thread?", options: [{ label: "Go" }, { label: "Wait" }], kind: "plan", threads: 1 });
  h.pre.triageAskPerson(cos, plan.id, { question: "Start a thread?", options: [{ label: "Go" }, { label: "Wait" }], allowText: false });
  h.pre.personAnswer(plan.id, h.pre.needsYou().cards[0]!.rev, "1", null, "desktop");
  assert.match(await h.call("orch_spawn_thread", { plan: plan.id, title: "Local work", prompt: "Do the work", provider: "codex" }), /Started thread:demo:/);
  assert.equal(h.rec.spawns[0]!.environment.hostId, "H1");
  assert.equal(h.rec.targets[0]!.hostId, "H1");
});

test("operator spawn validates its selected host and keeps project default when omitted", async () => {
  const h = await host();
  const promptFile = join(h.root, "prompt.md");
  writeFileSync(promptFile, "Do the work");
  const command = ["spawn", "thread", "demo", "--project-id", "P1", "--title", "Operator work", "--prompt-file", promptFile, "--provider", "codex", "--host", "H2"];
  assert.match((await h.cli([...command.slice(0, -1), "H3"], null)).stderr, /H3.*Mac \(H1\).*Factory \(H2\)/);
  assert.equal(h.rec.spawns.length, 0);
  assert.match((await h.cli(command, null)).stdout, /T-succ is thread:demo:/);
  assert.equal(h.rec.spawns[0]!.providerId, "codex");
  assert.equal(h.rec.spawns[0]!.environment.hostId, "H2");
  assert.equal(h.rec.targets[0]!.hostId, "H2");
  const defaults = await host();
  const defaultPrompt = join(defaults.root, "prompt.md");
  writeFileSync(defaultPrompt, "Do the work");
  assert.match((await defaults.cli(["spawn", "thread", "demo", "--project-id", "P1", "--title", "Default work", "--prompt-file", defaultPrompt], null)).stdout, /T-succ is thread:demo:/);
  assert.equal(defaults.rec.spawns[0]!.providerId, "claude-code");
  assert.equal(defaults.rec.spawns[0]!.environment.type, "project-default");
});

test("the sweep lists retired threads clean or dirty, refuses agents, and --apply hides predecessors and archives the clean", async () => {
  const h = await host();
  writeFileSync(join(h.worktree, "handoff-2026-11-14.md"), "# handoff\n");
  await h.call("orch_handoff", { to: "thread:demo:1", file: "handoff-2026-11-14.md", provider: "codex" });
  h.rec.hidden.length = 0;
  h.prs.E1 = { outcome: "absent" };
  const agent = await h.cli(["sweep"], "T-lead");
  assert.match(agent.stderr, /agents don't sweep threads/);
  const list = await h.cli(["sweep"], null);
  assert.match(list.stdout, /T-w +thread:demo:1 +handoff predecessor .* clean: its branch is in main/);
  assert.match(list.stdout, /1 thread\(s\); --apply/);
  assert.deepEqual([h.rec.hidden, h.rec.archived], [[], []], "the listing changes nothing");
  const applied = await h.cli(["sweep", "--apply"], null);
  assert.match(applied.stdout, /applied: hid 1, archived 1/);
  assert.deepEqual([h.rec.hidden, h.rec.archived], [["T-w"], ["T-w"]]);
});

// agent-v2's lead still runs with the 1.2 schema, where rule_id is required: it can send an empty one
test("orch_answer through the real tool: an empty rule_id and a note settle the card as the lead's own call", async () => {
  const h = await host();
  const d = h.pre.ask(h.pre.agentByThread("T-w")!, { title: "Ticket?", question: "Ticket it?", options: [{ label: "Yes" }, { label: "No" }] });
  assert.match(await h.call("orch_answer", { id: d.id, rule_id: "", option: "1" }), /note/);
  assert.match(await h.call("orch_answer", { id: d.id, rule_id: "", option: "1", note: "follow-ups get tickets" }), new RegExp(`Settled ${d.id}`));
  assert.equal(h.pre.decision(d.id)!.answer!.via, "lead");
});

// The threads ported from the old tool (agent-v2, 2026-11-15): every worktree of the monorepo shares one .git, whose local dev
// was far behind origin/dev, so each branch read as thousands of commits "not in dev" and resolve refused.
test("a branch is compared with origin's copy of its base, never a stale local base branch", async () => {
  const h = await host();
  h.remotes.push("origin/main");
  h.git.E1 = (input: { mergeBaseBranch?: string }) => (input.mergeBaseBranch === "origin/main" ? status([], 0, "origin/main") : status([], 7171));
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /Resolved thread:demo:1 \(its branch is in origin\/main/);
  assert.deepEqual(h.rec.archived, ["T-w"]);
});

test("against origin's base, work that is really unmerged and unpushed is still refused", async () => {
  const h = await host();
  h.remotes.push("origin/main");
  h.git.E1 = (input: { mergeBaseBranch?: string }) => (input.mergeBaseBranch === "origin/main" ? status([], 1, "origin/main") : status([], 5346));
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /1 commit\(s\) not in origin\/main and feat isn't pushed: c0 work 0/);
  assert.deepEqual(h.rec.archived, []);
});

// thread:agent-v2:4: PR 1179 was closed unmerged on 11-12, its fix landed through another PR, and the thread
// reported; resolve still refused because the PR wasn't merged and the owner hadn't read the report.
test("a PR closed without merging resolves once the thread has reported", async () => {
  const h = await host();
  h.remotes.push("origin/feat");
  // pushed, but not in main: only the PR (or the owner's read) can settle it
  h.git.E1 = (input: { mergeBaseBranch?: string }) => (input.mergeBaseBranch === "origin/feat" ? status([], 0, "origin/feat") : status([], 3));
  h.prs.E1 = { outcome: "available", pullRequest: { url: "https://github.com/o/r/pull/9", number: 9, state: "open", attention: "none", checks: { state: "passing" } } };
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /hasn't read its last report/, "an open PR still waits");
  h.prs.E1 = { outcome: "available", pullRequest: { url: "https://github.com/o/r/pull/9", number: 9, state: "closed", attention: "closed", checks: { state: "passing" } } };
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /Resolved thread:demo:1 \(its PR was closed without merging and it has reported/);
  assert.deepEqual(h.rec.archived, ["T-w"]);
});

// The monorepo has more remote branches than bb lists in one page; origin/dev was in it, the branches' copies weren't
test("the base's and the branch's remote copies are found past bb's page of remote branches", async () => {
  const h = await host();
  h.remotes.push("origin/zz-1", "origin/zz-2", "origin/main", "origin/feat");
  h.cap.n = 2;
  h.git.E1 = (input: { mergeBaseBranch?: string }) =>
    input.mergeBaseBranch === "origin/main" ? status([], 4, "origin/main") : input.mergeBaseBranch === "origin/feat" ? status([], 0, "origin/feat") : status([], 7171);
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /hasn't read its last report/, "compared with origin/main, and seen as pushed: only the PR or a read is missing");
  h.prs.E1 = { outcome: "available", pullRequest: { url: "https://github.com/o/r/pull/9", number: 9, state: "closed", attention: "closed", checks: { state: "passing" } } };
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /closed without merging and it has reported; worktree clean: its branch is pushed \(origin\/feat\)/);
});

const timedOut = () => {
  throw new Error("git log --no-walk=unsorted --stdin -p --format=commit %H timed out after 15000ms");
};
const answeredUnavailable = () => ({ outcome: "unavailable", reason: "git_failed", message: "git log --no-walk=unsorted --stdin -p --format=commit %H timed out after 15000ms" });
const far = (h: Awaited<ReturnType<typeof host>>, files: string[], aheadOfRemote: number, baseRead: () => unknown = timedOut) => {
  h.env.mergeBaseBranch = "dev";
  h.remotes.push("origin/main", "origin/dev", "origin/feat");
  h.git.E1 = (input: { mergeBaseBranch?: string }) => {
    if (input.mergeBaseBranch === undefined) return { ...status(files, 0), workspace: { ...status(files, 0).workspace, mergeBase: null } };
    if (input.mergeBaseBranch === "origin/feat") return status(files, aheadOfRemote, "origin/feat");
    return baseRead();
  };
};

test("a clean branch 0 ahead of its remote copy resolves though the read against its first base times out", async () => {
  const h = await host();
  far(h, [], 0);
  h.prs.E1 = { outcome: "available", pullRequest: { url: "https://github.com/o/r/pull/9", number: 9, state: "merged", attention: "none", checks: { state: "passing" } } };
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /Resolved thread:demo:1 \(its PR is merged; worktree clean: its branch is pushed \(origin\/feat\)/);
  assert.deepEqual(h.rec.archived, ["T-w"]);
});

test("bb answering the timed-out base read as unavailable, not a throw, falls back the same way", async () => {
  const h = await host();
  far(h, [], 0, answeredUnavailable);
  h.prs.E1 = { outcome: "available", pullRequest: { url: "https://github.com/o/r/pull/9", number: 9, state: "merged", attention: "none", checks: { state: "passing" } } };
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /Resolved thread:demo:1 \(its PR is merged; worktree clean: its branch is pushed \(origin\/feat\)/);
  const h2 = await host();
  far(h2, [], 2, answeredUnavailable);
  assert.match(await h2.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: its branch couldn't be compared with its base \(.*timed out after 15000ms\) and origin\/feat is behind/);
  assert.deepEqual(h2.rec.archived, []);
});

test("a timed-out base read never excuses uncommitted changes", async () => {
  const h = await host();
  far(h, ["src/a.ts"], 0);
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: uncommitted changes in 1 file\(s\): src\/a\.ts/);
  assert.deepEqual(h.rec.archived, []);
});

test("a timed-out base read never excuses commits missing from the remote copy, or a branch with no remote copy", async () => {
  const h = await host();
  far(h, [], 2);
  const out = await h.call("orch_resolve", { to: "thread:demo:1" });
  assert.match(out, /isn't clean: its branch couldn't be compared with its base \(.*timed out after 15000ms\) and origin\/feat is behind/);
  assert.deepEqual(h.rec.archived, []);
  h.remotes.splice(h.remotes.indexOf("origin/feat"), 1);
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /timed out after 15000ms\) and feat isn't pushed/);
  assert.deepEqual(h.rec.archived, []);
});

// 2026-11-17 (the owner, via a lead): "we should be allow to close threads with open prs we just need to track them". A
// thread whose open PR someone else now owns resolves with handed_off; the PR is kept on the project page, not lost.
test("an open PR handed off to someone else resolves, and the project lists it under Handed off", async () => {
  const h = await host();
  h.remotes.push("origin/feat");
  h.git.E1 = (input: { mergeBaseBranch?: string }) => (input.mergeBaseBranch === "origin/feat" ? status([], 0, "origin/feat") : status([], 3));
  h.prs.E1 = { outcome: "available", pullRequest: { url: "https://github.com/o/r/pull/9", number: 9, state: "open", attention: "none", checks: { state: "passing" } } };
  // the JSON-string form older agents send
  const out = await h.call("orch_resolve", { to: "thread:demo:1", handed_off: JSON.stringify({ pr: "https://github.com/o/r/pull/9", owner: "Chris", note: "he has the review" }) });
  assert.match(out, /Resolved thread:demo:1 \(its open PR is handed off to Chris/);
  assert.match(out, /PROJECT\.md 'Open PRs handed off'/);
  assert.deepEqual(h.rec.archived, ["T-w"]);
  assert.deepEqual(h.pre.handedOffPrs().get("demo")?.map((x) => [x.pr, x.owner, x.note, x.thread]), [["https://github.com/o/r/pull/9", "Chris", "he has the review", "thread:demo:1"]]);
});

test("an open PR without handed_off is still refused", async () => {
  const h = await host();
  h.remotes.push("origin/feat");
  h.git.E1 = (input: { mergeBaseBranch?: string }) => (input.mergeBaseBranch === "origin/feat" ? status([], 0, "origin/feat") : status([], 3));
  h.prs.E1 = { outcome: "available", pullRequest: { url: "https://github.com/o/r/pull/9", number: 9, state: "open", attention: "none", checks: { state: "passing" } } };
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /hasn't read its last report/);
  assert.deepEqual(h.rec.archived, []);
  assert.equal(h.pre.handedOffPrs().size, 0);
});

test("handed_off never excuses a dirty worktree: the work would be lost with the thread", async () => {
  const h = await host();
  h.git.E1 = status(["src/a.ts"], 2);
  const out = await h.call("orch_resolve", { to: "thread:demo:1", handed_off: { pr: "https://github.com/o/r/pull/9", owner: "Chris" } });
  assert.match(out, /isn't clean: uncommitted changes in 1 file\(s\): src\/a\.ts/);
  assert.deepEqual(h.rec.archived, []);
  assert.equal(h.roleOf("T-w"), true);
  assert.equal(h.pre.handedOffPrs().size, 0);
});

/** An approved one-thread plan whose slot the never-reported thread:demo:2 (T-x) holds: the shape a failed start leaves. */
function orphan(h: Awaited<ReturnType<typeof host>>, ageMs = ORPHAN_SETTLE_MS + 60_000) {
  const cos = h.pre.register("T-cos", "cos", null);
  const lead = h.pre.agentByThread("T-lead")!;
  const d = h.pre.ask(lead, { title: "Plan?", question: "Start it?", options: [{ label: "Go" }, { label: "Not now" }], kind: "plan", threads: 1 });
  h.pre.triageAskPerson(cos, d.id, { question: "demo wants a thread", options: [{ label: "x" }, { label: "y" }], allowText: true });
  h.pre.personAnswer(d.id, h.pre.needsYou().cards[0]!.rev, "1", null, "desktop");
  h.pre.confirmSpawn(h.pre.reserveSpawn(lead, d.id), "T-x");
  h.pre.register("T-x", "thread", "demo", "T-lead");
  h.db.prepare("UPDATE agents SET created_at = created_at - ? WHERE thread_id = 'T-x'").run(ageMs);
  h.gone.add("T-x");
  return { lead, plan: d.id };
}

// preview-env 6 and 7: bb answered 502 and rolled both starts back, but the roles stayed, and nothing could resolve them.
test("a never-reported role whose bb thread is gone is retired, and its plan slot starts one new thread", async () => {
  const h = await host();
  const { lead, plan } = orphan(h);
  assert.throws(() => h.pre.reserveSpawn(lead, plan), /all started/, "the orphan holds the plan's only slot");
  const out = await h.call("orch_resolve", { to: "thread:demo:2" });
  assert.match(out, /Resolved thread:demo:2 \(bb has no thread for it and it never reported\)\. Its role is retired and its plan slot is free\./);
  assert.equal(h.roleOf("T-x"), false);
  assert.deepEqual(h.rec.archived, [], "there is no bb thread to archive");
  h.pre.reserveSpawn(lead, plan);
  assert.throws(() => h.pre.reserveSpawn(lead, plan), /all started/, "exactly one new start");
  assert.ok(h.db.prepare("SELECT 1 FROM board WHERE kind = 'resolved' AND ref = 'T-x'").get(), "the resolve is on the board with its reason");
});

test("a role younger than the settle window is refused with how long to wait: bb may still be rolling its start back", async () => {
  const h = await host();
  const { lead, plan } = orphan(h, ORPHAN_SETTLE_MS - 120_000);
  const out = await h.call("orch_resolve", { to: "thread:demo:2" });
  const wait = Number(out.match(/still settling, try again in (\d+) s/)?.[1]);
  assert.ok(wait > 100 && wait <= 120, out);
  assert.equal(h.roleOf("T-x"), true);
  assert.throws(() => h.pre.reserveSpawn(lead, plan), /all started/, "the slot stays held");
});

test("a role the missing-thread clock already retired is resolved for good on a fresh 404, and frees its slot", async () => {
  const h = await host();
  const { lead, plan } = orphan(h);
  h.pre.setStatus("T-x", "archived", true);
  assert.equal((h.db.prepare("SELECT retirement_kind AS k FROM agents WHERE thread_id = 'T-x'").get() as { k: string }).k, "missing");
  const out = await h.call("orch_resolve", { to: "thread:demo:2" });
  assert.match(out, /Resolved thread:demo:2 \(bb has no thread for it and it never reported\)/);
  assert.equal((h.db.prepare("SELECT retirement_kind AS k FROM agents WHERE thread_id = 'T-x'").get() as { k: string }).k, "explicit", "the clock can no longer bring it back");
  h.pre.reserveSpawn(lead, plan);
  assert.match(await h.call("orch_resolve", { to: "thread:demo:2" }), /already resolved/);
});

test("a role that reported is never resolved as a failed start, even after retention prunes the board", async () => {
  const h = await host();
  const { lead, plan } = orphan(h);
  h.pre.report(h.pre.agentByThread("T-x")!, "Done", "work", null);
  h.db.prepare("UPDATE board SET at = at - ? WHERE from_address = 'thread:demo:2'").run(40 * 86_400_000);
  h.pre.setStatus("T-x", "archived", true);
  prune(h.db as never, Date.now(), { retentionDays: 30, activityRetentionDays: 30 });
  assert.match(await h.call("orch_resolve", { to: "thread:demo:2" }), /it has reported: it isn't resolved as a failed start/);
  assert.throws(() => h.pre.reserveSpawn(lead, plan), /all started/, "its slot stays used");
});

test("a lookup that fails without bb's not-found retires nothing", async () => {
  const h = await host();
  const { lead, plan } = orphan(h);
  h.gone.delete("T-x");
  assert.match(await h.call("orch_resolve", { to: "thread:demo:2" }), /no thread T-x/);
  assert.equal(h.roleOf("T-x"), true);
  assert.throws(() => h.pre.reserveSpawn(lead, plan), /all started/);
});

test("a worktree bb--git reports as path_not_found resolves once non-git gates pass, closing mail and retiring the role", async () => {
  const h = await host();
  rmSync(h.worktree, { recursive: true, force: true });
  h.git.E1 = { outcome: "unavailable", failure: { code: "path_not_found", workspacePath: h.worktree, message: `Path does not exist: ${h.worktree}` } };
  const mail = h.pre.send(h.pre.agentByThread("T-lead")!, "thread:demo:1", "Please wrap up", null);
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /hasn't read its last report/, "other resolve gates still hold");
  assert.equal(h.roleOf("T-w"), true);
  assert.deepEqual(h.rec.archived, []);
  h.threads.get("T-w")!.lastReadAt = Date.now() + 1000;
  const out = await h.call("orch_resolve", { to: "thread:demo:1" });
  assert.match(out, /Resolved thread:demo:1 \(the owner has read its final report; worktree clean: its worktree no longer exists\)\. Archived T-w\./);
  assert.equal(h.roleOf("T-w"), false);
  assert.deepEqual(h.rec.archived, ["T-w"]);
  const row = h.db.prepare("SELECT body FROM board WHERE kind = 'resolved' AND ref = 'T-w'").get() as { body: string };
  assert.match(row.body, /its worktree no longer exists/);
  const msg = h.db.prepare("SELECT outcome FROM items WHERE id = ?").get(mail.id) as { outcome: string | null };
  assert.ok(msg.outcome !== null, "waiting mail to the retired thread is closed");
});

test("a destroyed environment refuses while its folder still exists, and resolves once the folder is deleted or has no path", async () => {
  const h1 = await host();
  h1.env.status = "destroyed";
  h1.prs.E1 = { outcome: "available", pullRequest: { url: "https://github.com/o/r/pull/9", number: 9, state: "merged", attention: "none", checks: { state: "passing" } } };
  assert.match(await h1.call("orch_resolve", { to: "thread:demo:1" }), new RegExp(`isn't clean: its environment is destroyed but its worktree is still at ${h1.worktree.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(h1.roleOf("T-w"), true);
  assert.deepEqual(h1.rec.archived, []);
  assert.deepEqual(h1.rec.gitCalls, [], "destroyed local check runs before bb--git");

  rmSync(h1.worktree, { recursive: true, force: true });
  assert.match(await h1.call("orch_resolve", { to: "thread:demo:1" }), /Resolved thread:demo:1 \(its PR is merged; worktree clean: its worktree no longer exists\)\. Archived T-w\./);
  assert.equal(h1.roleOf("T-w"), false);
  assert.deepEqual(h1.rec.archived, ["T-w"]);
  assert.deepEqual(h1.rec.gitCalls, [], "destroyed local worktree with folder deleted skips bb--git");

  const hNoPath = await host();
  hNoPath.env.status = "destroyed";
  hNoPath.env.path = null;
  hNoPath.threads.get("T-w")!.lastReadAt = Date.now() + 1000;
  assert.match(await hNoPath.call("orch_resolve", { to: "thread:demo:1" }), /Resolved thread:demo:1 \(the owner has read its final report; worktree clean: its worktree no longer exists\)\. Archived T-w\./);
  assert.equal(hNoPath.roleOf("T-w"), false);

  const hRemote = await host();
  hRemote.env.status = "destroyed";
  hRemote.env.hostId = "H-remote";
  hRemote.git.E1 = () => {
    throw new Error("Workspace no longer exists.");
  };
  hRemote.threads.get("T-w")!.lastReadAt = Date.now() + 1000;
  assert.match(await hRemote.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: its environment is destroyed but its worktree is still at /);
  assert.equal(hRemote.roleOf("T-w"), true);
});

test("a deleted environment record resolves and notes on the board that nothing was kept; a bare 404 without bb's code still refuses", async () => {
  const h1 = await host();
  h1.env.error = Object.assign(new Error("Environment not found"), { status: 404 });
  h1.threads.get("T-w")!.lastReadAt = Date.now() + 1000;
  assert.match(await h1.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: its git status couldn't be read \(Environment not found\)/);
  assert.equal(h1.roleOf("T-w"), true);
  assert.deepEqual(h1.rec.archived, []);

  const h2 = await host();
  h2.env.missing = true;
  h2.threads.get("T-w")!.lastReadAt = Date.now() + 1000;
  assert.match(await h2.call("orch_resolve", { to: "thread:demo:1" }), /Resolved thread:demo:1 \(the owner has read its final report; worktree clean: its worktree no longer exists\)\. Archived T-w\./);
  assert.equal(h2.roleOf("T-w"), false);
  assert.deepEqual(h2.rec.archived, ["T-w"]);
  const row = h2.db.prepare("SELECT body FROM board WHERE kind = 'archived' AND ref = 'T-w'").get() as { body: string };
  assert.match(row.body, /kept nothing: bb has no record of its environment/);
});

test("path_not_found on this host is corroborated with existsSync and refuses on disagreement; on a remote host path_not_found alone resolves", async () => {
  const hLocal = await host();
  hLocal.threads.get("T-w")!.lastReadAt = Date.now() + 1000;
  hLocal.git.E1 = { outcome: "unavailable", failure: { code: "path_not_found", workspacePath: hLocal.worktree, message: `Path does not exist: ${hLocal.worktree}` } };
  assert.match(await hLocal.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: its git status reported its worktree missing, but .* still exists/);
  assert.equal(hLocal.roleOf("T-w"), true);
  assert.deepEqual(hLocal.rec.archived, []);

  const hRemote = await host();
  hRemote.env.hostId = "H-remote";
  hRemote.threads.get("T-w")!.lastReadAt = Date.now() + 1000;
  hRemote.git.E1 = { outcome: "unavailable", failure: { code: "path_not_found", workspacePath: "/remote/wt", message: "Path does not exist: /remote/wt" } };
  assert.match(await hRemote.call("orch_resolve", { to: "thread:demo:1" }), /Resolved thread:demo:1 \(the owner has read its final report; worktree clean: its worktree no longer exists\)\. Archived T-w\./);
  assert.equal(hRemote.roleOf("T-w"), false);
  assert.deepEqual(hRemote.rec.archived, ["T-w"]);
});

test("an offline host, a timeout, a permission error and another unavailable reason still refuse with today's message", async () => {
  const h = await host();
  h.threads.get("T-w")!.lastReadAt = Date.now() + 1000;

  h.git.E1 = () => {
    throw Object.assign(new Error("Host is offline"), { code: "host_unavailable" });
  };
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: its git status couldn't be read \(Host is offline\)/);

  h.git.E1 = { outcome: "unavailable", failure: { code: "unknown", message: "git status timed out after 15000ms" } };
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: its git status is unavailable \(git status timed out after 15000ms\)/);

  h.git.E1 = { outcome: "unavailable", failure: { code: "permission_denied", message: "EACCES: permission denied" } };
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: its git status is unavailable \(EACCES: permission denied\)/);

  h.git.E1 = { outcome: "unavailable", failure: { code: "not_git_repo", message: "Path is not a git repository" } };
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: its git status is unavailable \(Path is not a git repository\)/);

  h.env.error = Object.assign(new Error("HTTP 503: service unavailable"), { status: 503 });
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: its git status couldn't be read \(HTTP 503: service unavailable\)/);

  assert.equal(h.roleOf("T-w"), true);
  assert.deepEqual(h.rec.archived, []);
});

// Ignored work files under .git/info/exclude (like /library/ or uncopied .agent-project/) must block orch_resolve, while ignored deps/caches and root exempt notes still resolve.
test("orch_resolve refuses ignored work files naming their paths, and allows ignored deps/caches and exempt root notes", async () => {
  const scratch = join(import.meta.dirname, "..", ".scratch-test");
  mkdirSync(scratch, { recursive: true });
  const repo = mkdtempSync(join(scratch, "resolve-ignored-"));
  roots.push(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  writeFileSync(join(repo, "tracked.txt"), "ok\n");
  execFileSync("git", ["-C", repo, "add", "tracked.txt"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"]);
  appendFileSync(join(repo, ".git", "info", "exclude"), "\n/library/\n/.agent-project/\nnode_modules/\n__pycache__/\nhandoff-*.md\nreport.md\n");

  const h = await host();
  h.env.path = repo;
  mkdirSync(join(repo, "library"), { recursive: true });
  writeFileSync(join(repo, "library", "packet.txt"), "work");
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: ignored work in 1 path\(s\): library\//);
  assert.deepEqual(h.rec.archived, []);
  assert.equal(h.roleOf("T-w"), true);

  rmSync(join(repo, "library"), { recursive: true, force: true });
  mkdirSync(join(repo, ".agent-project"), { recursive: true });
  writeFileSync(join(repo, ".agent-project", "state.md"), "work");
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: ignored work in 1 path\(s\): \.agent-project\//);
  assert.deepEqual(h.rec.archived, []);

  rmSync(join(repo, ".agent-project"), { recursive: true, force: true });
  mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "");
  mkdirSync(join(repo, "__pycache__"), { recursive: true });
  writeFileSync(join(repo, "__pycache__", "mod.pyc"), "");
  writeFileSync(join(repo, "handoff-2026-12-11.md"), "# handoff\n");
  writeFileSync(join(repo, "report.md"), "# report\n");
  const out = await h.call("orch_resolve", { to: "thread:demo:1" });
  assert.match(out, /Resolved thread:demo:1/);
  assert.deepEqual(h.rec.archived, ["T-w"]);
  assert.equal(readFileSync(join(h.root, "state", "threads", "T-w", "report.md"), "utf8"), "# report\n");
});

// orch_resolve's discard_ignored escape hatch skips only the ignored-file check after reading the refusal, never uncommitted or unpushed checks.
test("orch_resolve discard_ignored skips ignored-file refusal but never excuses uncommitted or unpushed work", async () => {
  const scratch = join(import.meta.dirname, "..", ".scratch-test");
  mkdirSync(scratch, { recursive: true });
  const repo = mkdtempSync(join(scratch, "resolve-discard-"));
  roots.push(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  appendFileSync(join(repo, ".git", "info", "exclude"), "\n/custom-cache/\n");
  mkdirSync(join(repo, "custom-cache"), { recursive: true });
  writeFileSync(join(repo, "custom-cache", "x.bin"), "x");

  const h = await host();
  h.env.path = repo;
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /isn't clean: ignored work in 1 path\(s\): custom-cache\//);

  h.git.E1 = status(["src/a.ts"], 0);
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1", discard_ignored: true }), /isn't clean: uncommitted changes in 1 file\(s\): src\/a\.ts/);
  assert.deepEqual(h.rec.archived, []);

  h.git.E1 = status([], 2);
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1", discard_ignored: true }), /2 commit\(s\) not in main/);
  assert.deepEqual(h.rec.archived, []);

  h.git.E1 = status([], 0);
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1", discard_ignored: true }), /Resolved thread:demo:1 \(its branch is in main \(ignored files discarded\)\)/);
  assert.deepEqual(h.rec.archived, ["T-w"]);
  const row = h.db.prepare("SELECT body FROM board WHERE kind = 'resolved' AND ref = 'T-w'").get() as { body: string };
  assert.match(row.body, /\(ignored files discarded\)/);
});

// orch_resolve must fail closed when local host config fails, the worktree is remote, or the local git repo is unreadable.
test("orch_resolve fails closed on unknown host, remote worktree, and corrupt git dir", async () => {
  const h = await host();
  h.setPrimaryHost(new Error("system config timeout"));
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /its ignored files couldn't be read \(couldn't determine local host\)/);
  assert.deepEqual(h.rec.archived, []);

  h.setPrimaryHost("H1");
  h.env.hostId = "H-remote";
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /its ignored files couldn't be read \(remote worktree ignored files cannot be checked\)/);
  assert.deepEqual(h.rec.archived, []);

  h.env.hostId = "H1";
  rmSync(join(h.worktree, ".git"), { recursive: true, force: true });
  writeFileSync(join(h.worktree, ".git"), "gitdir: /nonexistent/broken\n");
  assert.match(await h.call("orch_resolve", { to: "thread:demo:1" }), /its ignored files couldn't be read/);
  assert.deepEqual(h.rec.archived, []);
});
