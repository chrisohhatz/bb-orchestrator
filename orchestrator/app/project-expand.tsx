import { sectionColor } from "./accent.ts";
import { memo, useCallback, useMemo, useRef } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useDetailQuery } from "./detail-query.ts";
import { STATE_STYLE, type PoolSlots } from "../factory/app.tsx";
import { CircleAlert, GitMerge, Hand, MessageSquare, PackageCheck, Terminal } from "lucide-react";
import { rpcContract, type Agents, type Board, type BoardAttachments, type BoardTask, type Deliverables, type NeedsYou, type Projects, type Roster, type StaleReplyWait, type SummaryWait } from "../contract.ts";
import { deriveWorkstreams, type Workstream } from "../core/workstreams.ts";
import { touches } from "../change-notice.ts";
import { stripMarkdown } from "../core/owner.ts";
import { planOf, planWords } from "../core/status.ts";
import { useChangeNotice } from "./change-listener.ts";
import { FoldedStaleWaits, StaleWaitRule } from "./cc-lines.tsx";
import { blockersOf, waitLine, waitWhoName } from "./command-center.ts";
import { isPartial } from "./deliverable-data.ts";
import { FoldSection } from "./fold-section.tsx";
import { prRows, type PrRow } from "./kit.ts";
import { age, buildLanes, type Lane } from "./lanes.ts";
import { openInBb } from "./open-proof.ts";
import { scopingDoneFirst, isScopeItem, needsOwner, type OwnerItem } from "./owner-queue.ts";
import { KIND_TONES, css } from "./palette.ts";
import { shownRevLabel, shownRevision } from "./past.ts";
import { isLeadLive, isPlanCard, isProjectRunning, itemRecommendation } from "./projects-model.ts";
import { clampProgressRatio, pickAmberBadgeIds, pickLiveHairlineKeys, progressMotionCss, pulseForState, settleMotionCss, settledKind, useSettleIds } from "./motion.ts";
import { compareUrgency } from "./needs-you-groups.ts";
import { useArming } from "./needs-you.tsx";
import { RailAskRow, ScopeCard } from "./projects-rail.tsx";
import { panel } from "./refs.ts";
import { gate } from "./store.ts";
import { StatusBadge, statusBadgeCss, statusForDeliverableState, statusForPrChip } from "./status-badge.tsx";
import { styleHref } from "./style-href.ts";
import { ThreadFlow, buildThreadFlow } from "./thread-flow.tsx";
import { WorkstreamRowsSkeleton } from "./skeletons.tsx";
import { WorkstreamGroupedList } from "./workstream-lines.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";

const ITEM_KIND_LABEL: Record<OwnerItem["kind"], string> = { card: "Ask", review: "Proof", action: "Action", interaction: "Prompt" };

