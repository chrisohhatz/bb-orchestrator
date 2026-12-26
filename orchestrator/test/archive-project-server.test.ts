// The project archive through the real server entry against a fake bb: the CoS's tool and the owner's route share one
// refusal and one bb step, so neither can archive work in flight, remove a worktree that holds work, or cascade the
// lead's archive onto a child left behind. Bringing a project back starts its lead on its newest handoff.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import plugin from "../server.ts";
import { Engine } from "../core/engine.ts";
import { WRITES } from "../contract.ts";
import { testScratchDir } from "./scratch.ts";

const SCRATCH = testScratchDir();
mkdirSync(SCRATCH, { recursive: true });
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

type Thread = {
  id: string;
  projectId: string;
  environmentId: string | null;
  parentThreadId: string | null;
  lifecycleOwnerThreadId?: string | null;
  sourceThreadId?: string | null;
  visibility: string;
  title: string;
  lastReadAt: null;
  status: string;
  archivedAt: number | null;
};
type Tool = { name: string; parameters: { parse(v: unknown): unknown }; execute: (p: unknown, ctx: { threadId: string }) => Promise<{ content: { text: string }[]; isError?: boolean }> };
type Route = (c: unknown) => Promise<Response>;

const status = (files: string[], ahead: number) => ({
  outcome: "available",
  workspace: {
    workingTree: { hasUncommittedChanges: files.length > 0, state: files.length ? "dirty" : "clean", fileCount: files.length, files: files.map((path) => ({ path })) },
    checkout: { kind: "branch", branchName: "feat" },
    branch: { currentBranch: "feat", defaultBranch: "main" },
    mergeBase: { mergeBaseBranch: "main", aheadCount: ahead, hasCommittedUnmergedChanges: ahead > 0, squashMergeCheckComplete: true, commits: Array.from({ length: ahead }, (_, i) => ({ shortSha: `c${i}`, subject: `work ${i}` })) },
  },
});

