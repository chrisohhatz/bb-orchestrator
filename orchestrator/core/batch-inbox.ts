// Unread mail and wake delivery are separate durable records. A wake never acknowledges mail.
import { createHash, randomBytes } from "node:crypto";
import { addColumn, isOpen, tx, type Db } from "./db.ts";
import { EngineError, type Agent, type Item } from "./model.ts";
import type { DeliverResult } from "./engine.ts";
import { redactSecrets } from "./secret-text.ts";
import { UNTRUSTED_LABEL } from "./integration.ts";
import { classifyWakeItem, ensureWakeRuleTables, loadWakeRules, lowWakeKinds, resolveWakeTier, type UrgencyTier, type WakeRulesState } from "./wake-rules.ts";

export interface MailPolicy {
  severity?: "INFO" | "ACTION";
  needsReply?: boolean;
  dueAt?: number | null;
  explicitSeverity?: boolean;
}
interface Entry {
  seq: number;
  item_id: string;
  recipient: string;
  severity: string;
  needs_reply: number;
  due_at: number | null;
  arrived_at: number | null;
  urgency: UrgencyTier;
  wake_kind: string;
  explicit_severity: number;
  cos_lead_copy: number;
  created_at: number;
  body: string;
  sender: string;
  kind: string;
  ref: string | null;
  send_key: string | null;
  owner_shown_at: number | null;
  /** 1 when only orch_ack(id, outcome) or a ref'd reply closes it (needs_ack, or imported) */
  outcome: number;
}
export const HOST_OFFLINE_MIN_AGE_MS = 2 * 60_000;
export const HOST_OFFLINE_CHECK_COOLDOWN_MS = 60_000;
export const HOST_OFFLINE_CONNECTED_GRACE_MS = 60_000;
export const HOST_OFFLINE_RETRY_BACKOFF_MS = 5 * 60_000;
export const HOST_OFFLINE_MAX_RETRIES = 3;
export const HOST_OFFLINE_MAX_CHECKS_PER_FLUSH = 5;

export type HostOfflineReleaseResult = "sent" | "failed" | "skip" | "waiting-grace";

interface Wake {
  recipient: string;
  token: string;
  state: string;
  due_at: number;
  attempts: number;
  last_at: number | null;
  queued_id: string | null;
  through_seq: number;
  note: string | null;
  recover_on_idle: number;
  nudged_at: number | null;
  urgency: UrgencyTier;
  host_offline_poked_id: string | null;
  host_offline_attempts: number;
  digest_seq: number | null;
  digest_turn: "active" | "idle" | null;
  reminder_seqs: string | null;
}
interface InboxPage {
  text: string;
  cursor: string | null;
  count: number;
  more: number;
}

export interface WakeMeta {
  items: number;
  visibleText: string;
  ownerItemIds: string[];
}

export const queuedWakeLabel = (items: number): string =>
  items === 1 ? "Orchestrator · 1 item" : items > 1 ? `Orchestrator · ${items} items` : "Orchestrator · unread mail";

export const inboxToolResult = (text: string) => ({ content: [{ type: "text" as const, text }] });
export const inboxResponseBytes = (text: string) => Buffer.byteLength(JSON.stringify(inboxToolResult(text)));

const ACTIONABLE_SINCE = `MAX(COALESCE(e.arrived_at,i.created_at), COALESCE(e.due_at,0))`;
const afterCutoff = (arrivedAt: number | null, cutoff: number | null | undefined) =>
  cutoff === undefined || (cutoff !== null && (arrivedAt === null || arrivedAt > cutoff));
const token = () => randomBytes(16).toString("hex");
export const WAKE_DIGEST_CAP = 16_000;
/** Max UTF-8 bytes of visible owner text attached to a wake so a huge paste never makes bb reject the send. */
export const WAKE_VISIBLE_CAP = 4_000;
const WAKE_VISIBLE_PREVIEW_BYTES = 1_000;
// Codex may cut the middle of tool output past 10,000 estimated tokens.
export const INBOX_READ_BUDGET = 32_000;
/** A dead wake re-arms by itself once this long has passed, at most REARM_CAP times per thread in REARM_WINDOW_MS. */
export const REARM_COOLDOWN_MS = 15 * 60_000;
export const REARM_CAP = 3;
export const REARM_WINDOW_MS = 6 * 3_600_000;

/** acked_at of a dead letter's entry: out of the unread, but never read. */
export const DROPPED = -1;
const RESTARTED = "restarted";
const WORKTREE_REMOVED = "worktree folder removed";
const FIRST_WAKE_TURN_ERROR = "first wake turn errored";
const FIRST_WAKE_TURN_RECOVERED = "first wake turn recovered";
export const WAKE_TURN_ERRORS = "thread errors when woken";
const WAKE_TURN_ERROR_MS = 10_000;
const REARMS_PER_TICK = 2;
const REARM_PACE_MS = 5_000;
/** Who the wake gap holds: leads only. */
const gapped = (recipient: string) => recipient.startsWith("lead:");

export const nudgeText = (n: number, senders: string[]) =>
  `[orchestrator] ${n} actionable ${n === 1 ? "item" : "items"} waiting (${senders.join(", ")}): call orch_inbox now.`;
export const decisionNudgeText = (cards: { ref: string; sender: string }[]) =>
  `[orchestrator] ${cards.length} new ${cards.length === 1 ? "decision" : "decisions"} waiting (${cards.map((c) => `${c.ref} from ${c.sender}`).join(", ")}): call orch_inbox now.`;
export const NUDGE_RE = /^\[orchestrator\] \d+ (?:actionable items?|new decisions?) waiting \(.*\): call orch_inbox now\.$/;

function wakeFailureMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message || e.name : String(e);
  let msg = redactSecrets(raw.replace(/\[orchestrator\] Inbox wake[\s\S]*/i, "[body omitted]"));
  msg = msg.replace(/\s+/g, " ").trim();
  if (!msg) return "unknown error";
  return msg.length > 200 ? `${msg.slice(0, 199)}…` : msg;
}

