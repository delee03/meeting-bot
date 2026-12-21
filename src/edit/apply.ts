import { createHash } from "node:crypto";
import type { Draft } from "../draft/model.ts";
import { mapPerson } from "../draft/model.ts";
import type { NarrativeSection, Op } from "./validate.ts";

export function sectionHash(text: string): string {
  return createHash("sha256").update(text.normalize("NFC").trim()).digest("hex");
}

/** Apply structured ops to the draft (pure). Section replacements are returned for the canvas step. */
export function applyOps(
  draft: Draft,
  ops: Op[],
): { draft: Draft; sections: { section: NarrativeSection; markdown: string }[] } {
  let d: Draft = structuredClone(draft);
  const sections: { section: NarrativeSection; markdown: string }[] = [];
  for (const op of ops) {
    switch (op.type) {
      case "action.add": {
        const key = `A${d.nextActionSeq}`;
        d.actions.push({ key, title: op.title, ownerHint: null, ownerId: op.ownerId, due: op.due, dueHint: null });
        d.nextActionSeq += 1;
        break;
      }
      case "action.update":
        d.actions = d.actions.map((a) =>
          a.key === op.key
            ? {
                ...a,
                title: op.title ?? a.title,
                ownerId: op.ownerId ?? a.ownerId,
                due: op.due ?? a.due,
                dueHint: op.due ? null : a.dueHint,
              }
            : a,
        );
        break;
      case "action.delete":
        d.actions = d.actions.filter((a) => a.key !== op.key);
        break;
      case "person.map":
        d = mapPerson(d, op.personKey, op.userId);
        break;
      case "recipient.add":
        if (!d.extraRecipients.includes(op.userId)) d.extraRecipients.push(op.userId);
        break;
      case "recipient.remove":
        d.extraRecipients = d.extraRecipients.filter((u) => u !== op.userId);
        d.people = d.people.map((p) => (p.userId === op.userId ? { ...p, userId: null } : p));
        break;
      case "meta.set":
        if (op.field === "attendees") {
          d.meta.attendees = op.value
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        } else {
          d.meta[op.field] = op.value;
        }
        break;
      case "section.replace":
        sections.push({ section: op.section, markdown: op.markdown });
        break;
    }
  }
  return { draft: d, sections };
}

/** One preview line per op (§6.3). */
export function describeOp(op: Op, draft: Draft): string {
  const who = (u: string | null | undefined) => (u ? `<@${u}>` : "—");
  const action = (key: string) => draft.actions.find((a) => a.key === key);
  switch (op.type) {
    case "action.add":
      return `+ new action: ${op.title} · ${who(op.ownerId)} · ${op.due ?? "—"}`;
    case "action.update": {
      const a = action(op.key);
      const parts: string[] = [];
      if (op.title !== undefined) parts.push(`title: ${a?.title ?? "—"} → ${op.title}`);
      if (op.ownerId !== undefined) parts.push(`owner: ${who(a?.ownerId)} → ${who(op.ownerId)}`);
      if (op.due !== undefined) parts.push(`due: ${a?.due ?? "—"} → ${op.due}`);
      return `${op.key} ${parts.join(", ")}`;
    }
    case "action.delete":
      return `− delete ${op.key}: ${action(op.key)?.title ?? ""}`;
    case "person.map": {
      const p = draft.people.find((x) => x.key === op.personKey);
      return `${p?.name ?? op.personKey} → ${who(op.userId)}`;
    }
    case "recipient.add":
      return `+ recipient ${who(op.userId)}`;
    case "recipient.remove":
      return `− recipient ${who(op.userId)}`;
    case "meta.set":
      return `${op.field}: ${String(draft.meta[op.field] ?? "—")} → ${op.value}`;
    case "section.replace":
      return `replace section ${op.section}`;
  }
}
