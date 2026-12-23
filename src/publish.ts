import { errMsg, maybeFail, type Ctx } from "./config.ts";
import { transition } from "./store.ts";
import type { Delivery, DeliveryKind, Item, Meeting, Step, StepName } from "./store.ts";
import { recipientIds, type DraftAction } from "./draft.ts";
import { HEADINGS, UNTITLED, renderActions, renderDetails } from "./canvas.ts";
import { esc, type Outcome } from "./card.ts";
import { clearStatus, refreshCard, setStatus, withStatus } from "./handlers.ts";
import {
  createList,
  createListItem,
  listColumnIds,
  fileInfo,
  listField,
  lockCanvas,
  readCanvas,
  renameCanvas,
  sendDm,
  setListAccess,
  upsertSection,
  type FieldValue,
  type ListColumn,
} from "./slack-api.ts";

// Publish pipeline (§7): lock → canvas write → recipient DMs → List → items → List access →
// assignee DMs.
// Every step, delivery and item is a record on the meeting that is skipped once done, so Retry
// just runs it again. Minutes content is read live from the canvas; card data comes from the
// draft, frozen since Confirm.

/** Derived from the step/delivery/item records after every run, never set by hand (§2). */
export function deriveOutcome(m: {
  steps: Pick<Step, "step" | "status">[];
  deliveries: Pick<Delivery, "kind" | "status">[];
  items: Pick<Item, "status">[];
  draft: { actions: unknown[] } | null;
}): Outcome {
  const { steps, deliveries, items } = m;
  const actionCount = m.draft?.actions.length ?? 0;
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
  // `list_access` exists only when some action has an owner (UAT-16: assignees must be able to edit).
  const accessOk = !steps.some((r) => r.step === "list_access") || ok("list_access");
  const assigned =
    ok("list") &&
    accessOk &&
    counts.itemsCreated === counts.itemsTotal &&
    counts.assigneesSent === counts.assigneesTotal;
  return { state: assigned ? "PUBLISHED_ASSIGNED" : "PUBLISHED_ASSIGNMENT_INCOMPLETE", ...counts };
}

