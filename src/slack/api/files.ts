import type { WebClient } from "@slack/web-api";

export interface FileInfo {
  id: string;
  name: string | null;
  title: string | null;
  filetype: string | null;
  size: number | null;
  permalink: string | null;
  urlPrivateDownload: string | null;
  urlPrivate: string | null;
}

/** files.info [V method]; field names for canvases are [U]. */
export async function filesInfo(client: WebClient, fileId: string): Promise<FileInfo> {
  const r = await client.files.info({ file: fileId });
  const f = (r.file ?? {}) as Record<string, unknown>;
  const s = (k: string) => (typeof f[k] === "string" ? (f[k] as string) : null);
  return {
    id: s("id") ?? fileId,
    name: s("name"),
    title: s("title"),
    filetype: s("filetype"),
    size: typeof f.size === "number" ? f.size : null,
    permalink: s("permalink"),
    urlPrivateDownload: s("url_private_download"),
    urlPrivate: s("url_private"),
  };
}

const MAX_BYTES = 20 * 1024 * 1024;

/** Download a private file URL with the bot token. Never logs the token or the content. */
export async function downloadPrivate(url: string, botToken: string): Promise<Buffer> {
  const host = new URL(url).hostname;
  if (!host.endsWith(".slack.com") && !host.endsWith(".slack-edge.com")) {
    throw new Error(`refusing to send the bot token to ${host}`);
  }
  const res = await fetch(url, { headers: { Authorization: `Bearer ${botToken}` }, redirect: "follow" });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error("file too large");
  // A Slack login page instead of the file means the token lacks files:read.
  if (type.includes("text/html") && buf.subarray(0, 512).toString("utf8").includes("<title>Slack</title>")) {
    throw new Error("download returned the Slack login page (missing files:read?)");
  }
  return buf;
}