/** lead:demo (T-lead) with threads T-1 (env E1) and T-2 (env E2) as its bb children, lead:other, the CoS and the Steward. */
async function host() {
  const root = mkdtempSync(join(SCRATCH, "archive-server-"));
  roots.push(root);
  const repo = join(root, "repo");
  const folder = join(root, "projects", "demo");
  mkdirSync(repo);
  mkdirSync(folder, { recursive: true });
  for (const id of ["E0", "E1", "E2"]) {
    const wt = join(root, "wt", id);
    mkdirSync(wt, { recursive: true });
    execFileSync("git", ["-C", wt, "init", "-q"]);
  }
  writeFileSync(join(folder, "PROJECT.md"), `# demo\n\n## Repos\n- \`${repo}\`, base \`main\`\n`);
  writeFileSync(join(folder, "handoff-2026-12-01.md"), "where demo stands");
  const db = Object.assign(new DatabaseSync(join(root, "data.db")), { name: join(root, "data.db") });
  const pre = new Engine(db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  pre.register("T-cos", "cos", null);
  pre.register("T-st", "steward", null);
  pre.register("T-lead", "lead", "demo");
  pre.register("T-other", "lead", "other");
  pre.register("T-1", "thread", "demo", "T-lead");
  pre.register("T-2", "thread", "demo", "T-lead");
  const threads = new Map<string, Thread>();
  const th = (id: string, environmentId: string | null, parentThreadId: string | null, more: Partial<Thread> = {}) =>
    threads.set(id, { id, projectId: "P1", environmentId, parentThreadId, visibility: "visible", title: id, lastReadAt: null, status: "idle", archivedAt: null, ...more });
  th("T-lead", "E0", null);
  th("T-1", "E1", "T-lead");
  th("T-2", "E2", "T-lead");
  const git: Record<string, unknown> = { E1: status([], 0), E2: status([], 0) };
  const prs: Record<string, unknown> = {};
  const managed = new Set(["E1", "E2"]);
  const envHosts: Record<string, string | null> = {};
  let primaryHost: string | null | Error = "host-1";
  const hooks: { read?: (env: string) => void; archive?: (id: string) => void; stop?: (id: string) => void; get?: (id: string) => void; pr?: () => void } = {};
  const rec = { archived: [] as string[], unarchived: [] as string[], hidden: [] as string[], stopped: [] as string[], spawned: [] as { prompt: string; folder: string }[], gitReads: [] as string[] };
  let cli: { run(argv: string[], ctx: { threadId?: string }): Promise<{ exitCode: number; stdout: string; stderr?: string }> } | null = null;
  // bb's archive-all (start-server.js listArchiveCandidates): lifecycle dependents, children and hidden source threads, through archived ones
  const below = (id: string) => [...threads.values()].filter((t) => t.lifecycleOwnerThreadId === id || t.parentThreadId === id || (t.visibility === "hidden" && t.sourceThreadId === id));
  const tools = new Map<string, Tool>();
  const routes = new Map<string, Route>();
  const noop: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : noop), apply: () => noop });
  const sdk = {
    system: {
      config: async () => {
        if (primaryHost instanceof Error) throw primaryHost;
        return { primaryHostId: primaryHost };
      },
    },
    providers: { models: async () => ({ modelLoadError: null, providers: [{ id: "claude-code", available: true }], models: [{ id: "claude-opus-5-5", model: "claude-opus-5-5", isDefault: true, reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] }) },
    hosts: { list: async () => [{ id: "host-1", status: "connected", lifecycle: { phase: "active" } }] },
    projects: { list: async () => [{ id: "P1", name: "repo", sources: [{ hostId: "host-1", path: repo }] }], create: noop, get: noop },
    threads: {
      get: async ({ threadId }: { threadId: string }) => {
        hooks.get?.(threadId);
        const t = threads.get(threadId);
        if (!t) throw new Error(`thread_not_found: ${threadId}`);
        return t;
      },
      list: async ({ parentThreadId, archived, includeHidden, offset = 0 }: { parentThreadId?: string; archived?: boolean; includeHidden?: boolean; offset?: number }) =>
        offset
          ? []
          : [...threads.values()].filter(
              (t) => (!parentThreadId || t.parentThreadId === parentThreadId) && (archived === undefined || !!t.archivedAt === archived) && (includeHidden || t.visibility === "visible"),
            ),
      archive: async ({ threadId }: { threadId: string }) => {
        hooks.archive?.(threadId);
        const seen = new Set<string>();
        const walk = (id: string): string[] => (seen.has(id) ? [] : (seen.add(id), [...below(id).flatMap((t) => walk(t.id)), id]));
        const all = walk(threadId).filter((id) => !threads.get(id)!.archivedAt);
        for (const id of all) threads.get(id)!.archivedAt = Date.now();
        rec.archived.push(...all);
        return { ok: true, archivedThreadIds: all };
      },
      unarchive: async ({ threadId }: { threadId: string }) => {
        threads.get(threadId)!.archivedAt = null;
        rec.unarchived.push(threadId);
        return { ok: true };
      },
      update: async (u: { threadId: string; visibility?: string }) => {
        if (u.visibility === "hidden") {
          rec.hidden.push(u.threadId);
          threads.get(u.threadId)!.visibility = "hidden";
        }
        return {};
      },
      stop: async ({ threadId }: { threadId: string }) => {
        hooks.stop?.(threadId);
        rec.stopped.push(threadId);
        threads.get(threadId)!.status = "idle";
      },
      spawn: async (a: { prompt: string; environment: { workspace: { path: string } } }) => {
        rec.spawned.push({ prompt: a.prompt, folder: a.environment.workspace.path });
        const id = `T-new${rec.spawned.length}`;
        th(id, `E-new${rec.spawned.length}`, null);
        return { id, environmentId: `E-new${rec.spawned.length}` };
      },
      updatePluginMetadata: async () => ({}),
      queuedMessages: { list: async () => [] },
      send: async () => ({ delivery: "sent" }),
    },
    environments: { get: async ({ environmentId }: { environmentId: string }) => ({ id: environmentId, path: join(root, "wt", environmentId), hostId: environmentId in envHosts ? envHosts[environmentId] : "host-1", mergeBaseBranch: null, managed: managed.has(environmentId) }) },
    plugins: {
      callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: { environmentId?: string; keys?: string[] } }) => {
        if (pluginId === "bb--github-pr-status") {
          hooks.pr?.();
          if (method === "refresh") return { ok: true };
          return Object.fromEntries(input.keys!.filter((k) => prs[k] !== "missing").map((k) => [k, prs[k] ?? { outcome: "absent" }]));
        }
        if (pluginId !== "bb--git") throw new Error(`unexpected rpc ${pluginId}.${method}`);
        if (method === "refresh") return { ok: true };
        if (method === "branches") return { branches: ["main", "feat"], remoteBranches: [] };
        if (method === "workspaceStatus") return (rec.gitReads.push(input.environmentId!), hooks.read?.(input.environmentId!), git[input.environmentId!]);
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
              Object.assign(v, { batchInbox: false, stateDir: join(root, "state"), projectsDir: join(root, "projects"), memoryConfig: "", diskPath: root, ownerName: "" });
              return { get: async () => v, onChange: () => {} };
            },
          };
        if (k === "storage") return { database: () => db, kv: noop };
        if (k === "agents") return new Proxy({ registerTool: (t: Tool) => tools.set(t.name, t) }, { get: (a: any, n) => a[n] ?? noop });
        if (k === "http") return { route: (_m: string, path: string, h: Route) => routes.set(path, h) };
        if (k === "cli") return { register: (c: typeof cli) => (cli = c) };
        if (k === "sdk") return new Proxy(sdk, { get: (s: any, n) => s[n] ?? noop });
        if (k === "log") return { info: () => {}, warn: () => {}, error: () => {} };
        return noop;
      },
    },
  );
  await plugin(bb);
  const engine = new Engine(db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const call = async (name: string, raw: unknown, threadId = "T-cos") => {
    const t = tools.get(name)!;
    const r = await t.execute(t.parameters.parse(raw), { threadId });
    return { ok: !r.isError, text: r.content[0]!.text };
  };
  /** An owner write from the app's own screen. */
  const post = async (path: string, body: unknown) => {
    const c = {
      req: { url: "http://app.test/x", header: (n: string) => ({ origin: "http://app.test", "sec-fetch-site": "same-origin" })[n.toLowerCase()], json: async () => body },
      json: (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s }),
    };
    return (await (await routes.get(path)!(c)).json()) as { ok: boolean; result?: any; error?: { kind: string; message: string } };
  };
  return {
    engine,
    call,
    post,
    rec,
    git,
    prs,
    threads,
    folder,
    managed,
    envHosts,
    setPrimaryHost: (v: string | null | Error) => (primaryHost = v),
    hooks,
    th,
    root,
    cli: (argv: string[]) => cli!.run(argv, {}),
  };
}

