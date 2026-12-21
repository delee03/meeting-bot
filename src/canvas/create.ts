import type { WebClient } from "@slack/web-api";
import { createCanvas } from "../slack/api/canvases.ts";
import { filesInfo } from "../slack/api/files.ts";

export async function createDraftCanvas(
  client: WebClient,
  title: string,
  markdown: string,
): Promise<string> {
  return createCanvas(client, title, markdown);
}

/** Permalink via files.info(canvas_id).file.permalink [U]. */
export async function canvasPermalink(client: WebClient, canvasId: string): Promise<string> {
  const info = await filesInfo(client, canvasId);
  if (!info.permalink) throw new Error("canvas has no permalink");
  return info.permalink;
}
