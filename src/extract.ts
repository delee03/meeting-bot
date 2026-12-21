export type SupportedType = "txt" | "md" | "docx";

const MIN_TEXT_CHARS = 40;

/** Type by extension plus Slack `filetype` (D7). .vtt and everything else is unsupported. */
export function detectType(
  fileName: string | null,
  slackFiletype: string | null,
): SupportedType | null {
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

/** UTF-8 only; TextDecoder drops a leading BOM. Vietnamese text is NFC-normalised. */
export function decodeText(buf: Uint8Array): string {
  return new TextDecoder().decode(buf).replace(/\r\n?/g, "\n").normalize("NFC");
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
