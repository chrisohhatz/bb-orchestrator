import assert from "node:assert/strict";
import { test } from "node:test";
import { registerFactory } from "../server.ts";

test("fx.snapshot keeps threads and alarms when the host read fails", async () => {
  const page: Record<string, (input: any) => Promise<any>> = {};
  const bb = {
    hosts: { experimental_client: () => ({ call: async () => { throw new Error("machine unreachable"); } }) },
    sdk: { hosts: { list: async () => [{ id: "h1", name: "other-box", type: "persistent", lifecycle: { phase: "active" }, status: "connected" }, { id: "h2", name: "factory-box", type: "persistent", lifecycle: { phase: "active" }, status: "connected" }] } },
    rpc: { register: (_c: unknown, h: typeof page) => Object.assign(page, h) },
    log: { info() {}, warn() {}, error() {}, debug() {} },
  };
  registerFactory(bb as never, () => ({ showFactory: true, factoryRefreshMinutes: 5 }), {
    agents: () => [
      { address: "lead:demo", role: "lead", status: "idle", project: "demo", threadId: "thr-lead", parentThreadId: null },
      { address: "thread:demo:1", role: "thread", status: "active", project: "demo", threadId: "thr-1", parentThreadId: "thr-lead" },
    ],
    alarms: () => [{ id: "a-1", level: "memory+swap", at: 1000, text: "memory 57% ; swap 99.1%" }],
  });
  const view = await page["fx.snapshot"]({ hostId: null });
  assert.equal(view.hostId, "h2");
  assert.equal(view.hostName, "factory-box");
  assert.equal(view.disk.ok, false);
  assert.match(view.disk.reason, /^machine read failed: machine unreachable$/);
  assert.equal(view.qaQueue.ok, false);
  assert.equal(view.threads.ok, true);
  assert.equal(view.threads.data.groups[0].lead, "lead:demo");
  assert.equal(view.threads.data.groups[0].active, 1);
  assert.equal(view.alarms.ok, true);
  assert.equal(view.alarms.data.alarms[0].level, "memory+swap");
});

test("fx.snapshot caches host reads for 10s and single-flights concurrent calls", async () => {
  let calls = 0;
  const page: Record<string, (input: any) => Promise<any>> = {};
  const bb = {
    hosts: { experimental_client: () => ({ call: async () => { calls++; await new Promise((r) => setTimeout(r, 20)); throw new Error("down"); } }) },
    sdk: { hosts: { list: async () => [{ id: "h1", name: "box", type: "persistent", lifecycle: { phase: "active" }, status: "connected" }] } },
    rpc: { register: (_c: unknown, h: typeof page) => Object.assign(page, h) },
    log: { info() {}, warn() {}, error() {}, debug() {} },
  };
  registerFactory(bb as never, () => ({ showFactory: true, factoryRefreshMinutes: 5 }), { agents: () => [], alarms: () => [] });
  const [a, b] = await Promise.all([page["fx.snapshot"]({ hostId: null }), page["fx.snapshot"]({ hostId: null })]);
  const c = await page["fx.snapshot"]({ hostId: null });
  assert.equal(calls, 1);
  assert.equal(a.disk.ok, false);
  assert.equal(c.disk.ok, false);
});
