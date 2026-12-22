import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium } from "playwright-core";
import { cleanTsx, importTsx, stubSdkApp } from "../test/tsx-render.ts";
import * as sdkApp from "../test/sdk-app-stub.ts";
import factoryHost from "./host.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { groupThreads, type FactoryAgent } from "./server.ts";
import { attributeSlot } from "./core/parse.ts";
import type { FactorySnapshot } from "./contract.ts";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = join(ROOT, "shots");
const ORIGIN = "http://factory-shots.test";

function bbPage(): { dir: string; head: string } {
  for (const bin of (process.env.PATH ?? "").split(delimiter).map((d) => join(d, "bb"))) {
    if (!existsSync(bin)) continue;
    for (let d = dirname(realpathSync(bin)); d !== dirname(d); d = dirname(d)) {
      const index = join(d, "app", "dist", "index.html");
      if (!existsSync(index)) continue;
      const links = readFileSync(index, "utf8").match(/<link[^>]*rel="stylesheet"[^>]*>/g) ?? [];
      if (links.length) return { dir: join(d, "app", "dist"), head: links.join("") };
    }
  }
  throw new Error("no bb CLI with its app build on PATH");
}

async function shot(browser: Awaited<ReturnType<typeof chromium.launch>>, name: string, markup: string, css: string, bb: { dir: string; head: string }, dark: boolean) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: dark ? "dark" : "light" });
  const page = await ctx.newPage();
  const html = `<!doctype html><html class="bb-app-shell-root${dark ? " dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">${bb.head}<style>${css}</style></head><body class="bb-app-shell" data-bb-plugin="orchestrator" data-orch=""><main>${markup}</main></body></html>`;
  await ctx.route(`${ORIGIN}/**`, (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path === "/") return r.fulfill({ contentType: "text/html; charset=utf-8", body: html });
    return path.startsWith("/assets/") && existsSync(join(bb.dir, path)) ? r.fulfill({ path: join(bb.dir, path) }) : r.abort();
  });
  await page.goto(`${ORIGIN}/`);
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>("[data-factory]");
    if (el) { el.style.height = "auto"; el.style.overflow = "visible"; }
    for (let node: HTMLElement | null = el; node; node = node.parentElement) { node.style.height = "auto"; node.style.maxHeight = "none"; node.style.overflow = "visible"; }
    document.documentElement.style.height = "auto";
    document.documentElement.style.overflow = "visible";
    for (const node of document.querySelectorAll<HTMLElement>("[data-factory] *")) {
      if (node.style.maxHeight === "" && getComputedStyle(node).maxHeight !== "none" && getComputedStyle(node).overflowY === "auto") { node.style.maxHeight = "none"; node.style.overflow = "visible"; }
    }
  });
  await page.screenshot({ path: join(OUT, name), fullPage: true });
  await ctx.close();
  console.log(name);
}

async function firstShot(browser: Awaited<ReturnType<typeof chromium.launch>>, name: string, markup: string, css: string, bb: { dir: string; head: string }, dark: boolean) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: dark ? "dark" : "light" });
  const page = await ctx.newPage();
  const html = `<!doctype html><html class="bb-app-shell-root${dark ? " dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">${bb.head}<style>${css}</style></head><body class="bb-app-shell" data-bb-plugin="orchestrator" data-orch=""><main>${markup}</main></body></html>`;
  await ctx.route(`${ORIGIN}/**`, (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path === "/") return r.fulfill({ contentType: "text/html; charset=utf-8", body: html });
    return path.startsWith("/assets/") && existsSync(join(bb.dir, path)) ? r.fulfill({ path: join(bb.dir, path) }) : r.abort();
  });
  await page.goto(`${ORIGIN}/`);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(OUT, name), fullPage: false });
  await ctx.close();
  console.log(name);
}

async function poolShot(browser: Awaited<ReturnType<typeof chromium.launch>>, name: string, markup: string, css: string, bb: { dir: string; head: string }, dark: boolean) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1200 }, colorScheme: dark ? "dark" : "light" });
  const page = await ctx.newPage();
  const html = `<!doctype html><html class="bb-app-shell-root${dark ? " dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">${bb.head}<style>${css}</style></head><body class="bb-app-shell" data-bb-plugin="orchestrator" data-orch=""><main>${markup}</main></body></html>`;
  await ctx.route(`${ORIGIN}/**`, (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path === "/") return r.fulfill({ contentType: "text/html; charset=utf-8", body: html });
    return path.startsWith("/assets/") && existsSync(join(bb.dir, path)) ? r.fulfill({ path: join(bb.dir, path) }) : r.abort();
  });
  await page.goto(`${ORIGIN}/`);
  await page.evaluate(() => document.fonts.ready);
  await page.locator('[data-factory-panel="Worktree pool"]').screenshot({ path: join(OUT, name) });
  await ctx.close();
  console.log(name);
}

