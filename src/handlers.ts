import type { View } from "@slack/types";
import { errMsg, type Ctx } from "./config.ts";
import * as store from "./store.ts";
import type { Meeting } from "./store.ts";
import { normaliseDraft, validateDraft } from "./draft.ts";
import {
  HEADINGS,
  canvasToText,
  narrativeOf,
  renderNarrative,
  renderSection,
  UNTITLED,
} from "./canvas.ts";
import {
  applyOps,
  planEdit,
  sectionHash,
  type NarrativeSection,
  type PendingEdit,
} from "./edit.ts";
import { detectType, extractText, isTooShort } from "./extract.ts";
import { draftMinutes } from "./llm.ts";
import {
  A,
  cardText,
  changesModal,
  modal,
  parseAid,
  previewStatus,
  renderCard,
  renderPreview,
} from "./card.ts";
import { deriveOutcome, retryPublish, runPublish } from "./publish.ts";
import {
  createCanvas,
  deleteCanvas,
  downloadFile,
  fileInfo,
  getPermalink,
  openView,
  postEphemeral,
  postInThread,
  readCanvas,
  updateMessage,
  updateView,
  upsertSection,
} from "./slack-api.ts";

const reply = (ctx: Ctx, row: Pick<Meeting, "channel_id" | "thread_ts">, text: string) =>
  postInThread(row.channel_id, row.thread_ts, text, ctx);

const ephemeral = (ctx: Ctx, row: Meeting, userId: string, text: string) =>
  postEphemeral(row.channel_id, userId, row.thread_ts, text, ctx).catch(() => undefined);

/** Replace a preview message with its final status; the preview may already be gone. */
const closePreview = (
  ctx: Ctx,
  row: Meeting,
  ts: string | null,
  status: Parameters<typeof previewStatus>[0],
  note = "",
) =>
  ts
    ? updateMessage(
        row.channel_id,
        ts,
        `Edit ${status.toLowerCase()}`,
        ctx,
        previewStatus(status, note),
      ).catch(() => undefined)
    : undefined;

/** Re-render the card in place, or post it the first time. */
export async function refreshCard(ctx: Ctx, id: number): Promise<void> {
  const m = store.getMeeting(id);
  if (!m) return;
  const outcome = m.draft && m.confirmed_at ? deriveOutcome(m) : undefined;
  const blocks = renderCard(m, outcome);
  const text = cardText(m);
  if (m.card_ts) await updateMessage(m.channel_id, m.card_ts, text, ctx, blocks);
  else m.card_ts = await postInThread(m.channel_id, m.thread_ts, text, ctx, blocks);
}

// ---- upload and drafting (§8) -----------------------------------------------------------

interface UploadEvent {
  channel: string;
  user: string;
  ts: string;
  files: { id: string; name?: string; filetype?: string }[];
  retryNum?: number;
}

/** Ack fast; drafting runs un-awaited. */
export async function handleUpload(ctx: Ctx, ev: UploadEvent): Promise<void> {
  const file = ev.files.find((f) => detectType(f.name ?? null, f.filetype ?? null)) ?? ev.files[0];
  if (!file) return;
  const thread = { channel_id: ev.channel, thread_ts: ev.ts };
  const m = store.createMeeting({
    file_id: file.id,
    file_name: file.name ?? null,
    uploader_id: ev.user,
    ...thread,
  });
  if (!m) {
    if (ev.retryNum) return; // Slack redelivery of the same event: stay silent.
    const prev = store.getByFileId(file.id);
    const link = prev
      ? await getPermalink(prev.channel_id, prev.thread_ts, ctx).catch(() => null)
      : null;
    await reply(ctx, thread, `Already processed${link ? `, see ${link}` : ""}.`);
    return;
  }
  const extra =
    ev.files.length > 1
      ? " Only the first supported file is used; upload one transcript per message."
      : "";
  await reply(ctx, thread, `Received *${file.name ?? file.id}*. Drafting minutes…${extra}`);
  void runDraft(ctx, m);
}

