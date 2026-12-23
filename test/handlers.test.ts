import { beforeEach, describe, expect, it } from "vitest";
import * as store from "../src/store.ts";
import { handleAction, handleThreadReply } from "../src/handlers.ts";
import { retryPublish, runPublish } from "../src/publish.ts";
import type { Ctx } from "../src/config.ts";
import type { PendingEdit } from "../src/edit.ts";
import { narrativeOf } from "../src/canvas.ts";
import { sectionHash } from "../src/edit.ts";
import { makeDraft, must } from "./helpers.ts";

const CANVAS = "## Summary\n\nhello\n\n## Decisions\n\n- d\n\n## Open issues\n\nNone\n";

// Fake Slack client: records method names, answers with minimal responses.
let calls: string[] = [];
let failCanvasEdit = false;
let failReaction = false;
let failListAccess = false;
let accessArgs: unknown[] = [];
let listResponse: { list_metadata?: unknown } = {};
let n = 100;

const answer = (name: string, args?: unknown): unknown => {
  calls.push(name);
  if (name === "slackLists.access.set") {
    if (failListAccess) throw new Error("An API error occurred: not_allowed");
    accessArgs.push(args);
  }
  if (name === "files.info")
    return {
      file: {
        title: "T",
        permalink: "https://x.slack.com/p",
        url_private_download: "https://files.slack.com/f",
      },
    };
  if (name === "conversations.open") return { channel: { id: `D${n++}` } };
  if (name === "canvases.sections.lookup") return { sections: [{ id: "S1" }] };
  if (name === "canvases.edit" && failCanvasEdit) throw new Error("canvas_edit_failed");
  if (name === "slackLists.create") return { list_id: `L${n++}`, ...listResponse };
  if (name === "slackLists.items.create") return {};
  if (name === "reactions.remove" && failReaction)
    throw new Error("An API error occurred: no_reaction");
  if (name === "reactions.add" && failReaction)
    throw new Error("An API error occurred: ratelimited");
  return { ok: true, ts: String(++n) };
};

const fake = (path: string[]): unknown =>
  new Proxy(function () {}, {
    get: (_t, k) =>
      k === "then" ? undefined : k === "token" ? "xoxb-x" : fake([...path, String(k)]),
    apply: async (_t, _this, args: unknown[]) =>
      path.at(-1) === "apiCall"
        ? answer(String(args[0]), args[1])
        : answer(path.slice(1).join(".")),
  });

const quiet = { info() {}, warn() {}, error() {} };
// Test double: a Proxy stands in for WebClient and cfg holds only what the handlers read.
const ctx = { cfg: { FAULT_INJECT: "" }, client: fake(["client"]), log: quiet } as unknown as Ctx;

const inDraft = (fileId: string) => {
  const m = must(
    store.createMeeting({
      file_id: fileId,
      file_name: "a.txt",
      uploader_id: "U1",
      channel_id: "D1",
      thread_ts: `1.${fileId}`,
    }),
  );
  Object.assign(m, {
    state: "DRAFT",
    draft: makeDraft(),
    draft_version: 1,
    canvas_id: "F9",
    canvas_url: "https://x.slack.com/c",
    card_ts: "5",
  });
  return m;
};

const click = (m: store.Meeting, action: string, messageTs?: string) =>
  handleAction(ctx, {
    actionId: `wf02:${action}:${m.id}`,
    userId: "U1",
    value: `${m.id}:1`,
    messageTs,
  });

const pending = (ops: PendingEdit["ops"]): PendingEdit => ({
  ops,
  summary: "s",
  notApplied: [],
  baseDraftVersion: 1,
  sectionHashes: {},
});

beforeEach(() => {
  store.resetStore();
  calls = [];
  failCanvasEdit = false;
  failListAccess = false;
  accessArgs = [];
  listResponse = {};
  globalThis.fetch = async () => new Response(CANVAS);
});

describe("edit lock (S1)", () => {
  it("does not confirm while an edit is running", async () => {
    const m = inDraft("A");
    expect(store.claimEdit(m)).toBe(true);
    expect(store.confirmMeeting(m, 1, "U1")).toBe(false);
    await click(m, "confirm");
    expect(m.state).toBe("DRAFT");
    expect(calls).toContain("chat.postEphemeral");
  });

  it("does not apply while another edit is running", async () => {
    const m = inDraft("B");
    store.setPendingEdit(m, pending([{ type: "action.delete", key: "A2" }]), "7");
    store.claimEdit(m);
    await click(m, "apply", "7");
    expect(m.draft_version).toBe(1);
    expect(m.pending_edit === null).toBe(false);
    expect(m.edit_busy).toBe(true); // still held by the other edit
  });

  it("releases the lock after Apply", async () => {
    const m = inDraft("C");
    store.setPendingEdit(m, pending([{ type: "action.delete", key: "A2" }]), "7");
    await click(m, "apply", "7");
    expect(m.draft_version).toBe(2);
    expect(must(m.draft).actions.map((a) => a.key)).toEqual(["A1"]);
    expect(m.edit_busy).toBe(false);
  });
});

