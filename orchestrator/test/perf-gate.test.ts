import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
// @ts-expect-error a plain .mjs module of the e2e gate
import { median, runFailures } from "./e2e/perf-budget.mjs";
import { testScratchDir } from "./scratch.ts";

const SCRATCH = testScratchDir();
mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "perf-gate-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const path = (keyP95Ms: number) => ({ keyP95Ms, shownMs: 40, longestTaskMs: 90, sent: true, typed: true });
const run = (keyP95Ms: number, extra: object = {}) => ({ at: `t${keyP95Ms}`, composer: path(keyP95Ms), cmdk: path(keyP95Ms), pageErrors: 0, consoleErrors: 0, ...extra });
const judge = (before: object[], afterRuns: object[]) => {
  const files = (side: string, runs: object[]) =>
    runs.map((r, i) => {
      const f = join(dir, `${side}-${i}-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(f, JSON.stringify(r));
      return f;
    });
  return spawnSync(process.execPath, ["test/e2e/perf-median.mjs", "--before", ...files("b", before), "--after", ...files("a", afterRuns)], { encoding: "utf8" });
};

test("the median is the true middle: with half the runs over budget it is over budget", () => {
  assert.equal(median([40, 44, 49, 80, 95, 110]), 64.5, "the lower middle (49) would pass a 50 ms budget");
  assert.equal(median([30, 10, 20]), 20);
  assert.equal(median([10, null]), Number.POSITIVE_INFINITY, "a message never shown is slower than any shown");
  const r = judge([run(40)], [run(40), run(44), run(49), run(80), run(95), run(110)]);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /FAIL composer: key p95/);
});

test("a run that errored or dropped typed characters is left out, never judged", () => {
  assert.deepEqual(runFailures(run(40)), []);
  assert.deepEqual(runFailures(run(40, { consoleErrors: 2 })), ["console errors: 2"]);
  assert.deepEqual(runFailures(run(40, { pageErrors: 1 })), ["page errors: 1"]);
  assert.deepEqual(runFailures({ ...run(40), cmdk: { ...path(40), typed: false } }), ["⌘K: typed text dropped"]);
  assert.deepEqual(runFailures({ ...run(40), cmdk: undefined }), ["incomplete"]);
  assert.deepEqual(runFailures({ composer: path(40), cmdk: path(40) }), ["page errors: not recorded", "console errors: not recorded"], "a perf.json without its error record can't be judged");
  const five = [run(30), run(31), run(32), run(33), run(34)];
  assert.equal(judge([run(40)], five).status, 0, "five clean runs under budget pass");
  const r = judge([run(40)], [...five.slice(0, 4), run(10, { consoleErrors: 3 })]);
  assert.equal(r.status, 1, "an errored run doesn't make up the five");
  assert.match(r.stdout, /left out: after run at t10 \(console errors: 3\)/);
  assert.match(r.stdout, /FAIL at least 5 judged runs of the branch/);
});

test("the arming checks need an answer button to be there: none at all fails", () => {
  const src = readFileSync("test/e2e/projects-gate.mjs", "utf8");
  const arm = src.slice(src.indexOf("async function armChecks"), src.indexOf("/** Keydown to the next frame"));
  assert.doesNotMatch(arm, /return null/, "no element must not read as a pass");
  assert.match(arm, /check\("arming: the rail's answer buttons arm", rail\.armed, rail\);/);
  assert.match(arm, /check\("arming: the feed's answer buttons arm", feed\.armed, feed\);/);
  assert.match(arm, /check\("arming: the rail has an ask to open in a sheet", asked\)/);
  assert.match(arm, /armed\.armed && gap !== null/);
});

test("perf.json is written after the run's error checks, with its failures", () => {
  const src = readFileSync("test/e2e/projects-gate.mjs", "utf8");
  const write = src.indexOf("writeFileSync(`${out}/perf.json`");
  assert.ok(write > src.indexOf('check("no console errors"'), "written once the errors are known");
  assert.match(src.slice(src.lastIndexOf("if (perfRun)", write), write), /perfRun\.failed = runFailures\(perfRun\)/);
});
