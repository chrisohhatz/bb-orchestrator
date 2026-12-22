import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent as ReactFocusEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { z } from "zod";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import {
  WRITES,
  type Agents,
  type Board,
  type BoardAttachments,
  type BoardTask,
  type Deliverables,
  type NeedsYou,
  type Projects,
  type Roster,
  type Scope,
  type holdBody,
  type restoreProjectBody,
  type startLeadBody,
} from "../contract.ts";
import { ACCENT_VAR, sectionColor } from "./accent.ts";
import { directCss, markSeen } from "./direct-line.tsx";
import { sidebarFace, type SidebarFace } from "./faces.ts";
import { useViewKeys } from "./key-view.ts";
import { say } from "./key-state.ts";
import type { TargetLike } from "./keys.ts";
import { monSprite } from "../mons.ts";
import { useArming } from "./needs-you.tsx";
import { openInBb } from "./open-proof.ts";
import { needsOwner, scopeCardItems, scopeReviews, type OwnerAsk, type OwnerItem, type ProjectReview } from "./owner-queue.ts";
import { KIND_TONES, ROLE_TONES, css } from "./palette.ts";
import { useCoarsePhone } from "./phone.ts";
import { focusQuietly, useElementWidth, usePaneFits } from "./panes.tsx";
import {
  PROJECTS_HANDLE_WIDTH,
  PROJECTS_MAIN_MIN,
  PROJECTS_RAIL_DEFAULT,
  PROJECTS_RAIL_MIN,
  clampRailWidth,
  deriveAlsoInMotion,
  deriveToday,
  deriveWorkstreams,
  isProjectRunning,
  isRailWidened,
  isWideRail,
  liveSheet,
  loadRailState,
  offClockActions,
  partitionProjects,
  projectBuilderLine,
  projectCallout,
  projectFlagPill,
  projectInitials,
  projectMotionDot,
  projectStatusLine,
  projectStepsFreshness,
  projectsRailMax,
  railFocusAt,
  saveRailState,
  setRailWidth,
  shouldOpenTellLead,
  stepRailWidth,
  summarizeStages,
  toggleRailWidth,
  type OffClockAction,
  type Project,
  type RailState,
  type Workstream,
  type WorkstreamStage,
} from "./projects-model.ts";
import type { NeedsFilter } from "./needs-you-groups.ts";
import { AlsoInMotionSection, DockedSheet, NeedsWordSection, ScopingSection, TodaySection, railCss, type DockSheet } from "./projects-rail.tsx";
import { TellLeadDialog, TellLeadTrigger, tellLeadCss } from "./tell-lead.tsx";
import { OrderHandle } from "./order-handle.tsx";
import { moveItem } from "./project-reorder-model.ts";
import { ProjectReorderButton, ProjectReorderDialog } from "./project-reorder.tsx";
import { gate, gone, handledHere, pruneGone, useGate, write } from "./store.ts";
import { ixKey } from "./question-card.tsx";
import { styleHref } from "./style-href.ts";
import { HairlineLoader, STAGE_TRACK_STAGES, StageTrack, StatusBadge, statusBadgeCss, statusForHeaderPill } from "./status-badge.tsx";
import { Button } from "./ui/button.tsx";
import { Card } from "./ui/card.tsx";
import { cn } from "./ui/utils.ts";
import { ChevronDown, ChevronRight, CircleAlert, Clock, GitPullRequest, MessageSquare, PackageCheck, Terminal } from "lucide-react";
import type { Lane } from "./lanes.ts";
import { buildProjectNameMap, projectDisplayName, useIdentity } from "./identity.ts";
import { ProjectPins, pinsCss } from "./pins.tsx";
import { PathwaysPart } from "./pathways.tsx";
import { ProjectExpandBody } from "./project-expand.tsx";
import { PoolGrid, type PoolSlots } from "../factory/app.tsx";
import { factoryPageContract } from "../factory/contract.ts";
import { ProjectMoreMenu } from "./project-menu.tsx";
import { WorkstreamRowList, workstreamCss } from "./workstream-lines.tsx";
import {
  isProjectLive,
  motionCss,
  pickAmberBadgeIds,
  pickAmberWorkstreamIds,
  pickFlowWorkstreamIds,
  pickLiveHairlineKeys,
  pickLiveProgressKeys,
  pickLiveProjectDotSlugs,
  pickLiveWorkstreamIds,
  pulseForState,
  useDrawerPresence,
  useFlipOrder,
  useFoldPresence,
  useMotionPausedAttr,
  useProjectSettle,
} from "./motion.ts";

export type DesktopProjectsProps = {
  target?: string;
  threads?: ReadonlyMap<string, string>;
  projects: Projects;
  roster?: Roster | Agents;
  lanes?: ReadonlyMap<string, Lane[]>;
  phone?: boolean;
  twoPane?: boolean;
  selected?: string | null;
  onSelectProject?: (slug: string, opts?: { needsFirst?: boolean }) => void;
  onSelectAsk?: (id: string) => void;
  onTalkProject?: (slug: string) => void;
  onOpenExtra?: (tab: "deferred" | "triaging" | "done") => void;
  scope?: Scope;
  queue: OwnerAsk[];
  reviews: ProjectReview[];
  needs?: NeedsYou;
  deliverables?: Deliverables;
  boardData?: Board;
  boardTasksByProject?: ReadonlyMap<string, BoardTask[]>;
  unfiledByProject?: ReadonlyMap<string, BoardAttachments>;
  boardLoading?: boolean;
  reveal?: boolean;
  now: number;
  cos: string;
  after: () => void;
  openProject: (p: string | null, how?: "push" | "replace") => void;
  openCard?: (selector: string) => void;
  expandOnOpen?: string | null;
  onClearDetail?: () => void;
  onClearTarget?: () => void;
  onTarget?: (id: string | null, how?: "push" | "replace") => void;
  picked: string | null;
  onPick: (p: string | null, how?: "push" | "replace") => void;
  needsProject?: string | null;
  onNeedsProject?: (slug: string | null) => void;
  initialFilter?: NeedsFilter;
  initialOpenGroups?: readonly string[];
  poolInitial?: { slots: PoolSlots; takenAt: number };
};

const TONE_VARS = `
[data-desktop-projects] {
  --p-done: ${css(KIND_TONES.done)};
  --p-lead: ${css(ROLE_TONES.lead)};
  --p-asked: ${css(KIND_TONES.asked)};
  --p-merge: ${css(KIND_TONES.merge)};
  --p-alarm: ${css(KIND_TONES.alarm)};
  --p-cos: ${css(ROLE_TONES.cos)};
  --p-surface: color-mix(in srgb, var(--foreground) 3.5%, var(--background));
  --p-subtle: color-mix(in srgb, var(--muted-foreground) 72%, var(--background));
}
`;

export const RAIL_WIDTH_VAR = "--p-rail-w";

