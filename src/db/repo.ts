import type { DB } from "./migrate.ts";
import type { Draft } from "../draft/model.ts";
import type { PendingEdit } from "../edit/validate.ts";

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

export const RETRYABLE_PUBLISH_STATES: MeetingState[] = [
  "PUBLISH_FAILED",
  "PUBLISH_INCOMPLETE",
  "PUBLISHED_ASSIGNMENT_INCOMPLETE",
];

export interface MeetingRow {
  id: number;
  file_id: string;
  file_name: string | null;
  file_type: string | null;
  uploader_id: string;
  channel_id: string;
  thread_ts: string;
  card_ts_json: string | null;
  state: MeetingState;
  error: string | null;
  language: string | null;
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
  created_at: string;
  updated_at: string;
}

export type StepName = "lock" | "canvas_write" | "list" | "draft_access" | "canvas_access" | "list_access";
export type StepStatus = "pending" | "ok" | "failed";
export interface StepRow {
  meeting_id: number;
  step: StepName;
  status: StepStatus;
  error: string | null;
  attempts: number;
}

export type DeliveryKind = "recipient" | "assignee";
export type DeliveryStatus = "pending" | "sent" | "failed";
export interface DeliveryRow {
  meeting_id: number;
  kind: DeliveryKind;
  user_id: string;
  status: DeliveryStatus;
  error: string | null;
  message_ts: string | null;
  attempts: number;
}

export type ItemStatus = "pending" | "creating" | "created" | "failed";
export interface ListItemRow {
  meeting_id: number;
  action_key: string;
  status: ItemStatus;
  item_id: string | null;
  error: string | null;
  attempts: number;
}

const now = () => new Date().toISOString();

/** Columns the generic updater may write. Keeps SQL identifiers out of caller control. */
const UPDATABLE = new Set<keyof MeetingRow>([
  "file_name",
  "file_type",
  "card_ts_json",
  "state",
  "error",
  "language",
  "ai_draft_json",
  "ai_canvas_text",
  "pending_edit_json",
  "pending_edit_ts",
  "edit_busy",
  "last_reply_ts",
  "last_edit_summary",
  "canvas_id",
  "canvas_url",
  "list_id",
  "list_url",
  "list_columns_json",
]);

export class Repo {
  readonly db: DB;
  constructor(db: DB) {
    this.db = db;
  }

