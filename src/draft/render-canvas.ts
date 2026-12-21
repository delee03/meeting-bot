import type { Draft, DraftAction, Lang, Narrative } from "./model.ts";

export type SectionId = "summary" | "decisions" | "openIssues" | "details" | "actions";
export const NARRATIVE_SECTIONS: SectionId[] = ["summary", "decisions", "openIssues"];

export const HEADINGS: Record<Lang, Record<SectionId, string>> = {
  en: {
    summary: "Summary",
    decisions: "Decisions",
    openIssues: "Open issues",
    details: "Meeting details",
    actions: "Actions",
  },
  vi: {
    summary: "Tóm tắt",
    decisions: "Quyết định",
    openIssues: "Vấn đề còn mở",
    details: "Thông tin cuộc họp",
    actions: "Công việc",
  },
};

const LABELS = {
  en: {
    date: "Date",
    host: "Host",
    attendees: "Attendees",
    none: "None",
    noActions: "No actions",
    confirmed: "Confirmed by",
    at: "at",
    due: "due",
    untitled: "Meeting minutes",
  },
  vi: {
    date: "Ngày",
    host: "Chủ trì",
    attendees: "Người tham dự",
    none: "Không có",
    noActions: "Không có công việc",
    confirmed: "Xác nhận bởi",
    at: "lúc",
    due: "hạn",
    untitled: "Biên bản cuộc họp",
  },
} as const;

export function untitled(lang: Lang): string {
  return LABELS[lang].untitled;
}

export function heading(lang: Lang, id: SectionId): string {
  return `## ${HEADINGS[lang][id]}`;
}

export function renderSection(lang: Lang, id: SectionId, body: string): string {
  const b = body.trim();
  return `${heading(lang, id)}\n\n${b || LABELS[lang].none}\n`;
}

/** Draft canvas content at draft time: the three narrative sections only (§6.2). */
export function renderNarrative(n: Narrative, lang: Lang): string {
  return NARRATIVE_SECTIONS.map((id) => renderSection(lang, id, n[id as keyof Narrative])).join("\n");
}

/** Canvas mention syntax is unverified [U]; plain names are the fallback (USE_CANVAS_MENTIONS). */
export function mention(userId: string, plain = false): string {
  return plain ? `@${userId}` : `![](@${userId})`;
}

export function renderDetails(
  draft: Draft,
  confirmedBy: string | null,
  confirmedAt: string | null,
  opts: { plainMentions?: boolean } = {},
): string {
  const lang = draft.meta.language;
  const L = LABELS[lang];
  const lines = [
    `- ${L.date}: ${draft.meta.date ?? "—"}`,
    `- ${L.host}: ${draft.meta.hostName ?? "—"}`,
    `- ${L.attendees}: ${draft.meta.attendees.length ? draft.meta.attendees.join(", ") : "—"}`,
  ];
  if (confirmedBy) {
    lines.push(`- ${L.confirmed} ${mention(confirmedBy, opts.plainMentions)} ${L.at} ${confirmedAt ?? ""}`.trimEnd());
  }
  return renderSection(lang, "details", lines.join("\n"));
}

export function renderActions(draft: Draft, opts: { plainMentions?: boolean } = {}): string {
  const lang = draft.meta.language;
  const L = LABELS[lang];
  if (draft.actions.length === 0) return renderSection(lang, "actions", L.noActions);
  const line = (a: DraftAction) =>
    `- ${a.key}: ${a.title} — ${a.ownerId ? mention(a.ownerId, opts.plainMentions) : "—"} — ${L.due} ${a.due ?? "—"}`;
  return renderSection(lang, "actions", draft.actions.map(line).join("\n"));
}
