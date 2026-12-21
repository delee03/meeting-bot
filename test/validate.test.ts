import { describe, expect, it } from "vitest";
import { validateDraft } from "../src/draft.ts";
import { makeDraft } from "./helpers.ts";

describe("validateDraft", () => {
  it("blocks actions without owner or due date and missing recipients", () => {
    const v = validateDraft(makeDraft());
    expect(v.ok).toBe(false);
    expect(v.problems).toEqual([
      "A1 needs owner",
      "A2 needs owner and due date",
      "Pick at least one recipient",
    ]);
  });

  it("passes when every action is complete and there is a recipient", () => {
    const d = makeDraft({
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
    expect(validateDraft(d).ok).toBe(true);
  });

  it("allows zero actions and blocks a pending edit", () => {
    const d = makeDraft({ actions: [], extraRecipients: ["U1"] });
    expect(validateDraft(d).ok).toBe(true);
    expect(validateDraft(d, { pendingEdit: true }).problems).toEqual([
      "Apply or discard the pending edit first",
    ]);
  });
});