test("only the CoS archives and restores by tool", async () => {
  const h = await host();
  for (const [tool, args] of [["orch_archive_project", { slug: "demo", reason: "done" }], ["orch_restore_project", { slug: "demo" }]] as const)
    assert.deepEqual(await h.call(tool, args, "T-lead"), { ok: false, text: "forbidden: CoS only" });
  assert.equal(h.engine.project("demo")!.archivedAt, null);
});

test("work in flight: the tool refuses and the owner's route lists it, and nothing is retired, stopped or archived; force archives", async () => {
  const h = await host();
  h.threads.get("T-1")!.status = "active";
  const tool = await h.call("orch_archive_project", { slug: "demo", reason: "done" });
  assert.equal(tool.ok, false);
  assert.match(tool.text, /demo has work in flight: thread:demo:1 is mid-turn \(active\)/);
  const route = await h.post(WRITES.archiveProject, { slug: "demo" });
  assert.deepEqual(route, { ok: true, result: { slug: "demo", inFlight: ["thread:demo:1 is mid-turn (active)"] } }, "the dialog shows it and offers to archive anyway");
  assert.equal(h.engine.project("demo")!.archivedAt, null);
  assert.ok(h.engine.agentByAddress("thread:demo:1"), "still live");
  assert.deepEqual([h.rec.archived, h.rec.stopped, h.rec.hidden], [[], [], []]);

  const forced = await h.post(WRITES.archiveProject, { slug: "demo", force: true });
  assert.equal(forced.ok, true);
  assert.ok(h.engine.project("demo")!.archivedAt);
  assert.ok(h.rec.stopped.indexOf("T-1") >= 0 && h.rec.archived.includes("T-1"), "stopped, then archived: it had nothing to lose");
});

