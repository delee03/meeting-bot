import { describe, expect, it } from "vitest";
import { layoutCard, truncate, type Block } from "../src/slack/ui/blocks.ts";
import { parseAid } from "../src/slack/ui/card.ts";
import { decodeText, detectType, isTooShort } from "../src/ingest/extract.ts";
import { parseFaults, shouldFail } from "../src/faults.ts";

const b = (n: number): Block[] => Array.from({ length: n }, (_, i) => ({ type: "section", i }));

describe("layoutCard", () => {
  it("keeps a small card in one message", () => {
    expect(layoutCard(b(5), b(10), b(3)).map((m) => m.length)).toEqual([18]);
  });
  it("moves the body to follow-up messages of at most 50 blocks", () => {
    expect(layoutCard(b(8), b(120), b(3)).map((m) => m.length)).toEqual([11, 50, 50, 20]);
  });
});

describe("misc", () => {
  it("parses action ids", () => {
    expect(parseAid("wf02:owner:12:A3")).toEqual({ prefix: "wf02:owner", meetingId: 12, key: "A3" });
    expect(parseAid("wf02:retry_draft:7")).toEqual({ prefix: "wf02:retry_draft", meetingId: 7, key: null });
    expect(parseAid("other")).toBeNull();
  });
  it("truncates", () => {
    expect(truncate("abcdef", 4)).toBe("abc…");
  });
  it("detects supported types", () => {
    expect(detectType("a.TXT", null)).toBe("txt");
    expect(detectType("a.docx", "docx")).toBe("docx");
    expect(detectType("a.vtt", "text")).toBeNull();
    expect(detectType("a.pdf", "pdf")).toBeNull();
  });
  it("decodes UTF-8 BOM, UTF-16 and normalises to NFC", () => {
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a]))).toBe("a\n");
    const u16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Đức", "utf16le")]);
    expect(decodeText(u16)).toBe("Đức");
    expect(decodeText(Buffer.from("To\u0301m"))).toBe("Tóm");
    expect(isTooShort("  short  ")).toBe(true);
  });
  it("matches fault specs", () => {
    const f = parseFaults("dm:U3, item:A2,lock");
    expect(shouldFail("dm", "U3", f)).toBe(true);
    expect(shouldFail("dm", "U2", f)).toBe(false);
    expect(shouldFail("lock", undefined, f)).toBe(true);
    expect(shouldFail("list", undefined, f)).toBe(false);
  });
});
