import type { ContextBlock } from "@slack/types";

// Progress footer (like Thor's progress manager): one trailing context block on the card, or on
// the status-only first message until the card takes it over. Pure state here; sending lives in handlers.ts.

export const MIN_GAP_MS = 2000;
export const TICK_MS = 5000;

export interface Status {
  stage: string;
  startedAt: number;
  sentAt: number;
  /** The status-only first message; becomes the card. */
  ackTs?: string;
  inflight?: Promise<void>;
}

const statuses = new Map<number, Status>();

export const getStatus = (id: number) => statuses.get(id);
export const endStatus = (id: number) => statuses.delete(id);

/** Sets the stage; the elapsed clock starts with the first stage of a run. */
export function beginStage(id: number, stage: string, now: number, ackTs?: string): Status {
  const s = statuses.get(id) ?? { stage, startedAt: now, sentAt: 0, ackTs };
  s.stage = stage;
  statuses.set(id, s);
  return s;
}

/** Throttle: at most one update per MIN_GAP_MS per message. Marks the send when allowed. */
export function takeSend(s: Status, now: number): boolean {
  if (now - s.sentAt < MIN_GAP_MS) return false;
  s.sentAt = now;
  return true;
}

export const statusBlock = (s: Status, now: number): ContextBlock => ({
  type: "context",
  elements: [
    { type: "mrkdwn", text: `⏳ ${s.stage} · ${Math.floor((now - s.startedAt) / 1000)}s` },
  ],
});
