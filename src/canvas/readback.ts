import type { WebClient } from "@slack/web-api";
import { downloadPrivate, filesInfo } from "../slack/api/files.ts";
import { canvasToText, parseCanvas, type ParsedCanvas } from "./parse.ts";

/**
 * Live canvas read-back [U]: files.info on the canvas, then download url_private_download with
 * the bot token. Never cached; every caller reads again (§6.2).
 */
export async function readCanvasRaw(client: WebClient, botToken: string, canvasId: string): Promise<string> {
  const info = await filesInfo(client, canvasId);
  const url = info.urlPrivateDownload ?? info.urlPrivate;
  if (!url) throw new Error("canvas has no download URL");
  return (await downloadPrivate(url, botToken)).toString("utf8");
}

export async function readCanvas(
  client: WebClient,
  botToken: string,
  canvasId: string,
): Promise<{ text: string; parsed: ParsedCanvas; title: string | null; permalink: string | null }> {
  const info = await filesInfo(client, canvasId);
  const url = info.urlPrivateDownload ?? info.urlPrivate;
  if (!url) throw new Error("canvas has no download URL");
  const raw = (await downloadPrivate(url, botToken)).toString("utf8");
  return { text: canvasToText(raw), parsed: parseCanvas(raw), title: info.title, permalink: info.permalink };
}
