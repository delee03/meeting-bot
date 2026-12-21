import type { WebClient } from "@slack/web-api";
import { setCanvasAccess } from "../slack/api/canvases.ts";

/**
 * Lock the canvas after Confirm (D21, BR-12): uploader to read. M0 decides whether the
 * uploader's edit right comes from the user grant or the DM channel (LOCK_MODE) [U].
 */
export async function lockCanvas(
  client: WebClient,
  canvasId: string,
  mode: "user" | "channel",
  uploaderId: string,
  channelId: string,
): Promise<void> {
  await setCanvasAccess(
    client,
    canvasId,
    "read",
    mode === "user" ? { user_ids: [uploaderId] } : { channel_ids: [channelId] },
  );
}

/** Conditional grant (D34, §7.7). */
export async function grantCanvasRead(client: WebClient, canvasId: string, userIds: string[]): Promise<void> {
  if (userIds.length) await setCanvasAccess(client, canvasId, "read", { user_ids: userIds });
}

export async function grantCanvasWrite(client: WebClient, canvasId: string, userId: string): Promise<void> {
  await setCanvasAccess(client, canvasId, "write", { user_ids: [userId] });
}
