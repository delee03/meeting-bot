export type SupportedType = "txt" | "md" | "docx";

export const MIN_TEXT_CHARS = 40;

/** Type by extension plus Slack `filetype` (D7). .vtt and everything else is unsupported. */
export function detectType(fileName: string | null, slackFiletype: string | null): SupportedType | null {
  const ext = (fileName ?? "").toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  if (ext === "txt" || ext === "md" || ext === "docx") return ext;
  if (ext === "markdown") return "md";
  if (!ext) {
    if (slackFiletype === "text") return "txt";
    if (slackFiletype === "markdown") return "md";
    if (slackFiletype === "docx") return "docx";
  }
  return null;
}

/** Decode text: UTF-8 (BOM stripped) or UTF-16 LE/BE by BOM. NFC-normalised. */
export function decodeText(buf: Uint8Array): string {
  let text: string;
  if (buf[0] === 0xff && buf[1] === 0xfe) text = new TextDecoder("utf-16le").decode(buf.subarray(2));
  else if (buf[0] === 0xfe && buf[1] === 0xff) text = new TextDecoder("utf-16be").decode(buf.subarray(2));
  else {
    const start = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
    text = new TextDecoder("utf-8").decode(buf.subarray(start));
  }
  return text.replace(/\r\n?/g, "\n").normalize("NFC");
}

export async function extractText(type: SupportedType, buf: Buffer): Promise<string> {
  if (type === "docx") {
    const mammoth = await import("mammoth");
    const { value } = await mammoth.extractRawText({ buffer: buf });
    return value.replace(/\r\n?/g, "\n").normalize("NFC");
  }
  return decodeText(buf);
}

export function isTooShort(text: string): boolean {
  return text.replace(/\s+/g, "").length < MIN_TEXT_CHARS;
}
