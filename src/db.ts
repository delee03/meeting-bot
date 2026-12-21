import Database from "better-sqlite3";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Draft } from "./draft.ts";
import type { PendingEdit } from "./edit.ts";

export type DB = Database.Database;

export type MeetingState =
  | "RECEIVED"
  | "EXTRACTING"
  | "DRAFTING"
  | "DRAFT"
  | "PUBLISHING"
  | "REJECTED"
  | "DRAFT_FAILED"
  | "CANCELLED"
  | "PUBLISH_FAILED"
  | "PUBLISH_INCOMPLETE"
  | "PUBLISHED"
  | "PUBLISHED_ASSIGNED"
  | "PUBLISHED_ASSIGNMENT_INCOMPLETE";

export interface MeetingRow {
  id: number;
  file_id: string;
  file_name: string | null;
  uploader_id: string;
  channel_id: string;
  thread_ts: string;
  card_ts_json: string | null;
  state: MeetingState;
  error: string | null;
  ai_draft_json: string | null;
  ai_canvas_text: string | null;
  draft_json: string | null;
  draft_version: number;
  pending_edit_json: string | null;
  pending_edit_ts: string | null;
  edit_busy: number;
  last_reply_ts: string | null;
  last_edit_summary: string | null;
  canvas_id: string | null;
  canvas_url: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  list_id: string | null;
  list_url: string | null;
  list_columns_json: string | null;
}

export type StepName = "lock" | "canvas_write" | "list";
export interface StepRow {
  step: StepName;
  status: "pending" | "ok" | "failed";
  error: string | null;
}

export type DeliveryKind = "recipient" | "assignee";
export interface DeliveryRow {
  kind: DeliveryKind;
  user_id: string;
  status: "pending" | "sent" | "failed";
  error: string | null;
}

export interface ItemRow {
  action_key: string;
  status: "pending" | "creating" | "created" | "failed";
  error: string | null;
}

const now = () => new Date().toISOString();

export function openDb(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  return db;
}

