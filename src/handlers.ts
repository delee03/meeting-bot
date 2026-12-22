import type { View } from "@slack/types";
import { errMsg, type Ctx } from "./config.ts";
import * as store from "./store.ts";
import type { Meeting } from "./store.ts";
import { normaliseDraft, validateDraft } from "./draft.ts";
import {
  HEADINGS,
  canvasToText,
  narrativeOf,
  renderNarrative,
  renderSection,
  UNTITLED,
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
  modal,
  parseAid,
  previewStatus,
  renderCard,
  renderPreview,
} from "./card.ts";
import { deriveOutcome, retryPublish, runPublish } from "./publish.ts";
import {
  addReaction,
  createCanvas,
  deleteCanvas,
  downloadFile,
  fileInfo,
  getPermalink,
  openView,
  postEphemeral,
  postInThread,
  readCanvas,
  removeReaction,
  updateMessage,
  updateView,
  upsertSection,
} from "./slack-api.ts";
import {
  TICK_MS,
  beginStage,
  endStatus,
  getStatus,
  statusBlock,
  takeSend,
  type Status,
} from "./status.ts";

const reply = (ctx: Ctx, row: Pick<Meeting, "channel_id" | "thread_ts">, text: string) =>
  postInThread(row.channel_id, row.thread_ts, text, ctx);

const ephemeral = (ctx: Ctx, row: Meeting, userId: string, text: string) =>
  postEphemeral(row.channel_id, userId, row.thread_ts, text, ctx).catch(() => undefined);

/** Shown on a user's message while the bot works on it. */
const RECEIVED_REACTION = "eyes";

/** Adds the reaction; returns its remover. Neither step throws (failures are logged). */
async function react(ctx: Ctx, channel: string, ts: string): Promise<() => Promise<void>> {
  const warn = (e: unknown) => ctx.log.warn("reaction failed", { channel, ts, error: errMsg(e) });
  await addReaction(channel, ts, RECEIVED_REACTION, ctx).catch(warn);
  return () => removeReaction(channel, ts, RECEIVED_REACTION, ctx).catch(warn);
}

