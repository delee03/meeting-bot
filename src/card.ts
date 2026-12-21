import type { KnownBlock } from "@slack/types";
import { diffLines } from "diff";
import type { DeliveryRow, ItemRow, MeetingRow, MeetingState, StepRow } from "./db.ts";
import { recipientIds, unmappedNames, validateDraft, type Draft, type Narrative } from "./draft.ts";
import { describeOp, type Op } from "./edit.ts";

// Block Kit: the draft/publish card, the edit preview and the Show changes modal. Builders use a
// loose block type; Slack calls get KnownBlock[] through `blocks()`.

type Block = { type: string; [k: string]: unknown };
const blocks = (b: Block[]) => b as unknown as KnownBlock[];

const MAX_BLOCKS = 50;

export const A = {
  owner: "wf02:owner",
  due: "wf02:due",
  del: "wf02:del",
  person: "wf02:person",
  extra: "wf02:extra",
  confirm: "wf02:confirm",
  cancel: "wf02:cancel",
  changes: "wf02:changes",
  apply: "wf02:apply",
  discard: "wf02:discard",
  retry: "wf02:retry",
  retryDraft: "wf02:retry_draft",
} as const;

/** action_id = `<prefix>:<meetingId>[:<key>]`, unique within a message. */
const aid = (prefix: string, meetingId: number, key = "") =>
  `${prefix}:${meetingId}${key ? `:${key}` : ""}`;

export function parseAid(
  actionId: string,
): { prefix: string; meetingId: number; key: string | null } | null {
  const m = /^(wf02:[a-z_]+):(\d+)(?::(.+))?$/.exec(actionId);
  return m ? { prefix: m[1]!, meetingId: Number(m[2]), key: m[3] ?? null } : null;
}

const OUTCOME_LABEL: Partial<Record<MeetingState, string>> = {
  PUBLISHING: "Publishing…",
  PUBLISH_FAILED: "Not published",
  PUBLISH_INCOMPLETE: "Not fully sent",
  PUBLISHED: "Published",
  PUBLISHED_ASSIGNED: "Published and actions assigned",
  PUBLISHED_ASSIGNMENT_INCOMPLETE: "Published; assignment incomplete",
};

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** Escape user text for mrkdwn so it cannot create mentions or links. */
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const mrkdwn = (text: string) => ({ type: "mrkdwn", text: truncate(text, 3000) });
const plain = (text: string, max = 75) => ({
  type: "plain_text",
  text: truncate(text, max),
  emoji: true,
});
const section = (text: string, accessory?: Block): Block => ({
  type: "section",
  text: mrkdwn(text),
  ...(accessory ? { accessory } : {}),
});
const context = (text: string): Block => ({
  type: "context",
  elements: [mrkdwn(truncate(text, 2000))],
});
const divider = (): Block => ({ type: "divider" });
const header = (text: string): Block => ({ type: "header", text: plain(text, 150) });
const actions = (elements: Block[], blockId?: string): Block => ({
  type: "actions",
  ...(blockId ? { block_id: blockId } : {}),
  elements,
});

function button(
  text: string,
  actionId: string,
  value: string,
  style?: "primary" | "danger",
  confirm?: [string, string, string],
): Block {
  return {
    type: "button",
    text: plain(text),
    action_id: actionId,
    value,
    ...(style ? { style } : {}),
    ...(confirm
      ? {
          confirm: {
            title: plain(confirm[0], 100),
            text: plain(confirm[1], 300),
            confirm: plain(confirm[2], 30),
            deny: plain("Back", 30),
          },
        }
      : {}),
  };
}

/**
 * Split a card into messages of at most `max` blocks (§6.4). If it does not fit in one, head +
 * foot go in the first message and the body follows in as many messages as needed.
 */
export function layoutCard<T>(head: T[], body: T[], foot: T[], max = MAX_BLOCKS): T[][] {
  if (head.length + body.length + foot.length <= max) return [[...head, ...body, ...foot]];
  const out: T[][] = [[...head, ...foot].slice(0, max)];
  for (let i = 0; i < body.length; i += max) out.push(body.slice(i, i + max));
  return out;
}

const titleOf = (row: MeetingRow, d: Draft | null) =>
  d?.meta.title ?? row.file_name ?? "Meeting minutes";