export class BatchInbox {
  private inflight = new Set<string>();
  private shut = false;
  private db: Db;
  private now: () => number;
  private rulesCache: WakeRulesState | null = null;
  private hostOfflineNextCheck = new Map<string, number>();
  private hostOfflineConnectedSince = new Map<string, number>();
  /** An item's text as its recipient reads it (the engine's render): its own ack/reply line and any label. */
  private render: (itemId: string) => string | null;
  private onCosDecisionsDelivered: (refs: string[], at: number) => void;
  constructor(
    db: Db,
    now: () => number,
    render: (itemId: string) => string | null = () => null,
    onCosDecisionsDelivered: (refs: string[], at: number) => void = () => {},
  ) {
    this.db = db;
    this.now = now;
    this.render = render;
    this.onCosDecisionsDelivered = onCosDecisionsDelivered;
    ensureWakeRuleTables(db);
    // Named, idempotent schema, outside the numbered migrations.
    db.exec(`CREATE TABLE IF NOT EXISTS inbox_entries (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL UNIQUE,
      recipient TEXT NOT NULL, severity TEXT NOT NULL, needs_reply INTEGER NOT NULL,
      due_at INTEGER, acked_at INTEGER, arrived_at INTEGER,
      urgency TEXT NOT NULL DEFAULT 'high', wake_kind TEXT NOT NULL DEFAULT 'info_mail',
      explicit_severity INTEGER NOT NULL DEFAULT 0, cos_lead_copy INTEGER NOT NULL DEFAULT 0,
      woken_at INTEGER, nudged_at INTEGER, owner_shown_at INTEGER);
      CREATE INDEX IF NOT EXISTS inbox_unread ON inbox_entries(recipient, acked_at, seq);
      -- here, not in MIGRATIONS: this table is made after the migrations run
      CREATE INDEX IF NOT EXISTS inbox_actionable ON inbox_entries(seq) WHERE acked_at IS NULL;
      CREATE TABLE IF NOT EXISTS inbox_reads (
      token TEXT PRIMARY KEY, recipient TEXT NOT NULL, thread_id TEXT NOT NULL, through_seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS inbox_seen (
      recipient TEXT PRIMARY KEY, thread_id TEXT NOT NULL, through_seq INTEGER NOT NULL, seen_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS inbox_read_parts (
      seq INTEGER NOT NULL, thread_id TEXT NOT NULL, body_hash TEXT NOT NULL, part INTEGER NOT NULL,
      PRIMARY KEY(seq, thread_id, body_hash, part));
      CREATE TABLE IF NOT EXISTS inbox_wakes (
      recipient TEXT PRIMARY KEY, token TEXT NOT NULL, state TEXT NOT NULL, due_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, last_at INTEGER, queued_id TEXT, through_seq INTEGER NOT NULL, note TEXT, recover_on_idle INTEGER NOT NULL DEFAULT 0, urgency TEXT NOT NULL DEFAULT 'high');
      CREATE TABLE IF NOT EXISTS inbox_wake_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL, thread_id TEXT NOT NULL, token TEXT NOT NULL,
      attempt INTEGER NOT NULL, at INTEGER NOT NULL, delivery TEXT NOT NULL, queued_id TEXT, items INTEGER NOT NULL, actionable INTEGER NOT NULL, urgency TEXT NOT NULL DEFAULT 'high');
      CREATE INDEX IF NOT EXISTS inbox_wake_log_by ON inbox_wake_log(recipient, at);
      CREATE INDEX IF NOT EXISTS inbox_wake_thread ON inbox_wake_log(thread_id, queued_id)
        WHERE delivery IN ('queued','nudged') AND queued_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS inbox_wake_queued ON inbox_wake_log(queued_id) WHERE delivery='queued' AND queued_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS inbox_wake_nudged ON inbox_wake_log(queued_id) WHERE delivery='nudged' AND queued_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS inbox_wake_rearms (
        recipient TEXT NOT NULL, thread_id TEXT NOT NULL, at INTEGER NOT NULL, token TEXT, immediate_through_seq INTEGER);
      CREATE INDEX IF NOT EXISTS inbox_wake_rearms_by ON inbox_wake_rearms(recipient, thread_id, at);
`);
    tx(db, () => {
      addColumn(db, "inbox_entries", "arrived_at", "INTEGER");
      addColumn(db, "inbox_entries", "urgency", "TEXT NOT NULL DEFAULT 'high'");
      addColumn(db, "inbox_entries", "wake_kind", "TEXT NOT NULL DEFAULT 'info_mail'");
      addColumn(db, "inbox_entries", "explicit_severity", "INTEGER NOT NULL DEFAULT 0");
      addColumn(db, "inbox_entries", "cos_lead_copy", "INTEGER NOT NULL DEFAULT 0");
      addColumn(db, "inbox_entries", "woken_at", "INTEGER");
      addColumn(db, "inbox_entries", "nudged_at", "INTEGER");
      addColumn(db, "inbox_entries", "owner_shown_at", "INTEGER");
      addColumn(db, "inbox_entries", "reminded_seq", "INTEGER");
      addColumn(db, "inbox_wakes", "recover_on_idle", "INTEGER NOT NULL DEFAULT 0");
      addColumn(db, "inbox_wakes", "nudged_at", "INTEGER");
      addColumn(db, "inbox_wakes", "digest_seq", "INTEGER");
      addColumn(db, "inbox_wakes", "digest_turn", "TEXT");
      addColumn(db, "inbox_wakes", "reminder_seqs", "TEXT");
      addColumn(db, "inbox_wakes", "urgency", "TEXT NOT NULL DEFAULT 'high'");
      addColumn(db, "inbox_wakes", "host_offline_poked_id", "TEXT");
      addColumn(db, "inbox_wakes", "host_offline_attempts", "INTEGER NOT NULL DEFAULT 0");
      addColumn(db, "inbox_wake_log", "urgency", "TEXT NOT NULL DEFAULT 'high'");
      db.exec(`CREATE INDEX IF NOT EXISTS inbox_unread_due ON inbox_entries(due_at) WHERE acked_at IS NULL AND due_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS inbox_unread_low_kind ON inbox_entries(wake_kind, arrived_at) WHERE acked_at IS NULL AND cos_lead_copy=0 AND due_at IS NULL;
        INSERT INTO sqlite_sequence(name,seq) SELECT 'inbox_entries',0
        WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='inbox_entries');
        UPDATE sqlite_sequence SET seq=MAX(seq,
          COALESCE((SELECT MAX(seq) FROM inbox_entries),0),
          COALESCE((SELECT MAX(through_seq) FROM inbox_reads),0),
          COALESCE((SELECT MAX(through_seq) FROM inbox_wakes),0))
        WHERE name='inbox_entries'`);
      addColumn(db, "inbox_wake_rearms", "token", "TEXT");
      addColumn(db, "inbox_wake_rearms", "immediate_through_seq", "INTEGER");
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS inbox_wake_rearms_token ON inbox_wake_rearms(token) WHERE token IS NOT NULL;
        CREATE INDEX IF NOT EXISTS inbox_wake_rearms_at ON inbox_wake_rearms(at)`);
    });
  }

  wakeRules(): WakeRulesState {
    if (!this.rulesCache) this.rulesCache = loadWakeRules(this.db);
    return this.rulesCache;
  }

  lowWindowMs(overrideMs?: number): number {
    if (overrideMs !== undefined) return Math.max(0, overrideMs);
    return this.wakeRules().lowWindowMinutes * 60_000;
  }

  refreshRules(): void {
    if (this.closed) return;
    this.rulesCache = loadWakeRules(this.db);
  }

  private tierOf(wakeKind: string, rules = this.wakeRules()): UrgencyTier {
    return resolveWakeTier(wakeKind, rules);
  }

  private lowKindSql(rules = this.wakeRules()): { kinds: string[]; isLowExpr: string; isHighExpr: string } {
    const kinds = lowWakeKinds(rules);
    if (!kinds.length) return { kinds, isLowExpr: "0", isHighExpr: "1" };
    const list = kinds.map((k) => `'${k}'`).join(",");
    return { kinds, isLowExpr: `e.wake_kind IN (${list})`, isHighExpr: `e.wake_kind NOT IN (${list})` };
  }

  /** Closed, or its database is: a flush or nudge that resumes after it touches nothing (a plugin reload closes the database). */
  get closed(): boolean {
    return this.shut || !isOpen(this.db);
  }

  close(): void {
    this.shut = true;
  }

  sync(): void {
    if (this.closed) return;
    // Open states by name so items_state is used. Imported mail keeps its own severity, needs-reply and deadline.
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO inbox_entries(item_id,recipient,severity,needs_reply,due_at,arrived_at,urgency,wake_kind,explicit_severity,cos_lead_copy)
       SELECT i.id,i.recipient,
         CASE WHEN x.item_id IS NOT NULL THEN (CASE WHEN json_extract(x.json,'$.severity')='INFO' THEN 'INFO' ELSE 'ACTION' END)
              WHEN i.needs_ack=1 OR i.kind IN ('alarm','decision.new') THEN 'ACTION' ELSE 'INFO' END,
         CASE WHEN x.item_id IS NOT NULL THEN COALESCE(json_extract(x.json,'$.needsReply'),0) ELSE 0 END,
         x.due_at,i.created_at,'high','',
         CASE WHEN x.item_id IS NOT NULL THEN 1 ELSE 0 END,
         0
       FROM items i LEFT JOIN external_mail x ON x.item_id=i.id
       WHERE i.state IN ('pending','queued','delivered') AND NOT EXISTS (SELECT 1 FROM inbox_entries e WHERE e.item_id=i.id) ORDER BY i.created_at,i.rowid`,
    ).run() as { changes: number | bigint };
    if (!Number(ins.changes)) return;
    const rules = this.wakeRules();
    const pending = this.db
      .prepare(
        `SELECT e.seq, e.severity, e.needs_reply, e.due_at, e.explicit_severity, i.kind, i.sender, i.recipient, i.ref, i.body, i.send_key, i.needs_ack
         FROM inbox_entries e JOIN items i ON i.id=e.item_id
         WHERE e.wake_kind=''`,
      )
      .all() as {
      seq: number;
      severity: string;
      needs_reply: number;
      due_at: number | null;
      explicit_severity: number;
      kind: string;
      sender: string;
      recipient: string;
      ref: string | null;
      body: string;
      send_key: string | null;
      needs_ack: number;
    }[];
    const upd = this.db.prepare(`UPDATE inbox_entries SET urgency=?, wake_kind=?, cos_lead_copy=? WHERE seq=?`);
    for (const r of pending) {
      const cls = classifyWakeItem(
        {
          kind: r.kind,
          sender: r.sender,
          recipient: r.recipient,
          ref: r.ref,
          body: r.body,
          sendKey: r.send_key,
          severity: r.severity,
          explicitSeverity: r.explicit_severity === 1,
          needsAck: r.needs_ack === 1,
          needsReply: r.needs_reply === 1,
          dueAt: r.due_at,
        },
        rules,
      );
      upd.run(cls.tier, cls.wakeKind, cls.cosLeadCopy ? 1 : 0, r.seq);
    }
  }

  /** When the recipient read an item (acked it in a batch), null if not yet or dropped: receipt's readAt, without the wake. */
  readAt(itemId: string): number | null {
    const e = this.db.prepare(`SELECT acked_at FROM inbox_entries WHERE item_id=?`).get(itemId) as { acked_at: number | null } | undefined;
    return !e || e.acked_at === DROPPED ? null : e.acked_at;
  }

  receipt(itemId: string): { readAt: number | null; wake: string | null } {
    const e = this.db.prepare(`SELECT recipient, seq, acked_at FROM inbox_entries WHERE item_id=?`).get(itemId) as { recipient: string; seq: number; acked_at: number | null } | undefined;
    if (!e) return { readAt: null, wake: null };
    const w = e.acked_at === null ? (this.db.prepare(`SELECT state FROM inbox_wakes WHERE recipient=? AND through_seq>=?`).get(e.recipient, e.seq) as { state: string } | undefined) : undefined;
    return { readAt: e.acked_at === DROPPED ? null : e.acked_at, wake: w?.state ?? null };
  }

  record(it: Item, policy: MailPolicy = {}): void {
    const severity = policy.severity ?? (it.needsAck || it.kind === "alarm" || it.kind === "decision.new" ? "ACTION" : "INFO");
    if (!["ACTION", "INFO"].includes(severity) || (policy.dueAt != null && (!Number.isSafeInteger(policy.dueAt) || policy.dueAt < 0)))
      throw new EngineError("invalid", "invalid severity or due time");
    const explicitSeverity = policy.explicitSeverity ?? policy.severity !== undefined;
    const needsReply = policy.needsReply === true;
    const dueAt = policy.dueAt ?? null;
    const cls = classifyWakeItem(
      { kind: it.kind, sender: it.sender, recipient: it.recipient, ref: it.ref, body: it.body, sendKey: it.sendKey, severity, explicitSeverity, needsAck: it.needsAck, needsReply, dueAt },
      this.wakeRules(),
    );
    this.db
      .prepare(
        `INSERT OR IGNORE INTO inbox_entries(item_id,recipient,severity,needs_reply,due_at,arrived_at,urgency,wake_kind,explicit_severity,cos_lead_copy)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(it.id, it.recipient, severity, needsReply ? 1 : 0, dueAt, this.now(), cls.tier, cls.wakeKind, explicitSeverity ? 1 : 0, cls.cosLeadCopy ? 1 : 0);
  }

  policy(id: string, policy: MailPolicy): void {
    if (policy.severity !== undefined && !["INFO", "ACTION"].includes(policy.severity)) throw new EngineError("invalid", "invalid severity");
    if (policy.dueAt != null && (!Number.isSafeInteger(policy.dueAt) || policy.dueAt < 0)) throw new EngineError("invalid", "invalid due time");
    const it = this.db
      .prepare(`SELECT recipient, sender, kind, ref, body, send_key, needs_ack FROM items WHERE id=?`)
      .get(id) as { recipient: string; sender: string; kind: string; ref: string | null; body: string; send_key: string | null; needs_ack: number } | undefined;
    const explicitSeverity = policy.explicitSeverity ?? policy.severity !== undefined;
    const severity = policy.severity ?? (policy.needsReply || policy.dueAt != null || it?.ref?.startsWith("d-") ? "ACTION" : "INFO");
    const needsReply = policy.needsReply === true;
    const dueAt = policy.dueAt ?? null;
    const cls = it
      ? classifyWakeItem(
          { kind: it.kind, sender: it.sender, recipient: it.recipient, ref: it.ref, body: it.body, sendKey: it.send_key, severity, explicitSeverity, needsAck: it.needs_ack === 1, needsReply, dueAt },
          this.wakeRules(),
        )
      : { tier: (severity === "ACTION" || needsReply || dueAt != null ? "high" : "low") as UrgencyTier, wakeKind: "info_mail", cosLeadCopy: false };
    this.db
      .prepare(`UPDATE inbox_entries SET severity=?,needs_reply=?,due_at=?,urgency=?,wake_kind=?,explicit_severity=?,cos_lead_copy=? WHERE item_id=?`)
      .run(severity, needsReply ? 1 : 0, dueAt, cls.tier, cls.wakeKind, explicitSeverity ? 1 : 0, cls.cosLeadCopy ? 1 : 0, id);
  }

  private unread(address: string): Entry[] {
    const rules = this.wakeRules();
    const rows = this.db
      .prepare(
        `SELECT e.*,i.created_at,i.body,i.sender,i.kind,i.ref,i.send_key,(i.needs_ack=1 OR EXISTS (SELECT 1 FROM external_mail x WHERE x.item_id=i.id)) AS outcome FROM inbox_entries e JOIN items i ON i.id=e.item_id
      WHERE e.recipient=? AND e.acked_at IS NULL ORDER BY e.seq`,
      )
      .all(address) as Entry[];
    for (const r of rows) r.urgency = this.tierOf(r.wake_kind, rules);
    return rows;
  }

  private chunks(body: string): string[] {
    return body.match(/[\s\S]{1,4096}/gu) ?? [""];
  }

  private stub(id: string, body: string): string {
    const preview = body.match(/^[\s\S]{0,320}/u)![0];
    return `${preview}…\nRead all ${this.chunks(body).length} parts with orch_inbox(id="${id}", part=1), then read the inbox again for a cursor.`;
  }

  private trimUtf8(text: string, maxBytes: number): string {
    if (maxBytes <= 0) return "";
    let out = "";
    let bytes = 0;
    for (const ch of text) {
      const n = Buffer.byteLength(ch);
      if (bytes + n > maxBytes) break;
      out += ch;
      bytes += n;
    }
    return out;
  }

  private ownerPreview(r: Entry, body: string, maxBytes: number): string {
    const rendered = this.render(r.item_id) ?? body;
    const suffix = inboxResponseBytes(rendered) > INBOX_READ_BUDGET
      ? `…\n(truncated — read all ${this.chunks(body).length} parts with orch_inbox(id="${r.item_id}", part=1))`
      : `…\n(truncated — full message in orch_inbox(id="${r.item_id}"))`;
    const suffixBytes = Buffer.byteLength(suffix);
    const previewBudget = Math.max(0, Math.min(maxBytes - suffixBytes, WAKE_VISIBLE_PREVIEW_BYTES));
    const preview = this.trimUtf8(body, previewBudget).trimEnd();
    return preview ? `${preview}${suffix}` : this.trimUtf8(suffix.replace(/^…\n/, ""), maxBytes);
  }

  private formatVisibleOwnerText(entries: Entry[], cap = WAKE_VISIBLE_CAP): { visibleText: string; shownIds: string[] } {
    const parts: string[] = [];
    const shownIds: string[] = [];
    let used = 0;
    const sepBytes = 2;
    for (let i = 0; i < entries.length; i++) {
      const r = entries[i]!;
      const body = r.body.trim();
      if (!body) {
        shownIds.push(r.item_id);
        continue;
      }
      const remainingAfter = entries.length - i - 1;
      const moreReserve = remainingAfter > 0 ? Buffer.byteLength(`\n\n(+${remainingAfter} more — read with orch_inbox)`) : 0;
      const prefixBytes = parts.length ? sepBytes : 0;
      const avail = cap - used - prefixBytes - moreReserve;
      const bodyBytes = Buffer.byteLength(body);
      if (bodyBytes <= avail) {
        parts.push(body);
        shownIds.push(r.item_id);
        used += prefixBytes + bodyBytes;
        continue;
      }
      const preview = this.ownerPreview(r, body, avail);
      const previewBytes = Buffer.byteLength(preview);
      if (preview && previewBytes <= avail && (!parts.length || avail >= 160)) {
        parts.push(preview);
        shownIds.push(r.item_id);
        used += prefixBytes + previewBytes;
        continue;
      }
      const left = entries.length - i;
      const more = `(+${left} more — read with orch_inbox)`;
      if (used + prefixBytes + Buffer.byteLength(more) <= cap) parts.push(more);
      break;
    }
    return { visibleText: parts.join("\n\n"), shownIds };
  }

  private partKey(a: Agent, seq: number, id: string, body: string): [number, string, string] {
    return [seq, a.threadId, createHash("sha256").update(id).update(body, "utf16le").digest("hex")];
  }

  readItem(a: Agent, item: Item, body: string, rendered: string, part?: number): string {
    const id = item.id;
    if (part === undefined) return inboxResponseBytes(rendered) <= INBOX_READ_BUDGET
      ? rendered : `[${id}] ${item.kind} from ${item.sender}\n${this.stub(id, body)}`;
    const chunks = this.chunks(body);
    const chunk = chunks[part - 1];
    if (chunk === undefined) throw new EngineError("invalid", `part must be between 1 and ${chunks.length}`);
    const external = item.sender.startsWith("external:");
    const label = external && part > 1 ? `[${UNTRUSTED_LABEL}]\n` : "";
    const quote = external && part > 1 && !chunks[part - 2]!.endsWith("\n") ? "> " : "";
    const text = `[${id}] Part ${part} of ${chunks.length} from ${item.sender}\n${label}${quote}${chunk}`;
    this.sync();
    const row = this.db.prepare(`SELECT seq FROM inbox_entries WHERE item_id=? AND recipient=? AND acked_at IS NULL`).get(id, a.address) as { seq: number } | undefined;
    if (row) this.db.prepare(`INSERT OR IGNORE INTO inbox_read_parts VALUES(?,?,?,?)`).run(...this.partKey(a, row.seq, id, body), part);
    return text;
  }

  private isNoNoteAck(r: Entry): boolean {
    return r.wake_kind === "ack_notice" && !/,\s*note:\s*"[^"]+"/i.test(r.body);
  }

  private turnEndSubject(r: Entry): string | null {
    if (r.wake_kind !== "turn_end") return null;
    const m = r.body.match(/^((?:thread|lead):[^\s:]+(?::\d+)?):/);
    return m ? m[1]! : r.sender;
  }

  private supersededSeqs(all: Entry[]): Set<number> {
    const out = new Set<number>();
    const latestByRef = new Map<string, number>();
    const latestTurnEnd = new Map<string, number>();
    const latestStatusEcho = new Map<string, number>();
    const latestFromThread = new Map<string, number>();

    for (const r of all) {
      if (r.kind === "notice" && r.urgency === "low" && r.ref) {
        const k = `${r.sender}\0${r.ref}`;
        const prev = latestByRef.get(k);
        if (prev !== undefined) out.add(prev);
        latestByRef.set(k, r.seq);
      }
      const subject = this.turnEndSubject(r);
      if (subject && r.urgency === "low") {
        const prev = latestTurnEnd.get(subject);
        if (prev !== undefined) out.add(prev);
        latestTurnEnd.set(subject, r.seq);
      } else if (r.kind === "message" || r.kind === "decision.new" || (r.kind === "notice" && r.urgency === "high")) {
        latestFromThread.set(r.sender, r.seq);
      }
      if (r.wake_kind === "status_echo" && r.urgency === "low") {
        const k = r.ref
          ? `${r.sender}\0ref:${r.ref}`
          : r.send_key
            ? `${r.sender}\0key:${r.send_key}`
            : `${r.sender}\0body:${r.body.replace(/\s+/g, " ").trim()}`;
        const prev = latestStatusEcho.get(k);
        if (prev !== undefined) out.add(prev);
        latestStatusEcho.set(k, r.seq);
      }
    }
    for (const [subject, seq] of latestTurnEnd) {
      const later = latestFromThread.get(subject);
      if (later !== undefined && later > seq) out.add(seq);
    }
    return out;
  }

  private oneLineSummary(body: string, sender: string, max = 120): string {
    const flat = body.replace(/\s+/g, " ").trim();
    const prefix = sender.startsWith("external:") && !flat.includes(UNTRUSTED_LABEL) ? `[${UNTRUSTED_LABEL}] ` : "";
    const text = prefix + flat;
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  }

  private lowLine(r: Entry, body: string): string {
    const ref = r.ref && r.ref.length > 96 ? `${r.ref.slice(0, 96)}…` : r.ref;
    const summary = this.oneLineSummary(body, r.sender, 120);
    return `\n[${r.item_id}] ${r.kind} from ${r.sender}${ref ? `; ref=${ref}` : ""}; low${r.outcome ? "; outcome" : ""} — ${summary} (orch_inbox(id="${r.item_id}"))`;
  }

  private ackNoticeLine(ids: string[]): string {
    return `\n[ack notices] ${ids.length} ${ids.length === 1 ? "ack" : "acks"} (${ids.join(", ")}; no notes)`;
  }

  private copyConversation(r: Entry): string {
    const leadPair = r.body.match(/^\(copy of [a-z0-9-]+ to ([^)]+)\)/);
    if (leadPair) return [r.sender, leadPair[1]!.trim()].sort().join(" <-> ");
    const direct = r.body.match(/^\(copy of [^\n]*? direct message [a-z0-9-]+ to ([^,;)]+)/i);
    if (direct) return `owner <-> ${direct[1]!.trim()}`;
    return r.sender;
  }

  private cosCopyLine(conv: string, ids: string[]): string {
    const latest = ids.at(-1)!;
    const list = ids.length > 1 ? ` (${ids.join(", ")})` : "";
    return `\n[${latest}] copy from ${conv}: ${ids.length} ${ids.length === 1 ? "copy" : "copies"}${list}; low — orch_inbox(id="${latest}")`;
  }

  read(a: Agent, cap = INBOX_READ_BUDGET, size = (page: InboxPage) => inboxResponseBytes(JSON.stringify(page))): InboxPage {
    const { page, through } = this.readWithMeta(a, cap, size);
    if (through !== null) this.rememberSeen(a, through);
    return page;
  }

  private rememberSeen(a: Agent, through: number): void {
    this.db.prepare(`INSERT INTO inbox_seen (recipient,thread_id,through_seq,seen_at) VALUES(?,?,?,?)
      ON CONFLICT(recipient) DO UPDATE SET thread_id=excluded.thread_id, through_seq=excluded.through_seq, seen_at=excluded.seen_at
      WHERE inbox_seen.thread_id!=excluded.thread_id OR inbox_seen.through_seq<=excluded.through_seq`)
      .run(a.address, a.threadId, through, this.now());
  }

  private readWithMeta(a: Agent, cap = INBOX_READ_BUDGET, size = (page: InboxPage) => inboxResponseBytes(JSON.stringify(page))): { page: InboxPage; meta: WakeMeta; through: number | null } {
    this.sync();
    return tx(this.db, () => {
      const all = this.unread(a.address);
      const cursor = randomBytes(32).toString("hex");
      const superseded = this.supersededSeqs(all);
      const parts: string[] = [];
      let noNoteSlot = -1;
      const noNoteIds: string[] = [];
      const cosCopySlots = new Map<string, { slot: number; ids: string[] }>();
      const page = (count: number, lines: string[], stubbed = false): InboxPage => {
        const more = all.length - count;
        const summary = count
          ? `${more ? `${count} of ${all.length}` : count} unread, oldest first. After handling, orch_ack(through=${JSON.stringify(cursor)}) marks them read and closes what needs no outcome. Items marked "outcome" stay open until orch_ack(id, outcome) or a reply with ref=<its id>; decisions still use orch_ack(id, outcome).${all.slice(0, count).some((r) => r.kind === "copy") ? " Copies are read-only: no ack or reply." : ""}\n`
          : all.length ? `${all.length} unread. No ack cursor yet.\n` : "No unread mail.";
        return {
          cursor: count ? cursor : null,
          count,
          more,
          text: summary + lines.join("\n") + (more && count && !stubbed ? `\n\n${more} more unread, not shown here and not covered by this cursor: ack this cursor, then read them with orch_inbox.` : ""),
        };
      };
      let result = page(0, []);
      let count = 0;
      for (let i = 0; i < all.length; i++) {
        const r = all[i]!;
        if (superseded.has(r.seq)) {
          count = i + 1;
          result = page(count, parts);
          continue;
        }
        if (this.isNoNoteAck(r)) {
          const nextIds = [...noNoteIds, r.item_id];
          const line = this.ackNoticeLine(nextIds);
          const candidate = [...parts];
          if (noNoteSlot === -1) candidate.push(line);
          else candidate[noNoteSlot] = line;
          if (size(page(i + 1, candidate)) > cap) break;
          if (noNoteSlot === -1) noNoteSlot = parts.length;
          noNoteIds.push(r.item_id);
          parts[noNoteSlot] = line;
          count = i + 1;
          result = page(count, parts);
          continue;
        }
        if (a.address === "cos" && r.kind === "copy" && r.urgency === "low") {
          const conv = this.copyConversation(r);
          const existing = cosCopySlots.get(conv);
          const nextIds = existing ? [...existing.ids, r.item_id] : [r.item_id];
          const line = this.cosCopyLine(conv, nextIds);
          const candidate = [...parts];
          if (!existing) candidate.push(line);
          else candidate[existing.slot] = line;
          if (size(page(i + 1, candidate)) > cap) break;
          if (!existing) {
            cosCopySlots.set(conv, { slot: parts.length, ids: nextIds });
            parts.push(line);
          } else {
            existing.ids.push(r.item_id);
            parts[existing.slot] = line;
          }
          count = i + 1;
          result = page(count, parts);
          continue;
        }
        const body = this.render(r.item_id) ?? r.body;
        if (r.urgency === "low") {
          const part = this.lowLine(r, body);
          if (size(page(i + 1, [...parts, part])) > cap) break;
          parts.push(part);
          count = i + 1;
          result = page(count, parts);
          continue;
        }
        const ref = r.ref && r.ref.length > 96 ? `${r.ref.slice(0, 96)}…` : r.ref;
        const head = `\n[${r.item_id}] ${r.kind} from ${r.sender}${ref ? `; ref=${ref}` : ""}; ${r.severity}${r.outcome ? "; outcome" : ""}${r.needs_reply ? "; needsReply" : ""}${r.due_at != null ? `; dueAt=${r.due_at}` : ""}\n`;
        let part = head + body;
        if (size(page(i + 1, [...parts, part])) > cap) {
          const read = this.db.prepare(`SELECT COUNT(*) AS n FROM inbox_read_parts WHERE seq=? AND thread_id=? AND body_hash=?`).get(...this.partKey(a, r.seq, r.item_id, body)) as { n: number };
          if (read.n !== this.chunks(body).length) {
            if (!count) {
              const stub = page(0, [head + this.stub(r.item_id, body)], true);
              if (size(stub) <= cap) result = stub;
            }
            break;
          }
          part = head + "All parts read with orch_inbox.";
          if (size(page(i + 1, [...parts, part])) > cap) break;
        }
        parts.push(part);
        count = i + 1;
        result = page(count, parts);
      }
      if (size(result) > cap || (!result.count && all.length && result.text === page(0, []).text))
        throw new EngineError("invalid", "inbox budget is too small for the first item header");
      const through = result.count ? all[result.count - 1]!.seq : null;
      if (result.cursor)
        this.db.prepare(`INSERT INTO inbox_reads VALUES(?,?,?,?)`).run(result.cursor, a.address, a.threadId, through);
      const ownerEntries = all.filter(
        (r) => r.owner_shown_at == null && (r.kind === "owner.message" || r.kind === "owner.cos" || (r.sender === "person" && r.kind === "message")),
      );
      const { visibleText, shownIds } = this.formatVisibleOwnerText(ownerEntries);
      const meta: WakeMeta = {
        items: result.count + result.more,
        visibleText,
        ownerItemIds: shownIds,
      };
      return { page: result, meta, through };
    });
  }

  ack(a: Agent, cursor: string): number {
    if (!/^[0-9a-f]{64}$/.test(cursor)) throw new EngineError("forbidden", "ack-through requires a new cursor from orch_inbox");
    let ackedCosRefs: string[] = [];
    const ackedAt = this.now();
    const count = tx(this.db, () => {
      const r = this.db.prepare(`SELECT * FROM inbox_reads WHERE token=? AND recipient=? AND thread_id=?`).get(cursor, a.address, a.threadId) as
        | { through_seq: number }
        | undefined;
      if (!r) throw new EngineError("forbidden", "ack-through requires a cursor issued to this thread's inbox read");
      const rows = this.db.prepare(`SELECT item_id FROM inbox_entries WHERE recipient=? AND seq<=? AND acked_at IS NULL`).all(a.address, r.through_seq) as {
        item_id: string;
      }[];
      if (a.address === "cos" && rows.length) {
        ackedCosRefs = (
          this.db
            .prepare(
              `SELECT DISTINCT i.ref FROM inbox_entries e JOIN items i ON i.id=e.item_id
               WHERE e.recipient='cos' AND e.seq<=? AND e.acked_at IS NULL AND i.kind='decision.new' AND i.ref IS NOT NULL`,
            )
            .all(r.through_seq) as { ref: string }[]
        ).map((x) => x.ref);
      }
      // Read is not handled. What needs no outcome closes, as delivery closes it in per-message mode. What asks for an
      // outcome (needs_ack, and every imported item, which only an explicit ack completes) is only marked delivered: its
      // ack note, relay settlement, reply or receipt outcome still has to happen.
      const covered = `(SELECT item_id FROM inbox_entries WHERE recipient=? AND seq<=? AND acked_at IS NULL)`;
      const outcome = `(needs_ack=1 OR id IN (SELECT item_id FROM external_mail))`;
      this.db
        .prepare(`UPDATE items SET state='closed',closed_at=?,outcome=COALESCE(outcome,'read') WHERE id IN ${covered} AND NOT ${outcome} AND state IN ('pending','queued','delivered','dead')`)
        .run(ackedAt, a.address, r.through_seq);
      this.db
        .prepare(`UPDATE items SET state='delivered',delivered_at=COALESCE(delivered_at,?) WHERE id IN ${covered} AND ${outcome} AND state='pending'`)
        .run(ackedAt, a.address, r.through_seq);
      this.db.prepare(`DELETE FROM inbox_read_parts WHERE seq IN (SELECT seq FROM inbox_entries WHERE recipient=? AND seq<=? AND acked_at IS NULL)`).run(a.address, r.through_seq);
      this.db.prepare(`UPDATE inbox_entries SET acked_at=? WHERE recipient=? AND seq<=? AND acked_at IS NULL`).run(ackedAt, a.address, r.through_seq);
      // Do not cancel a queued wake: the same queue row can wake for remaining/new mail.
      this.db.prepare(`DELETE FROM inbox_wakes WHERE recipient=? AND through_seq<=? AND state NOT IN ('queued','sending')`).run(a.address, r.through_seq);
      // A cursor ack that reads something answers the wake, even past the digest cap or after it died: what is left gets a fresh one.
      if (rows.length) this.db.prepare(`DELETE FROM inbox_wakes WHERE recipient=? AND state IN ('sent','uncertain','dead')`).run(a.address);
      return rows.length;
    });
    if (ackedCosRefs.length) this.onCosDecisionsDelivered(ackedCosRefs, ackedAt);
    return count;
  }

  reroute(id: string, recipient: string): void {
    tx(this.db, () => {
      const moved = this.db
        .prepare(`UPDATE inbox_entries SET recipient=?, seq=(SELECT seq+1 FROM sqlite_sequence WHERE name='inbox_entries'),
          acked_at=NULL,arrived_at=? WHERE item_id=?`)
        .run(recipient, this.now(), id) as { changes: number | bigint };
      if (Number(moved.changes)) this.db.exec(`UPDATE sqlite_sequence SET seq=seq+1 WHERE name='inbox_entries'`);
      else this.sync();
    });
  }
  /**
   * A dead letter leaves its address's unread: the CoS handles it, and the next holder never gets it. Its entry stays,
   * with its policy and its place in the sequence, but marked DROPPED rather than read, so a receipt never reports
   * unread mail as read. A resend or re-route makes it unread again; a dead item is never backfilled.
   */
  dropped(id: string): void {
    this.db.prepare(`UPDATE inbox_entries SET acked_at=? WHERE item_id=? AND acked_at IS NULL`).run(DROPPED, id);
  }
  /**
   * All of an address's unread is dropped: it is an address nothing reads, the engine's own, whose items its
   * cards' acks close. Its wake goes once no unread is left under it (flush clears it).
   */
  droppedFor(address: string): void {
    this.db.prepare(`UPDATE inbox_entries SET acked_at=? WHERE recipient=? AND acked_at IS NULL`).run(DROPPED, address);
  }
  dropProject(slug: string): void {
    const worker = `thread:${slug}:`;
    this.db.prepare(`UPDATE inbox_entries SET acked_at=? WHERE acked_at IS NULL AND (recipient=? OR substr(recipient,1,?)=?)`)
      .run(DROPPED, `lead:${slug}`, worker.length, worker);
  }

  handoff(address: string): void {
    // A predecessor's queued wake cannot wake its successor; any late predecessor wake carries no mail.
    this.db.prepare(`DELETE FROM inbox_wakes WHERE recipient=?`).run(address);
    this.db.prepare(`DELETE FROM inbox_seen WHERE recipient=?`).run(address);
  }

  queuedOn(threadId: string): string[] {
    return (this.db.prepare(`SELECT DISTINCT queued_id FROM inbox_wake_log WHERE thread_id=? AND delivery IN ('queued','nudged') AND queued_id IS NOT NULL`).all(threadId) as { queued_id: string }[]).map((r) => r.queued_id);
  }
  unqueued(id: string): void {
    this.db.prepare(`UPDATE inbox_wake_log SET delivery='cancelled' WHERE queued_id=? AND delivery='queued'`).run(id);
    this.nudgeUnqueued(id);
  }

  /** A queued nudge left bb's queue: its log row stays, but no move needs to clear it any more. */
  private nudgeUnqueued(id: string): void {
    this.db.prepare(`UPDATE inbox_wake_log SET queued_id=NULL WHERE queued_id=? AND delivery='nudged'`).run(id);
  }

  wakes(): Wake[] {
    const { isHighExpr } = this.lowKindSql();
    const dueHigh = this.db.prepare(`SELECT 1 FROM inbox_entries e
      WHERE e.recipient=? AND e.acked_at IS NULL
        AND (e.needs_reply=1 OR e.due_at<=? OR (${isHighExpr} AND (e.due_at IS NULL OR e.severity!='INFO'))) LIMIT 1`);
    const now = this.now();
    const wakes = this.db.prepare(`SELECT * FROM inbox_wakes ORDER BY due_at`).all() as Wake[];
    for (const wake of wakes) {
      if (wake.state === "pending" && wake.urgency === "high" && !dueHigh.get(wake.recipient, now)) wake.urgency = "low";
    }
    return wakes;
  }

  observeWakeTurn(agent: Agent, status: string): void {
    if (status === agent.status) return;
    const recovering = status === "idle" || (status === "active" && agent.status === "error");
    const failed = status === "error" && agent.status === "active";
    const w = this.db.prepare(`SELECT * FROM inbox_wakes WHERE recipient=?`).get(agent.address) as Wake | undefined;
    if (!w) return;
    const lastAt = w.last_at;
    const recentSend = lastAt !== null && this.now() - lastAt <= WAKE_TURN_ERROR_MS && (w.state === "sending" || w.state === "sent");
    if (w.digest_seq !== null) {
      if (status === "active" && recentSend && w.digest_turn === null) {
        this.db.prepare(`UPDATE inbox_wakes SET digest_turn='active' WHERE recipient=?`).run(agent.address);
      } else if (status === "idle" && agent.status === "active" && w.digest_turn === "active") {
        if (w.state === "sent") this.rememberSeen(agent, w.digest_seq);
        this.db.prepare(`UPDATE inbox_wakes SET digest_turn='idle' WHERE recipient=?`).run(agent.address);
      } else {
        this.db.prepare(`UPDATE inbox_wakes SET digest_seq=NULL,digest_turn=NULL WHERE recipient=?`).run(agent.address);
      }
    }
    if (!recovering && !failed) return;
    let note = w.note;
    if (failed && recentSend && agent.activeAt != null && agent.activeAt >= lastAt) {
      if (w.attempts === 1 && note !== FIRST_WAKE_TURN_RECOVERED) note = FIRST_WAKE_TURN_ERROR;
      if (w.attempts === 2 && note === FIRST_WAKE_TURN_ERROR) note = WAKE_TURN_ERRORS;
    } else if (recovering && w.state === "dead" && note === WAKE_TURN_ERRORS && status === "active") {
      this.db.prepare(`UPDATE inbox_wakes SET recover_on_idle=1 WHERE recipient=?`).run(w.recipient);
    } else if (recovering && (note === FIRST_WAKE_TURN_ERROR || (status === "idle" && recentSend && w.attempts === 1))
      && (status === "idle" || !recentSend || w.attempts !== 2)) {
      note = FIRST_WAKE_TURN_RECOVERED;
    }
    if (note !== w.note) this.db.prepare(`UPDATE inbox_wakes SET note=? WHERE recipient=?`).run(note, w.recipient);
  }

  private canReplaceWake(wake: Wake, threadId: string): boolean {
    if (wake.state === "dead") return true;
    if (wake.state === "sending" && !this.inflight.has(wake.recipient) && !this.db.prepare(`SELECT 1 FROM inbox_entries
      WHERE recipient=? AND seq<=? AND acked_at IS NULL LIMIT 1`).get(wake.recipient, wake.through_seq)) return true;
    if (wake.attempts < 2 || !["sent", "sending", "uncertain"].includes(wake.state)) return false;
    return !this.db.prepare(`SELECT 1 FROM inbox_wake_log
      WHERE recipient=? AND thread_id=? AND token=? AND delivery IN ('sent','dispatched','queued') LIMIT 1`)
      .get(wake.recipient, threadId, wake.token);
  }

  worktreeRemoved(address: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM inbox_wakes WHERE recipient=? AND note=?`).get(address, WORKTREE_REMOVED);
  }
  /** One item read without a digest (the CoS answered it with its reply tool). */
  readOne(id: string): void {
    this.db.prepare(`UPDATE inbox_entries SET acked_at=? WHERE item_id=? AND acked_at IS NULL`).run(this.now(), id);
  }

  ackSeenItem(a: Agent, id: string): void {
    this.db.prepare(`UPDATE inbox_entries AS e SET acked_at=? WHERE item_id=? AND recipient=? AND acked_at IS NULL AND (
      EXISTS (SELECT 1 FROM inbox_seen s WHERE s.recipient=e.recipient AND s.thread_id=? AND s.through_seq>=e.seq)
      OR EXISTS (SELECT 1 FROM inbox_wakes w WHERE w.recipient=e.recipient AND w.state IN ('sent','sending')
        AND w.digest_turn='active' AND w.digest_seq>=e.seq))`).run(this.now(), id, a.address, a.threadId);
  }
  /** The owner's Resend: a wake that went out, is unsure or died starts again now, so the recipient is woken for its unread. */
  rewake(address: string): boolean {
    const updated = this.db
      .prepare(`UPDATE inbox_wakes SET state='pending',token=?,attempts=0,due_at=?,queued_id=NULL,host_offline_poked_id=NULL,host_offline_attempts=0,note=?,recover_on_idle=0,nudged_at=NULL WHERE recipient=? AND state IN ('dead','sent','uncertain')`)
      .run(token(), this.now(), RESTARTED, address) as { changes: number | bigint };
    return Number(updated.changes) > 0;
  }
  /** The CoS's retry_wake: as the owner's Resend, for a wake that died or went out unanswered. */
  retry(address: string): void {
    this.rewake(address);
  }

  private rearm(w: Wake, a: Agent, now: number, immediate = false, paused?: (itemId: string) => boolean): boolean {
    return tx(this.db, () => {
      let through: number | null = null;
      if (immediate) {
        const unread = this.actionable(now, a.address).filter((r) => !paused?.(r.item_id));
        if (!unread.length) return false;
        through = unread.at(-1)!.seq;
        const used = this.db.prepare(`SELECT 1 FROM inbox_wake_rearms WHERE recipient=? AND immediate_through_seq>=?`).get(a.address, unread[0]!.seq);
        if (used) return false;
      } else {
        const used = this.db
          .prepare(`SELECT COUNT(*) AS n FROM inbox_wake_rearms WHERE recipient=? AND thread_id=? AND at>?`)
          .get(a.address, a.threadId, now - REARM_WINDOW_MS) as { n: number };
        if (used.n >= REARM_CAP) return false;
      }
      const recent = this.db.prepare(`SELECT COUNT(*) AS n FROM inbox_wake_rearms WHERE at>?`).get(now - REARM_PACE_MS) as { n: number };
      if (recent.n >= REARMS_PER_TICK) {
        if (immediate && !w.recover_on_idle)
          this.db.prepare(`UPDATE inbox_wakes SET recover_on_idle=1 WHERE recipient=? AND token=? AND state='dead'`).run(a.address, w.token);
        return false;
      }
      const next = token();
      const r = this.db
        .prepare(`UPDATE inbox_wakes SET state='pending',token=?,attempts=0,due_at=?,queued_id=NULL,host_offline_poked_id=NULL,host_offline_attempts=0,note=NULL,recover_on_idle=0,nudged_at=NULL WHERE recipient=? AND token=? AND state='dead'`)
        .run(next, now, a.address, w.token) as { changes: number | bigint };
      if (!Number(r.changes)) return false;
      this.db.prepare(`INSERT INTO inbox_wake_rearms(recipient,thread_id,at,token,immediate_through_seq) VALUES(?,?,?,?,?)`).run(a.address, a.threadId, now, next, through);
      return true;
    });
  }

  rearmOnIdle(a: Agent, paused: (itemId: string) => boolean): boolean {
    const w = this.db.prepare(`SELECT * FROM inbox_wakes WHERE recipient=? AND state='dead'`).get(a.address) as Wake | undefined;
    return !!w && this.rearm(w, a, this.now(), true, paused);
  }

  wasRearmed(token: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM inbox_wake_rearms WHERE token=?`).get(token);
  }

  private actionable(now: number, address?: string, lowWindowMs = this.lowWindowMs(), unseenOnly = false): { recipient: string; item_id: string; seq: number; since: number; arrived_at: number | null }[] {
    const { isLowExpr, isHighExpr } = this.lowKindSql();
    const lowCutoff = now - lowWindowMs;
    const lowClause = lowWindowMs > 0 ? ` OR (${isLowExpr} AND e.cos_lead_copy=0 AND e.due_at IS NULL AND COALESCE(e.arrived_at,i.created_at)<=?)` : "";
    const sinceExpr = lowWindowMs > 0
      ? `CASE WHEN ${isLowExpr} AND e.needs_reply=0 AND e.due_at IS NULL THEN COALESCE(e.arrived_at,i.created_at)+? ELSE ${ACTIONABLE_SINCE} END`
      : ACTIONABLE_SINCE;
    const params: unknown[] = [];
    if (lowWindowMs > 0) params.push(lowWindowMs);
    params.push(now, now);
    if (lowWindowMs > 0) params.push(lowCutoff);
    if (address !== undefined) params.push(address);
    return this.db
      .prepare(
        `SELECT e.recipient, e.item_id, e.seq, e.arrived_at, ${sinceExpr} AS since FROM inbox_entries e JOIN items i ON i.id=e.item_id
      WHERE e.acked_at IS NULL AND i.kind!='copy' AND (e.needs_reply=1 OR (${isHighExpr} AND (e.due_at IS NULL OR e.due_at<=?)) OR (e.due_at IS NOT NULL AND e.due_at<=?)${lowClause})
      ${unseenOnly ? "AND NOT EXISTS (SELECT 1 FROM inbox_seen s JOIN agents a ON a.thread_id=s.thread_id AND a.retired_at IS NULL WHERE s.recipient=e.recipient AND s.through_seq>=e.seq)" : ""}
      ${address === undefined ? "" : "AND e.recipient=?"} ORDER BY e.seq`,
      )
      .all(...params) as { recipient: string; item_id: string; seq: number; since: number; arrived_at: number | null }[];
  }

  waiting(now: number, paused: (itemId: string) => boolean, cutoffFor?: (recipient: string) => number | null | undefined): Map<string, { since: number; sequences: Set<number> }> {
    const out = new Map<string, { since: number; sequences: Set<number> }>();
    const cutoffs = new Map<string, number | null | undefined>();
    for (const r of this.actionable(now, undefined, this.lowWindowMs(), true)) {
      if (paused(r.item_id)) continue;
      if (!cutoffs.has(r.recipient)) cutoffs.set(r.recipient, cutoffFor?.(r.recipient));
      if (!afterCutoff(r.arrived_at, cutoffs.get(r.recipient))) continue;
      const cur = out.get(r.recipient);
      if (cur) {
        cur.since = Math.min(cur.since, r.since);
        cur.sequences.add(r.seq);
      } else out.set(r.recipient, { since: r.since, sequences: new Set([r.seq]) });
    }
    return out;
  }

  /** The last time the recipient read mail (a cursor ack, or one item answered), or null. */
  lastRead(address: string): number | null {
    const r = this.db.prepare(`SELECT MAX(acked_at) AS at FROM inbox_entries WHERE recipient=? AND acked_at>0`).get(address) as { at: number | null };
    return r.at;
  }

  /** Whether the recipient's wake is dead, or was re-armed for this holder's thread in the window and nothing has been read since. */
  wakeFailing(address: string, threadId: string, now: number, cutoff?: number | null): boolean {
    const unseen = this.actionable(now, address, this.lowWindowMs(), true).filter((r) => afterCutoff(r.arrived_at, cutoff));
    if (!unseen.length) return false;
    const dead = this.db.prepare(`SELECT through_seq FROM inbox_wakes WHERE recipient=? AND state='dead'`).get(address) as { through_seq: number } | undefined;
    if (dead && unseen.some((r) => r.seq <= dead.through_seq)) return true;
    const r = this.db.prepare(`SELECT MAX(at) AS at FROM inbox_wake_rearms WHERE recipient=? AND thread_id=? AND at>?`).get(address, threadId, now - REARM_WINDOW_MS) as { at: number | null };
    const seen = this.db.prepare(`SELECT seen_at FROM inbox_seen WHERE recipient=? AND thread_id=?`).get(address, threadId) as { seen_at: number } | undefined;
    return r.at !== null && Math.max(this.lastRead(address) ?? 0, seen?.seen_at ?? 0) < r.at;
  }

  wakeState(address: string): string | null {
    return (this.db.prepare(`SELECT state FROM inbox_wakes WHERE recipient=?`).get(address) as { state: string } | undefined)?.state ?? null;
  }
  private markReminded(recipient: string, sequences: string | null): void {
    if (sequences === null) return;
    this.db.prepare(`UPDATE inbox_entries SET reminded_seq=seq
      WHERE recipient=? AND acked_at IS NULL AND seq IN (SELECT value FROM json_each(?))`).run(recipient, sequences);
  }

  dispatched(id: string): void {
    const at = this.now();
    const w = tx(this.db, () => {
      const dispatched = this.db.prepare(`UPDATE inbox_wakes SET state='sent',last_at=?,queued_id=NULL,host_offline_poked_id=NULL,host_offline_attempts=0
        WHERE queued_id=? AND state='queued' RETURNING recipient,through_seq,reminder_seqs`)
        .get(at, id) as Pick<Wake, "recipient" | "through_seq" | "reminder_seqs"> | undefined;
      if (dispatched) this.markReminded(dispatched.recipient, dispatched.reminder_seqs);
      return dispatched;
    });
    this.hostOfflineNextCheck.delete(id);
    this.hostOfflineConnectedSince.delete(id);
    // a queued wake starts its turn when bb dispatches it: that is the wake's time for the gap and the counts
    this.db.prepare(`UPDATE inbox_wake_log SET delivery='dispatched',at=? WHERE queued_id=? AND delivery='queued'`).run(at, id);
    this.nudgeUnqueued(id);
    if (w?.recipient === "cos") {
      const refs = this.markCosDecisionsWoken(w.through_seq, at);
      if (refs.length) this.onCosDecisionsDelivered(refs, at);
    }
    this.clearAcknowledgedWakes();
  }
  /** A queued wake was removed before it went: it is dead. Returns the wake, for the engine to tell the CoS. */
  cancelled(id: string): { recipient: string; token: string; note: string } | null {
    const w = this.db.prepare(`SELECT recipient, token FROM inbox_wakes WHERE queued_id=? AND state!='dead'`).get(id) as { recipient: string; token: string } | undefined;
    const note = "queued wake cancelled; unread mail retained";
    this.db.prepare(`UPDATE inbox_wakes SET state='dead',due_at=?,note=?,host_offline_poked_id=NULL,host_offline_attempts=0 WHERE queued_id=?`).run(this.now(), note, id);
    this.hostOfflineNextCheck.delete(id);
    this.hostOfflineConnectedSince.delete(id);
    this.db.prepare(`UPDATE inbox_wake_log SET delivery='cancelled' WHERE queued_id=? AND delivery='queued'`).run(id);
    this.nudgeUnqueued(id);
    return w ? { ...w, note } : null;
  }
  missingQueue(id: string): void {
    // Absence after downtime is not proof of dispatch. Retry the wake after the timeout; never close mail.
    this.db
      .prepare(`UPDATE inbox_wakes SET state='uncertain',last_at=?,queued_id=NULL,host_offline_poked_id=NULL,host_offline_attempts=0,note='queue absent after downtime' WHERE queued_id=?`)
      .run(this.now(), id);
    this.hostOfflineNextCheck.delete(id);
    this.hostOfflineConnectedSince.delete(id);
  }

  /**
   * The last high-urgency wake that went to this address's current thread (sent, queued or dispatched), or null.
   * Excludes low-window wakes so a timed batch never delays a subsequent high item through lead gapMs.
   */
  lastWake(address: string, threadId: string): number | null {
    const r = this.db.prepare(`SELECT MAX(at) AS at FROM inbox_wake_log WHERE recipient=? AND thread_id=? AND delivery NOT IN ('cancelled','nudged') AND urgency!='low'`).get(address, threadId) as { at: number | null };
    return r.at;
  }

  /** Whether a high-urgency wake started a turn for this address after `since`. */
  wokenSince(address: string, since: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM inbox_wake_log WHERE recipient=? AND at>? AND delivery IN ('sent','dispatched') AND urgency!='low' LIMIT 1`).get(address, since);
  }

