import type { KnownBlock } from "@slack/types";
import { WebClient } from "@slack/web-api";

// Canvas and Lists request/response shapes are unverified until the M0 spikes
// (scripts/spike-*.ts); every such call is in this file so fixes stay here.

const SLACK_API_TIMEOUT_MS = 10_000;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

export interface SlackDeps {
  client: WebClient;
}

export function createSlackClient(token: string): WebClient {
  if (!token.trim()) throw new Error("SLACK_BOT_TOKEN is required");
  return new WebClient(token, { timeout: SLACK_API_TIMEOUT_MS });
}

export async function postInThread(
  channel: string,
  threadTs: string,
  text: string,
  deps: SlackDeps,
  blocks?: KnownBlock[],
): Promise<string> {
  const r = await deps.client.chat.postMessage({ channel, thread_ts: threadTs, text, ...(blocks ? { blocks } : {}) });
  return r.ts as string;
}

export async function updateMessage(
  channel: string,
  ts: string,
  text: string,
  deps: SlackDeps,
  blocks?: KnownBlock[],
): Promise<void> {
  await deps.client.chat.update({ channel, ts, text, ...(blocks ? { blocks } : {}) });
}

export async function postEphemeral(
  channel: string,
  user: string,
  threadTs: string,
  text: string,
  deps: SlackDeps,
): Promise<void> {
  await deps.client.chat.postEphemeral({ channel, user, thread_ts: threadTs, text });
}

export async function getPermalink(channel: string, ts: string, deps: SlackDeps): Promise<string | null> {
  const r = await deps.client.chat.getPermalink({ channel, message_ts: ts });
  return r.permalink ?? null;
}

export async function sendDm(userId: string, text: string, deps: SlackDeps): Promise<string> {
  const open = await deps.client.conversations.open({ users: userId });
  if (!open.channel?.id) throw new Error("conversations.open returned no channel");
  const r = await deps.client.chat.postMessage({ channel: open.channel.id, text, unfurl_links: false });
  return r.ts as string;
}

export async function openView(triggerId: string, view: object, deps: SlackDeps): Promise<string | null> {
  const r = await deps.client.views.open({ trigger_id: triggerId, view: view as never });
  return r.view?.id ?? null;
}

export async function updateView(viewId: string, view: object, deps: SlackDeps): Promise<void> {
  await deps.client.views.update({ view_id: viewId, view: view as never });
}

interface FileInfo {
  name: string | null;
  title: string | null;
  filetype: string | null;
  permalink: string | null;
  url: string | null;
}

// Canvases and Lists are files too; their field names are unverified.
export async function fileInfo(fileId: string, deps: SlackDeps): Promise<FileInfo> {
  const r = await deps.client.files.info({ file: fileId });
  const f = (r.file ?? {}) as Record<string, unknown>;
  const s = (k: string) => (typeof f[k] === "string" ? (f[k] as string) : null);
  return {
    name: s("name"),
    title: s("title"),
    filetype: s("filetype"),
    permalink: s("permalink"),
    url: s("url_private_download") ?? s("url_private"),
  };
}

export async function downloadFile(url: string, deps: SlackDeps): Promise<Buffer> {
  const host = new URL(url).hostname;
  if (!host.endsWith(".slack.com") && !host.endsWith(".slack-edge.com")) {
    throw new Error(`refusing to send the bot token to ${host}`);
  }
  const res = await fetch(url, { headers: { Authorization: `Bearer ${deps.client.token}` } });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_DOWNLOAD_BYTES) throw new Error("file too large");
  // Slack serves its login page instead of the file when the token lacks files:read.
  if (res.headers.get("content-type")?.includes("text/html") && buf.subarray(0, 512).toString().includes("<title>Slack</title>")) {
    throw new Error("download returned the Slack login page (missing files:read?)");
  }
  return buf;
}

/** Live canvas read-back: files.info, then download. Never cached. */
export async function readCanvas(canvasId: string, deps: SlackDeps): Promise<{ raw: string; title: string | null }> {
  const info = await fileInfo(canvasId, deps);
  if (!info.url) throw new Error("canvas has no download URL");
  return { raw: (await downloadFile(info.url, deps)).toString("utf8"), title: info.title };
}

const md = (markdown: string) => ({ type: "markdown", markdown });

export async function createCanvas(title: string, markdown: string, deps: SlackDeps): Promise<string> {
  const r = await deps.client.apiCall("canvases.create", { title, document_content: md(markdown) });
  const id = r.canvas_id ?? r.id;
  if (typeof id !== "string") throw new Error("unexpected response: missing canvas_id");
  return id;
}

export async function deleteCanvas(canvasId: string, deps: SlackDeps): Promise<void> {
  await deps.client.apiCall("canvases.delete", { canvas_id: canvasId });
}

