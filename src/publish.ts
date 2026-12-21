import { errMsg, maybeFail, type Ctx } from "./config.ts";
import * as db from "./db.ts";
import type { DeliveryKind, DeliveryRow, ItemRow, StepName, StepRow } from "./db.ts";
import { recipientIds, type DraftAction, type Lang } from "./draft.ts";
import { HEADINGS, renderActions, renderDetails } from "./canvas.ts";
import type { Outcome } from "./card.ts";
import { refreshCard } from "./handlers.ts";
import {
  createList,
  createListItem,
  fileInfo,
  findListItem,
  listField,
  lockCanvas,
  readCanvas,
  renameCanvas,
  sendDm,
  upsertSection,
  type FieldValue,
  type ListColumn,
} from "./slack-api.ts";

// Publish pipeline (§7): lock → canvas write → recipient DMs → List → items → assignee DMs.
// Every step and delivery is a DB row that is skipped once done, so Retry and startup resume
// just run it again. Minutes content is read live from the canvas; card data comes from the
// frozen draft_json.

/** Derived from the step/delivery/item rows after every run, never set by hand (§2). */
export function deriveOutcome(
  steps: Pick<StepRow, "step" | "status">[],
  deliveries: Pick<DeliveryRow, "kind" | "status">[],
  items: Pick<ItemRow, "status">[],
  actionCount: number,
): Outcome {
  const ok = (s: StepName) => steps.some((r) => r.step === s && r.status === "ok");
  const rec = deliveries.filter((d) => d.kind === "recipient");
  const asg = deliveries.filter((d) => d.kind === "assignee");
  const counts = {
    recipientsSent: rec.filter((d) => d.status === "sent").length,
    recipientsTotal: rec.length,
    itemsCreated: items.filter((x) => x.status === "created").length,
    itemsTotal: actionCount,
    assigneesSent: asg.filter((d) => d.status === "sent").length,
    assigneesTotal: asg.length,
  };
  if (!ok("lock") || !ok("canvas_write")) return { state: "PUBLISH_FAILED", ...counts };
  if (counts.recipientsSent < counts.recipientsTotal)
    return { state: "PUBLISH_INCOMPLETE", ...counts };
  if (actionCount === 0) return { state: "PUBLISHED", ...counts };
  const assigned =
    ok("list") &&
    counts.itemsCreated === counts.itemsTotal &&
    counts.assigneesSent === counts.assigneesTotal;
  return { state: assigned ? "PUBLISHED_ASSIGNED" : "PUBLISHED_ASSIGNMENT_INCOMPLETE", ...counts };
}

const STATUS_LABELS: Record<Lang, [string, string, string]> = {
  en: ["Not started", "In progress", "Done"],
  vi: ["Chưa thực hiện", "Đang thực hiện", "Hoàn tất"],
};

const COLUMN_NAMES: Record<Lang, string[]> = {
  en: ["Action", "Assignee", "Due date", "Status", "Minutes", "Action ID"],
  vi: ["Công việc", "Người thực hiện", "Hạn", "Trạng thái", "Biên bản", "Mã công việc"],
};

export function listColumns(lang: Lang): ListColumn[] {
  const [action, assignee, due, status, minutes, actionId] = COLUMN_NAMES[lang] as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const [s1, s2, s3] = STATUS_LABELS[lang];
  return [
    { key: "action", name: action, type: "text", is_primary_column: true },
    { key: "assignee", name: assignee, type: "user" },
    { key: "due", name: due, type: "date" },
    {
      key: "status",
      name: status,
      type: "select",
      options: {
        choices: [
          { value: "not_started", label: s1, color: "gray" },
          { value: "in_progress", label: s2, color: "blue" },
          { value: "done", label: s3, color: "green" },
        ],
      },
    },
    { key: "minutes", name: minutes, type: "link" },
    { key: "action_id", name: actionId, type: "text" },
  ];
}

