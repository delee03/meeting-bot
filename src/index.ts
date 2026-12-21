import { App, LogLevel } from "@slack/bolt";
import { loadConfig } from "./config.ts";
import { errMsg, type Ctx, type Logger } from "./context.ts";
import { openDb } from "./db/migrate.ts";
import { Repo } from "./db/repo.ts";
import { setFaults } from "./faults.ts";
import { runPublish } from "./publish/pipeline.ts";
import { handleAction } from "./slack/handlers/actions.ts";
import { handleThreadReply } from "./slack/handlers/thread-reply.ts";
import { handleUpload } from "./slack/handlers/upload.ts";

const LEVELS = ["debug", "info", "warn", "error"] as const;

function makeLogger(level: (typeof LEVELS)[number]): Logger {
  const min = LEVELS.indexOf(level);
  const at =
    (l: (typeof LEVELS)[number]) =>
    (...a: unknown[]) => {
      if (LEVELS.indexOf(l) >= min) console[l === "debug" ? "log" : l](new Date().toISOString(), l.toUpperCase(), ...a);
    };
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

interface ImMessage {
  channel?: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  ts?: string;
  thread_ts?: string;
  text?: string;
  files?: { id: string; name?: string; filetype?: string }[];
}

interface BlockActionBody {
  user: { id: string };
  trigger_id?: string;
  channel?: { id: string };
  message?: { ts: string };
  container?: { message_ts?: string; channel_id?: string };
}

interface ActionElement {
  action_id: string;
  value?: string;
  selected_user?: string | null;
  selected_users?: string[];
  selected_date?: string | null;
}

async function main() {
  const cfg = loadConfig();
  setFaults(cfg.FAULT_INJECT);
  const log = makeLogger(cfg.LOG_LEVEL);
  const repo = new Repo(openDb(cfg.DB_PATH));

  const app = new App({
    token: cfg.SLACK_BOT_TOKEN,
    appToken: cfg.SLACK_APP_TOKEN,
    socketMode: true,
    logLevel: cfg.LOG_LEVEL === "debug" ? LogLevel.DEBUG : LogLevel.INFO,
  });
  const ctx: Ctx = { cfg, repo, client: app.client, log };

  // message.im covers uploads and thread replies (§9). Bolt acks events itself; work runs un-awaited.
  app.event("message", async ({ event, context }) => {
    const m = event as unknown as ImMessage;
    if (m.channel_type !== "im" || m.bot_id || !m.user || !m.channel || !m.ts) return;
    if (m.subtype && m.subtype !== "file_share") return; // edits, deletions, joins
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
          ? handleUpload(ctx, { channel: m.channel, user: m.user, ts: m.ts, files: m.files, retryNum: context.retryNum })
          : Promise.resolve();
    void job.catch((e) => log.error("message handler failed", errMsg(e)));
  });

  app.action(/^wf02:/, async ({ ack, body, action }) => {
    await ack();
    const b = body as unknown as BlockActionBody;
    const a = action as unknown as ActionElement;
    void handleAction(ctx, {
      actionId: a.action_id,
      userId: b.user.id,
      value: a.value,
      selectedUser: a.selected_user,
      selectedUsers: a.selected_users,
      selectedDate: a.selected_date,
      triggerId: b.trigger_id,
      channelId: b.channel?.id ?? b.container?.channel_id,
      messageTs: b.message?.ts ?? b.container?.message_ts,
    }).catch((e) => log.error("action handler failed", errMsg(e)));
  });

  await app.start();
  log.info("WF02 meeting bot running (Socket Mode)");

  // Startup resume (§2): PUBLISHING rows re-run; interrupted drafts become DRAFT_FAILED.
  for (const row of repo.recoverOnStartup()) {
    log.info("resuming publish", { meetingId: row.id });
    void runPublish(ctx, row.id).catch((e) => log.error("resume failed", errMsg(e)));
  }
}

main().catch((e) => {
  console.error("fatal:", errMsg(e));
  process.exit(1);
});
