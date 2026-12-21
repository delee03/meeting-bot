import type { Ctx } from "../../context.ts";
import { errMsg } from "../../context.ts";
import { parseDraft, parsePending, type MeetingRow } from "../../db/repo.ts";
import { mapPerson, type Draft } from "../../draft/model.ts";
import { HEADINGS, renderSection } from "../../draft/render-canvas.ts";
import { validateDraft } from "../../draft/validate.ts";
import { narrativeOf } from "../../canvas/parse.ts";
import { readCanvas } from "../../canvas/readback.ts";
import { replaceSection } from "../../canvas/sections.ts";
import { applyOps, sectionHash } from "../../edit/apply.ts";
import { deleteCanvas } from "../../slack/api/canvases.ts";
import { runPublish, retryPublish } from "../../publish/pipeline.ts";
import { toBlocks } from "../ui/blocks.ts";
import { A, parseAid } from "../ui/card.ts";
import { previewStatus } from "../ui/preview.ts";
import { refreshCard } from "../post.ts";
import { runDraft } from "./upload.ts";
import { showChanges } from "./views.ts";

export interface ActionPayload {
  actionId: string;
  userId: string;
  value?: string;
  selectedUser?: string | null;
  selectedUsers?: string[];
  selectedDate?: string | null;
  triggerId?: string;
  channelId?: string;
  messageTs?: string;
}

async function ephemeral(ctx: Ctx, row: MeetingRow, userId: string, text: string) {
  await ctx.client.chat.postEphemeral({ channel: row.channel_id, user: userId, thread_ts: row.thread_ts, text }).catch(() => undefined);
}

/** Picker/Delete edit by key; guarded by state='DRAFT'. */
async function editDraft(ctx: Ctx, row: MeetingRow, userId: string, fn: (d: Draft) => Draft): Promise<void> {
  if (ctx.repo.writeDraft(row.id, fn(parseDraft(row))) === null) {
    await ephemeral(ctx, row, userId, "This draft is closed.");
  }
  await refreshCard(ctx, row.id);
}

/** Block action dispatcher. Every handler checks the uploader (D11, UAT-09). */
export async function handleAction(ctx: Ctx, p: ActionPayload): Promise<void> {
  const parsed = parseAid(p.actionId);
  if (!parsed) return;
  const row = ctx.repo.get(parsed.meetingId);
  if (!row) return;
  if (row.uploader_id !== p.userId) {
    await ephemeral(ctx, row, p.userId, "Only the person who uploaded the transcript can change these minutes.");
    return;
  }
  const key = parsed.key;
  try {
    switch (parsed.prefix) {
      case A.owner:
        return editDraft(ctx, row, p.userId, (d) => ({
          ...d,
          actions: d.actions.map((a) => (a.key === key ? { ...a, ownerId: p.selectedUser ?? null } : a)),
        }));
      case A.due:
        return editDraft(ctx, row, p.userId, (d) => ({
          ...d,
          actions: d.actions.map((a) => (a.key === key ? { ...a, due: p.selectedDate ?? null, dueHint: p.selectedDate ? null : a.dueHint } : a)),
        }));
      case A.del:
        return editDraft(ctx, row, p.userId, (d) => ({ ...d, actions: d.actions.filter((a) => a.key !== key) }));
      case A.person:
        return editDraft(ctx, row, p.userId, (d) => mapPerson(d, key!, p.selectedUser ?? null));
      case A.extra:
        return editDraft(ctx, row, p.userId, (d) => ({ ...d, extraRecipients: [...new Set(p.selectedUsers ?? [])] }));
      case A.confirm:
        return confirm(ctx, row, p);
      case A.cancel:
        return cancel(ctx, row, p.userId);
      case A.changes:
        if (p.triggerId) await showChanges(ctx, row, p.triggerId);
        return;
      case A.apply:
        return applyEdit(ctx, row, p);
      case A.discard:
        return discardEdit(ctx, row);
      case A.retry:
        if (!(await retryPublish(ctx, row.id, p.userId))) await ephemeral(ctx, row, p.userId, "Nothing to retry.");
        return;
      case A.retryDraft:
        return runDraft(ctx, row.id);
    }
  } catch (e) {
    ctx.log.error("action failed", { action: parsed.prefix, meetingId: row.id, error: errMsg(e) });
    await ephemeral(ctx, row, p.userId, `Something went wrong: ${errMsg(e)}`);
  }
}