function itemFields(
  columnIds: Record<string, string>,
  ref: string,
  a: DraftAction,
  canvasUrl: string,
) {
  const values: [string, FieldValue | null][] = [
    ["action", { text: a.title }],
    ["assignee", a.ownerId ? { user: a.ownerId } : null],
    ["due", a.due ? { date: a.due } : null],
    ["status", { select: "not_started" }],
    ["minutes", { link: canvasUrl }],
    ["action_id", { text: ref }],
  ];
  return values.flatMap(([k, v]) => {
    const col = columnIds[k];
    return v && col ? [listField(col, v)] : [];
  });
}

async function runStep(
  ctx: Ctx,
  id: number,
  step: StepName,
  fn: () => Promise<void>,
): Promise<boolean> {
  if (db.steps(ctx.db, id).some((s) => s.step === step && s.status === "ok")) return true;
  try {
    await fn();
    db.setStep(ctx.db, id, step, "ok");
    return true;
  } catch (e) {
    ctx.log.warn(`publish step ${step} failed`, { meetingId: id, error: errMsg(e) });
    db.setStep(ctx.db, id, step, "failed", errMsg(e));
    return false;
  }
}

/** DMs every not-yet-sent delivery of `kind` for which `ready` holds (D26). */
async function deliver(
  ctx: Ctx,
  id: number,
  kind: DeliveryKind,
  text: (userId: string) => string,
  ready = (_u: string) => true,
) {
  for (const d of db.deliveries(ctx.db, id, kind)) {
    if (d.status === "sent" || !ready(d.user_id)) continue;
    try {
      maybeFail(ctx, kind === "recipient" ? "dm" : "assignee", d.user_id);
      db.setDelivery(
        ctx.db,
        id,
        kind,
        d.user_id,
        "sent",
        null,
        await sendDm(d.user_id, text(d.user_id), ctx),
      );
    } catch (e) {
      ctx.log.warn(`${kind} DM failed`, { meetingId: id, user: d.user_id, error: errMsg(e) });
      db.setDelivery(ctx.db, id, kind, d.user_id, "failed", errMsg(e));
    }
  }
}

const running = new Set<number>();

export async function runPublish(ctx: Ctx, id: number): Promise<void> {
  if (running.has(id)) return;
  running.add(id);
  try {
    await publishOnce(ctx, id);
  } finally {
    running.delete(id);
  }
}

