import assert from "node:assert/strict";
import { test } from "node:test";
import { cpuDelta, groupContainers, parseCpuTimes, parseDf, parseDocker, parseMeminfo, parsePool, attributeSlot, classifyPoolSlot, pickSizeJob, cpuPercent, etFromRunTime, duPacingBlocked, flagLargest, inSlotDir, parseDuOutput, parseProcStat, poolStateCounts, parseLaneReceipt, panelStale, parseUpMinutes, pickServingReceipt, parseVmstat, stackLabel, swapRatePerSecond } from "../core/parse.ts";

test("df -P parses a long device name wrapped onto two lines", () => {
  const text = [
    "Filesystem                         Size  Used Avail Use% Mounted on",
    "/dev/mapper/very-long-device-name-that-wraps-onto-the-next-line-for-this-row",
    "                                     100G   85G   15G  85% /",
    "/dev/nvme1n1                      200G  190G   10G  95% /workspace",
    "tmpfs                              10G     0   10G   0% /tmp",
  ].join("\n");
  const rows = parseDf(text);
  assert.equal(rows.length, 3);
  assert.equal(rows[0]!.filesystem, "/dev/mapper/very-long-device-name-that-wraps-onto-the-next-line-for-this-row");
  assert.equal(rows[0]!.mount, "/");
  assert.equal(rows[0]!.percent, 85);
  assert.equal(rows[1]!.mount, "/workspace");
});

test("pool.json counts quarantined slots and keeps lease age inputs", () => {
  const text = JSON.stringify({ worktrees: [
    { slot: 20, leased: true, lease_holder: "lead:factory-visualizer", lease_branch: "factory-tab", quarantined: false, leased_at: 1766300000 },
    { slot: 3, leased: false, lease_holder: null, lease_branch: null, quarantined: "slot 3: MISSING-.git; admin dir unknown", leased_at: 1766200000 },
    { slot: 4, leased: false, lease_holder: null, lease_branch: null, quarantined: false, leased_at: null },
  ] });
  const slots = parsePool(text);
  assert.deepEqual(slots.map((s) => s.status), ["quarantined", "available", "leased"]);
  assert.equal(slots[0]!.quarantined, true);
  assert.match(slots[0]!.reason ?? "", /MISSING/);
  assert.equal(slots[2]!.holder, "lead:factory-visualizer");
  assert.equal(slots[2]!.leasedAt, 1766300000);
});

test("docker ps json lines parse to name image state status", () => {
  const text = [
    JSON.stringify({ Names: "/web", Image: "nginx:1", State: "running", Status: "Up 2 hours" }),
    JSON.stringify({ Names: "/old", Image: "busybox", State: "exited", Status: "Exited (0) 3 days ago" }),
  ].join("\n");
  const rows = parseDocker(text);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { name: "web", image: "nginx:1", state: "running", status: "Up 2 hours" });
});

test("proc stat delta math gives busy idle and iowait shares", () => {
  const before = parseCpuTimes("cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 100 0 100 800 0 0 0 0 0 0\n");
  const after = parseCpuTimes("cpu  150 0 150 900 50 0 0 0 0 0\ncpu0 150 0 150 900 50 0 0 0 0 0\n");
  assert.deepEqual(cpuDelta(before, after), { busyPct: 40, idlePct: 60, iowaitPct: 20 });
});

test("meminfo and vmstat parsing feeds swap rate", () => {
  const mem = parseMeminfo("MemTotal:       16384000 kB\nMemAvailable:    4096000 kB\nSwapTotal:       2097152 kB\nSwapFree:        1048576 kB\n");
  assert.equal(mem.MemAvailable, 4096000);
  assert.equal(mem.SwapTotal, 2097152);
  const before = parseVmstat("pswpin 10\npswpout 20\n");
  const after = parseVmstat("pswpin 110\npswpout 70\n");
  assert.equal(swapRatePerSecond(before, after, 1), 150);
  assert.equal(swapRatePerSecond(before, after, 2), 75);
});

test("docker containers group by stack with running healthy created counts", () => {
  const groups = groupContainers([
    { name: "supabase_studio_hatz-ai-infra-slot36", image: "studio", state: "running", status: "Up 16 minutes (healthy)" },
    { name: "supabase_db_hatz-ai-infra-slot36", image: "postgres", state: "running", status: "Up 16 minutes (healthy)" },
    { name: "supabase_auth_hatz-ai-infra-slot46", image: "auth", state: "created", status: "Created" },
    { name: "hatz-api-slot46-redis-1", image: "redis", state: "running", status: "Up 3 days" },
    { name: "lonely", image: "busybox", state: "exited", status: "Exited (0) 3 days ago" },
  ]);
  assert.equal(stackLabel("supabase_studio_hatz-ai-infra-slot36"), "hatz-ai-infra-slot36");
  assert.equal(stackLabel("plain"), "other");
  assert.deepEqual(groups.map((g) => g.label), ["hatz-ai-infra-slot36", "hatz-ai-infra-slot46", "hatz-api-slot46", "other"]);
  assert.deepEqual({ total: groups[0]!.total, running: groups[0]!.running, healthy: groups[0]!.healthy, created: groups[0]!.created }, { total: 2, running: 2, healthy: 2, created: 0 });
  assert.equal(groups[1]!.created, 1);
  assert.equal(groups[2]!.running, 1);
  assert.equal(groups[3]!.total, 1);
});

