import { describe, expect, it } from "vitest";
import { changesModal, esc, parseAid, renderCard, renderPreview, truncate } from "../src/card.ts";
import { shouldFail } from "../src/config.ts";
import * as store from "../src/store.ts";
import type { Meeting } from "../src/store.ts";
import { decodeText, detectType, isTooShort } from "../src/extract.ts";
import { makeDraft, must } from "./helpers.ts";

const n = (k: number) => Array.from({ length: k }, (_, i) => i);

const row = (draft = makeDraft(), over: Partial<Meeting> = {}): Meeting => {
  store.resetStore();
  const m = must(
    store.createMeeting({
      file_id: "F1",
      file_name: "notes.txt",
      uploader_id: "U1",
      channel_id: "D1",
      thread_ts: "1.0",
    }),
  );
  return {
    ...m,
    id: 7,
    state: "DRAFT",
    draft,
    draft_version: 3,
    canvas_url: "https://x.slack.com/docs/F1",
    ...over,
  };
};

const actionIds = (blocks: unknown) =>
  [...JSON.stringify(blocks).matchAll(/"action_id":"([^"]+)"/g)].map((m) => m[1]);

describe("renderCard", () => {
  it("hides Confirm while the draft is invalid and shows it once valid", () => {
    expect(actionIds(renderCard(row()))).not.toContain("wf02:confirm:7");
    const ok = makeDraft({
      actions: [
        {
          key: "A1",
          title: "Docs",
          ownerHint: null,
          ownerId: "U2",
          due: "2026-12-24",
          dueHint: null,
        },
      ],
      extraRecipients: ["U1"],
    });
    const ids = actionIds(renderCard(row(ok)));
    expect(ids).toContain("wf02:confirm:7");
    expect(JSON.stringify(renderCard(row(ok)))).toContain('"value":"7:3"');
  });

  it("is read-only: only Show changes, Cancel and Confirm on a draft", () => {
    const ok = makeDraft({
      actions: [
        {
          key: "A1",
          title: "Docs",
          ownerHint: null,
          ownerId: "U2",
          due: "2026-12-24",
          dueHint: null,
        },
      ],
      extraRecipients: ["U1"],
    });
    expect(actionIds(renderCard(row(ok))).sort()).toEqual(
      ["wf02:cancel:7", "wf02:changes:7", "wf02:confirm:7"].sort(),
    );
    const json = JSON.stringify(renderCard(row(ok)));
    expect(json).not.toMatch(/users_select|datepicker/);
    expect(json).toContain("reply in this thread");
  });

  it("marks missing owner and due date and keeps many actions under 50 blocks", () => {
    const actions = n(60).map((i) => ({
      key: `A${i + 1}`,
      title: `Task number ${i} with a fairly long title to fill the section text`,
      ownerHint: null,
      ownerId: null,
      due: null,
      dueHint: null,
    }));
    const blocks = renderCard(row(makeDraft({ actions })));
    expect(blocks.length).toBeLessThanOrEqual(50);
    expect(JSON.stringify(blocks)).toContain(":warning: owner missing");
    expect(JSON.stringify(blocks)).toContain(":warning: due date missing");
  });

  it("escapes user text so it cannot mention or link", () => {
    const d = makeDraft();
    must(d.actions[0]).title = "<!channel> ping";
    expect(JSON.stringify(renderCard(row(d)))).toContain("&lt;!channel&gt; ping");
  });
  it("esc escapes only & < > (DM text)", () => {
    expect(esc("<https://x|click> & <!here>")).toBe("&lt;https://x|click&gt; &amp; &lt;!here&gt;");
  });
});

describe("renderPreview", () => {
  it("offers Apply/Discard only when there are ops", () => {
    const d = makeDraft();
    const narrative = { summary: "", decisions: "", openIssues: "" };
    const withOps = renderPreview(
      7,
      3,
      d,
      { ops: [{ type: "action.delete", key: "A2" }], summary: "s", notApplied: [] },
      narrative,
    );
    expect(actionIds(withOps)).toEqual(["wf02:apply:7", "wf02:discard:7"]);
    expect(
      actionIds(renderPreview(7, 3, d, { ops: [], summary: "s", notApplied: ["x"] }, narrative)),
    ).toEqual([]);
  });
});

describe("changesModal", () => {
  it("says so when nothing changed", () => {
    const same = { summary: "a", decisions: "b", openIssues: "" };
    expect(JSON.stringify(changesModal(same, same))).toContain("No changes");
  });
});

describe("misc", () => {
  it("parses action ids", () => {
    expect(parseAid("wf02:apply:12")).toEqual({ prefix: "wf02:apply", meetingId: 12 });
    expect(parseAid("wf02:retry_draft:7")).toEqual({ prefix: "wf02:retry_draft", meetingId: 7 });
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
  it("decodes UTF-8 (BOM dropped) and normalises to NFC", () => {
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a]))).toBe("a\n");
    expect(decodeText(Buffer.from("To\u0301m"))).toBe("Tóm");
    expect(isTooShort("  short  ")).toBe(true);
  });
  it("matches fault specs", () => {
    const spec = "dm:U3, item:A2,lock";
    expect(shouldFail(spec, "dm", "U3")).toBe(true);
    expect(shouldFail(spec, "dm", "U2")).toBe(false);
    expect(shouldFail(spec, "lock")).toBe(true);
    expect(shouldFail(spec, "list")).toBe(false);
  });
});
