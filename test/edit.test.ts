import { describe, expect, it } from "vitest";
import {
  allowedUserIds,
  applyOps,
  describeOp,
  mentionsIn,
  sectionHash,
  validateOps,
  type RawOp,
} from "../src/edit.ts";
import { makeDraft, must } from "./helpers.ts";

const raw = (o: Partial<RawOp> & Pick<RawOp, "type">): RawOp => ({
  key: null,
  personKey: null,
  userId: null,
  title: null,
  ownerId: null,
  due: null,
  field: null,
  value: null,
  section: null,
  markdown: null,
  ...o,
});

describe("allowed users", () => {
  it("collects mentions and IDs already on the draft", () => {
    expect(mentionsIn("give it to <@U3> and <@U4|lan> and <@U3>")).toEqual(["U3", "U4"]);
    const d = makeDraft({ extraRecipients: ["U9"] });
    expect(allowedUserIds(d, "for <@U3>")).toEqual(["U3", "U9"]);
  });
});

describe("validateOps", () => {
  const d = makeDraft();
  it("accepts valid ops and rejects unknown keys, unmentioned users and bad dates", () => {
    const { ops, notApplied } = validateOps(
      [
        raw({ type: "action.add", title: "QA plan", ownerId: "U3", due: "2026-12-29" }),
        raw({ type: "action.update", key: "A9", title: "x" }),
        raw({ type: "action.update", key: "A1", ownerId: "U7" }),
        raw({ type: "action.update", key: "A1", due: "Dec 29" }),
        raw({ type: "person.map", personKey: "P1", userId: "U3" }),
        raw({ type: "meta.set", field: "date", value: "2026-12-22" }),
        raw({ type: "section.replace", section: "summary", markdown: "One sentence." }),
        raw({ type: "recipient.add", userId: "U8" }),
      ],
      d,
      ["U3"],
    );
    expect(ops.map((o) => o.type)).toEqual([
      "action.add",
      "person.map",
      "meta.set",
      "section.replace",
    ]);
    expect(notApplied).toEqual([
      "action.update A9: unknown action",
      "action.update A1: owner must be @mentioned",
      "action.update A1: invalid date",
      "recipient.add: user must be @mentioned",
    ]);
  });
});

describe("applyOps", () => {
  it("applies structured ops without mutating the input and returns section replacements", () => {
    const d = makeDraft();
    const { draft, sections } = applyOps(d, [
      { type: "action.add", title: "QA plan", ownerId: "U3", due: "2026-12-29" },
      { type: "action.update", key: "A1", due: "2026-12-25" },
      { type: "action.delete", key: "A2" },
      { type: "person.map", personKey: "P2", userId: "U2" },
      { type: "recipient.add", userId: "U5" },
      { type: "meta.set", field: "attendees", value: "A, B ,," },
      { type: "section.replace", section: "summary", markdown: "New." },
    ]);
    expect(draft.actions.map((a) => `${a.key}:${a.ownerId}:${a.due}`)).toEqual([
      "A1:U2:2026-12-25",
      "A3:U3:2026-12-29",
    ]);
    expect(draft.nextActionSeq).toBe(4);
    expect(draft.extraRecipients).toEqual(["U5"]);
    expect(draft.meta.attendees).toEqual(["A", "B"]);
    expect(sections).toEqual([{ section: "summary", markdown: "New." }]);
    expect(d.actions).toHaveLength(2);
  });

  it("recipient.remove also unmaps people", () => {
    const d = makeDraft({ extraRecipients: ["U2"] });
    must(d.people[0]).userId = "U2";
    const { draft } = applyOps(d, [{ type: "recipient.remove", userId: "U2" }]);
    expect(draft.extraRecipients).toEqual([]);
    expect(must(draft.people[0]).userId).toBeNull();
  });

  it("describes ops for the preview", () => {
    const d = makeDraft();
    expect(describeOp({ type: "action.update", key: "A1", ownerId: "U2" }, d)).toBe(
      "A1 owner: — → <@U2>",
    );
    expect(describeOp({ type: "action.delete", key: "A2" }, d)).toBe("− delete A2: Notify support");
  });

  it("hashes sections stably across NFC and whitespace", () => {
    expect(sectionHash(" Tóm tắt\n")).toBe(sectionHash("To\u0301m ta\u0306\u0301t"));
  });
});
