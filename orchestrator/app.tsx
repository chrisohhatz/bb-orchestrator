import { useDetailQuery } from "./app/detail-query.ts";
import { actions } from "./app/action-cache.ts";
import { useActionQuery } from "./app/action-query.ts";
import { ownerQueue, projectReviews, tabBadges } from "./app/owner-queue.ts";
import { styleHref } from "./app/style-href.ts";
import { VisualBlocksStyle } from "./app/visual-blocks.tsx";
import { CloudView } from "./cloud/app.tsx";
import { FactoryView } from "./factory/app.tsx";
import { GameView } from "./gameboy/app.tsx";
import { MultiplayerTab, TeamBoards } from "./multiplayer/app.tsx";
import { MULTIPLAYER_CHANNEL } from "./multiplayer/contract.ts";
import { QUEUE_CHANNEL } from "./review-queue/contract.ts";
import { pageContract } from "./cloud/contract.ts";
import { cloudEmptyState } from "./cloud/core/setup.ts";
import { pageBackgroundStyle } from "./core/page-background.ts";
import { contentWidthStyle } from "./core/content-width.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ExperimentalBadge, PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { definePluginApp, experimental_useRpcQuery, useBbNavigate, useRealtime } from "@get-bb/plugin-sdk/app";
import { CHANGED_CHANNEL, rpcContract } from "./contract.ts";
import { withPlans } from "./app/command-center.ts";
import { touches } from "./change-notice.ts";
import { DEFAULT_IDENTITY, IdentityContext, projectDisplayName, type ProjectNames } from "./app/identity.ts";
import { CosChat } from "./app/cos-chat.tsx";
import { AlertsView } from "./app/alerts.tsx";
import { StartHere } from "./app/start-here.tsx";
import { ARCHIVE_PROJECT_ICON, ArchiveProjectIcon, archiveProjectAction } from "./app/archive-action.tsx";
import { PRIORITY_ICON, PriorityIcon, priorityAction } from "./app/priority-action.tsx";
import { BoardView } from "./app/board.tsx";
import { SettingsView, settingsSectionOf } from "./app/settings.tsx";
import { ZONE } from "./app/needs-you.tsx";
import { MoveProjects, MoveSkeleton } from "./app/move-projects.tsx";
import { buildLanes } from "./app/lanes.ts";
import type { SharedRefs } from "./app/ref-text.tsx";
import { DeliverablesView } from "./app/deliverables.tsx";
import { expand } from "./app/deliverable-data.ts";
import { ReviewsView } from "./app/reviews.tsx";
import { ReviewQueueView } from "./app/review-queue.tsx";
import { pointerPressed } from "./app/store.ts";
import { beside, besideOf, close, dock, dropAt, findPane, fits, fitSizes, land, panes, parse, setRoute, setSizes, single, split, type Edge, type Layout } from "./app/layout.ts";
import { dragFrom } from "./app/drag.ts";
import { fromPath, rootOf, samePlace, toPath, canonical, type Route } from "./app/route.ts";
import { arrive, backOf, fresh, push, readJournal, replace, retarget, type Journal } from "./app/journal.ts";
import { PaneLayout, focusQuietly, paneCss, useSize, type Settle } from "./app/panes.tsx";
import { Btn, EmptyState, Look, ReadState } from "./app/ui.tsx";
import { useMotionPausedAttr, useSkeletonDelay } from "./app/motion.ts";
import { RowMeta, useRowData } from "./app/row-meta.tsx";
import { digitGates, layerAction, where, type TargetLike } from "./app/keys.ts";
import { clearGate, dropPane, emitKeys, handlerFor, keyState, onKeys, say } from "./app/key-state.ts";
import { markAll, paneEl as paneOf, paneKey, selectedRow } from "./app/key-layer.ts";
import { ShortcutUi } from "./app/shortcut-help.tsx";
import { HowItWorks } from "./app/how-it-works.tsx";
import { HOW_IT_WORKS } from "./app/guide.ts";
import { showStartHere } from "./app/start-steps.ts";
import { TooltipProvider } from "./app/ui/tooltip.tsx";
import { OverlayBoundary } from "./app/ui/utils.ts";
import { PANEL_PATH } from "./app/open-proof.ts";
import { shownTabs } from "./app/hidden-tabs.ts";
import { MAIN, WATCH, navOf, placeOf } from "./app/nav.ts";
import { BottomBar, ICONS, MorePage, PageSidebar, PlaceLinks } from "./app/page-nav.tsx";
import { loadRail, railKind, saveRail } from "./app/sidebar-choice.ts";
import { ViewPicker } from "./app/view-picker.tsx";
import { pickerRowsOf } from "./app/picker-rows.ts";
import { Button } from "./app/ui/button.tsx";
import { useCoarsePointer, useTouchPhone } from "./app/phone.ts";
import { Settings } from "lucide-react";
import { useChangeNotice } from "./app/change-listener.ts";
import { freshRead, turnDelay } from "./app/fresh-read.ts";
import { DeliverableIndexProvider, DeliverablePrefetch } from "./app/deliverable-prefetch.tsx";
import { TwoPaneDelivered, TwoPaneProjects } from "./app/two-pane.tsx";
import { isTwoPane } from "./app/two-pane-model.ts";

const cssSupports = (property: string, value: string) => typeof CSS !== "undefined" && CSS.supports(property, value);

const VIEWS = [
  { id: "alerts", subPath: "alerts", label: "Alerts" },
  { id: "deliverables", subPath: "deliverables", label: "Delivered" },
  { id: "chat", subPath: "chat", label: "Chat" },
  // Scope (its Scoping group) and Pathways (a section of a project's page) are in Projects (RENAMED_VIEWS)
  { id: "projects", subPath: "projects", label: "Projects" },
  // the owner's open PRs, which need review, and the review ask to paste in Slack
  { id: "open-prs", subPath: "open-prs", label: "Open PRs" },
  // Multiplayer, CodeRabbit, Cloud and Game Boy are hidden until used (app/hidden-tabs.ts)
  { id: "multiplayer", subPath: "multiplayer", label: "Multiplayer" },
  { id: "coderabbit", subPath: "coderabbit", label: "CodeRabbit" },
  // without a cloud config it says what to set up
  { id: "cloud", subPath: "cloud", label: "Cloud" },
  { id: "gameboy", subPath: "gameboy", label: "Game Boy" },
  { id: "factory", subPath: "factory", label: "Factory" },
  { id: "settings", subPath: "settings", label: "Settings" },
  { id: "board", subPath: "board", label: "Activity" },
  { id: "more", subPath: "more", label: "More" },
  { ...HOW_IT_WORKS, subPath: HOW_IT_WORKS.id },
] as const;
const PLACES = new Set([...MAIN.map((m) => m.id), "alerts", "open-prs"]);
type ViewId = (typeof VIEWS)[number]["id"];

