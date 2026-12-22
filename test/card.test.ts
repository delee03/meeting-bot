import { describe, expect, it } from "vitest";
import {
  changesModal,
  layoutCard,
  parseAid,
  renderCard,
  renderPreview,
  truncate,
} from "../src/card.ts";
import { shouldFail } from "../src/config.ts";
import type { Meeting } from "../src/store.ts";
import { decodeText, detectType, isTooShort } from "../src/extract.ts";
import { makeDraft } from "./helpers.ts";

const n = (k: number) => Array.from({ length: k }, (_, i) => i);

const row = (draft = makeDraft(), over: Partial<Meeting> = {}) =>
  ({
    id: 7,
    state: "DRAFT",
    draft,
    draft_version: 3,
    file_name: "notes.txt",
    canvas_url: "https://x.slack.com/docs/F1",
    pending_edit: null,
    ...over,
  }) as Meeting;

const actionIds = (blocks: unknown) =>
  [...JSON.stringify(blocks).matchAll(/"action_id":"([^"]+)"/g)].map((m) => m[1]);

describe("layoutCard", () => {
  it("keeps a small card in one message", () => {
    expect(layoutCard(n(5), n(10), n(3)).map((m) => m.length)).toEqual([18]);
  });
  it("moves the body to follow-up messages of at most 50 blocks", () => {
    expect(layoutCard(n(8), n(120), n(3)).map((m) => m.length)).toEqual([11, 50, 50, 20]);
  });
});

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
    expect(ids).toContain("wf02:owner:7:A1");
    expect(JSON.stringify(renderCard(row(ok)))).toContain('"value":"7:3"');
  });

  it("splits a large card into messages of at most 50 blocks", () => {
    const actions = n(40).map((i) => ({
      key: `A${i + 1}`,
      title: `T${i}`,
      ownerHint: null,
      ownerId: null,
      due: null,
      dueHint: null,
    }));
    const msgs = renderCard(row(makeDraft({ actions })));
    expect(msgs.length).toBeGreaterThan(1);
    expect(msgs.every((m) => m.length <= 50)).toBe(true);
  });

  it("escapes user text so it cannot mention or link", () => {
    const d = makeDraft();
    d.actions[0]!.title = "<!channel> ping";
    expect(JSON.stringify(renderCard(row(d)))).toContain("&lt;!channel&gt; ping");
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
    expect(parseAid("wf02:owner:12:A3")).toEqual({
      prefix: "wf02:owner",
      meetingId: 12,
      key: "A3",
    });
    expect(parseAid("wf02:retry_draft:7")).toEqual({
      prefix: "wf02:retry_draft",
      meetingId: 7,
      key: null,
    });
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
