import type { Ctx } from "../context.ts";
import { errMsg } from "../context.ts";
import type { DeliveryKind } from "../db/repo.ts";
import { maybeFail } from "../faults.ts";

export async function sendDm(ctx: Ctx, userId: string, text: string): Promise<string> {
  const open = await ctx.client.conversations.open({ users: userId });
  const channel = open.channel?.id;
  if (!channel) throw new Error("conversations.open returned no channel");
  const r = await ctx.client.chat.postMessage({ channel, text, unfurl_links: false });
  return r.ts as string;
}

/** Send to every delivery row of `kind` that is not yet sent (D26). */
export async function deliverPending(
  ctx: Ctx,
  meetingId: number,
  kind: DeliveryKind,
  textFor: (userId: string) => string,
  only?: (userId: string) => boolean,
): Promise<void> {
  for (const d of ctx.repo.deliveries(meetingId, kind)) {
    if (d.status === "sent") continue;
    if (only && !only(d.user_id)) continue;
    try {
      maybeFail(kind === "recipient" ? "dm" : "assignee", d.user_id);
      const ts = await sendDm(ctx, d.user_id, textFor(d.user_id));
      ctx.repo.setDelivery(meetingId, kind, d.user_id, "sent", { message_ts: ts });
    } catch (e) {
      ctx.log.warn(`${kind} DM failed`, { meetingId, user: d.user_id, error: errMsg(e) });
      ctx.repo.setDelivery(meetingId, kind, d.user_id, "failed", { error: errMsg(e) });
    }
  }
}
