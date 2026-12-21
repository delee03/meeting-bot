import { errMsg, type Ctx } from "./config.ts";
import * as db from "./db.ts";
import type { MeetingRow } from "./db.ts";
import { mapPerson, normaliseDraft, validateDraft, type Draft } from "./draft.ts";
import {
  HEADINGS,
  canvasToText,
  narrativeOf,
  renderNarrative,
  renderSection,
  untitled,
} from "./canvas.ts";
import {
  applyOps,
  planEdit,
  sectionHash,
  type NarrativeSection,
  type PendingEdit,
} from "./edit.ts";
import { detectType, extractText, isTooShort } from "./extract.ts";
import { draftMinutes } from "./llm.ts";
import {
  A,
  cardText,
  changesModal,
  continuedBlocks,
  modal,
  parseAid,
  previewStatus,
  renderCard,
  renderPreview,
} from "./card.ts";
import { deriveOutcome, retryPublish, runPublish } from "./publish.ts";
import {
  createCanvas,
  deleteCanvas,
  downloadFile,
  fileInfo,
  getPermalink,
  openView,
  postEphemeral,
  postInThread,
  readCanvas,
  updateMessage,
  updateView,
  upsertSection,
} from "./slack-api.ts";

const reply = (ctx: Ctx, row: Pick<MeetingRow, "channel_id" | "thread_ts">, text: string) =>
  postInThread(row.channel_id, row.thread_ts, text, ctx);

const ephemeral = (ctx: Ctx, row: MeetingRow, userId: string, text: string) =>
  postEphemeral(row.channel_id, userId, row.thread_ts, text, ctx).catch(() => undefined);

/** Replace a preview message with its final status; the preview may already be gone. */
const closePreview = (
  ctx: Ctx,
  row: MeetingRow,
  ts: string | null,
  status: Parameters<typeof previewStatus>[0],
  note = "",
) =>
  ts
    ? updateMessage(
        row.channel_id,
        ts,
        `Edit ${status.toLowerCase()}`,
        ctx,
        previewStatus(status, note),
      ).catch(() => undefined)
    : undefined;

/** Re-render the card in place; posts extra messages when it grows, blanks surplus ones. */
export async function refreshCard(ctx: Ctx, id: number): Promise<void> {
  const row = db.getMeeting(ctx.db, id);
  if (!row) return;
  const draft = row.draft_json ? db.parseDraft(row) : null;
  const pv =
    draft && row.confirmed_at
      ? {
          outcome: deriveOutcome(
            db.steps(ctx.db, id),
            db.deliveries(ctx.db, id),
            db.items(ctx.db, id),
            draft.actions.length,
          ),
          steps: db.steps(ctx.db, id),
          deliveries: db.deliveries(ctx.db, id),
          items: db.items(ctx.db, id),
        }
      : undefined;
  const messages = renderCard(row, draft, pv);
  const text = cardText(row, draft);
  const old = row.card_ts_json ? (JSON.parse(row.card_ts_json) as string[]) : [];
  const next: string[] = [];
  for (let i = 0; i < Math.max(messages.length, old.length); i++) {
    const blocks = messages[i];
    const ts = old[i];
    if (ts)
      await updateMessage(
        row.channel_id,
        ts,
        blocks ? text : "(card continued above)",
        ctx,
        blocks ?? continuedBlocks(),
      );
    next.push(ts ?? (await postInThread(row.channel_id, row.thread_ts, text, ctx, blocks)));
  }
  db.updateMeeting(ctx.db, id, { card_ts_json: JSON.stringify(next) });
}

// ---- upload and drafting (§8) -----------------------------------------------------------

interface UploadEvent {
  channel: string;
  user: string;
  ts: string;
  files: { id: string; name?: string; filetype?: string }[];
  retryNum?: number;
}

/** Ack fast; drafting runs un-awaited. */
export async function handleUpload(ctx: Ctx, ev: UploadEvent): Promise<void> {
  const file = ev.files.find((f) => detectType(f.name ?? null, f.filetype ?? null)) ?? ev.files[0];
  if (!file) return;
  const thread = { channel_id: ev.channel, thread_ts: ev.ts };
  const id = db.insertMeeting(ctx.db, {
    file_id: file.id,
    file_name: file.name ?? null,
    uploader_id: ev.user,
    ...thread,
  });
  if (id === null) {
    if (ev.retryNum) return; // Slack redelivery of the same event: stay silent.
    const prev = db.getByFileId(ctx.db, file.id);
    const link = prev
      ? await getPermalink(prev.channel_id, prev.thread_ts, ctx).catch(() => null)
      : null;
    await reply(ctx, thread, `Already processed${link ? `, see ${link}` : ""}.`);
    return;
  }
  db.audit(ctx.db, id, ev.user, "received", { file_id: file.id });
  const extra =
    ev.files.length > 1
      ? " Only the first supported file is used; upload one transcript per message."
      : "";
  await reply(ctx, thread, `Received *${file.name ?? file.id}*. Drafting minutes…${extra}`);
  void runDraft(ctx, id);
}