test("lane receipt parses serving branch sha and members, and staleness flags over 30 minutes", () => {
  const receipt = parseLaneReceipt(JSON.stringify({
    slot: 20,
    lane_ref: "bb/qa-mega-1220k6p-thr_pbqd5mgt4r",
    base_sha: "2885b15f201a23a92476141ee8c5b23ab7e8eb91",
    integration_sha: "3d1fd13670b566d413a78762888877f8438338fe",
    members: [{ pr: 13072, head_sha: "c0f94913f3e015cf31e3316564518edc36673a27" }],
  }));
  assert.equal(receipt.laneRef, "bb/qa-mega-1220k6p-thr_pbqd5mgt4r");
  assert.equal(receipt.integrationSha, "3d1fd13670b566d413a78762888877f8438338fe");
  assert.deepEqual(receipt.members, [13072]);
  assert.equal(parseUpMinutes("Up 3 days"), 4320);
  assert.equal(parseUpMinutes("Created"), 0);
  const taken = Date.parse("2026-12-22T10:00:00Z");
  assert.equal(panelStale(taken - 29 * 60_000, taken), false);
  assert.equal(panelStale(taken - 31 * 60_000, taken), true);
});

test("serving pick chooses the receipt matching live sha over a newer-mtime non-match", () => {
  const older = { laneRef: "bb/qa-mega-1220k6p-thr_x", integrationSha: "3d1fd13670b566d413a78762888877f8438338fe", baseSha: "2885b15f", members: [13072], readAtMs: 1000, dirName: "1220k6-run" };
  const newerWrong = { laneRef: "bb/qa-mega-1220k7b-thr_x", integrationSha: "e8f92ca79388aab993d0dc5a3e622e38d4cc2967", baseSha: "13a91117", members: [12311, 13089], readAtMs: 2000, dirName: "1220k7b-run" };
  const picked = pickServingReceipt([newerWrong, older], "3d1fd13670b566d413a78762888877f8438338fe");
  assert.equal(picked.verified, true);
  assert.equal(picked.chosen?.dirName, "1220k6-run");
  const unverified = pickServingReceipt([newerWrong, older], "0000000000000000000000000000000000000000");
  assert.equal(unverified.verified, false);
  assert.equal(unverified.chosen?.dirName, "1220k7b-run");
  const noLive = pickServingReceipt([newerWrong, older], null);
  assert.equal(noLive.verified, false);
  assert.equal(noLive.chosen?.dirName, "1220k7b-run");
});

test("run times render in ET, not raw UTC", () => {
  const taken = Date.parse("2026-12-22T11:54:00Z");
  assert.equal(etFromRunTime("11:49Z", taken), "12/22, 6:49 AM ET");
  assert.equal(etFromRunTime("04:22Z", taken), "12/21, 11:22 PM ET");
  assert.equal(etFromRunTime("not-a-time", taken), "not-a-time");
  assert.equal(etFromRunTime("23:30Z", taken), "12/21, 6:30 PM ET");
});

test("pool slot classifier covers working idle stale quarantined and missing path", () => {
  const now = Date.parse("2026-12-22T15:00:00Z");
  const recent = now - 30 * 60_000;
  const old = now - 5 * 3600_000;
  assert.equal(classifyPoolSlot({ leased: true, quarantined: false, destroying: false, activityAtMs: recent }, now), "working");
  assert.equal(classifyPoolSlot({ leased: false, quarantined: false, destroying: false, activityAtMs: recent }, now), "idle");
  assert.equal(classifyPoolSlot({ leased: true, quarantined: false, destroying: false, activityAtMs: old }, now), "stale");
  assert.equal(classifyPoolSlot({ leased: true, quarantined: true, destroying: false, activityAtMs: recent }, now), "quarantined");
  assert.equal(classifyPoolSlot({ leased: false, quarantined: false, destroying: true, activityAtMs: recent }, now), "quarantined");
  assert.equal(classifyPoolSlot({ leased: true, quarantined: false, destroying: false, activityAtMs: null }, now), "stale");
  assert.equal(classifyPoolSlot({ leased: false, quarantined: false, destroying: false, activityAtMs: null }, now), "idle");
});

