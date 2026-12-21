import type { Ctx } from "../context.ts";
import { errMsg } from "../context.ts";
import { parseDraft, type MeetingRow } from "../db/repo.ts";
import type { DraftAction, Lang } from "../draft/model.ts";
import { maybeFail } from "../faults.ts";
import { filesInfo } from "../slack/api/files.ts";
import {
  createList,
  createListItem,
  listItems,
  toField,
  type ColumnSpec,
  type FieldValue,
} from "../slack/api/lists.ts";

export const STATUS_LABELS: Record<Lang, [string, string, string]> = {
  en: ["Not started", "In progress", "Done"],
  vi: ["Chưa thực hiện", "Đang thực hiện", "Hoàn tất"],
};

const COLUMN_NAMES: Record<Lang, Record<string, string>> = {
  en: { action: "Action", assignee: "Assignee", due: "Due date", status: "Status", minutes: "Minutes", action_id: "Action ID" },
  vi: { action: "Công việc", assignee: "Người thực hiện", due: "Hạn", status: "Trạng thái", minutes: "Biên bản", action_id: "Mã công việc" },
};

export function listColumns(lang: Lang): ColumnSpec[] {
  const n = COLUMN_NAMES[lang];
  const [s1, s2, s3] = STATUS_LABELS[lang];
  return [
    { key: "action", name: n.action!, type: "text", is_primary_column: true },
    { key: "assignee", name: n.assignee!, type: "user" },
    { key: "due", name: n.due!, type: "date" },
    {
      key: "status",
      name: n.status!,
      type: "select",
      options: {
        choices: [
          { value: "not_started", label: s1, color: "gray" },
          { value: "in_progress", label: s2, color: "blue" },
          { value: "done", label: s3, color: "green" },
        ],
      },
    },
    { key: "minutes", name: n.minutes!, type: "link" },
    { key: "action_id", name: n.action_id!, type: "text" },
  ];
}

export const actionRef = (meetingId: number, key: string) => `M${meetingId}-${key}`;

/** Step 4: one List per meeting (D23), only when actions exist. Stores list_id and column IDs. */
export async function ensureList(ctx: Ctx, row: MeetingRow): Promise<void> {
  if (row.list_id) return;
  maybeFail("list");
  const draft = parseDraft(row);
  const info = await filesInfo(ctx.client, row.canvas_id!);
  const title = info.title ?? draft.meta.title ?? "Meeting";
  const name = [title, draft.meta.date].filter(Boolean).join(" · ");
  const created = await createList(ctx.client, {
    name,
    descriptionMarkdown: `Minutes: ${row.canvas_url ?? info.permalink ?? ""}`,
    columns: listColumns(draft.meta.language),
  });
  let listUrl: string | null = null;
  try {
    listUrl = (await filesInfo(ctx.client, created.listId)).permalink; // Lists are files [U]
  } catch (e) {
    ctx.log.warn("list permalink lookup failed", { error: errMsg(e) });
  }
  ctx.repo.update(row.id, {
    list_id: created.listId,
    list_url: listUrl,
    list_columns_json: JSON.stringify(created.columns),
  });
}

function itemFields(columns: Record<string, string>, meetingId: number, a: DraftAction, canvasUrl: string) {
  const values: [string, FieldValue | null][] = [
    ["action", { kind: "text", text: a.title }],
    ["assignee", a.ownerId ? { kind: "user", userId: a.ownerId } : null],
    ["due", a.due ? { kind: "date", date: a.due } : null],
    ["status", { kind: "select", value: "not_started" }],
    ["minutes", { kind: "link", url: canvasUrl }],
    ["action_id", { kind: "text", text: actionRef(meetingId, a.key) }],
  ];
  return values
    .filter((v): v is [string, FieldValue] => v[1] !== null && columns[v[0]] !== undefined)
    .map(([k, v]) => toField(columns[k]!, v));
}

/** Find an item created before a crash by its Action ID text (BR-17, UAT-15) [U field shape]. */
async function findExisting(ctx: Ctx, listId: string, ref: string): Promise<string | null> {
  const items = await listItems(ctx.client, listId);
  for (const it of items) if (JSON.stringify(it.fields ?? []).includes(`"${ref}"`)) return it.id;
  return null;
}

/** Step 5: create every item not yet created. */
export async function createItems(ctx: Ctx, meetingId: number): Promise<void> {
  const row = ctx.repo.get(meetingId)!;
  const draft = parseDraft(row);
  const columns = JSON.parse(row.list_columns_json ?? "{}") as Record<string, string>;
  for (const it of ctx.repo.items(meetingId)) {
    if (it.status === "created") continue;
    const a = draft.actions.find((x) => x.key === it.action_key);
    if (!a) continue;
    const ref = actionRef(meetingId, a.key);
    try {
      if (it.status === "creating") {
        const found = await findExisting(ctx, row.list_id!, ref);
        if (found) {
          ctx.repo.setItem(meetingId, a.key, "created", { item_id: found });
          continue;
        }
      }
      ctx.repo.setItem(meetingId, a.key, "creating");
      maybeFail("item", a.key);
      const id = await createListItem(ctx.client, row.list_id!, itemFields(columns, meetingId, a, row.canvas_url ?? ""));
      ctx.repo.setItem(meetingId, a.key, "created", { item_id: id });
    } catch (e) {
      ctx.log.warn("list item failed", { meetingId, key: a.key, error: errMsg(e) });
      ctx.repo.setItem(meetingId, a.key, "failed", { error: errMsg(e) });
    }
  }
}
