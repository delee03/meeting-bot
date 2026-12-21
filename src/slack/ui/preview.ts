import { diffLines } from "diff";
import type { Draft } from "../../draft/model.ts";
import { describeOp } from "../../edit/apply.ts";
import type { NarrativeSection, Op } from "../../edit/validate.ts";
import { A, aid } from "./card.ts";
import { button, context, esc, section, truncate, type Block } from "./blocks.ts";

export function shortDiff(before: string, after: string, maxLines = 8): string {
  const lines: string[] = [];
  for (const part of diffLines(before, after)) {
    if (!part.added && !part.removed) continue;
    const sign = part.added ? "+" : "-";
    for (const l of part.value.split("\n").filter((x) => x !== "")) lines.push(`${sign} ${l}`);
  }
  const more = lines.length - maxLines;
  return lines.slice(0, maxLines).join("\n") + (more > 0 ? `\n… ${more} more lines` : "");
}

/** Edit preview message with Apply / Discard (§6.3). */
export function renderPreview(args: {
  meetingId: number;
  baseVersion: number;
  draft: Draft;
  ops: Op[];
  summary: string;
  notApplied: string[];
  narrative: Record<NarrativeSection, string>;
}): Block[] {
  const lines = args.ops.map((op) => {
    const line = esc(describeOp(op, args.draft)).replace(/&lt;@([UW][A-Z0-9]+)&gt;/g, "<@$1>");
    if (op.type !== "section.replace") return `• ${line}`;
    return `• ${line}\n\`\`\`${truncate(shortDiff(args.narrative[op.section], op.markdown), 1200)}\`\`\``;
  });
  const blocks: Block[] = [section(`*Proposed edit:* ${esc(args.summary)}`)];
  if (lines.length) blocks.push(section(truncate(lines.join("\n"), 2900)));
  else blocks.push(context("No changes could be made from this reply."));
  if (args.notApplied.length) blocks.push(context(truncate(`Not applied: ${esc(args.notApplied.join(" · "))}`, 1900)));
  if (args.ops.length) {
    blocks.push({
      type: "actions",
      elements: [
        button("Apply", aid(A.apply, args.meetingId), `${args.meetingId}:${args.baseVersion}`, { style: "primary" }),
        button("Discard", aid(A.discard, args.meetingId), String(args.meetingId)),
      ],
    });
  }
  return blocks;
}

export const previewStatus = (status: "Applied" | "Discarded" | "Superseded" | "Refused", note = ""): Block[] => [
  context(`Edit ${status.toLowerCase()}${note ? `: ${esc(note)}` : ""}.`),
];
