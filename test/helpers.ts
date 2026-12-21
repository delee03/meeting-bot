import type { Draft } from "../src/draft.ts";

export function makeDraft(over: Partial<Draft> = {}): Draft {
  return {
    meta: {
      title: "Sprint Planning - Release 2.4",
      date: "2026-12-21",
      hostName: "Minh Tran",
      attendees: ["Minh Tran", "Lan Nguyen"],
      language: "en",
      sourceQuality: "ok",
      qualityNotes: [],
      uncertain: [],
    },
    actions: [
      {
        key: "A1",
        title: "Update API docs",
        ownerHint: "Hoa Le",
        ownerId: null,
        due: "2026-12-24",
        dueHint: null,
      },
      {
        key: "A2",
        title: "Notify support",
        ownerHint: null,
        ownerId: null,
        due: null,
        dueHint: null,
      },
    ],
    people: [
      { key: "P1", name: "Minh Tran", source: "host", userId: null },
      { key: "P2", name: "Hoa Le", source: "owner", userId: null },
    ],
    extraRecipients: [],
    nextActionSeq: 3,
    ...over,
  };
}
