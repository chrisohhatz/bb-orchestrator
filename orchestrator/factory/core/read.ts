import { execFile } from "node:child_process";
import { mkdir, open, readdir, readFile, readlink, stat, writeFile } from "node:fs/promises";
import { get as httpsGet } from "node:https";
import { cpus, homedir } from "node:os";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { classifyPoolSlot, cpuDelta, cpuPercent, duPacingBlocked, flagLargest, inSlotDir, insidePoolDir, parseCpuTimes, parseDf, parseDocker, parseDuOutput, parseFrozenLines, parseLaneReceipt, parseLaunched, parseLoadavg, parseMeminfo, parsePool, parseProcStat, parseQaRuns, parseVmstat, pickServingReceipt, pickSizeJob, parseWrapperLine, rowsStateFromSignal, swapRatePerSecond } from "./parse.ts";
import type { HostSnapshot } from "../host-contract.ts";

const run = promisify(execFile);
export type FactoryReadOpts = { allowDu?: boolean; healthUrl?: string | null; megaDir?: string | null; poolDir?: string | null; qaRcptDir?: string | null; slotQueueMd?: string | null };
let activeOpts: Required<FactoryReadOpts> = { allowDu: true, healthUrl: null, megaDir: null, poolDir: null, qaRcptDir: null, slotQueueMd: null };
const poolDirOrThrow = () => { if (!activeOpts.poolDir) throw new Error("pool dir not configured"); return activeOpts.poolDir; };
const megaDirOrThrow = () => { if (!activeOpts.megaDir) throw new Error("mega dir not configured"); return activeOpts.megaDir; };
const qaDirOrThrow = () => { if (!activeOpts.qaRcptDir) throw new Error("qa receipt dir not configured"); return activeOpts.qaRcptDir; };
type Panel<T> = { ok: true; data: T } | { ok: false; reason: string };
export const unavailableReason = (error: unknown): { ok: false; reason: string } => {
  const code = (error as { code?: unknown })?.code;
  if (code === "ENOENT") return { ok: false, reason: "not found (ENOENT)" };
  if (code === "EACCES" || code === "EPERM") return { ok: false, reason: "permission denied" };
  return { ok: false, reason: error instanceof Error ? error.message.split("\n")[0]!.slice(0, 160) : String(error).slice(0, 160) };
};
const settle = async <T>(read: () => Promise<T>): Promise<Panel<T>> => {
  try { return { ok: true, data: await read() }; } catch (error) { return unavailableReason(error); }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function dfText(args: string[]): Promise<string> {
  const { stdout } = await run("df", args, { timeout: 8000, maxBuffer: 1024 * 1024 });
  return String(stdout);
}
async function dockerText(args: string[]): Promise<string> {
  const { stdout } = await run("docker", args, { timeout: 8000, maxBuffer: 1024 * 1024 });
  return String(stdout);
}
async function readPoolText(poolPath: string): Promise<string> {
  return readFile(poolPath, "utf8");
}
async function readDisk() {
  const workspacePath = activeOpts.poolDir ? dirname(activeOpts.poolDir) : null;
  const [root, workspace, tmp] = await Promise.all([dfText(["-P", "-h", "/"]), workspacePath ? dfText(["-P", "-h", workspacePath]) : Promise.resolve(""), dfText(["-i", "-P", "/tmp"])]);
  const mounts = [...parseDf(root), ...parseDf(workspace)];
  const inodeRows = parseDf(tmp);
  const first = inodeRows[0];
  return { mounts, tmpInodes: first ? { filesystem: first.filesystem, usedI: first.used, availI: first.avail, percent: first.percent, mount: first.mount } : null };
}
async function readCpu() {
  const beforeText = await readFile("/proc/stat", "utf8");
  const [loadText] = await Promise.all([readFile("/proc/loadavg", "utf8"), sleep(1000)]);
  const afterText = await readFile("/proc/stat", "utf8");
  const delta = cpuDelta(parseCpuTimes(beforeText), parseCpuTimes(afterText));
  const load = parseLoadavg(loadText);
  return { ...delta, ...load, cores: cpus().length };
}
async function readMemory() {
  const vmBefore = await readFile("/proc/vmstat", "utf8");
  await sleep(1000);
  const [memAfter, vmAfter] = await Promise.all([readFile("/proc/meminfo", "utf8"), readFile("/proc/vmstat", "utf8")]);
  const mem = parseMeminfo(memAfter);
  const swapTotalKb = mem.SwapTotal ?? 0;
  const swapFreeKb = mem.SwapFree ?? 0;
  const swapPct = swapTotalKb > 0 ? Math.round((1000 * (swapTotalKb - swapFreeKb)) / swapTotalKb) / 10 : 0;
  return {
    memTotalKb: mem.MemTotal ?? 0,
    memAvailableKb: mem.MemAvailable ?? 0,
    swapTotalKb,
    swapFreeKb,
    swapPct,
    swapPagesPerSec: swapRatePerSecond(parseVmstat(vmBefore), parseVmstat(vmAfter), 1),
  };
}

const SIZE_CACHE_PATH = join(homedir(), ".local", "state", "factory-pool", "sizes.json");
const sizeMem = new Map<string, { bytes: number; atMs: number }>();
let sizeLoaded = false;
let sizeJob: Promise<void> | null = null;
let lastDuAtMs: number | null = null;
async function waitForDuSlot(): Promise<void> {
  for (;;) {
    const load5 = parseLoadavg(await readFile("/proc/loadavg", "utf8").catch(() => "")).load5;
    if (!duPacingBlocked(lastDuAtMs, load5, Date.now())) return;
    await sleep(5000);
  }
}
const sizeAttemptAt = new Map<string, number>();
async function loadSizes(): Promise<void> {
  if (sizeLoaded) return;
  sizeLoaded = true;
  try {
    const parsed = JSON.parse(await readFile(SIZE_CACHE_PATH, "utf8")) as Record<string, { bytes?: unknown; at?: unknown }>;
    for (const [path, entry] of Object.entries(parsed)) {
      if (typeof entry?.bytes === "number" && typeof entry?.at === "number") sizeMem.set(path, { bytes: entry.bytes, atMs: entry.at });
    }
  } catch { sizeMem.clear(); }
}
async function persistSizes(): Promise<void> {
  try {
    await mkdir(join(SIZE_CACHE_PATH, ".."), { recursive: true });
    await writeFile(SIZE_CACHE_PATH, JSON.stringify(Object.fromEntries([...sizeMem].map(([path, e]) => [path, { bytes: e.bytes, at: e.atMs }]))));
  } catch { return; }
}
function kickPoolSizes(paths: string[], allowDu: boolean): void {
  if (!allowDu || sizeJob) return;
  const poolRoot = poolDirOrThrow();
  const valid = paths.filter((path) => insidePoolDir(resolve(path), resolve(poolRoot)));
  sizeJob = (async () => {
    await loadSizes();
    for (;;) {
      const entries = valid.map((path) => ({ path, atMs: sizeAttemptAt.get(path) ?? sizeMem.get(path)?.atMs ?? null }));
      const next = pickSizeJob(entries, Date.now());
      if (!next) break;
      await waitForDuSlot();
      sizeAttemptAt.set(next, Date.now());
      try {
        const { stdout } = await run("nice", ["-n", "19", "ionice", "-c", "3", "du", "-s", "--block-size=1", "--", next], { timeout: 60_000, maxBuffer: 1024 * 1024 });
        const size = parseDuOutput(String(stdout)).get(next);
        if (size !== undefined) sizeMem.set(next, { bytes: size, atMs: Date.now() });
      } catch { sizeAttemptAt.set(next, Date.now()); }
      lastDuAtMs = Date.now();
      await persistSizes();
    }
  })().finally(() => { sizeJob = null; });
}

type ProcInfo = { pid: number; ppid: number; ticks: number; cwd: string; comm: string };
type SlotProcAgg = { cpuPct: number; rssKb: number; count: number; top: Array<{ name: string; cpuPct: number }>; ancestorThreads: string[] };
let procSampleAt = 0;
let procSampleCache = new Map<string, SlotProcAgg>();
let procSamplePromise: Promise<void> | null = null;
async function sampleSlotProcesses(slotPaths: string[]): Promise<Map<string, SlotProcAgg>> {
  const now = Date.now();
  if (now - procSampleAt < 45_000) return procSampleCache;
  if (procSamplePromise) { await procSamplePromise; return procSampleCache; }
  procSamplePromise = (async () => {
    const first = new Map<number, ProcInfo>();
    let pidNames: string[] = [];
    try { pidNames = await readdir("/proc"); } catch { pidNames = []; }
    const pids = pidNames.filter((n) => /^\d+$/.test(n)).slice(0, 9000);
    for (let i = 0; i < pids.length; i += 256) {
      await Promise.all(pids.slice(i, i + 256).map(async (name) => {
        const pid = Number(name);
        const [cwd, statText] = await Promise.all([
          readlink(join("/proc", name, "cwd")).catch(() => ""),
          readFile(join("/proc", name, "stat"), "utf8").catch(() => ""),
        ]);
        const parsed = parseProcStat(statText);
        if (parsed && cwd) first.set(pid, { pid, ppid: parsed.ppid, ticks: parsed.utimePlusStime, cwd, comm: parsed.comm });
      }));
    }
    const inSlot = (cwd: string) => slotPaths.some((path) => inSlotDir(cwd, path));
    const slotPids = [...first.values()].filter((proc) => inSlot(proc.cwd));
    await sleep(1000);
    const byPath = new Map<string, SlotProcAgg>();
    for (const proc of slotPids) {
      const path = slotPaths.find((candidate) => inSlotDir(proc.cwd, candidate))!;
      const after = parseProcStat(await readFile(join("/proc", String(proc.pid), "stat"), "utf8").catch(() => ""));
      const cpu = after ? cpuPercent(proc.ticks, after.utimePlusStime, 1, 100) : 0;
      const status = await readFile(join("/proc", String(proc.pid), "status"), "utf8").catch(() => "");
      const rss = Number(status.match(/VmRSS:\s+(\d+)\s*kB/)?.[1] ?? 0);
      const agg = byPath.get(path) ?? { cpuPct: 0, rssKb: 0, count: 0, top: [], ancestorThreads: [] };
      agg.cpuPct = Math.round((agg.cpuPct + cpu) * 10) / 10;
      agg.rssKb += rss;
      agg.count += 1;
      agg.top.push({ name: proc.comm, cpuPct: cpu });
      byPath.set(path, agg);
    }
    for (const [path, agg] of byPath) {
      agg.top = agg.top.sort((a, b) => b.cpuPct - a.cpuPct).slice(0, 3);
      const threads = new Set<string>();
      for (const proc of slotPids.filter((candidate) => inSlotDir(candidate.cwd, path))) {
        let current: ProcInfo | undefined = proc;
        for (let hop = 0; current && hop < 8; hop++) {
          const cmdline = await readFile(join("/proc", String(current.pid), "cmdline"), "utf8").catch(() => "");
          for (const match of `${cmdline} ${current.cwd}`.matchAll(new RegExp("thr" + String.fromCharCode(95) + "[a-z0-9]+", "g"))) threads.add(match[0]);
          current = first.get(current.ppid);
        }
      }
      agg.ancestorThreads = [...threads];
    }
    procSampleCache = byPath;
    procSampleAt = Date.now();
  })().finally(() => { procSamplePromise = null; });
  await procSamplePromise;
  return procSampleCache;
}
async function gitActivityMs(path: string): Promise<number | null> {
  const gitPath = join(path, ".git");
  const info = await stat(gitPath).catch(() => null);
  if (!info) return null;
  let gitDir = gitPath;
  if (!info.isDirectory()) {
    const text = await readFile(gitPath, "utf8").catch(() => "");
    const match = text.match(/^gitdir:\s+(.+)$/m);
    if (!match) return null;
    gitDir = match[1]!.startsWith("/") ? match[1]! : join(path, match[1]!);
  }
  let newest: number | null = null;
  for (const name of ["index", "HEAD"]) {
    const entry = await stat(join(gitDir, name)).catch(() => null);
    if (entry && (newest === null || entry.mtimeMs > newest)) newest = entry.mtimeMs;
  }
  return newest === null ? null : Math.round(newest);
}
async function readPool(allowDu: boolean) {
  const poolPath = join(poolDirOrThrow(), "pool.json");
  const [text, info] = await Promise.all([readPoolText(poolPath), stat(poolPath)]);
  const raw = JSON.parse(text) as { worktrees?: Array<Record<string, unknown>> };
  const pathBySlot = new Map<number, string>();
  for (const entry of raw.worktrees ?? []) pathBySlot.set(Number(entry.slot), typeof entry.path === "string" ? entry.path : "");
  const parsed = parsePool(text);
  await loadSizes();
  kickPoolSizes([...pathBySlot.values()], allowDu);
  const now = Date.now();
  const enriched = [];
  for (const slot of parsed) {
    const path = pathBySlot.get(slot.slot) ?? "";
    let activityAt: number | null = slot.leasedAt !== null ? Math.round(slot.leasedAt * 1000) : null;
    if (path) {
      const gitAt = await gitActivityMs(path);
      if (gitAt !== null && (activityAt === null || gitAt > activityAt)) activityAt = gitAt;
    }
    const measured = sizeMem.get(path);
    enriched.push({ ...slot, path, activityAt, sizeBytes: measured?.bytes ?? null, sizeAt: measured?.atMs ?? null, checkout: path !== "" && (await stat(path).then(() => true, () => false)) });
  }
  const procAggs = await sampleSlotProcesses([...pathBySlot.values()]);
  const large = flagLargest(enriched, 5);
  const slots = enriched.map((slot) => {
    const destroying = (raw.worktrees ?? []).find((e) => Number(e.slot) === slot.slot)?.destroying === true;
    const agg = procAggs.get(slot.path);
    return {
      ...slot,
      destroying,
      state: classifyPoolSlot({ leased: slot.status === "leased" || slot.status === "destroying", quarantined: slot.quarantined, destroying, activityAtMs: slot.activityAt }, now),
      large: large.has(slot.slot),
      project: null,
      procCpuPct: agg && agg.count > 0 ? agg.cpuPct : null,
      procRssKb: agg && agg.count > 0 ? agg.rssKb : null,
      procCount: agg?.count ?? 0,
      topProcesses: agg?.top ?? [],
      ancestorThreads: agg?.ancestorThreads ?? [],
    };
  }).map(({ destroying: _d, ...slot }) => slot);
  return {
    updatedAt: Math.round(info.mtimeMs),
    total: slots.length,
    available: slots.filter((s) => s.state === "idle").length,
    leased: slots.filter((s) => s.state === "working" || s.state === "stale").length,
    quarantined: slots.filter((s) => s.state === "quarantined").length,
    slots,
  };
}
async function readDocker() {
  return { containers: parseDocker(await dockerText( ["ps", "-a", "--format", "json"])) };
}
function fetchLiveSha(): Promise<string | null> {
  if (!activeOpts.healthUrl) return Promise.resolve(null);
  const healthUrl = activeOpts.healthUrl;
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: string | null) => { if (!done) { done = true; resolve(value); } };
    const deadline = setTimeout(() => { finish(null); req.destroy(); }, 5000);
    const req = httpsGet(healthUrl, { timeout: 5000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); clearTimeout(deadline); finish(null); return; }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => {
        clearTimeout(deadline);
        try { const parsed = JSON.parse(body) as Record<string, unknown>; finish(typeof parsed.source_sha === "string" ? parsed.source_sha : null); }
        catch { finish(null); }
      });
    });
    req.on("timeout", () => { clearTimeout(deadline); req.destroy(); finish(null); });
    req.on("error", () => { clearTimeout(deadline); finish(null); });
  });
}
async function readCloudPreview() {
  const megaDir = megaDirOrThrow();
  const [liveSha, dirNames] = await Promise.all([fetchLiveSha(), readdir(megaDir)]);
  const candidates = [];
  const runNames = new Set<string>();
  for (const name of dirNames) {
    if (!name.endsWith("-run")) continue;
    const candidatePath = join(megaDir, name, "lane-receipt.json");
    const info = await stat(candidatePath).catch(() => null);
    if (!info) continue;
    runNames.add(name.slice(0, -4));
    const receipt = parseLaneReceipt(await readFile(candidatePath, "utf8").catch(() => ""));
    if (receipt.laneRef) candidates.push({ ...receipt, readAtMs: Math.round(info.mtimeMs), dirName: name });
  }
  const { chosen, verified } = pickServingReceipt(candidates, liveSha);
  if (!chosen) throw new Error("no lane-receipt.json under mega dir");
  const preparingAll: Array<{ name: string; mtime: number }> = [];
  for (const name of dirNames) {
    if (!name.endsWith("-briefs")) continue;
    const bundle = name.slice(0, -7);
    if (runNames.has(bundle)) continue;
    const info = await stat(join(megaDir, name)).catch(() => null);
    if (info) preparingAll.push({ name: bundle, mtime: info.mtimeMs });
  }
  preparingAll.sort((a, b) => b.mtime - a.mtime);
  const frozen = activeOpts.slotQueueMd ? await readFile(activeOpts.slotQueueMd, "utf8").then(parseFrozenLines, () => []) : [];
  let latestRunDir: string | null = null;
  let latestRunAt: number | null = null;
  const qaRunsDir = activeOpts.poolDir ? join(dirname(activeOpts.poolDir), "qa-runs") : null;
  try {
    for (const name of qaRunsDir ? await readdir(qaRunsDir) : []) {
      if (!/^slot\d/.test(name)) continue;
      const info = await stat(join(qaRunsDir!, name)).catch(() => null);
      if (info && (latestRunAt === null || info.mtimeMs > latestRunAt)) { latestRunAt = Math.round(info.mtimeMs); latestRunDir = name; }
    }
  } catch { latestRunDir = null; latestRunAt = null; }
  let signalAt: number | null = null;
  const tmpRoots: string[] = [];
  try {
    const wtRoot = join(dirname(poolDirOrThrow()), "bb-worktrees");
    for (const wt of (await readdir(wtRoot)).slice(0, 200)) {
      tmpRoots.push(join(wtRoot, wt, ".tmp"));
      for (const sub of (await readdir(join(wtRoot, wt)).catch(() => [])).slice(0, 50)) tmpRoots.push(join(wtRoot, wt, sub, ".tmp"));
    }
  } catch { tmpRoots.length = 0; }
  for (const qaDir of tmpRoots) {
    {
      for (const entry of await readdir(qaDir).catch(() => [])) {
        if (!entry.startsWith("qa-")) continue;
        const receiptInfo = await stat(join(qaDir, entry, "lane-receipt.json")).catch(() => null);
        if (!receiptInfo) continue;
        const candidate = parseLaneReceipt(await readFile(join(qaDir, entry, "lane-receipt.json"), "utf8").catch(() => ""));
        if (candidate.integrationSha !== chosen.integrationSha) continue;
        const logInfo = await stat(join(qaDir, entry, "gates", "driver-launch2.log")).catch(() => null);
        if (logInfo && (signalAt === null || logInfo.mtimeMs > signalAt)) signalAt = logInfo.mtimeMs;
      }
    }
  }
  const rowsState = rowsStateFromSignal(signalAt, Date.now());
  return {
    branch: chosen.laneRef,
    servingSha: chosen.integrationSha,
    baseSha: chosen.baseSha,
    readAt: new Date(chosen.readAtMs).toISOString(),
    members: chosen.members,
    verified,
    healthConfigured: activeOpts.healthUrl !== null,
    rowsState,
    rowsSignalAt: signalAt === null ? null : Math.round(signalAt),
    liveSha,
    preparing: preparingAll.slice(0, 3).map((entry) => entry.name),
    preparingCount: preparingAll.length,
    frozen,
    latestRunDir,
    latestRunAt,
  };
}
async function readTail(path: string, bytes: number): Promise<string> {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    const start = Math.max(0, info.size - bytes);
    const length = info.size - start;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally { await handle.close(); }
}
async function readQaQueue() {
  const q2Text = await readFile(join(qaDirOrThrow(), "q2.txt"), "utf8");
  const wrappers = q2Text.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^w\d+$/.test(l)).slice(0, 50);
  const queued = [];
  for (const wrapper of wrappers) {
    const script = await readFile(join(qaDirOrThrow(), `${wrapper}.sh`), "utf8").catch(() => "");
    const line7 = script.split(/\r?\n/)[6] ?? "";
    const parsed = parseWrapperLine(line7);
    if (parsed) queued.push({ wrapper, ...parsed });
  }
  const [runsText, q2Out] = await Promise.all([
    readTail(join(qaDirOrThrow(), "runs.txt"), 256 * 1024),
    readFile(join(qaDirOrThrow(), "q2.out"), "utf8").catch(() => ""),
  ]);
  const parsed = parseQaRuns(runsText);
  const running = [];
  for (const candidate of parsed.running) {
    const home = candidate.home || `/dev/shm/receipts/${candidate.lane}`;
    const info = await stat(home).catch(() => null);
    if (info?.isDirectory()) running.push({ lane: candidate.lane, pr: candidate.pr, sha: candidate.sha, startedAt: candidate.startedAt });
  }
  const [q2Info, runsInfo] = await Promise.all([stat(join(qaDirOrThrow(), "q2.txt")), stat(join(qaDirOrThrow(), "runs.txt"))]);
  return {
    queued,
    running,
    results: parsed.results,
    lastLaunched: parseLaunched(q2Out),
    queueUpdatedAt: Math.round(Math.max(q2Info.mtimeMs, runsInfo.mtimeMs)),
  };
}
export async function readFactoryHost(opts: FactoryReadOpts = {}): Promise<HostSnapshot> {
  activeOpts = { allowDu: opts.allowDu ?? true, healthUrl: opts.healthUrl ?? null, megaDir: opts.megaDir ?? null, poolDir: opts.poolDir ?? null, qaRcptDir: opts.qaRcptDir ?? null, slotQueueMd: opts.slotQueueMd ?? null };
  const [disk, cpuMemory, poolResult, docker] = await Promise.all([
    settle(readDisk),
    Promise.all([settle(readCpu), settle(readMemory)]),
    settle(() => readPool(opts.allowDu ?? true)),
    settle(readDocker),
  ]);
  const [cpu, memory] = cpuMemory;
  const preview = await settle(readCloudPreview);
  const qaQueue = await settle(readQaQueue);
  return {
    takenAt: Date.now(),
    disk,
    cpu,
    memory,
    pool: poolResult,
    docker,
    preview,
    qaQueue,
  };
}
