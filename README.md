# meeting-bot

PoC of WOS-D04 WF02: meeting minutes from an uploaded transcript, published as a Slack canvas,
with actions tracked in a Slack List. Starts at BRD STEP-02 (no Teams integration).

Flow: a user uploads a `.txt`, `.md` or `.docx` transcript in a DM to the bot. The bot downloads it,
an LLM (Sonnet 5.5 through LiteLLM) drafts the minutes, and the bot creates a draft canvas
(summary, decisions, open issues) plus a Block Kit card (actions, owners, due dates, recipients).
The uploader edits the canvas directly, uses the card pickers, or replies in the thread with a
plain-text instruction (preview, then Apply or Discard). Confirm & publish locks the canvas, writes
the Details and Actions blocks into it, DMs the recipients, creates one Slack List with the actions
and DMs each assignee.

> **Slack Canvas and Lists API calls are unverified.** They are isolated in
> `src/slack/api/canvases.ts` and `src/slack/api/lists.ts`. Run the M0 spikes below with real tokens
> before relying on anything else, and fix those two files from what the spikes print.

## Requirements

- Node 22.18+ (runs `.ts` directly with Node's type stripping, no build step)
- pnpm 10 (`corepack enable`)
- A Slack workspace with Canvases and Lists (the demo workspace on a free trial)
- A LiteLLM endpoint with an alias for Sonnet 5.5

## Setup

1. Create the app: <https://api.slack.com/apps> → *Create New App* → *From a manifest* → paste
   `manifest.yaml`. Install it to the workspace.
2. Tokens:
   - *OAuth & Permissions* → Bot User OAuth Token (`xoxb-…`) → `SLACK_BOT_TOKEN`
   - *Basic Information* → App-Level Tokens → create one with `connections:write` (`xapp-…`)
     → `SLACK_APP_TOKEN`
3. `cp .env.example .env` and fill it in. Never commit `.env`.
4. `pnpm install`

## Run

```bash
pnpm start          # Socket Mode, no public URL needed
pnpm dev            # same, restarts on file changes
```

State is in SQLite at `DB_PATH` (default `./data/wf02.db`). On startup, meetings stuck in
`PUBLISHING` resume and interrupted drafts become `DRAFT_FAILED` (Retry button on the card).

Draft a local file without Slack (needs only the `LITELLM_*` and `LLM_MODEL` variables):

```bash
pnpm draft fixtures/sample-meeting-transcript.txt
```

## Verify

```bash
pnpm typecheck      # tsc --noEmit
pnpm lint           # eslint
pnpm test           # vitest: pure functions (validate, outcome, edit ops, canvas parse, layout, extract)
```

## M0 spikes (run first, with real tokens)

Both scripts print the raw request and response of every call and continue after errors. They pause
(interactive terminal only) so you can check access in the Slack client as different users. Set
`SPIKE_NO_PAUSE=1` to skip the pauses.

```bash
pnpm spike:canvas --uploader U0UPLOADER          # add --keep to keep the canvas
pnpm spike:lists  --assignee U0ASSIGNEE --dm-to U0ASSIGNEE [--canvas-url https://…] [--grant]
```

`spike-canvas` covers: create, permalink, read-back via `files.info` + download (twice, and after a
user edit), `canvases.sections.lookup` with several criteria, `insert_at_start`/`insert_at_end`,
section `replace` scope, `rename`, lock via `user_ids` then `channel_ids`, bot edit and read-back
after the lock, delete. `spike-lists` covers: `slackLists.create` with the 6 typed columns used by
the app (fallback `todo_mode`), column IDs, `slackLists.items.create` with all fields and with one
field at a time, `slackLists.items.list`, an optional DM of the List link and `slackLists.access.set`.

Write the findings to `api-facts.md` in the run directory. Settings that depend on M0:

| Finding | Where to change |
|---|---|
| Lock works by `user_ids` or by `channel_ids` | `LOCK_MODE=user\|channel` |
| Default sharing is not enough for canvas or List | `GRANT_ACCESS=canvas,list` |
| Canvas mentions `![](@U…)` do not render | `CANVAS_PLAIN_MENTIONS=true` |
| Section `replace` replaces only the heading | `src/canvas/sections.ts` (`replaceWholeDocument`) |
| Request or response shapes differ | `src/slack/api/canvases.ts`, `src/slack/api/lists.ts` |
| Read-back is HTML/markdown in another form | `src/canvas/parse.ts` (`canvasToText`) |

If canvas read-back does not return usable text, stop and re-plan (no modal fallback).

## Manual e2e (sample transcript)

Users: U1 uploader, U2 and U3 recipients, U4 not involved, all non-admin. Full script in the run
directory's `plan.md` §13. Short form:

1. U1 uploads `fixtures/sample-meeting-transcript.txt` in the bot DM. Ack, canvas link and card
   appear in the thread.
2. Check the card: title, date 2026-12-21, host Minh Tran, actions for Hoa, Lan, Duc and the
   ownerless "notify support". Confirm is missing because actions lack owners.
3. Map names to users with the recipient pickers (owners fill in for matching names). Delete
   "notify support"; change a due date.
4. Edit a decision in the canvas; *Show changes* shows only that edit.
5. Reply in the thread: `Add an action for <@U3> to prepare the QA test plan by Dec 29` → preview →
   Apply. Reply `Assign the load test to Thanh` → listed as not applied → Discard.
6. Click Confirm & publish twice. One publish: canvas locked with Details and Actions, DMs to U1–U3,
   one List with the actions, assignee DMs. Card: *Published and actions assigned*.
7. Fault tests: restart with `FAULT_INJECT=dm:U3,item:A2` and publish a fresh upload → incomplete
   states; restart without it and click Retry → only the failed parts are redone.
   `FAULT_INJECT=lock` → *Not published*, nothing sent, canvas still editable.
8. Kill the process during publish and restart → the pipeline resumes without duplicates.
9. Upload again and Cancel → canvas deleted, no List.
10. Upload `fixtures/vi-notes.docx` → Vietnamese headings and card, blank metadata. Upload
    `fixtures/low-quality.txt` → "Source quality low" warning.

## Layout

```
src/index.ts             Bolt app (Socket Mode), handler registration, startup resume
src/config.ts            env parsing (zod)
src/faults.ts            FAULT_INJECT (dev only)
src/db/                  SQLite schema, migrations, repo with guarded state transitions
src/ingest/              files.info + download, text/docx extraction
src/llm/                 LiteLLM client, draft schema and prompt, structured-output wrapper
src/draft/               draft model, normalisation, validation, canvas markdown
src/canvas/              create, read-back, parse, section edits, lock
src/edit/                thread-reply edit: schema, prompt, op validation, apply
src/slack/api/           adapters for the unverified Canvas and Lists methods (+ files)
src/slack/ui/            Block Kit: card, edit preview, Show changes modal
src/slack/handlers/      upload, thread reply, block actions, views
src/publish/             pipeline, canvas write, DMs, List and items, outcome
scripts/                 M0 spikes and draft-cli
fixtures/                test transcripts
test/                    vitest unit tests
```

## Decisions applied in code

- The List is created even if some recipient DMs failed (BR-14 default); the card shows both.
- `file_shared` is not subscribed; `message.im` handles uploads and thread replies.
- Picking a Slack user for an extracted name also fills empty owners whose stated owner is that name.
- Transcript text is never stored or logged. The only stored canvas text is the AI baseline used by
  Show changes.
