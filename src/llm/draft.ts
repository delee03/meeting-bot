import { generateObject } from "ai";
import type { z } from "zod";
import type { LlmConfig } from "../config.ts";
import { llmModel } from "./client.ts";
import { DRAFT_SYSTEM, draftUserPrompt } from "./prompt.ts";
import { MinutesDraftSchema, type MinutesDraftOut } from "./schema.ts";

/**
 * Single wrapper around ai-sdk structured output, so a switch from generateObject to
 * generateText + output (ai-sdk version churn [U]) touches one place.
 */
export async function structured<T extends z.ZodTypeAny>(
  cfg: LlmConfig,
  args: { schema: T; system: string; prompt: string; name: string },
): Promise<z.infer<T>> {
  const { object } = await generateObject({
    model: llmModel(cfg),
    schema: args.schema,
    schemaName: args.name,
    system: args.system,
    prompt: args.prompt,
    maxRetries: 2,
    abortSignal: AbortSignal.timeout(cfg.LLM_TIMEOUT_MS),
  });
  return object as z.infer<T>;
}

export function draftMinutes(cfg: LlmConfig, fileName: string, text: string): Promise<MinutesDraftOut> {
  return structured(cfg, {
    schema: MinutesDraftSchema,
    name: "MinutesDraft",
    system: DRAFT_SYSTEM,
    prompt: draftUserPrompt(fileName, text),
  });
}
