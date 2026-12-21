import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LlmConfig } from "../config.ts";

/** OpenAI-compatible provider pointed at LiteLLM; the model is a LiteLLM alias (Sonnet 5.5). */
export function llmModel(cfg: LlmConfig) {
  const provider = createOpenAICompatible({
    name: "litellm",
    baseURL: cfg.LITELLM_BASE_URL,
    apiKey: cfg.LITELLM_API_KEY,
    supportsStructuredOutputs: cfg.LLM_STRUCTURED_OUTPUTS,
  });
  return provider.chatModel(cfg.LLM_MODEL);
}