export const desktopCss = TONE_VARS + `
@property ${RAIL_WIDTH_VAR} {
  syntax: "<length>";
  inherits: false;
  initial-value: ${PROJECTS_RAIL_DEFAULT}px;
}
[data-desktop-projects] {
  container-type: inline-size;
  position: relative;
  min-width: 0;
  color: var(--foreground);
  ${RAIL_WIDTH_VAR}: ${PROJECTS_RAIL_DEFAULT}px;
}
[data-orch] .orch-pane__scroll[data-flush] > div {
  padding: 0;
}
[data-desktop-projects][data-wide] {
  display: grid;
  grid-template-columns: minmax(0, 1fr) ${PROJECTS_HANDLE_WIDTH}px clamp(${PROJECTS_RAIL_MIN}px, var(${RAIL_WIDTH_VAR}, ${PROJECTS_RAIL_DEFAULT}px), calc(100% - ${PROJECTS_MAIN_MIN + PROJECTS_HANDLE_WIDTH}px));
  grid-template-rows: minmax(0, 1fr);
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}
[data-desktop-projects][data-wide] > .p-layout {
  display: contents;
}
[data-desktop-projects][data-wide] .p-stack-needs > .p-rail-pad {
  padding-bottom: 0;
}
[data-desktop-projects][data-wide] .p-stack-activity > .p-rail-pad {
  padding-top: 16px;
}
[data-desktop-projects][data-wide] .p-rail-handle {
  grid-column: 2;
  grid-row: 1;
  align-self: stretch;
  position: relative;
  width: ${PROJECTS_HANDLE_WIDTH}px;
  z-index: 25;
  cursor: col-resize;
  touch-action: none;
  user-select: none;
  outline: none;
  background: var(--background);
}
[data-desktop-projects][data-wide] .p-rail-handle::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  right: 0;
  width: 1px;
  background: var(--border);
  transition: background-color 100ms, width 100ms;
}
[data-desktop-projects][data-wide] .p-rail-handle:hover::after,
[data-desktop-projects][data-wide] .p-rail-handle:focus-visible::after,
[data-desktop-projects][data-wide] .p-rail-handle[data-resizing]::after {
  width: 2px;
  background: var(--ring);
}
[data-desktop-projects][data-wide] .p-col-main {
  grid-column: 1;
  grid-row: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  contain: layout style;
}
[data-desktop-projects][data-wide] .p-col-rail {
  grid-column: 3;
  grid-row: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--sidebar);
  contain: layout style;
}
[data-desktop-projects][data-wide] .p-col-rail[inert] {
  visibility: hidden;
}
[data-desktop-projects] .p-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
}
[data-desktop-projects]:not([data-wide]) {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
[data-desktop-projects]:not([data-wide]) > .p-layout {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}
[data-desktop-projects][data-in-two-pane] {
  flex: none;
  overflow: visible;
}
[data-desktop-projects][data-in-two-pane] > .p-layout {
  flex: none;
  overflow: visible;
}
[data-desktop-projects]:not([data-wide]) .p-col-rail,
[data-desktop-projects]:not([data-wide]) .p-rail-flow {
  display: contents;
}
[data-desktop-projects]:not([data-wide]) .p-stack-needs {
  order: 1;
  border-bottom: 1px solid var(--border);
  background: var(--sidebar);
}
[data-desktop-projects]:not([data-wide]) .p-col-main {
  order: 2;
  min-width: 0;
}
[data-desktop-projects]:not([data-wide]) .p-stack-activity {
  order: 3;
  border-top: 1px solid var(--border);
  background: var(--sidebar);
}
[data-desktop-projects] .p-main-pad {
  padding: 14px 20px 24px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
[data-desktop-projects] .p-top-bar {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 12px;
  padding-bottom: 2px;
}
[data-desktop-projects] .p-top-bar h1 {
  margin: 0;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--foreground);
}
[data-desktop-projects] .p-top-sub {
  font-size: 12px;
  line-height: 16px;
  color: var(--p-subtle);
  font-variant-numeric: tabular-nums;
}
[data-desktop-projects] .p-card {
  position: relative;
  background: color-mix(in srgb, var(--orch-project-accent, var(--p-surface)) 4%, var(--p-surface));
  border-color: var(--border);
  border-radius: 10px;
  padding: 12px 14px 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  cursor: pointer;
}
[data-desktop-projects] .p-card[data-expanded="true"] {
  cursor: default;
}
[data-desktop-projects] .p-card[data-selected="true"] {
  background: var(--secondary);
}
[data-desktop-projects] .p-expand-stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
[data-desktop-projects] .p-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  min-width: 0;
}
[data-desktop-projects] .p-head-pills {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-left: auto;
  max-width: 100%;
}
[data-desktop-projects] .p-needs-pill {
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  background: color-mix(in srgb, var(--sb-needs-you) 12%, transparent);
  color: var(--sb-needs-you);
}
[data-desktop-projects] .p-needs-pill:hover {
  background: color-mix(in srgb, var(--sb-needs-you) 20%, transparent);
  color: var(--sb-needs-you);
}
[data-desktop-projects] .p-needs-pill[aria-expanded="true"] .p-needs-chev {
  transform: rotate(180deg);
}
[data-desktop-projects] .p-needs-chev {
  transition: transform var(--motion-chevron, 200ms) var(--motion-ease, cubic-bezier(.2, 0, 0, 1));
}
[data-desktop-projects] .move-face {
  position: relative;
  width: 30px;
  height: 30px;
  border-radius: 7px;
  flex: none;
  display: grid;
  place-items: center;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--foreground);
  background: color-mix(in srgb, var(--orch-project-accent) 20%, transparent);
}
[data-desktop-projects] .move-face > img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  border-radius: 6px;
  image-rendering: pixelated;
}
[data-desktop-projects] .move-face > img + img {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  border: 1.5px solid var(--background);
  background: var(--background);
}
[data-desktop-projects] .p-dot {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 9px;
  height: 9px;
  border-radius: 999px;
  border: 2px solid var(--background);
}
[data-desktop-projects] .p-dot[data-tone="ok"] { background: var(--sb-running); }
[data-desktop-projects] .p-dot[data-tone="warn"] { background: var(--sb-needs-you); }
[data-desktop-projects] .p-dot[data-tone="bad"] { background: var(--sb-blocked); }
:where([data-desktop-projects] .p-title-wrap) { min-width: min(100%, 160px); }
[data-desktop-projects] .p-title-wrap {
  flex: 1 1 180px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
}
[data-desktop-projects] .p-slug-btn {
  height: auto;
  min-height: 20px;
  max-width: 100%;
  padding: 0;
  gap: 4px;
  font-size: 13px;
  line-height: 20px;
  font-weight: 600;
  color: var(--orch-project-accent, var(--foreground));
  justify-content: flex-start;
  white-space: normal;
  text-align: start;
  overflow-wrap: anywhere;
}
[data-desktop-projects] .p-slug-btn:hover {
  background: transparent;
  text-decoration: underline;
}
[data-desktop-projects] .p-persona-tag {
  font-size: 12px;
  font-weight: 500;
  color: var(--muted-foreground);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-desktop-projects] .p-threads {
  font-size: 12px;
  line-height: 16px;
  color: var(--p-subtle);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
[data-desktop-projects] .p-pill {
  flex: none;
}
[data-desktop-projects] .p-status {
  font-size: 13px;
  line-height: 18px;
  color: var(--muted-foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
[data-desktop-projects] .p-callout {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  width: 100%;
  height: 34px;
  padding: 0 4px;
  text-align: start;
  font-size: 13px;
  font-weight: 400;
  min-width: 0;
}
[data-desktop-projects] .p-callout[data-tone="bad"] {
  color: var(--p-alarm);
}
[data-desktop-projects] .p-callout .c-t {
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
[data-desktop-projects] .p-callout .c-d {
  color: var(--muted-foreground);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-left: auto;
  flex-shrink: 1;
}
[data-desktop-projects] .p-foot {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 12px;
  padding-top: 2px;
  font-size: 12px;
  color: var(--p-subtle);
  min-width: 0;
}
[data-desktop-projects] .p-fitem {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  font-size: 12px;
  color: var(--p-subtle);
}
[data-desktop-projects] .p-flink {
  height: auto;
  min-height: 20px;
  padding: 0;
  gap: 4px;
  font-size: 12px;
  font-weight: 400;
  color: var(--p-subtle);
}
[data-desktop-projects] .p-flink:hover {
  background: transparent;
  color: var(--foreground);
  text-decoration: underline;
}
[data-desktop-projects] .p-talk {
  margin-left: auto;
  color: var(--foreground);
  border: 1px solid var(--border);
  background: var(--secondary);
}
[data-desktop-projects] .p-talk-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--p-asked);
  flex: none;
}
[data-desktop-projects] .p-off-clock {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 4px 0;
  border-top: 1px solid var(--border);
  font-size: 12px;
  color: var(--p-subtle);
}
[data-desktop-projects] .p-off-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 12px;
}
[data-desktop-projects] .p-off-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
@container (max-width: 440px) {
  [data-desktop-projects] .p-main-pad { padding: 12px 12px 24px; }
  [data-desktop-projects] .p-card { padding: 10px 12px 8px; gap: 6px; }
  [data-desktop-projects] .p-expand-stack { gap: 6px; }
  [data-desktop-projects] .p-title-wrap { flex: 1 1 160px; gap: 3px 6px; }
  [data-desktop-projects] [data-stage-track] { gap: 4px; }
  [data-desktop-projects] [data-stage-track] .st-meta { gap: 3px; font-size: 12px; }
  [data-desktop-projects] .p-callout { height: auto; min-height: 36px; padding: 6px 10px; flex-wrap: wrap; row-gap: 2px; }
  [data-desktop-projects] .p-callout .c-t { white-space: normal; overflow-wrap: anywhere; }
  [data-desktop-projects] .p-callout .c-d { margin-left: 0; max-width: 100%; }
}
@media (pointer: coarse) {
  [data-desktop-projects] .p-main-pad { padding: 12px 12px 24px; }
  [data-desktop-projects] .p-callout { min-height: 44px; height: auto; padding: 8px 4px; flex-wrap: wrap; row-gap: 2px; }
  [data-desktop-projects] .p-callout .c-t { white-space: normal; overflow-wrap: anywhere; }
  [data-desktop-projects] .p-callout .c-d { margin-left: 0; max-width: 100%; }
  [data-desktop-projects] .p-slug-btn { min-height: 44px; margin-block: -10px; padding-block: 10px; }
  [data-desktop-projects] .p-flink { min-height: 44px; min-width: 44px; }
  [data-desktop-projects] .p-off-chips [data-slot="button"] { min-height: 44px; }
  [data-desktop-projects] .p-top-bar [data-slot="button"] { min-height: 44px; }
}
[data-desktop-projects] .p-cards-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
`;

export function ProjectAvatar({
  slug,
  face,
  color,
  dotTone,
  hairlineLive,
  live = false,
}: {
  slug: string;
  face: SidebarFace | null;
  color: string;
  hairlineLive?: boolean;
  dotTone?: "ok" | "warn" | "bad";
  live?: boolean;
}) {
  const srcId = face ? (face.kind === "mon" ? monSprite(face.mon, true, face.shiny) : face.image) : null;
  const [failed, setFailed] = useState<string | null>(null);
  const showImg = face !== null && srcId !== null && failed !== srcId;
  return (
    <span className="move-face" data-face="" style={{ [ACCENT_VAR]: color } as CSSProperties} aria-hidden="true">
      {showImg ? (
        face.kind === "mon" ? (
          <img src={monSprite(face.mon, true, face.shiny)} alt="" width={30} height={30} draggable={false} referrerPolicy="no-referrer" onError={() => setFailed(srcId)} />
        ) : (
          <>
            <img src={face.image} alt="" width={30} height={30} draggable={false} referrerPolicy="no-referrer" onError={() => setFailed(srcId)} />
            {face.partner ? (
              <img src={monSprite(face.partner, true, face.shiny)} alt="" width={16} height={16} draggable={false} referrerPolicy="no-referrer" />
            ) : null}
          </>
        )
      ) : (
        projectInitials(slug)
      )}
      {hairlineLive !== undefined ? <HairlineLoader tone="build" loop live={hairlineLive} /> : null}
      {dotTone && !(showImg && face?.kind === "person" && face.partner) ? (
        <span className="p-dot" data-tone={dotTone} data-pulse={live ? "live" : undefined} aria-hidden="true" />
      ) : null}
    </span>
  );
}

