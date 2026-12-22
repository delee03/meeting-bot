import type { Draft, DraftAction, Narrative } from "./draft.ts";

// Canvas markdown the bot writes, and parsing of the live canvas read-back.

export type SectionId = keyof Narrative | "details" | "actions";
export const NARRATIVE: (keyof Narrative)[] = ["summary", "decisions", "openIssues"];

export const HEADINGS: Record<SectionId, string> = {
  summary: "Tóm tắt",
  decisions: "Quyết định",
  openIssues: "Vấn đề còn mở",
  details: "Thông tin cuộc họp",
  actions: "Công việc",
};
const SECTION_IDS: SectionId[] = [...NARRATIVE, "details", "actions"];

const L = {
  date: "Ngày",
  host: "Chủ trì",
  attendees: "Người tham dự",
  none: "Không có",
  noActions: "Không có công việc",
  confirmed: "Xác nhận bởi",
  at: "lúc",
  due: "hạn",
} as const;

export const UNTITLED = "Biên bản cuộc họp";

// Canvas mention syntax is unverified until M0; if it does not render, change it here.
const mention = (userId: string) => `![](@${userId})`;

export function renderSection(id: SectionId, body: string): string {
  return `## ${HEADINGS[id]}\n\n${body.trim() || L.none}\n`;
}

/** Draft canvas content: the narrative sections only (§6.2). */
export function renderNarrative(n: Narrative): string {
  return NARRATIVE.map((id) => renderSection(id, n[id])).join("\n");
}

export function renderDetails(
  draft: Draft,
  confirmedBy: string | null,
  confirmedAt: string | null,
): string {
  const lines = [
    `- ${L.date}: ${draft.meta.date ?? "—"}`,
    `- ${L.host}: ${draft.meta.hostName ?? "—"}`,
    `- ${L.attendees}: ${draft.meta.attendees.length ? draft.meta.attendees.join(", ") : "—"}`,
  ];
  if (confirmedBy)
    lines.push(`- ${L.confirmed} ${mention(confirmedBy)} ${L.at} ${confirmedAt ?? ""}`.trimEnd());
  return renderSection("details", lines.join("\n"));
}

export function renderActions(draft: Draft): string {
  if (draft.actions.length === 0) return renderSection("actions", L.noActions);
  const line = (a: DraftAction) =>
    `- ${a.key}: ${a.title} — ${a.ownerId ? mention(a.ownerId) : "—"} — ${L.due} ${a.due ?? "—"}`;
  return renderSection("actions", draft.actions.map(line).join("\n"));
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
    const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
  });
}

/**
 * Canvas read-back as markdown-ish text that keeps headings and bullets. The read-back format
 * is unverified until M0, so HTML is converted and markdown passes through.
 */
export function canvasToText(raw: string): string {
  if (!/<(html|body|h[1-6]|p|ul|li|div)\b/i.test(raw))
    return raw.replace(/\r\n?/g, "\n").normalize("NFC");
  const s = raw
    .replace(/\r\n?/g, "\n")
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "")
    .replace(
      /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
      (_m, n: string, t: string) =>
        `\n${"#".repeat(Math.min(Number(n), 3))} ${t.replace(/<[^>]+>/g, "").trim()}\n`,
    )
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/li>/gi, "")
    .replace(/<\/(p|div|ul|ol|blockquote|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(s)
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .normalize("NFC");
}

const norm = (s: string) => s.normalize("NFC").replace(/[*_`]/g, "").trim().toLocaleLowerCase();

/** Map a heading text to a known (Vietnamese) section. */
export function matchHeading(text: string): SectionId | null {
  const t = norm(text);
  return SECTION_IDS.find((id) => norm(HEADINGS[id]) === t) ?? null;
}

/**
 * Body text per known h1–h3 heading. Unknown headings stay inside the section above them,
 * so user-added subheadings are kept.
 */
export function parseCanvas(raw: string): Partial<Record<SectionId, string>> {
  const sections: Partial<Record<SectionId, string[]>> = {};
  let current: SectionId | null = null;
  for (const line of canvasToText(raw).split("\n")) {
    const m = /^#{1,3}\s+(.+?)\s*#*\s*$/.exec(line);
    const id = m?.[1] ? matchHeading(m[1]) : null;
    if (id && !sections[id]) {
      current = id;
      sections[id] = [];
    } else if (current) sections[current]?.push(line);
  }
  return Object.fromEntries(
    Object.entries(sections).map(([id, lines]) => [id, lines.join("\n").trim()]),
  );
}

/** Narrative sections only, so the bot's Details/Actions blocks never show up as user edits (D32). */
export function narrativeOf(raw: string): Narrative {
  const p = parseCanvas(raw);
  return { summary: p.summary ?? "", decisions: p.decisions ?? "", openIssues: p.openIssues ?? "" };
}