  /**
   * Unread that skips the wake gap: anything from the owner (a direct message, a card answer, a deliverable approved,
   * changes asked or a next action) and anything whose deadline has passed.
   */
  private urgent(address: string, now: number, paused?: (itemId: string) => boolean): boolean {
    const rows = this.db
      .prepare(
        `SELECT e.item_id FROM inbox_entries e JOIN items i ON i.id=e.item_id WHERE e.recipient=? AND e.acked_at IS NULL
      AND (i.sender='person' OR (e.due_at IS NOT NULL AND e.due_at<=?))`,
      )
      .all(address, now) as { item_id: string }[];
    return rows.some((r) => !paused?.(r.item_id));
  }

  private cosRewakeAt(debounceMs: number): number | null {
    if (debounceMs <= 0) return null;
    const w = this.db
      .prepare(`SELECT last_at, through_seq FROM inbox_wakes WHERE recipient='cos' AND state IN ('sent','sending') AND attempts<2 AND last_at IS NOT NULL`)
      .get() as { last_at: number; through_seq: number } | undefined;
    if (!w) return null;
    const hasNewer = this.db
      .prepare(
        `SELECT 1 FROM inbox_entries e JOIN items i ON i.id=e.item_id
         WHERE e.recipient='cos' AND e.acked_at IS NULL AND e.seq>? AND i.kind='decision.new' AND i.state!='closed' LIMIT 1`,
      )
      .get(w.through_seq);
    return hasNewer ? w.last_at + debounceMs : null;
  }

