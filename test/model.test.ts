import { describe, expect, it } from "vitest";
import { isIsoDate, mapPerson, normaliseDraft, recipientIds, unmappedNames } from "../src/draft.ts";
import type { MinutesDraftOut } from "../src/llm.ts";
import { makeDraft, must } from "./helpers.ts";

const out: MinutesDraftOut = {
  title: "  Họp   sprint ",
  meetingDate: "2026-13-01",
  hostName: null,
  attendees: ["Lan", "lan ", "Đức"],
  otherPeopleMentioned: ["Thanh", "Đức"],
  sourceQuality: "ok",
  qualityNotes: [],
  summary: "Tóm tắt.\r\n",
  decisions: [{ text: "Đưa bản sửa vào 2.4", evidence: "" }],
  actions: [
    { title: "Cập nhật tài liệu", ownerName: "Hoa", dueDate: "thứ 6", dueText: null, evidence: "" },
    { title: " ", ownerName: null, dueDate: null, dueText: null, evidence: "" },
    { title: "Load test", ownerName: "Lan", dueDate: "2026-12-28", dueText: null, evidence: "" },
  ],
  openIssues: [],
  uncertainPoints: [],
};

describe("normaliseDraft", () => {
  const { draft, narrative } = normaliseDraft(out);

  it("cleans meta and rejects invalid dates", () => {
    expect(draft.meta.title).toBe("Họp sprint");
    expect(draft.meta.date).toBeNull();
    expect(draft.meta.attendees).toEqual(["Lan", "Đức"]);
  });

  it("keys actions, drops empty ones and keeps raw due phrases", () => {
    expect(draft.actions.map((a) => a.key)).toEqual(["A1", "A2"]);
    expect(must(draft.actions[0]).due).toBeNull();
    expect(must(draft.actions[0]).dueHint).toBe("thứ 6");
    expect(must(draft.actions[1]).due).toBe("2026-12-28");
    expect(draft.nextActionSeq).toBe(3);
  });

  it("lists people once: attendees, mentioned, owners", () => {
    expect(draft.people.map((p) => `${p.key}:${p.name}:${p.source}`)).toEqual([
      "P1:Lan:attendee",
      "P2:Đức:attendee",
      "P3:Thanh:mentioned",
      "P4:Hoa:owner",
    ]);
  });

  it("renders narrative bullets", () => {
    expect(narrative.summary).toBe("Tóm tắt.");
    expect(narrative.decisions).toBe("- Đưa bản sửa vào 2.4");
    expect(narrative.openIssues).toBe("");
  });
});

describe("mapPerson", () => {
  it("fills empty owners whose hint matches the name", () => {
    const d = mapPerson(makeDraft(), "P2", "U2");
    expect(must(d.people[1]).userId).toBe("U2");
    expect(must(d.actions[0]).ownerId).toBe("U2");
    expect(must(d.actions[1]).ownerId).toBeNull();
    expect(recipientIds(d)).toEqual(["U2"]);
    expect(unmappedNames(d)).toEqual(["Minh Tran"]);
  });

  it("does not overwrite an owner that was already picked", () => {
    const base = makeDraft();
    must(base.actions[0]).ownerId = "U9";
    expect(must(mapPerson(base, "P2", "U2").actions[0]).ownerId).toBe("U9");
  });
});

describe("isIsoDate", () => {
  it("accepts real dates only", () => {
    expect(isIsoDate("2026-02-28")).toBe(true);
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(isIsoDate("Dec 24")).toBe(false);
  });
});