async function main() {
  const started = Date.now();
  let hostSnapshot = await factoryHost.handlers["fx.read"](null);
  for (let attempt = 0; attempt < 12; attempt++) {
    const slots = hostSnapshot.pool.ok ? hostSnapshot.pool.data.slots : [];
    const sized = slots.filter((s) => s.sizeBytes !== null).length;
    if (sized >= 20) break;
    await new Promise((r) => setTimeout(r, 10000));
    hostSnapshot = await factoryHost.handlers["fx.read"](null);
  }
  const elapsed = Date.now() - started;
  console.log(`fx.read ms: ${elapsed}`);
  const run = promisify(execFile);
  const dbPath = process.env.FX_DB ?? "/home/ssm-user/.bb-machines/evosae.getbb.app/plugins/orchestrator/data.db";
  const query = async <T>(sql: string): Promise<T[]> => {
    const { stdout } = await run("sqlite3", ["-readonly", "-json", dbPath, sql], { timeout: 8000 });
    return JSON.parse(String(stdout) || "[]") as T[];
  };
  let threadsPanel: FactorySnapshot["threads"];
  let alarmsPanel: FactorySnapshot["alarms"];
  try {
    const agents = await query<FactoryAgent>("SELECT address, role, status, project, thread_id AS threadId, parent_thread_id AS parentThreadId FROM agents WHERE retired_at IS NULL ORDER BY created_at");
    threadsPanel = { ok: true, data: { groups: groupThreads(agents) } };
  } catch (e) {
    console.log(`threads sample fallback: ${e instanceof Error ? e.message : String(e)}`);
    threadsPanel = { ok: true, data: { groups: [{ lead: "lead:factory-visualizer", project: "factory-visualizer", active: 1, idle: 0, error: 0, total: 1, threads: [{ address: "thread:factory-visualizer:5", role: "thread", status: "active", project: "factory-visualizer", threadId: "thr_adntdc9cyv" }] }] } };
  }
  try {
    const rows = await query<{ id: string; level: string; at: number; snapshot: string }>("SELECT id, level, at, snapshot FROM alarms ORDER BY at DESC LIMIT 10");
    const keyFor: Record<string, string> = { disk: "diskPct", swap: "swapPct", memory: "memPct", cpu: "cpuPct" };
    alarmsPanel = { ok: true, data: { alarms: rows.map((row) => {
      let text = row.level;
      try {
        const s = JSON.parse(row.snapshot) as Record<string, unknown>;
        const wanted = row.level === "ok" ? Object.values(keyFor) : row.level.split("+").map((m) => keyFor[m]).filter(Boolean);
        const keys = wanted.length ? wanted : ["diskPct", "swapPct", "memPct", "cpuPct", "load1"];
        const parts = keys.filter((k) => typeof s[k] === "number").map((k) => `${k.replace("Pct", "")} ${s[k]}%`);
        if (typeof s.load1 === "number" && row.level === "ok") parts.push(`load ${s.load1}`);
        text = parts.length ? parts.join("; ") : row.level;
      } catch { text = row.level; }
      return { id: row.id, level: row.level, at: row.at, text };
    }) } };
  } catch (e) {
    console.log(`alarms sample fallback: ${e instanceof Error ? e.message : String(e)}`);
    alarmsPanel = { ok: true, data: { alarms: [] } };
  }
  const data: FactorySnapshot = {
    ...hostSnapshot,
    refreshMinutes: 5,
    hostId: "factory-box",
    hostName: "Factory box",
    threads: threadsPanel,
    alarms: alarmsPanel,
  };
  const unavailable: FactorySnapshot = {
    ...data,
    docker: { ok: false, reason: "docker not found (ENOENT)" },
    preview: { ok: false, reason: "serving identity receipt not found (ENOENT)" },
  };
  stubSdkApp("test/sdk-app-stub.ts");
  Object.assign(globalThis, { __bbPluginRuntime: { pluginSdkApp: sdkApp } });
  const { FactorySnapshotView } = await importTsx<typeof import("./app.tsx")>("factory/app.tsx");
  const { Look } = await importTsx<typeof import("../app/ui.tsx")>("app/ui.tsx");
  const css = readFileSync(join(ROOT, "dist", "app.css"), "utf8");
  const bb = bbPage();
  mkdirSync(OUT, { recursive: true });
  const render = (snapshot: FactorySnapshot, loading: boolean, selectedSlot?: number) => renderToStaticMarkup(h("div", null, h(Look), h(FactorySnapshotView, { data: snapshot, loading, onRefresh: () => {}, selectedSlot: selectedSlot ?? null })));
  const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
  try {
    await shot(browser, "factory-light.png", render(data, false), css, bb, false);
    await shot(browser, "factory-dark.png", render(data, false), css, bb, true);
    await shot(browser, "factory-unavailable.png", render(unavailable, false), css, bb, false);
    await shot(browser, "factory-refreshing.png", render(data, true), css, bb, false);
    await firstShot(browser, "factory-first-light.png", render(data, false), css, bb, false);
    await firstShot(browser, "factory-first-dark.png", render(data, false), css, bb, true);
    const workingSlot = data.pool.ok ? data.pool.data.slots.find((s) => s.state === "working")?.slot : undefined;
    await shot(browser, "factory-pool-hover.png", render(data, false, workingSlot), css, bb, false);
    await poolShot(browser, "factory-pool-light.png", render(data, false), css, bb, false);
    await poolShot(browser, "factory-pool-dark.png", render(data, false), css, bb, true);
    const { DesktopProjects } = await importTsx<typeof import("../app/desktop-projects.tsx")>("app/desktop-projects.tsx");
    const { desktopCss } = await importTsx<typeof import("../app/desktop-projects.tsx")>("app/desktop-projects.tsx");
    const fixtureProject = {
      slug: "fjord-mobile", priority: "normal", heldAt: null, archivedAt: null, mode: "active",
      lead: { address: "lead:fjord-mobile", threadId: "thr_lead_fm", status: "idle", mon: null },
      threads: 5, openPlans: 0,
      status: { by: "lead:fjord-mobile", goal: "Ship the mobile refresh", steps: [{ title: "Plan", state: "done" }, { title: "Build", state: "current" }, { title: "Ship", state: "next" }], waitingOn: { kind: "none", ref: null, label: null }, waits: [], blockers: [], updatedAt: data.takenAt - 3 * 3600_000 },
      monType: null,
      summary: { motion: "moving", threads: { working: 2, total: 5 }, leadWorking: false, needsYou: { count: 0, id: null, title: null, question: null, since: null }, waits: [], blockers: [], statusOutOfDate: false, done: null, last: { text: "Two threads building tests", at: data.takenAt - 60_000 }, leadIdleSince: data.takenAt - 600_000 },
      prs: [],
    };
    const projectsMarkup = (dark: boolean) => renderToStaticMarkup(h("div", null,
      h(Look),
      h("style", null, desktopCss),
      h(DesktopProjects, {
        projects: [fixtureProject], queue: [], reviews: [], now: data.takenAt, cos: "CoS",
        after() {}, openProject() {}, picked: null, onPick() {},
        poolInitial: data.pool.ok ? { slots: data.pool.data.slots, takenAt: data.takenAt } : undefined,
      } as never),
    ));
    await shot(browser, "projects-pool-light.png", projectsMarkup(false), css, bb, false);
    await shot(browser, "projects-pool-dark.png", projectsMarkup(true), css, bb, true);
    try {
      const agents = await query<FactoryAgent>("SELECT address, role, status, project, thread_id AS threadId, parent_thread_id AS parentThreadId FROM agents WHERE retired_at IS NULL ORDER BY created_at");
      const byThread = new Map<string, string>();
      for (const agent of agents) if (agent.project) byThread.set(agent.threadId, agent.project);
      const realSlots = data.pool.ok ? data.pool.data.slots.map((slot) => ({ ...slot, project: attributeSlot({ holder: slot.holder, branch: slot.branch, ancestorThreads: slot.ancestorThreads }, byThread) })) : [];
      const counts = new Map<string, number>();
      for (const slot of realSlots) if (slot.project) counts.set(slot.project, (counts.get(slot.project) ?? 0) + 1);
      const topProject = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (topProject && data.pool.ok) {
        const expandedMarkup = renderToStaticMarkup(h("div", null,
          h(Look), h("style", null, desktopCss),
          h(DesktopProjects, {
            projects: [{ ...fixtureProject, slug: topProject, lead: { address: `lead:${topProject}`, threadId: "thr_lead_fm", status: "idle", mon: null } }],
            queue: [], reviews: [], now: data.takenAt, cos: "CoS", after() {}, openProject() {}, picked: null, onPick() {},
            expandOnOpen: topProject,
            poolInitial: { slots: realSlots, takenAt: data.takenAt },
          } as never),
        ));
        await shot(browser, "projects-slot-light.png", expandedMarkup, css, bb, false);
        await shot(browser, "projects-slot-dark.png", expandedMarkup, css, bb, true);
        console.log(`slot shot project: ${topProject} (${counts.get(topProject)} slots)`);
      }
    } catch (e) { console.log(`slot shot skipped: ${e instanceof Error ? e.message : String(e)}`); }
  } finally {
    await browser.close();
    cleanTsx();
  }
}

await main();
