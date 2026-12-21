import type { Ctx } from "../context.ts";
import { parseDraft, type MeetingRow } from "../db/repo.ts";
import { HEADINGS, renderActions, renderDetails } from "../draft/render-canvas.ts";
import { readCanvas } from "../canvas/readback.ts";
import { upsertBotBlock } from "../canvas/sections.ts";
import { editCanvas, rename } from "../slack/api/canvases.ts";

/**
 * Step 2 (§7.2): write Details at the start and Actions at the end from the frozen draft_json.
 * Replace when the bot's block already exists so a retry does not duplicate it.
 */
export async function writeCanvasBlocks(ctx: Ctx, row: MeetingRow): Promise<void> {
  const canvasId = row.canvas_id!;
  const draft = parseDraft(row);
  const lang = draft.meta.language;
  const live = await readCanvas(ctx.client, ctx.cfg.SLACK_BOT_TOKEN, canvasId);
  const plainMentions = process.env.CANVAS_PLAIN_MENTIONS === "true";
  await upsertBotBlock(
    ctx.client,
    canvasId,
    HEADINGS[lang].details,
    renderDetails(draft, row.confirmed_by, row.confirmed_at, { plainMentions }),
    "start",
  );
  await upsertBotBlock(ctx.client, canvasId, HEADINGS[lang].actions, renderActions(draft, { plainMentions }), "end");
  if (draft.meta.title && live.title !== draft.meta.title) {
    await editCanvas(ctx.client, canvasId, [rename(draft.meta.title)]);
  }
}
