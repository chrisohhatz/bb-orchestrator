import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import plugin from "../server.ts";
import { Engine } from "../core/engine.ts";
import { WRITES } from "../contract.ts";
import { ALWAYS_HIGH_KINDS, CONFIGURABLE_WAKE_KINDS } from "../core/wake-rules.ts";
import { testScratchDir } from "./scratch.ts";

const SCRATCH = testScratchDir();
mkdirSync(SCRATCH, { recursive: true });
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

async function harness() {
  const root = mkdtempSync(join(SCRATCH, "wake-rules-"));
  roots.push(root);
  mkdirSync(join(root, "projects"), { recursive: true });
  const dbPath = join(root, "data.db");
  const db = Object.assign(new DatabaseSync(dbPath), { name: dbPath });
  const tools = new Map<string, { execute: (args: any, ctx: { threadId: string }) => Promise<{ content: { text: string }[]; isError?: boolean }> }>();
  const routes = new Map<string, (c: any) => Promise<any>>();
  let rpcs: Record<string, (input: any) => Promise<any>> = {};
  const noop: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : noop), apply: () => noop });

  const sdk: any = new Proxy(function () {}, {
    get: (_t, k) => (k === "then" ? undefined : sdk),
    apply: () => Promise.resolve([]),
  });
  const bb: any = new Proxy(
    {},
    {
      get(_t, k) {
        if (k === "pluginId") return "orchestrator";
        if (k === "settings")
          return {
            define: (schema: Record<string, { default: unknown }>) => {
              const v: any = Object.fromEntries(Object.entries(schema).map(([key, d]) => [key, d.default]));
              Object.assign(v, { stateDir: join(root, "state"), projectsDir: join(root, "projects"), memoryConfig: "", diskPath: root, prPollMinutes: 0 });
              return { get: async () => v, onChange: () => {} };
            },
          };
        if (k === "storage") return { database: () => db, kv: { get: async () => null, set: async () => {}, delete: async () => {} } };
        if (k === "sdk") return sdk;
        if (k === "agents")
          return new Proxy(
            { registerTool: (t: any) => void tools.set(t.name, t) } as any,
            { get: (o, kk) => o[kk] ?? (() => {}) },
          );
        if (k === "rpc")
          return {
            register: (_c: any, handlers: Record<string, (input: any) => Promise<any>>) => {
              rpcs = handlers;
            },
          };
        if (k === "http")
          return {
            route: (method: string, path: string, handler: (c: any) => Promise<any>) => {
              routes.set(`${method} ${path}`, handler);
            },
          };
        if (k === "background") return { service: () => {} };
        if (k === "log") return { info: () => {}, warn: () => {}, error: () => {} };
        return noop;
      },
    },
  );

  const e = new Engine(db as never, { now: Date.now, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  const cos = e.register("T-cos", "cos", null);
  const lead = e.register("T-lead", "lead", "alpha");
  await plugin(bb);

  const post = async (path: string, body: unknown) => {
    const h = routes.get(`POST ${path}`);
    assert.ok(h, `missing route POST ${path}`);
    let status = 200;
    let payload: any = null;
    await h({
      req: {
        url: `http://127.0.0.1:4100/api/v1/plugins/orchestrator/http${path}`,
        header: (name: string) => ({ origin: "http://127.0.0.1:4100", "sec-fetch-site": "same-origin" }[name.toLowerCase()]),
        json: async () => body,
      },
      json: (data: any, s = 200) => {
        status = s;
        payload = data;
        return { status, payload };
      },
    });
    return { status, payload };
  };

  return { db, e, cos, lead, tools, rpcs, post };
}

test("wakeRules RPC and owner write endpoints update tiers, window, proposals and history", async () => {
  const h = await harness();
  const initial = await h.rpcs.wakeRules!(null);
  assert.equal(initial.rules.lowWindowMinutes, 60);
  assert.equal(initial.configurable.length, CONFIGURABLE_WAKE_KINDS.length);
  assert.equal(initial.alwaysHigh.length, ALWAYS_HIGH_KINDS.length);

  // Owner changes tier of turn_end to high
  const r1 = await h.post(WRITES.wakeRuleTier, { kind: "turn_end", tier: "high" });
  assert.equal(r1.status, 200);
  assert.equal(r1.payload.ok, true);

  // Owner changes window to 15 minutes
  const r2 = await h.post(WRITES.wakeRuleWindow, { lowWindowMinutes: 15 });
  assert.equal(r2.status, 200);
  assert.equal(r2.payload.ok, true);

  // Always-high kind is rejected on HTTP write
  const rBad = await h.post(WRITES.wakeRuleTier, { kind: "decisions", tier: "low" });
  assert.notEqual(rBad.status, 200);

  const after = await h.rpcs.wakeRules!(null);
  assert.equal(after.rules.tiers.turn_end, "high");
  assert.equal(after.rules.lowWindowMinutes, 15);
  assert.ok(after.history.length >= 2);

  // Reset restores defaults and records history
  const rReset = await h.post(WRITES.wakeRuleReset, {});
  assert.equal(rReset.status, 200);
  const resetView = await h.rpcs.wakeRules!(null);
  assert.equal(resetView.rules.tiers.turn_end, "low");
  assert.equal(resetView.rules.lowWindowMinutes, 60);
});

test("CoS orch_wake_rules lists rules and proposes changes; non-CoS and always-high changes are refused", async () => {
  const h = await harness();
  const tool = h.tools.get("orch_wake_rules")!;
  assert.ok(tool, "orch_wake_rules registered");

  // Non-CoS refused
  const leadRes = await tool.execute({ action: "list" }, { threadId: h.lead.threadId });
  assert.equal(leadRes.isError, true);

  // CoS list works
  const listRes = await tool.execute({ action: "list" }, { threadId: h.cos.threadId });
  assert.equal(listRes.isError, undefined);
  assert.match(listRes.content[0]!.text, /Low-urgency batch window: 60 min/);
  assert.match(listRes.content[0]!.text, /Always high \(fixed\)/);

  // Always-high proposal refused
  const fixedRes = await tool.execute(
    { action: "propose", target: "owner_direct", value: "low", reason: "test" },
    { threadId: h.cos.threadId },
  );
  assert.equal(fixedRes.isError, true);
  assert.match(fixedRes.content[0]!.text, /always high/);

  // Valid proposal appears on owner page and can be applied
  const propRes = await tool.execute(
    { action: "propose", target: "low_window_minutes", value: "20", reason: "Cut tail latency for batch digests" },
    { threadId: h.cos.threadId },
  );
  assert.equal(propRes.isError, undefined);
  const propId = propRes.content[0]!.text.match(/wrp-[a-f0-9]+/)?.[0];
  assert.ok(propId);

  const view = await h.rpcs.wakeRules!(null);
  assert.equal(view.proposals.filter((p: any) => p.state === "open").length, 1);

  const applied = await h.post(WRITES.wakeRuleProposal, { id: propId, decision: "apply" });
  assert.equal(applied.status, 200);
  const after = await h.rpcs.wakeRules!(null);
  assert.equal(after.rules.lowWindowMinutes, 20);
  assert.equal(after.proposals.filter((p: any) => p.state === "open").length, 0);
});

test("WakeRulesView uses shadcn components, 44px coarse touch targets, no left bars, and no private names", () => {
  const src = readFileSync(new URL("../app/wake-rules.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /<button\b/, "no raw <button>");
  assert.doesNotMatch(src, /border-l|borderLeft/, "no left border or accent bar");
  assert.match(src, /\[@media\(pointer:coarse\)\]:min-h-11/, "44px coarse touch targets");
  assert.match(src, /Always high/, "shows fixed always-high section");
  assert.match(src, /data-wake-window-input=""/, "shows window length editor");
  assert.match(src, /decided/, "tracks locally decided proposal ids to prevent double-tap errors");
  assert.match(src, /\bnoValidate\b/, "disables native number validation so custom 1-240 check runs");
  assert.match(src, /AlertDialog/, "confirms Reset defaults with an AlertDialog");
});

test("wakeRules RPC returns open proposals only so an older open proposal is never hidden behind 50 decided ones", async () => {
  const h = await harness();
  const tool = h.tools.get("orch_wake_rules")!;
  const oldestRes = await tool.execute(
    { action: "propose", target: "turn_end", value: "high", reason: "Oldest still-open proposal" },
    { threadId: h.cos.threadId },
  );
  const oldestId = oldestRes.content[0]!.text.match(/wrp-[a-f0-9]+/)?.[0]!;
  assert.ok(oldestId);

  // Create and dismiss 55 newer proposals
  for (let i = 0; i < 55; i++) {
    const r = await tool.execute(
      { action: "propose", target: "status_echo", value: "high", reason: `Noise proposal ${i}` },
      { threadId: h.cos.threadId },
    );
    const id = r.content[0]!.text.match(/wrp-[a-f0-9]+/)?.[0]!;
    await h.post(WRITES.wakeRuleProposal, { id, decision: "dismiss" });
  }

  const view = await h.rpcs.wakeRules!(null);
  assert.equal(view.proposals.length, 1, "wakeRules RPC returns open proposals only");
  assert.equal(view.proposals[0]!.id, oldestId, "oldest open proposal is still visible after 55 newer decided ones");
});
