import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { cleanTsx, importTsx, stubSdkApp } from "./tsx-render.ts";
import { installDom } from "./mini-dom.ts";
import { card, project as baseProject, proof } from "./fixtures/drilldown.ts";
import { Engine, type DeliverResult } from "../core/engine.ts";
import { STALE_WAIT_RULE } from "../core/history.ts";
import { buildLanes, modelLabel } from "../app/lanes.ts";
import { listRow } from "../app/kit.ts";
import { projectFoldsKey, saveCollapsed } from "../app/pr-groups.ts";
import { searchLoaded } from "../app/source.ts";

stubSdkApp("test/sdk-app-stub.ts");
after(cleanTsx);
const sdkApp = await import("./sdk-app-stub.ts");
Object.assign(globalThis, { __bbPluginRuntime: { pluginSdkApp: sdkApp } });

const { MoveProjects } = await importTsx<typeof import("../app/move-projects.tsx")>("app/move-projects.tsx");
const { foldBarCss } = await importTsx<typeof import("../app/fold-section.tsx")>("app/fold-section.tsx");
const { formatDeliverablesMetrics, formatOpenPrsMetrics, formatWaitsMetrics, projectExpandCss } = await importTsx<typeof import("../app/project-expand.tsx")>("app/project-expand.tsx");
const { workstreamCss } = await importTsx<typeof import("../app/workstream-lines.tsx")>("app/workstream-lines.tsx");
const { ThreadFlow, buildThreadFlow, FLOW_DEFAULT_SHOWN, threadFlowCss } = await importTsx<typeof import("../app/thread-flow.tsx")>("app/thread-flow.tsx");

const NOW = Date.parse("2026-12-09T18:30:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function makeAgent(num: number | "lead", over: Record<string, unknown> = {}) {
  const isLead = num === "lead";
  return {
    threadId: isLead ? "thr-lead" : `thr-${num}`,
    address: isLead ? "lead:preview-env" : `thread:preview-env:${num}`,
    role: isLead ? "lead" : "thread",
    project: "preview-env",
    monType: "fire",
    priority: "high",
    held: false,
    status: isLead ? "idle" : "active",
    engineStatus: isLead ? "idle" : "active",
    idleAt: isLead ? NOW - 10 * 60_000 : null,
    title: isLead ? "Lead · preview-env" : `**Task ${num}:** build feature ${num}`,
    lastReport: null,
    provider: isLead ? "claude-code" : "codex",
    mon: isLead ? "Charizard" : "Charmander",
    form: isLead ? "Charizard" : "Charmander",
    level: 5,
    xp: 100,
    xpThis: 10,
    xpNext: 200,
    model: isLead ? "claude" : "codex",
    usedTokens: null,
    contextWindow: null,
    branch: isLead ? "main" : `feat/task-${num}`,
    pr: null,
    unread: false,
    flags: [],
    ...over,
  };
}

const sampleProject = {
  ...baseProject,
  slug: "preview-env",
  status: {
    ...baseProject.status!,
    goal: "**Keep slot 05** serving PRs",
    steps: [
      { id: "t-1", title: "Earlier builds", state: "done" as const },
      { id: "t-2", title: "**Deploy Thursday PRs**", state: "current" as const },
      { id: "t-3", title: "Speed work", state: "next" as const },
    ],
    update: {
      workingOn: ["**Pre-launch check** built"],
      at: "**Held** before launch",
      needs: "",
      updateAt: NOW - 15 * 60_000,
    },
    updatedAt: NOW - 15 * 60_000,
  },
  summary: {
    motion: "waiting" as const,
    threads: { working: 2, total: 3 },
    leadWorking: false,
    needsYou: { count: 1, id: card.id, title: card.title, question: card.question, since: NOW - HOUR },
    blockers: ["**Blocked** on staging key"],
    statusOutOfDate: false,
    done: null,
    last: null,
    leadIdleSince: NOW - 10 * 60_000,
    waits: [
      { source: "lead" as const, kind: "lead", ref: "i-1", who: "merge-manager", label: "**Grade** check", since: NOW - 18 * 60_000, unchanged: false, note: null },
      { source: "live" as const, kind: "reply", ref: "i-2", who: "lead:kite-app", label: "**Ping** status", since: NOW - 2 * HOUR, unchanged: false, note: null },
      { source: "live" as const, kind: "reply", ref: "i-3", who: "cos", label: "Quick check", since: NOW - HOUR, unchanged: false, note: null },
    ],
    staleWaits: [
      { id: "i-old-1", who: "lead:kite-app", label: "**Stale ping** 1", since: NOW - 2 * DAY, expired: false },
      { id: "i-exp-1", who: "lead:pine-api", label: "Very old message", since: NOW - 12 * DAY, expired: true },
    ],
  },
  prs: [
    { number: 412, url: "https://github.com/o/r/pull/412", state: "open", checks: "passing", review: "review_required", attention: "review_requested" },
    { number: 300, url: "https://github.com/o/r/pull/300", state: "merged", checks: "passing", review: "approved", attention: null },
    { number: 405, url: "https://github.com/o/r/pull/405", state: "merged", checks: "passing", review: "approved", attention: null },
  ],
  handedOff: [
    { pr: "https://github.com/o/r/pull/409", owner: "alice", note: "reviewing", thread: "thread:preview-env:4", at: NOW - 3 * HOUR },
  ],
};

const sampleRoster = [
  makeAgent("lead"),
  makeAgent(1, { pr: { url: "https://github.com/o/r/pull/412", number: 412, state: "open", attention: "review_requested", checks: "passing", review: "review_required" } }),
  makeAgent(2, { status: "error", engineStatus: "error" }),
  makeAgent(3, { status: "idle", engineStatus: "idle" }),
];

const sampleDeliverable = {
  ...proof(true),
  id: "v-1",
  project: "preview-env",
  title: "Slot 05 lead time, revision 3",
  summary: "**Cut lead time** from 40m to 18m",
  state: "approved" as const,
  rev: 1,
  revisions: [{ rev: 1, summary: "Rev 1", at: new Date(NOW - 3 * HOUR).toISOString(), points: [], proof: [], blocks: [], prs: [] }],
  updatedAt: NOW - 3 * HOUR,
};

const VOID = new Set(["img", "input", "br", "hr", "meta", "source", "link", "col", "area", "wbr", "track", "embed"]);
const CONTROL = new Set(["button", "input", "textarea", "select"]);

function boxDepth(html: string): number {
  const stack: boolean[] = [];
  let depth = 0;
  let max = 0;
  for (const m of html.matchAll(/<(\/?)([a-zA-Z0-9-]+)([^>]*?)(\/?)>/g)) {
    const [, close, tag, attrs, self] = m;
    if (close) {
      if (stack.pop()) depth--;
      continue;
    }
    const cls = (/class="([^"]*)"/.exec(attrs)?.[1] ?? "").split(/\s+/);
    const slot = /data-slot="([^"]*)"/.exec(attrs)?.[1];
    const framed = cls.includes("border") && cls.some((c) => c.startsWith("rounded") && c !== "rounded-none");
    const box = !CONTROL.has(tag) && slot !== "badge" && (slot === "card" || framed);
    if (self || VOID.has(tag)) {
      if (box) max = Math.max(max, depth + 1);
      continue;
    }
    stack.push(box);
    if (box) max = Math.max(max, ++depth);
  }
  return max;
}