/** INSERT OR IGNORE on file_id (D25). Returns the new id, or null if the file was already seen. */
export function insertMeeting(
  db: DB,
  m: Pick<MeetingRow, "file_id" | "file_name" | "uploader_id" | "channel_id" | "thread_ts">,
): number | null {
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO meetings (file_id, file_name, uploader_id, channel_id, thread_ts, state)
       VALUES (@file_id, @file_name, @uploader_id, @channel_id, @thread_ts, 'RECEIVED')`,
    )
    .run(m);
  return r.changes === 1 ? Number(r.lastInsertRowid) : null;
}

export function getMeeting(db: DB, id: number): MeetingRow | undefined {
  return db.prepare(`SELECT * FROM meetings WHERE id = ?`).get(id) as MeetingRow | undefined;
}

export function getByFileId(db: DB, fileId: string): MeetingRow | undefined {
  return db.prepare(`SELECT * FROM meetings WHERE file_id = ?`).get(fileId) as
    | MeetingRow
    | undefined;
}

export function getByThread(db: DB, channelId: string, threadTs: string): MeetingRow | undefined {
  return db
    .prepare(`SELECT * FROM meetings WHERE channel_id = ? AND thread_ts = ?`)
    .get(channelId, threadTs) as MeetingRow | undefined;
}

// Columns callers may set freely; state and draft_json only change through the guarded writes below.
const UPDATABLE = new Set<string>([
  "file_name",
  "card_ts_json",
  "pending_edit_json",
  "pending_edit_ts",
  "last_edit_summary",
  "ai_canvas_text",
  "canvas_id",
  "canvas_url",
  "list_id",
  "list_url",
  "list_columns_json",
]);

export function updateMeeting(db: DB, id: number, fields: Partial<MeetingRow>): void {
  const keys = Object.keys(fields);
  for (const k of keys) if (!UPDATABLE.has(k)) throw new Error(`column not updatable: ${k}`);
  if (keys.length === 0) return;
  const set = keys.map((k) => `${k} = @${k}`).join(", ");
  db.prepare(`UPDATE meetings SET ${set}, updated_at = @updated_at WHERE id = @id`).run({
    ...fields,
    updated_at: now(),
    id,
  });
}

/** Guarded state transition. Returns true when this caller won it. */
export function transition(
  db: DB,
  id: number,
  from: MeetingState[],
  to: MeetingState,
  error: string | null = null,
): boolean {
  const r = db
    .prepare(
      `UPDATE meetings SET state = ?, error = ?, updated_at = ? WHERE id = ? AND state IN (${from.map(() => "?").join(",")})`,
    )
    .run(to, error, now(), id, ...from);
  return r.changes === 1;
}

/** First draft write while DRAFTING (version 1). */
export function saveFirstDraft(db: DB, id: number, aiDraftJson: string, draft: Draft): boolean {
  const r = db
    .prepare(
      `UPDATE meetings SET ai_draft_json = ?, draft_json = ?, draft_version = 1, updated_at = ?
       WHERE id = ? AND state = 'DRAFTING'`,
    )
    .run(aiDraftJson, JSON.stringify(draft), now(), id);
  return r.changes === 1;
}

/**
 * draft_json is only written in state DRAFT (frozen from Confirm on), and only at
 * `expectedVersion` when given. Returns the new version or null.
 */
export function writeDraft(
  db: DB,
  id: number,
  draft: Draft,
  expectedVersion?: number,
): number | null {
  const r = db
    .prepare(
      `UPDATE meetings SET draft_json = ?, draft_version = draft_version + 1, updated_at = ?
       WHERE id = ? AND state = 'DRAFT' AND (? IS NULL OR draft_version = ?) RETURNING draft_version`,
    )
    .get(JSON.stringify(draft), now(), id, expectedVersion ?? null, expectedVersion ?? null) as
    | { draft_version: number }
    | undefined;
  return r?.draft_version ?? null;
}

/** DRAFT → PUBLISHING at `version` with no pending edit, plus confirmed_by/at and audit (D36). */
export function confirmMeeting(db: DB, id: number, version: number, userId: string): boolean {
  return db.transaction(() => {
    const at = now();
    const r = db
      .prepare(
        `UPDATE meetings SET state = 'PUBLISHING', confirmed_by = ?, confirmed_at = ?, updated_at = ?
         WHERE id = ? AND state = 'DRAFT' AND draft_version = ? AND pending_edit_json IS NULL`,
      )
      .run(userId, at, at, id, version);
    if (r.changes !== 1) return false;
    audit(db, id, userId, "confirmed", { confirmed_at: at, draft_version: version });
    return true;
  })();
}

/** Sets edit_busy; false if another edit is already running. */
export function claimEdit(db: DB, id: number): boolean {
  return (
    db
      .prepare(
        `UPDATE meetings SET edit_busy = 1 WHERE id = ? AND edit_busy = 0 AND state = 'DRAFT'`,
      )
      .run(id).changes === 1
  );
}

export function releaseEdit(db: DB, id: number): void {
  db.prepare(`UPDATE meetings SET edit_busy = 0 WHERE id = ?`).run(id);
}

/** Accepts a reply only if its ts is newer than the last one (drops Slack retries). */
export function acceptReply(db: DB, id: number, ts: string): boolean {
  const r = db
    .prepare(
      `UPDATE meetings SET last_reply_ts = ? WHERE id = ? AND (last_reply_ts IS NULL OR CAST(last_reply_ts AS REAL) < CAST(? AS REAL))`,
    )
    .run(ts, id, ts);
  return r.changes === 1;
}

export function setPendingEdit(
  db: DB,
  id: number,
  pending: PendingEdit | null,
  ts: string | null,
): void {
  updateMeeting(db, id, {
    pending_edit_json: pending ? JSON.stringify(pending) : null,
    pending_edit_ts: ts,
  });
}

export function parseDraft(row: MeetingRow): Draft {
  if (!row.draft_json) throw new Error(`meeting ${row.id} has no draft`);
  return JSON.parse(row.draft_json) as Draft;
}

export function parsePending(row: MeetingRow): PendingEdit | null {
  return row.pending_edit_json ? (JSON.parse(row.pending_edit_json) as PendingEdit) : null;
}

// ---- publish progress rows --------------------------------------------------------------

/** Idempotent: creates the step, delivery and item rows a publish needs. */
export function seedPublish(
  db: DB,
  id: number,
  steps: StepName[],
  deliveries: [DeliveryKind, string][],
  itemKeys: string[],
): void {
  db.transaction(() => {
    for (const s of steps)
      db.prepare(`INSERT OR IGNORE INTO steps (meeting_id, step) VALUES (?, ?)`).run(id, s);
    for (const [k, u] of deliveries) {
      db.prepare(
        `INSERT OR IGNORE INTO deliveries (meeting_id, kind, user_id) VALUES (?, ?, ?)`,
      ).run(id, k, u);
    }
    for (const key of itemKeys)
      db.prepare(`INSERT OR IGNORE INTO list_items (meeting_id, action_key) VALUES (?, ?)`).run(
        id,
        key,
      );
  })();
}

export function steps(db: DB, id: number): StepRow[] {
  return db.prepare(`SELECT * FROM steps WHERE meeting_id = ?`).all(id) as StepRow[];
}

export function setStep(
  db: DB,
  id: number,
  step: StepName,
  status: StepRow["status"],
  error: string | null = null,
): void {
  db.prepare(
    `UPDATE steps SET status = ?, error = ?, attempts = attempts + 1, updated_at = ? WHERE meeting_id = ? AND step = ?`,
  ).run(status, error, now(), id, step);
}

export function deliveries(db: DB, id: number, kind?: DeliveryKind): DeliveryRow[] {
  return db
    .prepare(
      `SELECT * FROM deliveries WHERE meeting_id = ? AND (? IS NULL OR kind = ?) ORDER BY user_id`,
    )
    .all(id, kind ?? null, kind ?? null) as DeliveryRow[];
}

export function setDelivery(
  db: DB,
  id: number,
  kind: DeliveryKind,
  userId: string,
  status: DeliveryRow["status"],
  error: string | null = null,
  messageTs: string | null = null,
): void {
  db.prepare(
    `UPDATE deliveries SET status = ?, error = ?, message_ts = COALESCE(?, message_ts), attempts = attempts + 1
     WHERE meeting_id = ? AND kind = ? AND user_id = ?`,
  ).run(status, error, messageTs, id, kind, userId);
}

export function items(db: DB, id: number): ItemRow[] {
  return db
    .prepare(`SELECT * FROM list_items WHERE meeting_id = ? ORDER BY action_key`)
    .all(id) as ItemRow[];
}

export function setItem(
  db: DB,
  id: number,
  key: string,
  status: ItemRow["status"],
  itemId: string | null = null,
  error: string | null = null,
): void {
  db.prepare(
    `UPDATE list_items SET status = ?, item_id = COALESCE(?, item_id), error = ?,
       attempts = attempts + CASE WHEN ? = 'creating' THEN 1 ELSE 0 END
     WHERE meeting_id = ? AND action_key = ?`,
  ).run(status, itemId, error, status, id, key);
}

export function audit(
  db: DB,
  meetingId: number | null,
  actor: string | null,
  event: string,
  detail?: unknown,
): void {
  db.prepare(`INSERT INTO audit (meeting_id, actor, event, detail) VALUES (?, ?, ?, ?)`).run(
    meetingId,
    actor,
    event,
    detail === undefined ? null : JSON.stringify(detail),
  );
}

/** Startup recovery (§2): interrupted drafts fail; returns ids of meetings whose publish must resume. */
export function recoverOnStartup(db: DB): number[] {
  db.prepare(`UPDATE meetings SET edit_busy = 0 WHERE edit_busy = 1`).run();
  db.prepare(
    `UPDATE meetings SET state = 'DRAFT_FAILED', error = 'interrupted by restart', updated_at = ?
     WHERE state IN ('RECEIVED', 'EXTRACTING', 'DRAFTING')`,
  ).run(now());
  return (
    db.prepare(`SELECT id FROM meetings WHERE state = 'PUBLISHING'`).all() as { id: number }[]
  ).map((r) => r.id);
}