/** RECEIVED/DRAFT_FAILED → EXTRACTING → DRAFTING → DRAFT (§2). */
async function runDraft(ctx: Ctx, id: number): Promise<void> {
  if (!db.transition(ctx.db, id, ["RECEIVED", "DRAFT_FAILED"], "EXTRACTING")) return;
  const row = db.getMeeting(ctx.db, id)!;
  const reject = async (message: string) => {
    db.transition(ctx.db, id, ["EXTRACTING"], "REJECTED", message);
    db.audit(ctx.db, id, null, "rejected");
    await refreshCard(ctx, id);
  };
  try {
    // Always files.info first: event file objects may be partial.
    const info = await fileInfo(row.file_id, ctx);
    const name = info.name ?? row.file_name ?? row.file_id;
    db.updateMeeting(ctx.db, id, { file_name: name });
    const type = detectType(name, info.filetype);
    if (!type)
      return reject(`Unsupported file type for *${name}*. Upload a .txt, .md or .docx transcript.`);
    if (!info.url) throw new Error("file has no download URL");
    const text = await extractText(type, await downloadFile(info.url, ctx));
    if (isTooShort(text)) return reject(`*${name}* has too little text to draft minutes from.`);

    db.transition(ctx.db, id, ["EXTRACTING"], "DRAFTING");
    const out = await draftMinutes(ctx.cfg, name, text);
    const { draft, narrative } = normaliseDraft(out);
    db.saveFirstDraft(ctx.db, id, JSON.stringify(out), draft);

    // Reuse a canvas from an earlier failed attempt so a retry never creates a second one.
    let canvasId = db.getMeeting(ctx.db, id)!.canvas_id;
    if (!canvasId) {
      const lang = draft.meta.language;
      canvasId = await createCanvas(
        draft.meta.title ?? untitled(lang),
        renderNarrative(narrative, lang),
        ctx,
      );
      db.updateMeeting(ctx.db, id, { canvas_id: canvasId });
      db.audit(ctx.db, id, null, "canvas_created", { canvas_id: canvasId });
    }
    const url = (await fileInfo(canvasId, ctx)).permalink;
    if (!url) throw new Error("canvas has no permalink");
    // The baseline for Show changes is what the canvas returns, not what was sent.
    const baseline = canvasToText((await readCanvas(canvasId, ctx)).raw);
    db.updateMeeting(ctx.db, id, { canvas_url: url, ai_canvas_text: baseline });

    if (!db.transition(ctx.db, id, ["DRAFTING"], "DRAFT")) return;
    await reply(
      ctx,
      row,
      `Draft minutes: ${url}\nEdit summary, decisions and open issues there. Change actions and recipients on the card, or reply in this thread with what to change.`,
    );
    await refreshCard(ctx, id);
  } catch (e) {
    ctx.log.error("drafting failed", { meetingId: id, error: errMsg(e) });
    db.transition(ctx.db, id, ["EXTRACTING", "DRAFTING"], "DRAFT_FAILED", errMsg(e));
    await refreshCard(ctx, id).catch(() => undefined);
  }
}

// ---- thread-reply edit (§6.3, D28, D29) -------------------------------------------------

interface ReplyEvent {
  channel: string;
  user: string;
  ts: string;
  thread_ts: string;
  text: string;
  hasFiles: boolean;
}

export async function handleThreadReply(ctx: Ctx, ev: ReplyEvent): Promise<void> {
  const row = db.getByThread(ctx.db, ev.channel, ev.thread_ts);
  if (!row || row.uploader_id !== ev.user || !db.acceptReply(ctx.db, row.id, ev.ts)) return;
  if (ev.hasFiles)
    return void (await reply(
      ctx,
      row,
      "Upload new transcripts as a new message, not in a thread.",
    ));
  if (row.state !== "DRAFT")
    return void (await reply(ctx, row, "Edits are closed (published or cancelled)."));
  if (!db.claimEdit(ctx.db, row.id))
    return void (await reply(ctx, row, "Still working on your previous edit."));
  try {
    const draft = db.parseDraft(row);
    const narrative = narrativeOf((await readCanvas(row.canvas_id!, ctx)).raw);
    const edit = await planEdit(ctx.cfg, draft, narrative, ev.text);
    const sectionHashes: Partial<Record<NarrativeSection, string>> = {};
    for (const op of edit.ops)
      if (op.type === "section.replace")
        sectionHashes[op.section] = sectionHash(narrative[op.section]);

    const fresh = db.getMeeting(ctx.db, row.id)!;
    if (fresh.state !== "DRAFT") return;
    // A newer reply replaces the pending edit.
    await closePreview(ctx, row, fresh.pending_edit_ts, "Superseded");
    const pending: PendingEdit = { ...edit, baseDraftVersion: fresh.draft_version, sectionHashes };
    const ts = await postInThread(
      row.channel_id,
      row.thread_ts,
      `Proposed edit: ${edit.summary}`,
      ctx,
      renderPreview(row.id, fresh.draft_version, draft, edit, narrative),
    );
    db.setPendingEdit(
      ctx.db,
      row.id,
      edit.ops.length ? pending : null,
      edit.ops.length ? ts : null,
    );
    db.audit(ctx.db, row.id, row.uploader_id, "edit_proposed", {
      ops: edit.ops.map((o) => o.type),
      base: fresh.draft_version,
    });
    await refreshCard(ctx, row.id);
  } catch (e) {
    ctx.log.error("edit failed", { meetingId: row.id, error: errMsg(e) });
    await reply(ctx, row, `Could not process that edit: ${errMsg(e)}`);
  } finally {
    db.releaseEdit(ctx.db, row.id);
  }
}

