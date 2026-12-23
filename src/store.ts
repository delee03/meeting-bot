import type { Draft } from "./draft.ts";
import type { PendingEdit } from "./edit.ts";

// In-memory state (D5). Everything is lost on restart: no resume, and file-ID dedupe only
// holds while the process runs. Node is single threaded, so a plain `if` before a mutation
// is enough to guard a transition as long as no `await` sits between them.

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

export type StepName = "lock" | "canvas_write" | "list" | "list_access";
export interface Step {
  step: StepName;
  status: "pending" | "ok" | "failed";
  error: string | null;
}

export type DeliveryKind = "recipient" | "assignee";
export interface Delivery {
  kind: DeliveryKind;
  user_id: string;
  status: "pending" | "sent" | "failed";
  error: string | null;
}

export interface Item {
  action_key: string;
  status: "pending" | "created" | "failed";
  item_id: string | null;
  error: string | null;
}

export interface Meeting {
  id: number;
  file_id: string;
  file_name: string | null;
  uploader_id: string;
  channel_id: string;
  thread_ts: string;
  card_ts: string | null;
  state: MeetingState;
  error: string | null;
  ai_canvas_text: string | null;
  draft: Draft | null;
  draft_version: number;
  pending_edit: PendingEdit | null;
  pending_edit_ts: string | null;
  edit_busy: boolean;
  last_reply_ts: string | null;
  last_edit_summary: string | null;
  canvas_id: string | null;
  canvas_url: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  list_id: string | null;
  list_url: string | null;
  list_columns: Record<string, string>;
  steps: Step[];
  deliveries: Delivery[];
  items: Item[];
}

const meetings = new Map<number, Meeting>();
const byFileId = new Map<string, number>();
let nextId = 1;

/** Returns the new meeting, or null if the file was already seen (D25). */
export function createMeeting(
  m: Pick<Meeting, "file_id" | "file_name" | "uploader_id" | "channel_id" | "thread_ts">,
): Meeting | null {
  if (byFileId.has(m.file_id)) return null;
  const meeting: Meeting = {
    ...m,
    id: nextId++,
    card_ts: null,
    state: "RECEIVED",
    error: null,
    ai_canvas_text: null,
    draft: null,
    draft_version: 0,
    pending_edit: null,
    pending_edit_ts: null,
    edit_busy: false,
    last_reply_ts: null,
    last_edit_summary: null,
    canvas_id: null,
    canvas_url: null,
    confirmed_by: null,
    confirmed_at: null,
    list_id: null,
    list_url: null,
    list_columns: {},
    steps: [],
    deliveries: [],
    items: [],
  };
  meetings.set(meeting.id, meeting);
  byFileId.set(m.file_id, meeting.id);
  return meeting;
}

export const getMeeting = (id: number) => meetings.get(id);

export function getByFileId(fileId: string): Meeting | undefined {
  const id = byFileId.get(fileId);
  return id === undefined ? undefined : meetings.get(id);
}

export function getByThread(channelId: string, threadTs: string): Meeting | undefined {
  for (const m of meetings.values())
    if (m.channel_id === channelId && m.thread_ts === threadTs) return m;
  return undefined;
}

/** Guarded state transition. Returns true when this caller won it. */
export function transition(
  m: Meeting,
  from: MeetingState[],
  to: MeetingState,
  error: string | null = null,
): boolean {
  if (!from.includes(m.state)) return false;
  m.state = to;
  m.error = error;
  return true;
}

/** The draft only changes in DRAFT (frozen from Confirm on), at `expectedVersion` when given. */
export function writeDraft(m: Meeting, draft: Draft, expectedVersion?: number): boolean {
  if (m.state !== "DRAFT") return false;
  if (expectedVersion !== undefined && m.draft_version !== expectedVersion) return false;
  m.draft = draft;
  m.draft_version++;
  return true;
}

/** DRAFT → PUBLISHING at `version` with no pending or running edit (D36). */
export function confirmMeeting(m: Meeting, version: number, userId: string): boolean {
  if (m.state !== "DRAFT" || m.draft_version !== version || m.pending_edit || m.edit_busy)
    return false;
  m.state = "PUBLISHING";
  m.confirmed_by = userId;
  m.confirmed_at = new Date().toISOString();
  console.log(
    JSON.stringify({
      event: "confirmed",
      meetingId: m.id,
      actor: userId,
      confirmed_at: m.confirmed_at,
      draft_version: version,
    }),
  );
  return true;
}

/** False if another edit is already running. */
export function claimEdit(m: Meeting): boolean {
  if (m.edit_busy || m.state !== "DRAFT") return false;
  m.edit_busy = true;
  return true;
}

export function releaseEdit(m: Meeting): void {
  m.edit_busy = false;
}

/** Accepts a reply only if its ts is newer than the last one (drops Slack retries). */
export function acceptReply(m: Meeting, ts: string): boolean {
  if (m.last_reply_ts !== null && Number(m.last_reply_ts) >= Number(ts)) return false;
  m.last_reply_ts = ts;
  return true;
}

export function setPendingEdit(m: Meeting, pending: PendingEdit | null, ts: string | null): void {
  m.pending_edit = pending;
  m.pending_edit_ts = ts;
}

/** Test helper: forget every meeting. */
export function resetStore(): void {
  meetings.clear();
  byFileId.clear();
  nextId = 1;
}
