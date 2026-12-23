# meeting-bot

PoC of WOS-D04 WF02: meeting minutes from an uploaded transcript, published as a Slack canvas,
with actions tracked in a Slack List. Starts at BRD STEP-02 (no Teams integration).

Flow: a user uploads a `.txt`, `.md` or `.docx` transcript in a DM to the bot. The bot downloads it,
an LLM (Sonnet 5.5 through LiteLLM) drafts the minutes, and the bot creates a draft canvas
(summary, decisions, open issues) plus a Block Kit card (actions, owners, due dates, recipients).
The card is read-only. The uploader edits the narrative in the canvas and changes actions,
recipients and meeting details by replying in the thread with a plain-text instruction (preview,
then Apply or Discard). Confirm & publish locks the canvas, writes
the Details and Actions blocks into it, DMs the recipients, creates one Slack List with the actions,
grants the assignees write access on the List and DMs each assignee.

Access: the canvas is editable only by the uploader before Confirm and read-only after (default
sharing, nobody else edits it). On the List only the assignees get write (to update Status); the
uploader intentionally has no edit rights on the List.

> **Slack Canvas and Lists API calls are unverified.** Every Slack call is a small function in
> `src/slack-api.ts`. Run the M0 spikes below with real tokens before relying on anything else, and
> fix that file from what the spikes print.

## Unverified Slack calls (M0)

These go through `callLogged` in `src/slack-api.ts`, which logs one line per call:
`unverified: <method> {"request":…,"response":…}` (or `"error"` and `"data"` on failure). Strings
over 500 chars and lines over 4000 chars are cut; keys named like token/secret/authorization are
redacted. The code reads the response field named below directly, with no fallbacks.

| Call                                     | Used for                            | Field read                                                  |
| ---------------------------------------- | ----------------------------------- | ----------------------------------------------------------- |
| `canvases.create`                        | draft canvas                        | `canvas_id`                                                 |
| `canvases.delete`                        | Cancel                              | none                                                        |
| `canvases.edit` (rename, insert/replace) | title, Details and Actions sections | none                                                        |
| `canvases.sections.lookup`               | find a section by h2 heading        | `sections[0].id`                                            |
| `canvases.access.set`                    | lock the canvas (uploader read)     | none                                                        |
| `files.info` on a canvas or List         | permalink, title, download URL      | `file.permalink`, `file.title`, `file.url_private_download` |
| canvas download (fetch, not apiCall)     | canvas read-back                    | body, logged as `unverified: canvas download`               |
| `slackLists.create`                      | action List                         | `list_id`, `list_metadata.schema[].{key,id}`                |
| `slackLists.items.create`                | one item per action                 | `item.id`                                                   |
| `slackLists.access.set`                  | List write for the assignees        | none                                                        |

Send the `unverified:` lines from an e2e run along with the results.

## Requirements