export const projectExpandCss = statusBadgeCss + progressMotionCss + settleMotionCss + `
[data-project-expand] {
  container-type: inline-size;
  container-name: pexpand;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding-top: 2px;
  --pe-done: ${css(KIND_TONES.done)};
  --pe-asked: ${css(KIND_TONES.asked)};
  --pe-merge: ${css(KIND_TONES.merge)};
  --pe-alarm: ${css(KIND_TONES.alarm)};
  --pe-badge-col: 138px;
  --pe-pr-badge-col: 108px;
}
[data-project-expand] .pe-sec {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
[data-project-expand] .pe-talk {
  padding-top: 4px;
}
[data-project-expand] .pe-sec[data-quiet="true"] .pe-fold-btn {
  opacity: 0.72;
}
[data-project-expand] .pe-now {
  padding: 8px 4px;
}
[data-project-expand] .pe-progress-track {
  position: relative;
  width: 100%;
  height: 4px;
  border-radius: 9999px;
  background: color-mix(in srgb, var(--foreground) 10%, transparent);
  overflow: hidden;
  margin-top: 2px;
}
[data-project-expand] .pe-progress-fill {
  position: relative;
  width: 100%;
  height: 100%;
  border-radius: 9999px;
  overflow: hidden;
  background: var(--sb-building);
  transform-origin: left center;
  transition: transform var(--motion-bar-fill, var(--motion-progress, 240ms)) var(--motion-ease, cubic-bezier(.2, 0, 0, 1));
}
[data-project-expand] .pe-progress-fill[data-complete="true"] {
  background: var(--sb-running);
}
[data-project-expand] .pe-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  color: var(--foreground);
}
[data-project-expand] .pe-head-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
[data-project-expand] .pe-count {
  font-size: 12px;
  font-weight: 500;
  color: var(--muted-foreground);
  background: transparent;
  padding-inline: 0;
}
[data-project-expand] .pe-count-quiet {
  opacity: 0.72;
}
[data-project-expand] .pe-empty {
  font-size: 12px;
  line-height: 16px;
  color: var(--muted-foreground);
  opacity: 0.72;
  padding: 2px 4px;
}
[data-project-expand] .pe-fold-btn {
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  color: var(--foreground);
}
[data-project-expand] .pe-fold-btn:hover {
  color: var(--foreground);
}
[data-project-expand] .pe-sub {
  font-size: 12px;
  font-weight: 400;
  color: var(--muted-foreground);
  opacity: 0.85;
  font-variant-numeric: tabular-nums;
  min-width: 0;
  overflow-wrap: anywhere;
}
[data-project-expand] .pe-row {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 34px;
  height: auto;
  padding: 4px 6px;
  border-radius: 6px;
  text-align: start;
  font-weight: 400;
  white-space: normal;
}
[data-project-expand] .pe-callout {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 34px;
  height: auto;
  padding: 6px 6px 6px 10px;
  border-radius: 7px;
  font-size: 13px;
  font-weight: 400;
  text-align: start;
  white-space: normal;
}
[data-project-expand] .pe-row-end {
  display: contents;
}
[data-project-expand] .pe-row-meta {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 132px;
  font-size: 12px;
  line-height: 16px;
  color: var(--muted-foreground);
  text-align: end;
  justify-self: end;
  font-variant-numeric: tabular-nums;
}
[data-project-expand] .pe-row-badge {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 4px;
  flex: none;
  min-width: 0;
  width: var(--pe-badge-col);
  justify-self: end;
}
[data-project-expand] .pe-need-row {
  display: flex;
  align-items: center;
  gap: 6px 8px;
}
[data-project-expand] .pe-need-row > .pe-need-title {
  flex: 1 1 0;
}
[data-project-expand] .pe-blocker-row {
  display: flex;
  align-items: center;
  gap: 6px 8px;
}
[data-project-expand] .pe-blocker-row > .pe-blocker-text {
  flex: 1 1 0;
}
[data-project-expand] .pe-wait-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, auto);
  align-items: baseline;
  gap: 2px 8px;
  min-width: 0;
  padding: 3px 6px;
  font-size: 12px;
}
[data-project-expand] [data-stale-wait-toggle] {
  padding-right: 6px;
}
[data-project-expand] [data-stale-wait-row] {
  padding-right: 6px;
}
[data-project-expand] .pe-pr-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px 8px;
}
[data-project-expand] .pe-pr-row .pe-row-badge {
  width: auto;
  min-width: var(--pe-pr-badge-col);
  max-width: 100%;
}
[data-project-expand] .pe-handed-row {
  display: flex;
  align-items: center;
  gap: 6px 8px;
}
[data-project-expand] .pe-handed-row .pe-row-badge {
  width: var(--pe-pr-badge-col);
}
[data-project-expand] .pe-pr-main {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 0;
  min-width: 0;
}
[data-project-expand] .pe-deliv-row {
  display: grid;
  grid-template-columns: minmax(160px, 1fr) minmax(0, auto) var(--pe-badge-col);
  align-items: start;
  gap: 4px 8px;
  padding: 5px 6px;
}
[data-project-expand] .pe-deliv-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
[data-project-expand] .pe-deliv-row .pe-row-meta {
  max-width: 168px;
  padding-top: 1px;
}
[data-project-expand] .pe-callout[data-tone="warn"] {
  background: color-mix(in oklch, var(--warning-text) 11%, transparent);
  border: 1px solid color-mix(in oklch, var(--warning-text) 28%, transparent);
  color: var(--warning-text);
}
[data-project-expand] .pe-callout[data-tone="bad"] {
  background: color-mix(in oklch, var(--orch-danger) 12%, transparent);
  border: 1px solid color-mix(in oklch, var(--orch-danger) 30%, transparent);
  color: var(--pe-alarm);
}
[data-project-expand] .pe-pill {
  height: auto;
  max-width: 100%;
  flex: 0 1 auto;
  white-space: normal;
  overflow-wrap: anywhere;
  border-color: var(--border);
  color: var(--muted-foreground);
}
[data-project-expand] .pe-pill[data-tone="ok"] {
  border-color: color-mix(in srgb, var(--pe-done) 32%, transparent);
  background: color-mix(in srgb, var(--pe-done) 11%, transparent);
  color: var(--pe-done);
}
[data-project-expand] .pe-pill[data-tone="warn"] {
  border-color: color-mix(in oklch, var(--warning-text) 32%, transparent);
  background: color-mix(in oklch, var(--warning-text) 12%, transparent);
  color: var(--warning-text);
}
[data-project-expand] .pe-pill[data-tone="bad"] {
  border-color: color-mix(in oklch, var(--orch-danger) 34%, transparent);
  background: color-mix(in oklch, var(--orch-danger) 12%, transparent);
  color: var(--pe-alarm);
}
[data-project-expand] .pe-pill[data-tone="asked"] {
  border-color: color-mix(in srgb, var(--pe-asked) 32%, transparent);
  background: color-mix(in srgb, var(--pe-asked) 12%, transparent);
  color: var(--pe-asked);
}
[data-project-expand] .pe-pill[data-tone="merge"] {
  border-color: color-mix(in srgb, var(--pe-merge) 35%, transparent);
  background: color-mix(in srgb, var(--pe-merge) 12%, transparent);
  color: var(--pe-merge);
}
[data-project-expand] .pe-asks {
  min-width: 0;
}
[data-project-expand] .pe-asks .p-rail-ask {
  padding: 8px 6px;
}
[data-project-expand] .pe-asks .p-mini-btn,
[data-project-expand] .pe-asks .p-rail-mark {
  margin-left: auto;
}
[data-project-expand] .pe-asks > [data-expand-need]:last-child .p-rail-ask {
  border-bottom: 0;
}
@container pexpand (max-width: 600px) {
  [data-project-expand] > * {
    --pe-badge-col: 108px;
  }
}
@container pexpand (max-width: 480px) {
  [data-project-expand] .pe-deliv-row {
    grid-template-columns: minmax(160px, 1fr);
  }
  [data-project-expand] .pe-deliv-body {
    grid-column: 1;
    grid-row: 1;
  }
  [data-project-expand] .pe-deliv-row .pe-row-end {
    grid-column: 1;
    grid-row: 2;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 4px 8px;
    min-width: 0;
    width: 100%;
  }
  [data-project-expand] .pe-deliv-row .pe-row-badge {
    width: auto;
    flex: none;
  }
}
@container pexpand (max-width: 400px) {
  [data-project-expand] .pe-need-row,
  [data-project-expand] .pe-blocker-row,
  [data-project-expand] .pe-pr-row,
  [data-project-expand] .pe-handed-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
  }
  [data-project-expand] .pe-need-row > .pe-need-title,
  [data-project-expand] .pe-blocker-row > .pe-blocker-text,
  [data-project-expand] .pe-pr-main {
    flex: 1 1 130px;
    min-width: 0;
  }
  [data-project-expand] .pe-need-row .pe-row-end,
  [data-project-expand] .pe-handed-row .pe-row-end {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 4px 6px;
    margin-left: auto;
    min-width: 0;
    max-width: 100%;
  }
  [data-project-expand] .pe-row-badge,
  [data-project-expand] .pe-pr-row .pe-row-badge,
  [data-project-expand] .pe-handed-row .pe-row-badge {
    width: auto;
    min-width: 0;
    flex: none;
    margin-left: auto;
    max-width: 100%;
  }
  [data-project-expand] .pe-need-rec {
    display: none;
  }
}
@media (pointer: coarse) {
  [data-project-expand] .pe-row,
  [data-project-expand] .pe-callout,
  [data-project-expand] .pe-fold-btn,
  [data-project-expand] [data-expand-talk] {
    min-height: 44px;
  }
}
`;

