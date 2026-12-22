export type DfRow = { filesystem: string; size: string; used: string; avail: string; percent: number; mount: string };
export type CpuTimes = { idle: number; iowait: number; total: number };
export type PoolSlot = { slot: number; status: string; holder: string | null; branch: string | null; leasedAt: number | null; quarantined: boolean; reason: string | null };

export function parseDf(text: string): DfRow[] {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const body = lines[0]?.startsWith("Filesystem") ? lines.slice(1) : lines;
  const rows: DfRow[] = [];
  for (let i = 0; i < body.length; i++) {
    const parts = body[i]!.trim().split(/\s+/);
    if (parts.length >= 6) {
      rows.push({ filesystem: parts[0]!, size: parts[1]!, used: parts[2]!, avail: parts[3]!, percent: Number.parseInt(parts[4]!, 10), mount: parts.slice(5).join(" ") });
    } else if (parts.length === 1 && i + 1 < body.length) {
      const rest = body[++i]!.trim().split(/\s+/);
      if (rest.length >= 5) rows.push({ filesystem: parts[0]!, size: rest[0]!, used: rest[1]!, avail: rest[2]!, percent: Number.parseInt(rest[3]!, 10), mount: rest.slice(4).join(" ") });
    }
  }
  return rows.filter((row) => Number.isFinite(row.percent));
}

export function parseCpuTimes(text: string): CpuTimes {
  const line = text.split(/\r?\n/).find((entry) => entry.startsWith("cpu ")) ?? "";
  const values = line.trim().split(/\s+/).slice(1).map((value) => Number(value) || 0);
  const idle = (values[3] ?? 0) + (values[4] ?? 0);
  return { idle, iowait: values[4] ?? 0, total: values.reduce((sum, value) => sum + value, 0) };
}

export function cpuDelta(before: CpuTimes, after: CpuTimes): { busyPct: number; idlePct: number; iowaitPct: number } {
  const total = Math.max(0, after.total - before.total);
  if (total === 0) return { busyPct: 0, idlePct: 0, iowaitPct: 0 };
  const idle = Math.max(0, after.idle - before.idle);
  const iowait = Math.max(0, after.iowait - before.iowait);
  const pct = (value: number) => Math.round((1000 * value) / total) / 10;
  return { busyPct: pct(total - idle), idlePct: pct(idle), iowaitPct: pct(iowait) };
}

export function parseLoadavg(text: string): { load1: number; load5: number; load15: number } {
  const parts = text.trim().split(/\s+/).map(Number);
  return { load1: parts[0] ?? 0, load5: parts[1] ?? 0, load15: parts[2] ?? 0 };
}

export function parseMeminfo(text: string): Record<string, number> {
  const values: Record<string, number> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^(\w+):\s+(\d+)/);
    if (match) values[match[1]!] = Number(match[2]);
  }
  return values;
}

export function parseVmstat(text: string): { pswpin: number; pswpout: number } {
  const values: Record<string, number> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^(\w+)\s+(\d+)/);
    if (match) values[match[1]!] = Number(match[2]);
  }
  return { pswpin: values.pswpin ?? 0, pswpout: values.pswpout ?? 0 };
}

export function swapRatePerSecond(before: { pswpin: number; pswpout: number }, after: { pswpin: number; pswpout: number }, seconds: number): number {
  if (seconds <= 0) return 0;
  const delta = Math.max(0, after.pswpin - before.pswpin) + Math.max(0, after.pswpout - before.pswpout);
  return Math.round((delta / seconds) * 10) / 10;
}

export function parsePool(text: string): PoolSlot[] {
  const parsed = JSON.parse(text) as { worktrees?: Array<Record<string, unknown>> };
  const slots = Array.isArray(parsed.worktrees) ? parsed.worktrees : [];
  return slots.map((entry) => {
    const slot = Number(entry.slot);
    const reason = typeof entry.quarantined === "string" && entry.quarantined ? entry.quarantined : entry.quarantined === true ? "quarantined" : null;
    const quarantined = reason !== null;
    const leased = entry.leased === true;
    const destroying = entry.destroying === true;
    const status = quarantined ? "quarantined" : destroying ? "destroying" : leased ? "leased" : "available";
    const leasedAt = typeof entry.leased_at === "number" ? entry.leased_at : null;
    return {
      slot,
      status,
      holder: typeof entry.lease_holder === "string" && entry.lease_holder ? entry.lease_holder : null,
      branch: typeof entry.lease_branch === "string" && entry.lease_branch ? entry.lease_branch : null,
      leasedAt,
      quarantined,
      reason,
    };
  }).filter((entry) => Number.isFinite(entry.slot)).sort((a, b) => a.slot - b.slot);
}

