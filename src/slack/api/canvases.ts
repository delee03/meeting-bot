/**
 * Canvas API adapters. Method names come from the plan; request and response shapes are
 * UNVERIFIED [U] until the M0 spike (scripts/spike-canvas.ts). Keep every canvas call here so
 * fixes after M0 stay in one file.
 */
import type { WebClient } from "@slack/web-api";

export type CanvasChange =
  | { operation: "insert_at_start" | "insert_at_end"; document_content: { type: "markdown"; markdown: string } }
  | {
      operation: "insert_after" | "insert_before" | "replace";
      section_id?: string;
      document_content: { type: "markdown"; markdown: string };
    }
  | { operation: "delete"; section_id: string }
  | { operation: "rename"; title_content: { type: "markdown"; markdown: string } };

const md = (markdown: string) => ({ type: "markdown" as const, markdown });

function str(v: unknown, what: string): string {
  if (typeof v !== "string" || !v) throw new Error(`unexpected response: missing ${what}`);
  return v;
}

/** canvases.create [V method, U response field canvas_id]. */
export async function createCanvas(client: WebClient, title: string, markdown: string): Promise<string> {
  const r = await client.apiCall("canvases.create", { title, document_content: md(markdown) });
  return str(r.canvas_id ?? (r as { id?: unknown }).id, "canvas_id");
}

export async function editCanvas(client: WebClient, canvasId: string, changes: CanvasChange[]): Promise<void> {
  await client.apiCall("canvases.edit", { canvas_id: canvasId, changes });
}

export const insertAtStart = (markdown: string): CanvasChange => ({
  operation: "insert_at_start",
  document_content: md(markdown),
});
export const insertAtEnd = (markdown: string): CanvasChange => ({
  operation: "insert_at_end",
  document_content: md(markdown),
});
/** Without section_id this is a whole-document replace [U]. */
export const replace = (markdown: string, sectionId?: string): CanvasChange => ({
  operation: "replace",
  ...(sectionId ? { section_id: sectionId } : {}),
  document_content: md(markdown),
});
export const rename = (title: string): CanvasChange => ({ operation: "rename", title_content: md(title) });

/** canvases.sections.lookup [U]: expected to return section IDs only. */
export async function lookupSections(
  client: WebClient,
  canvasId: string,
  criteria: { section_types?: string[]; contains_text?: string },
): Promise<string[]> {
  const r = await client.apiCall("canvases.sections.lookup", { canvas_id: canvasId, criteria });
  const sections = (r.sections ?? []) as { id?: string }[];
  return sections.map((s) => s.id).filter((id): id is string => typeof id === "string");
}

/** canvases.access.set [U]. Used for the lock (D21) and the conditional grants (D34). */
export async function setCanvasAccess(
  client: WebClient,
  canvasId: string,
  accessLevel: "read" | "write",
  target: { user_ids?: string[]; channel_ids?: string[] },
): Promise<void> {
  await client.apiCall("canvases.access.set", { canvas_id: canvasId, access_level: accessLevel, ...target });
}

export async function deleteCanvas(client: WebClient, canvasId: string): Promise<void> {
  await client.apiCall("canvases.delete", { canvas_id: canvasId });
}
