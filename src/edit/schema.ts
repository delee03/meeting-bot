import { z } from "zod";

/**
 * Flat op shape for the LLM (unions are poorly supported by some structured-output
 * backends). edit/validate.ts turns it into the typed Op union.
 */
export const RawOpSchema = z.object({
  type: z.enum([
    "action.add",
    "action.update",
    "action.delete",
    "person.map",
    "recipient.add",
    "recipient.remove",
    "meta.set",
    "section.replace",
  ]),
  key: z.string().nullable().describe("Action key (A1…) for action.update / action.delete."),
  personKey: z.string().nullable().describe("Person key (P1…) for person.map."),
  userId: z
    .string()
    .nullable()
    .describe("Slack user ID (U…) for person.map, recipient.add/remove. Only IDs from allowedUserIds."),
  title: z.string().nullable().describe("Action title for action.add / action.update."),
  ownerId: z.string().nullable().describe("Owner Slack user ID for action.add / action.update."),
  due: z.string().nullable().describe("ISO YYYY-MM-DD due date for action.add / action.update."),
  field: z.enum(["title", "date", "hostName", "attendees"]).nullable().describe("Field for meta.set."),
  value: z.string().nullable().describe("Value for meta.set. Attendees as a comma-separated list."),
  section: z.enum(["summary", "decisions", "openIssues"]).nullable().describe("Section for section.replace."),
  markdown: z.string().nullable().describe("New section body (no heading) for section.replace."),
});

export const EditPlanSchema = z.object({
  ops: z.array(RawOpSchema),
  summary: z.string().describe("One short sentence describing the change, in the draft language."),
  notApplied: z.array(z.string()).describe("Parts of the instruction you could not express as ops, and why."),
});

export type RawOp = z.infer<typeof RawOpSchema>;
export type EditPlanOut = z.infer<typeof EditPlanSchema>;
