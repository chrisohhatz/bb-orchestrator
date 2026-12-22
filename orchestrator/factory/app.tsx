import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { factoryPageContract, type FactorySnapshot } from "./contract.ts";
import { etFromRunTime, groupContainers, panelStale, poolStateCounts } from "./core/parse.ts";
import { Badge } from "../app/ui/badge.tsx";
import { Button } from "../app/ui/button.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "../app/ui/card.tsx";

const KB_G = 1024 * 1024;
function fmtAge(sec: number | null): string {
  if (sec === null) return "—";
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  if (sec < 86400) return `${Math.round(sec / 360) / 10}h`;
  return `${Math.round(sec / 8640) / 10}d`;
}
function fmtKb(kb: number): string {
  if (kb >= KB_G) return `${Math.round((kb / KB_G) * 10) / 10}G`;
  return `${Math.round(kb / 1024)}M`;
}
function pctBadge(pct: number, redAt: number) {
  if (pct >= redAt) return <Badge variant="destructive">{pct}%</Badge>;
  if (pct >= 80) return <Badge variant="outline" className="border-(--warning) text-(--warning-text)">{pct}%</Badge>;
  return <Badge variant="secondary">{pct}%</Badge>;
}
function PanelCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card data-factory-panel={title} className="gap-2 py-3">
      <CardHeader className="pb-0"><CardTitle className="text-sm">{title}</CardTitle></CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}
function StaleNote({ sourceAt, takenAt }: { sourceAt: number; takenAt: number }) {
  if (!panelStale(sourceAt, takenAt)) return null;
  return <p className="pb-1 text-xs font-medium text-(--warning-text)">stale, last read {fmtET(sourceAt)}</p>;
}
function Unavailable({ reason }: { reason: string }) {
  return <p role="status" className="text-sm text-muted-foreground">Unavailable: {reason}</p>;
}
function row(label: string, value: ReactNode) {
  return <div key={label} className="flex items-baseline justify-between gap-3 py-0.5"><span className="text-muted-foreground">{label}</span><span className="text-right">{value}</span></div>;
}

function fmtET(ms: number): string {
  return new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
}
function fmtRunTime(hhmm: string, takenAt: number): string {
  return etFromRunTime(hhmm, takenAt);
}
function updatedAgo(takenAt: number): string {
  const mins = Math.max(0, Math.floor((Date.now() - takenAt) / 60000));
  if (mins < 1) return "just now";
  return mins === 1 ? "1 minute ago" : `${mins} minutes ago`;
}
function problemsOf(data: FactorySnapshot): Array<{ label: string; owner: string; level: "bad" | "warn" }> {
  const out: Array<{ label: string; owner: string; level: "bad" | "warn" }> = [];
  if (data.disk.ok) {
    for (const m of data.disk.data.mounts) {
      if (m.percent > 80) out.push({ label: `Disk ${m.mount} at ${m.percent}%`, owner: "Steward", level: m.percent >= (m.mount === "/" ? 87 : 90) ? "bad" : "warn" });
    }
    if (data.disk.data.tmpInodes && data.disk.data.tmpInodes.percent > 85) out.push({ label: `/tmp inode slots at ${data.disk.data.tmpInodes.percent}%`, owner: "Steward", level: "bad" });
  }
  if (data.cpu.ok && data.cpu.data.load1 > 24) out.push({ label: `Load ${data.cpu.data.load1}`, owner: "Steward", level: "bad" });
  if (data.pool.ok && panelStale(data.pool.data.updatedAt, data.takenAt)) out.push({ label: `Pool stale since ${fmtET(data.pool.data.updatedAt)}`, owner: "Steward", level: "warn" });
  if (data.preview.ok && panelStale(Date.parse(data.preview.data.readAt) || data.takenAt, data.takenAt)) out.push({ label: `Cloud preview stale since ${fmtET(Date.parse(data.preview.data.readAt) || data.takenAt)}`, owner: "Steward", level: "warn" });
  if (data.preview.ok && !data.preview.data.verified) out.push({ label: "Cloud preview serving not verified", owner: "Steward", level: "bad" });
  if (data.qaQueue.ok && panelStale(data.qaQueue.data.queueUpdatedAt, data.takenAt)) out.push({ label: `QA queue stale since ${fmtET(data.qaQueue.data.queueUpdatedAt)}`, owner: "qa-velocity", level: "warn" });
  if (data.alarms.ok) {
    const latest = data.alarms.data.alarms.find((a) => a.level !== "ok");
    if (latest) out.push({ label: `Alarm ${latest.level}: ${latest.text}`, owner: "Steward", level: "bad" });
  }
  return out;
}

