import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "test") continue;
      out.push(...sourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(name) && name !== "shots.ts") out.push(full);
  }
  return out;
}

test("factory sources use no filesystem writes, shell spawning, or unlisted binaries", () => {
  const banned = /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync)\b/;
  const spawnPattern = /\b(spawn|spawnSync|exec|execSync|execFileSync|fork)\s*\(/;
  const allowed = new Set(["df", "docker", "du", "nice", "ionice"]);
  for (const file of sourceFiles(root)) {
    const text = readFileSync(file, "utf8");
    const cacheWrites = text.match(/writeFile\(SIZE_CACHE_PATH/g) ?? [];
    assert.ok(cacheWrites.length <= 1, `${file}: only the size cache may write`);
    assert.equal((text.match(/mkdir\(join\(SIZE_CACHE_PATH/g) ?? []).length, cacheWrites.length === 1 ? 1 : 0, `${file}: mkdir only for the size cache`);
    const scrubbed = file.endsWith("core/read.ts")
      ? text.replace(/writeFile\(SIZE_CACHE_PATH[^;]*;/, "").replace(/mkdir\(join\(SIZE_CACHE_PATH[^;]*;/, "").replace(/\bwriteFile\b/g, "").replace(/\bmkdir\b/g, "")
      : text;
    assert.doesNotMatch(scrubbed, banned, file);
    const withoutExecFileImport = text.replace(/execFile/g, "");
    assert.doesNotMatch(withoutExecFileImport, spawnPattern, file);
    for (const match of text.matchAll(/\brun\("([^"]+)"/g)) assert.ok(allowed.has(match[1]!), `${file}: binary ${match[1]}`);
    for (const match of text.matchAll(/\bdockerText\(|dfText\(/g)) assert.ok(match[0].length > 0);
    assert.doesNotMatch(text, /\/environ\b/, `${file}: must never open process environ`);
  }
});

test("docker ENOENT surfaces as unavailable, and qa queue parsers read the runner files", async () => {
  const { unavailableReason } = await import("../core/read.ts");
  assert.match(unavailableReason(Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" })).reason, /not found/);
  const { parseQaQueue, parseQaRuns } = await import("../core/parse.ts");
  assert.deepEqual(parseQaQueue("13482 d314ad579d9\nnot a line\n"), [{ pr: "13482", sha: "d314ad579d9" }]);
  const runs = [
    "09:12Z lane719 start 13482 d314ad579d9 home=/dev/shm/receipts/lane719",
    "09:24Z 13482 d314ad579d9 POST rc=0 https://example.test/pull/13482 test-receipt: posted",
    "09:25Z lane719 finished 13482 rc=0 wall=768s home removed",
    "09:25Z lane726 start 13478 aa46c84e8a1 home=/dev/shm/receipts/lane726",
    "09:26Z 13478 aa46c84e8a1 RUN_FAIL rc=1 heavy-run failed",
  ].join("\n");
  const parsed = parseQaRuns(runs);
  assert.deepEqual(parsed.running, [{ lane: "lane726", pr: "13478", sha: "aa46c84e8a1", home: "/dev/shm/receipts/lane726", startedAt: "09:25Z" }]);
  assert.deepEqual(parsed.results.map((r) => r.outcome), ["posted", "pass"]);
});

test("empty settings degrade pool preview and qa panels instead of throwing", async () => {
  const { readFactoryHost } = await import("../core/read.ts");
  const snapshot = await readFactoryHost({ allowDu: false });
  assert.equal(snapshot.pool.ok, false);
  assert.match(snapshot.pool.ok ? "" : snapshot.pool.reason, /not configured/);
  assert.equal(snapshot.preview.ok, false);
  assert.equal(snapshot.qaQueue.ok, false);
});
