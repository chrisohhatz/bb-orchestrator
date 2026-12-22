import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { shownTabs, shownUntilUsed } from "../app/hidden-tabs.ts";

const app = readFileSync(new URL("../app.tsx", import.meta.url), "utf8");
const server = readFileSync(new URL("../server.ts", import.meta.url), "utf8");

const VIEWS = [
  { id: "deliverables", label: "Deliverables" },
  { id: "projects", label: "Projects" },
  { id: "open-prs", label: "Open PRs" },
  { id: "board", label: "Activity" },
];
const ALL = VIEWS.map((v) => v.id);
const ids = (hidden: string[], onPanes: string[] = ["deliverables"]) =>
  shownTabs(VIEWS, new Set(hidden), new Set(onPanes)).map((v) => v.id);

test("hiddenTabs hides non-place tabs cleanly and app wires shownTabs without scopeWaiting", () => {
  assert.deepEqual(ids(["open-prs"]), ["deliverables", "projects", "board"]);
  assert.deepEqual(ids(["open-prs", "activity"]), ["deliverables", "projects"]);
  assert.match(app, /const visible = shownTabs\(VIEWS, new Set\(config\.data\?\.hiddenTabs \?\? \[\]\), new Set\(panes\(layout\.root\)\.map\(\(p\) => p\.route\.view\)\), inUse, PLACES\);/);
  assert.doesNotMatch(app, /scopeWaiting/);
  assert.match(app, /const badges = tabBadges\(phone, queue, reviews, needs\.data, reviewCount\)[\s\S]*projects: badges\.projects \|\| /);
});

test("hiding every tab shows them all; a pane left on a hidden tab moves to one that shows", () => {
  assert.deepEqual(ids(ALL), ALL);
  assert.match(app, /setRoute\(l, p\.id, rootOf\(visible\[0\]!\.id\)\)/);
});

test("the setting is empty by default and matched case-insensitively against ids and labels", () => {
  assert.match(server, /hiddenTabs: \{ type: "string", [^\n]*default: "" \}/);
  assert.match(server, /hiddenTabs: cfg\.hiddenTabs\.split\(","\)\.map\(\(t\) => t\.trim\(\)\.toLowerCase\(\)\)\.filter\(Boolean\)/);
  assert.deepEqual(ids([]), ALL, "empty: every tab");
  assert.deepEqual(ids(["activity", "open prs"]), ["deliverables", "projects"], "lower-cased labels match");
});

test("the CodeRabbit tab (2026-11-18) is listed, shown once set up (2026-11-20), and hidden by hiddenTabs: coderabbit", () => {
  assert.match(app, /\{ id: "coderabbit", subPath: "coderabbit", label: "CodeRabbit" \}/);
  const views = [...VIEWS, { id: "coderabbit", label: "CodeRabbit" }];
  const on = new Set(["coderabbit"]);
  assert.ok(!shownTabs(views, new Set(["coderabbit"]), new Set(["deliverables"]), on).some((v) => v.id === "coderabbit"), "hidden by name even when set up");
  assert.ok(shownTabs(views, new Set(), new Set(["deliverables"]), on).some((v) => v.id === "coderabbit"), "shown once set up");
  assert.ok(!shownTabs(views, new Set(), new Set(["deliverables"])).some((v) => v.id === "coderabbit"), "not set up: hidden");
});

test("hiddenTabs never hides the four places (Home first, step 2): it applies to the rest", () => {
  const views = [{ id: "home", label: "Home" }, { id: "chat", label: "Chat" }, { id: "rules", label: "Rules" }];
  const keep = new Set(["home", "chat"]);
  assert.deepEqual(shownTabs(views, new Set(["home", "chat", "rules"]), new Set(["home"]), new Set(), keep).map((v) => v.id), ["home", "chat"]);
  assert.match(app, /const PLACES = new Set\(\[\.\.\.MAIN\.map\(\(m\) => m\.id\), "alerts", "open-prs"\]\);/);
});

test("the Factory tab hides by default and shows when showFactory is on", () => {
  const views = [...VIEWS, { id: "factory", label: "Factory" }];
  const on = new Set(shownUntilUsed({ boards: 0, queueSetUp: false, gameboy: false, cloud: false, factory: true }));
  assert.ok(shownTabs(views, new Set(), new Set(["deliverables"]), on).some((v) => v.id === "factory"));
  const off = new Set(shownUntilUsed({ boards: 0, queueSetUp: false, gameboy: false, cloud: false, factory: false }));
  assert.ok(!shownTabs(views, new Set(), new Set(["deliverables"]), off).some((v) => v.id === "factory"));
  assert.match(server, /showFactory: \{ type: "boolean", label: "Tools: Factory", default: false \}/);
  assert.match(app, /\{ id: "factory", subPath: "factory", label: "Factory" \}/);
});
