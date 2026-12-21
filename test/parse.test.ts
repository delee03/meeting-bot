import { describe, expect, it } from "vitest";
import { canvasToText, matchHeading, narrativeOf, parseCanvas } from "../src/canvas/parse.ts";
import { renderActions, renderDetails, renderNarrative } from "../src/draft/render-canvas.ts";
import { makeDraft } from "./helpers.ts";

describe("parseCanvas", () => {
  it("round-trips the bot's own markdown", () => {
    const md = renderNarrative({ summary: "One.\n\nTwo.", decisions: "- D1", openIssues: "" }, "en");
    const p = parseCanvas(md);
    expect(p.missing).toEqual([]);
    expect(p.sections.summary).toBe("One.\n\nTwo.");
    expect(p.sections.decisions).toBe("- D1");
    expect(p.sections.openIssues).toBe("None");
  });

  it("keeps unknown headings inside the section above and reports missing ones", () => {
    const p = parseCanvas("intro\n## Summary\ntext\n### Notes\nmore\n## Decisions\n- d");
    expect(p.preamble).toBe("intro");
    expect(p.sections.summary).toBe("text\n### Notes\nmore");
    expect(p.missing).toEqual(["openIssues"]);
    expect(narrativeOf(p).openIssues).toBe("");
  });

  it("parses HTML read-back and Vietnamese headings", () => {
    const html =
      "<html><body><h1>Thông tin cuộc họp</h1><ul><li>Ngày: —</li></ul><h2>Tóm tắt</h2><p>Nội dung &amp; ý chính</p>" +
      "<h2>Quyết định</h2><ul><li>Một</li><li>Hai</li></ul><h2>Vấn đề còn mở</h2><p>Không có</p></body></html>";
    const p = parseCanvas(html);
    expect(p.sections.details).toBe("- Ngày: —");
    expect(p.sections.summary).toBe("Nội dung & ý chính");
    expect(p.sections.decisions).toBe("- Một\n- Hai");
    expect(p.missing).toEqual([]);
  });

  it("separates the bot's Details and Actions blocks from the narrative", () => {
    const d = makeDraft();
    const md = [renderDetails(d, "U1", "2026-12-21T10:00:00Z"), renderNarrative({ summary: "S", decisions: "- D", openIssues: "- O" }, "en"), renderActions(d)].join("\n");
    const p = parseCanvas(md);
    expect(narrativeOf(p)).toEqual({ summary: "S", decisions: "- D", openIssues: "- O" });
    expect(p.sections.actions).toContain("A1: Update API docs");
    expect(p.sections.details).toContain("Confirmed by ![](@U1)");
  });
});

describe("helpers", () => {
  it("matches headings case-insensitively with emphasis", () => {
    expect(matchHeading("**open ISSUES**")).toBe("openIssues");
    expect(matchHeading("Random")).toBeNull();
  });

  it("passes markdown through", () => {
    expect(canvasToText("## A\r\nb")).toBe("## A\nb");
  });
});