function viewOf(subPath: string): ViewId {
  return fromPath(subPath, VIEWS).view as ViewId;
}

function useNeedsYou() {
  return useActionQuery("needs", useDetailQuery({ contract: rpcContract, method: "needsYou", input: { zone: ZONE } }), actions.needs);
}

function useDeliverables() {
  return useActionQuery("deliverables", useDetailQuery({ contract: rpcContract, method: "deliverables", input: null }), actions.deliverables);
}

function useScope() {
  return useActionQuery("scope", useDetailQuery({ contract: rpcContract, method: "scope", input: null }), actions.scope);
}

function useOrchestratorBadge(): ExperimentalBadge | null {
  const q = experimental_useRpcQuery({ contract: rpcContract, method: "needsYouCount", input: null });
  useChangeNotice(n => { if (touches(n, "needsYou")) void q.refetch(); }, { whileHidden: true });
  const count = q.data ?? 0;
  return count ? { count, label: `${count} waiting on you` } : null;
}

const LAYOUT_KEY = "orchestrator.layout.v2";
/** The layout before split panes, one view per pane: read once, as that view's root. */
const LAYOUT_KEY_V1 = "orchestrator.layout.v1";
const JOURNAL_KEY = "orchestrator.journal.v2";
/** The saved layout (per viewer, in the browser); unreadable or stale gives null, and the page starts with one pane. */
function loadLayout(): Layout | null {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY) ?? localStorage.getItem(LAYOUT_KEY_V1);
    return raw ? parse(JSON.parse(raw), VIEWS) : null;
  } catch {
    return null;
  }
}
function saveLayout(l: Layout) {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(l));
  } catch {
    // a private window or blocked storage: the layout lasts this visit only
  }
}
/** Back/Forward's journal (app/journal.ts): per tab, so it lives as long as the tab's own history. */
function loadJournal(): Journal | null {
  try {
    const raw = sessionStorage.getItem(JOURNAL_KEY);
    return raw ? readJournal(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}
function saveJournal(j: Journal) {
  try {
    sessionStorage.setItem(JOURNAL_KEY, JSON.stringify(j));
  } catch {
    // blocked storage: Back still works until a reload
  }
}
const HINT_KEY = "orchestrator.hint.drag.v1";

function titleOf(r: Route, projectNames?: ProjectNames): string {
  if (r.view === "projects" && r.path[0]) return projectDisplayName(r.path[0], projectNames);
  return MAIN.find((m) => m.id === r.view)?.label ?? WATCH.find((w) => w.id === r.view)?.label ?? VIEWS.find((v) => v.id === r.view)?.label ?? r.view;
}

/** The open view picker: a split's new pane (drawn, never saved, until a pick) or a change of a pane's page. */
type Picking = { mode: "split"; from: string; drawn: Layout; id: string; opener: HTMLElement | null } | { mode: "change"; id: string; opener: HTMLElement | null };

/** What a key was pressed on, as keys.ts reads it. */
function targetOf(el: EventTarget | null): TargetLike {
  if (!(el instanceof HTMLElement)) return null;
  return { tagName: el.tagName, type: (el as HTMLInputElement).type, isContentEditable: el.isContentEditable, role: el.getAttribute("role"), insideRole: el.closest("[role=menu],[role=listbox]")?.getAttribute("role") ?? null, leave: (el.isContentEditable || el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && where({ tagName: "INPUT", type: (el as HTMLInputElement).type }) === "text")) && el.getAttribute("aria-expanded") !== "true" };
}

function OrchestratorPanel({ subPath }: PluginNavPanelProps) {
  const navigate = useBbNavigate();
  // the URL as toPath writes it, so our own URLs, links and old spellings compare equal
  const here = canonical(subPath, VIEWS);
  // a ref, so each change in one event reads the last; a link lands in a pane, the bare page keeps the saved layout
  const landed = useRef(false);
  const lay = useRef<Layout | null>(null);
  if (!lay.current) {
    const restored = loadLayout();
    landed.current = restored !== null || subPath !== "";
    const saved = restored ?? single(fromPath(subPath, VIEWS));
    lay.current = subPath === "" ? saved : land(saved, fromPath(subPath, VIEWS), VIEWS).layout;
  }
  const jr = useRef<Journal | null>(null);
  if (!jr.current) {
    const j = loadJournal();
    jr.current = j && arrive(j, here).kind === "same" ? j : fresh(here);
  }
  const [, draw] = useReducer((n: number) => n + 1, 0);
  const commit = useCallback((next: Layout) => {
    if (next === lay.current) return;
    lay.current = next;
    saveLayout(next);
    draw();
  }, []);
  const layout = lay.current;
  // feel spec 1.5: the pending pane lives here beside the layout; storage, the URL and Back see the layout alone
  const [picking, setPicking] = useState<Picking | null>(null);
  const pickRef = useRef(picking);
  pickRef.current = picking;
  const drawn = picking?.mode === "split" ? picking.drawn : layout;
  const hereRef = useRef(here);
  hereRef.current = here;
  // the URLs we asked bb for and have not seen come back yet: their arrival is not a link or a Back
  const expected = useRef<{ url: string; at: number }[]>([]);
  const write = useCallback((url: string, how: "push" | "replace") => {
    if (url === hereRef.current) return;
    expected.current.push({ url, at: Date.now() });
    navigate.toPluginPanel(PANEL_PATH, { subPath: url, replace: how === "replace" });
  }, [navigate]);
  const journal = (j: Journal) => {
    jr.current = j;
    saveJournal(j);
  };
  /** The URL says the focused pane, without a new history entry. */
  const followFocus = () => {
    const f = findPane(lay.current!, lay.current!.focus);
    if (!f) return;
    const url = toPath(f.route, VIEWS);
    journal(replace(jr.current!, url));
    write(url, "replace");
  };
  /** Pane `paneId` goes to `route` and takes the focus. A push is one Back step; a replace (a filter, a correction) is none. */
  const act = (paneId: string, route: Route, how: "push" | "replace") => {
    const from = findPane(lay.current!, paneId)?.route;
    if (!from) return;
    landed.current = true;
    commit(setRoute(lay.current!, paneId, route));
    const url = toPath(route, VIEWS);
    if (how === "push" && url !== hereRef.current && !samePlace(from, route, VIEWS)) {
      journal(push(jr.current!, url, { pane: paneId, from, to: route }));
      write(url, "push");
    } else {
      journal(retarget(jr.current!, paneId, route));
      followFocus();
    }
  };
  const focusPane = (id: string) => {
    if (lay.current!.focus === id || !findPane(lay.current!, id)) return;
    landed.current = true;
    commit({ ...lay.current!, focus: id });
    followFocus();
  };
  // A sub-path we did not write: Back or Forward (the journal says which pane, and which way), else a link
  useEffect(() => {
    const now = Date.now();
    const mine = expected.current.filter((e) => now - e.at < 5000);
    const i = mine.findIndex((e) => e.url === here);
    expected.current = i >= 0 ? mine.slice(i + 1) : mine;
    if (i >= 0) return;
    // Back, Forward or a link: a picker closes first (a pending split is cancelled)
    if (pickRef.current) cancelPick(false);
    const a = arrive(jr.current!, here);
    if (a.kind === "same") return;
    const l = lay.current!;
    if (a.kind !== "link" && findPane(l, a.step.pane)) {
      const r = a.kind === "back" ? a.step.from : a.step.to;
      commit(setRoute(l, a.step.pane, r));
      journal(a.journal);
      if (toPath(r, VIEWS) !== here) followFocus();
      return;
    }
    // a link (bb pushed an entry for it): the bare page keeps the layout; any other place lands in a pane
    if (here === "") journal(push(jr.current!, here, null));
    else {
      const to = fromPath(here, VIEWS);
      const { layout: next, pane } = land(l, to, VIEWS);
      const from = findPane(l, pane)!.route;
      commit(next);
      journal(samePlace(from, to, VIEWS) ? push(jr.current!, here, null) : push(jr.current!, here, { pane, from, to }));
    }
    const f = findPane(lay.current!, lay.current!.focus)!;
    if (toPath(f.route, VIEWS) !== here) followFocus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [here]);
  // the bare page, or a saved focus elsewhere: the URL says the focused pane from the start
  useEffect(() => {
    const f = findPane(lay.current!, lay.current!.focus);
    if (subPath && f && toPath(f.route, VIEWS) !== hereRef.current) followFocus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const root = useRef<HTMLDivElement>(null);
  useMotionPausedAttr(root);
  const { w: width, h: height } = useSize(root);
  // bb's phone layout: the shared phone spacing (ui.tsx LOOK) keys on it
  const phone = useTouchPhone();
  const touch = useCoarsePointer();
  const compact = width > 0 && width < 720;
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  useEffect(() => setPanel(root.current), []);
  const [railChoice, setRailChoice] = useState(() => ({ fine: loadRail(undefined, false), touch: loadRail(undefined, true) }));
  const sideW = useRef({ open: 256, rail: 48 });
  const kind = railKind(touch, phone);
  const rail = !compact && railChoice[kind];
  const sideNow = () => sideW.current[rail ? "rail" : "open"];
  const solo = compact || !fits(drawn, width - sideNow(), height);
  // a new pane refused for room: the one line says how to get more while the Sidebar is open
  const noRoom = () => say(rail ? "No room for another pane" : "No room for another pane. Collapse the Sidebar for more");
  // read when the Sidebar can have changed width, never after every commit: each read restyles bb's whole page
  useLayoutEffect(() => {
    const w = root.current?.querySelector("[data-page-sidebar]")?.getBoundingClientRect().width;
    if (!w || Math.round(w) === sideW.current[rail ? "rail" : "open"]) return;
    sideW.current = { ...sideW.current, [rail ? "rail" : "open"]: Math.round(w) };
    draw();
  }, [rail, compact]);
  const shown = new Set(solo ? [findPane(layout, layout.focus)?.route.view] : panes(layout.root).map((p) => p.route.view));

  const needs = useNeedsYou();
  const readBoard = shown.size !== 1 || !shown.has("chat");
  const chatNav = useDetailQuery({ contract: rpcContract, method: "chatNav", input: null, enabled: shown.has("chat") });
  const board = useDetailQuery({ contract: rpcContract, method: "board", input: null, enabled: readBoard });
  const profiles = useDetailQuery({ contract: rpcContract, method: "profiles", input: null, enabled: shown.has("settings") });
  const profileCatalog = useDetailQuery({ contract: rpcContract, method: "profileCatalog", input: null, enabled: shown.has("settings") });
  const wakeRules = useDetailQuery({ contract: rpcContract, method: "wakeRules", input: null, enabled: shown.has("settings") });
  const config = useDetailQuery({ contract: rpcContract, method: "config", input: null });
  const alerts = useDetailQuery({ contract: rpcContract, method: "feed", input: { cursor: null, filter: "alerts" } });
  const readProjects = shown.has("projects");
  const projectsRead = useActionQuery("projects", useDetailQuery({ contract: rpcContract, method: "projects", input: null, enabled: readProjects }), actions.projects, readProjects);
  const plans = useDetailQuery({ contract: rpcContract, method: "plans", input: null, enabled: readProjects });
  const projectsData = useMemo(() => withPlans(projectsRead.data, plans.data), [projectsRead.data, plans.data]);
  const projects = useMemo(() => ({ ...projectsRead, data: projectsData }), [projectsRead, projectsData]);
  // the Projects tab's lanes read the agents too
  const agents = useDetailQuery({ contract: rpcContract, method: "projectAgents", input: null, enabled: shown.has("projects") });
  const deliverables = useDeliverables();
  // the list's slim rows as Deliverables (app/deliverable-data.ts): a card opened reads its deliverable whole
  const deliverablesAll = useMemo(() => expand(deliverables.data), [deliverables.data]);
  const scope = useScope();
  // the panes with an item open full screen (a phone): there the bottom bar and the pages row step aside
  const itemOpen = useRef(new Set<string>());
  const itemCbs = useRef(new Map<string, (open: boolean) => void>());
  const onItemOpen = (id: string) => {
    let f = itemCbs.current.get(id);
    if (!f) {
      f = (open: boolean) => {
        if (open === itemOpen.current.has(id)) return;
        if (open) itemOpen.current.add(id);
        else itemOpen.current.delete(id);
        draw();
      };
      itemCbs.current.set(id, f);
    }
    return f;
  };
  const alertsNow = useRef(alerts);
  alertsNow.current = alerts;
  const [alertsReads] = useState(() => freshRead(() => alertsNow.current.refetch(), undefined, () => alertsNow.current.data === undefined && alertsNow.current.isFetching));
  useRealtime(
    CHANGED_CHANNEL,
    useCallback((n: unknown) => void (touches(n, "feed") && alertsReads.notice()), [alertsReads]),
  );
  useEffect(() => {
    const back = () => {
      if (document.visibilityState === "visible") alertsReads.now();
    };
    document.addEventListener("visibilitychange", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      alertsReads.stop();
    };
  }, [alertsReads]);
  const turnsIn = turnDelay(alerts.data);
  useEffect(() => {
    alertsReads.turnsIn(turnsIn);
  }, [alerts.data, turnsIn, alertsReads]);
  const cloud = useDetailQuery({ contract: pageContract, method: "cs.available", input: null, enabled: shown.has("cloud") });
  const cloudOn = cloud.data?.available === true;
  const queue = ownerQueue(needs.data);
  const reviews = projectReviews(deliverablesAll);
  const reviewCount = (deliverablesAll ?? []).filter(d => d.state === "review" && !d.board && !d.scope).length;
  const latest = useRef({ needs, board, profiles, profileCatalog, wakeRules, projects, plans, agents, shown, readProjects, readBoard, chatNav, deliverables, config, scope });
  latest.current = { needs, board, profiles, profileCatalog, wakeRules, projects, plans, agents, shown, readProjects, readBoard, chatNav, deliverables, config, scope };
  // a change notice refetches the reads it touches (change-notice.ts); a write's own refresh (refetchAll) all of them
  const refetchBadge = useCallback((n: unknown) => {
    const l = latest.current;
    if (touches(n, "deliverables")) void l.deliverables.refetch();
    if (touches(n, "needsYou")) void l.needs.refetch();
    if (touches(n, "scope")) void l.scope.refetch();
  }, []);
  const refetchRest = useCallback((n: unknown) => {
    const l = latest.current;
    if (touches(n, "config")) void l.config.refetch();
    if (l.shown.has("chat") && touches(n, "board")) void l.chatNav.refetch();
    if (l.readBoard && touches(n, "board")) void l.board.refetch();
    if (l.shown.has("settings") && touches(n, "profiles")) void l.profiles.refetch();
    if (l.shown.has("settings") && touches(n, "wakeRules")) void l.wakeRules.refetch();
    if (l.readProjects && touches(n, "projects")) void l.projects.refetch();
    if (l.readProjects && touches(n, "plans")) void l.plans.refetch();
    if (l.shown.has("projects") && touches(n, "projectAgents")) void l.agents.refetch();
  }, []);
  const refetchAll = useCallback(() => {
    refetchBadge(null);
    refetchRest(null);
  }, [refetchBadge, refetchRest]);
  useChangeNotice(n => { refetchBadge(n); refetchRest(n); }, { refreshOnShow: true });
  // a first board or a first CodeRabbit setup shows its tab without a reload
  const refetchConfig = useCallback(() => { if (!document.hidden) void latest.current.config.refetch(); }, []);
  useRealtime(MULTIPLAYER_CHANNEL, refetchConfig);
  useRealtime(QUEUE_CHANNEL, refetchConfig);

  // Keyboard shortcuts: one listener, only while this page is drawn and has the focus. keys.ts
  // decides what a key is; the focused pane's view says what it does there. A key we act on is swallowed (so Esc closing
  // the cheat sheet does not also go back a page).
  // a Ctrl/Cmd+click inside a pane: the navigation it causes opens in the pane beside (read by render's `to`)
  const besideNext = useRef(0);
  const twoPaneLatch = useRef<Map<string, boolean>>(new Map());
  const keyCtx = useRef({ views: [] as { id: string }[], act: (_p: string, _r: Route, _h: "push" | "replace") => {}, focusPane: (_id: string) => {}, step: (_d: 1 | -1) => {}, splitKey: (_d: "row" | "col"): boolean => false, cancelPick: (_restore: boolean) => {} });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = root.current;
      if (!el || !el.isConnected || el.getClientRects().length === 0) return;
      // the picker's keys are its own; Esc closes it here, before keys.ts (Esc in a text box: blur) or bb sees it
      const inPicker = e.target instanceof Element && !!e.target.closest("[data-view-picker]");
      const inMenu = e.target instanceof Element && !!e.target.closest("[data-tools-menu], [data-rail-menu]");
      if (pickRef.current && !inMenu && (inPicker || e.key === "Escape")) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopImmediatePropagation();
          keyCtx.current.cancelPick(true);
        }
        return;
      }
      // after a number key, Enter and Space never press the focused button: only the pick, until focus moves
      const { gated, a } = layerAction(keyState.gate, e, targetOf(e.target), keyState.help);
      if (gated) {
        e.preventDefault();
        e.stopPropagation();
      }
      const active = document.activeElement;
      // focus is elsewhere in bb (the cheat sheet is a dialog drawn outside the panel: its keys are still ours); a number
      // in one of our dialogs or popovers (drawn outside the panel) picks nothing but still gates Enter
      if (active && active !== document.body && !el.contains(active) && !active.closest("[data-key-help]")) {
        if (!gated && active.closest("[data-orch-portal]") && digitGates(e, targetOf(e.target))) keyState.gate = { pane: "", pick: null };
        return;
      }
      if (!a) {
        if (!gated && digitGates(e, targetOf(e.target))) keyState.gate = { pane: "", pick: null };
        return;
      }
      const ctx = keyCtx.current;
      if (a.t !== "approve") keyState.arm = null;
      let done = true;
      if (a.t === "help") keyState.help = !keyState.help;
      else if (a.t === "close") keyState.help = false;
      else if (a.t === "blur") (document.activeElement as HTMLElement | null)?.blur();
      else if (a.t === "tab") {
        if (ctx.views.some((v) => v.id === a.view)) ctx.act(lay.current!.focus, rootOf(a.view), "push");
      } else if (a.t === "pane") ctx.step(a.dir);
      else if (a.t === "split") done = ctx.splitKey(a.dir);
      else if (a.t === "cos") {
        const chatPane = panes(lay.current!.root).find((p) => p.route.view === "chat");
        if (chatPane) {
          ctx.focusPane(chatPane.id);
          const at = paneOf(el, chatPane.id);
          const box =
            at?.querySelector<HTMLElement>('[data-app-composer] textarea, [data-app-composer] [contenteditable="true"]') ??
            at?.querySelector<HTMLElement>("[data-app-composer]");
          box?.focus();
        } else if (ctx.views.some((v) => v.id === "chat")) {
          ctx.act(lay.current!.focus, rootOf("chat"), "push");
        }
      } else {
        const pane = lay.current!.focus;
        const at = paneOf(el, pane);
        done = a.t === "move" || a.t === "pick" || a.t === "send" ? paneKey(at, pane, a) : (handlerFor(pane)?.(a, at && selectedRow(at, pane)) ?? false);
      }
      if (!done) return;
      e.preventDefault();
      e.stopPropagation();
      emitKeys();
    };
    // a Space press fires its button on keyup
    const onKeyUp = (e: KeyboardEvent) => {
      if (keyState.gate === null || e.key !== " ") return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("focusin", clearGate, true);
    window.addEventListener("pointerdown", clearGate, true);
    window.addEventListener("blur", clearGate, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("focusin", clearGate, true);
      window.removeEventListener("pointerdown", clearGate, true);
      window.removeEventListener("blur", clearGate, true);
    };
  }, []);

  // the key layer's selection and 1–4 badges, drawn again whenever a pane's rows change
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let frame = 0;
    const mark = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => markAll(el));
    };
    const seen = new MutationObserver(mark);
    seen.observe(el, { childList: true, subtree: true });
    const unkeys = onKeys(mark);
    mark();
    return () => {
      seen.disconnect();
      unkeys();
      cancelAnimationFrame(frame);
    };
  }, []);

  const threads = useMemo(() => new Map((board.data?.agents ?? []).map((a) => [a.address, a.threadId] as const)), [board.data]);
  const refs = useMemo((): SharedRefs => {
    const cards = new Map<string, "open" | "answered">();
    for (const d of board.data?.decisions ?? []) cards.set(d.id, d.state === "open" || d.state === "asked" ? "open" : "answered");
    for (const c of [...(needs.data?.cards ?? []), ...(needs.data?.deferred ?? []), ...(needs.data?.triaging ?? [])]) cards.set(c.id, "open");
    const live = new Map((board.data?.agents ?? []).filter((a) => a.status !== "archived").map((a) => [a.address, a.threadId] as const));
    return {
      allPrs: (projects.data ?? []).flatMap((p) => p.prs ?? []),
      linearWorkspace: config.data?.linearWorkspace ?? "",
      linearTeams: config.data?.linearTeams ?? [],
      cards,
      deliverables: new Set((deliverablesAll ?? []).map((d) => d.id)),
      threads: live,
    };
  }, [board.data, needs.data, projects.data, config.data, deliverablesAll]);
  // the hiddenTabs setting drops tabs by id or label (lower-cased by the server); it never hides them all
  const inUse = new Set(config.data?.shown ?? []);
  const visible = shownTabs(VIEWS, new Set(config.data?.hiddenTabs ?? []), new Set(panes(layout.root).map((p) => p.route.view)), inUse, PLACES);
  const nav = navOf(visible, inUse);
  // a pane left on a tab that is now hidden moves to the first visible tab
  useEffect(() => {
    const cur = lay.current!;
    const stale = panes(cur.root).filter((p) => !visible.some((v) => v.id === p.route.view));
    if (stale.length) commit({ ...stale.reduce((l, p) => setRoute(l, p.id, rootOf(visible[0]!.id)), cur), focus: cur.focus });
  });
  useEffect(() => {
    if (width === 0 || compact) return;
    const cur = lay.current!;
    const more = panes(cur.root).filter((p) => p.route.view === "more");
    if (!more.length) return;
    commit({ ...more.reduce((l, p) => setRoute(l, p.id, rootOf("projects")), cur), focus: cur.focus });
    followFocus();
  });
  const views = visible.map((v) => ({ id: v.id, label: v.label }));
  const badges = tabBadges(phone, queue, reviews, needs.data, reviewCount);
  const counts: Record<string, number | string | undefined> = {
    alerts: alerts.data?.counts.alerts || undefined,
    deliverables: badges.delivered || undefined,
    projects: badges.projects || ((readBoard ? board.data?.directUnread?.length : chatNav.data?.directUnread) ? "•" : undefined),
  };
  const focused = findPane(layout, layout.focus) ?? panes(layout.root)[0]!;
  const focusedView = focused.route.view;
  // the Sidebar, the bottom bar and Tools: the focused pane goes there; "Open beside" puts it in a second pane
  const go = (view: string) => (pickRef.current?.mode === "split" ? pick(rootOf(view)) : act(lay.current!.focus, rootOf(view), "push"));
  // a new pane only where every pane keeps its minimum beside the Sidebar as drawn; else one line says why
  const grow = (next: Layout): boolean => {
    if (next === lay.current || !fits(next, width - sideNow(), height)) {
      noRoom();
      return false;
    }
    // the shares are fitted to the room the panes will have beside the Sidebar as drawn, so nothing clamps a frame later
    commit(fitSizes(next, width - sideNow(), root.current?.querySelector<HTMLElement>("[data-panes]")?.clientHeight ?? height));
    followFocus();
    return true;
  };
  const roomFor = (next: Layout) => next !== lay.current && fits(next, width - sideNow(), height);
  const settle = useRef<Settle | null>(null);
  // the one-time drag hint (feel spec 3.4): until Got it or the first drop that lands, per browser
  const [hint, setHint] = useState(() => {
    try {
      return localStorage.getItem(HINT_KEY) === null;
    } catch {
      return false;
    }
  });
  const hintDone = () => {
    setHint(false);
    try {
      localStorage.setItem(HINT_KEY, "1");
    } catch {
      /* private mode: it shows again next time */
    }
  };
  // while a split waits for a pick, Open beside fills it: never a second new pane
  const openBeside = (view: string) => (pickRef.current?.mode === "split" ? pick(rootOf(view)) : grow(beside(lay.current!, rootOf(view))));
  // Ctrl/Cmd+click on an item in a pane: the pane to its right takes it, else a new pane there (spec §4)
  const openInBeside = (paneId: string, route: Route) => {
    const b = besideOf(lay.current!, paneId);
    if (b) act(b, route, "push");
    else grow(split(lay.current!, paneId, "row", route));
  };
  // a drop moves no pane off its minimum: a dock that wouldn't fit is refused, as a split is
  const onDock = (paneId: string, target: string, edge: Edge) => {
    settle.current = { ids: edge === "center" ? [paneId, target] : [paneId], kind: "move" };
    if (grow(dock(lay.current!, paneId, target, edge))) hintDone();
    else settle.current = null;
  };
  const canDock = (paneId: string, target: string, edge: Edge) => roomFor(dock(lay.current!, paneId, target, edge));
  const pendingId = () => (pickRef.current?.mode === "split" ? pickRef.current.id : null);
  const routeOfNav = (id: string): Route => rootOf(id);
  const onNavDrag = (e: React.PointerEvent, id: string) => {
    const route = routeOfNav(id);
    const name = titleOf(route);
    const row = e.currentTarget as HTMLElement;
    const here = (t: string) => titleOf(findPane(lay.current!, t)?.route ?? route);
    dragFrom(e, root.current?.querySelector<HTMLElement>("[data-panes]") ?? null, {
      label: name,
      icon: row.querySelector("svg"),
      dim: row.closest("li") ?? row,
      longPress: true,
      whole: (t) => t === pendingId(),
      can: (t, edge) => roomFor(dropAt(lay.current!, route, t, edge)),
      says: (t, edge) => (edge === "center" && t !== pendingId() ? `Replace ${here(t)} with ${name}` : `Open ${name} here`),
      // a Sidebar drag that leaves for another pane cancels a waiting split
      onEnter: (t) => {
        const p = pendingId();
        if (!p || t === p) return false;
        cancelPick(false);
        return true;
      },
      onDrop: (target, edge) => {
        if (target === pendingId()) pick(route);
        else if (edge === "center") act(target, route, "push");
        else {
          const before = new Set(panes(lay.current!.root).map((p) => p.id));
          const next = dropAt(lay.current!, route, target, edge);
          settle.current = { ids: panes(next.root).filter((p) => !before.has(p.id)).map((p) => p.id), kind: "new" };
          if (!grow(next)) return void (settle.current = null);
        }
        hintDone();
      },
    });
  };
  // [ and ]: the focus walks the panes in reading order; \ and -: split the focused pane (web only)
  const step = (d: 1 | -1) => {
    const all = panes(lay.current!.root);
    const i = all.findIndex((p) => p.id === lay.current!.focus);
    if (all.length > 1) focusPane(all[(i + d + all.length) % all.length]!.id);
  };
  const splitKey = (d: "row" | "col") => openSplit(lay.current!.focus, d, null);

  const pickerRows = pickerRowsOf(nav, ICONS);
  /** The row a page is on: its own, else its place's (Multiplayer: Reviews), else none. */
  const rowOf = (view: string): string | null => {
    const ids = [...pickerRows.main, ...pickerRows.tools].map((r) => r.id);
    return ids.includes(view) ? view : ids.includes(placeOf(view)) ? placeOf(view) : null;
  };
  const paneEl = (id: string) => root.current?.querySelector<HTMLElement>(`[data-pane="${CSS.escape(id)}"]`) ?? null;
  // the focus goes into the pane after a pick, unless its page already took it (Chat's box)
  const focusInto = (id: string) =>
    requestAnimationFrame(() => {
      const el = paneEl(id);
      if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    });
  /** Split: the new pane shows at once, empty, with the picker; nothing is saved until a pick. Refused when it can't fit. */
  function openSplit(from: string, dir: "row" | "col", opener: HTMLElement | null): boolean {
    if (compact) return false;
    const src = findPane(lay.current!, from);
    if (!src) return false;
    const next = split(lay.current!, from, dir, src.route);
    if (next === lay.current || !fits(next, width - sideNow(), height)) {
      noRoom();
      return true;
    }
    setPicking({ mode: "split", from, drawn: next, id: next.focus, opener });
    return true;
  }
  /** Esc and ✕ put the focus back where the picker came from; a press outside leaves it where it landed. */
  function cancelPick(restore: boolean) {
    const p = pickRef.current;
    if (!p) return;
    pickRef.current = null;
    setPicking(null);
    if (!restore) return;
    const back = p.opener?.isConnected ? p.opener : paneEl(p.mode === "split" ? p.from : p.id);
    requestAnimationFrame(() => focusQuietly(back));
  }
  /** A pick: the pending pane takes the page (as Open beside does), or the pane changes in place (a Sidebar click on it). */
  function pick(route: Route) {
    const p = pickRef.current;
    if (!p) return;
    pickRef.current = null;
    setPicking(null);
    if (p.mode === "split") {
      commit(setRoute(p.drawn, p.id, route));
      followFocus();
    } else act(p.id, route, "push");
    focusInto(p.id);
  }
  const onView = (paneId: string, from: HTMLElement) => {
    const p = pickRef.current;
    if (p?.mode === "change" && p.id === paneId) return cancelPick(true);
    focusPane(paneId);
    setPicking({ mode: "change", id: paneId, opener: from });
  };
  // a window that no longer fits the pending pane cancels it
  useEffect(() => {
    if (picking?.mode === "split" && width > 0 && (compact || !fits(picking.drawn, width - sideNow(), height))) cancelPick(false);
  });
  // a press outside dismisses it: outside the card and, for a split, outside the new pane and the Sidebar (its menus too)
  useEffect(() => {
    if (!picking) return;
    const down = (e: PointerEvent) => {
      const t = e.target;
      if (!(t instanceof Element) || t.closest("[data-view-picker]")) return;
      if (picking.mode === "split") {
        if (t.closest(`[data-pane="${CSS.escape(picking.id)}"]`)) {
          requestAnimationFrame(() => root.current?.querySelector<HTMLElement>("[data-picker-input]")?.focus());
          return;
        }
        if (t.closest("[data-page-sidebar], [data-tools-menu], [data-rail-menu]")) return;
      } else if (picking.opener?.contains(t)) return;
      cancelPick(false);
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picking]);
  const pickerNode = picking
    ? (() => {
        const view = picking.mode === "split" ? findPane(lay.current!, picking.from)?.route.view : findPane(lay.current!, picking.id)?.route.view;
        const at = view ? rowOf(view) : null;
        return (
          <ViewPicker
            key={`${picking.mode}:${picking.id}`}
            mode={picking.mode}
            rows={pickerRows}
            start={at}
            current={picking.mode === "change" ? at : null}
            onPick={(id) => pick(routeOfNav(id))}
            onCancel={() => cancelPick(true)}
          />
        );
      })()
    : null;

  keyCtx.current = { views, act, focusPane, step, splitKey, cancelPick };
  const phoneNav = compact && !itemOpen.current.has(layout.focus);

  const openCard = (selector: string) => {
    const id = /data-card="([^"]+)"/.exec(selector)?.[1];
    act(lay.current!.focus, { view: "projects", path: [], params: id ? { item: id } : {} }, "push");
    let tries = 0;
    const find = () => {
      const el = root.current?.querySelector(`[data-pane="${CSS.escape(lay.current!.focus)}"]`)?.querySelector<HTMLElement>(selector);
      if (el) el.scrollIntoView({ block: "center", behavior: "smooth" });
      else if (++tries < 40) setTimeout(find, 100);
    };
    setTimeout(find, 0);
  };

  const projectLanes = useMemo(() => buildLanes(agents.data, needs.data), [agents.data, needs.data]);
  const { reveal: projectsReveal } = useSkeletonDelay(readProjects && !projects.data && !projects.error);

  const render = ({ id, route, width, height = 0, editing = false }: { id: string; route: Route; width: number; height?: number; editing?: boolean }) => {
    const to = (r: Route, how: "push" | "replace" = "push") => (how === "push" && besideNext.current && Date.now() - besideNext.current < 1000 ? ((besideNext.current = 0), openInBeside(id, r)) : act(id, r, how));
    const twoPane = isTwoPane(touch, width, height, { wasOn: twoPaneLatch.current.get(id) ?? false, editing });
    twoPaneLatch.current.set(id, twoPane);
    switch (route.view) {
      case "deliverables":
        if (twoPane) {
          return (
            <TwoPaneDelivered
              width={width}
              q={deliverables}
              item={route.params.item}
              files={route.params.files === "1"}
              refetchAll={refetchAll}
              onSelectItem={(item, how) => to({ view: "deliverables", path: [], params: { item } }, how)}
              onClearItem={() => to(rootOf("deliverables"), "replace")}
            />
          );
        }
        return <div className={phone ? "flex min-h-0 flex-1 flex-col" : touch ? "flex min-h-0 flex-1 flex-col p-4" : "p-4"}><h1 className={phone ? "sr-only" : "mb-3 text-base font-semibold"}>Delivered</h1><DeliverablesView q={deliverables} onItem={(id) => to({ view: "deliverables", path: [], params: { item: id } }, "replace")} onBoard={board => to({ view: "multiplayer", path: [board], params: {} })} refetchAll={refetchAll} item={route.params.item} files={route.params.files === "1"} onStep={(item) => to({ view: "deliverables", path: [], params: { item } })} onBack={() => (backOf(jr.current!, id) === "history" ? window.history.back() : act(id, rootOf("deliverables"), "replace"))} /></div>;
      case "alerts":
        return (
          <AlertsView
            q={alerts}
            item={route.params.item ?? null}
            onItem={(key) => to({ view: "alerts", path: [], params: key ? { item: key } : {} })}
            onItemOpen={onItemOpen(id)}
            width={width}
            agents={board.data?.agents}
            refetch={() => void alerts.refetch()}
            refetchAll={refetchAll}
            onOpenProject={(slug) => to({ view: "projects", path: [slug], params: {} })}
          />
        );
      case "chat":
        return <CosChat cos={chatNav.data?.cos} width={width} agents={board.data?.agents} refetchAll={refetchAll} />;
      case "projects": {
        const needsProject = route.params.project ?? null;
        const withProject = (params: Record<string, string>) =>
          needsProject ? { ...params, project: needsProject } : params;
        const setNeedsProject = (slug: string | null) => {
          const next = { ...route.params };
          if (slug) next.project = slug;
          else delete next.project;
          to({ view: "projects", path: route.path, params: next }, "replace");
        };
        if (!route.path[0] && !route.params.item && !route.params.scope && !route.params.board && !route.params.left && !route.params.open && !route.params.project && showStartHere(projects.data, queue.length, needs.data)) {
          return (
            <StartHere
              agents={board.data?.agents}
              projects={projects.data}
              phone={phone}
              onChat={() => to(rootOf("chat"))}
              onProjects={() => to(rootOf("projects"))}
              onGuide={(section) => to({ ...rootOf(HOW_IT_WORKS.id), path: section ? [section] : [] })}
              refetchAll={refetchAll}
            />
          );
        }
        if (twoPane) {
          return (
            <TwoPaneProjects
              width={width}
              target={route.params.item}
              detail={route.path[0] ?? null}
              picked={route.params.open ?? null}
              needsProject={needsProject}
              onNeedsProject={setNeedsProject}
              threads={threads}
              queue={queue}
              reviews={reviews}
              q={projects}
              refetchAll={refetchAll}
              lanesFrom={agents.data}
              needs={needs.data}
              openCard={openCard}
              refs={refs}
              scope={scope}
              deliverables={deliverablesAll}
              boardData={board.data}
              onPick={(slug, how) => to({ view: "projects", path: [], params: withProject(slug ? { open: slug } : {}) }, how)}
              onSelectAsk={(item, how) => to({ view: "projects", path: [], params: withProject({ item }) }, how)}
              onSelectProject={(slug, how) => to({ view: "projects", path: [slug], params: withProject({}) }, how)}
              onClearSelection={() => to({ view: "projects", path: [], params: withProject({}) }, "replace")}
            />
          );
        }
        return projects.data ? (
          <MoveProjects
            target={route.params.item}
            threads={threads}
            projects={projects.data}
            scope={scope.data}
            roster={agents.data}
            lanes={projectLanes}
            queue={queue}
            reviews={reviews}
            needs={needs.data}
            deliverables={deliverablesAll}
            boardData={board.data}
            cos={config.data?.cosTitle ?? DEFAULT_IDENTITY.cosTitle}
            after={refetchAll}
            openProject={(slug, how) => to({ view: "projects", path: slug ? [slug] : [], params: withProject({}) }, how)}
            openCard={openCard}
            expandOnOpen={route.path[0] ?? null}
            onClearDetail={route.path[0] ? () => to({ view: "projects", path: [], params: withProject({}) }, "replace") : undefined}
            onClearTarget={route.params.item ? () => to({ view: "projects", path: [], params: withProject({}) }, "replace") : undefined}
            onTarget={(item, how) => to({ view: "projects", path: [], params: withProject(item ? { item } : {}) }, how)}
            picked={route.params.open ?? null}
            onPick={(slug, how) => to({ view: "projects", path: [], params: withProject(slug ? { open: slug } : {}) }, how)}
            needsProject={needsProject}
            onNeedsProject={setNeedsProject}
            reveal={projectsReveal}
          />
        ) : projects.error ? (
          <ReadState q={projects} what="the projects" />
        ) : (
          <MoveSkeleton />
        );
      }
      case "open-prs":
        return <ReviewsView shown={new Set(visible.map((v) => v.id))} multiplayer={() => <TeamBoards onOpen={(board) => to({ view: "multiplayer", path: [board], params: {} })} />} coderabbit={() => <ReviewQueueView />} />;
      case "multiplayer": {
        // a board's own page: multiplayer/<id>, as Reviews' Team boards link it
        const boardLink = route.path[0] ?? null;
        return <MultiplayerTab key={boardLink ?? ""} initial={boardLink} deliverables={deliverablesAll} refetchAll={refetchAll} openCard={(card) => openCard(`[data-card="${CSS.escape(card)}"]`)} />;
      }
      case "coderabbit":
        return <ReviewQueueView />;
      case "board":
        return <BoardView q={board} refetchAll={refetchAll} />;
      case "more":
        return <MorePage nav={nav} counts={{ alerts: alerts.data?.counts.alerts || undefined }} onGo={go} />;
      case "settings":
        return (
          <SettingsView
            section={settingsSectionOf(route.path[0])}
            onSection={(s) => to({ view: "settings", path: [s], params: {} }, "replace")}
            board={board}
            wakeRules={wakeRules}
            profiles={profiles}
            profileCatalog={profileCatalog}
            inUse={inUse}
            reviewQueueDryRun={config.data?.reviewQueueDryRun !== false}
            onOpenRoute={(r) => to(r)}
            refetchAll={refetchAll}
          />
        );
      case HOW_IT_WORKS.id:
        return <HowItWorks section={route.path[0]} onOpenRoute={(r) => to(r)} />;
      case "gameboy":
        return <GameView />;
      case "cloud":
        return cloudOn ? (
          <CloudView />
        ) : (
          <div className="mx-auto w-full max-w-3xl px-4 pt-4">
            {cloud.data ? (
              <EmptyState {...cloudEmptyState(cloud.data)} action={<Btn onClick={() => void cloud.refetch()}>Check again</Btn>} />
            ) : (
              <ReadState q={cloud} what="whether this machine has a cloud config" />
            )}
          </div>
        );
      case "factory":
        return <FactoryView />;
      default:
        return null;
    }
  };

  return (
    <IdentityContext.Provider value={config.data ?? DEFAULT_IDENTITY}>
    <TooltipProvider>
    <OverlayBoundary.Provider value={touch ? panel : null}>
    <DeliverableIndexProvider>
    <div ref={root} data-orch="" data-view={focusedView} data-phone={phone || undefined} onPointerDownCapture={pointerPressed} onClickCapture={(e) => (besideNext.current = !compact && (e.metaKey || e.ctrlKey) ? Date.now() : 0)} className="flex h-full min-h-0 flex-1 flex-col" data-content-width={(!phone && config.data?.contentWidth) || undefined} style={{ ...pageBackgroundStyle(config.data?.pageBackground, cssSupports), ...contentWidthStyle(phone ? undefined : config.data?.contentWidth) }}>
      <Look />
      <style href={styleHref("orch-panes", paneCss)} precedence="default">
        {paneCss}
      </style>
      <VisualBlocksStyle />
      <ShortcutUi onGo={go} />
      <DeliverablePrefetch />
      <div className="flex min-h-0 flex-1">
        {!compact ? <PageSidebar nav={nav} view={picking?.mode === "split" ? "" : focusedView} counts={counts} rail={rail} onToggle={() => {
              setRailChoice({ ...railChoice, [kind]: !rail });
              saveRail(!rail, kind === "touch");
            }} onGo={go} onBeside={openBeside} onDrag={onNavDrag} /> : null}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {phoneNav ? <PlaceLinks nav={nav} view={focusedView} onGo={go} /> : null}
          <div className="flex min-h-0 flex-1">
            <PaneLayout
              layout={drawn}
              solo={solo}
              title={(r) => titleOf(r, config.data?.projectNames)}
              render={render}
              fill={(v) => v === "alerts" || v === "chat" || v === "cloud" || v === "gameboy" || v === "factory"}
              wide={(v) => v === "projects" || v === "deliverables" || v === "open-prs" || v === "multiplayer" || v === "coderabbit"}
              paneActive={(r) => {
                if (r.view === "chat") {
                  const cosId = chatNav.data?.cos?.threadId;
                  return (board.data?.agents ?? agents.data ?? []).some(
                    (a) => ((cosId && a.threadId === cosId) || a.role === "cos") && a.status === "active",
                  );
                }
                return false;
              }}
              onFocus={focusPane}
              onClose={(id) => {
                commit(close(lay.current!, id));
                dropPane(id);
                followFocus();
              }}
              onSplit={(id, dir, from) => openSplit(id, dir, from)}
              icon={(r) => {
                const id = rowOf(r.view);
                return (id && ICONS[id]) || <Settings />;
              }}
              onView={onView}
              pending={picking?.mode === "split" ? picking.id : null}
              overlay={picking ? { paneId: picking.id, node: pickerNode } : null}
              onCancelPending={() => cancelPick(true)}
              onSizes={(sid, sizes) => commit(setSizes(lay.current!, sid, sizes))}
              onDock={onDock}
              canDock={canDock}
              onDragStart={() => pendingId() && cancelPick(false)}
              settle={settle}
              hint={hint}
              onHintDone={hintDone}
            />
          </div>
          {phoneNav ? <BottomBar nav={nav} view={focusedView} counts={{ delivered: badges.delivered, projects: counts.projects }} onGo={go} /> : null}
        </div>
      </div>
    </div>
    </DeliverableIndexProvider>
    </OverlayBoundary.Provider>
    </TooltipProvider>
    </IdentityContext.Provider>
  );
}

function usePageTitle({ subPath }: PluginNavPanelProps) {
  const view = viewOf(subPath);
  return { title: MAIN.find((m) => m.id === view)?.label ?? WATCH.find((w) => w.id === view)?.label ?? VIEWS.find((v) => v.id === view)?.label ?? "Projects" };
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "orchestrator",
    title: "Orchestrator",
    icon: "Workflow", // a built-in bb glyph, even with Pokémon on
    path: PANEL_PATH,
    component: OrchestratorPanel,
    experimental_useBadge: useOrchestratorBadge,
    experimental_usePageTitle: usePageTitle,
  });
  // the sidebar: each role agent's Pokémon, role and priority under its thread title
  app.slots.experimental_threadRowMetadata({ id: "agent", order: 0, useData: useRowData, component: RowMeta });
  // change a project's priority from its lead's sidebar row (right-click → Priority)
  app.experimental_icons.register({ name: PRIORITY_ICON, component: PriorityIcon });
  app.slots.experimental_threadAction(priorityAction);
  app.experimental_icons.register({ name: ARCHIVE_PROJECT_ICON, component: ArchiveProjectIcon });
  app.slots.experimental_threadAction(archiveProjectAction);
});