test("a clean thread is archived; dirty, unpushed and open-PR threads keep their worktrees, stopped and hidden; the lead is hidden, never archived", async () => {
  for (const [why, set, expect] of [
    ["dirty", (h: Awaited<ReturnType<typeof host>>) => (h.git.E2 = status(["wip.txt"], 0)), /dirty: uncommitted changes in 1 file\(s\): wip\.txt/],
    ["unpushed", (h: Awaited<ReturnType<typeof host>>) => (h.git.E2 = status([], 2)), /unpushed: 2 commit\(s\) not in main and there is no remote/],
    ["open PR", (h: Awaited<ReturnType<typeof host>>) => (h.prs.E2 = { outcome: "available", pullRequest: { url: "https://github.com/o/r/pull/5", state: "open" } }), /open PR https:\/\/github\.com\/o\/r\/pull\/5/],
  ] as const) {
    const h = await host();
    set(h);
    const r = await h.call("orch_archive_project", { slug: "demo", reason: "the owner is done" });
    assert.equal(r.ok, true, `${why}: ${r.text}`);
    assert.deepEqual(h.rec.archived, ["T-1"], `${why}: only the clean thread is archived in bb`);
    assert.deepEqual(new Set(h.rec.hidden), new Set(["T-2", "T-lead"]), `${why}: the kept thread and the lead are hidden`);
    assert.equal(h.threads.get("T-2")!.archivedAt, null, `${why}: archiving T-2 would remove its worktree after bb's grace`);
    assert.equal(h.threads.get("T-lead")!.archivedAt, null, `${why}: archiving the lead would archive T-2 with it`);
    assert.match(r.text, expect);
    assert.match(r.text, /lead:demo \(T-lead\): live children: T-2/);
    const steward = h.engine.items().find((i) => i.recipient === "steward" && i.body.includes("kept their worktrees"))!;
    assert.match(steward.body, /thread:demo:2 \(T-2\)/);
    assert.doesNotMatch(steward.body, /lead:demo/, "the lead's folder is never deleted: nothing for the Steward to clean");
    assert.ok(h.engine.items().some((i) => i.recipient === "lead:other" && /demo is archived \(the owner is done\)/.test(i.body)), "the other lead is told");
  }
});