  /**
   * When the wake timer must next run a flush: the earliest pending wake still to come due, the earliest unread
   * deadline still to come, or the earliest unread low-urgency batch window expiry.
   */
  nextDue(now: number, paused?: (itemId: string) => boolean, steerAt?: (recipient: string) => number | null, steerCheckedAt = now, lowWindowMsOverride?: number, debounceMs = 0): number | null {
    const wake = this.db.prepare(`SELECT MIN(due_at) AS at FROM inbox_wakes WHERE state='pending' AND due_at>?`).get(now) as { at: number | null };
    let next = wake.at;
    const rewakeAt = this.cosRewakeAt(debounceMs);
    if (rewakeAt !== null && rewakeAt > now && (next === null || rewakeAt < next)) next = rewakeAt;
    // A threshold crossed since the last flush looked (after its passes, before this) gets one catch-up flush.
    if (steerAt) {
      const steerRecipients = new Set<string>(
        (this.db.prepare(`SELECT recipient FROM inbox_wakes WHERE nudged_at IS NULL AND urgency='high'`).all() as { recipient: string }[]).map((r) => r.recipient),
      );
      if (!steerRecipients.has("cos") && this.hasUnnudgedCosDecision()) steerRecipients.add("cos");
      for (const recipient of steerRecipients) {
        const at = steerAt(recipient);
        if (at === null || at <= steerCheckedAt) continue;
        const when = Math.max(at, now + 1);
        if (next === null || when < next) next = when;
      }
    }
    for (const r of this.db.prepare(`SELECT item_id, due_at FROM inbox_entries WHERE acked_at IS NULL AND due_at IS NOT NULL AND due_at>? ORDER BY due_at`).all(now) as { item_id: string; due_at: number }[]) {
      if (paused?.(r.item_id)) continue;
      if (next === null || r.due_at < next) next = r.due_at;
      break;
    }
    const windowMs = this.lowWindowMs(lowWindowMsOverride);
    if (windowMs > 0) {
      const cutoff = now - windowMs;
      const findEarliest = this.db.prepare(
        `SELECT item_id, arrived_at, seq FROM inbox_entries
         WHERE acked_at IS NULL AND cos_lead_copy=0 AND due_at IS NULL AND wake_kind=? AND arrived_at>?
         ORDER BY arrived_at LIMIT 1`,
      );
      const findAfterPaused = paused
        ? this.db.prepare(
            `SELECT item_id, arrived_at, seq FROM inbox_entries
             WHERE acked_at IS NULL AND cos_lead_copy=0 AND due_at IS NULL AND wake_kind=? AND arrived_at>=? AND (arrived_at>? OR seq>?)
             ORDER BY arrived_at, seq LIMIT 1`,
          )
        : null;
      for (const k of lowWakeKinds(this.wakeRules())) {
        let row = findEarliest.get(k, cutoff) as { item_id: string; arrived_at: number; seq: number } | undefined;
        while (row && paused?.(row.item_id)) {
          row = findAfterPaused!.get(k, row.arrived_at, row.arrived_at, row.seq) as { item_id: string; arrived_at: number; seq: number } | undefined;
        }
        if (row) {
          const when = row.arrived_at + windowMs;
          if (next === null || when < next) next = when;
        }
      }
    }
    return next;
  }