test("buildThreadFlow orders blocked -> waiting -> running -> idle, links PRs/deps/deliverables, and folds resolved threads", () => {
  const lanes = buildLanes(sampleRoster as never, undefined).get("preview-env") ?? [];
  const history = {
    slug: "preview-env",
    now: NOW,
    start: NOW - DAY,
    logSince: null,
    rows: [
      { address: "lead:preview-env", role: "lead", live: true, parent: null, holders: [{ threadId: "thr-lead", from: NOW - DAY, to: null, provider: "claude-code", segments: [] }], marks: [], asks: [], prs: [] },
      { address: "thread:preview-env:1", role: "thread", live: true, parent: "lead:preview-env", holders: [{ threadId: "thr-1", from: NOW - HOUR, to: null, provider: "codex", segments: [] }], marks: [], asks: [], prs: [{ url: "https://github.com/o/r/pull/412", number: 412, state: "open" }] },
      { address: "thread:preview-env:2", role: "thread", live: true, parent: "lead:preview-env", holders: [{ threadId: "thr-2", from: NOW - HOUR, to: null, provider: "codex", segments: [] }], marks: [], asks: [], prs: [] },
      { address: "thread:preview-env:3", role: "thread", live: true, parent: "lead:preview-env", holders: [{ threadId: "thr-3", from: NOW - HOUR, to: null, provider: "codex", segments: [] }], marks: [], asks: [], prs: [] },
      { address: "thread:preview-env:99", role: "thread", live: false, parent: "lead:preview-env", holders: [{ threadId: "thr-99", from: NOW - DAY, to: NOW - HOUR, provider: "codex", segments: [] }], marks: [], asks: [], prs: [{ url: "https://github.com/o/r/pull/405", number: 405, state: "merged" }] },
    ],
    deps: [
      { from: "thread:preview-env:3", on: "thread:preview-env:1", kind: "reply" as const, label: "waiting on API", since: NOW - 600_000, ref: "i-dep", block: false },
    ],
  };

  const flow = buildThreadFlow({
    project: sampleProject as never,
    lanes,
    history,
    deliverables: [sampleDeliverable] as never,
  });

  assert.equal(flow.lead?.address, "lead:preview-env");
  assert.deepEqual(
    flow.threads.map((t) => [t.num, t.state]),
    [
      ["#2", "blocked"],
      ["#3", "waiting"],
      ["#1", "waiting"],
    ],
    "blocked first, then waiting (dep + PR review), never raw markdown",
  );
  assert.ok(!flow.threads.some((t) => t.title.includes("**")), "thread titles strip markdown");
  assert.equal(flow.threads.find((t) => t.num === "#3")?.threadDeps[0]?.toNum, "#1", "thread -> thread dependency captured");
  assert.equal(flow.threads.find((t) => t.num === "#1")?.outputs[0]?.label, "#412", "PR linked to owning thread");
  assert.ok(flow.lead?.outputs.some((o) => o.kind === "deliverable"), "latest deliverable linked");
  assert.equal(flow.resolvedCount, 1, "resolved thread folded into count");
  assert.equal(flow.resolvedRecent[0]?.mergedPr, 405);
});

test("desktop MoveProjects keeps rows collapsed by default and expands inline in exact order when expandOnOpen is set", () => {
  const lanes = buildLanes(sampleRoster as never, undefined);
  const collapsed = renderToStaticMarkup(
    h(MoveProjects, {
      projects: [sampleProject as never],
      roster: sampleRoster as never,
      lanes,
      queue: [{ kind: "card", card, project: "preview-env", at: NOW - HOUR, title: card.title, id: card.id }] as never,
      reviews: [],
      deliverables: [sampleDeliverable] as never,
      now: NOW,
      cos: "Ada",
      after() {},
      openProject() {},
      picked: null,
      onPick() {},
    }),
  );
  assert.ok(!collapsed.includes('data-project-expand="preview-env"'), "expanded body is not mounted while collapsed");
  assert.ok(collapsed.includes('data-expand-toggle="preview-env"'), "header toggle button is present");

  const expanded = renderToStaticMarkup(
    h(MoveProjects, {
      projects: [sampleProject as never],
      roster: sampleRoster as never,
      lanes,
      queue: [{ kind: "card", card, project: "preview-env", at: NOW - HOUR, title: card.title, id: card.id }] as never,
      reviews: [],
      deliverables: [sampleDeliverable] as never,
      now: NOW,
      cos: "Ada",
      after() {},
      openProject() {},
      expandOnOpen: "preview-env",
      picked: null,
      onPick() {},
    }),
  );
  assert.ok(expanded.includes('data-project-expand="preview-env"'), "deep link expands row inline");
  const order = [
    'data-expand-section="now"',
    'data-expand-section="needs"',
    'data-expand-section="flow"',
    'data-expand-section="waits"',
    'data-expand-section="prs"',
    'data-expand-section="deliverable"',
    'data-expand-section="talk"',
  ].map((s) => expanded.indexOf(s));
  assert.ok(order.every((i) => i > 0), "all 7 opinionated sections render");
  for (let i = 1; i < order.length; i++) {
    assert.ok(order[i]! > order[i - 1]!, `section ${i} follows section ${i - 1}`);
  }
  assert.ok(expanded.includes('data-fold-section="waits" data-fold-open="false" data-fold-bar="true"'), "Waiting on starts collapsed in a section bar on a fresh viewer");
  assert.ok(expanded.includes('data-fold-section="prs" data-fold-open="false" data-fold-bar="true"'), "Open PRs starts collapsed in a section bar on a fresh viewer");
  assert.ok(expanded.includes('data-fold-section="deliverable" data-fold-open="false" data-fold-bar="true"'), "Deliverables starts collapsed in a section bar on a fresh viewer");
  assert.ok(expanded.includes("1 lead · 2 replies · 2 folded"), "Waiting on header shows kind metrics while collapsed");
  assert.ok(expanded.includes("1 in review · 1 handed off"), "Open PRs header shows state metrics while collapsed");
  assert.ok(expanded.includes("1 approved"), "Deliverables header shows review state metrics while collapsed");
  assert.ok(expanded.includes('data-flow-node="thread"'), "renders clickable thread flow nodes");
  assert.ok(expanded.includes('data-flow-node="pr-open"'), "renders clickable PR flow node");
  assert.ok(expanded.includes('data-expand-talk="preview-env"'), "renders Talk to lead inside expanded card");

  const mem = new Map<string, string>();
  const store = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  };
  saveCollapsed(projectFoldsKey("preview-env"), new Set(["o:waits", "o:prs", "o:deliverable"]), store);
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: store, configurable: true });
  let opened: string;
  try {
    opened = renderToStaticMarkup(
      h(MoveProjects, {
        projects: [sampleProject as never],
        roster: sampleRoster as never,
        lanes,
        queue: [{ kind: "card", card, project: "preview-env", at: NOW - HOUR, title: card.title, id: card.id }] as never,
        reviews: [],
        deliverables: [sampleDeliverable] as never,
        now: NOW,
        cos: "Ada",
        after() {},
        openProject() {},
        expandOnOpen: "preview-env",
        picked: null,
        onPick() {},
      }),
    );
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
  assert.ok(opened.includes("a reply from the kite-app lead"), "uses human lead name in live waits");
  assert.ok(opened.includes("a reply from Ada"), "uses CoS name without 'the'");
  assert.ok(opened.includes("1 older message to the kite-app lead, no reply"), "uses human lead name in folded stale waits");
  assert.ok(opened.includes(STALE_WAIT_RULE), "states the 24 h / 7 d stale-wait rule");
  const visibleText = opened.replace(/<[^>]+>/g, " ");
  assert.ok(!visibleText.includes("lead:kite-app"), "never leaks raw lead: address into visible wait text");
  assert.ok(!opened.includes("the Ada"), "never renders 'the Ada'");
  assert.ok(!opened.includes("**"), "strips raw markdown");
  assert.ok(!opened.includes("rev 1"), "omits redundant 'rev 1' on single-rev deliverable");
});

