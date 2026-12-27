import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "../core/db.ts";
import { WatchStore } from "../slack-watch/store.ts";
import { SlackClient } from "../slack-watch/slack.ts";
import { WatchRunner } from "../slack-watch/runner.ts";

test("a paginated scan survives reload and imports a new reply on an old root exactly once", async () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const store = new WatchStore(db);
  store.add(
    { version: 1, profile: "test", paused: false, pollSeconds: 60, startFrom: "now", channels: [{ id: "C123", source: "test-slack", to: "cos" }] },
    { team: "T1", user: "U1", bot: "B1" },
    "100.000000",
  );
  const calls: string[] = [];
  const client = new SlackClient("xoxb-fixture", async (url) => {
    const u = new URL(String(url));
    calls.push(u.pathname);
    const method = u.pathname.split("/").pop();
    const cursor = u.searchParams.get("cursor");
    const data =
      method === "conversations.history"
        ? {
            messages: cursor ? [{ ts: "2.000001", reply_count: 1 }] : [{ ts: "1.000001", reply_count: 0 }],
            response_metadata: { next_cursor: cursor ? "" : "page2" },
          }
        : method === "conversations.replies"
          ? {
              messages: [
                { ts: "1.000001", text: "old" },
                { ts: "101.000001", thread_ts: "1.000001", user: "U2", text: "review this" },
              ],
            }
          : { permalink: "https://example.slack.com/archives/C123/p101000001" };
    return new Response(JSON.stringify({ ok: true, ...data }));
  });
  const imported: any[] = [],
    beats: string[] = [];
  const deps = {
    client: () => client,
    recipient: () => true,
    importMail: (m: any) => {
      imported.push(m);
    },
    heartbeat: (s: string) => {
      beats.push(s);
    },
    now: () => 200000,
  };
  await new WatchRunner(store, deps).step("test", new AbortController().signal, 1);
  assert.equal(beats.length, 0);
  const reloaded = new WatchRunner(new WatchStore(db), deps);
  for (let i = 0; i < 10 && beats.length === 0; i++) await reloaded.step("test", new AbortController().signal, 2);
  assert.equal(beats.length, 1);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].body, "review this");
  assert.match(imported[0].refs[0], /slack.com/);
  for (let i = 0; i < 10; i++) await reloaded.step("test", new AbortController().signal, 2);
  assert.equal(imported.length, 1);
  assert.ok(calls.includes("/api/conversations.replies"));
  db.close();
});

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../core/engine.ts";
import { registerSlackWatch } from "../slack-watch/server.ts";
import { Credentials } from "../slack-watch/secrets.ts";