  /**
   * Whether something came due in (since, now], while a flush waited on a delivery: an unread, unpaused deadline,
   * a pending wake, or an unread low-urgency batch window.
   */
  cameDue(since: number, now: number, paused?: (itemId: string) => boolean, steerAt?: (recipient: string) => number | null, lowWindowMsOverride?: number, debounceMs = 0): boolean {
    if (this.db.prepare(`SELECT 1 FROM inbox_wakes WHERE state='pending' AND due_at>? AND due_at<=? LIMIT 1`).get(since, now)) return true;
    const rewakeAt = this.cosRewakeAt(debounceMs);
    if (rewakeAt !== null && rewakeAt > since && rewakeAt <= now) return true;
    if (steerAt) {
      const steerRecipients = new Set<string>(
        (this.db.prepare(`SELECT recipient FROM inbox_wakes WHERE nudged_at IS NULL AND urgency='high'`).all() as { recipient: string }[]).map((r) => r.recipient),
      );
      if (!steerRecipients.has("cos") && this.hasUnnudgedCosDecision()) steerRecipients.add("cos");
      for (const recipient of steerRecipients) {
        const at = steerAt(recipient);
        if (at !== null && at > since && at <= now) return true;
      }
    }
    if (
      this.db
        .prepare(
          `SELECT 1 FROM inbox_entries e JOIN items i ON i.id=e.item_id
           WHERE e.recipient='cos' AND e.acked_at IS NULL AND i.kind='decision.new' AND i.state!='closed'
             AND COALESCE(e.arrived_at,i.created_at)>? AND COALESCE(e.arrived_at,i.created_at)<=? LIMIT 1`,
        )
        .get(since, now)
    )
      return true;
    const rows = this.db
      .prepare(`SELECT item_id FROM inbox_entries WHERE acked_at IS NULL AND due_at IS NOT NULL AND due_at>? AND due_at<=?`)
      .all(since, now) as { item_id: string }[];
    if (rows.some((r) => !paused?.(r.item_id))) return true;
    const windowMs = this.lowWindowMs(lowWindowMsOverride);
    if (windowMs > 0) {
      const lo = since - windowMs;
      const hi = now - windowMs;
      const checkOne = this.db.prepare(
        `SELECT item_id, arrived_at, seq FROM inbox_entries
         WHERE acked_at IS NULL AND cos_lead_copy=0 AND due_at IS NULL AND wake_kind=? AND arrived_at>? AND arrived_at<=?
         ORDER BY arrived_at LIMIT 1`,
      );
      const checkNext = paused
        ? this.db.prepare(
            `SELECT item_id, arrived_at, seq FROM inbox_entries
             WHERE acked_at IS NULL AND cos_lead_copy=0 AND due_at IS NULL AND wake_kind=? AND arrived_at>=? AND arrived_at<=? AND (arrived_at>? OR seq>?)
             ORDER BY arrived_at, seq LIMIT 1`,
          )
        : null;
      for (const k of lowWakeKinds(this.wakeRules())) {
        let row = checkOne.get(k, lo, hi) as { item_id: string; arrived_at: number; seq: number } | undefined;
        while (row && paused?.(row.item_id)) {
          row = checkNext!.get(k, row.arrived_at, hi, row.arrived_at, row.seq) as { item_id: string; arrived_at: number; seq: number } | undefined;
        }
        if (row) return true;
      }
    }
    return false;
  }

