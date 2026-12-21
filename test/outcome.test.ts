import { describe, expect, it } from "vitest";
import { deriveOutcome, type OutcomeInput } from "../src/publish/outcome.ts";

const base = (over: Partial<OutcomeInput> = {}): OutcomeInput => ({
  steps: [
    { step: "lock", status: "ok" },
    { step: "canvas_write", status: "ok" },
    { step: "list", status: "ok" },
  ],
  deliveries: [
    { kind: "recipient", status: "sent" },
    { kind: "recipient", status: "sent" },
    { kind: "assignee", status: "sent" },
  ],
  items: [{ status: "created" }, { status: "created" }],
  actionCount: 2,
  grantCanvas: false,
  grantList: false,
  ...over,
});

describe("deriveOutcome", () => {
  it("is PUBLISHED_ASSIGNED when everything succeeded", () => {
    const o = deriveOutcome(base());
    expect(o.state).toBe("PUBLISHED_ASSIGNED");
    expect([o.recipientsSent, o.recipientsTotal, o.itemsCreated, o.itemsTotal, o.assigneesSent, o.assigneesTotal]).toEqual([2, 2, 2, 2, 1, 1]);
  });

  it("is PUBLISH_FAILED when lock or canvas_write is not ok", () => {
    expect(deriveOutcome(base({ steps: [{ step: "lock", status: "failed" }] })).state).toBe("PUBLISH_FAILED");
    expect(
      deriveOutcome(base({ steps: [{ step: "lock", status: "ok" }, { step: "canvas_write", status: "pending" }] })).state,
    ).toBe("PUBLISH_FAILED");
  });

  it("requires canvas_access only when the grant path is on", () => {
    expect(deriveOutcome(base({ grantCanvas: true })).state).toBe("PUBLISH_FAILED");
  });

  it("is PUBLISH_INCOMPLETE when a recipient DM failed", () => {
    const o = deriveOutcome(
      base({ deliveries: [{ kind: "recipient", status: "sent" }, { kind: "recipient", status: "failed" }] }),
    );
    expect(o.state).toBe("PUBLISH_INCOMPLETE");
    expect(o.recipientsSent).toBe(1);
  });

  it("is PUBLISHED with no actions", () => {
    expect(deriveOutcome(base({ actionCount: 0, items: [], steps: base().steps.slice(0, 2) })).state).toBe("PUBLISHED");
  });

  it("is assignment incomplete on a failed item, assignee DM or list_access", () => {
    expect(deriveOutcome(base({ items: [{ status: "created" }, { status: "failed" }] })).state).toBe(
      "PUBLISHED_ASSIGNMENT_INCOMPLETE",
    );
    expect(
      deriveOutcome(base({ deliveries: [{ kind: "recipient", status: "sent" }, { kind: "assignee", status: "pending" }] })).state,
    ).toBe("PUBLISHED_ASSIGNMENT_INCOMPLETE");
    expect(deriveOutcome(base({ grantList: true })).state).toBe("PUBLISHED_ASSIGNMENT_INCOMPLETE");
  });
});