export function listColumns(): ListColumn[] {
  return [
    { key: "action", name: "Công việc", type: "text", is_primary_column: true },
    { key: "assignee", name: "Người thực hiện", type: "user" },
    { key: "due", name: "Hạn", type: "date" },
    {
      key: "status",
      name: "Trạng thái",
      type: "select",
      options: {
        choices: [
          { value: "not_started", label: "Chưa thực hiện", color: "gray" },
          { value: "in_progress", label: "Đang thực hiện", color: "blue" },
          { value: "done", label: "Hoàn tất", color: "green" },
        ],
      },
    },
    { key: "minutes", name: "Biên bản", type: "link" },
    { key: "action_id", name: "Mã công việc", type: "text" },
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
  m: Meeting,
  step: StepName,
  fn: () => Promise<void>,
): Promise<boolean> {
  const s = m.steps.find((x) => x.step === step);
  if (!s) throw new Error(`meeting ${m.id} has no ${step} step`);
  if (s.status === "ok") return true;
  try {
    await fn();
    Object.assign(s, { status: "ok", error: null });
    return true;
  } catch (e) {
    ctx.log.warn(`publish step ${step} failed`, { meetingId: m.id, error: errMsg(e) });
    Object.assign(s, { status: "failed", error: errMsg(e) });
    return false;
  }
}

/** DMs every not-yet-sent delivery of `kind` for which `ready` holds (D26). */
async function deliver(
  ctx: Ctx,
  m: Meeting,
  kind: DeliveryKind,
  text: (userId: string) => string,
  ready = (_u: string) => true,
) {
  const todo = m.deliveries.filter(
    (d) => d.kind === kind && d.status !== "sent" && ready(d.user_id),
  );
  for (const [i, d] of todo.entries()) {
    await setStatus(
      ctx,
      m,
      kind === "recipient"
        ? `Publishing: sending DMs ${i + 1}/${todo.length}`
        : "Publishing: sending assignee DMs",
    );
    try {
      maybeFail(ctx, kind === "recipient" ? "dm" : "assignee", d.user_id);
      await sendDm(d.user_id, text(d.user_id), ctx);
      Object.assign(d, { status: "sent", error: null });
    } catch (e) {
      ctx.log.warn(`${kind} DM failed`, { meetingId: m.id, user: d.user_id, error: errMsg(e) });
      Object.assign(d, { status: "failed", error: errMsg(e) });
    }
  }
}

const running = new Set<number>();

export async function runPublish(ctx: Ctx, m: Meeting): Promise<void> {
  if (running.has(m.id)) return;
  running.add(m.id);
  try {
    await withStatus(ctx, m, "Publishing: locking canvas", () => publishOnce(ctx, m));
  } finally {
    running.delete(m.id);
    if (await clearStatus(ctx, m)) await refreshCard(ctx, m.id).catch(() => undefined);
  }
}

/** Creates the step, delivery and item records a publish needs; existing ones are kept. */
function seedPublish(m: Meeting, draft: NonNullable<Meeting["draft"]>): void {
  const assignees = new Set(draft.actions.flatMap((a) => (a.ownerId ? [a.ownerId] : [])));
  const steps: StepName[] = ["lock", "canvas_write"];
  if (draft.actions.length) steps.push("list");
  if (assignees.size) steps.push("list_access");
  for (const step of steps)
    if (!m.steps.some((s) => s.step === step))
      m.steps.push({ step, status: "pending", error: null });
  const want: [DeliveryKind, string][] = [
    ...recipientIds(draft).map((u): [DeliveryKind, string] => ["recipient", u]),
    ...[...assignees].map((u): [DeliveryKind, string] => ["assignee", u]),
  ];
  for (const [kind, user_id] of want)
    if (!m.deliveries.some((d) => d.kind === kind && d.user_id === user_id))
      m.deliveries.push({ kind, user_id, status: "pending", error: null });
  for (const a of draft.actions)
    if (!m.items.some((i) => i.action_key === a.key))
      m.items.push({ action_key: a.key, status: "pending", item_id: null, error: null });
}

async function publishOnce(ctx: Ctx, row: Meeting): Promise<void> {
  if (row.state !== "PUBLISHING" || !row.canvas_id || !row.draft) return;
  const id = row.id;
  const canvasId = row.canvas_id;
  const draft = row.draft;
  seedPublish(row, draft);
  await refreshCard(ctx, id).catch((e) => ctx.log.warn("card refresh failed", errMsg(e)));

  // Nothing is sent before the canvas is locked (D21, BR-12).
  const locked = await runStep(ctx, row, "lock", async () => {
    maybeFail(ctx, "lock");
    await lockCanvas(canvasId, row.uploader_id, ctx);
  });
  // Details at the start, Actions at the end; upsert so a retry does not duplicate them.
  const written =
    locked &&
    (await runStep(ctx, row, "canvas_write", async () => {
      await setStatus(ctx, row, "Publishing: writing canvas");
      maybeFail(ctx, "canvas_write");
      const live = await readCanvas(canvasId, ctx);
      await upsertSection(
        canvasId,
        HEADINGS.details,
        renderDetails(draft, row.confirmed_by, row.confirmed_at),
        "start",
        ctx,
      );
      await upsertSection(canvasId, HEADINGS.actions, renderActions(draft), "end", ctx);
      if (draft.meta.title && live.title !== draft.meta.title)
        await renameCanvas(canvasId, draft.meta.title, ctx);
    }));

  if (written) {
    const info = await fileInfo(canvasId, ctx, true).catch(() => null);
    const title = info?.title ?? draft.meta.title ?? UNTITLED;
    const link = info?.permalink ?? row.canvas_url ?? "";
    await deliver(
      ctx,
      row,
      "recipient",
      () => `*${esc(title)}*${draft.meta.date ? ` (${draft.meta.date})` : ""}\nMinutes: ${link}`,
    );

    // BR-14 default: the List is created even if some recipient DMs failed.
    const listed =
      draft.actions.length > 0 &&
      (await runStep(ctx, row, "list", async () => {
        if (row.list_id) return;
        await setStatus(ctx, row, "Publishing: creating List");
        maybeFail(ctx, "list");
        const name = [title, draft.meta.date].filter(Boolean).join(" · ");
        const { listId, response } = await createList(name, `Minutes: ${link}`, listColumns(), ctx);
        // Stored before any parsing, so a response-shape surprise cannot create a second List.
        row.list_id = listId;
        row.list_columns = listColumnIds(response);
        // Lists are files, so the permalink comes from files.info (unverified).
        row.list_url = await fileInfo(listId, ctx, true).then(
          (f) => f.permalink,
          () => null,
        );
      }));
    const listId = row.list_id;
    if (listed && listId) {
      const pendingItems = row.items.filter((i) => i.status !== "created");
      for (const [k, it] of pendingItems.entries()) {
        const a = draft.actions.find((x) => x.key === it.action_key);
        if (!a) continue;
        await setStatus(ctx, row, `Publishing: creating items ${k + 1}/${pendingItems.length}`);
        const ref = `M${id}-${a.key}`;
        try {
          maybeFail(ctx, "item", a.key);
          it.item_id = await createListItem(
            listId,
            itemFields(row.list_columns, ref, a, link),
            ctx,
          );
          Object.assign(it, { status: "created", error: null });
        } catch (e) {
          ctx.log.warn("list item failed", { meetingId: id, key: a.key, error: errMsg(e) });
          Object.assign(it, { status: "failed", error: errMsg(e) });
        }
      }
      const created = new Set(
        row.items.filter((i) => i.status === "created").map((i) => i.action_key),
      );
      // D34: write for the assignees only; their DMs wait for it (the DM asks them to edit).
      const assignees = [...new Set(draft.actions.flatMap((a) => (a.ownerId ? [a.ownerId] : [])))];
      const access =
        assignees.length === 0 ||
        (await runStep(ctx, row, "list_access", async () => {
          await setStatus(ctx, row, "Publishing: granting List access");
          maybeFail(ctx, "list_access");
          await setListAccess(listId, assignees, ctx);
        }));
      const mine = (u: string) => draft.actions.filter((a) => a.ownerId === u);
      await deliver(
        ctx,
        row,
        "assignee",
        (u) =>
          `You have actions from *${esc(title)}*\nMinutes: ${link}\nAction list: ${row.list_url ?? ""}\n` +
          mine(u)
            .map((a) => `• ${esc(a.title)} (due ${a.due ?? "—"})`)
            .join("\n"),
        // Hold an assignee's DM until List access is granted and all their items exist (§7.6).
        (u) => access && mine(u).every((a) => created.has(a.key)),
      );
    }
  }

  const o = deriveOutcome(row);
  transition(row, ["PUBLISHING"], o.state);
  ctx.log.info("publish run", { meetingId: id, ...o });
  await clearStatus(ctx, row);
  await refreshCard(ctx, id).catch((e) => ctx.log.warn("card refresh failed", errMsg(e)));
}

/** Retry button: allowed from the three incomplete states (§2). */
export async function retryPublish(ctx: Ctx, m: Meeting): Promise<boolean> {
  const from: Meeting["state"][] = [
    "PUBLISH_FAILED",
    "PUBLISH_INCOMPLETE",
    "PUBLISHED_ASSIGNMENT_INCOMPLETE",
  ];
  if (!transition(m, from, "PUBLISHING")) return false;
  await runPublish(ctx, m);
  return true;
}