/** RECEIVED/DRAFT_FAILED → EXTRACTING → DRAFTING → DRAFT (§2). */
async function runDraft(ctx: Ctx, m: Meeting): Promise<void> {
  if (!store.transition(m, ["RECEIVED", "DRAFT_FAILED"], "EXTRACTING")) return;
  const reject = async (message: string) => {
    store.transition(m, ["EXTRACTING"], "REJECTED", message);
    await refreshCard(ctx, m.id);
  };
  try {
    // Always files.info first: event file objects may be partial.
    const info = await fileInfo(m.file_id, ctx);
    const name = info.name ?? m.file_name ?? m.file_id;
    m.file_name = name;
    const type = detectType(name, info.filetype);
    if (!type)
      return reject(`Unsupported file type for *${name}*. Upload a .txt, .md or .docx transcript.`);
    if (!info.url) throw new Error("file has no download URL");
    const text = await extractText(type, await downloadFile(info.url, ctx));
    if (isTooShort(text)) return reject(`*${name}* has too little text to draft minutes from.`);

    store.transition(m, ["EXTRACTING"], "DRAFTING");
    const { draft, narrative } = normaliseDraft(await draftMinutes(ctx.cfg, name, text));
    if (m.state !== "DRAFTING") return;
    m.draft = draft;
    m.draft_version = 1;

    // Reuse a canvas from an earlier failed attempt so a retry never creates a second one.
    if (!m.canvas_id) {
      m.canvas_id = await createCanvas(
        draft.meta.title ?? UNTITLED,
        renderNarrative(narrative),
        ctx,
      );
    }
    const url = (await fileInfo(m.canvas_id, ctx, true)).permalink;
    if (!url) throw new Error("canvas has no permalink");
    m.canvas_url = url;
    // The baseline for Show changes is what the canvas returns, not what was sent.
    m.ai_canvas_text = canvasToText((await readCanvas(m.canvas_id, ctx)).raw);

    if (!store.transition(m, ["DRAFTING"], "DRAFT")) return;
    await reply(
      ctx,
      m,
      `Draft minutes: ${url}\nEdit summary, decisions and open issues there. For actions, recipients and meeting details, reply in this thread with what to change.`,
    );
    await refreshCard(ctx, m.id);
  } catch (e) {
    ctx.log.error("drafting failed", { meetingId: m.id, error: errMsg(e) });
    store.transition(m, ["EXTRACTING", "DRAFTING"], "DRAFT_FAILED", errMsg(e));
    await refreshCard(ctx, m.id).catch(() => undefined);
  }
}

// ---- thread-reply edit (§6.3, D28, D29) -------------------------------------------------

interface ReplyEvent {
  channel: string;
  user: string;
  ts: string;
  thread_ts: string;
  text: string;
  hasFiles: boolean;
}