export function FactorySnapshotView({ data, loading, onRefresh, selectedSlot: initialSlot }: { data: FactorySnapshot; loading: boolean; onRefresh: () => void; selectedSlot?: number | null }) {
  const [selectedSlot, setSelectedSlot] = useState<number | null>(initialSlot ?? null);
  const problems = problemsOf(data);
  const poolNow = data.pool.ok ? data.takenAt : Date.now();
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto" data-factory>
      <div className="mx-auto box-border w-full max-w-6xl px-4 pb-8 pt-3 md:px-5 md:pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold">Factory</h1>
            <p className="text-sm text-muted-foreground">As of {fmtET(data.takenAt)}{data.hostName ? ` · ${data.hostName}` : ""} · updated {updatedAgo(data.takenAt)} · auto-refresh every {data.refreshMinutes} minutes</p>
          </div>
          <Button variant="outline" size="sm" disabled={loading} onClick={onRefresh}><RefreshCw className={cnSpin(loading)} />Refresh</Button>
        </div>
        <div data-factory-health className={`mt-3 rounded-lg border px-3 py-2 ${problems.length ? "border-destructive bg-destructive/10" : "border-border"}`}>
          {problems.length ? (
            <>
              <p className="text-sm font-medium">Needs attention: {problems.length} · first: {problems[0]!.label} ({problems[0]!.owner})</p>
              {problems.map((pr) => (
                <div key={pr.label} className="flex flex-wrap items-center gap-2 border-t border-border py-1 text-sm first:mt-1">
                  <Badge variant={pr.level === "bad" ? "destructive" : "outline"}>{pr.label}</Badge>
                  <span className="text-muted-foreground">owner: {pr.owner}</span>
                </div>
              ))}
            </>
          ) : <p className="text-sm font-medium">All clear — nothing needs attention.</p>}
        </div>
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <PanelCard title="Disk">
            {data.disk.ok ? (
              <div>
                {data.disk.data.mounts.map((m) => (
                  <div key={m.mount} className="flex items-center justify-between gap-3 border-b border-border py-1.5 last:border-b-0">
                    <span className="min-w-0"><span className="font-mono">{m.mount}</span> <span className="text-muted-foreground">{m.used} / {m.size} · {m.avail} free</span></span>
                    {pctBadge(m.percent, m.mount === "/" ? 87 : 90)}
                  </div>
                ))}
                {data.disk.data.tmpInodes ? <p className="pt-1.5 text-xs text-muted-foreground">/tmp inodes {data.disk.data.tmpInodes.percent}% used</p> : null}
              </div>
            ) : <Unavailable reason={data.disk.reason} />}
          </PanelCard>
          <PanelCard title="CPU">
            {data.cpu.ok ? (
              <div>
                {row("Busy", `${data.cpu.data.busyPct}%`)}
                {row("Idle", `${data.cpu.data.idlePct}%`)}
                {row("iowait", `${data.cpu.data.iowaitPct}%`)}
                {row("Load (1 / 5 / 15)", `${data.cpu.data.load1} / ${data.cpu.data.load5} / ${data.cpu.data.load15}`)}
                {row("Cores", `${data.cpu.data.cores}`)}
              </div>
            ) : <Unavailable reason={data.cpu.reason} />}
          </PanelCard>
          <PanelCard title="Memory">
            {data.memory.ok ? (
              <div>
                {row("Available", memoryBadge(data.memory.data.memAvailableKb))}
                {row("Total", fmtKb(data.memory.data.memTotalKb))}
                {row("Swap used", `${data.memory.data.swapPct}% (${fmtKb(data.memory.data.swapTotalKb - data.memory.data.swapFreeKb)} / ${fmtKb(data.memory.data.swapTotalKb)})`)}
                {row("Swap pages/s", `${data.memory.data.swapPagesPerSec}`)}
              </div>
            ) : <Unavailable reason={data.memory.reason} />}
          </PanelCard>
          <PanelCard title="Cloud preview (slot 20)">
            {data.preview.ok ? (
              <div>
                <StaleNote sourceAt={Date.parse(data.preview.data.readAt) || data.takenAt} takenAt={data.takenAt} />
                {!data.preview.data.verified ? <p className="pb-1 text-sm font-medium text-(--warning-text)">serving not verified{!data.preview.data.healthConfigured ? " · serving check not configured" : data.preview.data.liveSha ? ` · live ${data.preview.data.liveSha.slice(0, 12)}` : " · live endpoint unreachable"}</p> : null}
                {row("Bundle branch", <span className="font-mono text-xs">{data.preview.data.branch}</span>)}
                {row("Serving commit", <span className="font-mono text-xs" title={data.preview.data.servingSha}>{data.preview.data.servingSha.slice(0, 12)}</span>)}
                {row("Base commit", <span className="font-mono text-xs" title={data.preview.data.baseSha}>{data.preview.data.baseSha.slice(0, 12) || "—"}</span>)}
                {row("Members", data.preview.data.members.length ? data.preview.data.members.map((pr) => `#${pr}`).join(", ") : "—")}
                {row("Rows", data.preview.data.rowsState === "running" ? "running" : data.preview.data.rowsState === "not-running" ? "not running" : "unknown")}
                {row("Rows signal", data.preview.data.rowsSignalAt ? `driver-launch2.log ${fmtET(data.preview.data.rowsSignalAt)}` : "no driver-launch2.log for a matching qa run")}
                {row("Receipt read", fmtET(Date.parse(data.preview.data.readAt) || data.takenAt))}
                {row("Preparing", data.preview.data.preparingCount ? `${data.preview.data.preparing.join(", ")}${data.preview.data.preparingCount > data.preview.data.preparing.length ? ` +${data.preview.data.preparingCount - data.preview.data.preparing.length} older` : ""}` : "none")}
                {row("Latest slot run", data.preview.data.latestRunDir ? `${data.preview.data.latestRunDir} (${data.preview.data.latestRunAt ? fmtET(data.preview.data.latestRunAt) : "—"})` : "—")}
                {data.preview.data.frozen.map((f) => (
                  <p key={f.at} className="pt-1 text-xs text-muted-foreground"><span className="font-mono">{fmtET(Date.parse(f.at) || data.takenAt)}</span> {f.label.slice(0, 110)}</p>
                ))}
              </div>
            ) : <Unavailable reason={data.preview.reason} />}
          </PanelCard>
          <PanelCard title="Worktree pool">
            {data.pool.ok ? (
              <div>
                <StaleNote sourceAt={data.pool.data.updatedAt} takenAt={data.takenAt} />
                <div className="flex flex-wrap gap-2 pb-2">
                  <Badge variant="secondary">{data.pool.data.available} available</Badge>
                  <Badge variant="outline">{data.pool.data.leased} leased</Badge>
                  <Badge variant={data.pool.data.quarantined ? "destructive" : "secondary"}>{data.pool.data.quarantined} quarantined</Badge>
                </div>
                <PoolGrid slots={data.pool.data.slots} takenAt={data.takenAt} selected={selectedSlot} onSelect={setSelectedSlot} />
              </div>
            ) : <Unavailable reason={data.pool.reason} />}
          </PanelCard>
          <PanelCard title="Docker">
            {data.docker.ok ? (
              <div className="max-h-64 overflow-y-auto">
                {data.docker.data.containers.length ? groupContainers(data.docker.data.containers).map((g) => (
                  <details key={g.label} className="border-b border-border py-1.5 last:border-b-0">
                    <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-sm">
                      <span className="font-mono">{g.label}</span>
                      <Badge variant="secondary">{g.running} running</Badge>
                      {g.healthy ? <Badge variant="outline">{g.healthy} healthy</Badge> : null}
                      {g.created ? <Badge variant="outline">{g.created} created</Badge> : null}
                      <span className="text-xs text-muted-foreground">{g.total} total{g.ageMinutes ? ` · up ${fmtAge(g.ageMinutes * 60)}` : ""}</span>
                    </summary>
                    {g.containers.map((c) => (
                      <div key={c.name} className="py-1 pl-4">
                        <p className="font-mono text-xs">{c.name}</p>
                        <p className="text-xs text-muted-foreground">{c.image} · {c.status}</p>
                      </div>
                    ))}
                  </details>
                )) : <p className="text-sm text-muted-foreground">No containers.</p>}
              </div>
            ) : <Unavailable reason={data.docker.reason} />}
          </PanelCard>
          <PanelCard title="QA receipt queue (qa-velocity)">
            {data.qaQueue.ok ? (
              <div>
                <StaleNote sourceAt={data.qaQueue.data.queueUpdatedAt} takenAt={data.takenAt} />
                {row("Running", data.qaQueue.data.running.length ? data.qaQueue.data.running.map((r) => `${r.lane} #${r.pr}`).join(", ") : "none")}
                {row("Queued", `${data.qaQueue.data.queued.length} wrappers`)}
                {row("Last launched", data.qaQueue.data.lastLaunched ? `${data.qaQueue.data.lastLaunched.lane} #${data.qaQueue.data.lastLaunched.pr} ${fmtRunTime(data.qaQueue.data.lastLaunched.time, data.takenAt)}` : "—")}
                {row("Queue updated", fmtET(data.qaQueue.data.queueUpdatedAt))}
                <p className="pt-1 text-xs font-medium text-muted-foreground">Last results</p>
                {data.qaQueue.data.results.length ? data.qaQueue.data.results.map((r) => (
                  <p key={`${r.time}-${r.pr}`} className="text-sm"><span className="font-mono text-xs">{fmtRunTime(r.time, data.takenAt)}</span> #{r.pr} <span className="font-mono text-xs">{r.sha.slice(0, 10)}</span> <Badge variant={r.outcome === "posted" || r.outcome === "pass" ? "secondary" : "destructive"}>{r.outcome}</Badge></p>
                )) : <p className="text-sm text-muted-foreground">No results in the recent log.</p>}
                <details className="pt-1">
                  <summary className="cursor-pointer text-xs text-muted-foreground">Queued PRs ({data.qaQueue.data.queued.length})</summary>
                  {data.qaQueue.data.queued.map((q) => <p key={q.wrapper} className="pl-3 font-mono text-xs">{q.wrapper} #{q.pr} {q.sha.slice(0, 10)}</p>)}
                </details>
              </div>
            ) : <Unavailable reason={data.qaQueue.reason} />}
          </PanelCard>
          <PanelCard title="Steward alarms">
            {data.alarms.ok ? (
              <div>
                {data.alarms.data.alarms.length ? data.alarms.data.alarms.map((a) => (
                  <div key={a.id} className="border-b border-border py-1.5 last:border-b-0">
                    <span className="font-mono text-xs">{fmtET(a.at)}</span>{" "}
                    <Badge variant={a.level === "ok" ? "secondary" : "destructive"}>{a.level}</Badge>{" "}
                    <span className="text-sm">{a.text}</span>
                  </div>
                )) : <p className="text-sm text-muted-foreground">No alarms yet.</p>}
              </div>
            ) : <Unavailable reason={data.alarms.reason} />}
          </PanelCard>
        </div>
        <div className="mt-4">
          <PanelCard title="Live threads per lead">
            {data.threads.ok ? (
              <div>
                {data.threads.data.groups.length ? data.threads.data.groups.map((g) => (
                  <details key={g.lead} className="border-b border-border py-1.5 last:border-b-0">
                    <summary className="cursor-pointer text-sm"><span className="font-mono">{g.lead}</span> <span className="text-muted-foreground">· {g.total} live · {g.active} active · {g.idle} idle · {g.error} error</span></summary>
                    {g.threads.map((t) => <p key={t.threadId} className="pl-3 text-xs text-muted-foreground"><span className="font-mono">{t.address}</span> · {t.status}</p>)}
                  </details>
                )) : <p className="text-sm text-muted-foreground">No live threads.</p>}
              </div>
            ) : <Unavailable reason={data.threads.reason} />}
          </PanelCard>
        </div>
      </div>
    </div>
  );
}

export const STATE_STYLE: Record<string, string> = {
  working: "bg-(--success) text-background",
  idle: "bg-muted text-muted-foreground",
  stale: "bg-(--warning) text-background",
  quarantined: "bg-destructive text-background",
};
export type PoolSlots = Extract<FactorySnapshot["pool"], { ok: true }>["data"]["slots"];
export function PoolGrid({ slots, takenAt, selected, onSelect }: { slots: PoolSlots; takenAt: number; selected: number | null; onSelect: (slot: number | null) => void }) {
  const chosen = slots.find((s) => s.slot === selected) ?? null;
  const detail = (s: PoolSlots[number]) => [
    `slot ${s.slot} · ${s.state}`,
    s.holder ? `holder ${s.holder}` : "no holder",
    s.branch ? `branch ${s.branch}` : "no branch",
    s.activityAt ? `activity ${fmtET(s.activityAt)} (${fmtAge(Math.max(0, Math.round((takenAt - s.activityAt) / 1000)))} ago)` : "no activity recorded",
    !s.checkout ? "no checkout" : s.sizeBytes !== null ? `size ${fmtKb(Math.round(s.sizeBytes / 1024))}${s.sizeAt ? ` · ${fmtAge(Math.max(0, Math.round((takenAt - s.sizeAt) / 1000)))} ago` : ""}` : "size pending",
    s.reason ? `quarantined: ${s.reason}` : "",
  ].filter(Boolean).join("\n");
  const counts = poolStateCounts(slots);
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-1.5 text-xs" data-pool-legend>
        {(["working", "idle", "stale", "quarantined"] as const).map((state) => (
          <span key={state} className="flex items-center gap-1"><span className={`inline-block size-2.5 rounded-sm ring-1 ring-foreground/30 ${STATE_STYLE[state]}`} />{state[0]!.toUpperCase() + state.slice(1)} {counts[state]}</span>
        ))}
        <span className="flex items-center gap-1"><span className="inline-block size-2.5 rounded-sm bg-muted ring-2 ring-foreground" />Filling up (5 largest)</span>
      </div>
      <div className="grid grid-cols-8 gap-1.5" data-pool-grid>
        {slots.map((s) => (
          <button
            key={s.slot}
            type="button"
            title={detail(s)}
            aria-label={detail(s)}
            onClick={() => onSelect(selected === s.slot ? null : s.slot)}
            className={`flex aspect-square flex-col items-center justify-center rounded-sm text-[11px] leading-tight ${STATE_STYLE[s.state] ?? ""} ${s.large ? "ring-2 ring-foreground ring-offset-1" : ""} ${selected === s.slot ? "outline-2 outline-foreground" : ""}`}
          >
            <span className="font-mono font-semibold">{s.slot}</span>
            <span className="text-[9px]">{!s.checkout ? "no checkout" : s.sizeBytes !== null ? fmtKb(Math.round(s.sizeBytes / 1024)) : "…"}</span>
          </button>
        ))}
      </div>
      <p className="pt-1.5 text-xs text-muted-foreground">
        {chosen ? detail(chosen).replace(/\n/g, " · ") : "Hover or click a square for holder, branch, activity, size and quarantine reason. Ringed squares are the five largest."}
      </p>
    </div>
  );
}

