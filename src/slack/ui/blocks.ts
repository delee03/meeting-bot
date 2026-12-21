import type { KnownBlock } from "@slack/web-api";

/** Loose block type for builders; converted once at the Slack call boundary. */
export type Block = { type: string; [k: string]: unknown };

export const MAX_BLOCKS = 50;

export function toBlocks(b: Block[]): KnownBlock[] {
  return b as unknown as KnownBlock[];
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** Escape &, <, > for mrkdwn (user-provided text must not create mentions or links). */
export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export const mrkdwn = (text: string) => ({ type: "mrkdwn", text: truncate(text, 3000) });
export const plain = (text: string, max = 75) => ({ type: "plain_text", text: truncate(text, max), emoji: true });

export const section = (text: string, accessory?: Block): Block => ({
  type: "section",
  text: mrkdwn(text),
  ...(accessory ? { accessory } : {}),
});
export const context = (text: string): Block => ({ type: "context", elements: [mrkdwn(truncate(text, 2000))] });
export const divider = (): Block => ({ type: "divider" });
export const header = (text: string): Block => ({ type: "header", text: plain(text, 150) });

export function button(
  text: string,
  actionId: string,
  value: string,
  opts: { style?: "primary" | "danger"; confirm?: { title: string; text: string; ok: string } } = {},
): Block {
  return {
    type: "button",
    text: plain(text),
    action_id: actionId,
    value,
    ...(opts.style ? { style: opts.style } : {}),
    ...(opts.confirm
      ? {
          confirm: {
            title: plain(opts.confirm.title, 100),
            text: plain(opts.confirm.text, 300),
            confirm: plain(opts.confirm.ok, 30),
            deny: plain("Back", 30),
          },
        }
      : {}),
  };
}

/**
 * Split a card into messages of at most `max` blocks (§6.4). Fits in one message when possible;
 * otherwise head + foot go in the first message and the body (actions, recipients) follows in
 * as many messages as needed.
 */
export function layoutCard(head: Block[], body: Block[], foot: Block[], max = MAX_BLOCKS): Block[][] {
  if (head.length + body.length + foot.length <= max) return [[...head, ...body, ...foot]];
  const out: Block[][] = [[...head, ...foot].slice(0, max)];
  for (let i = 0; i < body.length; i += max) out.push(body.slice(i, i + max));
  return out;
}
