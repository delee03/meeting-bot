import type { KnownBlock, View } from "@slack/types";
import { WebClient, type WebAPICallResult } from "@slack/web-api";
import { z } from "zod";

// Canvas and Lists request/response shapes are unverified until the M0 spikes
// (scripts/spike-*.ts). Those calls go through callLogged, which logs the raw request and
// response as one line tagged `unverified: <method>`. The response is the source of truth: only the
// fields we use are parsed (`parseFields`), and a mismatch throws next to the logged raw response.

const SLACK_API_TIMEOUT_MS = 10_000;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

export interface SlackDeps {
  client: WebClient;
  log?: Pick<Console, "info" | "warn">;
}

const LOG_MAX_CHARS = 4000;

/** JSON for logs: token-like keys redacted, long strings cut, whole line capped. */
function logJson(v: unknown): string {
  const s = JSON.stringify(v, (k, x) =>
    /token|secret|authorization/i.test(k)
      ? "[redacted]"
      : typeof x === "string" && x.length > 500
        ? `${x.slice(0, 500)}…(${x.length} chars)`
        : x,
  );
  return s === undefined ? "null" : s.length > LOG_MAX_CHARS ? `${s.slice(0, LOG_MAX_CHARS)}…` : s;
}

function logUnverified(deps: SlackDeps, method: string, request: unknown, result: object): void {
  deps.log?.info(`unverified: ${method} ${logJson({ request, ...result })}`);
}

type ApiArgs = NonNullable<Parameters<WebClient["apiCall"]>[1]>;

/** client.apiCall for calls whose shape is unverified (M0): logs request and response or error. */
export async function callLogged(
  method: string,
  args: ApiArgs,
  deps: SlackDeps,
): Promise<WebAPICallResult> {
  try {
    const r = await deps.client.apiCall(method, args);
    logUnverified(deps, method, args, { response: r });
    return r;
  } catch (e) {
    logUnverified(deps, method, args, {
      error: e instanceof Error ? e.message : String(e),
      data: e instanceof Error && "data" in e ? e.data : undefined,
    });
    throw e;
  }
}

/** The fields we read from an unverified response; throws if they are not there (raw is logged). */
function parseFields<S extends z.ZodTypeAny>(
  method: string,
  schema: S,
  r: WebAPICallResult,
): z.infer<S> {
  const p = schema.safeParse(r);
  if (!p.success) throw new Error(`unexpected ${method} response: ${p.error.message}`);
  return p.data;
}

export function createSlackClient(token: string): WebClient {
  if (!token.trim()) throw new Error("SLACK_BOT_TOKEN is required");
  // Default web-api retries (10 over ~30 min) would hang a publish run; keep it short.
  return new WebClient(token, { timeout: SLACK_API_TIMEOUT_MS, retryConfig: { retries: 2 } });
}

export async function postInThread(
  channel: string,
  threadTs: string,
  text: string,
  deps: SlackDeps,
  blocks?: KnownBlock[],
): Promise<string> {
  const r = await deps.client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text,
    ...(blocks ? { blocks } : {}),
  });
  if (!r.ts) throw new Error("chat.postMessage returned no ts");
  return r.ts;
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

/** Swallows `already_reacted`. */
export async function addReaction(
  channel: string,
  timestamp: string,
  name: string,
  deps: SlackDeps,
): Promise<void> {
  try {
    await deps.client.reactions.add({ channel, timestamp, name });
  } catch (e) {
    if (!(e instanceof Error && e.message.includes("already_reacted"))) throw e;
  }
}

/** Swallows `no_reaction`. */
export async function removeReaction(
  channel: string,
  timestamp: string,
  name: string,
  deps: SlackDeps,
): Promise<void> {
  try {
    await deps.client.reactions.remove({ channel, timestamp, name });
  } catch (e) {
    if (!(e instanceof Error && e.message.includes("no_reaction"))) throw e;
  }
}

export async function getPermalink(
  channel: string,
  ts: string,
  deps: SlackDeps,
): Promise<string | null> {
  const r = await deps.client.chat.getPermalink({ channel, message_ts: ts });
  return r.permalink ?? null;
}