test("busy project (10 live threads) starts open and caps visible flow threads with '+N more'; >10 threads starts folded with 0 rows", () => {
  const tenRoster = [makeAgent("lead"), ...Array.from({ length: 10 }, (_, i) => makeAgent(i + 1))];
  const tenHtml = renderToStaticMarkup(
    h(MoveProjects, {
      projects: [sampleProject as never],
      roster: tenRoster as never,
      lanes: buildLanes(tenRoster as never, undefined),
      queue: [],
      reviews: [],
      now: NOW,
      cos: "Ada",
      after() {},
      openProject() {},
      expandOnOpen: "preview-env",
      picked: null,
      onPick() {},
    }),
  );
  assert.equal((tenHtml.match(/data-flow-node="thread"/g) ?? []).length, FLOW_DEFAULT_SHOWN);
  assert.ok(tenHtml.includes(`+${10 - FLOW_DEFAULT_SHOWN} more live threads`), "shows toggle for hidden threads");

  const twelveRoster = [makeAgent("lead"), ...Array.from({ length: 12 }, (_, i) => makeAgent(i + 1))];
  const twelveHtml = renderToStaticMarkup(
    h(MoveProjects, {
      projects: [sampleProject as never],
      roster: twelveRoster as never,
      lanes: buildLanes(twelveRoster as never, undefined),
      queue: [],
      reviews: [],
      now: NOW,
      cos: "Ada",
      after() {},
      openProject() {},
      expandOnOpen: "preview-env",
      picked: null,
      onPick() {},
    }),
  );
  assert.equal((twelveHtml.match(/data-flow-node="thread"/g) ?? []).length, 0, "folded flow section mounts zero thread rows");
  assert.ok(twelveHtml.includes("12 live"), "folded flow header still shows count");
});

test("phone MoveProjects renders unified desktop cards in single column and expands inline", () => {
  const lanes = buildLanes(sampleRoster as never, undefined);
  const html = renderToStaticMarkup(
    h(MoveProjects, {
      phone: true,
      projects: [sampleProject as never],
      roster: sampleRoster as never,
      lanes,
      queue: [{ kind: "card", card, project: "preview-env", at: NOW - HOUR, title: card.title, id: card.id }] as never,
      reviews: [],
      deliverables: [sampleDeliverable] as never,
      now: NOW,
      cos: "Ada",
      after() {},
      openProject() {},
      expandOnOpen: "preview-env",
      picked: null,
      onPick() {},
    }),
  );
  assert.ok(html.includes('data-desktop-projects=""'), "uses unified desktop Projects view");
  assert.ok(!html.includes('data-wide="true"'), "single column on phone");
  assert.ok(html.includes('data-needs-section-toggle=""'), "Needs a word is collapsible at top");
  assert.ok(html.includes('data-project-expand="preview-env"'), "expands inline on phone");
  assert.ok(html.includes('data-thread-flow=""'), "renders thread flow inside expanded card");
  assert.ok(html.includes('data-expand-talk="preview-env"'), "Talk to lead reachable inside expanded card");
});

test("node titles use bb/plan title (never raw report titles or SHAs), fall back to plan/board task, and keep report only as tooltip", () => {
  const roster = [
    makeAgent("lead", { model: "claude-opus-5-5", provider: "claude-code" }),
    makeAgent(186, {
      title: null,
      lastReport: "rebased onto 1.45.66 (e08cb8d), head 94612af",
      branch: null,
      model: null,
      provider: null,
      status: "active",
      engineStatus: "active",
    }),
    makeAgent(143, {
      title: "QA · #11229 slot-05 packet",
      lastReport: null,
      branch: null,
      model: "claude-opus-5-5",
      provider: "claude-code",
      status: "idle",
      engineStatus: "idle",
      idleAt: NOW - 30 * 60_000,
    }),
    makeAgent(208, {
      title: "Project detail UX pass (e08cb8d) head 94612af",
      lastReport: "All gates green at head 94612af",
      branch: "dev/project-detail-ux-thr_abc",
      model: "gemini-4-neon",
      provider: "acp-agy",
      status: "active",
      engineStatus: "active",
    }),
  ];
  const boardTasks = [
    {
      id: "t-publish",
      project: "preview-env",
      title: "Publish: mobile, redesign and install fix",
      state: "open",
      step: null,
      column: "in_progress",
      derived: "in_progress",
      since: NOW - HOUR,
      why: "",
      hand: null,
      sig: "",
      threads: [{ address: "thread:preview-env:186", threadId: "thr-186", state: "working", live: true }],
      prs: [],
      deliverables: [],
      cards: [],
    },
  ];
  const lanes = buildLanes(roster as never, undefined).get("preview-env") ?? [];
  const flow = buildThreadFlow({
    project: sampleProject as never,
    lanes,
    boardTasks: boardTasks as never,
    now: NOW,
  });

  const n186 = flow.threads.find((t) => t.num === "#186");
  const n143 = flow.threads.find((t) => t.num === "#143");
  const n208 = flow.threads.find((t) => t.num === "#208");
  assert.equal(n186?.title, "Publish: mobile, redesign and install fix", "falls back to board task title, never raw report");
  assert.ok(!n186?.title.includes("e08cb8d") && !n186?.title.includes("94612af"), "no SHAs in node title");
  assert.equal(n143?.title, "QA · #11229 slot-05 packet", "falls back to thread title so node is never #143 alone");
  assert.equal(n208?.title, "Project detail UX pass", "strips SHAs and head <sha> from titles");
  assert.ok(n186?.tooltip?.includes("rebased"), "keeps latest report only as tooltip");
});

