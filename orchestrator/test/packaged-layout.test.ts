// A git or marketplace install runs the built dist/server.js; this builds a copy of the tracked files and loads that bundle.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { GUIDE_IMAGE, WRITES } from "../contract.ts";
import { testScratchDir } from "./scratch.ts";

const PLUGIN = join(import.meta.dirname, "..");
const SCRATCH = testScratchDir();
mkdirSync(SCRATCH, { recursive: true });
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function packagedInstall(): string {
  const root = mkdtempSync(join(SCRATCH, "packaged-"));
  roots.push(root);
  const pkg = join(root, "orchestrator");
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: PLUGIN, encoding: "utf8" }).split("\0").filter(Boolean);
  for (const f of tracked) {
    if (!existsSync(join(PLUGIN, f))) continue;
    mkdirSync(dirname(join(pkg, f)), { recursive: true });
    cpSync(join(PLUGIN, f), join(pkg, f));
  }
  symlinkSync(join(PLUGIN, "node_modules"), join(pkg, "node_modules"));
  execFileSync("bb", ["plugin", "build", pkg], { stdio: "pipe" });
  assert.ok(existsSync(join(pkg, "dist", "server.js")), "the build wrote dist/server.js");
  return root;
}

type Route = (c: unknown) => Promise<Response>;

async function loadBuilt(root: string) {
  const pkg = join(root, "orchestrator");
  const projects = join(root, "projects");
  const repo = join(root, "repo");
  mkdirSync(join(projects, "alpha"), { recursive: true });
  mkdirSync(repo);
  writeFileSync(join(projects, "alpha", "PROJECT.md"), `# alpha\n\n## Repos\n- \`${repo}\`, base \`main\`: the repo.\n`);
  writeFileSync(join(projects, "alpha", "record.json"), JSON.stringify({ slug: "alpha", archived_at: null }));
  const db = Object.assign(new DatabaseSync(join(root, "data.db")), { name: join(root, "data.db") });
  const routes = new Map<string, Route>();
  const rpc: Record<string, (input: unknown) => Promise<any>> = {};
  const spawns: Record<string, any>[] = [];
  const noop: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : noop), apply: () => noop });
  const sdk = {
    system: { config: async () => ({ primaryHostId: "host-1" }) },
    providers: {
      models: async () => ({
        modelLoadError: null,
        permissionCeiling: "full",
        providers: [{ id: "claude-code", available: true, capabilities: { permissionModes: ["accept-edits", "auto", "full"] } }],
        models: [{ id: "m", model: "m", isDefault: true, defaultReasoningEffort: "medium", reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }],
      }),
    },
    hosts: { list: async () => [{ id: "host-1", type: "persistent", status: "connected", lifecycle: { phase: "active" } }] },
    projects: {
      list: async () => [{ id: "bbp-1", name: "repo", sources: [{ hostId: "host-1", path: repo }] }],
      get: async () => ({ id: "bbp-1", name: "repo", sources: [{ hostId: "host-1", path: repo }], kind: "standard" }),
      branches: async () => ({ checkout: { kind: "branch" }, defaultWorktreeBaseBranch: "main" }),
    },
    threads: {
      spawn: async (a: Record<string, any>) => (spawns.push(a), { id: `T-${spawns.length}`, environmentId: `env-${spawns.length}` }),
      send: async () => ({ delivery: "sent" }),
      defaultExecutionOptions: async () => ({ permissionMode: "full" }),
      queuedMessages: { list: async () => [] },
      updatePluginMetadata: async () => ({}),
      update: async () => ({}),
      get: async ({ threadId }: { threadId: string }) => ({ id: threadId, projectId: "bbp-1", environmentId: "env-1", status: "idle", archivedAt: null, parentThreadId: null }),
      list: async () => [],
    },
  };
  const bb: any = new Proxy(
    {},
    {
      get(_t, k) {
        if (k === "pluginId") return "orchestrator";
        if (k === "settings")
          return {
            define: (schema: Record<string, { default: unknown }>) => {
              const v: any = Object.fromEntries(Object.entries(schema).map(([key, d]) => [key, d.default]));
              Object.assign(v, { batchInbox: false, stateDir: join(root, "state"), projectsDir: projects, projectRecord: "record.json", memoryConfig: "", diskPath: root, ownerName: "" });
              return { get: async () => v, onChange: () => {} };
            },
          };
        if (k === "storage") return { database: () => db, kv: noop };
        if (k === "http") return { route: (_m: string, path: string, h: Route) => routes.set(path, h) };
        if (k === "rpc") return { register: (_c: unknown, h: typeof rpc) => Object.assign(rpc, h) };
        if (k === "sdk") return new Proxy(sdk, { get: (s: any, n) => s[n] ?? noop });
        if (k === "background") return { service: () => {} };
        if (k === "log") return { info: () => {}, warn: () => {}, error: () => {} };
        return noop;
      },
    },
  );
  const plugin = (await import(pathToFileURL(join(pkg, "dist", "server.js")).href)).default;
  await plugin(bb);
  const ctx = (body: unknown) => ({
    req: { url: "http://app.test/x", header: (n: string) => ({ origin: "http://app.test", "sec-fetch-site": "same-origin" })[n.toLowerCase()], json: async () => body, query: () => undefined },
    json: (b: unknown, status = 200) => new Response(JSON.stringify(b), { status }),
  });
  return { pkg, rpc, spawns, route: (path: string, body: unknown = null) => routes.get(path)!(ctx(body)) };
}

test("the built server finds the lead brief, USAGE.md and the guide image beside dist/", async () => {
  const s = await loadBuilt(packagedInstall());

  const started = await (await s.route(WRITES.startLead, { slug: "alpha" })).json();
  assert.equal(started.ok, true, `Start lead: ${JSON.stringify(started.error)}`);
  const lead = readFileSync(join(s.pkg, "briefs", "lead.md"), "utf8");
  const firstLine = lead.split("\n").find((l) => l.trim() && !l.includes("{"))!;
  assert.ok(s.spawns.at(-1)?.prompt?.includes(firstLine.trim()), "the lead's first prompt is its brief");

  const guide = await s.rpc.howItWorks!(null);
  assert.equal(guide.markdown, readFileSync(join(s.pkg, "USAGE.md"), "utf8"));

  const image = await s.route(GUIDE_IMAGE);
  assert.equal(image.status, 200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), readFileSync(join(s.pkg, GUIDE_IMAGE)));
});