const WAIT_BUCKET_ORDER = [
  "you",
  "pr",
  "ci",
  "lead",
  "cos",
  "reply",
  "thread",
  "colleague",
  "qa",
  "deploy",
  "quota",
  "dead",
  "external",
  "other",
] as const;

type WaitBucket = (typeof WAIT_BUCKET_ORDER)[number];

function waitBucket(kind: string): WaitBucket {
  switch (kind) {
    case "owner":
    case "card":
    case "held":
    case "deferred":
    case "deliverable":
      return "you";
    case "pr":
    case "pr-bound":
    case "review":
    case "merge":
    case "pr-blocked":
      return "pr";
    case "ci":
      return "ci";
    case "lead":
      return "lead";
    case "cos-card":
      return "cos";
    case "reply":
      return "reply";
    case "thread":
      return "thread";
    case "colleague":
      return "colleague";
    case "qa":
      return "qa";
    case "deploy":
      return "deploy";
    case "quota":
      return "quota";
    case "dead":
      return "dead";
    case "external":
      return "external";
    default:
      return "other";
  }
}

function waitBucketLabel(bucket: WaitBucket, count: number): string {
  switch (bucket) {
    case "you":
      return `${count} on you`;
    case "pr":
      return `${count} ${count === 1 ? "PR" : "PRs"}`;
    case "ci":
      return `${count} CI`;
    case "lead":
      return `${count} ${count === 1 ? "lead" : "leads"}`;
    case "cos":
      return `${count} CoS`;
    case "reply":
      return `${count} ${count === 1 ? "reply" : "replies"}`;
    case "thread":
      return `${count} ${count === 1 ? "thread" : "threads"}`;
    case "colleague":
      return `${count} ${count === 1 ? "colleague" : "colleagues"}`;
    case "qa":
      return `${count} QA`;
    case "deploy":
      return `${count} ${count === 1 ? "deploy" : "deploys"}`;
    case "quota":
      return `${count} quota`;
    case "dead":
      return `${count} undelivered`;
    case "external":
      return `${count} external`;
    case "other":
      return `${count} other`;
  }
}