test("model labels show Opus, Neon, Carbon, and Codex on both desktop and phone flow nodes", () => {
  assert.equal(modelLabel("gemini-4-neon", "acp-agy"), "Neon");
  assert.equal(modelLabel("gemini-4-carbon", "acp-agy"), "Carbon");
  assert.equal(modelLabel("claude-opus-5-5", "claude-code"), "Opus");
  assert.equal(modelLabel("gpt-6.1-sol", "codex"), "Codex");

  const roster = [
    makeAgent("lead", { model: "claude-opus-5-5", provider: "claude-code" }),
    makeAgent(208, { title: "UX pass", model: "gemini-4-neon", provider: "acp-agy", status: "active", engineStatus: "active" }),
    makeAgent(209, { title: "Talk to lead", model: "claude-opus-5-5", provider: "claude-code", status: "active", engineStatus: "active" }),
  ];
  const lanes = buildLanes(roster as never, undefined);
  for (const phone of [false, true]) {
    const html = renderToStaticMarkup(
      h(MoveProjects, {
        phone,
        projects: [sampleProject as never],
        roster: roster as never,
        lanes,
        queue: [],
        reviews: [],
        now: NOW,
        cos: "Ada",
        after() {},
        openProject() {},
        expandOnOpen: "preview-env",
        picked: null,
        onPick() {},
      }),
    );
    assert.ok(html.includes('data-flow-model="Neon"'), `shows Neon model (${phone ? "phone" : "desktop"})`);
    assert.ok(html.includes('data-flow-model="Opus"'), `shows Opus model (${phone ? "phone" : "desktop"})`);
  }
});

test("threads idle for >= 24h fold into resolved; running, waiting, blocked, and idle < 24h stay live", () => {
  const roster = [
    makeAgent("lead"),
    makeAgent(183, { title: "Finished yesterday", status: "idle", engineStatus: "idle", idleAt: NOW - 26 * HOUR }),
    makeAgent(185, { title: "Finished two days ago", status: "idle", engineStatus: "idle", idleAt: NOW - 48 * HOUR }),
    makeAgent(210, { title: "Freshly idle", status: "idle", engineStatus: "idle", idleAt: NOW - 2 * HOUR }),
    makeAgent(208, { title: "Running now", status: "active", engineStatus: "active", idleAt: null }),
    makeAgent(209, { title: "Blocked old", status: "error", engineStatus: "error", idleAt: NOW - 48 * HOUR }),
    makeAgent(211, {
      title: "Waiting on PR review",
      status: "idle",
      engineStatus: "idle",
      idleAt: NOW - 48 * HOUR,
      pr: { url: "https://github.com/o/r/pull/412", number: 412, state: "open", attention: "review_requested", checks: "passing", review: "review_required" },
    }),
  ];
  const lanes = buildLanes(roster as never, undefined).get("preview-env") ?? [];
  const flow = buildThreadFlow({ project: sampleProject as never, lanes, now: NOW });

  const liveNums = flow.threads.map((t) => t.num).sort();
  assert.deepEqual(liveNums, ["#208", "#209", "#210", "#211"], "only running, blocked, waiting, and idle < 24h stay live");
  assert.equal(flow.resolvedCount, 2, "two threads idle >= 24h fold into resolved count");
  assert.deepEqual(
    flow.resolvedRecent.map((r) => r.num).sort(),
    ["#183", "#185"],
    "folded stale-idle threads appear in resolvedRecent",
  );
});

test("engine.spawnMeta reads title, model, providerId, and taskId from spawn_intents and spawns", () => {
  const e = new Engine(new DatabaseSync(":memory:") as never, {
    now: () => NOW,
    async deliver(): Promise<DeliverResult> {
      return { delivery: "sent" };
    },
    mirror: () => {},
    changed: () => {},
    log: () => {},
  });
  const lead = e.register("T-lead", "lead", "alpha");
  const t1 = e.register("T-1", "thread", "alpha", lead.threadId);
  e.intentBegin({
    key: "k-1",
    kind: "thread",
    address: t1.address,
    slot: null,
    lead: lead.address,
    body: { title: "QA · #11229 slot-05 packet", model: "gemini-4-neon", providerId: "acp-agy" },
    context: {},
  } as never);
  e.intentThread("k-1", t1.threadId);
  const meta = e.spawnMeta([lead, t1]);
  assert.deepEqual(meta.get(t1.threadId), {
    title: "QA · #11229 slot-05 packet",
    model: "gemini-4-neon",
    provider: "acp-agy",
    taskId: null,
  });
});

test("spawnMeta bounds queries to passed-in agents, picks newest intent per key, and uses indexes without temp B-tree sorts", () => {
  let clock = NOW;
  const db = new DatabaseSync(":memory:");
  const e = new Engine(db as never, {
    now: () => clock,
    async deliver(): Promise<DeliverResult> {
      return { delivery: "sent" };
    },
    mirror: () => {},
    changed: () => {},
    log: () => {},
  });
  const lead = e.register("T-lead", "lead", "alpha");
  const t1 = e.register("T-1", "thread", "alpha", lead.threadId);
  const tOther = e.register("T-other", "thread", "alpha", lead.threadId);

  e.intentBegin({ key: "k-old", kind: "thread", address: t1.address, slot: null, lead: lead.address, body: { title: "Older title", model: "claude-sonnet-5-5", providerId: "claude-code" }, context: {} } as never);
  e.intentThread("k-old", t1.threadId);
  e.intentSettle("k-old", "done", "ok", null);
  clock += 60_000;
  e.intentBegin({ key: "k-new", kind: "thread", address: t1.address, slot: null, lead: lead.address, body: { title: "Newest title", model: "gemini-4-neon", providerId: "acp-agy" }, context: {} } as never);
  e.intentThread("k-new", t1.threadId);
  e.intentBegin({ key: "k-other", kind: "thread", address: tOther.address, slot: null, lead: lead.address, body: { title: "Other thread", model: "claude-opus-5-5", providerId: "claude-code" }, context: {} } as never);
  e.intentThread("k-other", tOther.threadId);

  const meta = e.spawnMeta([t1]);
  assert.equal(meta.get(t1.threadId)?.title, "Newest title", "picks newest intent per thread");
  assert.equal(meta.get(t1.threadId)?.model, "gemini-4-neon");
  assert.equal(meta.has(tOther.threadId), false, "does not include agents outside the requested subset");

  const plans = [
    db.prepare(`EXPLAIN QUERY PLAN SELECT thread_id, created_at FROM spawn_intents WHERE thread_id IN (?)`).all(t1.threadId),
    db.prepare(`EXPLAIN QUERY PLAN SELECT address, created_at FROM spawn_intents WHERE address IN (?)`).all(t1.address),
    db.prepare(`EXPLAIN QUERY PLAN SELECT thread_id, task FROM spawns WHERE thread_id IN (?) AND task IS NOT NULL`).all(t1.threadId),
  ].map((rows) => (rows as { detail: string }[]).map((r) => r.detail).join(" | "));
  for (const plan of plans) {
    assert.match(plan, /SEARCH/, `query uses an index: ${plan}`);
    assert.doesNotMatch(plan, /TEMP B-TREE/, `query avoids temp B-tree sort: ${plan}`);
  }
});

