import { isIsoDate, type Draft } from "../draft/model.ts";
import type { RawOp } from "./schema.ts";

export type NarrativeSection = "summary" | "decisions" | "openIssues";
export type MetaField = "title" | "date" | "hostName" | "attendees";

export type Op =
  | { type: "action.add"; title: string; ownerId: string | null; due: string | null }
  | { type: "action.update"; key: string; title?: string; ownerId?: string; due?: string }
  | { type: "action.delete"; key: string }
  | { type: "person.map"; personKey: string; userId: string | null }
  | { type: "recipient.add"; userId: string }
  | { type: "recipient.remove"; userId: string }
  | { type: "meta.set"; field: MetaField; value: string }
  | { type: "section.replace"; section: NarrativeSection; markdown: string };

export interface PendingEdit {
  ops: Op[];
  summary: string;
  notApplied: string[];
  baseDraftVersion: number;
  /** sha256 of each touched narrative section at preview time. */
  sectionHashes: Partial<Record<NarrativeSection, string>>;
}

export const MAX_OPS = 20;

const MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

export function mentionsIn(text: string): string[] {
  return [...new Set([...text.matchAll(MENTION)].map((m) => m[1]!))];
}

/** User IDs the edit may use: mentions in the reply plus IDs already on the draft (D29). */
export function allowedUserIds(draft: Draft, replyText: string): string[] {
  const ids = new Set(mentionsIn(replyText));
  for (const p of draft.people) if (p.userId) ids.add(p.userId);
  for (const a of draft.actions) if (a.ownerId) ids.add(a.ownerId);
  for (const u of draft.extraRecipients) ids.add(u);
  return [...ids];
}

const nonEmpty = (s: string | null | undefined): s is string => typeof s === "string" && s.trim() !== "";

/** Validate LLM ops against the draft; invalid ones are moved to notApplied with a reason. */
export function validateOps(
  raw: RawOp[],
  draft: Draft,
  allowed: string[],
): { ops: Op[]; notApplied: string[] } {
  const ops: Op[] = [];
  const notApplied: string[] = [];
  const allow = new Set(allowed);
  const actionKeys = new Set(draft.actions.map((a) => a.key));
  const personKeys = new Set(draft.people.map((p) => p.key));
  const reject = (r: RawOp, why: string) => notApplied.push(`${r.type}${r.key ? ` ${r.key}` : ""}: ${why}`);
  const userOk = (u: string | null | undefined) => !nonEmpty(u) || allow.has(u);

  for (const r of raw) {
    if (ops.length >= MAX_OPS) {
      reject(r, `more than ${MAX_OPS} changes`);
      continue;
    }
    switch (r.type) {
      case "action.add": {
        if (!nonEmpty(r.title)) reject(r, "missing title");
        else if (!userOk(r.ownerId)) reject(r, "owner must be @mentioned");
        else if (nonEmpty(r.due) && !isIsoDate(r.due)) reject(r, "invalid date");
        else
          ops.push({
            type: "action.add",
            title: r.title.trim(),
            ownerId: nonEmpty(r.ownerId) ? r.ownerId : null,
            due: nonEmpty(r.due) ? r.due : null,
          });
        break;
      }
      case "action.update": {
        if (!r.key || !actionKeys.has(r.key)) reject(r, "unknown action");
        else if (!userOk(r.ownerId)) reject(r, "owner must be @mentioned");
        else if (nonEmpty(r.due) && !isIsoDate(r.due)) reject(r, "invalid date");
        else {
          const op: Op = { type: "action.update", key: r.key };
          if (nonEmpty(r.title)) op.title = r.title.trim();
          if (nonEmpty(r.ownerId)) op.ownerId = r.ownerId;
          if (nonEmpty(r.due)) op.due = r.due;
          if (op.title === undefined && op.ownerId === undefined && op.due === undefined) reject(r, "nothing to change");
          else ops.push(op);
        }
        break;
      }
      case "action.delete":
        if (!r.key || !actionKeys.has(r.key)) reject(r, "unknown action");
        else ops.push({ type: "action.delete", key: r.key });
        break;
      case "person.map":
        if (!r.personKey || !personKeys.has(r.personKey)) reject(r, "unknown person");
        else if (!userOk(r.userId)) reject(r, "user must be @mentioned");
        else ops.push({ type: "person.map", personKey: r.personKey, userId: nonEmpty(r.userId) ? r.userId : null });
        break;
      case "recipient.add":
      case "recipient.remove":
        if (!nonEmpty(r.userId) || !allow.has(r.userId)) reject(r, "user must be @mentioned");
        else ops.push({ type: r.type, userId: r.userId });
        break;
      case "meta.set":
        if (!r.field) reject(r, "missing field");
        else if (r.value === null || (r.field !== "attendees" && !nonEmpty(r.value))) reject(r, "missing value");
        else if (r.field === "date" && !isIsoDate(r.value)) reject(r, "invalid date");
        else ops.push({ type: "meta.set", field: r.field, value: r.value.trim() });
        break;
      case "section.replace":
        if (!r.section) reject(r, "missing section");
        else if (!nonEmpty(r.markdown)) reject(r, "empty section");
        else ops.push({ type: "section.replace", section: r.section, markdown: r.markdown.trim() });
        break;
    }
  }
  return { ops, notApplied };
}
