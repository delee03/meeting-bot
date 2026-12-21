import { HEADINGS, type SectionId } from "../draft/render-canvas.ts";

export type ParsedCanvas = {
  /** Body text per known section (heading excluded). */
  sections: Partial<Record<SectionId, string>>;
  /** Narrative sections whose heading was not found (card warns). */
  missing: SectionId[];
  /** Text before the first known heading. */
  preamble: string;
};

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
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function looksLikeHtml(s: string): boolean {
  return /<(html|body|h[1-6]|p|ul|li|div)\b/i.test(s);
}

/**
 * Convert canvas HTML (read-back format is unverified [U]) to markdown-ish text that keeps
 * headings and bullets. Markdown input passes through unchanged.
 */
export function canvasToText(raw: string): string {
  if (!looksLikeHtml(raw)) return raw.replace(/\r\n?/g, "\n").normalize("NFC");
  let s = raw.replace(/\r\n?/g, "\n");
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, n: string, t: string) => {
    return `\n${"#".repeat(Math.min(Number(n), 3))} ${t.replace(/<[^>]+>/g, "").trim()}\n`;
  });
  s = s.replace(/<li\b[^>]*>/gi, "\n- ");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/li>/gi, "");
  s = s.replace(/<\/(p|div|ul|ol|blockquote|pre)>/gi, "\n");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  return s
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .normalize("NFC");
}

const norm = (s: string) =>
  s
    .normalize("NFC")
    .replace(/[*_`]/g, "")
    .trim()
    .toLocaleLowerCase();

/** Map a heading text to a known section in either language. */
export function matchHeading(text: string): SectionId | null {
  const t = norm(text);
  for (const lang of Object.keys(HEADINGS) as (keyof typeof HEADINGS)[]) {
    for (const [id, h] of Object.entries(HEADINGS[lang]) as [SectionId, string][]) {
      if (norm(h) === t) return id;
    }
  }
  return null;
}

/**
 * Split canvas text on the bot's known h1–h3 headings. Unknown headings stay inside the
 * section above them. A missing narrative heading means that section is empty.
 */
export function parseCanvas(raw: string): ParsedCanvas {
  const text = canvasToText(raw);
  const sections: Partial<Record<SectionId, string[]>> = {};
  const preamble: string[] = [];
  let current: SectionId | null = null;
  for (const line of text.split("\n")) {
    const m = /^#{1,3}\s+(.+?)\s*#*\s*$/.exec(line);
    const id = m ? matchHeading(m[1]!) : null;
    if (id && !sections[id]) {
      current = id;
      sections[id] = [];
      continue;
    }
    if (current) sections[current]!.push(line);
    else preamble.push(line);
  }
  const out: Partial<Record<SectionId, string>> = {};
  for (const [id, lines] of Object.entries(sections) as [SectionId, string[]][]) {
    out[id] = lines.join("\n").trim();
  }
  const missing = (["summary", "decisions", "openIssues"] as SectionId[]).filter((id) => out[id] === undefined);
  return { sections: out, missing, preamble: preamble.join("\n").trim() };
}

/** Narrative-only text, used for Show changes so the bot's Details/Actions are skipped (D32). */
export function narrativeOf(p: ParsedCanvas): Record<"summary" | "decisions" | "openIssues", string> {
  return {
    summary: p.sections.summary ?? "",
    decisions: p.sections.decisions ?? "",
    openIssues: p.sections.openIssues ?? "",
  };
}