- Node 22.18+ (runs `.ts` directly with Node's type stripping, no build step)
- pnpm 11 (`corepack enable`)
- A Slack workspace with Canvases and Lists (the demo workspace on a free trial)
- A LiteLLM endpoint with an alias for Sonnet 5.5

## Setup

1. Create the app: <https://api.slack.com/apps> → _Create New App_ → _From a manifest_ → paste
   `manifest.yaml`. Install it to the workspace. Bot scopes: `chat:write`, `im:history`, `im:write`,
   `files:read`, `canvases:write`, `canvases:read`, `lists:write`, `lists:read` and `reactions:write`
   (the :eyes: reaction on messages being worked on). An app installed before `reactions:write` was
   added needs a reinstall.
2. Tokens:
   - _OAuth & Permissions_ → Bot User OAuth Token (`xoxb-…`) → `SLACK_BOT_TOKEN`
   - _Basic Information_ → App-Level Tokens → create one with `connections:write` (`xapp-…`)
     → `SLACK_APP_TOKEN`
3. `cp .env.example .env` and fill it in. Never commit `.env`.
4. `pnpm install`

## Run

```bash
pnpm start          # Socket Mode, no public URL needed
pnpm dev            # same, restarts on file changes
```

State is in memory only. A restart loses every meeting: drafts and publishes in progress are
not resumed, their cards stop responding, and file-ID dedupe only covers uploads since the
process started.

Draft a local file without Slack (needs only the `LITELLM_*` and `LLM_MODEL` variables):

```bash
pnpm draft fixtures/sample-meeting-transcript.txt      # English input
pnpm draft fixtures/sample-meeting-transcript-vi.txt   # Vietnamese input, same meeting
```

## Language

Transcripts may be English or Vietnamese. Everything the bot generates is Vietnamese: the minutes
text (an English transcript is translated; names, numbers, dates and product terms stay as
written), canvas headings, List columns and Status options. Bot interface text (card buttons,
hints, warnings, errors, DM wrapper text) is English.

## Verify

```bash
pnpm typecheck      # tsc --noEmit
pnpm lint           # eslint
pnpm test           # vitest: validate, outcome, edit ops, canvas parse, card layout/chunking, extract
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

Write the findings to `api-facts.md` in the run directory. Code that depends on M0:

| Finding                                                | Where to change                              |
| ------------------------------------------------------ | -------------------------------------------- |
| Lock works by `channel_ids`, not `user_ids`            | `lockCanvas` in `src/slack-api.ts`           |
| Default sharing is not enough for canvas or List (D34) | add an `access.set` call in `src/publish.ts` |
| Canvas mentions `![](@U…)` do not render               | `mention` in `src/canvas.ts`                 |
| Section `replace` replaces only the heading            | `upsertSection` in `src/slack-api.ts`        |
| Request or response shapes differ                      | `src/slack-api.ts`                           |
| Read-back is HTML/markdown in another form             | `canvasToText` in `src/canvas.ts`            |

If canvas read-back does not return usable text, stop and re-plan (no modal fallback).

## Manual e2e (sample transcript)

Users: U1 uploader, U2 and U3 recipients, U4 not involved, all non-admin. Full script in the run
directory's `plan.md` §13. Short form:

1. U1 uploads `fixtures/sample-meeting-transcript.txt` (English) in the bot DM. Ack, canvas link and
   card appear in the thread; the minutes are in Vietnamese.
2. Check the card: title, date 2026-12-21, host Minh Tran, actions for Hoa, Lan, Duc and the
   ownerless "notify support". Confirm is missing because actions lack owners.
3. The card is read-only: actions list with ":warning: owner missing / due date missing", recipients
   list (name → user or "no DM"), and a hint to edit in the canvas or reply in the thread. Reply
   `Minh is <@U1>, Lan is <@U2>, Hoa is <@U2>, Duc is <@U3>` → preview → Apply (owners fill in for
   matching names). Reply `delete "notify support", set the release notes due date to 2026-12-31`
   → Apply. Reply `add <@U4> as recipient` → Apply, then `remove <@U4>` → Apply.
4. Edit a decision in the canvas; _Show changes_ shows only that edit.
5. Reply in the thread: `Add an action for <@U3> to prepare the QA test plan by Dec 29` → preview →
   Apply. Reply `Assign the load test to Thanh` → listed as not applied → Discard.
6. Click Confirm & publish twice. One publish: canvas locked with Details and Actions, DMs to U1–U3,
   one List with the actions, assignee DMs. Card: _Published and actions assigned_. Each assignee
   can change Status on the List; the uploader cannot edit it.
7. Fault tests: start with `FAULT_INJECT=dm:U3,item:A2` and publish a fresh upload → incomplete
   states; click Retry → only the failed parts are redone (each injected fault fires once).
   `FAULT_INJECT=list_access` → _Published; assignment incomplete_, no assignee DMs; Retry redoes
   only the List access and sends them. `FAULT_INJECT=lock` → _Not published_, nothing sent, canvas still editable; Retry publishes.
8. Upload again and Cancel → canvas deleted, no List.
9. Upload `fixtures/sample-meeting-transcript-vi.txt` → same actions and names as step 1. Upload
   `fixtures/vi-notes.docx` → blank metadata. Upload
   `fixtures/low-quality.txt` → "Source quality low" warning.

## Troubleshooting

**Drafting fails with `Cannot connect to API: self-signed certificate`** (or
`DEPTH_ZERO_SELF_SIGNED_CERT`, `unable to get local issuer certificate`): the LiteLLM HTTPS
endpoint uses a certificate Node does not trust. Point Node at the CA that signed it:

```bash
NODE_EXTRA_CA_CERTS=/path/to/litellm-ca.pem pnpm start
# or: export NODE_EXTRA_CA_CERTS=/path/to/litellm-ca.pem
```

Set it in the shell, not in `.env`: Node reads `NODE_EXTRA_CA_CERTS` at process start, before
`--env-file` loads. The scripts already pass `--use-system-ca`, which only helps if the CA is
trusted in the OS certificate store (keychain). Never disable verification
(`NODE_TLS_REJECT_UNAUTHORIZED=0`).

**Socket Mode logs `A pong wasn't received from the server`**: network or proxy flakiness on the
WebSocket. The client reconnects automatically; no action needed unless it repeats constantly.

## Layout

```
src/index.ts       Bolt app (Socket Mode), event/action wiring
src/config.ts      env parsing (zod), Ctx, FAULT_INJECT
src/store.ts       in-memory meetings (Map), file-ID dedupe, guarded state transitions
src/slack-api.ts   every Slack Web API call: messages, DMs, files, canvases, Lists
src/llm.ts         LiteLLM via ai-sdk: draft schema, prompt, structured-output call
src/extract.ts     file type detection, txt/md/docx text extraction
src/draft.ts       draft model, normalisation, name mapping, Confirm validation
src/canvas.ts      canvas markdown (narrative, Details, Actions) and read-back parsing
src/edit.ts        thread-reply edit: LLM plan, op validation, apply, preview lines
src/card.ts        Block Kit: read-only card, edit preview, Show changes modal
src/handlers.ts    upload + drafting, thread reply, block actions, card refresh
src/publish.ts     publish pipeline, List columns/items, DMs, derived outcome
scripts/           M0 spikes and draft-cli
fixtures/          test transcripts
test/              vitest unit tests
```

## Decisions applied in code

- The List is created even if some recipient DMs failed (BR-14 default); the card shows both.
- `file_shared` is not subscribed; `message.im` handles uploads and thread replies.
- Picking a Slack user for an extracted name also fills empty owners whose stated owner is that name.
- Transcript text is never stored or logged. The only stored canvas text is the AI baseline used by
  Show changes.
