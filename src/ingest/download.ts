import type { WebClient } from "@slack/web-api";
import { downloadPrivate, filesInfo, type FileInfo } from "../slack/api/files.ts";

/** Always files.info first: event file objects may be partial [U]. */
export async function fetchUpload(
  client: WebClient,
  botToken: string,
  fileId: string,
): Promise<{ info: FileInfo; data: Buffer }> {
  const info = await filesInfo(client, fileId);
  const url = info.urlPrivateDownload ?? info.urlPrivate;
  if (!url) throw new Error("file has no download URL");
  return { info, data: await downloadPrivate(url, botToken) };
}
