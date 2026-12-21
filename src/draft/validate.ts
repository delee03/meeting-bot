import { recipientIds, type Draft } from "./model.ts";

export interface Validation {
  ok: boolean;
  problems: string[];
}

/** Confirm gate (BR-10, D16): every action needs title, owner and due date; at least one recipient; no pending edit. */
export function validateDraft(draft: Draft, opts: { pendingEdit?: boolean } = {}): Validation {
  const problems: string[] = [];
  for (const a of draft.actions) {
    const missing: string[] = [];
    if (!a.title.trim()) missing.push("title");
    if (!a.ownerId) missing.push("owner");
    if (!a.due) missing.push("due date");
    if (missing.length) problems.push(`${a.key} needs ${missing.join(" and ")}`);
  }
  if (recipientIds(draft).length === 0) problems.push("Pick at least one recipient");
  if (opts.pendingEdit) problems.push("Apply or discard the pending edit first");
  return { ok: problems.length === 0, problems };
}
