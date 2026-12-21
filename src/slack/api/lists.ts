/**
 * Slack Lists API adapters. Every method name, the column `schema` format, `initial_fields`
 * shapes and response fields are UNVERIFIED [U] until the M0 spike (scripts/spike-lists.ts).
 */
import type { WebClient } from "@slack/web-api";

export type ColumnType = "text" | "user" | "date" | "select" | "link";

export interface ColumnSpec {
  key: string;
  name: string;
  type: ColumnType;
  is_primary_column?: boolean;
  options?: { choices: { value: string; label: string; color?: string }[] };
}

export interface CreatedList {
  listId: string;
  /** Column key → column ID, as returned by the API. */
  columns: Record<string, string>;
  raw: unknown;
}

/** slackLists.create [U]. */
export async function createList(
  client: WebClient,
  args: { name: string; descriptionMarkdown?: string; columns: ColumnSpec[] },
): Promise<CreatedList> {
  const r = await client.apiCall("slackLists.create", {
    name: args.name,
    ...(args.descriptionMarkdown
      ? {
          description_blocks: [
            { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: args.descriptionMarkdown }] }] },
          ],
        }
      : {}),
    schema: args.columns,
  });
  const listId = (r.list_id ?? (r as { id?: unknown }).id) as string | undefined;
  if (!listId) throw new Error("unexpected response: missing list_id");
  // Response column layout [U]: try list_metadata.schema, then schema.
  const meta = (r as { list_metadata?: { schema?: unknown } }).list_metadata;
  const schema = (meta?.schema ?? (r as { schema?: unknown }).schema ?? []) as { id?: string; key?: string; name?: string }[];
  const columns: Record<string, string> = {};
  for (const c of schema) {
    const spec = args.columns.find((s) => s.key === c.key || s.name === c.name);
    if (spec && c.id) columns[spec.key] = c.id;
  }
  return { listId, columns, raw: r };
}

export type FieldValue =
  | { kind: "text"; text: string }
  | { kind: "user"; userId: string }
  | { kind: "date"; date: string }
  | { kind: "select"; value: string }
  | { kind: "link"; url: string; text?: string };

/** initial_fields element shapes [U]. */
export function toField(columnId: string, v: FieldValue): Record<string, unknown> {
  switch (v.kind) {
    case "text":
      return {
        column_id: columnId,
        rich_text: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: v.text }] }] }],
      };
    case "user":
      return { column_id: columnId, user: [v.userId] };
    case "date":
      return { column_id: columnId, date: [v.date] };
    case "select":
      return { column_id: columnId, select: [v.value] };
    case "link":
      return { column_id: columnId, link: [{ original_url: v.url, display_name: v.text ?? v.url }] };
  }
}

/** slackLists.items.create [U]. */
export async function createListItem(
  client: WebClient,
  listId: string,
  fields: Record<string, unknown>[],
): Promise<string> {
  const r = await client.apiCall("slackLists.items.create", { list_id: listId, initial_fields: fields });
  const item = (r as { item?: { id?: string } }).item;
  const id = item?.id ?? (r as { id?: unknown }).id;
  if (typeof id !== "string") throw new Error("unexpected response: missing item id");
  return id;
}

export interface ListItemSummary {
  id: string;
  fields: { column_id?: string; key?: string; value?: unknown; text?: string }[];
}

/** slackLists.items.list [U]; follows cursors. */
export async function listItems(client: WebClient, listId: string): Promise<ListItemSummary[]> {
  const out: ListItemSummary[] = [];
  let cursor: string | undefined;
  do {
    const r = await client.apiCall("slackLists.items.list", { list_id: listId, limit: 100, ...(cursor ? { cursor } : {}) });
    out.push(...(((r as { items?: ListItemSummary[] }).items ?? []) as ListItemSummary[]));
    cursor = (r.response_metadata as { next_cursor?: string } | undefined)?.next_cursor || undefined;
  } while (cursor);
  return out;
}

/** slackLists.access.set [U]; conditional grant path (D34). */
export async function setListAccess(
  client: WebClient,
  listId: string,
  accessLevel: "read" | "write",
  userIds: string[],
): Promise<void> {
  await client.apiCall("slackLists.access.set", { list_id: listId, access_level: accessLevel, user_ids: userIds });
}
