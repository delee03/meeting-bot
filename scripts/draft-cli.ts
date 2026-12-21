/**
 * Print the LLM draft for a local transcript (M3). Needs LITELLM_* and LLM_MODEL only.
 *   pnpm draft fixtures/sample-meeting-transcript.txt
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { loadLlmConfig } from "../src/config.ts";
import { normaliseDraft } from "../src/draft/model.ts";
import { renderNarrative } from "../src/draft/render-canvas.ts";
import { detectType, extractText, isTooShort } from "../src/ingest/extract.ts";
import { draftMinutes } from "../src/llm/draft.ts";

const path = process.argv[2];
if (!path) throw new Error("usage: pnpm draft <file.txt|.md|.docx>");
const type = detectType(basename(path), null);
if (!type) throw new Error("unsupported file type");
const text = await extractText(type, readFileSync(path));
if (isTooShort(text)) throw new Error("too little text");
const out = await draftMinutes(loadLlmConfig(), basename(path), text);
const { draft, narrative } = normaliseDraft(out);
console.log("=== raw LLM output\n" + JSON.stringify(out, null, 2));
console.log("\n=== card data (draft_json)\n" + JSON.stringify(draft, null, 2));
console.log("\n=== canvas markdown\n" + renderNarrative(narrative, draft.meta.language));