function metaLine(row: MeetingRow, d: Draft): string {
  return [
    d.meta.date ?? "date —",
    d.meta.hostName ? `host ${esc(d.meta.hostName)}` : "host —",
    d.meta.attendees.length
      ? `${d.meta.attendees.length} attendees: ${esc(d.meta.attendees.join(", "))}`
      : "attendees —",
    row.file_name ? `file ${esc(row.file_name)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

const showChanges = (row: MeetingRow) =>
  button("Show changes", aid(A.changes, row.id), String(row.id));

function headBlocks(row: MeetingRow, d: Draft): Block[] {
  const out: Block[] = [header(titleOf(row, d)), context(metaLine(row, d))];
  if (d.meta.sourceQuality === "low") {
    out.push(
      section(
        `:warning: *Source quality low.* ${esc(d.meta.qualityNotes.join(" ")) || "Check the draft carefully."}`,
      ),
    );
  }
  if (d.meta.uncertain.length)
    out.push(context(truncate(`Uncertain: ${esc(d.meta.uncertain.join(" · "))}`, 1500)));
  out.push(
    section(
      `:memo: ${row.canvas_url ? `<${row.canvas_url}|Open minutes canvas>` : "Canvas not available"}`,
      showChanges(row),
    ),
  );
  return out;
}

function actionBlocks(row: MeetingRow, d: Draft): Block[] {
  const out: Block[] = [section(`*Actions* (${d.actions.length})`)];
  if (d.actions.length === 0) out.push(context("No actions. Nothing goes to a List."));
  for (const a of d.actions) {
    const hints: string[] = [];
    if (a.ownerHint) hints.push(`owner said: ${esc(a.ownerHint)}`);
    if (a.dueHint) hints.push(`due said: ${esc(a.dueHint)}`);
    if (!a.ownerId) hints.push(":warning: owner missing");
    if (!a.due) hints.push(":warning: due date missing");
    out.push(
      section(
        `*${a.key}* ${esc(a.title)}${hints.length ? `\n_${hints.join(" · ")}_` : ""}`,
        button("Delete", aid(A.del, row.id, a.key), a.key, "danger", [
          "Delete action?",
          truncate(a.title, 280),
          "Delete",
        ]),
      ),
      actions(
        [
          {
            type: "users_select",
            action_id: aid(A.owner, row.id, a.key),
            placeholder: plain("Owner"),
            ...(a.ownerId ? { initial_user: a.ownerId } : {}),
          },
          {
            type: "datepicker",
            action_id: aid(A.due, row.id, a.key),
            placeholder: plain("Due date"),
            ...(a.due ? { initial_date: a.due } : {}),
          },
        ],
        `act:${a.key}`,
      ),
    );
  }
  return out;
}

function recipientBlocks(row: MeetingRow, d: Draft): Block[] {
  const out: Block[] = [divider(), section("*Recipients*")];
  for (const p of d.people) {
    out.push({
      ...section(`${esc(p.name)} _(${p.source})_`, {
        type: "users_select",
        action_id: aid(A.person, row.id, p.key),
        placeholder: plain("Slack user"),
        ...(p.userId ? { initial_user: p.userId } : {}),
      }),
      block_id: `person:${p.key}`,
    });
  }
  out.push({
    ...section("*Additional recipients*", {
      type: "multi_users_select",
      action_id: aid(A.extra, row.id),
      placeholder: plain("Add people"),
      ...(d.extraRecipients.length ? { initial_users: d.extraRecipients } : {}),
    }),
    block_id: "extra",
  });
  const noDm = unmappedNames(d);
  out.push(
    context(
      `${d.people.filter((p) => p.userId).length} mapped / ${d.people.length} named · ${recipientIds(d).length} recipients` +
        (noDm.length ? ` · no DM: ${esc(noDm.join(", "))}` : ""),
    ),
  );
  return out;
}

function draftFoot(row: MeetingRow, d: Draft): Block[] {
  const v = validateDraft(d, { pendingEdit: row.pending_edit_json !== null });
  const out: Block[] = [divider()];
  if (row.last_edit_summary) out.push(context(`Last edit: ${esc(row.last_edit_summary)}`));
  if (!v.ok) out.push(context(`:no_entry: Confirm is unavailable: ${esc(v.problems.join("; "))}`));
  const elements = [
    button("Cancel", aid(A.cancel, row.id), String(row.id), undefined, [
      "Cancel these minutes?",
      "The draft canvas is deleted. Nothing is sent.",
      "Cancel minutes",
    ]),
  ];
  if (v.ok)
    elements.push(
      button(
        "Confirm & publish",
        aid(A.confirm, row.id),
        `${row.id}:${row.draft_version}`,
        "primary",
      ),
    );
  out.push(actions(elements, "footer"));
  return out;
}

export interface Outcome {
  state: MeetingState;
  recipientsSent: number;
  recipientsTotal: number;
  itemsCreated: number;
  itemsTotal: number;
  assigneesSent: number;
  assigneesTotal: number;
}

interface PublishView {
  outcome: Outcome;
  steps: StepRow[];
  deliveries: DeliveryRow[];
  items: ItemRow[];
}

function publishBlocks(row: MeetingRow, d: Draft, pv: PublishView): Block[] {
  const o = pv.outcome;
  const lines = [
    `*${OUTCOME_LABEL[row.state] ?? row.state}*`,
    `Recipients: ${o.recipientsSent}/${o.recipientsTotal}`,
  ];
  if (o.itemsTotal > 0)
    lines.push(
      `Actions: ${o.itemsCreated}/${o.itemsTotal}`,
      `Assignees notified: ${o.assigneesSent}/${o.assigneesTotal}`,
    );
  const links = [
    row.canvas_url && `<${row.canvas_url}|Minutes>`,
    row.list_url && `<${row.list_url}|Action list>`,
  ].filter(Boolean);
  if (links.length) lines.push(links.join(" · "));
  const out: Block[] = [
    header(titleOf(row, d)),
    context(metaLine(row, d)),
    section(lines.join("\n"), showChanges(row)),
  ];
  const failed = [
    ...pv.deliveries
      .filter((x) => x.status === "failed")
      .map((x) => `${x.kind} DM <@${x.user_id}>: ${esc(x.error ?? "failed")}`),
    ...pv.items
      .filter((x) => x.status === "failed")
      .map((x) => `item ${x.action_key}: ${esc(x.error ?? "failed")}`),
    ...pv.steps
      .filter((x) => x.status === "failed")
      .map((x) => `${x.step}: ${esc(x.error ?? "failed")}`),
  ];
  if (failed.length) out.push(context(truncate(`Failures: ${failed.join(" · ")}`, 2000)));
  if (row.confirmed_by)
    out.push(context(`Confirmed by <@${row.confirmed_by}> at ${row.confirmed_at ?? ""}`));
  if (
    row.state === "PUBLISH_FAILED" ||
    row.state === "PUBLISH_INCOMPLETE" ||
    row.state === "PUBLISHED_ASSIGNMENT_INCOMPLETE"
  ) {
    out.push(actions([button("Retry", aid(A.retry, row.id), String(row.id), "primary")], "retry"));
  }
  return out;
}

/** The card as one or more messages (§6.4). `pv` is given once the meeting is confirmed. */
export function renderCard(row: MeetingRow, draft: Draft | null, pv?: PublishView): KnownBlock[][] {
  let msgs: Block[][];
  if (row.state === "DRAFT" && draft) {
    msgs = layoutCard(
      headBlocks(row, draft),
      [...actionBlocks(row, draft), ...recipientBlocks(row, draft)],
      draftFoot(row, draft),
    );
  } else if (draft && pv) {
    msgs = [publishBlocks(row, draft, pv)];
  } else if (row.state === "CANCELLED") {
    msgs = [[section(`*${esc(titleOf(row, draft))}*: cancelled. The draft canvas was deleted.`)]];
  } else if (row.state === "DRAFT_FAILED") {
    msgs = [
      [
        section(`:x: Drafting failed: ${esc(row.error ?? "unknown error")}`),
        actions([button("Retry", aid(A.retryDraft, row.id), String(row.id), "primary")]),
      ],
    ];
  } else if (row.state === "REJECTED") {
    msgs = [[section(`:x: ${esc(row.error ?? "File rejected.")}`)]];
  } else {
    msgs = [[section("Working…")]];
  }
  return msgs.map(blocks);
}

export const cardText = (row: MeetingRow, draft: Draft | null) =>
  `${titleOf(row, draft)}: ${OUTCOME_LABEL[row.state] ?? row.state}`;

/** Placeholder for card messages no longer needed after the card shrinks. */
export const continuedBlocks = () => blocks([context("(card continued above)")]);

function diffLinesOf(before: string, after: string): string[] {
  const lines: string[] = [];
  for (const part of diffLines(before.trim() + "\n", after.trim() + "\n")) {
    if (!part.added && !part.removed) continue;
    for (const l of part.value.split("\n").filter((x) => x !== ""))
      lines.push(`${part.added ? "+" : "-"} ${l}`);
  }
  return lines;
}

/** Edit preview with Apply / Discard (§6.3). */
export function renderPreview(
  meetingId: number,
  baseVersion: number,
  draft: Draft,
  edit: { ops: Op[]; summary: string; notApplied: string[] },
  narrative: Narrative,
): KnownBlock[] {
  const lines = edit.ops.map((op) => {
    // describeOp output is escaped, then the user mentions it produced are restored.
    const line = `• ${esc(describeOp(op, draft)).replace(/&lt;@([UW][A-Z0-9]+)&gt;/g, "<@$1>")}`;
    if (op.type !== "section.replace") return line;
    const diff = diffLinesOf(narrative[op.section], op.markdown);
    const shown =
      diff.slice(0, 8).join("\n") + (diff.length > 8 ? `\n… ${diff.length - 8} more lines` : "");
    return `${line}\n\`\`\`${truncate(shown, 1200)}\`\`\``;
  });
  const out: Block[] = [section(`*Proposed edit:* ${esc(edit.summary)}`)];
  out.push(
    lines.length
      ? section(truncate(lines.join("\n"), 2900))
      : context("No changes could be made from this reply."),
  );
  if (edit.notApplied.length)
    out.push(context(truncate(`Not applied: ${esc(edit.notApplied.join(" · "))}`, 1900)));
  if (edit.ops.length) {
    out.push(
      actions([
        button("Apply", aid(A.apply, meetingId), `${meetingId}:${baseVersion}`, "primary"),
        button("Discard", aid(A.discard, meetingId), String(meetingId)),
      ]),
    );
  }
  return blocks(out);
}

