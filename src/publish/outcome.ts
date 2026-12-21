import type { DeliveryRow, ListItemRow, MeetingState, StepName, StepRow } from "../db/repo.ts";

export interface OutcomeInput {
  steps: Pick<StepRow, "step" | "status">[];
  deliveries: Pick<DeliveryRow, "kind" | "status">[];
  items: Pick<ListItemRow, "status">[];
  actionCount: number;
  grantCanvas: boolean;
  grantList: boolean;
}

export interface Outcome {
  state: MeetingState;
  recipientsSent: number;
  recipientsTotal: number;
  itemsCreated: number;
  itemsTotal: number;
  assigneesSent: number;
  assigneesTotal: number;
}

/** Derived from step and delivery rows after every publish run, never set by hand (§2). */
export function deriveOutcome(i: OutcomeInput): Outcome {
  const ok = (s: StepName) => i.steps.some((r) => r.step === s && r.status === "ok");
  const rec = i.deliveries.filter((d) => d.kind === "recipient");
  const asg = i.deliveries.filter((d) => d.kind === "assignee");
  const counts = {
    recipientsSent: rec.filter((d) => d.status === "sent").length,
    recipientsTotal: rec.length,
    itemsCreated: i.items.filter((x) => x.status === "created").length,
    itemsTotal: i.actionCount,
    assigneesSent: asg.filter((d) => d.status === "sent").length,
    assigneesTotal: asg.length,
  };
  const canvasOk = ok("lock") && ok("canvas_write") && (!i.grantCanvas || ok("canvas_access"));
  if (!canvasOk) return { state: "PUBLISH_FAILED", ...counts };
  if (counts.recipientsSent < counts.recipientsTotal) return { state: "PUBLISH_INCOMPLETE", ...counts };
  if (i.actionCount === 0) return { state: "PUBLISHED", ...counts };
  const assignedOk =
    ok("list") &&
    counts.itemsCreated === counts.itemsTotal &&
    counts.assigneesSent === counts.assigneesTotal &&
    (!i.grantList || ok("list_access"));
  return { state: assignedOk ? "PUBLISHED_ASSIGNED" : "PUBLISHED_ASSIGNMENT_INCOMPLETE", ...counts };
}

export const OUTCOME_LABEL: Partial<Record<MeetingState, string>> = {
  PUBLISH_FAILED: "Not published",
  PUBLISH_INCOMPLETE: "Not fully sent",
  PUBLISHED: "Published",
  PUBLISHED_ASSIGNED: "Published and actions assigned",
  PUBLISHED_ASSIGNMENT_INCOMPLETE: "Published; assignment incomplete",
};
