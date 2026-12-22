/**
 * M0 Slack Lists spike. Exercises every unverified Lists call and prints raw responses.
 *
 *   pnpm spike:lists --assignee U0... [--canvas-url https://...] [--dm-to U0...]
 *
 * Tries the column schema used by src/publish.ts, then items.create with every field type,
 * items.list, and (optionally) access.set. Record the findings in api-facts.md in the run dir.
 */
import { z } from "zod";
import { arg, call, client, get, pause, str } from "./spike-common.ts";
import { listColumns } from "../src/publish.ts";
import { listField, type FieldValue } from "../src/slack-api.ts";

const { web } = client();
const assignee = arg("assignee");
if (!assignee) throw new Error("--assignee U0... is required");
const canvasUrl = arg("canvas-url") ?? "https://example.slack.com/docs/T000/F000";

const columns = listColumns();
const created = await call(web, "slackLists.create", {
  name: "WF02 spike list",
  description_blocks: [
    {
      type: "rich_text",
      elements: [
        { type: "rich_text_section", elements: [{ type: "text", text: `Minutes: ${canvasUrl}` }] },
      ],
    },
  ],
  schema: columns,
});
let listId = str(created, "list_id") ?? str(created, "id");
if (!listId) {
  console.log("\nslackLists.create with schema failed; trying todo_mode");
  const todo = await call(web, "slackLists.create", {
    name: "WF02 spike list (todo_mode)",
    todo_mode: true,
  });
  listId = str(todo, "list_id") ?? str(todo, "id");
}
if (!listId) throw new Error("could not create a List; stop and re-plan");

const info = await call(web, "files.info", { file: listId });
console.log(`list permalink=${str(info, "file", "permalink")}`);

// Column IDs: look in the create response first, then files.info.
const parsed = z
  .array(
    z.object({
      id: z.string(),
      key: z.string().optional(),
      name: z.string().optional(),
      type: z.string().optional(),
    }),
  )
  .safeParse(
    get(created, "list_metadata", "schema") ?? get(info, "file", "list_metadata", "schema"),
  );
const schema = parsed.success ? parsed.data : [];
console.log(
  `\ncolumns found: ${JSON.stringify(schema.map((c) => ({ id: c.id, key: c.key, name: c.name, type: c.type })))}`,
);
const col = (key: string) =>
  schema.find((c) => c.key === key || c.name === columns.find((x) => x.key === key)?.name)?.id;

const field = (key: string, v: FieldValue) => {
  const id = col(key);
  return id ? listField(id, v) : null;
};
const fields = [
  field("action", { text: "Spike action" }),
  field("assignee", { user: assignee }),
  field("due", { date: "2026-12-24" }),
  field("status", { select: "not_started" }),
  field("minutes", { link: canvasUrl }),
  field("action_id", { text: "M0-A1" }),
].filter((f) => f !== null);
await call(web, "slackLists.items.create", { list_id: listId, initial_fields: fields });
// One field at a time, to see which shapes are rejected.
for (const f of fields)
  await call(web, "slackLists.items.create", { list_id: listId, initial_fields: [f] });

await call(web, "slackLists.items.list", { list_id: listId, limit: 100 });

const dmTo = arg("dm-to");
if (dmTo) {
  const open = await call(web, "conversations.open", { users: dmTo });
  const ch = str(open, "channel", "id");
  const link = str(info, "file", "permalink");
  if (ch) await call(web, "chat.postMessage", { channel: ch, text: `Spike list: ${link}` });
  await pause("As the DM recipient (non-admin): open the List, edit an item, change Status. Enter");
}
if (process.argv.includes("--grant")) {
  await call(web, "slackLists.access.set", {
    list_id: listId,
    access_level: "write",
    user_ids: [assignee],
  });
}
console.log(`\nList ${listId} kept for inspection.`);
process.exit(0);