export const previewStatus = (
  status: "Applied" | "Discarded" | "Superseded" | "Refused",
  note = "",
) => blocks([context(`Edit ${status.toLowerCase()}${note ? `: ${esc(note)}` : ""}.`)]);

const SECTION_LABEL: Record<keyof Narrative, string> = {
  summary: "Summary",
  decisions: "Decisions",
  openIssues: "Open issues",
};

export const modal = (sections: string[]) => ({
  type: "modal",
  title: plain("Changes", 24),
  close: plain("Close", 24),
  blocks: sections.map((s) => section(s)),
});

/** Show changes (D32): per-section line diff of the AI draft vs the live canvas, narrative only. */
export function changesModal(before: Narrative, after: Narrative) {
  const out: string[] = [];
  for (const s of Object.keys(SECTION_LABEL) as (keyof Narrative)[]) {
    const lines = diffLinesOf(before[s], after[s]).map((l) => truncate(l, 500));
    if (lines.length === 0) continue;
    out.push(`*${SECTION_LABEL[s]}*`);
    // Code blocks of at most ~2900 chars; a modal holds at most 100 blocks.
    let chunk: string[] = [];
    let len = 0;
    for (let i = 0; i < lines.length; i++) {
      if (out.length >= 97) {
        out.push(`… ${lines.length - i} more lines`);
        chunk = [];
        break;
      }
      if (len + lines[i]!.length + 1 > 2900) {
        out.push("```" + chunk.join("\n") + "```");
        chunk = [];
        len = 0;
      }
      chunk.push(lines[i]!);
      len += lines[i]!.length + 1;
    }
    if (chunk.length) out.push("```" + chunk.join("\n") + "```");
    if (out.length >= 99) break;
  }
  if (out.length === 0)
    out.push("No changes to summary, decisions or open issues since the AI draft.");
  return modal(out.slice(0, 100));
}