export function parseDocker(text: string): Array<{ name: string; image: string; state: string; status: string }> {
  const containers: Array<{ name: string; image: string; state: string; status: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const names = typeof parsed.Names === "string" ? parsed.Names : "";
    containers.push({
      name: names.replace(/^\//, "") || String(parsed.Name ?? ""),
      image: String(parsed.Image ?? ""),
      state: String(parsed.State ?? ""),
      status: String(parsed.Status ?? ""),
    });
  }
  return containers;
}

export type DockerContainer = { name: string; image: string; state: string; status: string };
export type DockerGroup = { label: string; total: number; running: number; healthy: number; created: number; ageMinutes: number; containers: DockerContainer[] };

export function stackLabel(name: string): string {
  const tokens = name.split(/[-_]/);
  const index = tokens.findIndex((token) => /^slot\d+$/.test(token));
  if (index < 0) return "other";
  return tokens.slice(Math.max(0, index - 2), index + 1).join("-");
}

export function groupContainers(containers: DockerContainer[]): DockerGroup[] {
  const groups = new Map<string, DockerGroup>();
  for (const container of containers) {
    const label = stackLabel(container.name);
    const group = groups.get(label) ?? { label, total: 0, running: 0, healthy: 0, created: 0, ageMinutes: 0, containers: [] };
    group.total += 1;
    if (container.state === "running") group.running += 1;
    if (container.status.includes("(healthy)")) group.healthy += 1;
    if (container.state === "created") group.created += 1;
    group.ageMinutes = Math.max(group.ageMinutes, parseUpMinutes(container.status));
    group.containers.push(container);
    groups.set(label, group);
  }
  return [...groups.values()].sort((a, b) => {
    if (a.label === "other") return 1;
    if (b.label === "other") return -1;
    return a.label.localeCompare(b.label);
  });
}

export type PreviewReceipt = { servingSha: string; branch: string; readAt: string; apiRevision: string; frontendUrl: string };

export function parsePreviewReceipt(text: string): PreviewReceipt {
  const parsed = JSON.parse(text) as { api?: Record<string, unknown>; frontend?: Record<string, unknown>; read_at?: unknown };
  const api = parsed.api ?? {};
  const frontend = parsed.frontend ?? {};
  const url = typeof frontend.url === "string" ? frontend.url : "";
  const host = url.replace(/^https?:\/\//, "").split("/")[0] ?? "";
  const branchMatch = host.match(/git-(bb-[a-z0-9-]+)-thr([a-z0-9]+)\./);
  const branch = branchMatch ? `${branchMatch[1]!.replace(/^bb-/, "bb/")}${"-" + "thr" + String.fromCharCode(95)}${branchMatch[2]}` : "unknown";
  return {
    servingSha: String(frontend.source_sha ?? api.source_sha ?? ""),
    branch,
    readAt: typeof parsed.read_at === "string" ? parsed.read_at : "",
    apiRevision: typeof api.revision === "string" ? api.revision : "",
    frontendUrl: url,
  };
}

export function parseUpMinutes(status: string): number {
  const match = status.match(/Up\s+(?:(\d+)\s+days?)?\s*(?:(\d+)\s+hours?)?\s*(?:(\d+)\s+minutes?)?\s*(?:(\d+)\s+seconds?)?/);
  if (!match || status.startsWith("Created")) return 0;
  const days = Number(match[1] ?? 0), hours = Number(match[2] ?? 0), minutes = Number(match[3] ?? 0), seconds = Number(match[4] ?? 0);
  return days * 1440 + hours * 60 + minutes + Math.round(seconds / 60);
}

export type QaResult = { time: string; pr: string; sha: string; outcome: string };
export type QaRunning = { lane: string; pr: string; sha: string; home: string; startedAt: string };

export function parseQaQueue(text: string): Array<{ pr: string; sha: string }> {
  const out: Array<{ pr: string; sha: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+([0-9a-f]{7,40})$/);
    if (match) out.push({ pr: match[1]!, sha: match[2]! });
  }
  return out;
}

export function parseQaRuns(text: string): { running: QaRunning[]; results: QaResult[] } {
  const lines = text.split(/\r?\n/);
  const starts = new Map<string, QaRunning>();
  const results: QaResult[] = [];
  for (const line of lines) {
    const start = line.match(/^(\d{2}:\d{2}Z)\s+lane(\d+)\s+start\s+(\d+)\s+([0-9a-f]{7,40})(.*)$/);
    if (start) {
      const home = start[5]?.match(/home=(\S+)/)?.[1] ?? "";
      starts.set(`lane${start[2]}:${start[3]}`, { lane: `lane${start[2]}`, pr: start[3]!, sha: start[4]!, home, startedAt: start[1]! });
      continue;
    }
    const finishedLane = line.match(/^(\d{2}:\d{2}Z)\s+lane(\d+)\s+finished\s+(\d+)\s+rc=(\d+)\b/);
    if (finishedLane) { starts.delete(`lane${finishedLane[2]}:${finishedLane[3]}`); results.push({ time: finishedLane[1]!, pr: finishedLane[3]!, sha: "", outcome: rcOutcome(Number(finishedLane[4])) }); continue; }
    const stopped = line.match(/^\d{2}:\d{2}Z\s+(\d+)\s+[0-9a-f]{7,40}\s+STOPPED\s+lane(\d+)\b/);
    if (stopped) { starts.delete(`lane${stopped[2]}:${stopped[1]}`); continue; }
    const result = line.match(/^(\d{2}:\d{2}Z)\s+(\d+)\s+([0-9a-f]{7,40})\s+POST\s+rc=(\d+)\b/);
    if (result && result[4] === "0") results.push({ time: result[1]!, pr: result[2]!, sha: result[3]!, outcome: "posted" });
  }
  return { running: [...starts.values()], results: results.slice(-5) };
}

export type LaneReceipt = { laneRef: string; integrationSha: string; baseSha: string; members: number[] };

export function parseLaneReceipt(text: string): LaneReceipt {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const members = Array.isArray(parsed.members) ? parsed.members.map((m) => Number((m as Record<string, unknown>)?.pr)).filter((pr) => Number.isFinite(pr)) : [];
  return {
    laneRef: typeof parsed.lane_ref === "string" ? parsed.lane_ref : "",
    integrationSha: typeof parsed.integration_sha === "string" ? parsed.integration_sha : "",
    baseSha: typeof parsed.base_sha === "string" ? parsed.base_sha : "",
    members,
  };
}

export function panelStale(sourceAtMs: number, takenAtMs: number): boolean {
  return takenAtMs - sourceAtMs > 30 * 60_000;
}

export function rcOutcome(rc: number): string {
  const map: Record<number, string> = { 0: "pass", 3: "head moved", 4: "skip", 5: "no donor", 6: "dirty", 7: "GR140", 8: "freeze refuse", 10: "receipt failure" };
  return map[rc] ?? `rc=${rc}`;
}

export type ReceiptCandidate = { laneRef: string; integrationSha: string; baseSha: string; members: number[]; readAtMs: number; dirName: string };

export function pickServingReceipt(candidates: ReceiptCandidate[], liveSha: string | null): { chosen: ReceiptCandidate | null; verified: boolean } {
  const sorted = [...candidates].sort((a, b) => b.readAtMs - a.readAtMs);
  if (liveSha) {
    const match = sorted.find((c) => c.integrationSha === liveSha);
    if (match) return { chosen: match, verified: true };
  }
  return { chosen: sorted[0] ?? null, verified: false };
}

export function parseWrapperLine(line: string): { pr: string; sha: string; lane: string } | null {
  const match = line.match(/^\s*L\s+\d+\s+(\d+)\s+([0-9a-f]{40})\s+(\d+)\b/);
  return match ? { pr: match[1]!, sha: match[2]!, lane: `lane${match[3]}` } : null;
}

export function parseFrozenLines(text: string): Array<{ at: string; label: string }> {
  const out: Array<{ at: string; label: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^(\d{4}-\d{2}-\d{2}T[^\s]+)\t(.*FROZEN.*)$/);
    if (match) out.push({ at: match[1]!, label: match[2]!.trim() });
  }
  return out.slice(-3);
}

