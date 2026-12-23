import { App, LogLevel, type BlockAction } from "@slack/bolt";
import { errMsg, loadConfig, type Ctx } from "./config.ts";
import { handleAction, handleThreadReply, handleUpload } from "./handlers.ts";
import { createSlackClient } from "./slack-api.ts";

async function main() {
  const cfg = loadConfig();
  const log = console;

  const app = new App({
    token: cfg.SLACK_BOT_TOKEN,
    appToken: cfg.SLACK_APP_TOKEN,
    socketMode: true,
    logLevel: cfg.LOG_LEVEL === "debug" ? LogLevel.DEBUG : LogLevel.INFO,
  });
  // Bolt's own client handles Socket Mode acks; app work goes through the 10 s-timeout client.
  const ctx: Ctx = { cfg, client: createSlackClient(cfg.SLACK_BOT_TOKEN), log };

  // message.im covers uploads and thread replies (§9). Bolt acks events itself; work runs un-awaited.
  app.event("message", async ({ event, context }) => {
    // Skip edits, deletions, joins; narrows the union to GenericMessageEvent | FileShareMessageEvent.
    if (event.subtype !== undefined && event.subtype !== "file_share") return;
    const m = event;
    const fromBot = "bot_id" in m && Boolean(m.bot_id);
    if (m.channel_type !== "im" || fromBot || !m.user || !m.channel || !m.ts) return;
    const job =
      m.thread_ts && m.thread_ts !== m.ts
        ? handleThreadReply(ctx, {
            channel: m.channel,
            user: m.user,
            ts: m.ts,
            thread_ts: m.thread_ts,
            text: m.text ?? "",
            hasFiles: (m.files?.length ?? 0) > 0,
          })
        : m.files?.length
          ? handleUpload(ctx, {
              channel: m.channel,
              user: m.user,
              ts: m.ts,
              files: m.files.map((f) => ({
                id: f.id,
                name: f.name ?? undefined,
                filetype: f.filetype ?? undefined,
              })),
              retryNum: context.retryNum,
            })
          : Promise.resolve();
    void job.catch((e) => log.error("message handler failed", errMsg(e)));
  });

  app.action<BlockAction>(/^wf02:/, async ({ ack, body, action }) => {
    await ack();
    const containerTs: unknown = body.container.message_ts;
    void handleAction(ctx, {
      actionId: action.action_id,
      userId: body.user.id,
      value: action.type === "button" ? action.value : undefined,
      triggerId: body.trigger_id,
      messageTs: body.message?.ts ?? (typeof containerTs === "string" ? containerTs : undefined),
    }).catch((e) => log.error("action handler failed", errMsg(e)));
  });

  await app.start();
  log.info("WF02 meeting bot running (Socket Mode)");
}

main().catch((e) => {
  console.error("fatal:", errMsg(e));
  process.exit(1);
});
