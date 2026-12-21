import type { Ctx } from "../../context.ts";
import { errMsg } from "../../context.ts";
import { parseDraft, type MeetingRow } from "../../db/repo.ts";
import { narrativeOf } from "../../canvas/parse.ts";
import { readCanvas } from "../../canvas/readback.ts";
import { sectionHash } from "../../edit/apply.ts";
import { EDIT_SYSTEM, editUserPrompt } from "../../edit/prompt.ts";
import { EditPlanSchema } from "../../edit/schema.ts";
import { allowedUserIds, validateOps, type NarrativeSection, type PendingEdit } from "../../edit/validate.ts";
import { structured } from "../../llm/draft.ts";
import { toBlocks } from "../ui/blocks.ts";
import { previewStatus, renderPreview } from "../ui/preview.ts";
import { refreshCard, replyInThread } from "../post.ts";

export interface ReplyEvent {
  channel: string;
  user: string;
  ts: string;
  thread_ts: string;
  text: string;
  hasFiles: boolean;
}

/** Thread-reply edit (§6.3, D28, D29). */
export async function handleThreadReply(ctx: Ctx, ev: ReplyEvent): Promise<void> {
  const row = ctx.repo.getByThread(ev.channel, ev.thread_ts);
  if (!row || row.uploader_id !== ev.user) return;
  if (!ctx.repo.acceptReply(row.id, ev.ts)) return;
  if (ev.hasFiles) {
    await replyInThread(ctx, row, "Upload new transcripts as a new message, not in a thread.");
    return;
  }
  if (row.state !== "DRAFT") {
    await replyInThread(ctx, row, "Edits are closed (published or cancelled).");
    return;
  }
  if (!ctx.repo.claimEdit(row.id)) {
    await replyInThread(ctx, row, "Still working on your previous edit.");
    return;
  }
  try {
    await proposeEdit(ctx, row, ev.text);
  } catch (e) {
    ctx.log.error("edit failed", { meetingId: row.id, error: errMsg(e) });
    await replyInThread(ctx, row, `Could not process that edit: ${errMsg(e)}`);
  } finally {
    ctx.repo.releaseEdit(row.id);
  }
}

async function proposeEdit(ctx: Ctx, row: MeetingRow, instruction: string): Promise<void> {
  const draft = parseDraft(row);
  const live = await readCanvas(ctx.client, ctx.cfg.SLACK_BOT_TOKEN, row.canvas_id!);
  const narrative = narrativeOf(live.parsed);
  const allowed = allowedUserIds(draft, instruction);
  const plan = await structured(ctx.cfg, {
    schema: EditPlanSchema,
    name: "EditPlan",
    system: EDIT_SYSTEM,
    prompt: editUserPrompt({
      draft,
      narrative,
      instruction,
      allowedUserIds: allowed,
      today: new Date().toISOString().slice(0, 10),
    }),
  });
  const { ops, notApplied } = validateOps(plan.ops, draft, allowed);
  const sectionHashes: Partial<Record<NarrativeSection, string>> = {};
  for (const op of ops) if (op.type === "section.replace") sectionHashes[op.section] = sectionHash(narrative[op.section]);

  const fresh = ctx.repo.get(row.id)!;
  if (fresh.state !== "DRAFT") return;
  // A newer reply replaces the pending edit; the old preview becomes "Superseded".
  if (fresh.pending_edit_ts) {
    await ctx.client.chat
      .update({ channel: row.channel_id, ts: fresh.pending_edit_ts, text: "Edit superseded", blocks: toBlocks(previewStatus("Superseded")) })
      .catch(() => undefined);
  }
  const pending: PendingEdit = {
    ops,
    summary: plan.summary,
    notApplied: [...plan.notApplied, ...notApplied],
    baseDraftVersion: fresh.draft_version,
    sectionHashes,
  };
  const blocks = renderPreview({
    meetingId: row.id,
    baseVersion: fresh.draft_version,
    draft,
    ops,
    summary: plan.summary,
    notApplied: pending.notApplied,
    narrative,
  });
  const ts = await replyInThread(ctx, row, `Proposed edit: ${plan.summary}`, blocks);
  ctx.repo.setPendingEdit(row.id, ops.length ? pending : null, ops.length ? ts : null);
  ctx.repo.audit(row.id, row.uploader_id, "edit_proposed", { ops: ops.map((o) => o.type), base: fresh.draft_version });
  await refreshCard(ctx, row.id);
}
