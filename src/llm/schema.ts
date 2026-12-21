import { z } from "zod";

const evidence = z.string().describe("Short quote or timestamp from the transcript that supports this item.");

export const MinutesDraftSchema = z.object({
  language: z
    .enum(["vi", "en"])
    .describe("Language of the transcript. Write every text field in this language."),
  title: z.string().nullable().describe("Meeting title only if stated in the transcript, else null. Never guess."),
  meetingDate: z
    .string()
    .nullable()
    .describe("Meeting date as ISO YYYY-MM-DD only if stated in the transcript, else null."),
  hostName: z.string().nullable().describe("Host or chair only if the transcript names one, else null."),
  attendees: z.array(z.string()).describe("Attendee names exactly as written. Empty if not stated."),
  otherPeopleMentioned: z
    .array(z.string())
    .describe("People named in the transcript who are not attendees (e.g. someone who will help later)."),
  sourceQuality: z
    .enum(["ok", "low"])
    .describe("low if the source is too fragmentary, garbled or short to produce reliable minutes."),
  qualityNotes: z.array(z.string()).describe("Why the source quality is low. Empty if ok."),
  summary: z.string().describe("Short summary of the meeting in one to three short paragraphs."),
  decisions: z
    .array(z.object({ text: z.string(), evidence }))
    .describe("Only outcomes the meeting agreed on. Proposals, ideas and postponed topics are not decisions."),
  actions: z
    .array(
      z.object({
        title: z.string().describe("What needs to be done, as a short imperative phrase."),
        ownerName: z.string().nullable().describe("Owner only if the transcript states who does it, else null."),
        dueDate: z
          .string()
          .nullable()
          .describe("ISO YYYY-MM-DD only if a date is stated and can be resolved from the meeting date, else null."),
        dueText: z.string().nullable().describe("The raw due phrase as written (e.g. 'next Friday'), or null."),
        evidence,
      }),
    )
    .describe("Tasks someone committed to or was asked to do, with or without an explicit 'Action:' label."),
  openIssues: z
    .array(z.object({ text: z.string(), evidence }))
    .describe("Topics raised but not decided, or explicitly deferred."),
  uncertainPoints: z.array(z.string()).describe("Things you were unsure about while reading the transcript."),
});

export type MinutesDraftOut = z.infer<typeof MinutesDraftSchema>;