export function parseLaunched(text: string): { pr: string; lane: string; time: string } | null {
  const lines = text.split(/\r?\n/).filter((l) => l.startsWith("launched "));
  const last = lines[lines.length - 1];
  if (!last) return null;
  const match = last.match(/^launched\s+(\d+)\s+(lane\d+)\s+(\d{2}:\d{2}Z)\b/);
  return match ? { pr: match[1]!, lane: match[2]!, time: match[3]! } : null;
}

export function rowsStateFromSignal(signalAtMs: number | null, nowMs: number): "running" | "not-running" | "unknown" {
  if (signalAtMs === null) return "unknown";
  return nowMs - signalAtMs < 10 * 60_000 ? "running" : "not-running";
}

export function etFromRunTime(hhmm: string, takenAtMs: number): string {
  const match = hhmm.match(/^(\d{2}):(\d{2})Z$/);
  if (!match) return hhmm;
  const date = new Date(takenAtMs);
  date.setUTCHours(Number(match[1]), Number(match[2]), 0, 0);
  if (date.getTime() > takenAtMs + 60 * 60_000) date.setUTCDate(date.getUTCDate() - 1);
  return new Date(date).toLocaleString("en-US", { timeZone: "America/New_York", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
}

export type PoolSlotState = "working" | "idle" | "stale" | "quarantined";

export function classifyPoolSlot(input: { leased: boolean; quarantined: boolean; destroying: boolean; activityAtMs: number | null }, nowMs: number): PoolSlotState {
  if (input.quarantined || input.destroying) return "quarantined";
  if (!input.leased) return "idle";
  if (input.activityAtMs === null) return "stale";
  return nowMs - input.activityAtMs < 2 * 3600_000 ? "working" : "stale";
}

export function parseDuOutput(text: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^(\d+)\t(.+)$/);
    if (match) sizes.set(match[2]!, Number(match[1]));
  }
  return sizes;
}

