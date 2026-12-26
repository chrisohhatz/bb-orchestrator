// A worktree is archived only when nothing in it would be lost (core/clean.ts). What matters: uncommitted files and
// commits that exist only in the worktree refuse, with a reason the lead can act on; a branch in its base branch (also
// merged locally without a PR, as in a repo with no remote) or pushed to its remote is clean.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { filterIgnoredWork, isEnvironmentDestroyed, isEnvironmentGoneError, listIgnoredWork, remoteBranchFor, worktreeVerdict, type WorkspaceRead } from "../core/clean.ts";
import { testScratchDir } from "./scratch.ts";

const SCRATCH = testScratchDir();
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function ws(o: { files?: (string | { path: string; status: string })[]; ahead?: number; unmerged?: boolean; squashDone?: boolean; base?: string | null; branch?: string; state?: string; fileCount?: number }): WorkspaceRead {
  const files = o.files ?? [];
  const ahead = o.ahead ?? 0;
  return {
    outcome: "available",
    workspace: {
      workingTree: { hasUncommittedChanges: files.length > 0, state: o.state ?? (files.length ? "dirty" : "clean"), fileCount: o.fileCount ?? files.length, files: files.map((f) => (typeof f === "string" ? { path: f, status: "M" } : f)) },
      checkout: { kind: "branch", branchName: o.branch ?? "feat" },
      branch: { currentBranch: o.branch ?? "feat", defaultBranch: "main" },
      mergeBase:
        o.base === null
          ? null
          : {
              mergeBaseBranch: o.base ?? "main",
              aheadCount: ahead,
              hasCommittedUnmergedChanges: o.unmerged ?? ahead > 0,
              squashMergeCheckComplete: o.squashDone ?? true,
              commits: Array.from({ length: ahead }, (_, i) => ({ shortSha: `c${i}`, subject: `commit ${i}` })),
            },
    },
  };
}

test("uncommitted files refuse, naming them", () => {
  const v = worktreeVerdict(ws({ files: ["a.ts", "b.ts"] }), [], null);
  assert.deepEqual(v, { clean: false, kind: "dirty", why: "uncommitted changes in 2 file(s): a.ts, b.ts" });
  const many = worktreeVerdict(ws({ files: ["1", "2", "3", "4", "5", "6", "7"] }), [], null);
  assert.match(many.why, /\(\+2 more\)/);
});

test("untracked handoff-*.md and report.md at the root don't make a worktree dirty (they never go into a PR branch); anything else does", () => {
  const note = { path: "handoff-2026-11-14.md", status: "??" };
  const report = { path: "report.md", status: "??" };
  assert.deepEqual(worktreeVerdict(ws({ files: [note, report], state: "untracked" }), [], null), { clean: true, inBase: true, why: "its branch is in main" });
  assert.deepEqual(worktreeVerdict(ws({ files: [note, report, { path: "notes.txt", status: "??" }], state: "untracked" }), [], null), { clean: false, kind: "dirty", why: "uncommitted changes in 1 file(s): notes.txt" });
  assert.equal(worktreeVerdict(ws({ files: [{ path: "report.md", status: "M" }] }), [], null).clean, false, "a tracked report.md that changed is a real change");
  assert.equal(worktreeVerdict(ws({ files: [{ path: "handoff-2026-11-14.md", status: "M" }] }), [], null).clean, false, "a tracked, edited handoff file is a real change");
  assert.equal(worktreeVerdict(ws({ files: [{ path: "docs/handoff-x.md", status: "??" }] }), [], null).clean, false, "only at the worktree root");
  assert.equal(worktreeVerdict(ws({ files: [note], fileCount: 40, state: "untracked" }), [], null).clean, false, "bb truncated the list: the rest may be real changes");
  assert.match(worktreeVerdict(ws({ files: [note], state: "untracked", ahead: 1 }), [], null).why, /^1 commit\(s\) not in main/, "its commits are still judged");
});

test("a branch in its base branch is clean, also when squash-merged or merged locally with no remote", () => {
  assert.deepEqual(worktreeVerdict(ws({ ahead: 0 }), [], null), { clean: true, inBase: true, why: "its branch is in main" });
  // squash merge: the commits are ahead by sha, but their changes are all in main
  assert.equal(worktreeVerdict(ws({ ahead: 3, unmerged: false }), ["origin/main"], null).clean, true);
});