export async function sendDm(userId: string, text: string, deps: SlackDeps): Promise<string> {
  const open = await deps.client.conversations.open({ users: userId });
  if (!open.channel?.id) throw new Error("conversations.open returned no channel");
  const r = await deps.client.chat.postMessage({
    channel: open.channel.id,
    text,
    unfurl_links: false,
  });
  if (!r.ts) throw new Error("chat.postMessage returned no ts");
  return r.ts;
}

export async function openView(
  triggerId: string,
  view: View,
  deps: SlackDeps,
): Promise<string | null> {
  const r = await deps.client.views.open({ trigger_id: triggerId, view });
  return r.view?.id ?? null;
}

export async function updateView(viewId: string, view: View, deps: SlackDeps): Promise<void> {
  await deps.client.views.update({ view_id: viewId, view });
}

interface FileInfo {
  name: string | null;
  title: string | null;
  filetype: string | null;
  permalink: string | null;
  url: string | null;
}

/** `unverified` for canvases and Lists, which are files too but with unverified fields. */
export async function fileInfo(
  fileId: string,
  deps: SlackDeps,
  unverified = false,
): Promise<FileInfo> {
  const f = unverified
    ? parseFields(
        "files.info",
        FilesInfoFields,
        await callLogged("files.info", { file: fileId }, deps),
      ).file
    : (await deps.client.files.info({ file: fileId })).file;
  return {
    name: f?.name ?? null,
    title: f?.title ?? null,
    filetype: f?.filetype ?? null,
    permalink: f?.permalink ?? null,
    url: f?.url_private_download ?? null,
  };
}

const optString = z.string().nullish();
const FilesInfoFields = z.object({
  file: z.object({
    name: optString,
    title: optString,
    filetype: optString,
    permalink: optString,
    url_private_download: optString,
  }),
});

export async function downloadFile(url: string, deps: SlackDeps): Promise<Buffer> {
  const host = new URL(url).hostname;
  if (!host.endsWith(".slack.com") && !host.endsWith(".slack-edge.com")) {
    throw new Error(`refusing to send the bot token to ${host}`);
  }
  const res = await fetch(url, { headers: { Authorization: `Bearer ${deps.client.token}` } });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_DOWNLOAD_BYTES) throw new Error("file too large");
  return buf;
}

/** Live canvas read-back: files.info, then download. Never cached. */
export async function readCanvas(
  canvasId: string,
  deps: SlackDeps,
): Promise<{ raw: string; title: string | null }> {
  const info = await fileInfo(canvasId, deps, true);
  if (!info.url) throw new Error("canvas has no url_private_download");
  const raw = (await downloadFile(info.url, deps)).toString("utf8");
  logUnverified(deps, "canvas download", { canvasId }, { response: raw });
  return { raw, title: info.title };
}

const md = (markdown: string) => ({ type: "markdown", markdown });

export async function createCanvas(
  title: string,
  markdown: string,
  deps: SlackDeps,
): Promise<string> {
  const r = await callLogged("canvases.create", { title, document_content: md(markdown) }, deps);
  return parseFields("canvases.create", z.object({ canvas_id: z.string() }), r).canvas_id;
}

export async function deleteCanvas(canvasId: string, deps: SlackDeps): Promise<void> {
  await callLogged("canvases.delete", { canvas_id: canvasId }, deps);
}

export async function renameCanvas(
  canvasId: string,
  title: string,
  deps: SlackDeps,
): Promise<void> {
  await callLogged(
    "canvases.edit",
    { canvas_id: canvasId, changes: [{ operation: "rename", title_content: md(title) }] },
    deps,
  );
}

async function findHeading(
  canvasId: string,
  heading: string,
  deps: SlackDeps,
): Promise<string | null> {
  const r = await callLogged(
    "canvases.sections.lookup",
    { canvas_id: canvasId, criteria: { section_types: ["h2"], contains_text: heading } },
    deps,
  );
  const { sections } = parseFields(
    "canvases.sections.lookup",
    z.object({ sections: z.array(z.object({ id: z.string() })) }),
    r,
  );
  return sections[0]?.id ?? null;
}

