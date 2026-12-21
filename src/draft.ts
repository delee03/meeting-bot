import type { MinutesDraftOut } from "./llm.ts";

export type Lang = "vi" | "en";

interface DraftMeta {
  title: string | null;
  date: string | null;
  hostName: string | null;
  attendees: string[];
  language: Lang;
  sourceQuality: "ok" | "low";
  qualityNotes: string[];
  uncertain: string[];
}

export interface DraftAction {
  key: string;
  title: string;
  ownerHint: string | null;
  ownerId: string | null;
  due: string | null;
  dueHint: string | null;
}

interface DraftPerson {
  key: string;
  name: string;
  source: "host" | "attendee" | "mentioned" | "owner";
  userId: string | null;
}

/** Card data. The narrative (summary, decisions, open issues) lives in the canvas, not here. */
export interface Draft {
  meta: DraftMeta;
  actions: DraftAction[];
  people: DraftPerson[];
  extraRecipients: string[];
  nextActionSeq: number;
}

export interface Narrative {
  summary: string;
  decisions: string;
  openIssues: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(s: string | null | undefined): s is string {
  if (!s || !ISO_DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function clean(s: string | null | undefined): string | null {
  if (s === null || s === undefined) return null;
  const t = s.normalize("NFC").replace(/\s+/g, " ").trim();
  return t === "" ? null : t;
}

function cleanBlock(s: string): string {
  return s.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

function nameKey(s: string): string {
  return s.normalize("NFC").trim().toLocaleLowerCase().replace(/\s+/g, " ");
}

function dedupeNames(names: (string | null)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const n of names) {
    const c = clean(n);
    if (!c) continue;
    const k = nameKey(c);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

function bullets(items: { text: string }[]): string {
  return items
    .map((i) => clean(i.text))
    .filter((t): t is string => t !== null)
    .map((t) => `- ${t}`)
    .join("\n");
}

/** Normalise the LLM output (§4) into the internal draft and the canvas narrative. */
export function normaliseDraft(out: MinutesDraftOut): { draft: Draft; narrative: Narrative } {
  const host = clean(out.hostName);
  const attendees = dedupeNames(out.attendees);
  const mentioned = dedupeNames(out.otherPeopleMentioned).filter(
    (n) => !attendees.some((a) => nameKey(a) === nameKey(n)),
  );

  const actions: DraftAction[] = [];
  for (const a of out.actions) {
    const title = clean(a.title);
    if (!title) continue;
    const due = isIsoDate(a.dueDate) ? a.dueDate : null;
    actions.push({
      key: `A${actions.length + 1}`,
      title,
      ownerHint: clean(a.ownerName),
      ownerId: null,
      due,
      dueHint: due ? null : (clean(a.dueText) ?? clean(a.dueDate)),
    });
  }

  // People: host, attendees, mentioned, then action owners not already listed (D14).
  const people: DraftPerson[] = [];
  const add = (name: string, source: DraftPerson["source"]) => {
    if (people.some((p) => nameKey(p.name) === nameKey(name))) return;
    people.push({ key: `P${people.length + 1}`, name, source, userId: null });
  };
  if (host) add(host, "host");
  for (const n of attendees) add(n, "attendee");
  for (const n of mentioned) add(n, "mentioned");
  for (const a of actions) if (a.ownerHint) add(a.ownerHint, "owner");

  const draft: Draft = {
    meta: {
      title: clean(out.title),
      date: isIsoDate(out.meetingDate) ? out.meetingDate : null,
      hostName: host,
      attendees,
      language: out.language,
      sourceQuality: out.sourceQuality,
      qualityNotes: out.qualityNotes.map(clean).filter((s): s is string => s !== null),
      uncertain: out.uncertainPoints.map(clean).filter((s): s is string => s !== null),
    },
    actions,
    people,
    extraRecipients: [],
    nextActionSeq: actions.length + 1,
  };
  const narrative: Narrative = {
    summary: cleanBlock(out.summary),
    decisions: bullets(out.decisions),
    openIssues: bullets(out.openIssues),
  };
  return { draft, narrative };
}

/** Unique Slack user IDs that get the recipient DM (D14, D15). */
export function recipientIds(draft: Draft): string[] {
  const ids = new Set<string>();
  for (const p of draft.people) if (p.userId) ids.add(p.userId);
  for (const u of draft.extraRecipients) ids.add(u);
  return [...ids];
}

/** Names with no picked Slack user (no DM, no assignment). */
export function unmappedNames(draft: Draft): string[] {
  return draft.people.filter((p) => !p.userId).map((p) => p.name);
}

/**
 * Name-to-owner convenience (kept per run defaults): picking a user for a name also fills
 * empty owners of actions whose ownerHint is that name.
 */
export function mapPerson(draft: Draft, personKey: string, userId: string | null): Draft {
  const person = draft.people.find((p) => p.key === personKey);
  if (!person) return draft;
  const people = draft.people.map((p) => (p.key === personKey ? { ...p, userId } : p));
  const actions = userId
    ? draft.actions.map((a) =>
        !a.ownerId && a.ownerHint && nameKey(a.ownerHint) === nameKey(person.name)
          ? { ...a, ownerId: userId }
          : a,
      )
    : draft.actions;
  return { ...draft, people, actions };
}

/** Confirm gate (BR-10, D16): every action needs title, owner and due date; at least one recipient; no pending edit. */
export function validateDraft(
  draft: Draft,
  opts: { pendingEdit?: boolean } = {},
): { ok: boolean; problems: string[] } {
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