function ProjectCard({
  orderHandle,
  poolSlots,
  project,
  items,
  lead,
  lanes,
  roster,
  needs,
  scopeOpenedAt,
  scopeTaskNames,
  deliverables,
  boardData,
  tasks,
  unfiled,
  boardLoading = false,
  workstreams,
  liveWorkstreamIds,
  flowWorkstreamIds,
  amberWorkstreamIds,
  dotLive = false,
  pulseNeeds = false,
  liveStages,
  liveBarKeys,
  hairlineLive = false,
  now,
  cos,
  expanded,
  needsFirst,
  selected = false,
  inTwoPane = false,
  phone,
  busy,
  onToggleExpand,
  onToggleNeeds,
  onCollapse,
  onTalk,
  onCallout,
  onInspectItem,
  after,
}: {
  orderHandle?: React.ReactNode;
  project: Project;
  poolSlots?: PoolSlots;
  items: OwnerItem[];
  lead: Roster[number] | undefined;
  lanes?: readonly Lane[];
  roster?: Roster | Agents;
  needs?: NeedsYou;
  scopeOpenedAt?: ReadonlyMap<string, number>;
  scopeTaskNames?: ReadonlyMap<string, string>;
  deliverables?: Deliverables;
  boardData?: Board;
  tasks?: BoardTask[];
  unfiled?: BoardAttachments;
  boardLoading?: boolean;
  workstreams: readonly Workstream[];
  liveWorkstreamIds?: ReadonlySet<string>;
  flowWorkstreamIds?: ReadonlySet<string>;
  amberWorkstreamIds?: ReadonlySet<string>;
  dotLive?: boolean;
  pulseNeeds?: boolean;
  liveStages?: ReadonlySet<WorkstreamStage>;
  liveBarKeys?: ReadonlySet<string>;
  hairlineLive?: boolean;
  now: number;
  cos: string;
  expanded: boolean;
  needsFirst: boolean;
  selected?: boolean;
  inTwoPane?: boolean;
  phone: boolean;
  busy: boolean;
  onToggleExpand: (slug: string) => void;
  onToggleNeeds: (slug: string) => void;
  onCollapse: (slug: string) => void;
  onTalk: (slug: string) => void;
  onCallout: (slug: string, itemId?: string) => void;
  onInspectItem: (itemId: string) => void;
  after: () => void;
}) {
  const nav = useBbNavigate();
  const identity = useIdentity();
  const [pinning, setPinning] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const expandFoldRef = useRef<HTMLDivElement>(null);
  const expandFold = useFoldPresence(expanded, expandFoldRef, { phone });
  useEffect(() => {
    if (!expanded) setPinning(false);
  }, [expanded]);
  const face = lead ? sidebarFace(lead) : null;
  const color = sectionColor(project.slug, lead?.monType ?? project.monType);
  const ownerCount = items.filter(needsOwner).length;
  const dotTone = projectMotionDot(project, items, tasks);
  const foldedIds = new Set(workstreams.map((w) => w.itemId).filter((id): id is string => !!id));
  const remainingItems = items.filter((i) => !foldedIds.has(i.id));
  const hasPrLine = workstreams.some((w) => w.pr !== null);
  const pill = projectFlagPill(project, remainingItems, { skipPr: hasPrLine });
  const callout = projectCallout(project, remainingItems, now, tasks);
  const stepsText = projectStepsFreshness(project, now);
  const pr = hasPrLine ? null : ((project.prs ?? []).find((x) => x.state === "open") ?? project.prs?.[0] ?? null);
  const review = items.find((i): i is Extract<OwnerItem, { kind: "review" }> => i.kind === "review");
  const personaLabel = lead?.persona ? lead.persona.name : lead?.monType ? lead.monType[0]!.toUpperCase() + lead.monType.slice(1) : null;
  const actionFirst = remainingItems[0]?.kind === "action" && (remainingItems[0].action.action?.kind === "command" || remainingItems[0].action.action?.kind === "interactive");
  const stageCounts = useMemo(() => summarizeStages(workstreams), [workstreams]);
  const builderLine = projectBuilderLine(project);
  const projectDeliverables = useMemo(
    () => (deliverables ?? []).filter((d) => d.project === project.slug && d.state !== "withdrawn"),
    [deliverables, project.slug],
  );
  const settle = useProjectSettle(
    {
      slug: project.slug,
      pill: pill?.label ?? null,
      pr: pr ? { url: pr.url, state: pr.state } : null,
      prs: project.prs ?? [],
      deliverables: projectDeliverables,
      steps: project.status?.steps ?? [],
      workstreams,
    },
    cardRef,
    { phone },
  );

  const onCardClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    if (!e.currentTarget.contains(t) || t.closest("button, a, input, textarea, select, [data-project-expand], [data-book], [data-detail-view], [role='menu'], [role='dialog']")) return;
    onToggleExpand(project.slug);
  };
  const onCardKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!expanded || e.key !== "Escape" || e.defaultPrevented) return;
    const t = e.target as HTMLElement;
    if (t.closest("input, textarea, select, [role='dialog']")) return;
    e.preventDefault();
    e.stopPropagation();
    onCollapse(project.slug);
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-expand-toggle="${CSS.escape(project.slug)}"]`)?.focus();
  };

  return (
    <Card
      ref={cardRef}
      style={{ [ACCENT_VAR]: color } as CSSProperties}
      data-reorder-row={orderHandle ? "" : undefined}
      className="p-card gap-2 shadow-none"
      data-project-item={project.slug}
      data-move-row={project.slug}
      data-expanded={expanded ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      data-owner-row={ownerCount > 0 ? project.slug : undefined}
      data-settle={settle.card ? "row" : undefined}
      onClick={onCardClick}
      onKeyDown={onCardKeyDown}
    >
      <div className="p-head">
        {orderHandle}
        <ProjectAvatar hairlineLive={hairlineLive} slug={project.slug} face={face} color={color} dotTone={dotTone} live={dotLive} />
        <div className="p-title-wrap">
          <Button
            type="button"
            variant="ghost"
            className="p-slug-btn"
            aria-expanded={inTwoPane ? undefined : expanded}
            aria-current={selected ? "true" : undefined}
            data-expand-toggle={project.slug}
            onClick={() => onToggleExpand(project.slug)}
          >
            <ChevronRight
              className="size-3.5 shrink-0 text-muted-foreground"
              data-fold-chevron=""
              data-open={expanded ? "true" : "false"}
              aria-hidden
            />
            <span>{projectDisplayName(project, identity.projectNames)}</span>
          </Button>
          {personaLabel ? (
            <span className="p-persona-tag" title={personaLabel}>
              {personaLabel}
            </span>
          ) : null}
          <span className="p-threads">{builderLine}</span>
        </div>
        <div className="p-head-pills">
          {ownerCount > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="p-needs-pill"
              data-project-needs-pill={project.slug}
              data-pulse={pulseNeeds ? "amber" : undefined}
              aria-expanded={inTwoPane ? undefined : expanded && needsFirst}
              onClick={() => onToggleNeeds(project.slug)}
            >
              <span>
                {ownerCount} {ownerCount === 1 ? "needs" : "need"} you
              </span>
              <ChevronDown className="p-needs-chev size-3.5 shrink-0" data-fold-chevron="down" data-open={expanded && needsFirst ? "true" : "false"} aria-hidden />
            </Button>
          ) : null}
          {!expanded && items.length > ownerCount ? (
            <Button type="button" variant="ghost" size="xs" onClick={() => onToggleNeeds(project.slug)}>Lead to reply</Button>
          ) : null}
          {project.mode === "scoping" ? (
            <StatusBadge status="scoping" className="p-pill" data-project-scoping={project.slug}>
              Scoping
            </StatusBadge>
          ) : null}
          {pill && !(project.mode === "scoping" && pill.label.toLowerCase() === "scoping") ? (
            (() => {
              const pillStatus = statusForHeaderPill(pill.label, pill.tone);
              return (
                <StatusBadge
                  status={pillStatus}
                  className="p-pill"
                  data-tone={pill.tone}
                  data-pulse={pulseNeeds && pulseForState(pillStatus) === "amber" ? "amber" : undefined}
                  data-settle={settle.pill ? "badge" : undefined}
                >
                  {pill.label}
                </StatusBadge>
              );
            })()
          ) : null}
          {expanded ? (
            <ProjectMoreMenu project={project} busy={busy} refetchAll={after} now={now} narrow={phone} onPin={() => setPinning(true)} />
          ) : null}
        </div>
      </div>

      {!expandFold.mounted ? <div className="p-status">{projectStatusLine(project)}</div> : null}

      <StageTrack counts={stageCounts} liveStages={liveStages} settledStages={settle.stages} />

      {!expandFold.mounted ? (
        <WorkstreamRowList
          slug={project.slug}
          workstreams={workstreams}
          limit={3}
          liveIds={liveWorkstreamIds}
          flowIds={flowWorkstreamIds}
          amberIds={amberWorkstreamIds}
          liveBarKeys={liveBarKeys}
          phone={phone}
          onInspectItem={onInspectItem}
        />
      ) : null}

      {!expandFold.mounted && callout ? (
        <Button
          type="button"
          variant="ghost"
          className="p-callout"
          data-callout={project.slug}
          data-tone={callout.tone}
          onClick={() => onCallout(project.slug, callout.itemId)}
        >
          {callout.tone === "bad" ? (
            <CircleAlert className="size-3.5 shrink-0" aria-hidden />
          ) : actionFirst ? (
            <Terminal className="size-3.5 shrink-0" aria-hidden />
          ) : null}
          <span className="c-t">{callout.title}</span>
          {callout.detail ? <span className="c-d">{callout.detail}</span> : null}
        </Button>
      ) : null}

      {!expandFold.mounted ? (
        <div className="p-foot">
          {pr ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="p-flink"
              data-settle={settle.pr ? "badge" : undefined}
              onClick={() => openInBb(nav, { url: pr.url })}
            >
              <GitPullRequest className="size-3.5 shrink-0" aria-hidden />
              #{pr.number}
              {pr.state === "merged" ? " merged" : ""}
            </Button>
          ) : null}
          {review ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="p-flink"
              onClick={() => onCallout(project.slug, review.id)}
            >
              <PackageCheck className="size-3.5 shrink-0" aria-hidden />
              Proof ready
            </Button>
          ) : null}
          {stepsText ? (
            <span className="p-fitem">
              <Clock className="size-3 shrink-0" aria-hidden />
              {stepsText}
            </span>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="xs"
            className="p-talk"
            data-talk={project.slug}
            onClick={() => onTalk(project.slug)}
          >
            <MessageSquare className="size-3.5 shrink-0" aria-hidden />
            Talk to lead
            {project.direct?.unread ? (
              <span className="p-talk-dot" data-talk-unread={project.slug} aria-label="New reply" />
            ) : null}
          </Button>
        </div>
      ) : (
        <div ref={expandFoldRef} className="orch-fold-grid" data-fold-state={expandFold.phase}>
          <div className="orch-fold-inner">
            <div className="p-expand-stack">
              <ProjectPins slug={project.slug} now={now} busy={busy} pinning={pinning} setPinning={setPinning} />
              <ProjectExpandBody
                poolSlots={poolSlots}
                project={project}
                items={items}
                lanes={lanes}
                roster={roster}
                needs={needs}
                deliverables={deliverables}
                boardData={boardData}
                boardTasks={tasks}
                unfiled={unfiled}
                boardLoading={boardLoading}
                workstreams={workstreams}
                scopeOpenedAt={scopeOpenedAt}
                scopeTaskNames={scopeTaskNames}
                liveWorkstreamIds={liveWorkstreamIds}
                flowWorkstreamIds={flowWorkstreamIds}
                amberWorkstreamIds={amberWorkstreamIds}
                liveBarKeys={liveBarKeys}
                now={now}
                cos={cos}
                phone={phone}
                inlineAsks
                needsFirst={needsFirst}
                onTalk={onTalk}
                onInspectItem={onInspectItem}
                after={after}
              />
              <PathwaysPart slug={project.slug} narrow={phone} bar />
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}

export function OffClockBar({
  offClock,
  roster,
  cos,
  busy,
  onAction,
  onOpenCommand,
}: {
  offClock: Project[];
  roster?: Roster;
  cos: string;
  busy: boolean;
  onAction: (action: OffClockAction) => void;
  onOpenCommand?: () => void;
}) {
  const offIdentity = useIdentity();
  const heldCount = offClock.filter((p) => p.heldAt != null && p.archivedAt == null).length;
  const archivedCount = offClock.filter((p) => p.archivedAt != null).length;
  const actions = offClockActions(offClock);
  const liveCount = roster?.filter((a) => !["archived", "stopped"].includes(a.status)).length ?? 0;
  const standingText = liveCount > 0 ? ` · Standing: ${cos}, Steward (${liveCount} live)` : "";

  return (
    <div className="p-off-clock" data-off-clock="">
      <div className="p-off-head">
        <span>
          Off the clock ({heldCount} on hold · {archivedCount} archived)
          {standingText}
        </span>
        {onOpenCommand ? (
          <Button type="button" variant="ghost" size="xs" className="p-flink" onClick={onOpenCommand}>
            Wake or message a lead
          </Button>
        ) : (
          <span>Wake or message a lead with ⌘K</span>
        )}
      </div>
      {actions.length > 0 ? (
        <div className="p-off-chips">
          {actions.map((a) => (
            <Button
              key={a.slug}
              type="button"
              variant="outline"
              size="xs"
              className="h-auto max-w-full shrink py-1 text-start whitespace-normal [overflow-wrap:anywhere]"
              disabled={busy}
              data-off-action={`${a.kind}:${a.slug}`}
              onClick={() => onAction(a)}
            >
              {a.label} · {projectDisplayName(a.name ?? a.slug, offIdentity.projectNames)}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function filterVisibleProps(live: DesktopProjectsProps): DesktopProjectsProps {
  if (gone.size === 0) return live;
  const queue = live.queue.filter((item) => {
    if (item.kind === "card") {
      const h = gone.get(`${item.card.id}@${item.card.rev}`);
      return !h || (h !== "both" && h !== "cards");
    }
    if (item.kind === "interaction") return !gone.has(`${ixKey(item.prompt)}@0`);
    if (item.kind === "action") return !gone.has(`${item.action.id}@${item.action.rev}`);
    return true;
  });
  const reviews = live.reviews.filter((r) => !gone.has(`${r.proof.id}@${r.proof.rev}`));
  const needs = live.needs?.actions
    ? { ...live.needs, actions: live.needs.actions.filter((a) => !gone.has(`${a.id}@${a.rev}`)) }
    : live.needs;
  const scope = live.scope
    ? {
        ...live.scope,
        projects: live.scope.projects.map((p) => ({
          ...p,
          cards: p.cards.filter((c) => {
            const h = gone.get(`${c.id}@${c.rev}`);
            return !h || (h !== "both" && h !== "cards");
          }),
        })),
      }
    : live.scope;
  const deliverables = live.deliverables
    ? live.deliverables.filter((d) => !(d.scope && d.state === "review" && gone.has(`${d.id}@${d.rev}`)))
    : live.deliverables;
  return { ...live, queue, reviews, needs, scope, deliverables };
}


function PoolSection({ slots, takenAt, selected, onSelect }: { slots: PoolSlots; takenAt: number; selected: number | null; onSelect: (slot: number | null) => void }) {
  return (
    <details open className="mb-3 rounded-lg border border-border px-3 py-2" data-projects-pool>
      <summary className="cursor-pointer text-sm font-medium">Worktree pool</summary>
      <div className="pt-2">
        <PoolGrid slots={slots} takenAt={takenAt} selected={selected} onSelect={onSelect} />
      </div>
    </details>
  );
}

function usePoolData(initial?: { slots: PoolSlots; takenAt: number }) {
  const rpc = useRpc<typeof factoryPageContract>();
  const [slots, setSlots] = useState<PoolSlots | null>(initial?.slots ?? null);
  const [takenAt, setTakenAt] = useState(initial?.takenAt ?? 0);
  const [refreshMinutes, setRefreshMinutes] = useState(5);
  const load = useCallback(() => {
    if (initial) return;
    if (typeof rpc.call !== "function") return;
    rpc.call("fx.snapshot", { hostId: null }).then((snapshot) => {
      if (snapshot.pool.ok) { setSlots(snapshot.pool.data.slots); setTakenAt(snapshot.takenAt); }
      setRefreshMinutes(snapshot.refreshMinutes);
    }, (e: unknown) => console.warn(`factory pool: ${e instanceof Error ? e.message : String(e)}`));
  }, [rpc, initial]);
  useEffect(() => {
    load();
    const tick = () => { if (!document.hidden) load(); };
    const timer = setInterval(tick, refreshMinutes * 60_000);
    const onVisible = () => { if (document.visibilityState === "visible") load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, refreshMinutes]);
  return slots ? { slots, takenAt } : null;
}

export function DesktopProjects(live: DesktopProjectsProps) {
  useGate();
  const root = useRef<HTMLDivElement>(null);
  const cardsListRef = useRef<HTMLDivElement>(null);
  useMotionPausedAttr(root);
  const [measuredWidth, setMeasureEl] = useElementWidth();
  const setRoot = useCallback((el: HTMLDivElement | null) => {
    root.current = el;
    setMeasureEl(el);
  }, [setMeasureEl]);
  const arming = useArming(root);
  // Freeze the already-filtered snapshot while pointer or write lock holds, so a mid-hold refetch never resurrects a row.
  const frozen = gate.pointerDown || gate.lock !== null;
  const liveFiltered = filterVisibleProps(live);
  const drawn = useRef(liveFiltered);
  const props = frozen ? drawn.current : liveFiltered;
  useLayoutEffect(() => {
    drawn.current = props;
  });

  const nav = useBbNavigate();
  const poolData = usePoolData(live.poolInitial);
  const [poolSelected, setPoolSelected] = useState<number | null>(null);
  const touch = useCoarsePhone();
  const phone = live.phone ?? touch;
  const inTwoPane = !!live.twoPane;
  const wide = !phone && !inTwoPane && isWideRail(measuredWidth);
  const [railState, setRailState] = useState<RailState>(() => loadRailState());
  const railStateRef = useRef<RailState>(railState);
  railStateRef.current = railState;
  const handleRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number; maxWidth: number; pending: number; moved: boolean; raf: number } | null>(null);

  const applyRailState = useCallback((next: RailState, save: boolean) => {
    railStateRef.current = next;
    setRailState(next);
    root.current?.style.setProperty(RAIL_WIDTH_VAR, `${next.width}px`);
    const containerW = root.current?.clientWidth ?? 0;
    handleRef.current?.setAttribute("aria-valuenow", String(clampRailWidth(next.width, containerW)));
    if (save) saveRailState(next);
  }, []);

  const commitRailWidth = useCallback((nextWidth: number, save: boolean) => {
    const containerW = root.current?.clientWidth ?? 0;
    applyRailState(setRailWidth(railStateRef.current, nextWidth, containerW), save);
  }, [applyRailState]);

  const toggleRailWide = useCallback(() => {
    const containerW = root.current?.clientWidth ?? measuredWidth;
    const next = toggleRailWidth(railStateRef.current, containerW);
    if (next.width === railStateRef.current.width && next.restore === railStateRef.current.restore) return;
    applyRailState(next, true);
  }, [applyRailState, measuredWidth]);

  const finishDrag = useCallback(() => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    if (d.raf) cancelAnimationFrame(d.raf);
    handleRef.current?.removeAttribute("data-resizing");
    if (d.moved && d.pending !== d.startWidth) {
      commitRailWidth(d.pending, true);
    } else {
      root.current?.style.setProperty(RAIL_WIDTH_VAR, `${railStateRef.current.width}px`);
    }
  }, [commitRailWidth]);

  useEffect(() => {
    if (!wide) finishDrag();
  }, [wide, finishDrag]);

  useEffect(() => {
    window.addEventListener("blur", finishDrag);
    return () => {
      window.removeEventListener("blur", finishDrag);
      finishDrag();
    };
  }, [finishDrag]);

  const onHandlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const containerW = root.current?.clientWidth ?? measuredWidth;
    const maxWidth = projectsRailMax(containerW);
    if (maxWidth === null) return;
    const startWidth = clampRailWidth(railStateRef.current.width, containerW);
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth, maxWidth, pending: startWidth, moved: false, raf: 0 };
    e.currentTarget.setAttribute("data-resizing", "");
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onHandlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const next = Math.round(Math.min(d.maxWidth, Math.max(PROJECTS_RAIL_MIN, d.startWidth + (d.startX - e.clientX))));
    if (next === d.pending) return;
    d.pending = next;
    d.moved = true;
    if (!d.raf) {
      d.raf = requestAnimationFrame(() => {
        d.raf = 0;
        root.current?.style.setProperty(RAIL_WIDTH_VAR, `${d.pending}px`);
      });
    }
  };

  const endHandleDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    finishDrag();
  };

  const onHandleDoubleClick = () => {
    toggleRailWide();
  };

  const onHandleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const containerW = root.current?.clientWidth ?? measuredWidth;
    const cur = clampRailWidth(railStateRef.current.width, containerW);
    const next = stepRailWidth(cur, e.key, containerW);
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    commitRailWidth(next, true);
  };

  usePaneFits(!inTwoPane);
  useLayoutEffect(() => {
    if (inTwoPane) return;
    const scroller = root.current?.closest<HTMLElement>(".orch-pane__scroll");
    if (!scroller) return;
    scroller.setAttribute("data-flush", "");
    return () => scroller.removeAttribute("data-flush");
  }, [inTwoPane]);

  useViewKeys((action, row) => {
    if (action.t !== "open" || !row) return false;
    const thread =
      row.dataset.thread ??
      row.querySelector<HTMLElement>("[data-thread]")?.dataset.thread ??
      props.threads?.get(row.querySelector<HTMLElement>("[data-asker]")?.dataset.asker ?? row.dataset.asker ?? "");
    if (thread) nav.toThread(thread);
    else say("No thread to open for this ask");
    return true;
  });

  useEffect(() => {
    if (frozen) return;
    const n = live.needs;
    if (!n) return;
    pruneGone(
      new Set([
        ...n.cards.map((c) => `${c.id}@${c.rev}`),
        ...n.interactions.map((i) => `${ixKey(i)}@0`),
        ...(n.actions ?? []).filter((a) => a.state !== "done" && a.state !== "withdrawn").map((a) => `${a.id}@${a.rev}`),
        ...live.reviews.map((r) => `${r.proof.id}@${r.proof.rev}`),
        ...(live.scope?.projects ?? []).flatMap((p) => p.cards.map((c) => `${c.id}@${c.rev}`)),
        ...scopeReviews(live.deliverables).map((r) => `${r.proof.id}@${r.proof.rev}`),
      ]),
      new Set(n.deferred.map((c) => `${c.id}@${c.rev}`)),
    );
  }, [frozen, live.needs, live.reviews, live.scope, live.deliverables]);

  const busy = gate.lock !== null;
  const cardsBusy = useDeferredValue(busy);
  const { itemsByAge, scopeItems, scopeCardIds, scopeTaskNames, scopeOpenedAtByProject, projectItemsByProject, scoping, active, offClock } = useMemo(() => {
    const delegated: OwnerAsk[] = (props.needs?.actions ?? [])
      .filter((a) => a.state === "agent")
      .map((action) => ({ kind: "action", action, project: action.project, at: action.updated, title: action.title, id: action.id }));
    const itemsByAge: OwnerItem[] = [...props.queue, ...props.reviews, ...delegated].sort((a, b) => a.at - b.at);
    const sc = scopeCardItems(props.scope);
    const scRevs = scopeReviews(props.deliverables);
    const scopeItems: OwnerItem[] = [...sc.all, ...scRevs];
    const scopeOpenedAtByProject = new Map<string, Map<string, number>>();
    for (const sp of props.scope?.projects ?? []) {
      const m = new Map<string, number>();
      for (const t of sp.tasks ?? []) {
        if (t.openedAt != null) m.set(t.id, t.openedAt);
      }
      if (m.size > 0) scopeOpenedAtByProject.set(sp.slug, m);
    }
    const projectItemsByProject = new Map<string, OwnerItem[]>();
    const pushItem = (item: OwnerItem) => {
      if (!item.project) return;
      const list = projectItemsByProject.get(item.project) ?? [];
      list.push(item);
      projectItemsByProject.set(item.project, list);
    };
    for (const item of itemsByAge) pushItem(item);
    for (const item of scopeItems) pushItem(item);
    return {
      itemsByAge,
      scopeItems,
      scopeCardIds: sc.cardIds,
      scopeTaskNames: sc.taskNames,
      scopeOpenedAtByProject,
      projectItemsByProject,
      ...partitionProjects(props.projects, projectItemsByProject),
    };
  }, [props.needs, props.queue, props.reviews, props.projects, props.scope, props.deliverables]);
  const activeSlugs = useMemo(() => active.map((p) => p.slug), [active]);
  useFlipOrder(cardsListRef, "data-project-item", activeSlugs, { phone });
  const totalNeeds = liveFiltered.queue.length + liveFiltered.reviews.length + scopeItems.filter(needsOwner).length;
  const workstreamsByProject = useMemo(() => {
    const workstreamsByProject = new Map<string, Workstream[]>();
    for (const p of props.projects) {
      workstreamsByProject.set(
        p.slug,
        deriveWorkstreams({
          project: p,
          lanes: props.lanes?.get(p.slug),
          boardTasks: props.boardTasksByProject?.get(p.slug),
          unfiled: props.unfiledByProject?.get(p.slug),
          items: projectItemsByProject.get(p.slug) ?? [],
          scopeOpenedAt: scopeOpenedAtByProject.get(p.slug),
          now: props.now,
        }),
      );
    }
    return workstreamsByProject;
  }, [props.projects, scopeOpenedAtByProject, props.lanes, props.boardTasksByProject, props.unfiledByProject, projectItemsByProject, props.now]);
  const totalLiveWorkstreams = active.reduce((sum, p) => sum + (workstreamsByProject.get(p.slug)?.length ?? 0), 0);
  const motion = useMemo(
    () => deriveAlsoInMotion({ watchers: props.boardData?.watchers }),
    [props.boardData?.watchers],
  );
  const today = useMemo(
    () => deriveToday({ boardData: props.boardData, deliverables: props.deliverables, now: props.now }),
    [props.boardData, props.deliverables, props.now],
  );

  const [cmdOpen, setCmdOpen] = useState(false);
  const [reorderOpen, setReorderOpen] = useState(false);
  const [expandedSlug, setExpandedSlug] = useState<string | null>(() => props.expandOnOpen ?? null);
  const [expandedNeedsFirst, setExpandedNeedsFirst] = useState(false);

  const visibleWorkstreamGroups = useMemo(() => {
    const groups: (readonly Workstream[])[] = active.map((p) => {
      const list = workstreamsByProject.get(p.slug) ?? [];
      return expandedSlug === p.slug ? list : list.slice(0, 3);
    });
    if (expandedSlug && !active.some((p) => p.slug === expandedSlug)) {
      groups.push(workstreamsByProject.get(expandedSlug) ?? []);
    }
    return groups;
  }, [active, workstreamsByProject, expandedSlug]);

  const liveWorkstreamIds = useMemo(
    () => pickLiveWorkstreamIds(visibleWorkstreamGroups, phone),
    [visibleWorkstreamGroups, phone],
  );
  const flowWorkstreamIds = useMemo(
    () => pickFlowWorkstreamIds(visibleWorkstreamGroups, phone),
    [visibleWorkstreamGroups, phone],
  );
  const amberWorkstreamIds = useMemo(
    () => pickAmberWorkstreamIds(visibleWorkstreamGroups, phone),
    [visibleWorkstreamGroups, phone],
  );
  const liveProjectDotSlugs = useMemo(
    () => pickLiveProjectDotSlugs(active, props.roster, phone),
    [active, props.roster, phone],
  );
  const amberNeedsPillSlugs = useMemo(
    () =>
      pickAmberBadgeIds(
        active
          .filter((p) => projectItemsByProject.get(p.slug)?.some(needsOwner))
          .map((p) => {
            const list = projectItemsByProject.get(p.slug)?.filter(needsOwner) ?? [];
            const newest = list.reduce((m, it) => Math.max(m, it.at), 0);
            return { id: p.slug, status: "needs you", priority: list.length, at: newest };
          }),
        phone,
      ),
    [active, projectItemsByProject, phone],
  );

  const { liveHairlineSlugs, liveBarKeys, liveStagesByProject } = useMemo(() => {
    const shownProjects = [...active];
    if (!inTwoPane && expandedSlug && !active.some((p) => p.slug === expandedSlug)) {
      const extra = props.projects.find((p) => p.slug === expandedSlug);
      if (extra) shownProjects.push(extra);
    }
    const runningSlugs: string[] = [];
    const barCandidates: string[] = [];
    for (const p of shownProjects) {
      const ws = workstreamsByProject.get(p.slug) ?? [];
      const running = isProjectRunning(p, ws);
      if (running) runningSlugs.push(p.slug);
      if (!inTwoPane && expandedSlug === p.slug && running) {
        barCandidates.push(`now:${p.slug}`);
      }
      const activeStages = new Set<WorkstreamStage>();
      for (const w of ws) {
        if (w.running || w.condition === "checks running") activeStages.add(w.stage);
      }
      for (const { stage } of STAGE_TRACK_STAGES) {
        if (activeStages.has(stage)) barCandidates.push(`stage:${p.slug}:${stage}`);
      }
      const visibleWs = !inTwoPane && expandedSlug === p.slug ? ws : ws.slice(0, 3);
      for (const w of visibleWs) {
        if (w.running || w.condition === "checks running") barCandidates.push(`ws:${p.slug}:${w.id}`);
      }
    }
    const liveHairlineSlugs = pickLiveHairlineKeys(runningSlugs, phone);
    const liveBarKeys = pickLiveProgressKeys(barCandidates, phone);
    const liveStagesByProject = new Map<string, Set<WorkstreamStage>>();
    for (const p of shownProjects) {
      const s = new Set<WorkstreamStage>();
      for (const { stage } of STAGE_TRACK_STAGES) {
        if (liveBarKeys.has(`stage:${p.slug}:${stage}`)) s.add(stage);
      }
      liveStagesByProject.set(p.slug, s);
    }
    return { liveHairlineSlugs, liveBarKeys, liveStagesByProject };
  }, [active, inTwoPane, expandedSlug, props.projects, workstreamsByProject, phone]);

  const lastInitial = useRef<string | null | undefined>(props.expandOnOpen);
  useEffect(() => {
    if (props.expandOnOpen === lastInitial.current) return;
    lastInitial.current = props.expandOnOpen;
    if (!props.expandOnOpen && (props.target || props.picked)) return;
    setExpandedSlug(props.expandOnOpen ?? null);
    setExpandedNeedsFirst(false);
  }, [props.expandOnOpen, props.target, props.picked]);

  useEffect(() => {
    if (!props.expandOnOpen || expandedSlug !== props.expandOnOpen) return;
    root.current?.querySelector(`[data-project-item="${CSS.escape(props.expandOnOpen)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [props.expandOnOpen, expandedSlug]);

  const syncExpandedRoute = useCallback(
    (next: string | null) => {
      if (phone && !inTwoPane) {
        lastInitial.current = next;
        props.openProject(next, "replace");
      } else {
        props.onClearDetail?.();
      }
    },
    [phone, inTwoPane, props.openProject, props.onClearDetail],
  );

  const toggleExpand = useCallback(
    (slug: string) => {
      if (props.onSelectProject) {
        const p = props.projects.find((x) => x.slug === slug);
        if (p) markSeen(p, props.after);
        props.onSelectProject(slug, { needsFirst: false });
        return;
      }
      const next = expandedSlug === slug ? null : slug;
      setExpandedSlug(next);
      setExpandedNeedsFirst(false);
      syncExpandedRoute(next);
    },
    [expandedSlug, props.onSelectProject, props.projects, props.after, syncExpandedRoute],
  );
  const toggleNeedsExpand = useCallback(
    (slug: string) => {
      if (props.onSelectProject) {
        const p = props.projects.find((x) => x.slug === slug);
        if (p) markSeen(p, props.after);
        props.onSelectProject(slug, { needsFirst: true });
        return;
      }
      if (expandedSlug === slug && expandedNeedsFirst) {
        setExpandedSlug(null);
        setExpandedNeedsFirst(false);
        syncExpandedRoute(null);
      } else {
        setExpandedSlug(slug);
        setExpandedNeedsFirst(true);
        syncExpandedRoute(slug);
      }
    },
    [expandedSlug, expandedNeedsFirst, props.onSelectProject, props.projects, props.after, syncExpandedRoute],
  );
  const collapseExpand = useCallback(
    (slug: string) => {
      const next = expandedSlug === slug ? null : expandedSlug;
      setExpandedSlug(next);
      setExpandedNeedsFirst(false);
      syncExpandedRoute(next);
    },
    [expandedSlug, syncExpandedRoute],
  );
  const openInline = useCallback(
    (slug: string) => {
      setExpandedSlug(slug);
      setExpandedNeedsFirst(false);
      syncExpandedRoute(slug);
      requestAnimationFrame(() => {
        root.current?.querySelector(`[data-project-item="${CSS.escape(slug)}"]`)?.scrollIntoView({ block: "nearest" });
      });
    },
    [syncExpandedRoute],
  );
  const identity = useIdentity();
  const nameByProject = useMemo(() => buildProjectNameMap(identity.projectNames, props.projects), [identity.projectNames, props.projects]);
  const leadByProject = new Map<string, string>();
  for (const p of props.projects) {
    const lead = p.lead ? props.roster?.find((a) => a.threadId === p.lead!.threadId) : undefined;
    const label = lead?.persona?.name || (p.lead ? p.lead.address : `lead:${p.slug}`);
    leadByProject.set(p.slug, label);
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = root.current;
      if (!el || !el.isConnected || el.getClientRects().length === 0) return;
      const targetEl = e.target instanceof HTMLElement ? e.target : null;
      const pane = el.closest<HTMLElement>("[data-pane]");
      const targetPane = targetEl?.closest<HTMLElement>("[data-pane]") ?? null;
      const target: TargetLike = targetEl
        ? {
            tagName: targetEl.tagName,
            type: (targetEl as HTMLInputElement).type,
            isContentEditable: targetEl.isContentEditable,
            role: targetEl.getAttribute("role"),
            insideRole: targetEl.closest("[role=menu],[role=listbox]")?.getAttribute("role") ?? null,
          }
        : null;
      if (
        !shouldOpenTellLead(e, {
          target,
          inDialog: !!targetEl?.closest('[role="dialog"]'),
          inOwnRoot: !!targetEl && el.contains(targetEl),
          paneFocused: !pane || pane.hasAttribute("data-focused"),
          inOtherPane: !!targetPane && !!pane && targetPane !== pane,
        })
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      setCmdOpen(true);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const sheetForTarget = (raw: string | undefined): DockSheet => {
    const id = raw?.replace(/^card:/, "");
    if (!id || id === "all") return null;
    if (itemsByAge.some((i) => i.id === id)) return { kind: "item", id };
    if (scopeItems.some((i) => i.id === id)) return { kind: "item", id };
    if (props.deliverables?.some((d) => d.id === id && d.state !== "withdrawn")) return { kind: "item", id, deliverable: true };
    if (props.needs?.deferred?.some((c) => c.id === id)) return { kind: "extra", tab: "deferred" };
    if (props.needs?.triaging?.some((c) => c.id === id)) return { kind: "extra", tab: "triaging" };
    return null;
  };

  const [sheet, setSheet] = useState<DockSheet>(() => {
    if (inTwoPane) return null;
    if (props.picked && props.projects.some((p) => p.slug === props.picked)) {
      return { kind: "talk", slug: props.picked };
    }
    return sheetForTarget(props.target);
  });

  const appliedTarget = useRef<string | undefined>(!inTwoPane && sheet?.kind !== "talk" && sheet !== null ? props.target : undefined);
  const prevTarget = useRef<string | undefined>(props.target);
  useEffect(() => {
    const prev = prevTarget.current;
    prevTarget.current = props.target;
    if (inTwoPane) return;
    if (!props.target) {
      appliedTarget.current = undefined;
      if (prev !== undefined) setSheet((cur) => (cur && cur.kind !== "talk" ? null : cur));
      return;
    }
    if (props.target === appliedTarget.current) return;
    const next = sheetForTarget(props.target);
    if (!next) return;
    appliedTarget.current = props.target;
    setSheet(next);
  }, [inTwoPane, props.target, itemsByAge, scopeItems, props.needs, props.deliverables]);

  const appliedPicked = useRef<string | null>(!inTwoPane && sheet?.kind === "talk" ? props.picked : null);
  const prevPicked = useRef<string | null>(props.picked);
  useEffect(() => {
    const prev = prevPicked.current;
    prevPicked.current = props.picked;
    if (inTwoPane) return;
    if (!props.picked) {
      appliedPicked.current = null;
      if (prev !== null) setSheet((cur) => (cur?.kind === "talk" ? null : cur));
      return;
    }
    if (props.picked === appliedPicked.current) return;
    if (!props.projects.some((p) => p.slug === props.picked)) return;
    appliedPicked.current = props.picked;
    setSheet({ kind: "talk", slug: props.picked });
  }, [inTwoPane, props.picked, props.projects]);

  const savedScroll = useRef<{ el: HTMLElement; top: number } | null>(null);
  const captureNeedsScroll = useCallback(() => {
    const el = wide
      ? root.current?.querySelector<HTMLElement>(".p-col-rail > .p-scroll")
      : root.current?.querySelector<HTMLElement>(".p-layout.p-scroll") ?? root.current?.closest<HTMLElement>(".orch-pane__scroll");
    if (el) savedScroll.current = { el, top: el.scrollTop };
  }, [wide]);

  const { projects, after, onPick, onTalkProject } = props;
  const openTalk = useCallback((slug: string, seen = true) => {
    const p = projects.find((x) => x.slug === slug);
    if (p && seen) markSeen(p, after);
    if (onTalkProject) return onTalkProject(slug);
    if (!sheet) captureNeedsScroll();
    appliedPicked.current = slug;
    setSheet({ kind: "talk", slug });
    onPick(slug);
  }, [projects, after, onPick, onTalkProject, sheet, captureNeedsScroll]);

  const inspectItem = useCallback((id: string) => {
    if (props.onSelectAsk) return props.onSelectAsk(id);
    if (!sheet) captureNeedsScroll();
    if (phone) appliedTarget.current = id;
    const inItems = itemsByAge.some((i) => i.id === id) || scopeItems.some((i) => i.id === id);
    setSheet({ kind: "item", id, ...(inItems ? {} : { deliverable: true }) });
    if (phone) props.onTarget?.(id, "replace");
  }, [props.onSelectAsk, props.onTarget, phone, sheet, captureNeedsScroll, itemsByAge, scopeItems]);

  const closeSheet = useCallback(() => {
    appliedPicked.current = null;
    appliedTarget.current = undefined;
    setSheet(null);
    if (props.picked) props.onPick(null, "replace");
    if (props.target) props.onClearTarget?.();
  }, [props]);

  const openProjectFromSheet = useCallback(
    (slug: string) => {
      appliedPicked.current = null;
      appliedTarget.current = undefined;
      setSheet(null);
      setExpandedSlug(slug);
      setExpandedNeedsFirst(false);
      if (phone && !inTwoPane) {
        lastInitial.current = slug;
        props.openProject(slug, "replace");
      } else {
        if (props.picked) props.onPick(null, "replace");
        if (props.target) props.onClearTarget?.();
        props.onClearDetail?.();
      }
      requestAnimationFrame(() => {
        root.current?.querySelector(`[data-project-item="${CSS.escape(slug)}"]`)?.scrollIntoView({ block: "nearest" });
      });
    },
    [phone, inTwoPane, props],
  );

  const shown = liveSheet(sheet, itemsByAge, props.projects, props.needs, props.deliverables, scopeItems);
  const shownKey = shown ? (shown.kind === "talk" ? `talk:${shown.slug}` : shown.kind === "item" ? `item:${shown.id}` : `extra:${shown.tab}`) : null;
  const drawer = useDrawerPresence(shown, shownKey, root);
  const lastAsk = useRef<{ id: string; at: number } | null>(null);
  const wasShown = useRef<DockSheet>(null);
  const opener = useRef<HTMLElement | null>(null);
  // noted on focus, not at render: a pressed answer turns disabled and loses focus in the same commit
  const noteRailFocus = (e: ReactFocusEvent) => {
    const id = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-rail-needs] [data-owner-row]")?.dataset.ownerRow : undefined;
    const at = id ? itemsByAge.findIndex((i) => i.id === id) : -1;
    lastAsk.current = id && at >= 0 ? { id, at } : null;
  };
  useLayoutEffect(() => {
    const ids = itemsByAge.map((i) => i.id);
    const was = wasShown.current;
    wasShown.current = shown;
    if (was === null && shown !== null) {
      opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
      if (!savedScroll.current) captureNeedsScroll();
    }
    if (was !== null && shown === null && savedScroll.current) {
      const snap = savedScroll.current;
      savedScroll.current = null;
      if (snap.el.isConnected) {
        snap.el.scrollTop = snap.top;
        requestAnimationFrame(() => {
          if (snap.el.isConnected) snap.el.scrollTop = snap.top;
        });
      }
    }
    if (shown?.kind === "item" && ids.includes(shown.id)) lastAsk.current = { id: shown.id, at: ids.indexOf(shown.id) };
    if (sheet !== null && shown === null) {
      closeSheet();
      if (sheet.kind === "item" && !handledHere(sheet.id)) say("Already handled elsewhere");
    }
    const target = railFocusAt(was, shown, ids, lastAsk.current);
    if (target === null) return;
    lastAsk.current = null;
    const back = target === "opener" ? opener.current : null;
    opener.current = null;
    const free = () =>
      document.activeElement === null ||
      document.activeElement === document.body ||
      !document.activeElement.isConnected ||
      Boolean(document.activeElement.closest('[data-drawer-state="closing"]'));
    let tries = 0;
    // the rail's buttons transition visibility, so for a frame after the rail stops being inert they refuse focus
    const attempt = () => {
      if (free()) {
        const rows = Array.from(root.current?.querySelectorAll<HTMLElement>("[data-rail-needs] [data-owner-row]") ?? []);
        const q = back?.isConnected ? back : rows[Math.min(target === "opener" ? 0 : target, rows.length - 1)]?.querySelector<HTMLElement>(".p-rail-q");
        if (!q) return;
        focusQuietly(q);
        if (document.activeElement === q) return;
      }
      if (++tries < 30) requestAnimationFrame(attempt);
    };
    attempt();
  });

  const runProjectAction = (action: Pick<OffClockAction, "kind" | "slug">) => {
    if (action.kind === "resume") {
      const body: z.input<typeof holdBody> = { slug: action.slug, held: false };
      void write(WRITES.hold, body, { kind: "other", where: "projects", after: props.after });
    } else if (action.kind === "startLead") {
      const body: z.input<typeof startLeadBody> = { slug: action.slug };
      void write(WRITES.startLead, body, { kind: "other", where: `lead:${action.slug}`, after: props.after });
    } else if (action.kind === "restore") {
      const body: z.input<typeof restoreProjectBody> = { slug: action.slug };
      void write(WRITES.restoreProject, body, { kind: "other", where: `lead:${action.slug}`, after: props.after });
    } else if (props.onSelectProject) {
      const p = props.projects.find((x) => x.slug === action.slug);
      if (p) markSeen(p, props.after);
      props.onSelectProject(action.slug, { needsFirst: false });
    } else {
      openInline(action.slug);
    }
  };

  const { cards, extraCard } = useMemo(
    () => ({
      cards: (
        <>
          {poolData ? <PoolSection slots={poolData.slots} takenAt={poolData.takenAt} selected={poolSelected} onSelect={setPoolSelected} /> : null}
        <div ref={cardsListRef} className="p-cards-list">
        {active.map((p, index) => {
          const lead = p.lead ? props.roster?.find((a) => a.threadId === p.lead!.threadId) : undefined;
          const expanded = !inTwoPane && expandedSlug === p.slug;
          const ws = workstreamsByProject.get(p.slug) ?? [];
          const foldedIds = new Set(ws.map((w) => w.itemId).filter((id): id is string => !!id));
          const pItems = projectItemsByProject.get(p.slug) ?? [];
          const remaining = pItems.filter((i) => !foldedIds.has(i.id));
          return (
            <ProjectCard
              key={p.slug}
              orderHandle={<OrderHandle label={projectDisplayName(p, identity.projectNames)} index={index} count={active.length} disabled={cardsBusy}
                onMove={(from, to) => void write(WRITES.projectOrder, { mode: "custom", slugs: moveItem(activeSlugs, from, to) }, {
                  kind: "other", where: "projects-reorder", after: props.after,
                })} />}
              poolSlots={poolData?.slots}
              project={p}
              items={pItems}
              lead={lead}
              lanes={props.lanes?.get(p.slug)}
              roster={props.roster}
              needs={props.needs}
              scopeOpenedAt={scopeOpenedAtByProject.get(p.slug)}
              scopeTaskNames={scopeTaskNames}
              deliverables={props.deliverables}
              boardData={props.boardData}
              tasks={props.boardTasksByProject?.get(p.slug)}
              unfiled={props.unfiledByProject?.get(p.slug)}
              boardLoading={props.boardLoading}
              workstreams={ws}
              liveWorkstreamIds={liveWorkstreamIds}
              flowWorkstreamIds={flowWorkstreamIds}
              amberWorkstreamIds={amberWorkstreamIds}
              dotLive={liveProjectDotSlugs.has(p.slug)}
              pulseNeeds={amberNeedsPillSlugs.has(p.slug)}
              liveStages={liveStagesByProject.get(p.slug)}
              liveBarKeys={liveBarKeys}
              hairlineLive={liveHairlineSlugs.has(p.slug)}
              now={props.now}
              cos={props.cos}
              expanded={expanded}
              needsFirst={expanded && expandedNeedsFirst}
              selected={inTwoPane && props.selected === p.slug}
              inTwoPane={inTwoPane}
              phone={phone}
              busy={cardsBusy}
              onToggleExpand={toggleExpand}
              onToggleNeeds={toggleNeedsExpand}
              onCollapse={collapseExpand}
              onTalk={openTalk}
              onInspectItem={inspectItem}
              after={props.after}
              onCallout={(slug, itemId) => {
                const callout = projectCallout(p, remaining, props.now, props.boardTasksByProject?.get(slug));
                if (callout?.kind === "dead") return openTalk(slug);
                if (itemId) return inspectItem(itemId);
                if (props.onSelectProject) return props.onSelectProject(slug, { needsFirst: false });
                openInline(slug);
              }}
            />
          );
        })}
        </div>
        </>
      ),
      extraCard: !inTwoPane && expandedSlug && !active.some((p) => p.slug === expandedSlug)
          ? (() => {
              const extra = props.projects.find((p) => p.slug === expandedSlug);
              if (!extra) return null;
              const lead = extra.lead ? props.roster?.find((a) => a.threadId === extra.lead!.threadId) : undefined;
              return (
                <ProjectCard
                  key={extra.slug}
                  poolSlots={poolData?.slots}
                  project={extra}
                  items={projectItemsByProject.get(extra.slug) ?? []}
                  lead={lead}
                  lanes={props.lanes?.get(extra.slug)}
                  roster={props.roster}
                  needs={props.needs}
                  scopeOpenedAt={scopeOpenedAtByProject.get(extra.slug)}
                  scopeTaskNames={scopeTaskNames}
                  deliverables={props.deliverables}
                  boardData={props.boardData}
                  tasks={props.boardTasksByProject?.get(extra.slug)}
                  unfiled={props.unfiledByProject?.get(extra.slug)}
                  boardLoading={props.boardLoading}
                  workstreams={workstreamsByProject.get(extra.slug) ?? []}
                  liveWorkstreamIds={liveWorkstreamIds}
                  flowWorkstreamIds={flowWorkstreamIds}
                  amberWorkstreamIds={amberWorkstreamIds}
                  dotLive={isProjectLive(extra, lead)}
                  pulseNeeds={projectItemsByProject.get(extra.slug)?.some(needsOwner)}
                  liveStages={liveStagesByProject.get(extra.slug)}
                  liveBarKeys={liveBarKeys}
                  hairlineLive={liveHairlineSlugs.has(extra.slug)}
                  now={props.now}
                  cos={props.cos}
                  expanded
                  needsFirst={expandedNeedsFirst}
                  phone={phone}
                  busy={cardsBusy}
                  onToggleExpand={toggleExpand}
                  onToggleNeeds={toggleNeedsExpand}
                  onCollapse={collapseExpand}
                  onTalk={openTalk}
                  onInspectItem={inspectItem}
                  after={props.after}
                  onCallout={(slug, itemId) => {
                    if (itemId) return inspectItem(itemId);
                    openInline(slug);
                  }}
                />
              );
            })()
          : null,
    }),
    [active, activeSlugs, identity.projectNames, inTwoPane, expandedSlug, expandedNeedsFirst, workstreamsByProject, liveWorkstreamIds, flowWorkstreamIds, amberWorkstreamIds, liveProjectDotSlugs, amberNeedsPillSlugs, liveHairlineSlugs, liveBarKeys, liveStagesByProject, projectItemsByProject, scopeOpenedAtByProject, scopeTaskNames, props.roster, props.lanes, props.needs, props.deliverables, props.boardData, props.boardTasksByProject, props.unfiledByProject, props.boardLoading, props.now, props.cos, props.selected, props.after, props.onSelectProject, props.projects, phone, cardsBusy, toggleExpand, toggleNeedsExpand, collapseExpand, openTalk, inspectItem, openInline],
  );

  const activityNode = useMemo(
    () => (
      <div className="p-rail-pad">
        <AlsoInMotionSection items={motion} loading={props.boardData === undefined} />
        <TodaySection items={today} loading={props.boardData === undefined} />
      </div>
    ),
    [motion, today, props.boardData],
  );

  const effectiveMax = projectsRailMax(measuredWidth);
  const currentRail = railState.width;
  const shownWidth = clampRailWidth(currentRail, measuredWidth);
  const railWidened = isRailWidened(currentRail, measuredWidth);
  const varWidth = dragRef.current ? dragRef.current.pending : currentRail;

  const needsNode = (
    <NeedsWordSection
      items={itemsByAge}
      hasScopeRequests={scoping.some(row => row.items.length > 0)}
      needs={props.needs}
      loading={props.needs === undefined}
      leadByProject={leadByProject}
      nameByProject={nameByProject}
      arming={arming}
      now={props.now}
      busy={busy}
      after={props.after}
      collapsible={!wide}
      railExpand={wide ? { widened: railWidened, onToggle: toggleRailWide } : undefined}
      initialFilter={props.initialFilter}
      projectFilter={props.needsProject}
      onProjectFilter={props.onNeedsProject}
      initialOpenGroups={props.initialOpenGroups}
      onInspect={inspectItem}
      onOpenExtra={(tab) => {
        if (props.onOpenExtra) return props.onOpenExtra(tab);
        if (!sheet) captureNeedsScroll();
        setSheet({ kind: "extra", tab });
      }}
    />
  );

  const mainContent = (
    <div className="p-main-pad">
      <div className="p-top-bar">
        <h1>Projects</h1>
        <div className="flex flex-wrap items-center gap-2">
          <span className="p-top-sub">
            {active.length} active
            {` · ${totalNeeds} ${totalNeeds === 1 ? "item needs" : "items need"} you · ${totalLiveWorkstreams} live ${totalLiveWorkstreams === 1 ? "workstream" : "workstreams"}`}
          </span>
          <ProjectReorderButton phone={phone} onClick={() => setReorderOpen(true)} />
        </div>
      </div>
      {cards}
      {extraCard}
      <OffClockBar offClock={offClock} roster={props.roster} cos={props.cos} busy={cardsBusy} onAction={runProjectAction} onOpenCommand={() => setCmdOpen(true)} />
    </div>
  );

  const allCss = motionCss + statusBadgeCss + desktopCss + workstreamCss + railCss + tellLeadCss + directCss + pinsCss;

  return (
    <div
      ref={setRoot}
      onFocus={noteRailFocus}
      className={cn("min-w-0")}
      style={{ [RAIL_WIDTH_VAR]: `${varWidth}px` } as CSSProperties}
      data-move-projects=""
      data-desktop-projects=""
      data-arm-root=""
      data-fits-pane={inTwoPane ? undefined : ""}
      data-in-two-pane={inTwoPane ? "" : undefined}
      data-wide={wide || undefined}
    >
      <style href={styleHref("desktop-projects", allCss)} precedence="default">
        {allCss}
      </style>
      <div
        className={wide || inTwoPane ? "p-layout" : "p-layout orch-pane__scroll p-scroll"}
        data-keys-off={(!wide && shown !== null) || undefined}
        data-skeleton-reveal={props.reveal ? "" : undefined}
      >
        <div className="p-col-main" data-keys-off={(wide && shown !== null) || undefined}>
          <div className={wide ? "orch-pane__scroll p-scroll" : "p-main-flow"}>{mainContent}</div>
        </div>
        <aside className="p-col-rail" aria-label="Needs you and activity" inert={(wide && shown !== null) || undefined}>
          <div className={wide ? "orch-pane__scroll p-scroll" : "p-rail-flow"}>
            <div className="p-stack-needs">
              <div className="p-rail-pad">
                {needsNode}
                {scoping.length > 0 && (
                  <ScopingSection rows={scoping} now={props.now} busy={busy} after={props.after} onAction={runProjectAction} />
                )}
                <TellLeadTrigger onOpen={() => setCmdOpen(true)} />
              </div>
            </div>
            <div className="p-stack-activity">{activityNode}</div>
          </div>
        </aside>
        {wide ? (
          <div
            ref={handleRef}
            className="p-rail-handle"
            data-rail-handle=""
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="Resize side panel"
            aria-valuemin={PROJECTS_RAIL_MIN}
            aria-valuemax={effectiveMax ?? undefined}
            aria-valuenow={shownWidth}
            title={railWidened ? "Drag to resize, double-click to restore width" : "Drag to resize, double-click to widen"}
            onPointerDown={onHandlePointerDown}
            onPointerMove={onHandlePointerMove}
            onPointerUp={endHandleDrag}
            onPointerCancel={endHandleDrag}
            onLostPointerCapture={endHandleDrag}
            onDoubleClick={onHandleDoubleClick}
            onKeyDown={onHandleKeyDown}
          />
        ) : null}
      </div>
      {drawer.mounted && drawer.value ? (
        <DockedSheet
          sheet={drawer.value}
          motionPhase={drawer.phase}
          projects={props.projects}
          roster={props.roster}
          itemsByAge={itemsByAge}
          scopeItems={scopeItems}
          scopeCardIds={scopeCardIds}
          scopeTaskNames={scopeTaskNames}
          needs={props.needs}
          deliverables={props.deliverables}
          boardTasksByProject={props.boardTasksByProject}
          now={props.now}
          cos={props.cos}
          busy={busy}
          after={props.after}
          avatar={(project, lead, dotTone) => (
            <ProjectAvatar
              slug={project.slug}
              face={lead ? sidebarFace(lead) : null}
              color={sectionColor(project.slug, lead?.monType ?? project.monType)}
              dotTone={dotTone}
              live={isProjectLive(project, lead)}
            />
          )}
          onOpenProject={openProjectFromSheet}
          onTalk={openTalk}
          onClose={closeSheet}
          projectFilter={props.needsProject ?? null}
        />
      ) : null}
      <TellLeadDialog
        open={cmdOpen}
        onOpenChange={setCmdOpen}
        projects={props.projects}
        cos={props.cos}
        busy={busy}
        after={props.after}
        onTalk={openTalk}
      />
      <ProjectReorderDialog
        open={reorderOpen}
        onOpenChange={setReorderOpen}
        projects={props.projects}
        itemsByProject={projectItemsByProject}
        phone={phone}
        after={props.after}
      />
    </div>
  );
}
