import { describe, expect, it } from "vitest";
import { deriveOutcome } from "../src/publish.ts";
import type { Delivery, Item, Step } from "../src/store.ts";

type Steps = Pick<Step, "step" | "status">[];
type Deliveries = Pick<Delivery, "kind" | "status">[];
type Items = Pick<Item, "status">[];

const okSteps: Steps = [
  { step: "lock", status: "ok" },
  { step: "canvas_write", status: "ok" },
  { step: "list", status: "ok" },
];
const allSent: Deliveries = [
  { kind: "recipient", status: "sent" },
  { kind: "recipient", status: "sent" },
  { kind: "assignee", status: "sent" },
];
const allCreated: Items = [{ status: "created" }, { status: "created" }];

const outcome = (steps: Steps, deliveries: Deliveries, items: Items, actionCount: number) =>
  deriveOutcome({ steps, deliveries, items, draft: { actions: Array(actionCount).fill(null) } });

const state = (steps = okSteps, deliveries = allSent, items = allCreated, actionCount = 2) =>
  outcome(steps, deliveries, items, actionCount).state;

describe("deriveOutcome", () => {
  it("is PUBLISHED_ASSIGNED when everything succeeded", () => {
    const o = outcome(okSteps, allSent, allCreated, 2);
    expect(o.state).toBe("PUBLISHED_ASSIGNED");
    expect([
      o.recipientsSent,
      o.recipientsTotal,
      o.itemsCreated,
      o.itemsTotal,
      o.assigneesSent,
      o.assigneesTotal,
    ]).toEqual([2, 2, 2, 2, 1, 1]);
  });

  it("is PUBLISH_FAILED when lock or canvas_write is not ok", () => {
    expect(state([{ step: "lock", status: "failed" }])).toBe("PUBLISH_FAILED");
    expect(
      state([
        { step: "lock", status: "ok" },
        { step: "canvas_write", status: "pending" },
      ]),
    ).toBe("PUBLISH_FAILED");
  });

  it("is PUBLISH_INCOMPLETE when a recipient DM failed", () => {
    const o = outcome(
      okSteps,
      [
        { kind: "recipient", status: "sent" },
        { kind: "recipient", status: "failed" },
      ],
      allCreated,
      2,
    );
    expect(o.state).toBe("PUBLISH_INCOMPLETE");
    expect(o.recipientsSent).toBe(1);
  });

  it("is PUBLISHED with no actions", () => {
    expect(state(okSteps.slice(0, 2), allSent.slice(0, 2), [], 0)).toBe("PUBLISHED");
  });

  it("is assignment incomplete on a failed list, item or assignee DM", () => {
    expect(state(okSteps.slice(0, 2))).toBe("PUBLISHED_ASSIGNMENT_INCOMPLETE");
    expect(state(okSteps, allSent, [{ status: "created" }, { status: "failed" }])).toBe(
      "PUBLISHED_ASSIGNMENT_INCOMPLETE",
    );
    expect(
      state(okSteps, [
        { kind: "recipient", status: "sent" },
        { kind: "assignee", status: "pending" },
      ]),
    ).toBe("PUBLISHED_ASSIGNMENT_INCOMPLETE");
  });

  it("needs list_access ok when the step exists (UAT-16)", () => {
    const access = (status: Step["status"]): Steps => [...okSteps, { step: "list_access", status }];
    expect(state(access("ok"))).toBe("PUBLISHED_ASSIGNED");
    expect(state(access("failed"))).toBe("PUBLISHED_ASSIGNMENT_INCOMPLETE");
    expect(state(access("pending"))).toBe("PUBLISHED_ASSIGNMENT_INCOMPLETE");
  });
});