export async function renameCanvas(canvasId: string, title: string, deps: SlackDeps): Promise<void> {
  await deps.client.apiCall("canvases.edit", { canvas_id: canvasId, changes: [{ operation: "rename", title_content: md(title) }] });
}

async function findHeading(canvasId: string, heading: string, deps: SlackDeps): Promise<string | null> {
  const r = await deps.client.apiCall("canvases.sections.lookup", {
    canvas_id: canvasId,
    criteria: { section_types: ["h2"], contains_text: heading },
  });
  const id = (r.sections as { id?: string }[] | undefined)?.[0]?.id;
  return typeof id === "string" ? id : null;
}

/**
 * Replace the section under `heading` with `markdown` (heading included), or insert it at
 * the start/end when absent, so a retry never duplicates it. If M0 shows `replace` with a
 * section_id covers only the heading line, switch to a whole-document replace here.
 */
export async function upsertSection(
  canvasId: string,
  heading: string,
  markdown: string,
  where: "start" | "end" | "required",
  deps: SlackDeps,
): Promise<void> {
  const sectionId = await findHeading(canvasId, heading, deps);
  if (!sectionId && where === "required") throw new Error(`section "${heading}" not found in canvas`);
  const change = sectionId
    ? { operation: "replace", section_id: sectionId, document_content: md(markdown) }
    : { operation: where === "start" ? "insert_at_start" : "insert_at_end", document_content: md(markdown) };
  await deps.client.apiCall("canvases.edit", { canvas_id: canvasId, changes: [change] });
}

// D21: uploader to read. If M0 shows the edit right comes from the DM channel, lock with
// channel_ids instead.
export async function lockCanvas(canvasId: string, uploaderId: string, deps: SlackDeps): Promise<void> {
  await deps.client.apiCall("canvases.access.set", { canvas_id: canvasId, access_level: "read", user_ids: [uploaderId] });
}

export interface ListColumn {
  key: string;
  name: string;
  type: "text" | "user" | "date" | "select" | "link";
  is_primary_column?: boolean;
  options?: { choices: { value: string; label: string; color: string }[] };
}

/** Returns the list ID and a column key → column ID map. */
export async function createList(
  name: string,
  description: string,
  columns: ListColumn[],
  deps: SlackDeps,
): Promise<{ listId: string; columnIds: Record<string, string> }> {
  const r = await deps.client.apiCall("slackLists.create", {
    name,
    description_blocks: [richText(description)],
    schema: columns,
  });
  const listId = r.list_id ?? r.id;
  if (typeof listId !== "string") throw new Error("unexpected response: missing list_id");
  const schema = ((r.list_metadata as { schema?: unknown } | undefined)?.schema ?? r.schema ?? []) as {
    id?: string;
    key?: string;
    name?: string;
  }[];
  const columnIds: Record<string, string> = {};
  for (const c of schema) {
    const spec = columns.find((s) => s.key === c.key || s.name === c.name);
    if (spec && c.id) columnIds[spec.key] = c.id;
  }
  return { listId, columnIds };
}

export type FieldValue =
  | { text: string }
  | { user: string }
  | { date: string }
  | { select: string }
  | { link: string };

function richText(text: string) {
  return { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }] };
}

export function listField(columnId: string, v: FieldValue): Record<string, unknown> {
  if ("text" in v) return { column_id: columnId, rich_text: [richText(v.text)] };
  if ("user" in v) return { column_id: columnId, user: [v.user] };
  if ("date" in v) return { column_id: columnId, date: [v.date] };
  if ("select" in v) return { column_id: columnId, select: [v.select] };
  return { column_id: columnId, link: [{ original_url: v.link, display_name: v.link }] };
}

export async function createListItem(listId: string, fields: Record<string, unknown>[], deps: SlackDeps): Promise<string> {
  const r = await deps.client.apiCall("slackLists.items.create", { list_id: listId, initial_fields: fields });
  const id = (r.item as { id?: string } | undefined)?.id ?? r.id;
  if (typeof id !== "string") throw new Error("unexpected response: missing item id");
  return id;
}

/** Item ID whose fields contain `text`, following cursors. Used to find items created before a crash. */
export async function findListItem(listId: string, text: string, deps: SlackDeps): Promise<string | null> {
  let cursor: string | undefined;
  do {
    const r = await deps.client.apiCall("slackLists.items.list", { list_id: listId, limit: 100, ...(cursor ? { cursor } : {}) });
    for (const it of (r.items ?? []) as { id: string; fields?: unknown }[]) {
      if (JSON.stringify(it.fields ?? []).includes(JSON.stringify(text))) return it.id;
    }
    cursor = (r.response_metadata as { next_cursor?: string } | undefined)?.next_cursor || undefined;
  } while (cursor);
  return null;
}