export async function handleThreadReply(ctx: Ctx, ev: ReplyEvent): Promise<void> {
  const row = store.getByThread(ev.channel, ev.thread_ts);
  if (!row || row.uploader_id !== ev.user || !store.acceptReply(row, ev.ts)) return;
  if (ev.hasFiles)
    return void (await reply(
      ctx,
      row,
      "Upload new transcripts as a new message, not in a thread.",
    ));
  if (row.state !== "DRAFT")
    return void (await reply(ctx, row, "Edits are closed (published or cancelled)."));
  if (!store.claimEdit(row))
    return void (await reply(ctx, row, "Still working on your previous edit."));
  try {
    // Read the version with the draft: the edit is planned against this pair.
    const { draft, canvas_id: canvasId } = row;
    if (!draft || !canvasId) throw new Error("draft or canvas missing");
    const base = row.draft_version;
    const narrative = narrativeOf((await readCanvas(canvasId, ctx)).raw);
    const edit = await planEdit(ctx.cfg, draft, narrative, ev.text);
    const sectionHashes: Partial<Record<NarrativeSection, string>> = {};
    for (const op of edit.ops)
      if (op.type === "section.replace")
        sectionHashes[op.section] = sectionHash(narrative[op.section]);

    if (row.state !== "DRAFT") return;
    if (row.draft_version !== base)
      return void (await reply(ctx, row, "The draft changed while I was working, reply again."));
    // A newer reply replaces the pending edit.
    await closePreview(ctx, row, row.pending_edit_ts, "Superseded");
    const pending: PendingEdit = { ...edit, baseDraftVersion: base, sectionHashes };
    const ts = await postInThread(
      row.channel_id,
      row.thread_ts,
      `Proposed edit: ${edit.summary}`,
      ctx,
      renderPreview(row.id, base, draft, edit, narrative),
    );
    store.setPendingEdit(row, edit.ops.length ? pending : null, edit.ops.length ? ts : null);
    await refreshCard(ctx, row.id);
  } catch (e) {
    ctx.log.error("edit failed", { meetingId: row.id, error: errMsg(e) });
    await reply(ctx, row, `Could not process that edit: ${errMsg(e)}`);
  } finally {
    store.releaseEdit(row);
  }
}

// ---- block actions ----------------------------------------------------------------------

interface ActionPayload {
  actionId: string;
  userId: string;
  value?: string;
  triggerId?: string;
  messageTs?: string;
}

/** Every action is limited to the uploader (D11, UAT-09). */
export async function handleAction(ctx: Ctx, p: ActionPayload): Promise<void> {
  const parsed = parseAid(p.actionId);
  const row = parsed && store.getMeeting(parsed.meetingId);
  if (!parsed || !row) return;
  if (row.uploader_id !== p.userId) {
    return void (await ephemeral(
      ctx,
      row,
      p.userId,
      "Only the person who uploaded the transcript can change these minutes.",
    ));
  }
  try {
    switch (parsed.prefix) {
      case A.confirm:
        return await confirm(ctx, row, p);
      case A.cancel:
        return await cancel(ctx, row, p.userId);
      case A.changes:
        if (p.triggerId) await showChanges(ctx, row, p.triggerId);
        return;
      case A.apply:
        return await applyEdit(ctx, row, p);
      case A.discard:
        await closePreview(ctx, row, row.pending_edit_ts, "Discarded");
        store.setPendingEdit(row, null, null);
        return await refreshCard(ctx, row.id);
      case A.retry:
        if (!(await retryPublish(ctx, row)))
          await ephemeral(ctx, row, p.userId, "Nothing to retry.");
        return;
      case A.retryDraft:
        return await runDraft(ctx, row);
    }
  } catch (e) {
    ctx.log.error("action failed", { action: parsed.prefix, meetingId: row.id, error: errMsg(e) });
    await ephemeral(ctx, row, p.userId, `Something went wrong: ${errMsg(e)}`);
  }
}

async function confirm(ctx: Ctx, row: Meeting, p: ActionPayload): Promise<void> {
  if (row.state !== "DRAFT")
    return void (await ephemeral(ctx, row, p.userId, "This draft is closed."));
  if (row.edit_busy)
    return void (await ephemeral(ctx, row, p.userId, "An edit is still being processed."));
  const v = validateDraft(row.draft!, { pendingEdit: row.pending_edit !== null });
  if (!v.ok)
    return void (await ephemeral(ctx, row, p.userId, `Cannot confirm: ${v.problems.join("; ")}`));
  // Guarded on the card's draft version and no pending edit: double clicks and stale cards are no-ops.
  if (!store.confirmMeeting(row, Number((p.value ?? "").split(":")[1]), p.userId)) {
    if (row.state === "DRAFT") {
      await ephemeral(
        ctx,
        row,
        p.userId,
        "The draft changed. Check the updated card and confirm again.",
      );
    }
    return;
  }
  await runPublish(ctx, row);
}

