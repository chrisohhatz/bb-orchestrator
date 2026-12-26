// A merge card's size is read from GitHub (gh pr view, up to 60 s each). Reads run a few at a time and each gives up
// after SIZE_READ_MS, so one slow read can't hold the PR pass or the cards behind it, and filing a card never waits.
import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import plugin from "../server.ts";
import { Engine, type DeliverResult, type PrResult } from "../core/engine.ts";
import { atMost, cardSize, SIZE_READ_MS, SIZE_READS_AT_ONCE, within } from "../core/merge-size.ts";
import { testScratchDir } from "./scratch.ts";

const SCRATCH = testScratchDir();
mkdirSync(SCRATCH, { recursive: true });
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const URLS = [1, 2, 3, 4, 5].map((n) => `https://github.com/acme-co/widgets/pull/${200 + n}`);
const fileMerge = (e: Engine, lead: ReturnType<Engine["register"]>, url: string) =>
  e.ask(lead, { title: `Merge ${url.split("/").pop()}?`, question: "Merge it?", options: [{ label: "Merge" }, { label: "Hold" }], action: "merge", blocks: [{ kind: "pr", url, note: "green" }] });
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

test("filing five merge cards against a GitHub that never answers: three reads at once, each given up after its limit", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const reads: string[] = [];
    const e = new Engine(new DatabaseSync(":memory:") as never, {
      now: Date.now,
      deliver: async (): Promise<DeliverResult> => ({ delivery: "sent" }),
      mirror: () => {},
      changed: () => {},
      log: () => {},
      readPr: (url) => (reads.push(url), new Promise<PrResult>(() => {})),
    });
    e.register("T-cos", "cos", null);
    const lead = e.register("T-lead", "lead", "cd");
    const cards = URLS.map((url) => fileMerge(e, lead, url));
    assert.equal(cards.length, 5, "every card filed without waiting on GitHub");
    assert.deepEqual(reads, URLS.slice(0, SIZE_READS_AT_ONCE), "at most three reads at once");
    mock.timers.tick(SIZE_READ_MS);
    await settle();
    assert.deepEqual(reads, URLS, "the first three gave up after their limit; the last two started");
    mock.timers.tick(SIZE_READ_MS);
    await settle();
    await e.prSizeReads();
    for (const d of cards) assert.equal(cardSize(e.decision(d.id)!)?.line, "size unread");
  } finally {
    mock.timers.reset();
  }
});

test("the pool runs at most n at once, starts none after stop, and a read past its limit rejects", async () => {
  let running = 0;
  let peak = 0;
  const done: number[] = [];
  await atMost([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 2));
    running--;
    done.push(n);
  });
  assert.equal(peak, 3);
  assert.equal(done.length, 7);
  let started = 0;
  await atMost([1, 2, 3, 4], 2, async () => void started++, () => started >= 2);
  assert.equal(started, 2);
  await assert.rejects(within(new Promise(() => {}), 5), /no answer in/);
  assert.equal(await within(Promise.resolve("read"), 5), "read");
});

test("the PR pass reads open merge cards' PRs three at a time, not one slow read after another", async () => {
  const root = mkdtempSync(join(SCRATCH, "merge-size-reads-"));
  roots.push(root);
  const db = Object.assign(new DatabaseSync(join(root, "data.db")), { name: join(root, "data.db") });
  const seed = new Engine(db as never, { now: Date.now, deliver: async (): Promise<DeliverResult> => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} });
  seed.register("T-cos", "cos", null);
  const lead = seed.register("T-lead", "lead", "cd");
  for (const url of URLS) fileMerge(seed, lead, url);

  const waits: string[] = [];
  // a machine that takes every PR read and never answers
  const host = { call: (method: string, input: { url?: string }) => (method === "prs.wait" && waits.push(input.url ?? ""), new Promise(() => {})) };
  const anything: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : anything), apply: () => Promise.resolve({}) });
  const sdk: any = {
    hosts: { list: async () => [{ id: "host-1", type: "persistent", status: "connected", lifecycle: { phase: "active" } }] },
    threads: { get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle", archivedAt: null }), queuedMessages: { list: async () => [] }, list: async () => [], events: { list: async () => [] } },
  };
  const services = new Map<string, { start(signal: AbortSignal): Promise<void> }>();
  const bb: any = new Proxy(
    {},
    {
      get(_t, k) {
        if (k === "pluginId") return "orchestrator";
        if (k === "settings")
          return {
            define: (schema: Record<string, { default: unknown }>) => {
              const v: Record<string, unknown> = Object.fromEntries(Object.entries(schema).map(([key, d]) => [key, d.default]));
              Object.assign(v, { stateDir: join(root, "state"), projectsDir: join(root, "projects"), memoryConfig: "", diskPath: root, prPollMinutes: 1 });
              return { get: async () => v, onChange: () => {} };
            },
          };
        if (k === "storage") return { database: () => db, kv: anything };
        if (k === "hosts") return new Proxy({ experimental_client: () => host }, { get: (a: any, n) => a[n] ?? anything });
        if (k === "sdk") return new Proxy(sdk, { get: (s: any, n) => s[n] ?? anything });
        if (k === "background") return { service: (name: string, s: { start(signal: AbortSignal): Promise<void> }) => services.set(name, s) };
        if (k === "log") return { info: () => {}, warn: () => {}, error: () => {} };
        return anything;
      },
    },
  );
  await plugin(bb);
  const stop = new AbortController();
  const clock = services.get("clock")!.start(stop.signal);
  try {
    for (const end = Date.now() + 3_000; waits.length < SIZE_READS_AT_ONCE && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(waits.length, SIZE_READS_AT_ONCE, "three merge-card reads in flight together, the other two queued");
  } finally {
    stop.abort();
    await clock;
  }
});