export function formatWaitsMetrics(waits: readonly SummaryWait[], staleWaits: readonly StaleReplyWait[]): string {
  const counts = new Map<WaitBucket, number>();
  for (const w of waits) {
    const b = waitBucket(w.kind);
    counts.set(b, (counts.get(b) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const b of WAIT_BUCKET_ORDER) {
    const n = counts.get(b) ?? 0;
    if (n > 0) parts.push(waitBucketLabel(b, n));
  }
  if (staleWaits.length > 0) parts.push(`${staleWaits.length} folded`);
  return parts.join(" · ");
}

const PR_METRIC_ORDER = [
  "checks failing",
  "conflicts",
  "blocked",
  "changes asked",
  "ready to merge",
  "approved",
  "in review",
  "checks running",
  "draft",
  "open",
] as const;

type PrMetricBucket = (typeof PR_METRIC_ORDER)[number];

function openPrBucket(pr: PrRow["pr"]): PrMetricBucket {
  const a = pr.attention ?? "";
  const r = pr.review ?? "";
  if (pr.checks === "failing" || a === "checks_failed") return "checks failing";
  if (a === "conflicts") return "conflicts";
  if (a === "blocked" && !(pr.state === "open" && (r === "review_required" || r === "review_requested"))) return "blocked";
  if (r === "changes_requested") return "changes asked";
  if (a === "ready_to_merge") return "ready to merge";
  if (pr.state === "draft") return "draft";
  if (r === "approved") return "approved";
  if (r === "review_required" || r === "review_requested" || a === "review_requested") return "in review";
  if (pr.checks === "pending") return "checks running";
  return "open";
}

export function formatOpenPrsMetrics(openPrs: readonly Pick<PrRow, "pr">[], handedCount: number): string {
  if (openPrs.length === 0 && handedCount === 0) return "none open";
  const counts = new Map<PrMetricBucket, number>();
  for (const row of openPrs) {
    const b = openPrBucket(row.pr);
    counts.set(b, (counts.get(b) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const b of PR_METRIC_ORDER) {
    const n = counts.get(b) ?? 0;
    if (n > 0) parts.push(`${n} ${b}`);
  }
  if (handedCount > 0) parts.push(`${handedCount} handed off`);
  return parts.join(" · ");
}

const DELIVERABLE_STATE_ORDER = ["review", "changes", "approved"] as const;

const DELIVERABLE_METRIC_LABEL: Record<string, string> = {
  review: "in review",
  changes: "changes asked",
  approved: "approved",
};

export function formatDeliverablesMetrics(deliverables: readonly Pick<Deliverables[number], "state">[]): string {
  const counts = new Map<string, number>();
  for (const d of deliverables) {
    if (d.state === "withdrawn") continue;
    counts.set(d.state, (counts.get(d.state) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const s of DELIVERABLE_STATE_ORDER) {
    const n = counts.get(s) ?? 0;
    if (n > 0) parts.push(`${n} ${DELIVERABLE_METRIC_LABEL[s]}`);
  }
  for (const [s, n] of counts) {
    if (n > 0 && !(s in DELIVERABLE_METRIC_LABEL)) parts.push(`${n} ${s}`);
  }
  return parts.join(" · ");
}

export function formatNeedsYouMetrics(items: readonly OwnerItem[], blockerCount: number): string {
  let merges = 0;
  let actions = 0;
  let plans = 0;
  let proofs = 0;
  let questions = 0;
  let prompts = 0;
  for (const item of items) {
    if (item.kind === "card") {
      if (item.card.merge) merges += 1;
      else if (item.card.kind === "plan" || isPlanCard(item.card)) plans += 1;
      else questions += 1;
    } else if (item.kind === "review") proofs += 1;
    else if (item.kind === "action") actions += 1;
    else if (item.kind === "interaction") prompts += 1;
  }
  const parts: string[] = [];
  if (blockerCount > 0) parts.push(`${blockerCount} ${blockerCount === 1 ? "blocker" : "blockers"}`);
  if (merges > 0) parts.push(`${merges} ${merges === 1 ? "merge" : "merges"}`);
  if (actions > 0) parts.push(`${actions} ${actions === 1 ? "action" : "actions"}`);
  if (plans > 0) parts.push(`${plans} ${plans === 1 ? "plan" : "plans"}`);
  if (proofs > 0) parts.push(`${proofs} ${proofs === 1 ? "proof" : "proofs"}`);
  if (questions > 0) parts.push(`${questions} ${questions === 1 ? "question" : "questions"}`);
  if (prompts > 0) parts.push(`${prompts} ${prompts === 1 ? "prompt" : "prompts"}`);
  return parts.join(" · ");
}

export interface ProjectExpandProps {
  poolSlots?: PoolSlots;
  project: Projects[number];
  items: readonly OwnerItem[];
  lanes?: readonly Lane[];
  roster?: Agents | Roster;
  needs?: NeedsYou;
  deliverables?: Deliverables;
  boardData?: Board;
  boardTasks?: readonly BoardTask[];
  unfiled?: BoardAttachments | null;
  boardLoading?: boolean;
  workstreams?: readonly Workstream[];
  scopeOpenedAt?: ReadonlyMap<string, number>;
  scopeTaskNames?: ReadonlyMap<string, string>;
  liveWorkstreamIds?: ReadonlySet<string>;
  flowWorkstreamIds?: ReadonlySet<string>;
  amberWorkstreamIds?: ReadonlySet<string>;
  liveBarKeys?: ReadonlySet<string>;
  phone?: boolean;
  now: number;
  cos: string;
  inlineAsks?: boolean;
  needsFirst?: boolean;
  onTalk?: (slug: string) => void;
  onInspectItem?: (itemId: string) => void;
  after?: () => void;
}


function PoolSlotsForProject({ project, slots, now }: { project: string; slots: PoolSlots; now: number }) {
  const mine = slots.filter((s) => s.project === project);
  if (!mine.length) return <p className="m-0 text-xs text-muted-foreground">no pool slots</p>;
  const cpu = mine.reduce((sum, s) => sum + (s.procCpuPct ?? 0), 0);
  const rssKb = mine.reduce((sum, s) => sum + (s.procRssKb ?? 0), 0);
  const gb = Math.round((rssKb / 1048576) * 10) / 10;
  const detail = (s: PoolSlots[number]) => [
    `slot ${s.slot} · ${s.state}`,
    s.holder ? `holder ${s.holder}` : "no holder",
    s.branch ? `branch ${s.branch}` : "no branch",
    s.activityAt ? `activity ${new Date(s.activityAt).toLocaleString("en-US", { timeZone: "America/New_York", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" })} ET` : "no activity recorded",
    !s.checkout ? "no checkout" : s.sizeBytes !== null ? `size ${Math.round(s.sizeBytes / 1073741824 * 10) / 10} GB` : "size pending",
    s.procCount > 0 ? `CPU ${s.procCpuPct ?? 0}% · RSS ${Math.round((s.procRssKb ?? 0) / 1048576 * 10) / 10} GB · ${s.procCount} processes` : "idle (no processes)",
    s.topProcesses.length ? `top: ${s.topProcesses.map((proc) => `${proc.name} ${proc.cpuPct}%`).join(", ")}` : "",
    s.reason ? `quarantined: ${s.reason}` : "",
  ].filter(Boolean).join("\n");
  return (
    <div>
      <p className="m-0 pb-1.5 text-xs text-muted-foreground">{mine.length} slots · {Math.round(cpu * 10) / 10}% CPU · {gb} GB</p>
      <div className="flex flex-wrap gap-1.5">
        {mine.map((s) => (
          <span key={s.slot} title={detail(s)} aria-label={detail(s)} className={`inline-flex size-7 items-center justify-center rounded-sm font-mono text-[11px] ${STATE_STYLE[s.state] ?? ""} ${s.large ? "ring-2 ring-foreground" : ""}`}>{s.slot}</span>
        ))}
      </div>
    </div>
  );
}

// Own arming root isolated to the asks list so arming ticks and sibling folds never re-render ProjectExpandBody.
const InlineAsks = memo(function InlineAsks({
  items,
  leadLive,
  scopeTaskNames,
  amberIds,
  now,
  busy,
  after,
  onInspect,
}: {
  items: readonly OwnerItem[];
  leadLive: boolean;
  scopeTaskNames?: ReadonlyMap<string, string>;
  amberIds?: ReadonlySet<string>;
  now: number;
  busy: boolean;
  after: () => void;
  onInspect: (id: string) => void;
}) {
  const asksRef = useRef<HTMLDivElement>(null);
  const arming = useArming(asksRef);
  return (
    <div ref={asksRef} className="pe-asks" data-arm-root="">
      {items.map((item) => {
        if (isScopeItem(item)) {
          const task = item.kind === "card" ? item.card.scopeTask : item.proof.scopeTask;
          return (
            <div key={item.id} data-expand-need={item.id} className="flex min-w-0 flex-col gap-1 py-1">
              {task ? <StatusBadge status="scoping" className="self-start">{scopeTaskNames?.get(task) ?? task}</StatusBadge> : null}
              <ScopeCard item={item} arming={arming} leadLive={leadLive} after={after} />
            </div>
          );
        }
        return (
          <div key={item.id} data-expand-need={item.id}>
            <RailAskRow
              item={item}
              arming={arming}
              now={now}
              busy={busy}
              after={after}
              onInspect={onInspect}
              showProject={false}
              statusBadges
              pulseAmber={amberIds?.has(`need:${item.id}`) ?? false}
            />
          </div>
        );
      })}
    </div>
  );
});

export const ProjectExpandBody = memo(function ProjectExpandBody({
  poolSlots,
  project,
  items,
  lanes,
  roster,
  needs,
  deliverables,
  boardData,
  boardTasks,
  unfiled,
  boardLoading = false,
  workstreams: givenWorkstreams,
  scopeOpenedAt,
  scopeTaskNames,
  liveWorkstreamIds,
  flowWorkstreamIds,
  amberWorkstreamIds,
  liveBarKeys,
  phone = false,
  now,
  cos,
  inlineAsks = false,
  needsFirst = false,
  onTalk,
  onInspectItem,
  after,
}: ProjectExpandProps) {
  const nav = useBbNavigate();

  // Lazy-read projectHistory only while this single card is expanded (no polling; refetches only on matching notice)
  const histQuery = useDetailQuery({ contract: rpcContract, method: "projectHistory", input: { slug: project.slug } });
  const histRefetch = useRef(histQuery.refetch);
  histRefetch.current = histQuery.refetch;
  useChangeNotice(
    useCallback((n: unknown) => void (touches(n, "projectHistory") && histRefetch.current()), []),
  );

  const projectLanes = useMemo<readonly Lane[]>(() => {
    if (lanes) return lanes;
    if (!roster?.length) return [];
    const first = roster[0]!;
    if ("engineStatus" in first) {
      return buildLanes(roster as Agents, needs).get(project.slug) ?? [];
    }
    return roster
      .filter((a) => a.project === project.slug)
      .map((a) => ({
        agent: {
          ...a,
          engineStatus: a.status,
          held: false,
          idleAt: null,
          title: null,
          lastReport: null,
          provider: null,
          xp: 0,
          xpThis: 0,
          xpNext: 100,
          model: null,
          usedTokens: null,
          contextWindow: null,
          branch: null,
          pr: null,
          flags: [],
        },
        state: a.status === "active" ? "working" : a.status === "error" ? "blocked" : a.status === "archived" || a.status === "stopped" ? "released" : "idle",
        since: null,
        activity: null,
        model: null,
        wait: null,
      }));
  }, [lanes, roster, needs, project.slug]);

  const workstreams = useMemo(
    () =>
      givenWorkstreams ??
      deriveWorkstreams({
        project,
        lanes: projectLanes,
        boardTasks,
        unfiled,
        items,
        scopeOpenedAt,
        now,
      }),
    [givenWorkstreams, project, projectLanes, boardTasks, unfiled, items, scopeOpenedAt, now],
  );

  const flow = useMemo(
    () =>
      buildThreadFlow({
        project,
        lanes: projectLanes,
        history: histQuery.data,
        deliverables,
        watchers: boardData?.watchers,
        boardTasks,
        workstreams,
        now,
        cos,
      }),
    [project, projectLanes, histQuery.data, deliverables, boardData?.watchers, boardTasks, workstreams, now, cos],
  );

  const st = project.status;
  const plan = st ? (project.plan ?? planOf(st, () => null)) : null;
  const stepHeadline = plan?.current
    ? stripMarkdown(plan.current.title)
    : plan && plan.total > 0 && plan.done >= plan.total
      ? planWords(plan)
      : st?.goal
        ? stripMarkdown(st.goal)
        : project.summary?.last?.text
          ? stripMarkdown(project.summary.last.text)
          : "No status from the lead yet.";
  const nowDetail = st?.update?.at
    ? stripMarkdown(st.update.at)
    : st?.update?.workingOn?.[0]
      ? stripMarkdown(st.update.workingOn[0])
      : null;
  const nowRatio = plan && plan.total > 0 ? clampProgressRatio(plan.done / plan.total) : null;
  const nowActive = Boolean(
    plan &&
      plan.total > 0 &&
      plan.done < plan.total &&
      isProjectRunning(project, workstreams) &&
      (liveBarKeys === undefined || liveBarKeys.has(`now:${project.slug}`)),
  );
  const nowAge = st ? `${age(st.updatedAt, now)} ago` : null;

  const blockers = blockersOf(project);
  const openOwnerItem = (item: OwnerItem) => {
    if (onInspectItem) return onInspectItem(item.id);
    if (item.kind === "review") openInBb(nav, panel("deliverables", `[data-deliverable="${item.id}"], [data-tree-key="d:${item.id}"]`, item.id));
    else if (item.kind === "interaction") nav.toThread(item.prompt.threadId);
  };

  const waits = project.summary?.waits ?? [];
  const staleWaits = project.summary?.staleWaits ?? [];

  const { rows: openPrs } = useMemo(() => prRows(project, [...projectLanes]), [project, projectLanes]);
  const liveCiPrUrls = useMemo(
    () =>
      pickLiveHairlineKeys(
        openPrs.filter((r) => r.pr.checks === "pending" || r.pr.checks === "running").map((r) => r.pr.url),
        phone,
      ),
    [openPrs, phone],
  );
  const handed = project.handedOff ?? [];
  const latestMerged = useMemo(
    () =>
      (project.prs ?? [])
        .filter((x) => x.state === "merged")
        .reduce<NonNullable<Projects[number]["prs"]>[number] | null>((best, pr) => (!best || pr.number > best.number ? pr : best), null),
    [project.prs],
  );

  const projectDeliverables = useMemo(
    () =>
      (deliverables ?? [])
        .filter((d) => d.project === project.slug && d.state !== "withdrawn")
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [deliverables, project.slug],
  );
  const expandRef = useRef<HTMLDivElement>(null);
  const expandSettles = useSettleIds(
    [
      ...(plan && plan.total > 0 ? [{ id: "now:plan", state: plan.done >= plan.total ? "done" : "open" }] : []),
      ...openPrs.map((r) => {
        const settledChip = r.chips.find((c) => settledKind(c.word) !== null);
        return { id: `pr:${r.pr.url}`, state: settledChip ? settledChip.word : r.pr.state };
      }),
      ...(project.prs ?? []).map((pr) => ({ id: `pr-merged:${pr.url}`, state: pr.state })),
      ...projectDeliverables.map((d) => ({ id: `deliv:${d.id}`, state: d.state })),
    ],
    expandRef,
    { phone },
  );

  const canTalk = isLeadLive(project.lead);
  const busy = gate.lock !== null;
  const discussions = items.filter(i => !needsOwner(i));
  const rankedItems = useMemo(() => items.filter(needsOwner).sort((a, b) => scopingDoneFirst(a, b) || compareUrgency(a, b, now)), [items, now]);
  const amberExpandIds = useMemo(() => {
    const cands: Array<{ id: string; status: string; priority: number; at: number }> = [];
    for (const item of rankedItems) {
      const status = item.kind === "review" ? "in review" : item.kind === "card" && item.card.scopingDone ? "scoping" : "needs you";
      cands.push({ id: `need:${item.id}`, status, priority: 3, at: item.at });
    }
    blockers.forEach((_, i) => {
      cands.push({ id: `blk:${i}`, status: "blocked", priority: 2, at: 0 });
    });
    for (const r of openPrs) {
      for (const c of r.chips) {
        cands.push({ id: `pr:${r.pr.url}:${c.word}`, status: statusForPrChip(c.word, c.tone), priority: 1, at: 0 });
      }
    }
    for (const d of projectDeliverables) {
      cands.push({ id: `deliv:${d.id}`, status: statusForDeliverableState(d.state).status, priority: 1, at: d.updatedAt });
    }
    return pickAmberBadgeIds(cands, phone);
  }, [rankedItems, blockers, openPrs, projectDeliverables, phone]);
  const inspectById = (id: string) => {
    if (onInspectItem) return onInspectItem(id);
    const found = items.find((x) => x.id === id);
    if (found) openOwnerItem(found);
  };

  const needsCount = rankedItems.length + blockers.length;
  const needsSubtitle = formatNeedsYouMetrics(rankedItems, blockers.length);
  const waitsCount = waits.length + staleWaits.length;
  const waitsSubtitle = formatWaitsMetrics(waits, staleWaits);
  const prCount = openPrs.length + handed.length;
  const prSubtitle = formatOpenPrsMetrics(openPrs, handed.length);
  const deliverablesSubtitle = formatDeliverablesMetrics(projectDeliverables);
  const flowCount = Math.max(flow.threads.length, flow.lead?.outputs.length ?? 0, flow.resolvedCount);

  const needsSection =
    needsCount > 0 ? (
      <FoldSection
        projectSlug={project.slug}
        sectionId="needs"
        title="Needs you"
        count={needsCount}
        subtitle={needsSubtitle}
        forceOpen={needsFirst}
        phone={phone}
        bar
        data-expand-section="needs"
      >
        {() =>
          inlineAsks ? (
            <div className="flex min-w-0 flex-col gap-1.5">
              {rankedItems.length > 0 ? (
                <InlineAsks leadLive={canTalk} items={rankedItems} scopeTaskNames={scopeTaskNames} amberIds={amberExpandIds} now={now} busy={busy} after={after ?? (() => {})} onInspect={inspectById} />
              ) : null}
              {blockers.map((b, i) => (
                <div key={`blk-${i}`} className="pe-callout pe-blocker-row" data-expand-blocker={i} data-tone="bad">
                  <span className="pe-blocker-text min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">{stripMarkdown(b)}</span>
                  <span className="pe-row-badge">
                    <StatusBadge
                      status="blocked"
                      icon={<CircleAlert className="size-3 shrink-0" aria-hidden />}
                      data-pulse={amberExpandIds.has(`blk:${i}`) ? "amber" : undefined}
                    >
                      Blocked
                    </StatusBadge>
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex min-w-0 flex-col gap-1.5">
              {rankedItems.map((item) => {
                const title = stripMarkdown(item.kind === "card" ? item.card.title : item.title);
                const rec = stripMarkdown(itemRecommendation(item, now));
                const isCmd = item.kind === "action" && (item.action.action?.kind === "command" || item.action.action?.kind === "interactive");
                return (
                  <Button
                    key={item.id}
                    type="button"
                    variant="ghost"
                    className="pe-callout pe-need-row"
                    data-expand-need={item.id}
                    data-tone="warn"
                    onClick={() => openOwnerItem(item)}
                  >
                    <span className="pe-need-title min-w-0 truncate font-medium text-foreground" title={title}>
                      {title}
                    </span>
                    <span className="pe-row-end">
                      <span className="pe-row-meta">
                        {rec ? (
                          <span className="pe-need-rec hidden min-w-0 max-w-44 truncate md:inline" title={rec}>
                            {rec}
                          </span>
                        ) : null}
                        <span className="shrink-0 whitespace-nowrap tabular-nums">{age(item.at, now)}</span>
                      </span>
                      <span className="pe-row-badge">
                        <StatusBadge
                          status={item.kind === "review" ? "in review" : "needs you"}
                          icon={isCmd ? <Terminal className="size-3 shrink-0" aria-hidden /> : item.kind === "review" ? <PackageCheck className="size-3 shrink-0" aria-hidden /> : <Hand className="size-3 shrink-0" aria-hidden />}
                          data-pulse={amberExpandIds.has(`need:${item.id}`) ? "amber" : undefined}
                        >
                          {ITEM_KIND_LABEL[item.kind]}
                        </StatusBadge>
                      </span>
                    </span>
                  </Button>
                );
              })}
              {blockers.map((b, i) => (
                <div key={`blk-${i}`} className="pe-callout pe-blocker-row" data-expand-blocker={i} data-tone="bad">
                  <span className="pe-blocker-text min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">{stripMarkdown(b)}</span>
                  <span className="pe-row-badge">
                    <StatusBadge
                      status="blocked"
                      icon={<CircleAlert className="size-3 shrink-0" aria-hidden />}
                      data-pulse={amberExpandIds.has(`blk:${i}`) ? "amber" : undefined}
                    >
                      Blocked
                    </StatusBadge>
                  </span>
                </div>
              ))}
            </div>
          )
        }
      </FoldSection>
    ) : null;

  return (
    <div ref={expandRef} data-project-expand={project.slug} data-arm-root={inlineAsks ? "" : undefined}>
      <style href={styleHref("orch-project-expand", projectExpandCss)} precedence="default">
        {projectExpandCss}
      </style>

      {discussions.length > 0 ? (
        <section className="pe-sec" aria-label="Scope discussion">
          <InlineAsks leadLive={canTalk} items={discussions} scopeTaskNames={scopeTaskNames} amberIds={amberExpandIds} now={now} busy={busy} after={after ?? (() => {})} onInspect={inspectById} />
        </section>
      ) : null}
      {needsFirst ? needsSection : null}

      <section
        className="pe-sec pe-now"
        data-expand-section="now"
        data-settle={expandSettles.has("now:plan") ? "row" : undefined}
        aria-label="Now"
      >
        <div className="pe-head">
          <span className="pe-head-left">
            <span>Now</span>
            {plan && plan.total > 0 ? (
              <Badge
                variant="secondary"
                className="pe-count tabular-nums"
                data-settle={expandSettles.has("now:plan") ? "badge" : undefined}
              >
                {plan.done}/{plan.total}
              </Badge>
            ) : null}
          </span>
          {nowAge ? <span className="pe-sub">{nowAge}</span> : null}
        </div>
        <p className="m-0 min-w-0 text-sm font-semibold leading-5 text-foreground [overflow-wrap:anywhere]">{stepHeadline}</p>
        {nowDetail && nowDetail !== stepHeadline ? (
          <p className="m-0 min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">{nowDetail}</p>
        ) : null}
        {plan && plan.total > 0 && nowRatio !== null ? (
          <div
            className="pe-progress-track"
            role="progressbar"
            aria-valuenow={plan.done}
            aria-valuemin={0}
            aria-valuemax={plan.total}
            aria-label={`${plan.done} of ${plan.total} steps done`}
            data-now-progress={`${plan.done}/${plan.total}`}
            data-progress-bar=""
            data-bar-live={nowActive ? "" : undefined}
          >
            <div
              className="pe-progress-fill"
              data-progress-fill=""
              data-complete={plan.done >= plan.total ? "true" : undefined}
              style={{ transform: `scale(${nowRatio}, 1)` }}
            />
          </div>
        ) : null}
      </section>


      {poolSlots ? (
        <section className="pe-sec" data-expand-section="pool" aria-label="Pool slots">
          <div className="pe-head">
            <span className="pe-head-left"><span>Pool slots</span></span>
          </div>
          <PoolSlotsForProject project={project.slug} slots={poolSlots} now={now} />
        </section>
      ) : null}

      {boardLoading && workstreams.length === 0 ? (
        <section className="pe-sec" data-expand-section="workstreams">
          <WorkstreamRowsSkeleton rows={Math.max(1, Math.min(project.threads || 3, 4))} phone={phone} />
        </section>
      ) : (
        <WorkstreamGroupedList slug={project.slug} workstreams={workstreams} liveIds={liveWorkstreamIds} flowIds={flowWorkstreamIds} amberIds={amberWorkstreamIds} liveBarKeys={liveBarKeys} phone={phone} onInspectItem={onInspectItem} />
      )}

      {needsFirst ? null : needsSection}

      <FoldSection
        projectSlug={project.slug}
        sectionId="thread-flow"
        title="Thread flow"
        count={flowCount}
        badgeCount={null}
        subtitle={`${flow.threads.length} live${flow.resolvedCount > 0 ? ` · ${flow.resolvedCount} resolved` : ""}`}
        quiet={flow.threads.length === 0 && flow.resolvedCount === 0}
        phone={phone}
        bar
        data-expand-section="flow"
      >
        {() => (
          <ThreadFlow
            key={project.slug}
            project={project.slug}
            projectColor={sectionColor(project.slug, roster?.find(a => a.threadId === project.lead?.threadId)?.monType ?? project.monType)}
            model={flow}
            phone={phone}
            loading={(histQuery.data === undefined && !histQuery.error) || (roster === undefined && lanes === undefined)}
            expectedRows={Math.max(1, flow.threads.length || project.threads || 2)}
          />
        )}
      </FoldSection>

      {waitsCount > 0 ? (
        <FoldSection
          projectSlug={project.slug}
          sectionId="waits"
          title="Waiting on"
          count={waitsCount}
          subtitle={waitsSubtitle}
          defaultOpen={false}
          phone={phone}
          bar
          data-expand-section="waits"
        >
          {() => (
            <>
              {waits.length > 0 ? (
                <div className="flex min-w-0 flex-col gap-1">
                  {waits.map((w, i) => {
                    const l = waitLine(w, now, cos);
                    return (
                      <div
                        key={`${w.kind}|${w.ref ?? i}`}
                        className="pe-wait-row"
                        data-wait-line={w.kind}
                        data-wait-source={w.source}
                      >
                        <span className="min-w-0 text-foreground [overflow-wrap:anywhere]">
                          <span className="text-muted-foreground">Waiting on </span>
                          {l.text}
                          {l.note ? <strong className="font-semibold"> ({l.note})</strong> : null}
                        </span>
                        <span className="pe-row-meta whitespace-nowrap">{l.tail}</span>
                      </div>
                    );
                  })}
                </div>
              ) : null}
              {staleWaits.length > 0 ? <FoldedStaleWaits staleWaits={staleWaits} now={now} cos={cos} projectSlug={project.slug} /> : null}
              <StaleWaitRule />
            </>
          )}
        </FoldSection>
      ) : null}

      <FoldSection
        projectSlug={project.slug}
        sectionId="prs"
        title="Open PRs"
        count={prCount}
        subtitle={prSubtitle}
        defaultOpen={false}
        quiet={prCount === 0}
        phone={phone}
        bar
        capped
        data-expand-section="prs"
      >
        {() => (
          <>
            {openPrs.length > 0 ? (
              <div className="flex min-w-0 flex-col gap-1">
                {openPrs.map((r) => {
                  const label = stripMarkdown(r.title ?? (r.waits[0] ? waitLine(r.waits[0], now, cos).text : "") ?? "");
                  const ciLive = liveCiPrUrls.has(r.pr.url);
                  const prSettling = expandSettles.has(`pr:${r.pr.url}`);
                  return (
                    <Button
                      key={r.pr.url}
                      type="button"
                      variant="ghost"
                      className="pe-row pe-pr-row"
                      data-expand-pr={r.pr.number}
                      data-settle={prSettling ? "row" : undefined}
                      onClick={() => openInBb(nav, { url: r.pr.url })}
                    >
                      <span className="pe-pr-main">
                        <span className="orch-mono shrink-0 text-xs font-semibold">#{r.pr.number}</span>
                        {label ? (
                          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={label}>
                            {label}
                          </span>
                        ) : null}
                      </span>
                      <span className="pe-row-badge">
                        {r.chips.map((c) => {
                          const chipStatus = statusForPrChip(c.word, c.tone);
                          const isAmber = pulseForState(chipStatus) === "amber" && amberExpandIds.has(`pr:${r.pr.url}:${c.word}`);
                          const isCiRunning = !isAmber && ciLive && chipStatus === "waiting" && /ci|checks/i.test(c.word);
                          return (
                            <StatusBadge
                              key={c.word}
                              status={chipStatus}
                              data-pulse={isAmber ? "amber" : undefined}
                              data-bar-live={isCiRunning ? "" : undefined}
                              data-settle={prSettling && settledKind(c.word) !== null ? "badge" : undefined}
                            >
                              {c.word}
                            </StatusBadge>
                          );
                        })}
                      </span>
                    </Button>
                  );
                })}
              </div>
            ) : (
              <div className="pe-empty flex min-w-0 flex-wrap items-center justify-between gap-2">
                <span>No open PRs.</span>
                {latestMerged ? (
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="min-h-6 h-auto max-w-full gap-1.5 px-0 py-0.5 text-muted-foreground whitespace-normal [overflow-wrap:anywhere]"
                    data-expand-pr={latestMerged.number}
                    onClick={() => openInBb(nav, { url: latestMerged.url })}
                  >
                    <StatusBadge
                      status="shipped"
                      icon={<GitMerge className="size-3 shrink-0" aria-hidden />}
                      data-settle={expandSettles.has(`pr-merged:${latestMerged.url}`) ? "badge-glow" : undefined}
                    >
                      merged
                    </StatusBadge>
                    <span>Latest merged: #{latestMerged.number}</span>
                  </Button>
                ) : null}
              </div>
            )}
            {handed.length > 0 ? (
              <div className="flex min-w-0 flex-col gap-1 pt-1">
                {handed.map((h) => (
                  <Button
                    key={`${h.pr}|${h.at}`}
                    type="button"
                    variant="ghost"
                    className="pe-row pe-handed-row"
                    data-expand-handed={h.pr}
                    onClick={() => openInBb(nav, { url: h.pr })}
                  >
                    <span className="pe-pr-main">
                      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={`#${h.pr.match(/\/pull\/(\d+)/)?.[1] ?? "PR"} · handed off to ${waitWhoName(h.owner, cos)}`}>
                        #{h.pr.match(/\/pull\/(\d+)/)?.[1] ?? "PR"} · handed off to {waitWhoName(h.owner, cos)}
                      </span>
                    </span>
                    <span className="pe-row-end">
                      <span className="pe-row-meta whitespace-nowrap">{age(h.at, now)}</span>
                      <span className="pe-row-badge">
                        <StatusBadge status="waiting">handed off</StatusBadge>
                      </span>
                    </span>
                  </Button>
                ))}
              </div>
            ) : null}
          </>
        )}
      </FoldSection>

      {projectDeliverables.length > 0 ? (
        <FoldSection
          projectSlug={project.slug}
          sectionId="deliverable"
          title="Deliverables"
          count={projectDeliverables.length}
          subtitle={deliverablesSubtitle}
          defaultOpen={false}
          phone={phone}
          bar
          capped
          data-expand-section="deliverable"
        >
          {() => (
            <div className="flex min-w-0 flex-col gap-1">
              {projectDeliverables.map((d) => {
                const delivState = statusForDeliverableState(d.state);
                const delivRev = shownRevision(d);
                const delivRevLabel = shownRevLabel(d);
                const delivProofs = !isPartial(d) ? (delivRev?.proof.length ?? 0) : 0;
                const delivMeta = [delivRevLabel, delivProofs ? `${delivProofs} ${delivProofs === 1 ? "proof" : "proofs"}` : null, `${age(d.updatedAt, now)} ago`].filter(Boolean).join(" · ");
                const delivSettling = expandSettles.has(`deliv:${d.id}`);
                return (
                  <Button
                    key={d.id}
                    type="button"
                    variant="ghost"
                    className="pe-row pe-deliv-row"
                    data-expand-deliverable={d.id}
                    data-settle={delivSettling ? "row" : undefined}
                    onClick={() => {
                      if (onInspectItem) return onInspectItem(d.id);
                      openInBb(
                        nav,
                        panel("deliverables", `[data-deliverable="${d.id}"], [data-tree-key="d:${d.id}"]`, d.id),
                      );
                    }}
                  >
                    <span className="pe-deliv-body">
                      <span className="min-w-0 max-w-full truncate text-sm font-medium text-foreground" title={stripMarkdown(d.title)}>
                        {stripMarkdown(d.title)}
                      </span>
                      {d.summary ? (
                        <span className="line-clamp-2 min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">{stripMarkdown(d.summary)}</span>
                      ) : null}
                    </span>
                    <span className="pe-row-end">
                      {delivMeta ? (
                        <span className="pe-row-meta" title={delivMeta}>
                          {delivMeta}
                        </span>
                      ) : null}
                      <span className="pe-row-badge">
                        <StatusBadge
                          status={delivState.status}
                          labelClassName="min-w-0 truncate"
                          title={delivState.label}
                          data-pulse={
                            pulseForState(delivState.status) === "amber" && amberExpandIds.has(`deliv:${d.id}`)
                              ? "amber"
                              : undefined
                          }
                          data-settle={delivSettling ? "badge" : undefined}
                        >
                          {delivState.label}
                        </StatusBadge>
                      </span>
                    </span>
                  </Button>
                );
              })}
            </div>
          )}
        </FoldSection>
      ) : null}

      {canTalk && onTalk ? (
        <section className="pe-sec pe-talk" data-expand-section="talk" aria-label="Talk to lead">
          <div className="flex min-w-0 items-center justify-end">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-7 h-auto max-w-full py-1 whitespace-normal"
              data-expand-talk={project.slug}
              onClick={() => onTalk(project.slug)}
            >
              <MessageSquare className="size-3.5 shrink-0" aria-hidden />
              Talk to lead
            </Button>
          </div>
        </section>
      ) : null}
    </div>
  );
});