test("never a false clean: an unfinished squash check, or a working tree bb doesn't call clean, refuses", () => {
  assert.equal(worktreeVerdict(ws({ ahead: 3, unmerged: false, squashDone: false }), [], null).clean, false, "bb hasn't finished comparing the squash");
  assert.equal(worktreeVerdict(ws({ state: "conflicted" }), [], null).clean, false, "a state bb--git may add later");
  assert.equal(worktreeVerdict(ws({ state: "untracked" }), [], null).clean, false);
});

test("committed but unmerged work is judged by its commits, not called uncommitted (bb--git's committed_unmerged)", () => {
  assert.match(worktreeVerdict(ws({ ahead: 1, state: "committed_unmerged" }), [], null).why, /^1 commit\(s\) not in main and there is no remote/);
  assert.equal(worktreeVerdict(ws({ ahead: 1, state: "committed_unmerged" }), ["origin/feat"], ws({ ahead: 0, base: "origin/feat" })).clean, true);
});

test("commits only in the worktree refuse: no remote, not pushed, or the remote copy behind", () => {
  assert.deepEqual(worktreeVerdict(ws({ ahead: 2 }), [], null), { clean: false, kind: "unpushed", why: "2 commit(s) not in main and there is no remote: c0 commit 0, c1 commit 1" });
  assert.match(worktreeVerdict(ws({ ahead: 1 }), ["origin/main"], null).why, /feat isn't pushed/);
  assert.match(worktreeVerdict(ws({ ahead: 1 }), ["origin/main", "origin/feat"], ws({ ahead: 1, base: "origin/feat" })).why, /origin\/feat is behind/);
});

test("a branch pushed to its remote is clean, though not merged", () => {
  const v = worktreeVerdict(ws({ ahead: 2 }), ["origin/feat"], ws({ ahead: 0, base: "origin/feat" }));
  assert.deepEqual(v, { clean: true, inBase: false, why: "its branch is pushed (origin/feat)" });
});

test("an unreadable status or no base branch refuses instead of guessing", () => {
  assert.match(worktreeVerdict({ outcome: "unavailable", reason: "not_a_repo", message: "not a git repository" }, [], null).why, /unavailable \(not a git repository\)/);
  assert.match(worktreeVerdict(ws({ base: null }), [], null).why, /can't be compared/);
  assert.deepEqual(worktreeVerdict(ws({ base: null }), ["origin/feat"], ws({ ahead: 0, base: "origin/feat" })), { clean: true, inBase: false, why: "its branch is pushed (origin/feat)" });
});

test("only bb--git's path_not_found counts as a gone worktree; other unavailable codes still refuse", () => {
  assert.deepEqual(
    worktreeVerdict({ outcome: "unavailable", failure: { code: "path_not_found", message: "Path does not exist: /repo/wt" } }, [], null),
    { clean: true, inBase: false, why: "its worktree no longer exists" },
  );
  for (const r of [
    { outcome: "unavailable", failure: { code: "permission_denied", message: "EACCES: permission denied" } },
    { outcome: "unavailable", failure: { code: "not_git_repo", message: "Path is not a git repository: /repo/wt" } },
    { outcome: "unavailable", failure: { code: "unknown_environment", message: "Unknown environment" } },
    { outcome: "unavailable", failure: { code: "unknown", message: "Host is offline" } },
    { outcome: "unavailable", failure: { code: "unknown", message: "Path does not exist: /repo/wt" } },
    { outcome: "unavailable", reason: "git_failed", message: "git log timed out after 15000ms" },
    { outcome: "not_applicable", reason: "non_git_environment", message: "Workspace status is not available for non-git environments" },
    { outcome: "failed", message: "Workspace status unavailable." },
  ] satisfies WorkspaceRead[]) {
    const v = worktreeVerdict(r, [], null);
    assert.equal(v.clean, false, JSON.stringify(r));
    if (!v.clean) {
      assert.equal(v.kind, "unread");
      assert.match(v.why, /^its git status is unavailable \(/);
    }
  }
});

test("environment gone and destroyed predicates match only bb's positive signals", () => {
  assert.equal(isEnvironmentDestroyed({ status: "destroyed" }), true);
  assert.equal(isEnvironmentDestroyed({ lifecycle: { phase: "destroyed" } }), true);
  for (const env of [{ status: "ready", lifecycle: { phase: "active" } }, { status: "ready", lifecycle: { phase: "teardown" } }, { status: "error" }, null, undefined]) {
    assert.equal(isEnvironmentDestroyed(env), false, JSON.stringify(env));
  }

  assert.equal(isEnvironmentGoneError({ code: "environment_not_found" }), true);
  assert.equal(isEnvironmentGoneError({ body: { code: "environment_not_found" } }), true);
  assert.equal(isEnvironmentGoneError({ body: { error: { code: "environment_not_found" } } }), true);
  for (const err of [
    { status: 404, message: "Environment not found" },
    { status: 404, code: "http_404", message: "Not found" },
    { status: 503, code: "host_unavailable" },
    new Error("Environment not found"),
    null,
    "environment_not_found",
  ]) {
    assert.equal(isEnvironmentGoneError(err), false, JSON.stringify(err));
  }
});

test("the remote copy is origin's, else the only remote's", () => {
  assert.equal(remoteBranchFor("feat", ["upstream/feat", "origin/feat"]), "origin/feat");
  assert.equal(remoteBranchFor("feat", ["upstream/feat"]), "upstream/feat");
  assert.equal(remoteBranchFor("feat", ["a/feat", "b/feat"]), null, "two candidates: no guess");
  assert.equal(remoteBranchFor(null, ["origin/feat"]), null);
});

test("with its base unreadable, only a branch 0 commits ahead of its remote copy is safe, never as in its base", () => {
  const head = ws({ base: null });
  const timeout = "git log timed out after 15000ms";
  assert.deepEqual(worktreeVerdict(head, ["origin/feat"], ws({ ahead: 0, base: "origin/feat" }), timeout), { clean: true, inBase: false, why: "its branch is pushed (origin/feat)" });
  assert.deepEqual(worktreeVerdict(head, ["origin/feat"], ws({ ahead: 1, base: "origin/feat" }), timeout), {
    clean: false,
    kind: "unread",
    why: "its branch couldn't be compared with its base (git log timed out after 15000ms) and origin/feat is behind",
  });
  assert.match(worktreeVerdict(head, ["origin/main"], null, timeout).why, /feat isn't pushed$/);
  assert.match(worktreeVerdict(head, [], null, timeout).why, /there is no remote$/);
  assert.equal(worktreeVerdict(ws({ base: null, files: ["a.ts"] }), ["origin/feat"], ws({ ahead: 0, base: "origin/feat" }), timeout).clean, false);
});

// Ignored work files make a worktree dirty naming up to 5 paths, while ignored dependency, cache, build output and root exempt notes stay clean.
test("ignored work paths refuse naming up to 5 and ignored deps/caches/build outputs are excluded", () => {
  assert.deepEqual(
    filterIgnoredWork([
      "node_modules/",
      "packages/web/node_modules/",
      "old_pkg/",
      "old_pkg/node_modules/",
      ".cache/",
      "src/__pycache__/",
      ".venv/",
      "venv/",
      "dist/",
      "apps/ui/build/",
      ".scratch-test/",
      ".scratch/",
      "test/.scratch/",
      ".pytest_cache/",
      ".mypy_cache/",
      ".ruff_cache/",
      "apps/api/.ruff_cache/.gitignore",
      "apps/api/.ruff_cache/0.14.10/",
      "apps/api/.ruff_cache/CACHEDIR.TAG",
      ".next/",
      ".turbo/",
      ".nx/cache/",
      "apps/mobile/.expo/",
      "apps/mobile/.remote-sim/",
      "orchestrator/test/.tsx-render/",
      ".tmp/",
      ".vite/",
      ".parcel-cache/",
      ".eslintcache/",
      ".tox/",
      ".hypothesis/",
      "cdk.out/",
      ".cdk.out/",
      "out-tsc/",
      "apps/api/.checkpoint-redis/",
      ".idea/",
      ".ministack-slot15/",
      "db/.temp/",
      "db/.branches/",
      "target/",
      "coverage/",
      ".claude/.cc-writes/",
      ".claude/context-receipts.log",
      ".claude/CONTEXT.md",
      ".claude/context-archive.md",
      ".claude/settings.local.json",
      ".claude/scheduled_tasks.json",
      ".claude/routines/.state/",
      ".pi/.runtime/",
      "sub/.pi/.runtime/state.json",
      ".yarn/install-state.gz",
      "apps/frontend/tsconfig.tsbuildinfo",
      "apps/frontend/next-env.d.ts",
      "apps/mobile/expo-env.d.ts",
      ".env.worktree",
      "pkg/mod.pyc",
      "sub/.DS_Store",
      "handoff-2026-12-11.md",
      "report.md",
    ]),
    [],
  );
  assert.deepEqual(filterIgnoredWork([".claude/"]), [".claude/"]);
  assert.deepEqual(
    filterIgnoredWork([
      "library/",
      ".agent-project/",
      "docs/report.md",
      "report.md/",
      "apps/web/build",
      "dist",
      ".pi/notes.md",
      ".yarn/patches/fix.patch",
      ".claude/worktrees/",
      ".claude/plans/design.md",
      ".claude/skills/custom/SKILL.md",
      ".claude/routines/custom.md",
    ]),
    [
      "library/",
      ".agent-project/",
      "docs/report.md",
      "report.md/",
      "apps/web/build",
      "dist",
      ".pi/notes.md",
      ".yarn/patches/fix.patch",
      ".claude/worktrees/",
      ".claude/plans/design.md",
      ".claude/skills/custom/SKILL.md",
      ".claude/routines/custom.md",
    ],
  );
  assert.deepEqual(worktreeVerdict(ws({ ahead: 0 }), [], null, null, ["library/"]), {
    clean: false,
    kind: "dirty",
    why: "ignored work in 1 path(s): library/",
  });
  assert.deepEqual(worktreeVerdict(ws({ ahead: 0 }), [], null, null, ["a", "b", "c", "d", "e", "f", "g"]), {
    clean: false,
    kind: "dirty",
    why: "ignored work in 7 path(s): a, b, c, d, e (+2 more)",
  });
  assert.deepEqual(worktreeVerdict(ws({ ahead: 0 }), [], null, null, ["library/a\nb.txt"]), {
    clean: false,
    kind: "dirty",
    why: "ignored work in 1 path(s): library/a\\nb.txt",
  });
  assert.deepEqual(worktreeVerdict(ws({ ahead: 0 }), [], null, null, null, "git failed"), {
    clean: false,
    kind: "unread",
    why: "its ignored files couldn't be read (git failed)",
  });
});

// A real git repo (and linked worktree) with /library/ in .git/info/exclude must count as dirty when library/ holds files, and clean when only node_modules/ or __pycache__/ are ignored.
test("listIgnoredWork detects /library/ from .git/info/exclude in repos and linked worktrees, and ignores node_modules/ and __pycache__/", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const root = mkdtempSync(join(SCRATCH, "clean-ignored-"));
  roots.push(root);
  const mainRepo = join(root, "main");
  const wt = join(root, "wt");
  mkdirSync(mainRepo);
  execFileSync("git", ["-C", mainRepo, "init", "-q"]);
  writeFileSync(join(mainRepo, "README.md"), "hi\n");
  execFileSync("git", ["-C", mainRepo, "add", "README.md"]);
  execFileSync("git", ["-C", mainRepo, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"]);
  appendFileSync(join(mainRepo, ".git", "info", "exclude"), "\n/library/\nnode_modules/\n__pycache__/\n*.pyc\n.DS_Store\n.ruff_cache/\n.nx/\n.tsx-render/\n.scratch/\n*.tsbuildinfo\n.yarn/install-state.gz\n.env*\n");
  mkdirSync(join(mainRepo, "apps", "frontend"), { recursive: true });
  writeFileSync(join(mainRepo, "apps", "frontend", ".env.local"), "API_URL=http://localhost:3000\n");
  execFileSync("git", ["-C", mainRepo, "worktree", "add", "-q", "-b", "feat", wt]);

  mkdirSync(join(wt, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(wt, "node_modules", "pkg", "index.js"), "");
  const sharedDeps = join(root, "shared-deps");
  mkdirSync(sharedDeps, { recursive: true });
  mkdirSync(join(wt, "apps", "web"), { recursive: true });
  symlinkSync(sharedDeps, join(wt, "apps", "web", "node_modules"));
  const wtAlias = join(root, "wt-link");
  symlinkSync(wt, wtAlias);
  mkdirSync(join(wt, "pkg", "__pycache__"), { recursive: true });
  writeFileSync(join(wt, "pkg", "__pycache__", "x.pyc"), "");
  mkdirSync(join(wt, "apps", "api", ".ruff_cache", "0.14.10"), { recursive: true });
  writeFileSync(join(wt, "apps", "api", ".ruff_cache", ".gitignore"), "*\n");
  writeFileSync(join(wt, "apps", "api", ".ruff_cache", "CACHEDIR.TAG"), "Signature");
  mkdirSync(join(wt, ".nx", "cache"), { recursive: true });
  writeFileSync(join(wt, ".nx", "cache", "d.json"), "{}");
  mkdirSync(join(wt, "test", ".tsx-render"), { recursive: true });
  writeFileSync(join(wt, "test", ".tsx-render", "a.mjs"), "");
  mkdirSync(join(wt, "test", ".scratch"), { recursive: true });
  writeFileSync(join(wt, "test", ".scratch", "tmp"), "");
  mkdirSync(join(wt, ".yarn"), { recursive: true });
  writeFileSync(join(wt, ".yarn", "install-state.gz"), "gz");
  writeFileSync(join(wt, "tsconfig.tsbuildinfo"), "{}");
  writeFileSync(join(wt, ".DS_Store"), "");
  writeFileSync(join(wt, ".env.worktree"), "PORT=4000\n");
  mkdirSync(join(wt, "apps", "frontend"), { recursive: true });
  writeFileSync(join(wt, "apps", "frontend", ".env.local"), "API_URL=http://localhost:3000\n");
  assert.deepEqual(await listIgnoredWork(wt), []);
  assert.deepEqual(await listIgnoredWork(wtAlias), [], "identical .env* exemption works through a symlinked worktree path");
  assert.equal(worktreeVerdict(ws({ ahead: 0 }), [], null, null, await listIgnoredWork(wt)).clean, true);

  // An env file modified in the worktree (or absent from main) is work, and main checkout never exempts itself.
  writeFileSync(join(wt, "apps", "frontend", ".env.local"), "API_URL=http://localhost:9999\n");
  assert.deepEqual(await listIgnoredWork(wt), ["apps/frontend/.env.local"]);
  assert.deepEqual(await listIgnoredWork(mainRepo), ["apps/frontend/.env.local"]);
  writeFileSync(join(wt, "apps", "frontend", ".env.local"), "API_URL=http://localhost:3000\n");

  mkdirSync(join(wt, "library"), { recursive: true });
  writeFileSync(join(wt, "library", "packet.txt"), "data");
  const found = await listIgnoredWork(wt);
  assert.deepEqual(found, ["library/"]);
  assert.deepEqual(worktreeVerdict(ws({ ahead: 0 }), [], null, null, found), {
    clean: false,
    kind: "dirty",
    why: "ignored work in 1 path(s): library/",
  });
});

// Junk dir names like build/ inside an ignored work dir (library/* or library/.gitignore), plus spaces/newlines and GIT_* hook env overrides, must still be detected as work.
test("listIgnoredWork keeps work under library/build/x, handles spaces/newlines, and ignores inherited GIT_* env vars", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const root = mkdtempSync(join(SCRATCH, "clean-edge-"));
  roots.push(root);
  const other = join(root, "other");
  mkdirSync(other);
  execFileSync("git", ["-C", other, "init", "-q"]);

  const repo = join(root, "repo");
  mkdirSync(join(repo, "library", "build"), { recursive: true });
  execFileSync("git", ["-C", repo, "init", "-q"]);
  writeFileSync(join(repo, "library", ".gitkeep"), "");
  execFileSync("git", ["-C", repo, "add", "-f", "library/.gitkeep"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"]);
  appendFileSync(join(repo, ".git", "info", "exclude"), "\n/library/*\nbuild/\n");
  writeFileSync(join(repo, "library", "build", "final.txt"), "work");
  writeFileSync(join(repo, "library", "my notes.txt"), "work");
  writeFileSync(join(repo, "library", "a\nb.txt"), "work");

  const saved: Record<string, string | undefined> = {};
  const overrides = {
    GIT_DIR: join(other, ".git"),
    GIT_WORK_TREE: other,
    GIT_INDEX_FILE: join(other, ".git", "index"),
    GIT_COMMON_DIR: join(other, ".git"),
    GIT_OBJECT_DIRECTORY: join(other, ".git", "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(other, ".git", "objects"),
  };
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const found = await listIgnoredWork(repo);
    assert.deepEqual(found.sort(), ["library/a\nb.txt", "library/build/", "library/my notes.txt"]);
    const v = worktreeVerdict(ws({ ahead: 0 }), [], null, null, found);
    assert.equal(v.clean, false);
    assert.ok(!v.why.includes("\n"), "newlines in paths are escaped for single-line display");
    assert.match(v.why, /library\/a\\nb\.txt/);
    assert.match(v.why, /library\/build\//);
    assert.match(v.why, /library\/my notes\.txt/);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// Blanket .claude/ exclusion would hide nested worktrees and plans, so only known Claude runtime files and verified ephemeral tool state are exempted while .claude/worktrees/, .claude/plans/, and symlinks to regular files named build still block.
test("listIgnoredWork inspects whole .claude/ dirs, keeps .claude/worktrees/ and .claude/plans/, handles S2 tool artifacts, and keeps build file symlinks", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const root = mkdtempSync(join(SCRATCH, "clean-claude-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  writeFileSync(join(repo, "README.md"), "ok\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"]);
  appendFileSync(
    join(repo, ".git", "info", "exclude"),
    "\n.claude/\n.idea\ndb/.temp/\ndb/.branches/\n.ministack-slot*\napps/api/.checkpoint-redis/\nbuild\n",
  );

  // Runtime-only .claude/ plus S2 tool artifacts (including 0-byte .idea and 0-byte .claude guard files) stay clean.
  mkdirSync(join(repo, ".claude", ".cc-writes"), { recursive: true });
  mkdirSync(join(repo, ".claude", "routines", ".state"), { recursive: true });
  writeFileSync(join(repo, ".claude", "CONTEXT.md"), "ctx");
  writeFileSync(join(repo, ".claude", "context-receipts.log"), "log");
  writeFileSync(join(repo, ".claude", "commands"), "");
  writeFileSync(join(repo, ".idea"), "");
  mkdirSync(join(repo, "db", ".temp"), { recursive: true });
  writeFileSync(join(repo, "db", ".temp", "cli-latest"), "1");
  mkdirSync(join(repo, "db", ".branches"), { recursive: true });
  writeFileSync(join(repo, "db", ".branches", "_current_branch"), "main");
  mkdirSync(join(repo, ".ministack-slot15"), { recursive: true });
  writeFileSync(join(repo, ".ministack-slot15", "state.json"), "{}");
  mkdirSync(join(repo, "apps", "api", ".checkpoint-redis"), { recursive: true });
  writeFileSync(join(repo, "apps", "api", ".checkpoint-redis", "redis.conf"), "");
  assert.deepEqual(await listIgnoredWork(repo), []);

  // Uncommitted work under .claude/worktrees/ or .claude/plans/ blocks even when whole .claude/ is ignored.
  mkdirSync(join(repo, ".claude", "worktrees", "sub"), { recursive: true });
  writeFileSync(join(repo, ".claude", "worktrees", "sub", "wip.ts"), "export {};\n");
  assert.deepEqual(await listIgnoredWork(repo), [".claude/"]);
  rmSync(join(repo, ".claude", "worktrees"), { recursive: true, force: true });

  mkdirSync(join(repo, ".claude", "plans"), { recursive: true });
  writeFileSync(join(repo, ".claude", "plans", "plan.md"), "# plan\n");
  assert.deepEqual(await listIgnoredWork(repo), [".claude/"]);
  rmSync(join(repo, ".claude", "plans"), { recursive: true, force: true });

  // A non-empty .idea file or a symlink named build pointing to a regular file still counts as work.
  writeFileSync(join(repo, ".idea"), "real note");
  const targetFile = join(root, "real-file.txt");
  writeFileSync(targetFile, "important");
  symlinkSync(targetFile, join(repo, "build"));
  assert.deepEqual((await listIgnoredWork(repo)).sort(), [".idea", "build"]);
});