test("du output parses sizes and a missing line stays null pending", () => {
  const sizes = parseDuOutput("1073741824\t/workspace/.worktree-pool/1/hatz-services\n2147483648\t/workspace/.worktree-pool/2/hatz-services\n");
  assert.equal(sizes.get("/workspace/.worktree-pool/1/hatz-services"), 1073741824);
  assert.equal(sizes.get("/workspace/.worktree-pool/9/hatz-services") ?? null, null);
  const flagged = flagLargest([
    { slot: 1, sizeBytes: 10 * 2 ** 30 },
    { slot: 2, sizeBytes: 2 * 2 ** 30 },
    { slot: 3, sizeBytes: null },
    { slot: 4, sizeBytes: 12 * 2 ** 30 },
    { slot: 5, sizeBytes: 11 * 2 ** 30 },
    { slot: 6, sizeBytes: 9 * 2 ** 30 },
    { slot: 7, sizeBytes: 8 * 2 ** 30 },
  ], 3);
  assert.deepEqual([...flagged].sort((a, b) => a - b), [1, 4, 5]);
});

test("pool state counts split working from stale and add up to the squares", () => {
  const counts = poolStateCounts([
    { state: "working" }, { state: "working" }, { state: "idle" },
    { state: "stale" }, { state: "quarantined" }, { state: "quarantined" },
  ]);
  assert.deepEqual(counts, { working: 2, idle: 1, stale: 1, quarantined: 2, total: 6 });
});

test("slot attribution prefers holder thread ids, then ancestor threads, else unattributed", () => {
  const byThread = new Map([["thr_a", "proj-a"], ["thr_b", "proj-b"]]);
  assert.equal(attributeSlot({ holder: "thr_a worker", branch: "x", ancestorThreads: ["thr_b"] }, byThread), "proj-a");
  assert.equal(attributeSlot({ holder: "codex-thing", branch: "bb/thr_b-work", ancestorThreads: [] }, byThread), "proj-b");
  assert.equal(attributeSlot({ holder: "codex-thing", branch: "main", ancestorThreads: ["thr_b", "thr_a"] }, byThread), "proj-b");
  assert.equal(attributeSlot({ holder: "codex-thing", branch: "main", ancestorThreads: ["thr_unknown"] }, byThread), null);
  assert.equal(attributeSlot({ holder: null, branch: null, ancestorThreads: [] }, byThread), null);
});

test("proc stat parse and cpu delta math", () => {
  const stat = parseProcStat("123 (my proc) S 1 123 123 0 -1 4194304 100 0 0 0 250 50 0 0 20 0 1 0 1000 5000000 2000");
  assert.equal(stat?.ppid, 1);
  assert.equal(stat?.utimePlusStime, 300);
  assert.equal(stat?.comm, "my proc");
  assert.equal(cpuPercent(300, 500, 2, 100), 100);
  assert.equal(cpuPercent(300, 300, 1, 100), 0);
  assert.equal(parseProcStat("garbage"), null);
});

test("size job picker takes the oldest stale slot only, never a fresh cached one", () => {
  const now = Date.parse("2026-12-22T17:00:00Z");
  const hour = 3600_000;
  assert.equal(pickSizeJob([{ path: "a", atMs: now - 10 * hour }, { path: "b", atMs: now - 2 * hour }, { path: "c", atMs: now }], now), "a");
  assert.equal(pickSizeJob([{ path: "a", atMs: now - 30 * 60_000 }, { path: "b", atMs: now - 59 * 60_000 }], now), null);
  assert.equal(pickSizeJob([{ path: "a", atMs: null }, { path: "b", atMs: now - 5 * hour }], now), "a");
  assert.equal(pickSizeJob([], now), null);
});

test("slot subdirectory cwd counts as inside the slot for ancestry", () => {
  assert.equal(inSlotDir("/workspace/.worktree-pool/7/hatz-services/src/deep", "/workspace/.worktree-pool/7/hatz-services"), true);
  assert.equal(inSlotDir("/workspace/.worktree-pool/7/hatz-services", "/workspace/.worktree-pool/7/hatz-services"), true);
  assert.equal(inSlotDir("/workspace/.worktree-pool/77/hatz-services", "/workspace/.worktree-pool/7/hatz-services"), false);
  assert.equal(inSlotDir("/elsewhere", "/workspace/.worktree-pool/7/hatz-services"), false);
});

test("du pacing blocks within 75s of the last run and while load5 is at least 24", () => {
  const now = Date.parse("2026-12-22T17:00:00Z");
  assert.equal(duPacingBlocked(null, 10, now), false);
  assert.equal(duPacingBlocked(now - 30_000, 10, now), true);
  assert.equal(duPacingBlocked(now - 76_000, 10, now), false);
  assert.equal(duPacingBlocked(null, 24, now), true);
  assert.equal(duPacingBlocked(now - 10 * 60_000, 27, now), true);
  assert.equal(duPacingBlocked(now - 10 * 60_000, 23.9, now), false);
});
