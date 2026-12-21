/**
 * M0 Slack Lists spike. Exercises every unverified Lists call and prints raw responses.
 *
 *   pnpm spike:lists --assignee U0... [--canvas-url https://...] [--dm-to U0...]
 *
 * Tries the column schema used by src/publish/list.ts, then items.create with every field type,
 * items.list, and (optionally) access.set. Record the findings in api-facts.md in the run dir.
 */
import { arg, call, client, pause } from "./spike-common.ts";
import { listColumns } from "../src/publish/list.ts";
import { toField } from "../src/slack/api/lists.ts";

const { web } = client();
const assignee = arg("assignee");
if (!assignee) throw new Error("--assignee U0... is required");
const canvasUrl = arg("canvas-url") ?? "https://example.slack.com/docs/T000/F000";

const columns = listColumns("en");
const created = await call(web, "slackLists.create", {
  name: "WF02 spike list",
  description_blocks: [
    { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: `Minutes: ${canvasUrl}` }] }] },
  ],
  schema: columns,
});
let listId = (created?.list_id ?? created?.id) as string | undefined;
if (!listId) {
  console.log("\nslackLists.create with schema failed; trying todo_mode");
  const todo = await call(web, "slackLists.create", { name: "WF02 spike list (todo_mode)", todo_mode: true });
  listId = (todo?.list_id ?? todo?.id) as string | undefined;
}
if (!listId) throw new Error("could not create a List; stop and re-plan");

const info = await call(web, "files.info", { file: listId });
console.log(`list permalink=${((info?.file ?? {}) as { permalink?: string }).permalink}`);

// Column IDs: look in the create response first, then files.info.
const meta = (created?.list_metadata ?? (info?.file as Record<string, unknown> | undefined)?.list_metadata) as
  | { schema?: { id: string; key?: string; name?: string; type?: string }[] }
  | undefined;
const schema = meta?.schema ?? [];
console.log(`\ncolumns found: ${JSON.stringify(schema.map((c) => ({ id: c.id, key: c.key, name: c.name, type: c.type })))}`);
const col = (key: string) => schema.find((c) => c.key === key || c.name === columns.find((x) => x.key === key)?.name)?.id;

const fields = [
  col("action") && toField(col("action")!, { kind: "text", text: "Spike action" }),
  col("assignee") && toField(col("assignee")!, { kind: "user", userId: assignee }),
  col("due") && toField(col("due")!, { kind: "date", date: "2026-12-24" }),
  col("status") && toField(col("status")!, { kind: "select", value: "not_started" }),
  col("minutes") && toField(col("minutes")!, { kind: "link", url: canvasUrl }),
  col("action_id") && toField(col("action_id")!, { kind: "text", text: "M0-A1" }),
].filter(Boolean);
await call(web, "slackLists.items.create", { list_id: listId, initial_fields: fields });
// One field at a time, to see which shapes are rejected.
for (const f of fields) await call(web, "slackLists.items.create", { list_id: listId, initial_fields: [f] });

await call(web, "slackLists.items.list", { list_id: listId, limit: 100 });

const dmTo = arg("dm-to");
if (dmTo) {
  const open = await call(web, "conversations.open", { users: dmTo });
  const ch = (open?.channel as { id?: string } | undefined)?.id;
  const link = ((info?.file ?? {}) as { permalink?: string }).permalink;
  if (ch) await call(web, "chat.postMessage", { channel: ch, text: `Spike list: ${link}` });
  await pause("As the DM recipient (non-admin): open the List, edit an item, change Status. Enter");
}
if (process.argv.includes("--grant")) {
  await call(web, "slackLists.access.set", { list_id: listId, access_level: "write", user_ids: [assignee] });
}
console.log(`\nList ${listId} kept for inspection.`);
process.exit(0);