  /** INSERT OR IGNORE on file_id (D25). Returns the new id, or null if the file was already seen. */
  insertMeeting(m: {
    file_id: string;
    file_name: string | null;
    uploader_id: string;
    channel_id: string;
    thread_ts: string;
  }): number | null {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO meetings (file_id, file_name, uploader_id, channel_id, thread_ts, state)
         VALUES (@file_id, @file_name, @uploader_id, @channel_id, @thread_ts, 'RECEIVED')`,
      )
      .run(m);
    return r.changes === 1 ? Number(r.lastInsertRowid) : null;
  }

  get(id: number): MeetingRow | undefined {
    return this.db.prepare(`SELECT * FROM meetings WHERE id = ?`).get(id) as MeetingRow | undefined;
  }

  getByFileId(fileId: string): MeetingRow | undefined {
    return this.db.prepare(`SELECT * FROM meetings WHERE file_id = ?`).get(fileId) as MeetingRow | undefined;
  }

  getByThread(channelId: string, threadTs: string): MeetingRow | undefined {
    return this.db
      .prepare(`SELECT * FROM meetings WHERE channel_id = ? AND thread_ts = ?`)
      .get(channelId, threadTs) as MeetingRow | undefined;
  }

  listByState(states: MeetingState[]): MeetingRow[] {
    const qs = states.map(() => "?").join(",");
    return this.db.prepare(`SELECT * FROM meetings WHERE state IN (${qs})`).all(...states) as MeetingRow[];
  }

  update(id: number, fields: Partial<MeetingRow>): void {
    const keys = Object.keys(fields) as (keyof MeetingRow)[];
    for (const k of keys) if (!UPDATABLE.has(k)) throw new Error(`column not updatable: ${String(k)}`);
    if (keys.length === 0) return;
    const set = keys.map((k) => `${k} = @${k}`).join(", ");
    this.db.prepare(`UPDATE meetings SET ${set}, updated_at = @updated_at WHERE id = @id`).run({
      ...fields,
      updated_at: now(),
      id,
    });
  }

  /** Guarded state transition. Returns true when this caller won the transition. */
  transition(id: number, from: MeetingState[], to: MeetingState, extra: { error?: string | null } = {}): boolean {
    const qs = from.map(() => "?").join(",");
    const r = this.db
      .prepare(`UPDATE meetings SET state = ?, error = ?, updated_at = ? WHERE id = ? AND state IN (${qs})`)
      .run(to, extra.error ?? null, now(), id, ...from);
    return r.changes === 1;
  }

  /** First draft write when DRAFTING finishes (version 1). */
  setInitialDraft(id: number, aiDraftJson: string, draft: Draft, language: string): void {
    this.db
      .prepare(
        `UPDATE meetings SET ai_draft_json = ?, draft_json = ?, draft_version = 1, language = ?, updated_at = ?
         WHERE id = ? AND state = 'DRAFTING'`,
      )
      .run(aiDraftJson, JSON.stringify(draft), language, now(), id);
  }

  /**
   * Every draft_json write after DRAFT is guarded by state='DRAFT' (frozen from Confirm on).
   * If expectedVersion is given, it must match too. Returns the new version or null.
   */
  writeDraft(id: number, draft: Draft, expectedVersion?: number): number | null {
    const tx = this.db.transaction(() => {
      const row = this.get(id);
      if (!row || row.state !== "DRAFT") return null;
      if (expectedVersion !== undefined && row.draft_version !== expectedVersion) return null;
      const r = this.db
        .prepare(
          `UPDATE meetings SET draft_json = ?, draft_version = draft_version + 1, updated_at = ?
           WHERE id = ? AND state = 'DRAFT' AND draft_version = ?`,
        )
        .run(JSON.stringify(draft), now(), id, row.draft_version);
      return r.changes === 1 ? row.draft_version + 1 : null;
    });
    return tx();
  }

  /** DRAFT → PUBLISHING (§2). Sets confirmed_by/at and writes the audit row in one transaction. */
  confirm(id: number, version: number, userId: string): boolean {
    const tx = this.db.transaction(() => {
      const at = now();
      const r = this.db
        .prepare(
          `UPDATE meetings SET state = 'PUBLISHING', confirmed_by = ?, confirmed_at = ?, updated_at = ?
           WHERE id = ? AND state = 'DRAFT' AND draft_version = ? AND pending_edit_json IS NULL`,
        )
        .run(userId, at, at, id, version);
      if (r.changes !== 1) return false;
      this.audit(id, userId, "confirmed", { confirmed_at: at, draft_version: version });
      return true;
    });
    return tx();
  }

  /** Set edit_busy if not already set. */
  claimEdit(id: number): boolean {
    const r = this.db
      .prepare(`UPDATE meetings SET edit_busy = 1, updated_at = ? WHERE id = ? AND edit_busy = 0 AND state = 'DRAFT'`)
      .run(now(), id);
    return r.changes === 1;
  }

  releaseEdit(id: number): void {
    this.db.prepare(`UPDATE meetings SET edit_busy = 0 WHERE id = ?`).run(id);
  }

  /** Accepts a reply ts only if newer than last_reply_ts (drops Slack retries). */
  acceptReply(id: number, ts: string): boolean {
    const tx = this.db.transaction(() => {
      const row = this.get(id);
      if (!row) return false;
      if (row.last_reply_ts && Number(ts) <= Number(row.last_reply_ts)) return false;
      this.update(id, { last_reply_ts: ts });
      return true;
    });
    return tx();
  }

  setPendingEdit(id: number, pending: PendingEdit | null, ts: string | null): void {
    this.db
      .prepare(`UPDATE meetings SET pending_edit_json = ?, pending_edit_ts = ?, updated_at = ? WHERE id = ?`)
      .run(pending ? JSON.stringify(pending) : null, ts, now(), id);
  }

  // ---- steps / deliveries / items -------------------------------------------------------

  ensureStep(id: number, step: StepName): void {
    this.db.prepare(`INSERT OR IGNORE INTO steps (meeting_id, step) VALUES (?, ?)`).run(id, step);
  }

  steps(id: number): StepRow[] {
    return this.db.prepare(`SELECT * FROM steps WHERE meeting_id = ?`).all(id) as StepRow[];
  }

  step(id: number, step: StepName): StepRow | undefined {
    return this.db.prepare(`SELECT * FROM steps WHERE meeting_id = ? AND step = ?`).get(id, step) as
      | StepRow
      | undefined;
  }

  setStep(id: number, step: StepName, status: StepStatus, error: string | null = null): void {
    this.ensureStep(id, step);
    this.db
      .prepare(
        `UPDATE steps SET status = ?, error = ?, attempts = attempts + 1, updated_at = ? WHERE meeting_id = ? AND step = ?`,
      )
      .run(status, error, now(), id, step);
  }

  ensureDelivery(id: number, kind: DeliveryKind, userId: string): void {
    this.db
      .prepare(`INSERT OR IGNORE INTO deliveries (meeting_id, kind, user_id) VALUES (?, ?, ?)`)
      .run(id, kind, userId);
  }

  deliveries(id: number, kind?: DeliveryKind): DeliveryRow[] {
    if (kind)
      return this.db
        .prepare(`SELECT * FROM deliveries WHERE meeting_id = ? AND kind = ? ORDER BY user_id`)
        .all(id, kind) as DeliveryRow[];
    return this.db.prepare(`SELECT * FROM deliveries WHERE meeting_id = ?`).all(id) as DeliveryRow[];
  }

  setDelivery(
    id: number,
    kind: DeliveryKind,
    userId: string,
    status: DeliveryStatus,
    extra: { error?: string | null; message_ts?: string | null } = {},
  ): void {
    this.db
      .prepare(
        `UPDATE deliveries SET status = ?, error = ?, message_ts = COALESCE(?, message_ts), attempts = attempts + 1
         WHERE meeting_id = ? AND kind = ? AND user_id = ?`,
      )
      .run(status, extra.error ?? null, extra.message_ts ?? null, id, kind, userId);
  }

  ensureItem(id: number, key: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO list_items (meeting_id, action_key) VALUES (?, ?)`).run(id, key);
  }

  items(id: number): ListItemRow[] {
    return this.db
      .prepare(`SELECT * FROM list_items WHERE meeting_id = ? ORDER BY action_key`)
      .all(id) as ListItemRow[];
  }

  setItem(
    id: number,
    key: string,
    status: ItemStatus,
    extra: { item_id?: string | null; error?: string | null } = {},
  ): void {
    this.db
      .prepare(
        `UPDATE list_items SET status = ?, item_id = COALESCE(?, item_id), error = ?,
           attempts = attempts + CASE WHEN ? = 'creating' THEN 1 ELSE 0 END
         WHERE meeting_id = ? AND action_key = ?`,
      )
      .run(status, extra.item_id ?? null, extra.error ?? null, status, id, key);
  }

  audit(meetingId: number | null, actor: string | null, event: string, detail?: unknown): void {
    this.db
      .prepare(`INSERT INTO audit (meeting_id, actor, event, detail) VALUES (?, ?, ?, ?)`)
      .run(meetingId, actor, event, detail === undefined ? null : JSON.stringify(detail));
  }

  /** Startup recovery (§2). Returns meetings that must re-run the publish pipeline. */
  recoverOnStartup(): MeetingRow[] {
    this.db.prepare(`UPDATE meetings SET edit_busy = 0 WHERE edit_busy = 1`).run();
    this.db
      .prepare(
        `UPDATE meetings SET state = 'DRAFT_FAILED', error = 'interrupted by restart', updated_at = ?
         WHERE state IN ('RECEIVED', 'EXTRACTING', 'DRAFTING')`,
      )
      .run(now());
    return this.listByState(["PUBLISHING"]);
  }
}

export function parseDraft(row: MeetingRow): Draft {
  if (!row.draft_json) throw new Error(`meeting ${row.id} has no draft`);
  return JSON.parse(row.draft_json) as Draft;
}

export function parsePending(row: MeetingRow): PendingEdit | null {
  return row.pending_edit_json ? (JSON.parse(row.pending_edit_json) as PendingEdit) : null;
}

export function parseCardTs(row: MeetingRow): string[] {
  return row.card_ts_json ? (JSON.parse(row.card_ts_json) as string[]) : [];
}