test("stale waits surface in searchLoaded and kit listRow", () => {
  const staleOnlyProject = {
    ...sampleProject,
    prs: [],
    summary: {
      ...sampleProject.summary,
      needsYou: { count: 0, id: null, title: null, question: null, since: null },
      blockers: [],
      waits: [],
      staleWaits: [
        { id: "i-stale-1", who: "lead:kite-app", label: "Need **nightly matrix** verdict", since: NOW - 2 * DAY, expired: false },
        { id: "i-stale-2", who: "cos", label: "Follow-up on release train", since: NOW - 3 * DAY, expired: false },
      ],
    },
  };

  // 1) source.ts searchLoaded finds folded stale waits
  const hits = searchLoaded([staleOnlyProject as never], new Map(), [], "nightly matrix", () => "");
  assert.equal(hits.length, 1, "searchLoaded finds stale wait by label");
  assert.equal(hits[0]?.kind, "wait");
  assert.equal(hits[0]?.ref, "i-stale-1");
  const byWho = searchLoaded([staleOnlyProject as never], new Map(), [], "kite-app", () => "");
  assert.ok(byWho.some((h) => h.kind === "wait" && h.ref === "i-stale-1"), "searchLoaded finds stale wait by recipient");

  // 2) kit.ts listRow counts folded stale waits instead of showing null
  const rowSpec = listRow(staleOnlyProject as never, [], NOW, false);
  assert.equal(rowSpec.number?.word, "2 folded waits", "listRow surfaces folded waits when no live waits exist");
});

test("buildThreadFlow sorts resolvedRecent by resolution time descending before slicing to 6", () => {
  const roster = [
    makeAgent("lead"),
    makeAgent(50, { status: "idle", engineStatus: "idle", idleAt: NOW - 30 * HOUR }), // stale-idle 30h ago
  ];
  const lanes = buildLanes(roster as never, undefined).get("preview-env") ?? [];
  const makeHistRow = (n: number, resolvedAt: number) => ({
    address: `thread:preview-env:${n}`,
    role: "thread",
    live: false,
    parent: "lead:preview-env",
    holders: [{ threadId: `thr-${n}`, from: resolvedAt - HOUR, to: resolvedAt, provider: "codex", segments: [] }],
    marks: [{ at: resolvedAt, kind: "resolve" as const, label: "resolved", url: null }],
    asks: [],
    prs: [],
  });
  // Deliberately unsorted order in history.rows
  const history = {
    slug: "preview-env",
    now: NOW,
    start: NOW - 10 * DAY,
    logSince: null,
    rows: [
      makeHistRow(10, NOW - 8 * DAY),
      makeHistRow(11, NOW - 2 * HOUR),
      makeHistRow(12, NOW - 6 * DAY),
      makeHistRow(13, NOW - 1 * HOUR),
      makeHistRow(14, NOW - 5 * DAY),
      makeHistRow(15, NOW - 3 * HOUR),
      makeHistRow(16, NOW - 4 * HOUR),
      makeHistRow(17, NOW - 5 * HOUR),
    ],
    deps: [],
  };
  const flow = buildThreadFlow({ project: sampleProject as never, lanes, history, now: NOW });
  assert.equal(flow.resolvedCount, 9);
  assert.deepEqual(
    flow.resolvedRecent.map((r) => r.num),
    ["#13", "#11", "#15", "#16", "#17", "#50"],
    "top 6 resolved chips are sorted newest resolution first",
  );
});

test("Waiting on subtitle shows kind metrics with folded count and never '0 live' above folded stale waits", () => {
  const lanes = buildLanes(sampleRoster as never, undefined);
  const bothHtml = renderToStaticMarkup(
    h(MoveProjects, {
      projects: [sampleProject as never],
      roster: sampleRoster as never,
      lanes,
      queue: [],
      reviews: [],
      now: NOW,
      cos: "Ada",
      after() {},
      openProject() {},
      expandOnOpen: "preview-env",
      picked: null,
      onPick() {},
    }),
  );
  assert.ok(bothHtml.includes("1 lead · 2 replies · 2 folded"), "shows kind breakdown and folded count");

  const foldedOnlyProject = {
    ...sampleProject,
    summary: { ...sampleProject.summary, waits: [] },
  };
  const foldedOnlyHtml = renderToStaticMarkup(
    h(MoveProjects, {
      projects: [foldedOnlyProject as never],
      roster: sampleRoster as never,
      lanes,
      queue: [],
      reviews: [],
      now: NOW,
      cos: "Ada",
      after() {},
      openProject() {},
      expandOnOpen: "preview-env",
      picked: null,
      onPick() {},
    }),
  );
  assert.ok(foldedOnlyHtml.includes("2 folded"), "shows folded count when live is 0");
  assert.ok(!foldedOnlyHtml.includes("0 live"), "never shows '0 live' above folded stale waits");
});