/** Replace a preview message with its final status; the preview may already be gone. */
const closePreview = (
  ctx: Ctx,
  row: Meeting,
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

/** Re-render the card in place, or post it the first time. */
export async function refreshCard(ctx: Ctx, id: number): Promise<void> {
  const m = store.getMeeting(id);
  if (!m) return;
  const outcome = m.draft && m.confirmed_at ? deriveOutcome(m) : undefined;
  const s = getStatus(id);
  const blocks = [...renderCard(m, outcome), ...(s ? [statusBlock(s, Date.now())] : [])];
  const text = cardText(m);
  if (m.card_ts) await updateMessage(m.channel_id, m.card_ts, text, ctx, blocks);
  else m.card_ts = await postInThread(m.channel_id, m.thread_ts, text, ctx, blocks);
}

// ---- status footer: on the card, or alone on the first message until the card exists -----

/** Plain-text fallback for the status-only message. */
const WORKING = "Working…";

function sendStatus(ctx: Ctx, m: Meeting): Promise<void> {
  const s = getStatus(m.id);
  if (!s || !takeSend(s, Date.now())) return Promise.resolve();
  s.inflight = pushStatus(ctx, m, s);
  return s.inflight;
}

async function pushStatus(ctx: Ctx, m: Meeting, s: Status): Promise<void> {
  try {
    if (m.card_ts) await refreshCard(ctx, m.id);
    else if (s.ackTs)
      await updateMessage(m.channel_id, s.ackTs, WORKING, ctx, [statusBlock(s, Date.now())]);
  } catch (e) {
    ctx.log.warn("status update failed", { meetingId: m.id, error: errMsg(e) });
  }
}

/** Sets the footer stage; throttled, never throws. */
export function setStatus(ctx: Ctx, m: Meeting, stage: string, ackTs?: string) {
  beginStage(m.id, stage, Date.now(), ackTs);
  return sendStatus(ctx, m);
}

/** Runs a long await with the footer's elapsed counter ticking. */
export async function withStatus<T>(
  ctx: Ctx,
  m: Meeting,
  stage: string,
  fn: () => Promise<T>,
): Promise<T> {
  await setStatus(ctx, m, stage);
  const t = setInterval(() => void sendStatus(ctx, m), TICK_MS);
  try {
    return await fn();
  } finally {
    clearInterval(t);
  }
}

/**
 * Drops the footer; the status-only message becomes the card. Returns true if a card message
 * exists that may still show the footer (caller refreshes).
 */
export async function clearStatus(ctx: Ctx, m: Meeting): Promise<boolean> {
  const s = getStatus(m.id);
  endStatus(m.id);
  if (!s) return false;
  await s.inflight; // a late tick must not land after the final render
  if (!m.card_ts && s.ackTs) m.card_ts = s.ackTs;
  return Boolean(m.card_ts);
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
  const m = store.createMeeting({
    file_id: file.id,
    file_name: file.name ?? null,
    uploader_id: ev.user,
    ...thread,
  });
  if (!m) {
    if (ev.retryNum) return; // Slack redelivery of the same event: stay silent.
    const unreact = await react(ctx, ev.channel, ev.ts);
    try {
      const prev = store.getByFileId(file.id);
      const link = prev
        ? await getPermalink(prev.channel_id, prev.thread_ts, ctx).catch(() => null)
        : null;
      await reply(ctx, thread, `Already processed${link ? `, see ${link}` : ""}.`);
    } finally {
      await unreact();
    }
    return;
  }
  const unreact = await react(ctx, ev.channel, ev.ts);
  let ts: string;
  try {
    ts = await postInThread(ev.channel, ev.ts, WORKING, ctx, [
      statusBlock({ stage: "Reading file", startedAt: Date.now(), sentAt: 0 }, Date.now()),
    ]);
  } catch (e) {
    await unreact();
    throw e;
  }
  void runDraft(ctx, m, ts, unreact);
}

/** RECEIVED/DRAFT_FAILED → EXTRACTING → DRAFTING → DRAFT (§2). */
async function runDraft(
  ctx: Ctx,
  m: Meeting,
  ackTs?: string,
  unreact?: () => Promise<void>,
): Promise<void> {
  if (!store.transition(m, ["RECEIVED", "DRAFT_FAILED"], "EXTRACTING")) return unreact?.();
  const reject = async (message: string) => {
    store.transition(m, ["EXTRACTING"], "REJECTED", message);
    await clearStatus(ctx, m);
    await refreshCard(ctx, m.id);
  };
  try {
    await setStatus(ctx, m, "Reading file", ackTs);
    // Always files.info first: event file objects may be partial.
    const info = await fileInfo(m.file_id, ctx);
    const name = info.name ?? m.file_name ?? m.file_id;
    m.file_name = name;
    const type = detectType(name, info.filetype);
    if (!type)
      return reject(`Unsupported file type for *${name}*. Upload a .txt, .md or .docx transcript.`);
    if (!info.url) throw new Error("file has no download URL");
    const text = await extractText(type, await downloadFile(info.url, ctx));
    if (isTooShort(text)) return reject(`*${name}* has too little text to draft minutes from.`);

    store.transition(m, ["EXTRACTING"], "DRAFTING");
    const { draft, narrative } = normaliseDraft(
      await withStatus(ctx, m, "Drafting minutes (LLM)", () => draftMinutes(ctx.cfg, name, text)),
    );
    if (m.state !== "DRAFTING") return;
    m.draft = draft;
    m.draft_version = 1;

    const { canvasId, url } = await withStatus(ctx, m, "Creating canvas", async () => {
      // Reuse a canvas from an earlier failed attempt so a retry never creates a second one.
      const canvasId =
        m.canvas_id ??
        (await createCanvas(draft.meta.title ?? UNTITLED, renderNarrative(narrative), ctx));
      m.canvas_id = canvasId;
      return { canvasId, url: (await fileInfo(canvasId, ctx, true)).permalink };
    });
    if (!url) throw new Error("canvas has no permalink");
    m.canvas_url = url;
    // The baseline for Show changes is what the canvas returns, not what was sent.
    m.ai_canvas_text = canvasToText(
      (await withStatus(ctx, m, "Creating canvas", () => readCanvas(canvasId, ctx))).raw,
    );

    if (!store.transition(m, ["DRAFTING"], "DRAFT")) return;
    await clearStatus(ctx, m);
    await reply(
      ctx,
      m,
      `Draft minutes: ${url}\nEdit summary, decisions and open issues there. For actions, recipients and meeting details, reply in this thread with what to change.`,
    );
    await refreshCard(ctx, m.id);
  } catch (e) {
    ctx.log.error("drafting failed", { meetingId: m.id, error: errMsg(e) });
    store.transition(m, ["EXTRACTING", "DRAFTING"], "DRAFT_FAILED", errMsg(e));
    await clearStatus(ctx, m);
    await refreshCard(ctx, m.id).catch(() => undefined);
  } finally {
    // Early returns (state changed underneath): drop any footer still showing.
    if (await clearStatus(ctx, m)) await refreshCard(ctx, m.id).catch(() => undefined);
    await unreact?.();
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
  const row = store.getByThread(ev.channel, ev.thread_ts);
  if (!row || row.uploader_id !== ev.user || !store.acceptReply(row, ev.ts)) return;
  const unreact = await react(ctx, ev.channel, ev.ts);
  try {
    await runEdit(ctx, row, ev);
  } finally {
    await unreact();
  }
}

async function runEdit(ctx: Ctx, row: Meeting, ev: ReplyEvent): Promise<void> {
  if (ev.hasFiles)
    return void (await reply(
      ctx,
      row,
      "Upload new transcripts as a new message, not in a thread.",
    ));
  if (row.state !== "DRAFT")
    return void (await reply(ctx, row, "Edits are closed (published or cancelled)."));
  if (!store.claimEdit(row))
    return void (await reply(ctx, row, "Still working on your previous edit."));
  try {
    // Read the version with the draft: the edit is planned against this pair.
    const { draft, canvas_id: canvasId } = row;
    if (!draft || !canvasId) throw new Error("draft or canvas missing");
    const base = row.draft_version;
    const { narrative, edit } = await withStatus(ctx, row, "Editing", async () => {
      const narrative = narrativeOf((await readCanvas(canvasId, ctx)).raw);
      return { narrative, edit: await planEdit(ctx.cfg, draft, narrative, ev.text) };
    });
    const sectionHashes: Partial<Record<NarrativeSection, string>> = {};
    for (const op of edit.ops)
      if (op.type === "section.replace")
        sectionHashes[op.section] = sectionHash(narrative[op.section]);

    if (row.state !== "DRAFT") return;
    if (row.draft_version !== base)
      return void (await reply(ctx, row, "The draft changed while I was working, reply again."));
    // A newer reply replaces the pending edit.
    await closePreview(ctx, row, row.pending_edit_ts, "Superseded");
    const pending: PendingEdit = { ...edit, baseDraftVersion: base, sectionHashes };
    const ts = await postInThread(
      row.channel_id,
      row.thread_ts,
      `Proposed edit: ${edit.summary}`,
      ctx,
      renderPreview(row.id, base, draft, edit, narrative),
    );
    store.setPendingEdit(row, edit.ops.length ? pending : null, edit.ops.length ? ts : null);
    await clearStatus(ctx, row);
    await refreshCard(ctx, row.id);
  } catch (e) {
    ctx.log.error("edit failed", { meetingId: row.id, error: errMsg(e) });
    await reply(ctx, row, `Could not process that edit: ${errMsg(e)}`);
  } finally {
    store.releaseEdit(row);
    if (await clearStatus(ctx, row)) await refreshCard(ctx, row.id).catch(() => undefined);
  }
}

// ---- block actions ----------------------------------------------------------------------

interface ActionPayload {
  actionId: string;
  userId: string;
  value?: string;
  triggerId?: string;
  messageTs?: string;
}

/** Every action is limited to the uploader (D11, UAT-09). */
export async function handleAction(ctx: Ctx, p: ActionPayload): Promise<void> {
  const parsed = parseAid(p.actionId);
  const row = parsed && store.getMeeting(parsed.meetingId);
  if (!parsed || !row) return;
  if (row.uploader_id !== p.userId) {
    return void (await ephemeral(
      ctx,
      row,
      p.userId,
      "Only the person who uploaded the transcript can change these minutes.",
    ));
  }
  try {
    switch (parsed.prefix) {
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
        store.setPendingEdit(row, null, null);
        return await refreshCard(ctx, row.id);
      case A.retry:
        if (!(await retryPublish(ctx, row)))
          await ephemeral(ctx, row, p.userId, "Nothing to retry.");
        return;
      case A.retryDraft:
        return await runDraft(ctx, row);
    }
  } catch (e) {
    ctx.log.error("action failed", { action: parsed.prefix, meetingId: row.id, error: errMsg(e) });
    await ephemeral(ctx, row, p.userId, `Something went wrong: ${errMsg(e)}`);
  }
}

async function confirm(ctx: Ctx, row: Meeting, p: ActionPayload): Promise<void> {
  if (row.state !== "DRAFT")
    return void (await ephemeral(ctx, row, p.userId, "This draft is closed."));
  if (row.edit_busy)
    return void (await ephemeral(ctx, row, p.userId, "An edit is still being processed."));
  const v = validateDraft(row.draft!, { pendingEdit: row.pending_edit !== null });
  if (!v.ok)
    return void (await ephemeral(ctx, row, p.userId, `Cannot confirm: ${v.problems.join("; ")}`));
  // Guarded on the card's draft version and no pending edit: double clicks and stale cards are no-ops.
  if (!store.confirmMeeting(row, Number((p.value ?? "").split(":")[1]), p.userId)) {
    if (row.state === "DRAFT") {
      await ephemeral(
        ctx,
        row,
        p.userId,
        "The draft changed. Check the updated card and confirm again.",
      );
    }
    return;
  }
  await runPublish(ctx, row);
}

async function cancel(ctx: Ctx, row: Meeting, userId: string): Promise<void> {
  if (!store.transition(row, ["DRAFT", "DRAFT_FAILED"], "CANCELLED")) {
    return void (await ephemeral(ctx, row, userId, "This draft is closed."));
  }
  if (row.canvas_id) {
    try {
      await deleteCanvas(row.canvas_id, ctx); // D31, UAT-08
    } catch (e) {
      ctx.log.warn("canvas delete failed", { meetingId: row.id, error: errMsg(e) });
    }
  }
  await closePreview(ctx, row, row.pending_edit_ts, "Discarded");
  store.setPendingEdit(row, null, null);
  await refreshCard(ctx, row.id);
}

async function applyEdit(ctx: Ctx, row: Meeting, p: ActionPayload): Promise<void> {
  const pending = row.pending_edit;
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
  // Same lock as thread-reply edits: no reply or second Apply can run in between.
  if (!store.claimEdit(row))
    return void (await ephemeral(ctx, row, p.userId, "An edit is still being processed."));
  const refuse = async (note: string) => {
    store.setPendingEdit(row, null, null); // cleared first so a Slack error cannot leave it stuck
    await closePreview(ctx, row, previewTs, "Refused", note);
    await refreshCard(ctx, row.id);
  };
  try {
    if (row.draft_version !== pending.baseDraftVersion)
      return await refuse("the draft changed, reply again");
    const { draft, canvas_id: canvasId } = row;
    if (!draft || !canvasId) throw new Error("draft or canvas missing");
    const { draft: next, sections } = applyOps(draft, pending.ops);
    try {
      if (sections.length) {
        const now = narrativeOf((await readCanvas(canvasId, ctx)).raw);
        if (
          sections.some((s) => pending.sectionHashes[s.section] !== sectionHash(now[s.section]))
        ) {
          return await refuse("the canvas changed, reply again");
        }
      }
      // Canvas first, then card data, so a failed canvas write leaves the card unchanged.
      for (const s of sections) {
        await upsertSection(
          canvasId,
          HEADINGS[s.section],
          renderSection(s.section, s.markdown),
          "required",
          ctx,
        );
      }
    } catch (e) {
      ctx.log.error("apply failed", { meetingId: row.id, error: errMsg(e) });
      return await refuse(`canvas update failed: ${errMsg(e)}`);
    }
    if (!store.writeDraft(row, next, pending.baseDraftVersion))
      return await refuse("the draft changed, reply again");
    row.last_edit_summary = pending.summary;
    store.setPendingEdit(row, null, null);
    await closePreview(ctx, row, previewTs, "Applied");
    await refreshCard(ctx, row.id);
  } finally {
    store.releaseEdit(row);
  }
}

/** Show changes (D32): open "Loading…" within the 3 s trigger window, then fill in the diff. Any state. */
async function showChanges(ctx: Ctx, row: Meeting, triggerId: string): Promise<void> {
  const viewId = await openView(triggerId, modal(["Loading…"]), ctx);
  if (!viewId) return;
  let view: View;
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
