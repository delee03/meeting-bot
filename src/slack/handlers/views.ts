import type { Ctx } from "../../context.ts";
import { errMsg } from "../../context.ts";
import type { MeetingRow } from "../../db/repo.ts";
import { narrativeOf, parseCanvas } from "../../canvas/parse.ts";
import { readCanvas } from "../../canvas/readback.ts";
import { section, plain } from "../ui/blocks.ts";
import { changesView, loadingView } from "../ui/changes-modal.ts";

/** Show changes (D32): open "Loading…" within 3 s, then update with the diff. Any state. */
export async function showChanges(ctx: Ctx, row: MeetingRow, triggerId: string): Promise<void> {
  const opened = await ctx.client.views.open({ trigger_id: triggerId, view: loadingView() as never });
  const viewId = opened.view?.id;
  if (!viewId) return;
  let view: Record<string, unknown>;
  try {
    if (!row.canvas_id || !row.ai_canvas_text) throw new Error("no canvas baseline");
    const live = await readCanvas(ctx.client, ctx.cfg.SLACK_BOT_TOKEN, row.canvas_id);
    view = changesView(narrativeOf(parseCanvas(row.ai_canvas_text)), narrativeOf(live.parsed));
  } catch (e) {
    view = {
      type: "modal",
      title: plain("Changes", 24),
      close: plain("Close", 24),
      blocks: [section(`Could not read the canvas: ${errMsg(e)}`)],
    };
  }
  await ctx.client.views.update({ view_id: viewId, view: view as never });
}
