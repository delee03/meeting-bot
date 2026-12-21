import type { Ctx } from "../context.ts";
import { parseCardTs, parseDraft, type MeetingRow } from "../db/repo.ts";
import { deriveOutcome } from "../publish/outcome.ts";
import { toBlocks, type Block } from "./ui/blocks.ts";
import { cardFallbackText, renderCard, type PublishView } from "./ui/card.ts";

export async function replyInThread(ctx: Ctx, row: Pick<MeetingRow, "channel_id" | "thread_ts">, text: string, blocks?: Block[]) {
  const r = await ctx.client.chat.postMessage({
    channel: row.channel_id,
    thread_ts: row.thread_ts,
    text,
    ...(blocks ? { blocks: toBlocks(blocks) } : {}),
  });
  return r.ts as string;
}

export function publishView(ctx: Ctx, row: MeetingRow): PublishView {
  const draft = parseDraft(row);
  const steps = ctx.repo.steps(row.id);
  const deliveries = ctx.repo.deliveries(row.id);
  const items = ctx.repo.items(row.id);
  return {
    outcome: deriveOutcome({
      steps,
      deliveries,
      items,
      actionCount: draft.actions.length,
      grantCanvas: ctx.cfg.grantCanvas,
      grantList: ctx.cfg.grantList,
    }),
    deliveries,
    items,
    stepErrors: steps.filter((s) => s.status === "failed").map((s) => `${s.step}: ${s.error ?? "failed"}`),
  };
}

/** Re-render the card in place; posts extra messages when it grows, blanks surplus ones. */
export async function refreshCard(ctx: Ctx, meetingId: number): Promise<void> {
  const row = ctx.repo.get(meetingId);
  if (!row) return;
  const draft = row.draft_json ? parseDraft(row) : null;
  const pv = draft && row.state !== "DRAFT" && row.confirmed_at ? publishView(ctx, row) : undefined;
  const messages = renderCard(row, draft, pv);
  const text = cardFallbackText(row, draft);
  const ts = parseCardTs(row);
  const next: string[] = [];
  for (let i = 0; i < Math.max(messages.length, ts.length); i++) {
    const blocks = messages[i];
    const existing = ts[i];
    if (blocks && existing) {
      await ctx.client.chat.update({ channel: row.channel_id, ts: existing, text, blocks: toBlocks(blocks) });
      next.push(existing);
    } else if (blocks) {
      next.push(await replyInThread(ctx, row, text, blocks));
    } else if (existing) {
      await ctx.client.chat.update({
        channel: row.channel_id,
        ts: existing,
        text: "(card continued above)",
        blocks: toBlocks([{ type: "context", elements: [{ type: "mrkdwn", text: "(card continued above)" }] }]),
      });
      next.push(existing);
    }
  }
  ctx.repo.update(meetingId, { card_ts_json: JSON.stringify(next) });
}