async function cancel(ctx: Ctx, row: Meeting, userId: string): Promise<void> {
  if (!store.transition(row, ["DRAFT", "DRAFT_FAILED"], "CANCELLED")) {
    return void (await ephemeral(ctx, row, userId, "This draft is closed."));
  }
  if (row.canvas_id) {
    try {
      await deleteCanvas(row.canvas_id, ctx); // D31, UAT-08
    } catch (e) {
      ctx.log.warn("canvas delete failed", { meetingId: row.id, error: errMsg(e) });
    }
  }
  await closePreview(ctx, row, row.pending_edit_ts, "Discarded");
  store.setPendingEdit(row, null, null);
  await refreshCard(ctx, row.id);
}

async function applyEdit(ctx: Ctx, row: Meeting, p: ActionPayload): Promise<void> {
  const pending = row.pending_edit;
  const previewTs = p.messageTs ?? row.pending_edit_ts;
  if (row.state !== "DRAFT")
    return void (await ephemeral(ctx, row, p.userId, "This draft is closed."));
  if (
    !pending ||
    pending.baseDraftVersion !== Number((p.value ?? "").split(":")[1]) ||
    row.pending_edit_ts !== previewTs
  ) {
    return void (await ephemeral(ctx, row, p.userId, "This edit is no longer pending."));
  }
  // Same lock as thread-reply edits: no reply or second Apply can run in between.
  if (!store.claimEdit(row))
    return void (await ephemeral(ctx, row, p.userId, "An edit is still being processed."));
  const refuse = async (note: string) => {
    store.setPendingEdit(row, null, null); // cleared first so a Slack error cannot leave it stuck
    await closePreview(ctx, row, previewTs, "Refused", note);
    await refreshCard(ctx, row.id);
  };
  try {
    if (row.draft_version !== pending.baseDraftVersion)
      return await refuse("the draft changed, reply again");
    const { draft, canvas_id: canvasId } = row;
    if (!draft || !canvasId) throw new Error("draft or canvas missing");
    const { draft: next, sections } = applyOps(draft, pending.ops);
    try {
      if (sections.length) {
        const now = narrativeOf((await readCanvas(canvasId, ctx)).raw);
        if (
          sections.some((s) => pending.sectionHashes[s.section] !== sectionHash(now[s.section]))
        ) {
          return await refuse("the canvas changed, reply again");
        }
      }
      // Canvas first, then card data, so a failed canvas write leaves the card unchanged.
      for (const s of sections) {
        await upsertSection(
          canvasId,
          HEADINGS[s.section],
          renderSection(s.section, s.markdown),
          "required",
          ctx,
        );
      }
    } catch (e) {
      ctx.log.error("apply failed", { meetingId: row.id, error: errMsg(e) });
      return await refuse(`canvas update failed: ${errMsg(e)}`);
    }
    if (!store.writeDraft(row, next, pending.baseDraftVersion))
      return await refuse("the draft changed, reply again");
    row.last_edit_summary = pending.summary;
    store.setPendingEdit(row, null, null);
    await closePreview(ctx, row, previewTs, "Applied");
    await refreshCard(ctx, row.id);
  } finally {
    store.releaseEdit(row);
  }
}

/** Show changes (D32): open "Loading…" within the 3 s trigger window, then fill in the diff. Any state. */
async function showChanges(ctx: Ctx, row: Meeting, triggerId: string): Promise<void> {
  const viewId = await openView(triggerId, modal(["Loading…"]), ctx);
  if (!viewId) return;
  let view: View;
  try {
    if (!row.canvas_id || !row.ai_canvas_text) throw new Error("no canvas baseline");
    view = changesModal(
      narrativeOf(row.ai_canvas_text),
      narrativeOf((await readCanvas(row.canvas_id, ctx)).raw),
    );
  } catch (e) {
    view = modal([`Could not read the canvas: ${errMsg(e)}`]);
  }
  await updateView(viewId, view, ctx);
}