// ---- block actions ----------------------------------------------------------------------

interface ActionPayload {
  actionId: string;
  userId: string;
  value?: string;
  selectedUser?: string | null;
  selectedUsers?: string[];
  selectedDate?: string | null;
  triggerId?: string;
  messageTs?: string;
}

/** Card/picker edit; writeDraft refuses unless the meeting is still in DRAFT. */
async function editDraft(
  ctx: Ctx,
  row: MeetingRow,
  userId: string,
  fn: (d: Draft) => Draft,
): Promise<void> {
  if (db.writeDraft(ctx.db, row.id, fn(db.parseDraft(row))) === null)
    await ephemeral(ctx, row, userId, "This draft is closed.");
  await refreshCard(ctx, row.id);
}

const mapAction = (
  d: Draft,
  key: string | null,
  fn: (a: Draft["actions"][number]) => Draft["actions"][number],
): Draft => ({
  ...d,
  actions: d.actions.map((a) => (a.key === key ? fn(a) : a)),
});

/** Every action is limited to the uploader (D11, UAT-09). */
export async function handleAction(ctx: Ctx, p: ActionPayload): Promise<void> {
  const parsed = parseAid(p.actionId);
  const row = parsed && db.getMeeting(ctx.db, parsed.meetingId);
  if (!parsed || !row) return;
  if (row.uploader_id !== p.userId) {
    return void (await ephemeral(
      ctx,
      row,
      p.userId,
      "Only the person who uploaded the transcript can change these minutes.",
    ));
  }
  const key = parsed.key;
  try {
    switch (parsed.prefix) {
      case A.owner:
        return await editDraft(ctx, row, p.userId, (d) =>
          mapAction(d, key, (a) => ({ ...a, ownerId: p.selectedUser ?? null })),
        );
      case A.due:
        return await editDraft(ctx, row, p.userId, (d) =>
          mapAction(d, key, (a) => ({
            ...a,
            due: p.selectedDate ?? null,
            dueHint: p.selectedDate ? null : a.dueHint,
          })),
        );
      case A.del:
        return await editDraft(ctx, row, p.userId, (d) => ({
          ...d,
          actions: d.actions.filter((a) => a.key !== key),
        }));
      case A.person:
        return await editDraft(ctx, row, p.userId, (d) =>
          mapPerson(d, key!, p.selectedUser ?? null),
        );
      case A.extra:
        return await editDraft(ctx, row, p.userId, (d) => ({
          ...d,
          extraRecipients: [...new Set(p.selectedUsers ?? [])],
        }));
      case A.confirm:
        return await confirm(ctx, row, p);
      case A.cancel:
        return await cancel(ctx, row, p.userId);
      case A.changes:
        if (p.triggerId) await showChanges(ctx, row, p.triggerId);
        return;
      case A.apply:
        return await applyEdit(ctx, row, p);
      case A.discard:
        await closePreview(ctx, row, row.pending_edit_ts, "Discarded");
        db.setPendingEdit(ctx.db, row.id, null, null);
        return await refreshCard(ctx, row.id);
      case A.retry:
        if (!(await retryPublish(ctx, row.id, p.userId)))
          await ephemeral(ctx, row, p.userId, "Nothing to retry.");
        return;
      case A.retryDraft:
        return await runDraft(ctx, row.id);
    }
  } catch (e) {
    ctx.log.error("action failed", { action: parsed.prefix, meetingId: row.id, error: errMsg(e) });
    await ephemeral(ctx, row, p.userId, `Something went wrong: ${errMsg(e)}`);
  }
}