/**
 * Replace the section under `heading` with `markdown` (heading included), or insert it at
 * the start/end when absent, so a retry never duplicates it.
 */
export async function upsertSection(
  canvasId: string,
  heading: string,
  markdown: string,
  where: "start" | "end" | "required",
  deps: SlackDeps,
): Promise<void> {
  const sectionId = await findHeading(canvasId, heading, deps);
  if (!sectionId && where === "required")
    throw new Error(`section "${heading}" not found in canvas`);
  const change = sectionId
    ? { operation: "replace", section_id: sectionId, document_content: md(markdown) }
    : {
        operation: where === "start" ? "insert_at_start" : "insert_at_end",
        document_content: md(markdown),
      };
  await callLogged("canvases.edit", { canvas_id: canvasId, changes: [change] }, deps);
}

// D21: uploader to read.
export async function lockCanvas(
  canvasId: string,
  uploaderId: string,
  deps: SlackDeps,
): Promise<void> {
  await callLogged(
    "canvases.access.set",
    { canvas_id: canvasId, access_level: "read", user_ids: [uploaderId] },
    deps,
  );
}

// D34: assignees get write on the List so they can update Status; the uploader gets nothing.
export async function setListAccess(
  listId: string,
  userIds: string[],
  deps: SlackDeps,
): Promise<void> {
  await callLogged(
    "slackLists.access.set",
    { list_id: listId, access_level: "write", user_ids: userIds },
    deps,
  );
}

export interface ListColumn {
  key: string;
  name: string;
  type: "text" | "user" | "date" | "select" | "link";
  is_primary_column?: boolean;
  options?: { choices: { value: string; label: string; color: string }[] };
}

/** Returns the list ID and the raw response; read the columns with `listColumnIds`. */
export async function createList(
  name: string,
  description: string,
  columns: ListColumn[],
  deps: SlackDeps,
): Promise<{ listId: string; response: WebAPICallResult }> {
  const r = await callLogged(
    "slackLists.create",
    { name, description_blocks: [richText(description)], schema: columns },
    deps,
  );
  const { list_id: listId } = parseFields(
    "slackLists.create",
    z.object({ list_id: z.string() }),
    r,
  );
  return { listId, response: r };
}

/** Column key → column ID from a slackLists.create response. Throws if the shape differs. */
export function listColumnIds(r: WebAPICallResult): Record<string, string> {
  const { schema } = parseFields(
    "slackLists.create",
    z.object({
      list_metadata: z.object({ schema: z.array(z.object({ id: z.string(), key: z.string() })) }),
    }),
    r,
  ).list_metadata;
  const columnIds: Record<string, string> = {};
  for (const c of schema) columnIds[c.key] = c.id;
  return columnIds;
}

export type FieldValue =
  | { text: string }
  | { user: string }
  | { date: string }
  | { select: string }
  | { link: string };

function richText(text: string) {
  return {
    type: "rich_text",
    elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }],
  };
}

export function listField(columnId: string, v: FieldValue) {
  if ("text" in v) return { column_id: columnId, rich_text: [richText(v.text)] };
  if ("user" in v) return { column_id: columnId, user: [v.user] };
  if ("date" in v) return { column_id: columnId, date: [v.date] };
  if ("select" in v) return { column_id: columnId, select: [v.select] };
  return { column_id: columnId, link: [{ original_url: v.link, display_name: v.link }] };
}

export async function createListItem(
  listId: string,
  fields: ReturnType<typeof listField>[],
  deps: SlackDeps,
): Promise<string | null> {
  const r = await callLogged(
    "slackLists.items.create",
    { list_id: listId, initial_fields: fields },
    deps,
  );
  // The item exists once the call returned ok; a missing id must not cause a second create.
  const p = z.object({ item: z.object({ id: z.string() }) }).safeParse(r);
  return p.success ? p.data.item.id : null;
}