async function publishOnce(ctx: Ctx, id: number): Promise<void> {
  const row = db.getMeeting(ctx.db, id);
  if (!row || row.state !== "PUBLISHING" || !row.canvas_id) return;
  const canvasId = row.canvas_id;
  const draft = db.parseDraft(row);
  const lang = draft.meta.language;
  const assignees = [...new Set(draft.actions.flatMap((a) => (a.ownerId ? [a.ownerId] : [])))];
  db.seedPublish(
    ctx.db,
    id,
    draft.actions.length ? ["lock", "canvas_write", "list"] : ["lock", "canvas_write"],
    [
      ...recipientIds(draft).map((u): [DeliveryKind, string] => ["recipient", u]),
      ...assignees.map((u): [DeliveryKind, string] => ["assignee", u]),
    ],
    draft.actions.map((a) => a.key),
  );
  await refreshCard(ctx, id).catch((e) => ctx.log.warn("card refresh failed", errMsg(e)));

  // Nothing is sent before the canvas is locked (D21, BR-12).
  const locked = await runStep(ctx, id, "lock", async () => {
    maybeFail(ctx, "lock");
    await lockCanvas(canvasId, row.uploader_id, ctx);
  });
  // Details at the start, Actions at the end; upsert so a retry does not duplicate them.
  const written =
    locked &&
    (await runStep(ctx, id, "canvas_write", async () => {
      maybeFail(ctx, "canvas_write");
      const live = await readCanvas(canvasId, ctx);
      await upsertSection(
        canvasId,
        HEADINGS[lang].details,
        renderDetails(draft, row.confirmed_by, row.confirmed_at),
        "start",
        ctx,
      );
      await upsertSection(canvasId, HEADINGS[lang].actions, renderActions(draft), "end", ctx);
      if (draft.meta.title && live.title !== draft.meta.title)
        await renameCanvas(canvasId, draft.meta.title, ctx);
    }));

  if (written) {
    const info = await fileInfo(canvasId, ctx).catch(() => null);
    const title = info?.title ?? draft.meta.title ?? "Meeting minutes";
    const link = info?.permalink ?? row.canvas_url ?? "";
    await deliver(
      ctx,
      id,
      "recipient",
      () => `*${title}*${draft.meta.date ? ` (${draft.meta.date})` : ""}\nMinutes: ${link}`,
    );

    // BR-14 default: the List is created even if some recipient DMs failed.
    const listed =
      draft.actions.length > 0 &&
      (await runStep(ctx, id, "list", async () => {
        if (db.getMeeting(ctx.db, id)!.list_id) return;
        maybeFail(ctx, "list");
        const name = [title, draft.meta.date].filter(Boolean).join(" · ");
        const { listId, columnIds } = await createList(
          name,
          `Minutes: ${link}`,
          listColumns(lang),
          ctx,
        );
        // Lists are files, so the permalink comes from files.info (unverified).
        const listUrl = await fileInfo(listId, ctx).then(
          (f) => f.permalink,
          () => null,
        );
        db.updateMeeting(ctx.db, id, {
          list_id: listId,
          list_url: listUrl,
          list_columns_json: JSON.stringify(columnIds),
        });
      }));
    if (listed) {
      const listRow = db.getMeeting(ctx.db, id)!;
      const columnIds = JSON.parse(listRow.list_columns_json ?? "{}") as Record<string, string>;
      for (const it of db.items(ctx.db, id)) {
        const a = draft.actions.find((x) => x.key === it.action_key);
        if (it.status === "created" || !a) continue;
        const ref = `M${id}-${a.key}`;
        try {
          // "creating" means a crash mid-call: look the item up by its Action ID before creating again (BR-17).
          const found =
            it.status === "creating" ? await findListItem(listRow.list_id!, ref, ctx) : null;
          if (!found) {
            db.setItem(ctx.db, id, a.key, "creating");
            maybeFail(ctx, "item", a.key);
          }
          const itemId =
            found ??
            (await createListItem(listRow.list_id!, itemFields(columnIds, ref, a, link), ctx));
          db.setItem(ctx.db, id, a.key, "created", itemId);
        } catch (e) {
          ctx.log.warn("list item failed", { meetingId: id, key: a.key, error: errMsg(e) });
          db.setItem(ctx.db, id, a.key, "failed", null, errMsg(e));
        }
      }
      const created = new Set(
        db
          .items(ctx.db, id)
          .filter((i) => i.status === "created")
          .map((i) => i.action_key),
      );
      const mine = (u: string) => draft.actions.filter((a) => a.ownerId === u);
      await deliver(
        ctx,
        id,
        "assignee",
        (u) =>
          `You have actions from *${title}*\nMinutes: ${link}\nAction list: ${listRow.list_url ?? ""}\n` +
          mine(u)
            .map((a) => `• ${a.title} (due ${a.due ?? "—"})`)
            .join("\n"),
        // Hold an assignee's DM until all their items exist (§7.6).
        (u) => mine(u).every((a) => created.has(a.key)),
      );
    }
  }

  const o = deriveOutcome(
    db.steps(ctx.db, id),
    db.deliveries(ctx.db, id),
    db.items(ctx.db, id),
    draft.actions.length,
  );
  db.transition(ctx.db, id, ["PUBLISHING"], o.state);
  db.audit(ctx.db, id, null, "publish_run", o);
  await refreshCard(ctx, id).catch((e) => ctx.log.warn("card refresh failed", errMsg(e)));
}

/** Retry button: allowed from the three incomplete states (§2). */
export async function retryPublish(ctx: Ctx, id: number, actor: string): Promise<boolean> {
  if (
    !db.transition(
      ctx.db,
      id,
      ["PUBLISH_FAILED", "PUBLISH_INCOMPLETE", "PUBLISHED_ASSIGNMENT_INCOMPLETE"],
      "PUBLISHING",
    )
  )
    return false;
  db.audit(ctx.db, id, actor, "publish_retry");
  await runPublish(ctx, id);
  return true;
}