  private clearAcknowledgedWakes(): void {
    if (this.closed) return;
    this.db
      .prepare(
        `DELETE FROM inbox_wakes WHERE state NOT IN ('sending','queued') AND NOT EXISTS
      (SELECT 1 FROM inbox_entries e WHERE e.recipient=inbox_wakes.recipient AND e.seq<=inbox_wakes.through_seq AND e.acked_at IS NULL)`,
      )
      .run();
  }

  /** An active agent's high-urgency unread from its lead, the CoS or the owner that its turn doesn't hold yet. */
  private nudgeSenders(a: Agent, w: Pick<Wake, "state">, now: number): string[] {
    const lead = a.role === "thread" && a.project ? `lead:${a.project}` : null;
    // Once this token's wake has gone, the turn it started already holds the mail from before it: only newer mail counts.
    const since = w.state === "sent" || w.state === "sending" ? (a.activeAt ?? 0) : 0;
    const { isHighExpr } = this.lowKindSql();
    const rows = this.db
      .prepare(
        `SELECT i.sender FROM inbox_entries e JOIN items i ON i.id=e.item_id WHERE e.recipient=? AND e.acked_at IS NULL
      AND (e.needs_reply=1 OR (${isHighExpr} AND (e.due_at IS NULL OR e.due_at<=?)) OR (e.due_at IS NOT NULL AND e.due_at<=?)) AND ${ACTIONABLE_SINCE}>=?
      AND (i.sender IN ('person','cos',?) OR i.kind='owner.message') ORDER BY e.seq`,
      )
      .all(a.address, now, now, since, lead) as { sender: string }[];
    return rows.map((r) => r.sender);
  }

  private unreadCosDecisions(onlyUnnudged = true): { seq: number; item_id: string; ref: string | null; sender: string }[] {
    return this.db
      .prepare(
        `SELECT e.seq, e.item_id, i.ref, i.sender
         FROM inbox_entries e JOIN items i ON i.id=e.item_id
         WHERE e.recipient='cos' AND e.acked_at IS NULL AND e.woken_at IS NULL
           ${onlyUnnudged ? "AND e.nudged_at IS NULL" : ""}
           AND i.kind='decision.new' AND i.state!='closed'
         ORDER BY e.seq`,
      )
      .all() as { seq: number; item_id: string; ref: string | null; sender: string }[];
  }