async function confirm(ctx: Ctx, row: MeetingRow, p: ActionPayload): Promise<void> {
  const version = Number((p.value ?? "").split(":")[1]);
  if (row.state !== "DRAFT") return ephemeral(ctx, row, p.userId, "This draft is closed.");
  const v = validateDraft(parseDraft(row), { pendingEdit: row.pending_edit_json !== null });
  if (!v.ok) return ephemeral(ctx, row, p.userId, `Cannot confirm: ${v.problems.join("; ")}`);
  // Guarded DRAFT→PUBLISHING with version and no pending edit: double-click and stale-card safe.
  if (!ctx.repo.confirm(row.id, version, p.userId)) {
    const now = ctx.repo.get(row.id)!;
    if (now.state === "DRAFT") await ephemeral(ctx, row, p.userId, "The draft changed. Check the updated card and confirm again.");
    return;
  }
  await runPublish(ctx, row.id);
}

async function cancel(ctx: Ctx, row: MeetingRow, userId: string): Promise<void> {
  if (!ctx.repo.transition(row.id, ["DRAFT", "DRAFT_FAILED"], "CANCELLED")) {
    return ephemeral(ctx, row, userId, "This draft is closed.");
  }
  ctx.repo.audit(row.id, userId, "cancelled");
  if (row.canvas_id) {
    try {
      await deleteCanvas(ctx.client, row.canvas_id); // D31, UAT-08
      ctx.repo.audit(row.id, null, "canvas_deleted", { canvas_id: row.canvas_id });
    } catch (e) {
      ctx.log.warn("canvas delete failed", { meetingId: row.id, error: errMsg(e) });
    }
  }
  if (row.pending_edit_ts) {
    await ctx.client.chat.update({ channel: row.channel_id, ts: row.pending_edit_ts, text: "Edit discarded", blocks: toBlocks(previewStatus("Discarded")) }).catch(() => undefined);
    ctx.repo.setPendingEdit(row.id, null, null);
  }
  await refreshCard(ctx, row.id);
}

async function applyEdit(ctx: Ctx, row: MeetingRow, p: ActionPayload): Promise<void> {
  const pending = parsePending(row);
  const base = Number((p.value ?? "").split(":")[1]);
  const previewTs = p.messageTs ?? row.pending_edit_ts;
  const refuse = async (note: string) => {
    if (previewTs) await ctx.client.chat.update({ channel: row.channel_id, ts: previewTs, text: "Edit refused", blocks: toBlocks(previewStatus("Refused", note)) }).catch(() => undefined);
    ctx.repo.setPendingEdit(row.id, null, null);
    await refreshCard(ctx, row.id);
  };
  if (row.state !== "DRAFT") return ephemeral(ctx, row, p.userId, "This draft is closed.");
  if (!pending || pending.baseDraftVersion !== base || row.pending_edit_ts !== previewTs) {
    return ephemeral(ctx, row, p.userId, "This edit is no longer pending.");
  }
  if (row.draft_version !== pending.baseDraftVersion) return refuse("the draft changed, reply again");

  const draft = parseDraft(row);
  const lang = draft.meta.language;
  const { draft: next, sections } = applyOps(draft, pending.ops);
  if (sections.length) {
    const live = await readCanvas(ctx.client, ctx.cfg.SLACK_BOT_TOKEN, row.canvas_id!);
    const now = narrativeOf(live.parsed);
    for (const s of sections) {
      if (pending.sectionHashes[s.section] !== sectionHash(now[s.section])) return refuse("the canvas changed, reply again");
    }
  }
  // Card data first (guarded by version), then canvas sections.
  if (ctx.repo.writeDraft(row.id, next, pending.baseDraftVersion) === null) return refuse("the draft changed, reply again");
  for (const s of sections) {
    await replaceSection(ctx.client, row.canvas_id!, HEADINGS[lang][s.section], renderSection(lang, s.section, s.markdown));
  }
  ctx.repo.update(row.id, { last_edit_summary: pending.summary });
  ctx.repo.setPendingEdit(row.id, null, null);
  ctx.repo.audit(row.id, p.userId, "edit_applied", { ops: pending.ops.map((o) => o.type), base: pending.baseDraftVersion });
  if (previewTs) await ctx.client.chat.update({ channel: row.channel_id, ts: previewTs, text: "Edit applied", blocks: toBlocks(previewStatus("Applied")) });
  await refreshCard(ctx, row.id);
}

async function discardEdit(ctx: Ctx, row: MeetingRow): Promise<void> {
  if (row.pending_edit_ts) {
    await ctx.client.chat.update({ channel: row.channel_id, ts: row.pending_edit_ts, text: "Edit discarded", blocks: toBlocks(previewStatus("Discarded")) }).catch(() => undefined);
  }
  ctx.repo.setPendingEdit(row.id, null, null);
  await refreshCard(ctx, row.id);
}