function cnSpin(loading: boolean) {
  return loading ? "size-3.5 animate-spin" : "size-3.5";
}
function memoryBadge(kb: number) {
  const label = `${fmtKb(kb)} available`;
  if (kb < 16 * KB_G) return <Badge variant="destructive">{label}</Badge>;
  if (kb < 32 * KB_G) return <Badge variant="outline" className="border-(--warning) text-(--warning-text)">{label}</Badge>;
  return <Badge variant="secondary">{label}</Badge>;
}

export function FactoryView() {
  const rpc = useRpc<typeof factoryPageContract>();
  const [data, setData] = useState<FactorySnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const load = useCallback(() => {
    setLoading(true);
    return rpc.call("fx.snapshot", { hostId: null }).then((next) => { setData(next); setError(null); }, (e: unknown) => setError(e instanceof Error ? e.message : String(e))).finally(() => setLoading(false));
  }, [rpc]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!data) return;
    const ms = data.refreshMinutes * 60_000;
    const tick = () => { if (!document.hidden) void load(); };
    timer.current = setInterval(tick, ms);
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (timer.current) clearInterval(timer.current);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [data?.refreshMinutes, load]);
  if (!data) {
    return (
      <div className="mx-auto w-full max-w-3xl px-4 pt-4" data-factory-loading>
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><RefreshCw className="size-3.5 animate-spin" />{error ?? "Reading the Factory box…"}</p>
      </div>
    );
  }
  return <FactorySnapshotView data={data} loading={loading} onRefresh={() => void load()} />;
}