describe("Apply when the canvas write fails (S2)", () => {
  it("leaves the card data unchanged and clears the pending edit", async () => {
    const m = inDraft("D");
    const p = pending([
      { type: "action.delete", key: "A2" },
      { type: "section.replace", section: "summary", markdown: "new" },
    ]);
    // Hash of the canvas summary the fake download returns, so Apply reaches the write.
    p.sectionHashes = { summary: sectionHash(narrativeOf(CANVAS).summary) };
    store.setPendingEdit(m, p, "7");
    failCanvasEdit = true;
    await click(m, "apply", "7");
    expect(m.draft_version).toBe(1);
    expect(must(m.draft).actions.map((a) => a.key)).toEqual(["A1", "A2"]);
    expect(m.pending_edit).toBeNull();
    expect(m.pending_edit_ts).toBeNull();
    expect(m.edit_busy).toBe(false);
  });
});

describe("List create without list_metadata (S3)", () => {
  it("keeps the list ID and does not create a second List on Retry", async () => {
    const m = inDraft("E");
    must(m.draft).actions = [
      { key: "A1", title: "x", ownerHint: null, ownerId: "U2", due: "2026-12-24", dueHint: null },
    ];
    must(m.draft).extraRecipients = ["U2"];
    store.confirmMeeting(m, 1, "U1");
    await runPublish(ctx, m);
    expect(m.list_id === null).toBe(false);
    await retryPublish(ctx, m);
    expect(calls.filter((c) => c === "slackLists.create")).toHaveLength(1);
  });

  it("marks an item created when the response has no item id", async () => {
    const m = inDraft("F");
    must(m.draft).actions = [
      { key: "A1", title: "x", ownerHint: null, ownerId: "U2", due: "2026-12-24", dueHint: null },
    ];
    must(m.draft).extraRecipients = ["U2"];
    listResponse = { list_metadata: { schema: [] } };
    store.confirmMeeting(m, 1, "U1");
    await runPublish(ctx, m);
    expect(must(m.items[0]).status).toBe("created");
    expect(must(m.items[0]).item_id).toBeNull();
    expect(calls.filter((c) => c === "slackLists.items.create")).toHaveLength(1);
  });
});

describe("List access for assignees (D34)", () => {
  const withActions = (fileId: string, owners: (string | null)[]) => {
    const m = inDraft(fileId);
    must(m.draft).actions = owners.map((ownerId, i) => ({
      key: `A${i + 1}`,
      title: "x",
      ownerHint: null,
      ownerId,
      due: "2026-12-24",
      dueHint: null,
    }));
    must(m.draft).extraRecipients = ["U2"];
    listResponse = { list_metadata: { schema: [] } };
    store.confirmMeeting(m, 1, "U1");
    return m;
  };
  const assigneeDms = (m: store.Meeting) =>
    m.deliveries.filter((d) => d.kind === "assignee").map((d) => d.status);

  it("grants write to the distinct assignees only, before the assignee DMs", async () => {
    const m = withActions("LA1", ["U2", "U3", "U2", null]);
    await runPublish(ctx, m);
    expect(m.state).toBe("PUBLISHED_ASSIGNED");
    expect(accessArgs).toEqual([
      { list_id: m.list_id, access_level: "write", user_ids: ["U2", "U3"] },
    ]);
    const access = calls.indexOf("slackLists.access.set");
    expect(access).toBeGreaterThan(calls.lastIndexOf("slackLists.items.create"));
  });

  it("is skipped when no action has an owner", async () => {
    const m = withActions("LA2", [null]);
    await runPublish(ctx, m);
    expect(calls).not.toContain("slackLists.access.set");
    expect(m.steps.map((s) => s.step)).not.toContain("list_access");
    expect(m.state).toBe("PUBLISHED_ASSIGNED");
  });

  it("holds assignee DMs on failure and Retry redoes only that step", async () => {
    const m = withActions("LA3", ["U2"]);
    failListAccess = true;
    await runPublish(ctx, m);
    expect(m.state).toBe("PUBLISHED_ASSIGNMENT_INCOMPLETE");
    expect(must(m.steps.find((s) => s.step === "list_access")).status).toBe("failed");
    expect(assigneeDms(m)).toEqual(["pending"]);
    failListAccess = false;
    calls = [];
    await retryPublish(ctx, m);
    expect(m.state).toBe("PUBLISHED_ASSIGNED");
    expect(assigneeDms(m)).toEqual(["sent"]);
    expect(calls.filter((c) => c.startsWith("slackLists."))).toEqual(["slackLists.access.set"]);
  });
});

describe("received reaction", () => {
  const replyTo = (m: store.Meeting, ts: string) =>
    handleThreadReply(ctx, {
      channel: m.channel_id,
      user: "U1",
      ts,
      thread_ts: m.thread_ts,
      text: "x",
      hasFiles: true,
    });

  it("is added on a thread reply and removed after the bot replies", async () => {
    await replyTo(inDraft("FR1"), "9.1");
    expect(calls).toEqual(["reactions.add", "chat.postMessage", "reactions.remove"]);
  });

  it("never fails the reply when the reaction calls fail", async () => {
    failReaction = true;
    await replyTo(inDraft("FR2"), "9.2");
    failReaction = false;
    expect(calls).toEqual(["reactions.add", "chat.postMessage", "reactions.remove"]);
  });

  it("is not added for ignored replies", async () => {
    const m = inDraft("FR3");
    await handleThreadReply(ctx, {
      channel: m.channel_id,
      user: "U2",
      ts: "9.3",
      thread_ts: m.thread_ts,
      text: "x",
      hasFiles: false,
    });
    expect(calls).toEqual([]);
  });
});