test("with every thread safe, the owner's route archives them, then the lead", async () => {
  const h = await host();
  const r = await h.post(WRITES.archiveProject, { slug: "demo" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.result.kept, []);
  assert.deepEqual(h.rec.archived, ["T-1", "T-2", "T-lead"]);
});

test("bring back, by the owner's route or the CoS's tool, starts the lead in its folder on its newest handoff", async () => {
  const h = await host();
  assert.match((await h.call("orch_restore_project", { slug: "demo" })).text, /isn't archived/);
  h.git.E2 = status(["wip.txt"], 0);
  await h.call("orch_archive_project", { slug: "demo", reason: "done" });
  const r = await h.post(WRITES.restoreProject, { slug: "demo" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(h.engine.project("demo")!.archivedAt, null, "back in the active list");
  assert.equal(h.rec.spawned[0]!.folder, h.folder);
  assert.ok(h.rec.spawned[0]!.prompt.trimEnd().endsWith(`Read ${join(h.folder, "handoff-2026-12-01.md")} before anything else.`));

  await h.post(WRITES.archiveProject, { slug: "demo", force: true });
  const t = await h.call("orch_restore_project", { slug: "demo" });
  assert.equal(t.ok, true, t.text);
  assert.ok(h.rec.spawned[1]!.prompt.trimEnd().endsWith("handoff-2026-12-01.md before anything else."));
});

test("a status bb can't read counts as work in flight: the archive is refused unless forced", async () => {
  const h = await host();
  h.hooks.get = (id) => {
    if (id === "T-1") throw new Error("host unreachable");
  };
  const r = await h.call("orch_archive_project", { slug: "demo", reason: "done" });
  assert.equal(r.ok, false);
  assert.match(r.text, /thread:demo:1's state couldn't be read \(host unreachable\)/, "an unknown status may be a turn writing to its worktree");
  assert.equal(h.engine.project("demo")!.archivedAt, null);
});

test("a PR state that can't be read fresh keeps the worktree", async () => {
  for (const [why, set, expect] of [
    ["unavailable", (h: Awaited<ReturnType<typeof host>>) => (h.prs.E2 = { outcome: "unavailable", message: "gh isn't logged in" }), "PR state unread: gh isn't logged in"],
    ["missing", (h: Awaited<ReturnType<typeof host>>) => (h.prs.E2 = "missing"), "PR state unread: no reading"],
    [
      "error",
      (h: Awaited<ReturnType<typeof host>>) =>
        (h.hooks.pr = () => {
          throw new Error("rpc timed out");
        }),
      "PR state unread: rpc timed out",
    ],
  ] as const) {
    const h = await host();
    set(h);
    const r = await h.call("orch_archive_project", { slug: "demo", reason: "done" });
    assert.equal(r.ok, true, r.text);
    assert.equal(h.threads.get("T-2")!.archivedAt, null, `${why}: an open PR it couldn't see would lose its worktree`);
    assert.ok(r.text.includes(`thread:demo:2 (T-2): ${expect}`), `${why}: ${r.text}`);
  }
});

test("a lead on a managed worktree gets the same git and PR checks as a thread", async () => {
  const h = await host();
  h.managed.add("E0");
  h.git.E0 = status(["notes.md"], 0);
  const r = await h.call("orch_archive_project", { slug: "demo", reason: "done" });
  assert.deepEqual(h.rec.archived, ["T-1", "T-2"]);
  assert.equal(h.threads.get("T-lead")!.archivedAt, null, "its uncommitted notes would go with the worktree");
  assert.match(r.text, /lead:demo \(T-lead\): dirty: uncommitted changes in 1 file\(s\): notes\.md/);
});

test("a thread is kept while bb's archive would take anything else with it: a lifecycle dependent, a hidden fork, or a child under an archived one", async () => {
  for (const [why, add, other] of [
    ["lifecycle dependent", (h: Awaited<ReturnType<typeof host>>) => h.th("S", null, null, { lifecycleOwnerThreadId: "T-1" }), "S"],
    ["hidden fork", (h: Awaited<ReturnType<typeof host>>) => h.th("F", null, null, { sourceThreadId: "T-1", visibility: "hidden" }), "F"],
    ["through an archived child", (h: Awaited<ReturnType<typeof host>>) => (h.th("A", null, "T-1", { archivedAt: 1 }), h.th("B", null, "A")), "B"],
  ] as const) {
    const h = await host();
    add(h);
    const r = await h.call("orch_archive_project", { slug: "demo", reason: "done" });
    assert.equal(r.ok, true, r.text);
    assert.equal(h.threads.get(other)!.archivedAt, null, `${why}: archiving T-1 would archive ${other} too`);
    assert.equal(h.threads.get("T-1")!.archivedAt, null, why);
    assert.match(r.text, new RegExp(`thread:demo:1 \\(T-1\\): live children: ${other}`), why);
    assert.equal(h.threads.get("T-lead")!.archivedAt, null, `${why}: the lead's archive would take T-1 and ${other}`);
  }
});

test("a dependent that appears after the check: caught by the read just before the archive, or unarchived at once if bb took it", async () => {
  {
    const h = await host();
    let reads = 0;
    h.hooks.read = (env) => {
      if (env === "E1" && ++reads === 2) h.th("N", null, "T-1");
    };
    const r = await h.call("orch_archive_project", { slug: "demo", reason: "done" });
    assert.equal(h.threads.get("N")!.archivedAt, null);
    assert.match(r.text, /thread:demo:1 \(T-1\): live children: N/);
  }
  {
    const h = await host();
    h.hooks.archive = (id) => {
      if (id === "T-1") h.th("Z", null, "T-1");
    };
    const r = await h.call("orch_archive_project", { slug: "demo", reason: "done" });
    assert.ok(h.rec.archived.includes("Z"), "bb's archive took it in the moment between the check and the archive");
    assert.deepEqual(h.rec.unarchived, ["T-1", "Z"], "the owner first: bb unarchives a dependent only after it");
    for (const id of ["T-1", "Z"]) assert.equal(h.threads.get(id)!.archivedAt, null, `${id} unarchived within bb's grace period: its worktree stays`);
    assert.match(r.text, /thread:demo:1 \(T-1\): not archived \(its archive took Z too; all unarchived at once\)/);
    assert.equal(h.threads.get("T-lead")!.archivedAt, null, "the lead's archive would take T-1 and Z");
    assert.ok(h.engine.board().some((b) => /bb's archive of T-1 took 1 more thread/.test(b.title)));
  }
});

test("a failed stop is reported in the reply and the Steward's list, not called stopped", async () => {
  const h = await host();
  h.git.E2 = status(["wip.txt"], 0);
  h.hooks.stop = (id) => {
    if (id === "T-2") throw new Error("host unreachable");
  };
  const r = await h.call("orch_archive_project", { slug: "demo", reason: "done" });
  assert.match(r.text, /thread:demo:2 \(T-2\): its stop failed before the checks \(host unreachable\); not stopped \(host unreachable\)/);
  const steward = h.engine.items().find((i) => i.recipient === "steward")!;
  assert.match(steward.body, /T-2\): its stop failed before the checks \(host unreachable\); not stopped/);
});

test("sweep --apply leaves the threads an archive kept: an open PR, or a dependent bb would take", async () => {
  const h = await host();
  h.prs.E2 = { outcome: "available", pullRequest: { url: "https://github.com/o/r/pull/5", state: "open" } };
  await h.call("orch_archive_project", { slug: "demo", reason: "done" });
  assert.deepEqual(h.rec.archived, ["T-1"]);
  const out = await h.cli(["sweep", "--apply"]);
  assert.equal(out.exitCode, 0, out.stderr);
  assert.deepEqual(h.rec.archived, ["T-1"], "sweep would archive the open-PR thread, and the lead with it");
  assert.match(out.stdout, /T-2: kept: open PR https:\/\/github\.com\/o\/r\/pull\/5/);

  const k = await host();
  k.th("F", null, null, { sourceThreadId: "T-1", visibility: "hidden" });
  await k.call("orch_archive_project", { slug: "demo", reason: "done" });
  const swept = await k.cli(["sweep", "--apply"]);
  assert.equal(k.threads.get("T-1")!.archivedAt, null, "sweep would archive T-1 and its hidden fork with it");
  assert.match(swept.stdout, /T-1: kept: live children: F/);
});

// Ignored work files under .git/info/exclude (like /library/) don't show in git status, so archive must keep their worktrees while still archiving worktrees with only ignored caches or deps.
test("archiving keeps a worktree with ignored work files (naming up to 5 on the board) and archives one with only ignored deps/caches", async () => {
  const initRepo = (dir: string, excludes: string) => {
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["-C", dir, "init", "-q"]);
    writeFileSync(join(dir, "tracked.txt"), "ok\n");
    execFileSync("git", ["-C", dir, "add", "tracked.txt"]);
    execFileSync("git", ["-C", dir, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"]);
    appendFileSync(join(dir, ".git", "info", "exclude"), excludes);
  };

  const h = await host();
  const wt1 = join(h.root, "wt", "E1");
  const wt2 = join(h.root, "wt", "E2");
  initRepo(wt1, "\nnode_modules/\n__pycache__/\n");
  mkdirSync(join(wt1, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(wt1, "node_modules", "pkg", "index.js"), "");
  mkdirSync(join(wt1, "__pycache__"), { recursive: true });
  writeFileSync(join(wt1, "__pycache__", "mod.pyc"), "");

  initRepo(wt2, "\n/library/\n");
  mkdirSync(join(wt2, "library"), { recursive: true });
  writeFileSync(join(wt2, "library", "packet.txt"), "uncommitted input");

  const r = await h.call("orch_archive_project", { slug: "demo", reason: "done" });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(h.rec.archived, ["T-1"], "ignored deps/caches still count as clean");
  assert.equal(h.threads.get("T-2")!.archivedAt, null, "ignored work keeps the worktree out of bb archive");
  assert.equal(h.threads.get("T-lead")!.archivedAt, null, "lead stays while its kept child stays");
  assert.deepEqual(new Set(h.rec.hidden), new Set(["T-2", "T-lead"]));
  const notice = h.engine.board().find((b) => b.kind === "notice" && b.title.includes("2 kept"))!;
  assert.match(notice.body, /thread:demo:2 \(T-2\): dirty: ignored work in 1 path\(s\): library\//);
  const steward = h.engine.items().find((i) => i.recipient === "steward" && i.body.includes("kept their worktrees"))!;
  assert.match(steward.body, /library\//);

  const hMany = await host();
  const wtMany = join(hMany.root, "wt", "E2");
  initRepo(wtMany, "\n*.dat\n");
  for (const name of ["a.dat", "b.dat", "c.dat", "d.dat", "e.dat", "f.dat"]) writeFileSync(join(wtMany, name), "x");
  await hMany.call("orch_archive_project", { slug: "demo", reason: "done" });
  const manyNotice = hMany.engine.board().find((b) => b.kind === "notice" && b.title.includes("2 kept"))!;
  assert.match(manyNotice.body, /ignored work in 6 path\(s\): a\.dat, b\.dat, c\.dat, d\.dat, e\.dat \(\+1 more\)/);
});

// Unknown local host, remote worktrees, and unreadable local git dirs must fail closed during archive rather than deleting worktrees unchecked.
test("archiving fails closed when host identity is unknown, worktree is remote, or ignored scan errors", async () => {
  const hUnknown = await host();
  hUnknown.setPrimaryHost(new Error("config unavailable"));
  const rUnknown = await hUnknown.call("orch_archive_project", { slug: "demo", reason: "done" });
  assert.equal(rUnknown.ok, true, rUnknown.text);
  assert.deepEqual(hUnknown.rec.archived, []);
  assert.match(rUnknown.text, /git status unread: its ignored files couldn't be read \(couldn't determine local host\)/);

  const hRemote = await host();
  hRemote.envHosts.E2 = "host-remote";
  const rRemote = await hRemote.call("orch_archive_project", { slug: "demo", reason: "done" });
  assert.equal(rRemote.ok, true, rRemote.text);
  assert.deepEqual(hRemote.rec.archived, ["T-1"]);
  assert.equal(hRemote.threads.get("T-2")!.archivedAt, null);
  assert.match(rRemote.text, /remote worktree ignored files cannot be checked/);

  const hBroken = await host();
  rmSync(join(hBroken.root, "wt", "E2", ".git"), { recursive: true, force: true });
  writeFileSync(join(hBroken.root, "wt", "E2", ".git"), "gitdir: /nonexistent/broken\n");
  const rBroken = await hBroken.call("orch_archive_project", { slug: "demo", reason: "done" });
  assert.equal(rBroken.ok, true, rBroken.text);
  assert.deepEqual(hBroken.rec.archived, ["T-1"]);
  assert.equal(hBroken.threads.get("T-2")!.archivedAt, null);
  assert.match(rBroken.text, /git status unread: its ignored files couldn't be read/);
});

// sweep and sweep --apply must keep retired threads holding ignored work (like library/ or .agent-project/) and never scan a worktree twice in --apply.
test("sweep and sweep --apply keep ignored work and avoid duplicate worktree scans", async () => {
  const h = await host();
  const wt2 = join(h.root, "wt", "E2");
  appendFileSync(join(wt2, ".git", "info", "exclude"), "\n/library/\n");
  mkdirSync(join(wt2, "library"), { recursive: true });
  writeFileSync(join(wt2, "library", "packet.txt"), "work");
  await h.call("orch_archive_project", { slug: "demo", reason: "done" });
  assert.deepEqual(h.rec.archived, ["T-1"]);

  h.rec.gitReads.length = 0;
  const listed = await h.cli(["sweep"]);
  assert.equal(listed.exitCode, 0, listed.stderr);
  assert.match(listed.stdout, /T-2 .* dirty: ignored work in 1 path\(s\): library\//);

  h.rec.gitReads.length = 0;
  const applied = await h.cli(["sweep", "--apply"]);
  assert.equal(applied.exitCode, 0, applied.stderr);
  assert.equal(h.threads.get("T-2")!.archivedAt, null);
  assert.match(applied.stdout, /T-2: kept: dirty: ignored work in 1 path\(s\): library\//);
  assert.equal(h.rec.gitReads.filter((e) => e === "E2").length, 1, "sweep --apply scans E2 only once");
});
