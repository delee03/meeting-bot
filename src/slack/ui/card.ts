import type { DeliveryRow, ListItemRow, MeetingRow } from "../../db/repo.ts";
import { recipientIds, unmappedNames, type Draft } from "../../draft/model.ts";
import { validateDraft } from "../../draft/validate.ts";
import { OUTCOME_LABEL, type Outcome } from "../../publish/outcome.ts";
import {
  button,
  context,
  divider,
  esc,
  header,
  layoutCard,
  mrkdwn,
  plain,
  section,
  truncate,
  type Block,
} from "./blocks.ts";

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

/** action_id = `<prefix>:<meetingId>:<key>` (unique within the message). */
export const aid = (prefix: string, meetingId: number, key = "") => `${prefix}:${meetingId}${key ? `:${key}` : ""}`;

export function parseAid(actionId: string): { prefix: string; meetingId: number; key: string | null } | null {
  const m = /^(wf02:[a-z_]+):(\d+)(?::(.+))?$/.exec(actionId);
  if (!m) return null;
  return { prefix: m[1]!, meetingId: Number(m[2]), key: m[3] ?? null };
}

function titleOf(row: MeetingRow, draft: Draft | null): string {
  return draft?.meta.title ?? row.file_name ?? "Meeting minutes";
}

function metaLine(row: MeetingRow, d: Draft): string {
  return [
    d.meta.date ?? "date —",
    d.meta.hostName ? `host ${esc(d.meta.hostName)}` : "host —",
    d.meta.attendees.length ? `${d.meta.attendees.length} attendees: ${esc(d.meta.attendees.join(", "))}` : "attendees —",
    row.file_name ? `file ${esc(row.file_name)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function headBlocks(row: MeetingRow, d: Draft): Block[] {
  const blocks: Block[] = [header(titleOf(row, d)), context(metaLine(row, d))];
  if (d.meta.sourceQuality === "low") {
    blocks.push(
      section(`:warning: *Source quality low.* ${esc(d.meta.qualityNotes.join(" ")) || "Check the draft carefully."}`),
    );
  }
  if (d.meta.uncertain.length) {
    blocks.push(context(truncate(`Uncertain: ${esc(d.meta.uncertain.join(" · "))}`, 1500)));
  }
  const canvas = row.canvas_url ? `<${row.canvas_url}|Open minutes canvas>` : "Canvas not available";
  blocks.push(section(`:memo: ${canvas}`, button("Show changes", aid(A.changes, row.id), String(row.id))));
  return blocks;
}

function actionBlocks(row: MeetingRow, d: Draft): Block[] {
  const blocks: Block[] = [section(`*Actions* (${d.actions.length})`)];
  if (d.actions.length === 0) blocks.push(context("No actions. Nothing goes to a List."));
  for (const a of d.actions) {
    const hints: string[] = [];
    if (a.ownerHint) hints.push(`owner said: ${esc(a.ownerHint)}`);
    if (a.dueHint) hints.push(`due said: ${esc(a.dueHint)}`);
    if (!a.ownerId) hints.push(":warning: owner missing");
    if (!a.due) hints.push(":warning: due date missing");
    blocks.push(
      section(
        `*${a.key}* ${esc(a.title)}${hints.length ? `\n_${hints.join(" · ")}_` : ""}`,
        button("Delete", aid(A.del, row.id, a.key), a.key, {
          style: "danger",
          confirm: { title: "Delete action?", text: truncate(a.title, 280), ok: "Delete" },
        }),
      ),
    );
    blocks.push({
      type: "actions",
      block_id: `act:${a.key}`,
      elements: [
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
    });
  }
  return blocks;
}

function recipientBlocks(row: MeetingRow, d: Draft): Block[] {
  const blocks: Block[] = [divider(), section("*Recipients*")];
  for (const p of d.people) {
    blocks.push({
      type: "section",
      block_id: `person:${p.key}`,
      text: mrkdwn(`${esc(p.name)} _(${p.source})_`),
      accessory: {
        type: "users_select",
        action_id: aid(A.person, row.id, p.key),
        placeholder: plain("Slack user"),
        ...(p.userId ? { initial_user: p.userId } : {}),
      },
    });
  }
  blocks.push({
    type: "section",
    block_id: "extra",
    text: mrkdwn("*Additional recipients*"),
    accessory: {
      type: "multi_users_select",
      action_id: aid(A.extra, row.id),
      placeholder: plain("Add people"),
      ...(d.extraRecipients.length ? { initial_users: d.extraRecipients } : {}),
    },
  });
  const mapped = d.people.filter((p) => p.userId).length;
  const noDm = unmappedNames(d);
  blocks.push(
    context(
      `${mapped} mapped / ${d.people.length} named · ${recipientIds(d).length} recipients` +
        (noDm.length ? ` · no DM: ${esc(noDm.join(", "))}` : ""),
    ),
  );
  return blocks;
}

function draftFoot(row: MeetingRow, d: Draft): Block[] {
  const v = validateDraft(d, { pendingEdit: row.pending_edit_json !== null });
  const blocks: Block[] = [divider()];
  if (row.last_edit_summary) blocks.push(context(`Last edit: ${esc(row.last_edit_summary)}`));
  if (!v.ok) blocks.push(context(`:no_entry: Confirm is unavailable: ${esc(v.problems.join("; "))}`));
  const elements: Block[] = [
    button("Cancel", aid(A.cancel, row.id), String(row.id), {
      confirm: { title: "Cancel these minutes?", text: "The draft canvas is deleted. Nothing is sent.", ok: "Cancel minutes" },
    }),
  ];
  if (v.ok) {
    elements.push(button("Confirm & publish", aid(A.confirm, row.id), `${row.id}:${row.draft_version}`, { style: "primary" }));
  }
  blocks.push({ type: "actions", block_id: "footer", elements });
  return blocks;
}

export interface PublishView {
  outcome: Outcome | null;
  deliveries: DeliveryRow[];
  items: ListItemRow[];
  stepErrors: string[];
}

function publishBlocks(row: MeetingRow, d: Draft, pv: PublishView): Block[] {
  const label = OUTCOME_LABEL[row.state] ?? (row.state === "PUBLISHING" ? "Publishing…" : row.state);
  const blocks: Block[] = [header(titleOf(row, d)), context(metaLine(row, d))];
  const o = pv.outcome;
  const lines = [`*${label}*`];
  if (o) {
    lines.push(`Recipients: ${o.recipientsSent}/${o.recipientsTotal}`);
    if (o.itemsTotal > 0) {
      lines.push(`Actions: ${o.itemsCreated}/${o.itemsTotal}`);
      lines.push(`Assignees notified: ${o.assigneesSent}/${o.assigneesTotal}`);
    }
  }
  const links = [row.canvas_url ? `<${row.canvas_url}|Minutes>` : null, row.list_url ? `<${row.list_url}|Action list>` : null]
    .filter(Boolean)
    .join(" · ");
  if (links) lines.push(links);
  blocks.push(section(lines.join("\n"), button("Show changes", aid(A.changes, row.id), String(row.id))));
  const failed = [
    ...pv.deliveries.filter((x) => x.status === "failed").map((x) => `${x.kind} DM <@${x.user_id}>: ${esc(x.error ?? "failed")}`),
    ...pv.items.filter((x) => x.status === "failed").map((x) => `item ${x.action_key}: ${esc(x.error ?? "failed")}`),
    ...pv.stepErrors.map(esc),
  ];
  if (failed.length) blocks.push(context(truncate(`Failures: ${failed.join(" · ")}`, 2000)));
  if (row.confirmed_by) blocks.push(context(`Confirmed by <@${row.confirmed_by}> at ${row.confirmed_at ?? ""}`));
  if (row.state === "PUBLISH_FAILED" || row.state === "PUBLISH_INCOMPLETE" || row.state === "PUBLISHED_ASSIGNMENT_INCOMPLETE") {
    blocks.push({ type: "actions", block_id: "retry", elements: [button("Retry", aid(A.retry, row.id), String(row.id), { style: "primary" })] });
  }
  return blocks;
}

/** Render the card as one or more messages (§6.4). */
export function renderCard(row: MeetingRow, draft: Draft | null, pv?: PublishView): Block[][] {
  if (row.state === "DRAFT" && draft) {
    return layoutCard(headBlocks(row, draft), [...actionBlocks(row, draft), ...recipientBlocks(row, draft)], draftFoot(row, draft));
  }
  if (draft && pv && (row.state === "PUBLISHING" || row.state.startsWith("PUBLISH"))) {
    return [publishBlocks(row, draft, pv)];
  }
  if (row.state === "CANCELLED") return [[section(`*${esc(titleOf(row, draft))}*: cancelled. The draft canvas was deleted.`)]];
  if (row.state === "DRAFT_FAILED") {
    return [
      [
        section(`:x: Drafting failed: ${esc(row.error ?? "unknown error")}`),
        { type: "actions", elements: [button("Retry", aid(A.retryDraft, row.id), String(row.id), { style: "primary" })] },
      ],
    ];
  }
  if (row.state === "REJECTED") return [[section(`:x: ${esc(row.error ?? "File rejected.")}`)]];
  return [[section("Working…")]];
}

export function cardFallbackText(row: MeetingRow, draft: Draft | null): string {
  return `${titleOf(row, draft)}: ${OUTCOME_LABEL[row.state] ?? row.state}`;
}