  private hasUnnudgedCosDecision(): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM inbox_entries e JOIN items i ON i.id=e.item_id
         WHERE e.recipient='cos' AND e.acked_at IS NULL AND e.woken_at IS NULL AND e.nudged_at IS NULL
           AND i.kind='decision.new' AND i.state!='closed' LIMIT 1`,
      )
      .get();
  }

  private markCosDecisionsWoken(maxSeq: number | null, at: number): string[] {
    const seqClause = maxSeq === null ? "" : "AND e.seq<=?";
    const params = maxSeq === null ? [] : [maxSeq];
    const refs = this.db
      .prepare(
        `SELECT DISTINCT i.ref FROM inbox_entries e JOIN items i ON i.id=e.item_id
         WHERE e.recipient='cos' AND e.acked_at IS NULL AND i.kind='decision.new' AND i.ref IS NOT NULL ${seqClause}`,
      )
      .all(...params) as { ref: string }[];
    this.db
      .prepare(`UPDATE inbox_entries SET woken_at=COALESCE(woken_at,?) WHERE recipient='cos' AND acked_at IS NULL ${maxSeq === null ? "" : "AND seq<=?"}`)
      .run(at, ...params);
    return refs.map((r) => r.ref);
  }

  /** Whether a nudge claimed for this token still has mail to point at, checked again just before it is sent. */
  nudgeStillDue(a: Agent, token: string): boolean {
    const w = this.db.prepare(`SELECT state FROM inbox_wakes WHERE recipient=? AND token=?`).get(a.address, token) as { state: string } | undefined;
    if (!w) return false;
    if (this.nudgeSenders(a, w, this.now()).length > 0) return true;
    return a.address === "cos" && this.unreadCosDecisions(false).length > 0;
  }

  private nudgeCosDecisions(
    a: Agent,
    w: Wake,
    now: number,
    o: { steerAfterMs?: number; nudge?(a: Agent, text: string, token: string): Promise<DeliverResult>; log(text: string): void },
  ): boolean {
    const ms = o.steerAfterMs ?? 0;
    if (a.address !== "cos" || !o.nudge || ms <= 0 || a.activeAt == null || now - a.activeAt < ms) return false;
    const claimed = tx(this.db, () => {
      const pending = this.unreadCosDecisions(true);
      if (!pending.length) return [];
      const upd = this.db.prepare(`UPDATE inbox_entries SET nudged_at=? WHERE seq=? AND acked_at IS NULL AND woken_at IS NULL AND nudged_at IS NULL`);
      const out: typeof pending = [];
      for (const row of pending) {
        const r = upd.run(now, row.seq) as { changes: number | bigint };
        if (Number(r.changes)) out.push(row);
      }
      return out;
    });
    if (!claimed.length) return false;
    const cards = claimed.map((c) => ({ ref: c.ref ?? c.item_id, sender: c.sender }));
    const refs = claimed.map((c) => c.ref).filter((r): r is string => r !== null);
    const seqs = claimed.map((c) => c.seq);
    const send = o.nudge;
    const p = (async () => {
      try {
        const result = await send(a, decisionNudgeText(cards), w.token);
        if (this.closed) return;
        if (result.delivery === "held") {
          tx(this.db, () => {
            const reset = this.db.prepare(`UPDATE inbox_entries SET nudged_at=NULL WHERE seq=?`);
            for (const seq of seqs) reset.run(seq);
          });
          return;
        }
        const at = this.now();
        tx(this.db, () => {
          const stamp = this.db.prepare(`UPDATE inbox_entries SET nudged_at=? WHERE seq=?`);
          for (const seq of seqs) stamp.run(at, seq);
        });
        const queuedId = result.delivery === "queued" ? result.queuedMessageId : null;
        this.db
          .prepare(`INSERT INTO inbox_wake_log(recipient,thread_id,token,attempt,at,delivery,queued_id,items,actionable) VALUES(?,?,?,?,?,'nudged',?,0,?)`)
          .run(a.address, a.threadId, w.token, w.attempts, at, queuedId, claimed.length);
        if (refs.length) this.onCosDecisionsDelivered(refs, at);
        o.log(`inbox decision nudge to cos mid-turn: ${cards.map((c) => `${c.ref} from ${c.sender}`).join(", ")}`);
      } catch (e) {
        if (!this.closed) {
          tx(this.db, () => {
            const reset = this.db.prepare(`UPDATE inbox_entries SET nudged_at=NULL WHERE seq=?`);
            for (const seq of seqs) reset.run(seq);
          });
          o.log(`inbox decision nudge to cos failed: ${wakeFailureMessage(e)}`);
        }
      }
    })();
    this.nudging.add(p);
    void p.finally(() => this.nudging.delete(p));
    return true;
  }

  private nudging = new Set<Promise<void>>();
  async nudgesSettled(): Promise<void> {
    await Promise.all([...this.nudging]);
  }

  /**
   * Mid-turn mail from the agent's lead, the CoS or the owner: one steered line per wake token, after steerAfterMs. It is
   * claimed here and sent on its own task: a slow steer must never hold up the idle digests later in the flush.
   */
  private nudge(
    a: Agent,
    w: Wake,
    now: number,
    o: { steerAfterMs?: number; owner?: string; nudge?(a: Agent, text: string, token: string): Promise<DeliverResult>; log(text: string): void },
  ): void {
    const ms = o.steerAfterMs ?? 0;
    if (!o.nudge || ms <= 0 || w.nudged_at !== null || a.activeAt == null || now - a.activeAt < ms) return;
    const senders = this.nudgeSenders(a, w, now);
    if (!senders.length) return;
    const claim = this.db
      .prepare(`UPDATE inbox_wakes SET nudged_at=? WHERE recipient=? AND token=? AND nudged_at IS NULL`)
      .run(now, a.address, w.token) as { changes: number | bigint };
    if (!Number(claim.changes)) return;
    const named = [...new Set(senders.map((s) => (s === "person" ? (o.owner ?? "the owner") : s)))];
    const send = o.nudge;
    const p = (async () => {
      try {
        const result = await send(a, nudgeText(senders.length, named), w.token);
        if (this.closed) return;
        if (result.delivery === "held") {
          this.db.prepare(`UPDATE inbox_wakes SET nudged_at=NULL WHERE recipient=? AND token=?`).run(a.address, w.token);
          return;
        }
        const queuedId = result.delivery === "queued" ? result.queuedMessageId : null;
        this.db
          .prepare(`INSERT INTO inbox_wake_log(recipient,thread_id,token,attempt,at,delivery,queued_id,items,actionable) VALUES(?,?,?,?,?,'nudged',?,0,?)`)
          .run(a.address, a.threadId, w.token, w.attempts, this.now(), queuedId, senders.length);
        o.log(`inbox nudge to ${a.address} mid-turn: ${senders.length} actionable from ${named.join(", ")}`);
      } catch (e) {
        if (!this.closed) o.log(`inbox nudge to ${a.address} failed: ${String(e)}`);
      }
    })();
    this.nudging.add(p);
    void p.finally(() => this.nudging.delete(p));
  }

  async flush(o: {
    debounceMs: number;
    retryMs: number;
    /** A lead's least time between two wakes; 0 is off. Urgent unread, restarts and retries of the same wake skip it. */
    gapMs?: number;
    /** Override the low-urgency batch window in ms (default comes from wake_rules). */
    lowWindowMs?: number;
    /** How long a turn runs before one nudge per wake steers into it; 0 is off. */
    steerAfterMs?: number;
    owner?: string;
    agent(address: string): Agent | null;
    held(a: Agent): boolean;
    reminderCutoff?(a: Agent): number | null | undefined;
    /** bare: the wake without its digest, for a recipient bb will queue it behind (a turn under way) */
    deliver(a: Agent, text: string, token: string, bare: string, meta?: WakeMeta): Promise<DeliverResult>;
    /** One line into a running turn (steer-if-active). */
    nudge?(a: Agent, text: string, token: string): Promise<DeliverResult>;
    /** A recipient that can't call orch tools: its digest is marked read once delivered, and this line says how to answer. */
    ackForThem?(a: Agent): string | null;
    log(text: string): void;
    /** An item that must not wake anyone now (an imported item whose route is off): it stays unread. */
    paused?(itemId: string): boolean;
    /** A wake just died (once per death): the engine surfaces it to the CoS. */
    dead?(recipient: string, token: string, note: string): void;
    releaseHostOfflineWake?(a: Agent, queuedMessageId: string, onConnected: () => boolean): Promise<HostOfflineReleaseResult>;
    hostOffline?: {
      minAgeMs?: number;
      checkCooldownMs?: number;
      graceMs?: number;
      retryBackoffMs?: number;
      maxRetries?: number;
      maxChecks?: number;
    };
  }): Promise<void> {
    if (this.closed) return;
    this.sync();
    this.clearAcknowledgedWakes();
    const now = this.now();
    const windowMs = this.lowWindowMs(o.lowWindowMs);
    const rules = this.wakeRules();
    const { isHighExpr } = this.lowKindSql(rules);
    // only imported mail can be paused
    const rows = this.db
      .prepare(
        `SELECT e.recipient, e.item_id, e.seq, e.severity, e.needs_reply, e.wake_kind, e.due_at, e.arrived_at, e.cos_lead_copy, i.kind, i.state AS item_state, x.item_id IS NOT NULL AS ext,
           i.needs_ack, e.reminded_seq, s.through_seq AS seen_through
         FROM inbox_entries e LEFT JOIN external_mail x ON x.item_id=e.item_id LEFT JOIN items i ON i.id=e.item_id
         LEFT JOIN agents a ON a.address=e.recipient AND a.retired_at IS NULL
         LEFT JOIN inbox_seen s ON s.recipient=e.recipient AND s.thread_id=a.thread_id
         WHERE e.acked_at IS NULL ORDER BY e.seq`,
      )
      .all() as {
      recipient: string;
      item_id: string;
      seq: number;
      severity: string;
      needs_reply: number;
      wake_kind: string;
      due_at: number | null;
      arrived_at: number | null;
      cos_lead_copy: number;
      kind: string;
      item_state: string;
      ext: number;
      needs_ack: number | null;
      reminded_seq: number | null;
      seen_through: number | null;
    }[];
    const perRecipient = new Map<string, { maxHighSeq: number; oldestLowDue: number | null; maxSeq: number; maxCosDecisionSeq: number | null; reminders: { seq: number; arrivedAt: number | null }[] }>();
    for (const r of rows) {
      if (r.ext && o.paused?.(r.item_id)) continue;
      const tier = this.tierOf(r.wake_kind, rules);
      const highDue = r.needs_reply === 1 || (r.due_at !== null && r.due_at <= now) || (tier === "high" && (r.due_at === null || r.severity !== "INFO"));
      const lowAt = (r.arrived_at ?? 0) + windowMs;
      const lowDue = tier === "low" && r.cos_lead_copy === 0 && r.due_at === null && windowMs > 0 && lowAt <= now;
      const needsReminder = r.item_state !== "closed" && (highDue || r.needs_ack === 1)
        && r.seq <= (r.seen_through ?? 0) && r.reminded_seq !== r.seq;
      if (!highDue && !lowDue && !needsReminder) continue;
      let rec = perRecipient.get(r.recipient);
      if (!rec) {
        rec = { maxHighSeq: 0, oldestLowDue: null, maxSeq: r.seq, maxCosDecisionSeq: null, reminders: [] };
        perRecipient.set(r.recipient, rec);
      }
      if (r.seq > rec.maxSeq) rec.maxSeq = r.seq;
      if (highDue) rec.maxHighSeq = r.seq;
      if (needsReminder) rec.reminders.push({ seq: r.seq, arrivedAt: r.arrived_at });
      if (r.recipient === "cos" && r.kind === "decision.new" && r.item_state !== "closed") {
        if (rec.maxCosDecisionSeq === null || r.seq > rec.maxCosDecisionSeq) rec.maxCosDecisionSeq = r.seq;
      }
      if (lowDue && (rec.oldestLowDue === null || lowAt < rec.oldestLowDue)) rec.oldestLowDue = lowAt;
    }
    let hostOfflineChecks = 0;
    const minAgeMs = o.hostOffline?.minAgeMs ?? HOST_OFFLINE_MIN_AGE_MS;
    const checkCooldownMs = o.hostOffline?.checkCooldownMs ?? HOST_OFFLINE_CHECK_COOLDOWN_MS;
    const graceMs = o.hostOffline?.graceMs ?? HOST_OFFLINE_CONNECTED_GRACE_MS;
    const retryBackoffMs = o.hostOffline?.retryBackoffMs ?? HOST_OFFLINE_RETRY_BACKOFF_MS;
    const maxRetries = o.hostOffline?.maxRetries ?? HOST_OFFLINE_MAX_RETRIES;
    const maxChecks = o.hostOffline?.maxChecks ?? HOST_OFFLINE_MAX_CHECKS_PER_FLUSH;
    for (const [recipient, rec] of perRecipient) {
      if (this.closed) return;
      if (this.inflight.has(recipient)) continue;
      const targetUrgency: UrgencyTier = rec.maxHighSeq > 0 || rec.reminders.length ? "high" : "low";
      const initialDue = rec.maxCosDecisionSeq !== null ? now : targetUrgency === "high" ? now + o.debounceMs : now;
      this.db
        .prepare(
          `INSERT OR IGNORE INTO inbox_wakes(recipient,token,state,due_at,through_seq,urgency) VALUES(?,?,'pending',?,(SELECT MAX(seq) FROM inbox_entries WHERE recipient=? AND acked_at IS NULL),?)`,
        )
        .run(recipient, token(), initialDue, recipient, targetUrgency);
      let w = this.db.prepare(`SELECT * FROM inbox_wakes WHERE recipient=?`).get(recipient) as Wake | undefined;
      // Acked while this flush awaited an earlier delivery: no wake row was made.
      if (!w) continue;
      const a = o.agent(recipient);
      if (!a || o.held(a)) continue;
      if (a.status === "active") {
        const nudgedDecision = rec.maxCosDecisionSeq !== null && this.nudgeCosDecisions(a, w, now, o);
        if (!nudgedDecision && rec.maxHighSeq > 0) this.nudge(a, w, now, o);
        continue;
      }
      if (!["idle", "unknown", "error"].includes(a.status)) continue;
      const cutoff = rec.reminders.length ? o.reminderCutoff?.(a) : undefined;
      const eligibleReminders = rec.reminders.filter(({ arrivedAt }) => afterCutoff(arrivedAt, cutoff));
      const remindersAllowed = eligibleReminders.length > 0;
      if (!remindersAllowed && rec.maxHighSeq === 0 && rec.oldestLowDue === null) continue;
      const seen = this.db.prepare(`SELECT through_seq,seen_at FROM inbox_seen WHERE recipient=? AND thread_id=?`)
        .get(recipient, a.threadId) as { through_seq: number; seen_at: number } | undefined;
      const unseen = rec.maxSeq > (seen?.through_seq ?? 0);
      const answeredWake = unseen && w.through_seq <= (seen?.through_seq ?? 0) && ["sent", "uncertain", "dead"].includes(w.state);
      const turnEndedAfterWake = w.state === "sent" && w.note !== WAKE_TURN_ERRORS && a.status === "idle"
        && w.last_at !== null && a.idleAt !== null && a.idleAt > w.last_at && rec.maxHighSeq > (seen?.through_seq ?? 0);
      const retryingReminder = w.reminder_seqs !== null && w.state !== "sent";
      const reminderDue = seen && remindersAllowed && ["sent", "uncertain", "dead"].includes(w.state)
        && (!retryingReminder || w.attempts < 2)
        && now - Math.max(w.last_at ?? 0, a.idleAt ?? 0, seen.seen_at) >= o.retryMs;
      // A new CoS decision.new cannot wait for retryMs behind an earlier unacked, failed or dead wake.
      if (rec.maxCosDecisionSeq !== null && rec.maxCosDecisionSeq > w.through_seq) {
        if (w.state === "dead") {
          if (unseen && this.rearm(w, a, now, false, o.paused)) {
            o.log(`inbox wake re-armed for ${recipient}`);
            w = this.db.prepare(`SELECT * FROM inbox_wakes WHERE recipient=?`).get(recipient) as Wake;
          }
        } else if (
          ["sent", "sending", "uncertain"].includes(w.state) &&
          w.attempts < 2 &&
          (w.state === "uncertain" || w.last_at === null || now - w.last_at >= o.debounceMs)
        ) {
          const nextToken = token();
          const nextSeq = Math.max(w.through_seq, rec.maxSeq);
          this.db
            .prepare(`UPDATE inbox_wakes SET state='pending',token=?,due_at=?,queued_id=NULL,through_seq=?,note=NULL,recover_on_idle=0,nudged_at=NULL,urgency='high' WHERE recipient=? AND token=?`)
            .run(nextToken, now, nextSeq, recipient, w.token);
          w = this.db.prepare(`SELECT * FROM inbox_wakes WHERE recipient=?`).get(recipient) as Wake;
        }
      } else if (answeredWake || reminderDue || (rec.maxHighSeq > w.through_seq && (turnEndedAfterWake || this.canReplaceWake(w, a.threadId)))) {
        const due = w.last_at === null ? now : Math.max(now, w.last_at + o.debounceMs);
        this.db
          .prepare(`UPDATE inbox_wakes SET state='pending',token=?,attempts=?,due_at=?,queued_id=NULL,through_seq=?,
            host_offline_poked_id=NULL,host_offline_attempts=0,note=NULL,recover_on_idle=0,nudged_at=NULL,urgency=?
            WHERE recipient=? AND token=?`)
          .run(token(), reminderDue && retryingReminder ? w.attempts : 0, due, rec.maxSeq, targetUrgency, recipient, w.token);
        w = this.db.prepare(`SELECT * FROM inbox_wakes WHERE recipient=?`).get(recipient) as Wake;
      }
      if (w.state === "queued" && w.queued_id && w.host_offline_poked_id !== w.queued_id && o.releaseHostOfflineWake) {
        const queuedId = w.queued_id;
        const wakeToken = w.token;
        const queuedAt = w.last_at ?? w.due_at;
        const nextCheck = this.hostOfflineNextCheck.get(queuedId) ?? 0;
        if (now - queuedAt < minAgeMs || now < nextCheck || hostOfflineChecks >= maxChecks) continue;
        hostOfflineChecks++;
        this.hostOfflineNextCheck.set(queuedId, now + checkCooldownMs);
        this.inflight.add(recipient);
        try {
          const outcome = await o.releaseHostOfflineWake(a, queuedId, () => {
            if (this.closed) return false;
            const cur = o.agent(recipient);
            if (!cur || cur.threadId !== a.threadId || o.held(cur) || !["idle", "unknown", "error"].includes(cur.status)) return false;
            const t = this.now();
            const firstSeen = this.hostOfflineConnectedSince.get(queuedId);
            if (firstSeen === undefined) {
              this.hostOfflineConnectedSince.set(queuedId, t);
              return false;
            }
            if (t - firstSeen < graceMs) return false;
            const r = this.db
              .prepare(
                `UPDATE inbox_wakes SET host_offline_poked_id=?
                 WHERE recipient=? AND token=? AND state='queued' AND queued_id=?
                   AND (host_offline_poked_id IS NULL OR host_offline_poked_id!=?)`,
              )
              .run(queuedId, recipient, wakeToken, queuedId, queuedId) as { changes: number | bigint };
            return Number(r.changes) > 0;
          });
          if (this.closed) return;
          if (outcome === "skip") {
            this.hostOfflineConnectedSince.delete(queuedId);
          } else if (outcome === "waiting-grace") {
            const firstSeen = this.hostOfflineConnectedSince.get(queuedId);
            if (firstSeen !== undefined) this.hostOfflineNextCheck.set(queuedId, Math.max(now + checkCooldownMs, firstSeen + graceMs));
          } else if (outcome === "sent") {
            this.hostOfflineConnectedSince.delete(queuedId);
            this.hostOfflineNextCheck.delete(queuedId);
          } else if (outcome === "failed") {
            const curRow = this.db
              .prepare(`SELECT host_offline_attempts FROM inbox_wakes WHERE recipient=? AND token=? AND state='queued' AND queued_id=?`)
              .get(recipient, wakeToken, queuedId) as { host_offline_attempts: number } | undefined;
            if (curRow) {
              const attempts = (curRow.host_offline_attempts ?? 0) + 1;
              if (attempts >= maxRetries) {
                this.hostOfflineConnectedSince.delete(queuedId);
                this.hostOfflineNextCheck.delete(queuedId);
                const note = `host-offline queued wake failed after ${attempts} attempts; unread mail retained`;
                const dead = this.db
                  .prepare(
                    `UPDATE inbox_wakes SET state='dead',due_at=?,queued_id=NULL,host_offline_poked_id=NULL,host_offline_attempts=0,note=?
                     WHERE recipient=? AND token=? AND state='queued' AND queued_id=?`,
                  )
                  .run(this.now(), note, recipient, wakeToken, queuedId) as { changes: number | bigint };
                if (Number(dead.changes) > 0) {
                  this.db.prepare(`UPDATE inbox_wake_log SET delivery='cancelled' WHERE queued_id=? AND delivery='queued'`).run(queuedId);
                  o.log(`inbox wake host-offline release gave up after ${attempts} attempts for ${recipient} (${queuedId}); wake marked dead`);
                  o.dead?.(recipient, wakeToken, note);
                }
              } else {
                this.db
                  .prepare(
                    `UPDATE inbox_wakes SET host_offline_poked_id=NULL,host_offline_attempts=?
                     WHERE recipient=? AND token=? AND state='queued' AND queued_id=?`,
                  )
                  .run(attempts, recipient, wakeToken, queuedId);
                this.hostOfflineNextCheck.set(queuedId, this.now() + retryBackoffMs);
              }
            }
          }
        } catch (e) {
          this.hostOfflineConnectedSince.delete(queuedId);
          if (!this.closed) o.log(`inbox wake host-offline check failed for ${recipient} (${queuedId}): ${wakeFailureMessage(e)}`);
        } finally {
          this.inflight.delete(recipient);
        }
        continue;
      }
      const recovering = w.recover_on_idle === 1 && a.status === "idle";
      const errorLoop = w.note === WAKE_TURN_ERRORS && a.status === "error" && !w.recover_on_idle;
      const rearmed = unseen && w.state === "dead" && !errorLoop && (recovering || now - w.due_at >= REARM_COOLDOWN_MS)
        && this.rearm(w, a, this.now(), recovering, o.paused);
      if (rearmed) {
        o.log(`inbox wake re-armed for ${recipient}`);
        w = this.db.prepare(`SELECT * FROM inbox_wakes WHERE recipient=?`).get(recipient) as Wake;
      }
      const twiceErrored = w.state === "sent" && w.note === WAKE_TURN_ERRORS;
      const timedOut = ["sent", "sending", "uncertain"].includes(w.state) && now - Math.max(w.last_at ?? now, a.idleAt ?? 0) >= o.retryMs;
      if (unseen && (twiceErrored || timedOut)) {
        const state = twiceErrored || w.attempts >= 2 ? "dead" : "pending";
        const note = twiceErrored ? WAKE_TURN_ERRORS
          : state === "dead" ? "wake unacknowledged after two attempts; unread mail retained"
          : w.state === "sent" ? w.note : null;
        this.db
          .prepare(`UPDATE inbox_wakes SET state=?,due_at=?,note=? WHERE recipient=?`)
          .run(state, now, note, recipient);
        w = this.db.prepare(`SELECT * FROM inbox_wakes WHERE recipient=?`).get(recipient) as Wake;
        if (state === "dead") {
          o.log(`inbox wake dead for ${recipient}; unread retained; CoS may retry through orch_inbox`);
          o.dead?.(recipient, w.token, w.note ?? "wake unacknowledged after two attempts");
        }
      }
      const debounceUntil = w.last_at === null ? now : w.last_at + o.debounceMs;
      if (w.state === "pending" && w.note !== WORKTREE_REMOVED && rec.maxCosDecisionSeq !== null) {
        const nextDue = Math.min(w.due_at, now);
        const nextSeq = Math.max(w.through_seq, rec.maxSeq);
        if (nextDue !== w.due_at || w.urgency !== "high" || nextSeq !== w.through_seq) {
          this.db
            .prepare(`UPDATE inbox_wakes SET due_at=?, urgency='high', through_seq=? WHERE recipient=? AND token=? AND state='pending'`)
            .run(nextDue, nextSeq, recipient, w.token);
          w = { ...w, due_at: nextDue, urgency: "high", through_seq: nextSeq };
        }
      }
      // A lead's high wake goes no sooner than gapMs after its last high wake; low-window wakes fire once matured.
      if (w.state === "pending" && w.attempts === 0 && w.note !== RESTARTED && w.note !== WORKTREE_REMOVED && !this.wasRearmed(w.token)) {
        const gap = o.gapMs ?? 0;
        let nextUrgency = w.urgency;
        let nextDue = w.due_at;
        let nextSeq = w.through_seq;
        if (targetUrgency === "high") {
          nextUrgency = "high";
          nextSeq = Math.max(w.through_seq, rec.maxSeq);
          const base = Math.max(Math.min(w.due_at, rec.maxCosDecisionSeq !== null ? now : now + o.debounceMs), debounceUntil);
          if (gapped(recipient) && !reminderDue) {
            const last = gap > 0 ? this.lastWake(recipient, a.threadId) : null;
            nextDue = this.urgent(recipient, now, o.paused) || last === null ? base : Math.max(base, last + gap);
          } else {
            nextDue = base;
          }
        } else if (w.urgency !== "high") {
          nextUrgency = "low";
          nextSeq = Math.max(w.through_seq, rec.maxSeq);
          nextDue = Math.min(w.due_at, now);
        }
        if (nextDue !== w.due_at || nextUrgency !== w.urgency || nextSeq !== w.through_seq) {
          this.db
            .prepare(`UPDATE inbox_wakes SET due_at=?, urgency=?, through_seq=? WHERE recipient=? AND token=? AND state='pending'`)
            .run(nextDue, nextUrgency, nextSeq, recipient, w.token);
          w = { ...w, due_at: nextDue, urgency: nextUrgency, through_seq: nextSeq };
        }
      }
      if (w.state !== "pending" || (!rearmed && w.due_at > now)) continue;
      this.inflight.add(recipient);
      const reminderSeqs = eligibleReminders.map(({ seq }) => seq).filter((seq) => seq <= w.through_seq && seq <= (seen?.through_seq ?? 0));
      const reminders = reminderSeqs.length ? JSON.stringify(reminderSeqs) : null;
      // Persist before the async SDK boundary: crash recovery retries only this wake, never the messages.
      const claim = this.db
        .prepare(`UPDATE inbox_wakes SET state='sending',attempts=attempts+1,last_at=?,digest_seq=NULL,digest_turn=NULL,reminder_seqs=?
          WHERE recipient=? AND token=? AND state='pending'`)
        .run(rearmed ? w.due_at : now, reminders, recipient, w.token) as { changes: number | bigint };
      if (!Number(claim.changes)) {
        this.inflight.delete(recipient);
        continue;
      }
      try {
        const bare = `[orchestrator] Inbox wake ${w.token}. Actionable unread mail is waiting. Read unread with orch_inbox a page at a time: handle each page, then orch_ack(through=<its cursor>). This wake is not the mail; unread persists until acknowledged.`;
        const answerLine = o.ackForThem?.(a) ?? null;
        const digest = (page: InboxPage) => `[orchestrator] Inbox wake ${w.token}. This is your digest: ${answerLine
          ? `it is marked read for you, since your runtime can't call orch tools. ${answerLine}`
          : page.cursor
            ? "handle it, then orch_ack with its cursor; no orch_inbox call needed."
            : "follow the reading instructions below."} ${page.text}`;
        const { page: d, meta, through } = this.readWithMeta(a, WAKE_DIGEST_CAP, (page) => inboxResponseBytes(digest(page)));
        this.db.prepare(`UPDATE inbox_wakes SET digest_seq=? WHERE recipient=? AND token=?`).run(through, recipient, w.token);
        const text = d.count || d.more ? digest(d) : bare;
        const result = await o.deliver(a, text, w.token, bare, meta);
        if (this.closed) return;
        if (result.delivery === "held") {
          const removed = result.why === WORKTREE_REMOVED;
          this.db
            .prepare(`UPDATE inbox_wakes SET state='pending',attempts=attempts-1,due_at=?,note=?,digest_seq=NULL,digest_turn=NULL WHERE recipient=? AND token=?`)
            .run(this.now() + (removed ? REARM_COOLDOWN_MS : o.debounceMs), removed ? WORKTREE_REMOVED : w.note === WORKTREE_REMOVED ? null : w.note, recipient, w.token);
        } else {
          const sentAt = this.now();
          const queuedId = result.delivery === "queued" ? result.queuedMessageId : null;
          if (answerLine && d.cursor && text !== bare) {
            this.ack(a, d.cursor);
            continue;
          }
          const sent = tx(this.db, () => {
            const recorded = this.db.prepare(`UPDATE inbox_wakes SET state=?,queued_id=?,last_at=?,host_offline_poked_id=NULL,host_offline_attempts=0,
              digest_seq=CASE WHEN ? IS NULL THEN digest_seq END,digest_turn=CASE WHEN ? IS NULL THEN digest_turn END,
              note=CASE WHEN note=? THEN NULL ELSE note END WHERE recipient=? AND token=? RETURNING digest_seq,digest_turn`)
              .get(queuedId ? "queued" : "sent", queuedId, sentAt, queuedId, queuedId, WORKTREE_REMOVED, recipient, w.token) as
                Pick<Wake, "digest_seq" | "digest_turn"> | undefined;
            if (recorded && !queuedId) this.markReminded(recipient, reminders);
            return recorded;
          });
          if (sent?.digest_seq != null && sent.digest_turn === "idle") this.rememberSeen(a, sent.digest_seq);
          if (meta.ownerItemIds.length) {
            const markShown = this.db.prepare(`UPDATE inbox_entries SET owner_shown_at=? WHERE item_id=? AND owner_shown_at IS NULL`);
            for (const id of meta.ownerItemIds) markShown.run(sentAt, id);
          }
          // The wake's durable record (inbox_wakes rows go on ack): the gap, the status nudges and count-wakes read it.
          const actionable = this.db
            .prepare(`SELECT COUNT(*) AS n FROM inbox_entries e WHERE e.recipient=? AND e.acked_at IS NULL AND (e.needs_reply=1 OR (${isHighExpr} AND (e.due_at IS NULL OR e.due_at<=?)) OR (e.due_at IS NOT NULL AND e.due_at<=?))`)
            .get(recipient, now, now) as { n: number };
          this.db
            .prepare(`INSERT INTO inbox_wake_log(recipient,thread_id,token,attempt,at,delivery,queued_id,items,actionable,urgency) VALUES(?,?,?,?,?,?,?,?,?,?)`)
            .run(recipient, a.threadId, w.token, w.attempts + 1, sentAt, queuedId ? "queued" : "sent", queuedId, d.count, actionable.n, w.urgency);
          if (!queuedId && recipient === "cos" && d.cursor) {
            const throughRow = this.db.prepare(`SELECT through_seq FROM inbox_reads WHERE token=?`).get(d.cursor) as { through_seq: number } | undefined;
            if (throughRow) {
              const refs = this.markCosDecisionsWoken(throughRow.through_seq, sentAt);
              if (refs.length) this.onCosDecisionsDelivered(refs, sentAt);
            }
          }
        }
      } catch (e) {
        if (this.closed) return;
        const msg = wakeFailureMessage(e);
        this.db.prepare(`UPDATE inbox_wakes SET state='uncertain',note=?,digest_seq=NULL,digest_turn=NULL WHERE recipient=? AND token=?`).run(msg, recipient, w.token);
        o.log(`inbox wake failed for ${recipient}: ${msg}; unread retained`);
      } finally {
        this.inflight.delete(recipient);
        this.clearAcknowledgedWakes();
      }
    }
  }
}