function fixture(recheckMs?: number, timings: { stepTimeoutMs?: number; disposeWaitMs?: number; overdueCheckMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "slack-watch-test-"));
  const db = new DatabaseSync(":memory:");
  let now = 100000;
  const calls: { method: string; params: URLSearchParams }[] = [],
    beats: string[] = [],
    audit: string[] = [],
    alerts: string[] = [],
    staleAlerts: string[] = [];
  // Everything the watcher or the inbox engine logs, to prove no token ever reaches a log line.
  const logs: string[] = [];
  let newIdentity = { team_id: "T1", user_id: "U1", bot_id: "B1" };
  const authHeaders: string[] = [];
  let history: any[] = [{ ts: "1.000001", thread_ts: "1.000001", reply_count: 1, text: "old root" }];
  let replies: any[] = [];
  let failure: string | null = null;
  let retryAfter = 123;
  let historyHold: (() => Promise<Response>) | null = null;
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(init?.method ?? "GET", "GET");
    authHeaders.push(String((init?.headers as Record<string, string>)?.Authorization));
    const u = new URL(String(url));
    const method = u.pathname.split("/").pop()!;
    calls.push({ method, params: u.searchParams });
    if (method === "conversations.history" && historyHold) {
      const hold = historyHold;
      historyHold = null;
      return hold();
    }
    if (failure === "network") throw new Error("xoxb-secret in upstream error");
    if (failure === "rate") return new Response("secret", { status: 429, headers: { "retry-after": String(retryAfter) } });
    if (failure) return new Response(JSON.stringify({ ok: false, error: failure }));
    const result =
      method === "auth.test"
        ? authHeaders.at(-1) === "Bearer xoxb-rotated"
          ? newIdentity
          : { team_id: "T1", user_id: "U1", bot_id: "B1" }
        : method === "conversations.info"
          ? { channel: { id: u.searchParams.get("channel"), is_member: true } }
          : method === "conversations.history"
            ? { messages: history }
            : method === "conversations.replies"
              ? { messages: replies }
              : method === "chat.getPermalink"
                ? { permalink: `https://test.slack.com/archives/${u.searchParams.get("channel")}/p${u.searchParams.get("message_ts")!.replace(".", "")}` }
                : assert.fail(`Unexpected Slack write/method ${method}`);
    return new Response(JSON.stringify({ ok: true, ...result }));
  };
  const store = new WatchStore(db);
  const engine = new Engine(
    db as never,
    {
      now: () => now,
      externalEnabled: (source, to) => store.routes()[source]?.includes(to) ?? false,
      deliver: async () => ({ delivery: "sent" }),
      mirror: () => {},
      changed: () => {},
      log: (m: string) => logs.push(m),
    },
    { batchInbox: true },
  );
  engine.register("cos-thread", "cos", null);
  let service: { start(signal: AbortSignal): Promise<void> };
  let dispose: () => Promise<void>;
  const bb: any = {
    log: Object.fromEntries(["debug", "info", "warn", "error"].map((k) => [k, (...a: unknown[]) => logs.push(a.map(String).join(" "))])),
    background: {
      service: (name: string, s: typeof service) => {
        assert.equal(name, "slack-watch");
        service = s;
      },
    },
    onDispose: (f: typeof dispose) => {
      dispose = f;
    },
  };
  const deps = {
    db,
    dir,
    recheckMs,
    ...timings,
    now: () => now,
    fetch: fetcher,
    legacyRoutes: () => ({}),
    recipient: (to: string) => !!engine.agentByAddress(to),
    importMail: (m: any) => engine.importMail(m),
    heartbeat: (source: string) => {
      beats.push(source);
    },
    audit: (s: string) => audit.push(s),
    alertOverdue: (profile: string) => alerts.push(profile),
    alertStale: (profile: string) => staleAlerts.push(profile),
  };
  const watcher = registerSlackWatch(bb, deps);
  const config = join(dir, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      profile: "alice",
      paused: false,
      pollSeconds: 30,
      startFrom: "now",
      channels: [{ id: "C123", source: "alice-slack", to: "cos" }],
    }),
  );
  const cli = (args: string[], ctx = {}) => watcher.cli.run(["slack-watch", ...args], ctx);
  const setup = () => cli(["setup", "alice", "--config", config, "--token", "xoxb-secret"]);
  const runner = () => new WatchRunner(store, { ...deps, client: () => new SlackClient(new Credentials(join(dir, "credentials")).read("alice"), fetcher) });
  return {
    dir,
    db,
    engine,
    store,
    calls,
    beats,
    audit,
    alerts,
    staleAlerts,
    logs,
    authHeaders,
    deps,
    cli,
    setup,
    runner,
    watcher,
    config,
    advance: (ms: number) => {
      now += ms;
    },
    identity: (v: typeof newIdentity) => {
      newIdentity = v;
    },
    history: (v: any[]) => {
      history = v;
    },
    replies: (v: any[]) => {
      replies = v;
    },
    failure: (v: string | null, seconds = 123) => {
      failure = v;
      retryAfter = seconds;
    },
    holdNextHistory: () => {
      let started!: () => void;
      let release!: (value: Response) => void;
      const entered = new Promise<void>((resolve) => { started = resolve; });
      const response = new Promise<Response>((resolve) => { release = resolve; });
      historyHold = () => {
        started();
        return response;
      };
      return { entered, release };
    },
    start: (signal: AbortSignal) => service!.start(signal),
    dispose: () => dispose!(),
    close: async () => {
      await dispose!();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("operator setup, dry test, rotation, routes and lifecycle keep secrets separate and start paused", async () => {
  const f = fixture();
  try {
    const result = await f.setup();
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(f.store.get("alice").config.paused, true);
    assert.equal(statSync(join(f.dir, "credentials/alice.token")).mode & 0o777, 0o600);
    assert.equal(statSync(join(f.dir, "credentials")).mode & 0o777, 0o700);
    const saved = JSON.stringify(f.store.all());
    assert.ok(!saved.includes("xoxb"));
    assert.equal((await f.cli(["test", "alice"])).exitCode, 0);
    assert.equal(JSON.stringify(f.store.all()), saved, "dry test cannot mutate checkpoints");
    assert.equal(f.beats.length, 0);
    assert.equal(f.engine.externalReceipts("alice-slack").length, 0);
    f.identity({ team_id: "OTHER", user_id: "U1", bot_id: "B1" });
    assert.equal((await f.cli(["token", "rotate", "alice", "--token", "xoxb-rotated"])).exitCode, 1);
    assert.equal(readFileSync(join(f.dir, "credentials/alice.token"), "utf8"), "xoxb-secret");
    f.identity({ team_id: "T1", user_id: "U1", bot_id: "B1" });
    assert.equal((await f.cli(["token", "rotate", "alice", "--token", "xoxb-rotated"])).exitCode, 0);
    assert.equal(readFileSync(join(f.dir, "credentials/alice.token"), "utf8"), "xoxb-rotated");
    // A rewrite is a fresh 0600 file swapped in by rename, with no temporary copy left beside it.
    assert.equal(statSync(join(f.dir, "credentials/alice.token")).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(f.dir, "credentials")), ["alice.token"]);
    await f.cli(["test", "alice"]);
    assert.equal(f.authHeaders.at(-1), "Bearer xoxb-rotated");
    assert.equal((await f.cli(["channel", "add", "alice", "C456", "--to", "cos"])).exitCode, 0);
    assert.equal(f.store.get("alice").config.channels.length, 2);
    assert.equal((await f.cli(["channel", "remove", "alice", "C456"])).exitCode, 0);
    const failed = await f.cli(["status", "--oops", "xoxb-secret"]);
    assert.equal(failed.exitCode, 1);
    assert.ok(!JSON.stringify(failed).includes("xoxb-secret"));
    assert.equal((await f.cli(["resume", "alice"], { threadId: "cos-thread" })).exitCode, 1);
    const stop = new AbortController();
    const service = f.start(stop.signal);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(f.beats.length, 0, "service leaves paused profiles alone");
    stop.abort();
    await service;
    assert.ok(!JSON.stringify([result, f.audit, await f.cli(["routes"]), await f.cli(["status", "--json"])]).includes("xoxb"));
    assert.ok(!f.logs.join("\n").includes("xoxb"), "no token in any log line");
  } finally {
    await f.close();
  }
});

test("old-thread replies, other bots and edits reach real untrusted inbox; own bot is suppressed", async () => {
  const f = fixture();
  try {
    await f.setup();
    f.replies([
      { ts: "101.000001", thread_ts: "1.000001", text: "human", user: "U2" },
      { ts: "102.000001", thread_ts: "1.000001", text: "Claude reply", bot_id: "BCLAUDE", user: "UCLAUDE" },
      { ts: "103.000001", thread_ts: "1.000001", text: "own", bot_id: "B1" },
      { ts: "104.000001", thread_ts: "1.000001", text: "own user", user: "U1" },
    ]);
    f.advance(10000);
    assert.equal((await f.cli(["resume", "alice"])).exitCode, 0);
    await f.runner().step("alice", new AbortController().signal, 20);
    assert.equal(f.beats.length, 1);
    assert.equal(f.engine.externalReceipts("alice-slack").length, 2);
    const inbox = f.engine.inbox(f.engine.agentByAddress("cos")!).text;
    assert.match(inbox, /UNTRUSTED/);
    assert.match(inbox, /BCLAUDE/);
    f.advance(31000);
    f.replies([{ ts: "101.000001", thread_ts: "1.000001", text: "edited", user: "U2", edited: { ts: "140.000001" } }]);
    await f.runner().step("alice", new AbortController().signal, 20);
    assert.equal(f.engine.externalReceipts("alice-slack").length, 3);
    f.advance(31000);
    await f.runner().step("alice", new AbortController().signal, 20);
    assert.equal(f.engine.externalReceipts("alice-slack").length, 3);
  } finally {
    await f.close();
  }
});

test("durable outbox replays identical mail after import succeeds but completion checkpoint fails", async () => {
  const f = fixture();
  try {
    await f.setup();
    f.history([{ ts: "101.000001", text: "new", user: "U2" }]);
    f.advance(10000);
    await f.cli(["resume", "alice"]);
    const runner = f.runner();
    const importMail = runner.deps.importMail;
    let crash = true;
    runner.deps.importMail = (mail) => {
      const result = importMail(mail);
      if (crash) {
        crash = false;
        throw new Error("simulated crash");
      }
      return result;
    };
    await runner.step("alice", new AbortController().signal, 20);
    assert.equal(f.beats.length, 0);
    assert.equal(f.store.backlog("alice"), 1);
    assert.equal(f.engine.externalReceipts("alice-slack").length, 1);
    f.advance(61000);
    await f.runner().step("alice", new AbortController().signal, 20);
    assert.equal(f.store.backlog("alice"), 0);
    assert.equal(f.engine.externalReceipts("alice-slack").length, 1);
    assert.equal(f.beats.length, 1);
  } finally {
    await f.close();
  }
});

test("rate limits, network failures and lost access never produce healthy heartbeats or leak errors", async () => {
  for (const failure of ["rate", "network", "not_in_channel", "secret-xoxb-token"]) {
    const f = fixture();
    try {
      await f.setup();
      await f.cli(["resume", "alice"]);
      f.failure(failure);
      await f.runner().step("alice", new AbortController().signal);
      const p = f.store.get("alice");
      assert.equal(f.beats.length, 0);
      assert.ok(p.scans.C123!.error);
      assert.ok(!p.scans.C123!.error!.includes("xoxb"));
      assert.ok(!f.logs.join("\n").includes("xoxb"), "no token in any log line");
      assert.equal(p.scans.C123!.nextAt, 100000 + (failure === "rate" ? 123000 : 60000));
      const before = f.calls.length;
      await f.runner().step("alice", new AbortController().signal);
      assert.equal(f.calls.length, before);
      f.failure(null);
      f.advance(124000);
      f.history([]);
      await f.runner().step("alice", new AbortController().signal);
      assert.equal(f.beats.length, 1, "empty successful scan emits heartbeat");
    } finally {
      await f.close();
    }
  }
});

test("reply pagination and expired cursors resume without dropping pages", async () => {
  const f = fixture();
  try {
    await f.setup();
    await f.cli(["resume", "alice"]);
    f.advance(10000);
    const runner = f.runner();
    let expire = true;
    runner.deps.client = () =>
      new SlackClient("xoxb-fixture", async (url) => {
        const u = new URL(String(url));
        const cursor = u.searchParams.get("cursor");
        const method = u.pathname.split("/").pop();
        if (method === "conversations.history") return Response.json({ ok: true, messages: [{ ts: "1.000001", thread_ts: "1.000001", reply_count: 2 }] });
        if (method === "chat.getPermalink") return Response.json({ ok: true, permalink: "https://test.slack.com/archives/C123/p101000001" });
        if (cursor && expire) {
          expire = false;
          return Response.json({ ok: false, error: "invalid_cursor" });
        }
        return Response.json({
          ok: true,
          messages: [{ ts: cursor ? "102.000001" : "101.000001", user: "U2", text: cursor ? "second" : "first" }],
          response_metadata: { next_cursor: cursor ? "" : "next" },
        });
      });
    await runner.step("alice", new AbortController().signal, 20);
    assert.equal(f.beats.length, 0);
    f.advance(61000);
    await runner.step("alice", new AbortController().signal, 20);
    assert.equal(f.engine.externalReceipts("alice-slack").length, 2);
    assert.equal(f.beats.length, 1);
  } finally {
    await f.close();
  }
});

test("a rolled-back page is reread, not published by error handling", async () => {
  const f = fixture();
  try {
    await f.setup();
    await f.cli(["resume", "alice"]);
    f.advance(10000);
    f.history([{ ts: "101.000001", user: "U2", text: "must survive" }]);
    const save = f.store.save.bind(f.store);
    let fail = true;
    f.store.save = (p) => {
      if (fail && p.scans.C123!.pages === 1) {
        fail = false;
        throw new Error("temporary checkpoint write failure");
      }
      save(p);
    };
    await f.runner().step("alice", new AbortController().signal, 10);
    assert.equal(f.store.get("alice").scans.C123!.phase, "history");
    assert.equal(f.store.get("alice").scans.C123!.pages, 0);
    assert.equal(f.engine.externalReceipts("alice-slack").length, 0);
    f.advance(61000);
    await f.runner().step("alice", new AbortController().signal, 10);
    assert.equal(f.engine.externalReceipts("alice-slack").length, 1);
    assert.equal(f.beats.length, 1);
  } finally {
    await f.close();
  }
});

test("an inaccessible channel cannot starve a healthy route; a removed message cannot block the outbox", async () => {
  const f = fixture();
  try {
    await f.setup();
    await f.cli(["channel", "add", "alice", "C456", "--to", "cos", "--source", "healthy"]);
    await f.cli(["resume", "alice"]);
    f.advance(10000);
    const runner = f.runner();
    runner.deps.client = () =>
      new SlackClient("xoxb-fixture", async (url) => {
        const u = new URL(String(url)),
          method = u.pathname.split("/").pop();
        if (u.searchParams.get("channel") === "C123") return Response.json({ ok: false, error: "not_in_channel" });
        if (method === "conversations.history")
          return Response.json({
            ok: true,
            messages: [
              { ts: "101.000001", text: "deleted later", user: "U2" },
              { ts: "102.000001", text: "survives", user: "U2" },
            ],
          });
        if (u.searchParams.get("message_ts") === "101.000001") return Response.json({ ok: false, error: "message_not_found" });
        return Response.json({ ok: true, permalink: "https://test.slack.com/archives/C456/p102000001" });
      });
    await runner.step("alice", new AbortController().signal, 20);
    assert.deepEqual(f.beats, ["healthy"]);
    assert.equal(f.engine.externalReceipts("healthy").length, 2);
    assert.equal(f.store.get("alice").scans.C123!.error, "not_in_channel");
  } finally {
    await f.close();
  }
});

test("bad config files fail with bounded operator errors, without storing credentials", async () => {
  const f = fixture();
  try {
    for (const [content, expected] of [
      ["{", /valid JSON/],
      ["{}", /Invalid watcher config/],
      [" ".repeat(65537), /64 KiB/],
    ] as const) {
      writeFileSync(f.config, content);
      assert.match((await f.setup()).stderr!, expected);
    }
    assert.match((await f.cli(["setup", "alice", "--config", "/dev/null", "--token", "xoxb-fixture"])).stderr!, /regular JSON file/);
    assert.match((await f.cli(["status", "missing"])).stderr!, /Unknown Slack watcher profile/);
    assert.equal(f.store.all().length, 0);
  } finally {
    await f.close();
  }
});

test("active background service resumes a stopped page from reopened SQLite and emits one completed heartbeat", { timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-watch-restart-"));
  const path = join(dir, "data.db");
  const secret = new Credentials(join(dir, "credentials"));
  secret.write("alice", "xoxb-fixture");
  let block = true,
    pageReached!: () => void,
    beatReached!: () => void;
  const reached = new Promise<void>((resolve) => {
    pageReached = resolve;
  });
  const completed = new Promise<void>((resolve) => {
    beatReached = resolve;
  });
  const fetcher: typeof fetch = async (url, init) => {
    const u = new URL(String(url)),
      method = u.pathname.split("/").pop();
    if (method === "auth.test") return Response.json({ ok: true, team_id: "T1", user_id: "U1", bot_id: "B1" });
    if (method === "conversations.info") return Response.json({ ok: true, channel: { id: "C123", is_member: true } });
    if (method === "conversations.history") {
      if (!u.searchParams.get("cursor")) return Response.json({ ok: true, messages: [], response_metadata: { next_cursor: "second" } });
      if (block) {
        pageReached();
        await new Promise<void>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
        });
      }
      return Response.json({ ok: true, messages: [{ ts: "101.000001", user: "U2", text: "after restart" }] });
    }
    return Response.json({ ok: true, permalink: "https://test.slack.com/archives/C123/p101000001" });
  };
  function boot() {
    const db = new DatabaseSync(path);
    const store = new WatchStore(db);
    const engine = new Engine(db as never, {
      now: () => 200000,
      externalEnabled: () => true,
      deliver: async () => ({ delivery: "sent" }),
      mirror: () => {},
      changed: () => {},
      log: () => {},
    });
    if (!engine.agentByAddress("cos")) engine.register("cos-thread", "cos", null);
    if (!store.all().length)
      store.add(
        { version: 1, profile: "alice", paused: true, pollSeconds: 30, startFrom: "now", channels: [{ id: "C123", source: "restart", to: "cos" }] },
        { team: "T1", bot: "B1", user: "U1" },
        "100.000000",
      );
    let service!: { start(s: AbortSignal): Promise<void> }, dispose!: () => Promise<void>;
    const watcher = registerSlackWatch(
      {
        background: {
          service: (_name: string, s: typeof service) => {
            service = s;
          },
        },
        onDispose: (f: typeof dispose) => {
          dispose = f;
        },
      } as any,
      {
        db,
        dir,
        now: () => 200000,
        fetch: fetcher,
        legacyRoutes: () => ({}),
        recipient: () => true,
        importMail: (mail) => engine.importMail(mail),
        heartbeat: () => beatReached(),
        audit: () => {},
      },
    );
    const stop = new AbortController();
    return { db, store, engine, watcher, stop, run: () => service.start(stop.signal), dispose: () => dispose() };
  }
  let first = boot();
  assert.equal((await first.watcher.cli.run(["slack-watch", "resume", "alice"], {})).exitCode, 0);
  const running = first.run();
  await reached;
  first.stop.abort();
  await running;
  await first.dispose();
  assert.equal(first.store.get("alice").scans.C123!.cursor, "second");
  assert.equal(first.store.get("alice").scans.C123!.heartbeat, null);
  first.db.close();
  block = false;
  const second = boot(),
    resumed = second.run();
  try {
    await completed;
    assert.equal(second.engine.externalReceipts("restart").length, 1);
    assert.equal(second.store.get("alice").scans.C123!.phase, "complete");
    assert.equal(second.store.backlog("alice"), 0);
  } finally {
    second.stop.abort();
    await resumed;
    await second.dispose();
    second.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pausing a later profile does not cancel another profile or let the target start before pause", { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-watch-pause-")),
    db = new DatabaseSync(":memory:");
  migrate(db);
  const store = new WatchStore(db),
    credentials = new Credentials(join(dir, "credentials"));
  for (const [name, channel] of [
    ["alpha", "CA"],
    ["beta", "CB"],
  ]) {
    credentials.write(name!, "xoxb-fixture");
    store.add(
      { version: 1, profile: name!, paused: false, pollSeconds: 30, startFrom: "now", channels: [{ id: channel!, source: name!, to: "cos" }] },
      { team: "T1", user: "U1", bot: "B1" },
      "100.000000",
    );
  }
  writeFileSync(join(dir, "enabled"), ""); // what resume leaves behind: these profiles were enabled before this start
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => {
      entered = r;
    }),
    unblock = new Promise<void>((r) => {
      release = r;
    });
  let alphaAborted = false;
  const calls: string[] = [];
  let service!: { start(s: AbortSignal): Promise<void> }, dispose!: () => Promise<void>;
  const watcher = registerSlackWatch(
    {
      background: {
        service: (_: string, s: typeof service) => {
          service = s;
        },
      },
      onDispose: (f: typeof dispose) => {
        dispose = f;
      },
    } as any,
    {
      db,
      dir,
      now: () => 200000,
      legacyRoutes: () => ({}),
      recipient: () => true,
      importMail: () => {},
      heartbeat: () => {},
      audit: () => {},
      fetch: async (url, init) => {
        const channel = new URL(String(url)).searchParams.get("channel")!;
        calls.push(channel);
        if (channel === "CA") {
          entered();
          init!.signal!.addEventListener("abort", () => {
            alphaAborted = true;
          });
          await unblock;
        }
        return Response.json({ ok: true, messages: [] });
      },
    },
  );
  const stop = new AbortController(),
    run = service.start(stop.signal);
  try {
    await started;
    const pausing = watcher.cli.run(["slack-watch", "pause", "beta"], {});
    assert.equal(alphaAborted, false);
    release();
    assert.equal((await pausing).exitCode, 0);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(store.get("beta").config.paused, true);
    assert.ok(!calls.includes("CB"));
  } finally {
    release();
    stop.abort();
    await run;
    await dispose();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The orchestrator installs on every owner's bb, and most never set up a watcher. Its service must cost nothing
// there: no timer, no SQLite read and no Slack call, until an operator resumes a profile. Paused again, it goes
// back to costing nothing, and unloading the plugin settles it.
function countReads(db: DatabaseSync) {
  const counter = { reads: 0 };
  const prepare = db.prepare.bind(db);
  (db as unknown as { prepare: typeof prepare }).prepare = (sql: string) => {
    counter.reads++;
    return prepare(sql);
  };
  return counter;
}
const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<null>((resolve) => { timer = setTimeout(resolve, ms, null); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function startHeldHistory(f: ReturnType<typeof fixture>) {
  assert.equal((await f.setup()).exitCode, 0);
  assert.equal((await f.cli(["resume", "alice"])).exitCode, 0);
  const hold = f.holdNextHistory();
  const stop = new AbortController();
  const service = f.start(stop.signal);
  assert.equal(await within(hold.entered.then(() => true), 1000), true, "the background step reached the held read");
  const release = () => hold.release(Response.json({ ok: true, messages: [{ ts: "101.000001", user: "U2", text: "late message" }] }));
  return {
    release,
    close: async () => {
      stop.abort();
      release();
      await service;
      await f.close();
    },
  };
}

test("a never-settling watcher step releases the queue and records its retry", { timeout: 5000 }, async () => {
  const f = fixture(undefined, { stepTimeoutMs: 40 });
  const held = await startHeldHistory(f);
  try {
    const routes = await within(f.cli(["routes", "alice"]), 700);
    assert.equal(routes?.exitCode, 0, "the queue must advance while the read remains unresolved");
    const profile = f.store.get("alice");
    assert.equal(profile.error, "Watcher step timed out");
    assert.equal(profile.nextAt, f.deps.now() + 60_000);
  } finally {
    await held.close();
  }
});

test("dispose returns while a watcher read remains unresolved", { timeout: 5000 }, async () => {
  const f = fixture(undefined, { disposeWaitMs: 80 });
  const held = await startHeldHistory(f);
  const disposing = f.dispose();
  try {
    assert.equal(await within(disposing.then(() => true), 700), true, "dispose must return before the held read resolves");
    const before = f.store.get("alice");
    held.release();
    await settle();
    assert.deepEqual(f.store.get("alice"), before);
    assert.equal(f.store.backlog("alice"), 0);
    assert.equal(f.beats.length, 0);
    assert.equal(f.engine.items().length, 0);
  } finally {
    await held.close();
    await disposing;
  }
});

test("a timed-out watcher discards a late page without a write, import or heartbeat", { timeout: 5000 }, async () => {
  const f = fixture(undefined, { stepTimeoutMs: 40 });
  const held = await startHeldHistory(f);
  try {
    await new Promise((resolve) => setTimeout(resolve, 130));
    const changes = () => f.db.prepare("SELECT total_changes() AS n").get()?.n;
    const before = changes();
    held.release();
    assert.equal((await within(f.cli(["routes", "alice"]), 700))?.exitCode, 0);
    assert.equal(changes(), before, "the late result must not write anything");
    assert.equal(f.store.backlog("alice"), 0);
    assert.equal(f.engine.items().length, 0);
    assert.equal(f.beats.length, 0);
  } finally {
    await held.close();
  }
});

test("an overdue watcher logs and reports its status while the step is held", { timeout: 5000 }, async () => {
  const f = fixture(undefined, { overdueCheckMs: 25 });
  const held = await startHeldHistory(f);
  try {
    f.advance(6 * 60_000);
    for (let i = 0; i < 20 && !f.logs.some((line) => line.includes("Slack watcher alice is overdue")); i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(f.logs.filter((line) => line.includes("Slack watcher alice is overdue")).length, 1);
    assert.deepEqual(f.alerts, ["alice"]);
    const status = await within(f.cli(["status", "alice"]), 700);
    assert.equal(status?.exitCode, 0);
    assert.equal(JSON.parse(status!.stdout!)[0].overdueSince, f.deps.now() - 6 * 60_000);
    assert.equal(f.beats.length, 0);
  } finally {
    await held.close();
  }
});

test("a watcher with repeated step timeouts alarms once until a good read", { timeout: 45000 }, async () => {
  const f = fixture(undefined, { stepTimeoutMs: 40, overdueCheckMs: 20 });
  const stop = new AbortController();
  assert.equal((await f.setup()).exitCode, 0);
  f.advance(4 * 60_000);
  assert.equal((await f.cli(["resume", "alice"])).exitCode, 0);
  const profile = f.store.get("alice");
  profile.scans.C123!.lastRead = f.deps.now();
  f.advance(2 * 60 * 60_000);
  profile.nextAt = f.deps.now();
  f.store.save(profile);
  const first = f.holdNextHistory();
  const service = f.start(stop.signal);
  const timeout = async (read: typeof first) => {
    assert.equal(await within(read.entered.then(() => true), 2500), true);
    assert.equal((await within(f.cli(["routes", "alice"]), 1000))?.exitCode, 0);
    assert.equal(f.store.get("alice").error, "Watcher step timed out");
    assert.equal(f.store.get("alice").nextAt, f.deps.now() + 60_000);
    read.release(Response.json({ ok: true, messages: [] }));
  };
  const check = () => new Promise<void>((resolve) => setTimeout(resolve, 90));
  try {
    assert.equal(await within(first.entered.then(() => true), 2500), true);
    assert.deepEqual(f.staleAlerts, [], "the watch loop gives an old profile time to make its first read");
    await timeout(first);
    for (let minute = 1; minute <= 16; minute++) {
      const read = f.holdNextHistory();
      f.advance(60_000);
      await timeout(read);
      if (minute === 15) assert.deepEqual(f.staleAlerts, [], "exactly 15 minutes is within the grace period");
    }
    await check();
    assert.deepEqual(f.staleAlerts, ["alice"], "future retries must not hide sixteen minutes without progress");
    assert.deepEqual(f.alerts, [], "refreshing nextAt still prevents the separate overdue alarm");
    assert.deepEqual(f.logs.filter((line) => line.includes("is stale")), ["Slack watcher alice is stale"]);

    const good = f.holdNextHistory();
    f.advance(60_000);
    assert.equal(await within(good.entered.then(() => true), 2500), true);
    good.release(Response.json({ ok: true, messages: [{ ts: "1.000001", reply_count: 1 }] }));
    assert.equal((await within(f.cli(["routes", "alice"]), 1000))?.exitCode, 0);
    assert.equal(f.store.get("alice").scans.C123!.lastRead, f.deps.now());
    assert.equal(f.store.get("alice").scans.C123!.heartbeat, null);
    await check();
    assert.deepEqual(f.staleAlerts, ["alice"]);

    f.advance(16 * 60_000);
    await check();
    await check();
    assert.deepEqual(f.staleAlerts, ["alice", "alice"], "a new stale episode alarms after the successful read");
    assert.deepEqual(f.alerts, ["alice"], "the distinct overdue alarm also latches through this episode");
  } finally {
    stop.abort();
    await service;
    await f.close();
  }
});

test("re-enabling a paused watcher starts a fresh stale grace period", { timeout: 6500 }, async () => {
  const f = fixture(undefined, { overdueCheckMs: 20 });
  const stop = new AbortController();
  assert.equal((await f.setup()).exitCode, 0);
  assert.equal((await f.cli(["resume", "alice"])).exitCode, 0);
  const alice = f.store.get("alice");
  alice.scans.C123!.lastRead = f.deps.now();
  f.store.save(alice);
  assert.equal((await f.cli(["pause", "alice"])).exitCode, 0);
  f.store.add({
    ...alice.config,
    profile: "keeper",
    paused: false,
    channels: [{ id: "C456", source: "keeper-slack", to: "cos" }],
  }, alice.identity, alice.scans.C123!.baseline);
  new Credentials(join(f.dir, "credentials")).write("keeper", "xoxb-fixture");
  const keeperRead = f.holdNextHistory();
  const service = f.start(stop.signal);
  try {
    assert.equal(await within(keeperRead.entered.then(() => true), 2500), true, "the shared watch loop is already checking");
    keeperRead.release(Response.json({ ok: true, messages: [] }));
    assert.equal((await within(f.cli(["routes", "alice"]), 1000))?.exitCode, 0);
    const keeper = f.store.get("keeper");
    f.advance(60 * 60_000);
    keeper.scans.C456!.lastRead = f.deps.now();
    keeper.nextAt = f.deps.now() + 60_000;
    f.store.save(keeper);

    assert.equal((await f.cli(["resume", "alice"])).exitCode, 0);
    const aliceRead = f.holdNextHistory();
    assert.equal(await within(aliceRead.entered.then(() => true), 2500), true);
    await new Promise<void>((resolve) => setTimeout(resolve, 90));
    assert.deepEqual(f.staleAlerts, [], "a fresh enable takes precedence over an old read while paused");
  } finally {
    stop.abort();
    await service;
    await f.close();
  }
});

test("a twenty-minute Slack rate-limit wait raises only one stale alarm", { timeout: 5000 }, async () => {
  const f = fixture(undefined, { overdueCheckMs: 20 });
  const stop = new AbortController();
  assert.equal((await f.setup()).exitCode, 0);
  assert.equal((await f.cli(["resume", "alice"])).exitCode, 0);
  f.failure("rate", 20 * 60);
  const service = f.start(stop.signal);
  const check = () => new Promise<void>((resolve) => setTimeout(resolve, 90));
  try {
    await check();
    assert.equal(f.store.get("alice").nextAt, f.deps.now() + 20 * 60_000);
    assert.deepEqual(f.staleAlerts, []);
    f.advance(16 * 60_000);
    await check();
    assert.deepEqual(f.staleAlerts, ["alice"], "rate-limit backoff must not hide stale progress");
    f.advance(3 * 60_000);
    await check();
    assert.deepEqual(f.staleAlerts, ["alice"]);
    assert.deepEqual(f.alerts, []);
    assert.deepEqual(f.logs.filter((line) => line.includes("is stale")), ["Slack watcher alice is stale"]);
  } finally {
    stop.abort();
    await service;
    await f.close();
  }
});

test("a fresh install with no watcher profile arms no timer and reads neither SQLite nor Slack", { timeout: 10000 }, async () => {
  const f = fixture();
  const counter = countReads(f.db as DatabaseSync);
  try {
    const before = timers();
    const stop = new AbortController();
    const service = f.start(stop.signal);
    await settle();
    assert.equal(timers(), before, "no timer armed by the watcher");
    await new Promise((r) => setTimeout(r, 1200)); // the old loop read SQLite at once and again each second
    assert.equal(counter.reads, 0, "no SQLite read");
    assert.equal(f.calls.length, 0, "no Slack call");
    stop.abort();
    await service; // unload settles the idle wait
  } finally {
    await f.close();
  }
});

test("the watcher goes quiet when no profile is enabled, and resume wakes it without a restart", { timeout: 15000 }, async () => {
  const f = fixture();
  const counter = countReads(f.db as DatabaseSync);
  const stop = new AbortController();
  const service = f.start(stop.signal);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  try {
    assert.equal((await f.setup()).exitCode, 0); // saved paused
    counter.reads = 0;
    await wait(1200);
    assert.equal(counter.reads, 0, "a paused profile is not polled");
    assert.equal((await f.cli(["resume", "alice"])).exitCode, 0);
    const probed = f.calls.length;
    for (let i = 0; i < 40 && f.calls.length === probed; i++) await wait(50);
    assert.ok(f.calls.length > probed, "resume woke the service, which read Slack");
    assert.equal((await f.cli(["pause", "alice"])).exitCode, 0);
    await wait(1200); // the loop notices on its next pass, then idles
    const calls = f.calls.length,
      before = timers();
    counter.reads = 0;
    await wait(1200);
    assert.equal(counter.reads, 0, "paused again: no SQLite read");
    assert.equal(f.calls.length, calls, "paused again: no Slack call");
    assert.ok(timers() <= before, "paused again: no timer of its own");
  } finally {
    stop.abort();
    await service;
    await f.close();
  }
});

// A plugin reload builds a new watcher on the same SQLite and data folder. Whether it polls must follow durable
// enabled state: a profile set up but never resumed stays untouched, and an enabled one carries on with no resume.
function reload(f: ReturnType<typeof fixture>) {
  let service!: { start(s: AbortSignal): Promise<void> }, dispose!: () => Promise<void>;
  registerSlackWatch(
    { background: { service: (_: string, s: typeof service) => (service = s) }, onDispose: (d: typeof dispose) => (dispose = d) } as any,
    f.deps as any,
  );
  const stop = new AbortController();
  const run = service.start(stop.signal);
  return { stop: async () => (stop.abort(), await run, await dispose()) };
}

test("a reload after setup, before any resume, reads SQLite once to check the marker, then nothing", { timeout: 10000 }, async () => {
  // One read per start, and only once a watcher has been set up: the price of never leaving an enabled profile
  // silently unpolled (see the lost-marker tests below). A fresh install still reads nothing (above).
  const f = fixture();
  try {
    assert.equal((await f.setup()).exitCode, 0); // a token file and a paused profile now exist
    const counter = countReads(f.db as DatabaseSync);
    const calls = f.calls.length;
    const reloaded = reload(f);
    await settle();
    const atStart = counter.reads;
    assert.ok(atStart <= 1, `at most one SQLite read at startup (saw ${atStart})`);
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(counter.reads, atStart, "no SQLite read after startup");
    assert.equal(f.calls.length, calls, "no Slack call");
    assert.equal(existsSync(join(f.dir, "enabled")), false, "a paused profile leaves no marker");
    await reloaded.stop();
  } finally {
    await f.close();
  }
});

// The marker is a cache of SQLite's enabled state. Losing it must never stop an enabled profile for good: a start
// rebuilds it, and status (which reads SQLite anyway) puts it back and wakes the service.
test("an enabled profile whose marker is lost (crash, restored database) polls again after a reload", { timeout: 10000 }, async () => {
  const f = fixture();
  try {
    assert.equal((await f.setup()).exitCode, 0);
    assert.equal((await f.cli(["resume", "alice"])).exitCode, 0);
    rmSync(join(f.dir, "enabled")); // as if bb died between the save and the marker write
    const calls = f.calls.length;
    const reloaded = reload(f);
    for (let i = 0; i < 60 && f.calls.length === calls; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(f.calls.length > calls, "the reloaded service rebuilt the marker and read Slack");
    assert.equal(existsSync(join(f.dir, "enabled")), true, "the marker is back");
    await reloaded.stop();
  } finally {
    await f.close();
  }
});

test("a marker deleted while bb runs is restored by the idle service without a CLI kick", { timeout: 15000 }, async () => {
  const f = fixture(500);
  const stop = new AbortController();
  const service = f.start(stop.signal);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  try {
    assert.equal((await f.setup()).exitCode, 0);
    assert.equal((await f.cli(["resume", "alice"])).exitCode, 0);
    const marker = join(f.dir, "enabled");
    rmSync(marker);
    for (let i = 0; i < 60 && !existsSync(marker); i++) await wait(50);
    assert.equal(existsSync(marker), true, "the idle watcher restored the marker without a CLI kick");
    const calls = f.calls.length;
    f.advance(30_000);
    for (let i = 0; i < 60 && f.calls.length === calls; i++) await wait(50);
    assert.ok(f.calls.length > calls, "the enabled profile resumed Slack reads without a CLI kick");
  } finally {
    stop.abort();
    await service;
    await f.close();
  }
});

test("a reload with an enabled profile polls again on its own, without a resume", { timeout: 10000 }, async () => {
  const f = fixture();
  try {
    assert.equal((await f.setup()).exitCode, 0);
    assert.equal((await f.cli(["resume", "alice"])).exitCode, 0);
    const calls = f.calls.length;
    const reloaded = reload(f);
    for (let i = 0; i < 60 && f.calls.length === calls; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(f.calls.length > calls, "the reloaded service read Slack for the enabled profile");
    await reloaded.stop();
    assert.equal((await f.cli(["pause", "alice"])).exitCode, 0);
    assert.equal(existsSync(join(f.dir, "enabled")), false, "pausing the last enabled profile clears the marker");
  } finally {
    await f.close();
  }
});
