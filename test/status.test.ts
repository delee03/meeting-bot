import { describe, expect, it } from "vitest";
import {
  MIN_GAP_MS,
  beginStage,
  endStatus,
  getStatus,
  statusBlock,
  takeSend,
} from "../src/status.ts";

describe("status footer", () => {
  it("renders stage and elapsed seconds since the first stage", () => {
    endStatus(1);
    beginStage(1, "Reading file", 1000);
    const s = beginStage(1, "Drafting minutes (LLM)", 4000);
    expect(statusBlock(s, 13_900)).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "⏳ Drafting minutes (LLM) · 12s" }],
    });
  });

  it("throttles to one send per MIN_GAP_MS", () => {
    endStatus(2);
    const s = beginStage(2, "Editing", 10_000);
    expect(takeSend(s, 10_000)).toBe(true);
    expect(takeSend(s, 10_000 + MIN_GAP_MS - 1)).toBe(false);
    expect(takeSend(s, 10_000 + MIN_GAP_MS)).toBe(true);
  });

  it("keeps the ack of the first stage and forgets everything on end", () => {
    endStatus(3);
    beginStage(3, "Reading file", 0, { ts: "1.1", text: "Received" });
    expect(beginStage(3, "Creating canvas", 5).ack).toEqual({ ts: "1.1", text: "Received" });
    endStatus(3);
    expect(getStatus(3)).toBe(undefined);
  });
});
