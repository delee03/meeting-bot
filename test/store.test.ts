import { beforeEach, describe, expect, it } from "vitest";
import * as store from "../src/store.ts";
import { makeDraft, must } from "./helpers.ts";

const upload = (fileId = "F1") =>
  store.createMeeting({
    file_id: fileId,
    file_name: "a.txt",
    uploader_id: "U1",
    channel_id: "D1",
    thread_ts: "1.0",
  });

const inDraft = () => {
  const m = must(upload());
  m.state = "DRAFT";
  m.draft = makeDraft();
  m.draft_version = 1;
  return m;
};

beforeEach(() => store.resetStore());

describe("store", () => {
  it("dedupes by file ID and finds meetings", () => {
    const m = must(upload());
    expect(upload()).toBeNull();
    expect(store.getByFileId("F1")).toBe(m);
    expect(store.getByThread("D1", "1.0")).toBe(m);
    expect(must(upload("F2")).id).toBe(m.id + 1);
  });

  it("guards transitions on the current state", () => {
    const m = must(upload());
    expect(store.transition(m, ["DRAFT"], "CANCELLED")).toBe(false);
    expect(store.transition(m, ["RECEIVED"], "EXTRACTING")).toBe(true);
    expect(m.state).toBe("EXTRACTING");
  });

  it("writes the draft only in DRAFT and at the expected version", () => {
    const m = inDraft();
    expect(store.writeDraft(m, makeDraft(), 0)).toBe(false);
    expect(store.writeDraft(m, makeDraft(), 1)).toBe(true);
    expect(store.writeDraft(m, makeDraft())).toBe(true);
    expect(m.draft_version).toBe(3);
    m.state = "PUBLISHING";
    expect(store.writeDraft(m, makeDraft())).toBe(false);
  });

  it("confirms once, at the card's version, with no pending edit", () => {
    const m = inDraft();
    m.pending_edit = {
      ops: [],
      summary: "",
      notApplied: [],
      baseDraftVersion: 1,
      sectionHashes: {},
    };
    expect(store.confirmMeeting(m, 1, "U1")).toBe(false);
    m.pending_edit = null;
    expect(store.confirmMeeting(m, 0, "U1")).toBe(false);
    expect(store.confirmMeeting(m, 1, "U1")).toBe(true);
    expect([m.state, m.confirmed_by]).toEqual(["PUBLISHING", "U1"]);
    expect(store.confirmMeeting(m, 1, "U1")).toBe(false);
  });

  it("allows one edit at a time and drops replayed replies", () => {
    const m = inDraft();
    expect(store.claimEdit(m)).toBe(true);
    expect(store.claimEdit(m)).toBe(false);
    store.releaseEdit(m);
    expect(store.claimEdit(m)).toBe(true);
    expect(store.acceptReply(m, "10.5")).toBe(true);
    expect(store.acceptReply(m, "10.5")).toBe(false);
    expect(store.acceptReply(m, "9.0")).toBe(false);
  });
});
