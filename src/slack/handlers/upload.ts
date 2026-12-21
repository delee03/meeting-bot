import type { Ctx } from "../../context.ts";
import { errMsg } from "../../context.ts";
import { normaliseDraft } from "../../draft/model.ts";
import { renderNarrative, untitled } from "../../draft/render-canvas.ts";
import { fetchUpload } from "../../ingest/download.ts";
import { detectType, extractText, isTooShort } from "../../ingest/extract.ts";
import { draftMinutes } from "../../llm/draft.ts";
import { canvasPermalink, createDraftCanvas } from "../../canvas/create.ts";
import { grantCanvasWrite } from "../../canvas/lock.ts";
import { readCanvas } from "../../canvas/readback.ts";
import { refreshCard, replyInThread } from "../post.ts";

export interface UploadEvent {
  channel: string;
  user: string;
  ts: string;
  files: { id: string; name?: string; filetype?: string }[];
  retryNum?: number;
}

/** File upload in the bot DM (§8). Ack fast, draft in an un-awaited job. */
export async function handleUpload(ctx: Ctx, ev: UploadEvent): Promise<void> {
  const supported = ev.files.find((f) => detectType(f.name ?? null, f.filetype ?? null));
  const file = supported ?? ev.files[0];
  if (!file) return;
  const thread = { channel_id: ev.channel, thread_ts: ev.ts };

  const id = ctx.repo.insertMeeting({
    file_id: file.id,
    file_name: file.name ?? null,
    uploader_id: ev.user,
    channel_id: ev.channel,
    thread_ts: ev.ts,
  });
  if (id === null) {
    if (ev.retryNum) return; // Slack retry of the same event: silent.
    const prev = ctx.repo.getByFileId(file.id);
    const link = prev
      ? await ctx.client.chat
          .getPermalink({ channel: prev.channel_id, message_ts: prev.thread_ts })
          .then((r) => r.permalink)
          .catch(() => null)
      : null;
    await replyInThread(ctx, thread, `Already processed${link ? `, see ${link}` : ""}.`);
    return;
  }
  ctx.repo.audit(id, ev.user, "received", { file_id: file.id });
  const extra = ev.files.length > 1 ? " Only the first supported file is used; upload one transcript per message." : "";
  await replyInThread(ctx, thread, `Received *${file.name ?? file.id}*. Drafting minutes…${extra}`);
  void runDraft(ctx, id);
}

/** RECEIVED/DRAFT_FAILED → EXTRACTING → DRAFTING → DRAFT (§2). */
export async function runDraft(ctx: Ctx, id: number): Promise<void> {
  if (!ctx.repo.transition(id, ["RECEIVED", "DRAFT_FAILED"], "EXTRACTING")) return;
  const row = ctx.repo.get(id)!;
  try {
    const { info, data } = await fetchUpload(ctx.client, ctx.cfg.SLACK_BOT_TOKEN, row.file_id);
    const name = info.name ?? row.file_name ?? info.id;
    const type = detectType(name, info.filetype);
    ctx.repo.update(id, { file_name: name, file_type: info.filetype });
    if (!type) return reject(ctx, id, `Unsupported file type for *${name}*. Upload a .txt, .md or .docx transcript.`);
    const text = await extractText(type, data);
    if (isTooShort(text)) return reject(ctx, id, `*${name}* has too little text to draft minutes from.`);

    ctx.repo.transition(id, ["EXTRACTING"], "DRAFTING");
    const out = await draftMinutes(ctx.cfg, name, text);
    const { draft, narrative } = normaliseDraft(out);
    ctx.repo.setInitialDraft(id, JSON.stringify(out), draft, draft.meta.language);

    // Canvas: reuse a stored canvas_id on retry so a second one is never created.
    let canvasId = ctx.repo.get(id)!.canvas_id;
    if (!canvasId) {
      canvasId = await createDraftCanvas(
        ctx.client,
        draft.meta.title ?? untitled(draft.meta.language),
        renderNarrative(narrative, draft.meta.language),
      );
      ctx.repo.update(id, { canvas_id: canvasId });
      ctx.repo.audit(id, null, "canvas_created", { canvas_id: canvasId });
    }
    if (ctx.cfg.grantCanvas) await grantCanvasWrite(ctx.client, canvasId, row.uploader_id);
    const url = await canvasPermalink(ctx.client, canvasId);
    const baseline = await readCanvas(ctx.client, ctx.cfg.SLACK_BOT_TOKEN, canvasId);
    ctx.repo.update(id, { canvas_url: url, ai_canvas_text: baseline.text });

    if (!ctx.repo.transition(id, ["DRAFTING"], "DRAFT")) return;
    await replyInThread(
      ctx,
      row,
      `Draft minutes: ${url}\nEdit summary, decisions and open issues there. Change actions and recipients on the card, or reply in this thread with what to change.`,
    );
    await refreshCard(ctx, id);
  } catch (e) {
    ctx.log.error("drafting failed", { meetingId: id, error: errMsg(e) });
    ctx.repo.transition(id, ["EXTRACTING", "DRAFTING"], "DRAFT_FAILED", { error: errMsg(e) });
    await refreshCard(ctx, id).catch(() => undefined);
  }
}

async function reject(ctx: Ctx, id: number, message: string): Promise<void> {
  ctx.repo.transition(id, ["EXTRACTING"], "REJECTED", { error: message });
  ctx.repo.audit(id, null, "rejected");
  await refreshCard(ctx, id);
}