async function confirm(ctx: Ctx, row: MeetingRow, p: ActionPayload): Promise<void> {
  if (row.state !== "DRAFT")
    return void (await ephemeral(ctx, row, p.userId, "This draft is closed."));
  const v = validateDraft(db.parseDraft(row), { pendingEdit: row.pending_edit_json !== null });
  if (!v.ok)
    return void (await ephemeral(ctx, row, p.userId, `Cannot confirm: ${v.problems.join("; ")}`));
  // Guarded on the card's draft version and no pending edit: double clicks and stale cards are no-ops.
  if (!db.confirmMeeting(ctx.db, row.id, Number((p.value ?? "").split(":")[1]), p.userId)) {
    if (db.getMeeting(ctx.db, row.id)?.state === "DRAFT") {
      await ephemeral(
        ctx,
        row,
        p.userId,
        "The draft changed. Check the updated card and confirm again.",
      );
    }
    return;
  }
  await runPublish(ctx, row.id);
}

async function cancel(ctx: Ctx, row: MeetingRow, userId: string): Promise<void> {
  if (!db.transition(ctx.db, row.id, ["DRAFT", "DRAFT_FAILED"], "CANCELLED")) {
    return void (await ephemeral(ctx, row, userId, "This draft is closed."));
  }
  db.audit(ctx.db, row.id, userId, "cancelled");
  if (row.canvas_id) {
    try {
      await deleteCanvas(row.canvas_id, ctx); // D31, UAT-08
      db.audit(ctx.db, row.id, null, "canvas_deleted", { canvas_id: row.canvas_id });
    } catch (e) {
      ctx.log.warn("canvas delete failed", { meetingId: row.id, error: errMsg(e) });
    }
  }
  await closePreview(ctx, row, row.pending_edit_ts, "Discarded");
  db.setPendingEdit(ctx.db, row.id, null, null);
  await refreshCard(ctx, row.id);
}

async function applyEdit(ctx: Ctx, row: MeetingRow, p: ActionPayload): Promise<void> {
  const pending = db.parsePending(row);
  const previewTs = p.messageTs ?? row.pending_edit_ts;
  if (row.state !== "DRAFT")
    return void (await ephemeral(ctx, row, p.userId, "This draft is closed."));
  if (
    !pending ||
    pending.baseDraftVersion !== Number((p.value ?? "").split(":")[1]) ||
    row.pending_edit_ts !== previewTs
  ) {
    return void (await ephemeral(ctx, row, p.userId, "This edit is no longer pending."));
  }
  const refuse = async (note: string) => {
    await closePreview(ctx, row, previewTs, "Refused", note);
    db.setPendingEdit(ctx.db, row.id, null, null);
    await refreshCard(ctx, row.id);
  };
  if (row.draft_version !== pending.baseDraftVersion)
    return refuse("the draft changed, reply again");

  const draft = db.parseDraft(row);
  const lang = draft.meta.language;
  const { draft: next, sections } = applyOps(draft, pending.ops);
  if (sections.length) {
    const now = narrativeOf((await readCanvas(row.canvas_id!, ctx)).raw);
    if (sections.some((s) => pending.sectionHashes[s.section] !== sectionHash(now[s.section]))) {
      return refuse("the canvas changed, reply again");
    }
  }
  // Card data first (version-guarded), then the canvas sections.
  if (db.writeDraft(ctx.db, row.id, next, pending.baseDraftVersion) === null)
    return refuse("the draft changed, reply again");
  for (const s of sections) {
    await upsertSection(
      row.canvas_id!,
      HEADINGS[lang][s.section],
      renderSection(lang, s.section, s.markdown),
      "required",
      ctx,
    );
  }
  db.updateMeeting(ctx.db, row.id, {
    last_edit_summary: pending.summary,
    pending_edit_json: null,
    pending_edit_ts: null,
  });
  db.audit(ctx.db, row.id, p.userId, "edit_applied", {
    ops: pending.ops.map((o) => o.type),
    base: pending.baseDraftVersion,
  });
  await closePreview(ctx, row, previewTs, "Applied");
  await refreshCard(ctx, row.id);
}

/** Show changes (D32): open "Loading…" within the 3 s trigger window, then fill in the diff. Any state. */
async function showChanges(ctx: Ctx, row: MeetingRow, triggerId: string): Promise<void> {
  const viewId = await openView(triggerId, modal(["Loading…"]), ctx);
  if (!viewId) return;
  let view: object;
  try {
    if (!row.canvas_id || !row.ai_canvas_text) throw new Error("no canvas baseline");
    view = changesModal(
      narrativeOf(row.ai_canvas_text),
      narrativeOf((await readCanvas(row.canvas_id, ctx)).raw),
    );
  } catch (e) {
    view = modal([`Could not read the canvas: ${errMsg(e)}`]);
  }
  await updateView(viewId, view, ctx);
}
