import { describe, expect, it } from "vitest";
import {
  canvasToText,
  matchHeading,
  narrativeOf,
  parseCanvas,
  renderActions,
  renderDetails,
  renderNarrative,
} from "../src/canvas.ts";
import { makeDraft } from "./helpers.ts";

describe("parseCanvas", () => {
  it("round-trips the bot's own markdown", () => {
    const md = renderNarrative(
      { summary: "One.\n\nTwo.", decisions: "- D1", openIssues: "" },
      "en",
    );
    expect(parseCanvas(md)).toEqual({
      summary: "One.\n\nTwo.",
      decisions: "- D1",
      openIssues: "None",
    });
  });

  it("keeps unknown headings inside the section above; a missing section is empty", () => {
    const md = "intro\n## Summary\ntext\n### Notes\nmore\n## Decisions\n- d";
    expect(narrativeOf(md)).toEqual({
      summary: "text\n### Notes\nmore",
      decisions: "- d",
      openIssues: "",
    });
  });

  it("parses HTML read-back and Vietnamese headings", () => {
    const html =
      "<html><body><h1>Thông tin cuộc họp</h1><ul><li>Ngày: —</li></ul><h2>Tóm tắt</h2><p>Nội dung &amp; ý chính</p>" +
      "<h2>Quyết định</h2><ul><li>Một</li><li>Hai</li></ul><h2>Vấn đề còn mở</h2><p>Không có</p></body></html>";
    expect(parseCanvas(html)).toEqual({
      details: "- Ngày: —",
      summary: "Nội dung & ý chính",
      decisions: "- Một\n- Hai",
      openIssues: "Không có",
    });
  });

  it("separates the bot's Details and Actions blocks from the narrative", () => {
    const d = makeDraft();
    const md = [
      renderDetails(d, "U1", "2026-12-21T10:00:00Z"),
      renderNarrative({ summary: "S", decisions: "- D", openIssues: "- O" }, "en"),
      renderActions(d),
    ].join("\n");
    const p = parseCanvas(md);
    expect(narrativeOf(md)).toEqual({ summary: "S", decisions: "- D", openIssues: "- O" });
    expect(p.actions).toContain("A1: Update API docs");
    expect(p.details).toContain("Confirmed by ![](@U1)");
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
