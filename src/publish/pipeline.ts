import type { Ctx } from "../context.ts";
import { errMsg } from "../context.ts";
import { parseDraft, RETRYABLE_PUBLISH_STATES, type MeetingRow, type StepName } from "../db/repo.ts";
import { recipientIds } from "../draft/model.ts";
import { maybeFail } from "../faults.ts";
import { grantCanvasRead, lockCanvas } from "../canvas/lock.ts";
import { filesInfo } from "../slack/api/files.ts";
import { setListAccess } from "../slack/api/lists.ts";
import { refreshCard } from "../slack/post.ts";
import { writeCanvasBlocks } from "./canvas-write.ts";
import { deliverPending } from "./deliver.ts";
import { createItems, ensureList } from "./list.ts";
import { deriveOutcome } from "./outcome.ts";

const running = new Set<number>();

/** Create step/delivery/item rows from the frozen draft (idempotent). */
export function seedPublishRows(ctx: Ctx, row: MeetingRow): void {
  const draft = parseDraft(row);
  const steps: StepName[] = ["lock", "canvas_write"];
  if (draft.actions.length) steps.push("list");
  if (ctx.cfg.grantCanvas) steps.push("canvas_access");
  if (ctx.cfg.grantList && draft.actions.length) steps.push("list_access");
  for (const s of steps) ctx.repo.ensureStep(row.id, s);
  for (const u of recipientIds(draft)) ctx.repo.ensureDelivery(row.id, "recipient", u);
  for (const a of draft.actions) {
    ctx.repo.ensureItem(row.id, a.key);
    if (a.ownerId) ctx.repo.ensureDelivery(row.id, "assignee", a.ownerId);
  }
}

async function runStep(ctx: Ctx, id: number, step: StepName, fn: () => Promise<void>): Promise<boolean> {
  if (ctx.repo.step(id, step)?.status === "ok") return true;
  try {
    await fn();
    ctx.repo.setStep(id, step, "ok");
    return true;
  } catch (e) {
    ctx.log.warn(`publish step ${step} failed`, { meetingId: id, error: errMsg(e) });
    ctx.repo.setStep(id, step, "failed", errMsg(e));
    return false;
  }
}

/**
 * Publish pipeline (§7). Every step skips if already ok, so it is safe to re-run on Retry and
 * on startup. Minutes content is read live from the canvas; card data from the frozen draft_json.
 */
export async function runPublish(ctx: Ctx, meetingId: number): Promise<void> {
  if (running.has(meetingId)) return;
  running.add(meetingId);
  try {
    await publishOnce(ctx, meetingId);
  } finally {
    running.delete(meetingId);
  }
}

async function publishOnce(ctx: Ctx, id: number): Promise<void> {
  let row = ctx.repo.get(id);
  if (!row || row.state !== "PUBLISHING" || !row.canvas_id) return;
  seedPublishRows(ctx, row);
  await refreshCard(ctx, id).catch((e) => ctx.log.warn("card refresh failed", errMsg(e)));
  const draft = parseDraft(row);
  const canvasId = row.canvas_id;
  const uploader = row.uploader_id;
  const channel = row.channel_id;
  const assignees = [...new Set(draft.actions.map((a) => a.ownerId).filter((u): u is string => !!u))];

  // 1. lock first: nothing is sent before the canvas is locked (D21, BR-12).
  const locked = await runStep(ctx, id, "lock", async () => {
    maybeFail("lock");
    await lockCanvas(ctx.client, canvasId, ctx.cfg.LOCK_MODE, uploader, channel);
  });
  // 2. Details + Actions blocks.
  const written =
    locked &&
    (await runStep(ctx, id, "canvas_write", async () => {
      maybeFail("canvas_write");
      await writeCanvasBlocks(ctx, ctx.repo.get(id)!);
    }));
  // 7a. conditional canvas grant (D34).
  const granted =
    written &&
    (!ctx.cfg.grantCanvas ||
      (await runStep(ctx, id, "canvas_access", async () => {
        maybeFail("canvas_access");
        await grantCanvasRead(ctx.client, canvasId, [...new Set([...recipientIds(draft), ...assignees])].filter((u) => u !== uploader));
      })));

  if (granted) {
    // 3. recipient DMs; title and permalink from a live files.info at send time.
    const info = await filesInfo(ctx.client, canvasId).catch(() => null);
    const title = info?.title ?? draft.meta.title ?? "Meeting minutes";
    const link = info?.permalink ?? row.canvas_url ?? "";
    await deliverPending(
      ctx,
      id,
      "recipient",
      () => `*${title}*${draft.meta.date ? ` (${draft.meta.date})` : ""}\nMinutes: ${link}`,
    );

    // 4–6. List, items, assignee DMs. BR-14 default: runs even if some recipient DMs failed.
    if (draft.actions.length) {
      const listOk = await runStep(ctx, id, "list", async () => ensureList(ctx, ctx.repo.get(id)!));
      if (listOk) {
        await createItems(ctx, id);
        const listAccessOk =
          !ctx.cfg.grantList ||
          (await runStep(ctx, id, "list_access", async () => {
            maybeFail("list_access");
            await setListAccess(ctx.client, ctx.repo.get(id)!.list_id!, "write", [uploader, ...assignees]);
          }));
        if (listAccessOk) {
          row = ctx.repo.get(id)!;
          const items = ctx.repo.items(id);
          const createdKeys = new Set(items.filter((i) => i.status === "created").map((i) => i.action_key));
          const mine = (u: string) => draft.actions.filter((a) => a.ownerId === u);
          const listUrl = row.list_url ?? "";
          await deliverPending(
            ctx,
            id,
            "assignee",
            (u) =>
              `You have actions from *${title}*\nMinutes: ${link}\nAction list: ${listUrl}\n` +
              mine(u)
                .map((a) => `• ${a.title} (due ${a.due ?? "—"})`)
                .join("\n"),
            // Hold an assignee DM until all their items exist (§7.6).
            (u) => mine(u).every((a) => createdKeys.has(a.key)),
          );
        }
      }
    }
  }

  // 8. outcome, derived.
  const o = deriveOutcome({
    steps: ctx.repo.steps(id),
    deliveries: ctx.repo.deliveries(id),
    items: ctx.repo.items(id),
    actionCount: draft.actions.length,
    grantCanvas: ctx.cfg.grantCanvas,
    grantList: ctx.cfg.grantList,
  });
  ctx.repo.transition(id, ["PUBLISHING"], o.state);
  ctx.repo.audit(id, null, "publish_run", { state: o.state, ...o });
  await refreshCard(ctx, id).catch((e) => ctx.log.warn("card refresh failed", errMsg(e)));
}

/** Retry button: allowed from the three incomplete states (§2). */
export async function retryPublish(ctx: Ctx, meetingId: number, actor: string): Promise<boolean> {
  if (!ctx.repo.transition(meetingId, RETRYABLE_PUBLISH_STATES, "PUBLISHING")) return false;
  ctx.repo.audit(meetingId, actor, "publish_retry");
  await runPublish(ctx, meetingId);
  return true;
}