test("ThreadFlow renders the node graph with connectors, dotted PR arrows, and project outputs, while section bars wrap every project section", () => {
  const roster = [
    makeAgent("lead", {
      model: "claude-opus-5-5",
      provider: "claude-code",
      persona: { name: "Nora", title: "Lead", image: "", credit: null, team: [], partner: null },
    }),
    makeAgent(10, {
      title: "Alpha feature",
      status: "error",
      engineStatus: "error",
      model: "gemini-4-neon",
      provider: "acp-agy",
      pr: { url: "https://github.com/o/r/pull/810", number: 810, state: "open", attention: "changes_requested", checks: "passing", review: "changes_requested" },
    }),
    makeAgent(11, {
      title: "Beta feature",
      status: "active",
      engineStatus: "active",
      model: "claude-opus-5-5",
      provider: "claude-code",
      pr: { url: "https://github.com/o/r/pull/811", number: 811, state: "open", attention: "review_requested", checks: "passing", review: "review_required" },
    }),
  ];
  const proj = {
    ...sampleProject,
    slug: "cedar-flow",
    lead: { address: "lead:cedar-flow", threadId: "thr-lead", status: "idle", mon: null, persona: { name: "Nora", title: "Lead", image: "", credit: null, team: [], partner: null } },
    prs: [
      { number: 810, url: "https://github.com/o/r/pull/810", state: "open", checks: "passing", review: "changes_requested", attention: "changes_requested" },
      { number: 811, url: "https://github.com/o/r/pull/811", state: "open", checks: "passing", review: "review_required", attention: "review_requested" },
      { number: 812, url: "https://github.com/o/r/pull/812", state: "open", checks: "failing", review: "review_required", attention: "checks_failed" },
    ],
    handedOff: [],
  };
  const cedarRoster = roster.map((a) => ({ ...a, project: "cedar-flow", address: a.address.replace("preview-env", "cedar-flow") }));
  const lanes = buildLanes(cedarRoster as never, undefined).get("cedar-flow") ?? [];
  const flow = buildThreadFlow({
    project: proj as never,
    lanes,
    workstreams: [
      { id: "w10", stage: "building", backTo: true, title: "Alpha feature", taskId: null, taskTitle: null, taskColumn: null, threadId: "thr-10", address: "thread:cedar-flow:10", actor: "thread 10", pr: null, condition: "blocked", conditionTone: "bad", needsYou: false, blocked: true, failed: false, running: false, idle: false, itemId: null, scopeTaskId: null, since: null },
      { id: "w11", stage: "in review", backTo: false, title: "Beta feature", taskId: null, taskTitle: null, taskColumn: null, threadId: "thr-11", address: "thread:cedar-flow:11", actor: "thread 11", pr: null, condition: "running", conditionTone: "ok", needsYou: false, blocked: false, failed: false, running: true, idle: false, itemId: null, scopeTaskId: null, since: null },
    ],
    now: NOW,
  });

  const html = renderToStaticMarkup(h(ThreadFlow, { model: flow })).replace(/<style[\s\S]*?<\/style>/g, "");
  assert.ok(!html.includes("data-flow-group="), "no nested flow:lead group inside ThreadFlow");
  assert.ok(html.includes('data-flow-node="lead"'), "renders clickable lead node card");
  assert.ok(html.includes('data-flow-edge="lead-thread"'), "renders curved lead-to-thread connectors");
  assert.ok(html.includes('data-flow-edge="thread-output"'), "renders thread-to-output arrows");
  assert.ok(html.includes('stroke-dasharray="3 2"'), "renders dotted arrows for waiting PRs");
  assert.ok(html.includes("Project outputs (1)"), "keeps unowned PR under Project outputs below the flow");
  assert.doesNotMatch(threadFlowCss, /:has\(/, "no :has() in threadFlowCss");

  const leadPos = html.indexOf('data-flow-node="lead"');
  const t10Pos = html.indexOf('data-flow-thread="thread:cedar-flow:10"');
  const pr810Pos = html.indexOf('data-flow-output="pr:https://github.com/o/r/pull/810"');
  const t11Pos = html.indexOf('data-flow-thread="thread:cedar-flow:11"');
  const pr811Pos = html.indexOf('data-flow-output="pr:https://github.com/o/r/pull/811"');
  const projOutPos = html.indexOf('data-flow-row="lead-outputs"');
  assert.ok(leadPos > 0 && t10Pos > leadPos && pr810Pos > t10Pos && t11Pos > pr810Pos && pr811Pos > t11Pos && projOutPos > pr811Pos, "flow order: lead -> thread 10 -> PR #810 -> thread 11 -> PR #811 -> Project outputs");

  const cardHtml = renderToStaticMarkup(
    h(MoveProjects, {
      projects: [proj as never],
      roster: cedarRoster as never,
      lanes: buildLanes(cedarRoster as never, undefined),
      queue: [],
      reviews: [],
      now: NOW,
      cos: "Ada",
      after() {},
      openProject() {},
      expandOnOpen: "cedar-flow",
      picked: null,
      onPick() {},
    }),
  ).replace(/<style[\s\S]*?<\/style>/g, "");
  assert.ok(cardHtml.includes('data-fold-section="workstreams" data-fold-open="true" data-fold-bar="true"'), "Workstreams uses the boxed section bar");
  assert.ok(cardHtml.includes('data-fold-section="thread-flow" data-fold-open="true" data-fold-bar="true"'), "Thread flow uses the boxed section bar");
  assert.ok(cardHtml.includes('data-fold-section="prs" data-fold-open="false" data-fold-bar="true"'), "Open PRs uses the boxed section bar");
  assert.doesNotMatch(projectExpandCss, /\.pe-sec\s*\+\s*\.pe-sec/, "no horizontal divider lines between expanded project sections");
  assert.ok(!cardHtml.includes("flow:lead"), "no flow:lead fold key remains");

  const mem = new Map<string, string>();
  const store = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  };
  saveCollapsed(projectFoldsKey("cedar-flow"), new Set(["c:thread-flow"]), store);
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: store, configurable: true });
  try {
    const folded = renderToStaticMarkup(
      h(MoveProjects, {
        projects: [proj as never],
        roster: cedarRoster as never,
        lanes: buildLanes(cedarRoster as never, undefined),
        queue: [],
        reviews: [],
        now: NOW,
        cos: "Ada",
        after() {},
        openProject() {},
        expandOnOpen: "cedar-flow",
        picked: null,
        onPick() {},
      }),
    ).replace(/<style[\s\S]*?<\/style>/g, "");
    assert.ok(folded.includes('data-fold-section="thread-flow" data-fold-open="false" data-fold-bar="true"'), "Thread flow bar persists folded under existing thread-flow fold key");
    assert.equal((folded.match(/data-flow-node=/g) ?? []).length, 0, "folded Thread flow mounts zero flow nodes");
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("buildThreadFlow resolves missing thread titles via taskId/PR/workstream taskTitle and wraps crowded badges on node cards", () => {
  const prUrl = "https://github.com/o/r/pull/9139";
  const roster = [
    makeAgent("lead"),
    makeAgent(139, {
      title: null,
      branch: null,
      taskId: "t-parked",
      status: "error",
      engineStatus: "error",
      model: "claude-opus-5-5",
      provider: "claude-code",
      pr: { url: prUrl, number: 9139, state: "open", attention: "changes_requested", checks: "failing", review: "changes_requested" },
    }),
  ];
  const proj = {
    ...sampleProject,
    prs: [{ number: 9139, url: prUrl, state: "open", checks: "failing", review: "changes_requested", attention: "changes_requested" }],
    handedOff: [],
  };
  const boardTasks = [
    {
      id: "t-parked",
      project: "preview-env",
      title: "Frontend · Take over the synthetic queued-send stack",
      state: "open",
      step: null,
      column: "in_progress",
      derived: "in_progress",
      since: NOW - HOUR,
      why: "",
      hand: null,
      sig: "s",
      threads: [],
      prs: [{ url: prUrl, number: 9139, state: "open", checks: "failing", review: "changes_requested", attention: "changes_requested", wait: null, at: NOW - HOUR, thread: "thread:preview-env:139", source: "github" }],
      deliverables: [],
      cards: [],
    },
  ];
  const lanes = buildLanes(roster as never, undefined).get("preview-env") ?? [];
  const flow = buildThreadFlow({
    project: proj as never,
    lanes,
    boardTasks: boardTasks as never,
    workstreams: [
      { id: "w139", stage: "building", backTo: true, title: "Frontend · Take over the synthetic queued-send stack", taskId: "t-parked", taskTitle: "Frontend · Take over the synthetic queued-send stack", taskColumn: "in_progress", threadId: "thr-139", address: "thread:preview-env:139", actor: "thread 139", pr: null, condition: "blocked", conditionTone: "bad", needsYou: false, blocked: true, failed: false, running: false, idle: false, itemId: null, scopeTaskId: null, since: null },
    ],
    now: NOW,
  });

  assert.equal(flow.threads[0]?.title, "Frontend · Take over the synthetic queued-send stack", "falls back to board task / PR task title when agent.title is null");
  const html = renderToStaticMarkup(h(ThreadFlow, { model: flow })).replace(/<style[\s\S]*?<\/style>/g, "");
  assert.ok(html.includes('class="tf-node-title" title="Frontend · Take over the synthetic queued-send stack">Frontend · Take over the synthetic queued-send stack<'), "renders thread title inside .tf-node-title");
  assert.match(threadFlowCss, /\.tf-node-top\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(threadFlowCss, /\.tf-node-head\[data-has-title="true"\]\s*\{[^}]*min-width:\s*min\(224px,\s*100%\)/);
  assert.match(threadFlowCss, /\.tf-node-meta\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(threadFlowCss, /\.tf-out-btn\s*\{[^}]*flex-wrap:\s*wrap/);
});

test("formatWaitsMetrics, formatOpenPrsMetrics, and formatDeliverablesMetrics summarize each section", () => {
  const wait = (kind: string) => ({ source: "live" as const, kind, ref: null, who: null, label: null, since: null, unchanged: false, note: null });
  const stale = (id: string) => ({ id, who: "lead:alpha", label: "ping", since: NOW - 2 * DAY, expired: false });
  assert.equal(formatWaitsMetrics([wait("owner"), wait("pr")], []), "1 on you · 1 PR");
  assert.equal(
    formatWaitsMetrics([wait("card"), wait("merge"), wait("pr-blocked"), wait("ci"), wait("lead"), wait("reply"), wait("reply")], [stale("s1")]),
    "1 on you · 2 PRs · 1 CI · 1 lead · 2 replies · 1 folded",
  );
  assert.equal(formatWaitsMetrics([], [stale("s1"), stale("s2")]), "2 folded");

  const pr = (over: Partial<{ state: string; checks: string | null; review: string | null; attention: string | null }>) => ({
    pr: { number: 1, url: "https://github.com/example-org/repo/pull/1", state: "open", checks: "passing", review: null, attention: null, ...over },
  });
  assert.equal(formatOpenPrsMetrics([], 0), "none open");
  assert.equal(
    formatOpenPrsMetrics(
      [
        pr({ checks: "failing" }),
        pr({ checks: "failing" }),
        pr({ attention: "checks_failed" }),
        pr({ review: "changes_requested" }),
        pr({ review: "approved" }),
        pr({ review: "approved" }),
      ],
      0,
    ),
    "3 checks failing · 1 changes asked · 2 approved",
  );
  assert.equal(
    formatOpenPrsMetrics(
      [
        pr({ attention: "conflicts" }),
        pr({ attention: "blocked" }),
        pr({ attention: "ready_to_merge" }),
        pr({ review: "review_required" }),
        pr({ checks: "pending" }),
        pr({ state: "draft" }),
        pr({}),
      ],
      2,
    ),
    "1 conflicts · 1 blocked · 1 ready to merge · 1 in review · 1 checks running · 1 draft · 1 open · 2 handed off",
  );

  assert.equal(
    formatDeliverablesMetrics([
      { state: "review" },
      { state: "review" },
      ...Array.from({ length: 21 }, () => ({ state: "approved" as const })),
      { state: "withdrawn" },
    ]),
    "2 in review · 21 approved",
  );
  assert.equal(
    formatDeliverablesMetrics([{ state: "changes" }, { state: "approved" }]),
    "1 changes asked · 1 approved",
  );
});

test("Workstreams group rows draw a grey git-graph rail with stage-colored nodes, curved branches, and no tail below the last row", () => {
  const lanes = buildLanes(sampleRoster as never, undefined);
  const html = renderToStaticMarkup(
    h(MoveProjects, {
      projects: [sampleProject as never],
      roster: sampleRoster as never,
      lanes,
      queue: [],
      reviews: [],
      deliverables: [sampleDeliverable] as never,
      now: NOW,
      cos: "Ada",
      after() {},
      openProject() {},
      expandOnOpen: "preview-env",
      picked: null,
      onPick() {},
    }),
  ).replace(/<style[\s\S]*?<\/style>/g, "");

  assert.ok(html.includes('data-ws-graph="true"'), "workstream group body uses git-graph mode");
  const items = html.match(/data-ws-graph-item="/g) ?? [];
  const lastItems = html.match(/data-ws-graph-last="true"/g) ?? [];
  const throughStems = html.match(/data-ws-rail-stem="through"/g) ?? [];
  const endStems = html.match(/data-ws-rail-stem="end"/g) ?? [];
  const dots = html.match(/class="ws-graph-dot"/g) ?? [];
  assert.ok(items.length >= 2, "renders multiple workstream graph rows");
  assert.equal(dots.length, items.length, "one stage-colored node dot per workstream row");
  assert.equal(throughStems.length, items.length - lastItems.length, "non-last rows draw rail stem through full height");
  assert.equal(endStems.length, lastItems.length, "rail ends at the last row's node with no tail below it");
  assert.ok(html.includes('data-ws-rail-branch=""'), "draws curved branch from rail into each row");
  assert.doesNotMatch(workstreamCss, /:has\(/, "no :has() in workstreamCss");
});

test("clicking a Deliverables row in an opened project card opens that deliverable in the right rail DockedSheet", async (t) => {
  const dom = installDom();
  t.after(() => dom.cleanup());
  const lanes = buildLanes(sampleRoster as never, undefined);
  const view = await dom.mount(
    h(MoveProjects, {
      projects: [sampleProject as never],
      roster: sampleRoster as never,
      lanes,
      queue: [],
      reviews: [],
      deliverables: [sampleDeliverable] as never,
      now: NOW,
      cos: "Ada",
      after() {},
      openProject() {},
      expandOnOpen: "preview-env",
      picked: null,
      onPick() {},
    }),
  );

  const delivToggle = view.container.querySelector('[data-fold-toggle="deliverable"]') as HTMLElement | null;
  assert.ok(delivToggle, "Deliverables fold bar renders");
  flushSync(() => delivToggle.click());

  const delivRow = view.container.querySelector('[data-expand-deliverable="v-1"]') as HTMLElement | null;
  assert.ok(delivRow, "Deliverables row mounts after opening bar");
  assert.equal(view.container.querySelector('[data-ask-sheet="v-1"]'), null, "sheet is closed before click");

  flushSync(() => delivRow.click());
  const sheet = view.container.querySelector('[data-ask-sheet="v-1"]') as HTMLElement | null;
  assert.ok(sheet, "clicking Deliverables row opens DockedSheet for that deliverable in the rail");
  assert.ok(sheet.textContent?.includes("Slot 05 lead time, revision 3"), "rail sheet renders the deliverable's title");

  const backBtn = sheet.querySelector('[data-sheet-back]') as HTMLElement | null;
  assert.ok(backBtn, "rail sheet has a Back button to close it");
  flushSync(() => backBtn.click());
  assert.equal(view.container.querySelector('[data-ask-sheet="v-1"]'), null, "sheet stays open until closed by Back");
});

test("Workstreams, Open PRs, and Deliverables bodies carry the height cap while Thread flow stays uncapped", () => {
  const storeData = new Map<string, string>();
  const store = {
    getItem: (k: string) => storeData.get(k) ?? null,
    setItem: (k: string, v: string) => void storeData.set(k, v),
    removeItem: (k: string) => void storeData.delete(k),
  };
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: store, configurable: true });
  try {
    const lanes = buildLanes(sampleRoster as never, undefined);
    const render = (phone = false) =>
      renderToStaticMarkup(
        h(MoveProjects, {
          projects: [sampleProject as never],
          roster: sampleRoster as never,
          lanes,
          queue: [{ kind: "card", card, project: "preview-env", at: NOW - HOUR, title: card.title, id: card.id }] as never,
          reviews: [],
          deliverables: [sampleDeliverable] as never,
          now: NOW,
          cos: "Ada",
          phone,
          after() {},
          openProject() {},
          expandOnOpen: "preview-env",
          picked: null,
          onPick() {},
        }),
      ).replace(/<style[\s\S]*?<\/style>/g, "");

    const sectionBlock = (html: string, id: string) => {
      const start = html.indexOf(`data-fold-section="${id}"`);
      assert.ok(start >= 0, `${id} section renders`);
      const end = html.indexOf("</section>", start);
      assert.ok(end > start, `${id} section closes`);
      return html.slice(start, end);
    };

    const freshHtml = render(false);
    assert.ok(!sectionBlock(freshHtml, "prs").includes("pe-bar-body"), "closed Open PRs mounts no capped body");
    assert.ok(!sectionBlock(freshHtml, "deliverable").includes("pe-bar-body"), "closed Deliverables mounts no capped body");
    assert.ok(sectionBlock(freshHtml, "workstreams").includes('class="pe-bar-body" data-fold-capped="true"'), "Workstreams body carries the height cap");
    assert.ok(sectionBlock(freshHtml, "thread-flow").includes('class="pe-bar-body"'), "Thread flow body mounts when open");
    assert.ok(!sectionBlock(freshHtml, "thread-flow").includes("data-fold-capped"), "Thread flow body stays uncapped");

    saveCollapsed(projectFoldsKey("preview-env"), new Set(["o:waits", "o:prs", "o:deliverable"]), store);
    const openHtml = render(false);
    for (const id of ["workstreams", "prs", "deliverable"]) {
      assert.ok(sectionBlock(openHtml, id).includes('class="pe-bar-body" data-fold-capped="true"'), `${id} body carries the height cap when open`);
    }
    for (const id of ["thread-flow", "needs", "waits"]) {
      const block = sectionBlock(openHtml, id);
      assert.ok(block.includes('class="pe-bar-body"'), `${id} body mounts when open`);
      assert.ok(!block.includes("data-fold-capped"), `${id} body stays uncapped`);
    }

    const phoneHtml = render(true);
    for (const id of ["workstreams", "prs", "deliverable"]) {
      assert.ok(sectionBlock(phoneHtml, id).includes('class="pe-bar-body" data-phone="true" data-fold-capped="true"'), `${id} body carries phone and cap markers`);
    }
    assert.ok(!sectionBlock(phoneHtml, "thread-flow").includes("data-fold-capped"), "Thread flow stays uncapped on phone");

    const uncappedRule = foldBarCss.match(/\[data-fold-bar="true"\] \.pe-bar-body \{([^}]*)\}/)?.[1] ?? "";
    assert.doesNotMatch(uncappedRule, /max-height|overflow-y/, "uncapped section bodies have no max-height or inner scroll");

    const cappedRule = foldBarCss.match(/\[data-fold-bar="true"\] \.pe-bar-body\[data-fold-capped="true"\] \{([^}]*)\}/)?.[1] ?? "";
    assert.match(cappedRule, /max-height:\s*min\(60vh,\s*560px\);/, "desktop cap is min(60vh, 560px)");
    assert.match(cappedRule, /overflow-y:\s*auto;/, "capped body scrolls vertically");
    assert.match(cappedRule, /overflow-x:\s*hidden;/, "capped body prevents horizontal scroll");
    assert.match(cappedRule, /overscroll-behavior:\s*contain;/, "capped body prevents scroll chaining");
    assert.match(cappedRule, /scrollbar-width:\s*thin;/, "capped body uses a thin scrollbar");
    assert.match(foldBarCss, /max-height:\s*min\(55dvh,\s*480px\);/, "phone cap is min(55dvh, 480px)");
    assert.doesNotMatch(foldBarCss, /#[0-9a-f]{3,8}\b|\brgba?\(|\boklch\(/i, "foldBarCss uses theme tokens with no colour literals");
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("Thread flow restores only this project's order and appends newly discovered workers", (t) => {
  const model = {
    lead: null, resolvedCount: 0, resolvedRecent: [],
    threads: ["a", "b", "c"].map(threadId => ({
      threadId, address: threadId, num: threadId, title: threadId, tooltip: null,
      state: "idle" as const, waitLabel: null, model: null, outputs: [], threadDeps: [],
    })),
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => key === "orch:thread-order:demo" ? '["b","retired","a"]' : null,
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const rows = (project: string) => Array.from(
    renderToStaticMarkup(h(ThreadFlow, { project, model })).matchAll(/data-flow-row="([^"]+)"/g),
    match => match[1],
  );
  assert.deepEqual(rows("demo"), ["b", "a", "c"]);
  assert.deepEqual(rows("other"), ["a", "b", "c"]);
});

test("expanded project shows its pool slots with cpu memory summary and hover detail", () => {
  const lanes = buildLanes(sampleRoster as never, undefined);
  const slot = {
    slot: 7, status: "leased", state: "working", holder: "thr-1", branch: "feat/x", leasedAt: (NOW - 3600_000) / 1000,
    quarantined: false, reason: null, path: "/srv/pools/7/demo-app", activityAt: NOW - 600_000,
    sizeBytes: 2 * 2 ** 30, large: false, checkout: true, project: "preview-env",
    procCpuPct: 41.5, procRssKb: Math.round(2.3 * 1048576), procCount: 4,
    topProcesses: [{ name: "node", cpuPct: 30 }, { name: "jest", cpuPct: 11.5 }], ancestorThreads: ["thr-1"],
  };
  const html = renderToStaticMarkup(
    h(MoveProjects, {
      projects: [sampleProject as never],
      roster: sampleRoster as never,
      lanes,
      queue: [],
      reviews: [],
      now: NOW,
      cos: "Ada",
      after() {},
      openProject() {},
      expandOnOpen: "preview-env",
      picked: null,
      onPick() {},
      poolInitial: { slots: [slot, { ...slot, slot: 8, project: "other-proj" }], takenAt: NOW },
    } as never),
  );
  const visible = html.replace(/<[^>]+>/g, " ");
  assert.ok(html.includes('data-expand-section="pool"'), "pool section renders");
  assert.ok(visible.includes("1 slots") && visible.includes("41.5% CPU"), "project summary shows slots cpu memory");
  assert.ok(html.includes("CPU 41.5%"), "hover detail shows cpu");
  assert.ok(html.includes("node 30%"), "hover detail shows top process");
  const noneHtml = renderToStaticMarkup(
    h(MoveProjects, {
      projects: [sampleProject as never], roster: sampleRoster as never, lanes, queue: [], reviews: [], now: NOW, cos: "Ada",
      after() {}, openProject() {}, expandOnOpen: "preview-env", picked: null, onPick() {},
      poolInitial: { slots: [{ ...slot, project: "other-proj" }], takenAt: NOW },
    } as never),
  ).replace(/<[^>]+>/g, " ");
  assert.ok(noneHtml.includes("no pool slots"), "project with none says so plainly");
});