export function flagLargest(slots: Array<{ slot: number; sizeBytes: number | null }>, count: number): Set<number> {
  const sized = slots.filter((s) => s.sizeBytes !== null).sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
  return new Set(sized.slice(0, count).map((s) => s.slot));
}

export function poolStateCounts(slots: Array<{ state: PoolSlotState }>): { working: number; idle: number; stale: number; quarantined: number; total: number } {
  const counts = { working: 0, idle: 0, stale: 0, quarantined: 0, total: slots.length };
  for (const slot of slots) counts[slot.state] += 1;
  return counts;
}

export function attributeSlot(input: { holder: string | null; branch: string | null; ancestorThreads: string[] }, threadProject: ReadonlyMap<string, string>): string | null {
  const fromText = `${input.holder ?? ""} ${input.branch ?? ""}`;
  for (const match of fromText.matchAll(new RegExp("thr" + String.fromCharCode(95) + "[a-z0-9]+", "g"))) {
    const project = threadProject.get(match[0]);
    if (project) return project;
  }
  for (const threadId of input.ancestorThreads) {
    const project = threadProject.get(threadId);
    if (project) return project;
  }
  return null;
}

export function parseProcStat(text: string): { ppid: number; utimePlusStime: number; comm: string } | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < 0 || close <= open) return null;
  const comm = text.slice(open + 1, close);
  const rest = text.slice(close + 2).split(/\s+/);
  const ppid = Number(rest[1]);
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  if (!Number.isFinite(ppid) || !Number.isFinite(utime) || !Number.isFinite(stime)) return null;
  return { ppid, utimePlusStime: utime + stime, comm };
}

export function cpuPercent(beforeTicks: number, afterTicks: number, seconds: number, ticksPerSecond: number): number {
  if (seconds <= 0 || ticksPerSecond <= 0) return 0;
  const delta = Math.max(0, afterTicks - beforeTicks);
  return Math.round((1000 * delta) / (seconds * ticksPerSecond)) / 10;
}

export function pickSizeJob(entries: Array<{ path: string; atMs: number | null }>, nowMs: number): string | null {
  let best: { path: string; atMs: number } | null = null;
  for (const entry of entries) {
    const at = entry.atMs ?? -Infinity;
    if (entry.atMs !== null && nowMs - entry.atMs <= 3600_000) continue;
    if (!best || at < best.atMs) best = { path: entry.path, atMs: at };
  }
  return best?.path ?? null;
}

export function inSlotDir(cwd: string, path: string): boolean {
  return cwd === path || cwd.startsWith(path + "/");
}

export function duPacingBlocked(lastDoneAtMs: number | null, load5: number, nowMs: number): boolean {
  if (load5 >= 24) return true;
  if (lastDoneAtMs === null) return false;
  return nowMs - lastDoneAtMs < 75_000;
}

export function insidePoolDir(path: string, poolDir: string): boolean {
  const norm = (value: string) => {
    const parts: string[] = [];
    for (const part of value.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    return "/" + parts.join("/");
  };
  return norm(path).startsWith(norm(poolDir) + "/");
}
