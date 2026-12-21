import type { WebClient } from "@slack/web-api";
import { editCanvas, insertAtEnd, insertAtStart, lookupSections, replace } from "../slack/api/canvases.ts";

/** Find the section ID of a bot heading [U: criteria shape, h2 section type name]. */
export async function findHeading(client: WebClient, canvasId: string, headingText: string): Promise<string | null> {
  const ids = await lookupSections(client, canvasId, { section_types: ["h2"], contains_text: headingText });
  return ids[0] ?? null;
}

/**
 * Replace a narrative section (heading + body). Whether `replace` with a section_id covers the
 * heading only or the whole section is [U]; if M0 shows heading-only, switch this to a whole
 * document replace rebuilt from the read-back (`replaceWholeDocument`).
 */
export async function replaceSection(
  client: WebClient,
  canvasId: string,
  headingText: string,
  markdownWithHeading: string,
): Promise<void> {
  const id = await findHeading(client, canvasId, headingText);
  if (!id) throw new Error(`section "${headingText}" not found in canvas`);
  await editCanvas(client, canvasId, [replace(markdownWithHeading, id)]);
}

export async function replaceWholeDocument(client: WebClient, canvasId: string, markdown: string): Promise<void> {
  await editCanvas(client, canvasId, [replace(markdown)]);
}

/** Replace the bot's block if present (retry-safe), else insert it at the start or end. */
export async function upsertBotBlock(
  client: WebClient,
  canvasId: string,
  headingText: string,
  markdownWithHeading: string,
  where: "start" | "end",
): Promise<"replaced" | "inserted"> {
  const id = await findHeading(client, canvasId, headingText);
  if (id) {
    await editCanvas(client, canvasId, [replace(markdownWithHeading, id)]);
    return "replaced";
  }
  await editCanvas(client, canvasId, [where === "start" ? insertAtStart(markdownWithHeading) : insertAtEnd(markdownWithHeading)]);
  return "inserted";
}
