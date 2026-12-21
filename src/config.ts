import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === undefined || v === "" || v === "true" || v === "1");

const ConfigSchema = z.object({
  SLACK_BOT_TOKEN: z.string().startsWith("xoxb-"),
  SLACK_APP_TOKEN: z.string().startsWith("xapp-"),
  LITELLM_BASE_URL: z.string().url(),
  LITELLM_API_KEY: z.string().min(1),
  LLM_MODEL: z.string().min(1),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  LLM_STRUCTURED_OUTPUTS: bool,
  DB_PATH: z.string().default("./data/wf02.db"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  LOCK_MODE: z.enum(["user", "channel"]).default("user"),
  GRANT_ACCESS: z.string().default(""),
  FAULT_INJECT: z.string().default(""),
});

export type Config = z.infer<typeof ConfigSchema> & {
  grantCanvas: boolean;
  grantList: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
    // Only field names are printed, never values.
    throw new Error(`Invalid configuration: ${fields}`);
  }
  const grants = parsed.data.GRANT_ACCESS.split(",").map((s) => s.trim());
  return {
    ...parsed.data,
    grantCanvas: grants.includes("canvas"),
    grantList: grants.includes("list"),
  };
}

/** LLM-only config for scripts/draft-cli.ts (no Slack tokens needed). */
export function loadLlmConfig(env: NodeJS.ProcessEnv = process.env) {
  return ConfigSchema.pick({
    LITELLM_BASE_URL: true,
    LITELLM_API_KEY: true,
    LLM_MODEL: true,
    LLM_TIMEOUT_MS: true,
    LLM_STRUCTURED_OUTPUTS: true,
  }).parse(env);
}

export type LlmConfig = ReturnType<typeof loadLlmConfig>;
