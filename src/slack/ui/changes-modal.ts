import { diffLines } from "diff";
import { plain, section, truncate, type Block } from "./blocks.ts";

const SECTION_LABEL = { summary: "Summary", decisions: "Decisions", openIssues: "Open issues" } as const;
type S = keyof typeof SECTION_LABEL;

export function loadingView(): Record<string, unknown> {
  return {
    type: "modal",
    title: plain("Changes", 24),
    close: plain("Close", 24),
    blocks: [section("Loading…")],
  };
}

/** Per-section line diff of the AI draft vs the live canvas (D32). Narrative sections only. */
export function changesView(before: Record<S, string>, after: Record<S, string>): Record<string, unknown> {
  const blocks: Block[] = [];
  for (const s of Object.keys(SECTION_LABEL) as S[]) {
    const parts = diffLines(before[s].trim() + "\n", after[s].trim() + "\n");
    const lines: string[] = [];
    for (const p of parts) {
      if (!p.added && !p.removed) continue;
      const sign = p.added ? "+" : "-";
      for (const l of p.value.split("\n").filter((x) => x !== "")) lines.push(`${sign} ${l}`);
    }
    if (lines.length === 0) continue;
    blocks.push(section(`*${SECTION_LABEL[s]}*`));
    // Each code block ≤ 3000 chars incl. fences.
    let chunk: string[] = [];
    let len = 0;
    const flush = () => {
      if (chunk.length) blocks.push(section("```" + chunk.join("\n") + "```"));
      chunk = [];
      len = 0;
    };
    for (let i = 0; i < lines.length; i++) {
      const l = truncate(lines[i]!, 500);
      if (len + l.length + 1 > 2900) flush();
      if (blocks.length >= 98) {
        blocks.push(section(`… ${lines.length - i} more lines`));
        chunk = [];
        break;
      }
      chunk.push(l);
      len += l.length + 1;
    }
    flush();
    if (blocks.length >= 99) break;
  }
  if (blocks.length === 0) blocks.push(section("No changes to summary, decisions or open issues since the AI draft."));
  return { type: "modal", title: plain("Changes", 24), close: plain("Close", 24), blocks: blocks.slice(0, 100) };
}
