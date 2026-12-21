/**
 * M0 canvas spike. Exercises every unverified canvas call and prints raw responses.
 *
 *   pnpm spike:canvas --uploader U0... [--dm D0...] [--keep]
 *
 * --uploader : the non-admin U1 who will be the draft editor (a DM is opened with them)
 * --keep     : skip canvases.delete at the end
 * Pauses (TTY only) let you edit the canvas as U1 and check access as U1/U2/U4 in the Slack client.
 * Record the findings in api-facts.md in the run dir.
 */
import { arg, call, client, download, pause } from "./spike-common.ts";

const { web, token } = client();
const uploader = arg("uploader");
if (!uploader) throw new Error("--uploader U0... is required");

const md = (markdown: string) => ({ type: "markdown", markdown });
const SAMPLE = `## Summary\n\nSpike canvas. *Bold* and a mention ![](@${uploader}).\n\n## Decisions\n\n- Decision one\n- Decision two\n\n## Open issues\n\n- Issue one\n`;

async function readBack(id: string, label: string) {
  console.log(`\n##### read-back: ${label}`);
  const info = await call(web, "files.info", { file: id });
  const f = (info?.file ?? {}) as Record<string, string>;
  console.log(
    `permalink=${f.permalink} url_private_download=${f.url_private_download ? "yes" : "no"} filetype=${f.filetype}`,
  );
  const url = f.url_private_download ?? f.url_private;
  if (url) await download(url, token);
}

const created = await call(web, "canvases.create", {
  title: "WF02 spike canvas",
  document_content: md(SAMPLE),
});
const canvasId = (created?.canvas_id ?? created?.id) as string | undefined;
if (!canvasId) throw new Error("no canvas_id in canvases.create response; stop");

const open = await call(web, "conversations.open", { users: uploader });
const dm = arg("dm") ?? (open?.channel as { id?: string } | undefined)?.id ?? "";
const info0 = await call(web, "files.info", { file: canvasId });
const permalink = ((info0?.file ?? {}) as { permalink?: string }).permalink;
if (dm) await call(web, "chat.postMessage", { channel: dm, text: `Spike canvas: ${permalink}` });

await readBack(canvasId, "right after create");
await readBack(canvasId, "second read (stability)");
await pause(
  "As U1: open the canvas from the DM and edit the Summary text. As U4 (link by hand): try to edit. Then press Enter",
);
const t0 = Date.now();
await readBack(canvasId, "after U1 edit");
await new Promise((r) => setTimeout(r, 5000));
await readBack(canvasId, `after U1 edit +${Math.round((Date.now() - t0) / 1000)}s`);

for (const criteria of [
  { section_types: ["h2"], contains_text: "Summary" },
  { section_types: ["any_header"], contains_text: "Decisions" },
  { contains_text: "Open issues" },
]) {
  await call(web, "canvases.sections.lookup", { canvas_id: canvasId, criteria });
}

await call(web, "canvases.edit", {
  canvas_id: canvasId,
  changes: [
    {
      operation: "insert_at_start",
      document_content: md("## Meeting details\n\n- Date: 2026-12-21\n"),
    },
  ],
});
await call(web, "canvases.edit", {
  canvas_id: canvasId,
  changes: [
    {
      operation: "insert_at_end",
      document_content: md(
        `## Actions\n\n- A1: Spike action — ![](@${uploader}) — due 2026-12-24\n`,
      ),
    },
  ],
});
await readBack(canvasId, "after insert_at_start/end");

const dec = await call(web, "canvases.sections.lookup", {
  canvas_id: canvasId,
  criteria: { section_types: ["h2"], contains_text: "Decisions" },
});
const decId = ((dec?.sections ?? []) as { id: string }[])[0]?.id;
if (decId) {
  await call(web, "canvases.edit", {
    canvas_id: canvasId,
    changes: [
      {
        operation: "replace",
        section_id: decId,
        document_content: md("## Decisions\n\n- Replaced decision\n"),
      },
    ],
  });
  await readBack(canvasId, "after section replace (heading-only or whole section?)");
}

await call(web, "canvases.edit", {
  canvas_id: canvasId,
  changes: [{ operation: "rename", title_content: md("WF02 spike canvas (renamed)") }],
});

await call(web, "canvases.access.set", {
  canvas_id: canvasId,
  access_level: "read",
  user_ids: [uploader],
});
await pause("Lock by user_ids applied. As U1: can you still edit? Enter");
if (dm) {
  await call(web, "canvases.access.set", {
    canvas_id: canvasId,
    access_level: "read",
    channel_ids: [dm],
  });
  await pause(
    "Lock by channel_ids applied. As U1: can you still edit? As U2 (link in a DM): can you open it? Enter",
  );
}

await call(web, "canvases.edit", {
  canvas_id: canvasId,
  changes: [{ operation: "insert_at_end", document_content: md("Bot edit after lock.\n") }],
});
await readBack(canvasId, "bot read-back after lock and bot edit");

if (process.argv.includes("--keep")) console.log(`\nKept canvas ${canvasId}`);
else await call(web, "canvases.delete", { canvas_id: canvasId });
process.exit(0);
