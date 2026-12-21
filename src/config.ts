import type { WebClient } from "@slack/web-api";
import { z } from "zod";
import type { DB } from "./db.ts";

const LlmSchema = z.object({
  LITELLM_BASE_URL: z.string().url(),
  LITELLM_API_KEY: z.string().min(1),
  LLM_MODEL: z.string().min(1),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  LLM_STRUCTURED_OUTPUTS: z.enum(["true", "false"]).default("true"),
});

const ConfigSchema = LlmSchema.extend({
  SLACK_BOT_TOKEN: z.string().startsWith("xoxb-"),
  SLACK_APP_TOKEN: z.string().startsWith("xapp-"),
  DB_PATH: z.string().default("./data/wf02.db"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  FAULT_INJECT: z.string().default(""),
});

export type LlmConfig = z.infer<typeof LlmSchema>;
export type Config = z.infer<typeof ConfigSchema>;

function parse<T extends z.ZodTypeAny>(schema: T, env: NodeJS.ProcessEnv): z.infer<T> {
  const r = schema.safeParse(env);
  // Only field names are printed, never values.
  if (!r.success)
    throw new Error(
      `Invalid configuration: ${r.error.issues.map((i) => i.path.join(".")).join(", ")}`,
    );
  return r.data;
}

export const loadConfig = (env = process.env): Config => parse(ConfigSchema, env);
export const loadLlmConfig = (env = process.env): LlmConfig => parse(LlmSchema, env);

export interface Ctx {
  cfg: Config;
  db: DB;
  client: WebClient;
  log: Pick<Console, "info" | "warn" | "error">;
}

export function errMsg(e: unknown): string {
  const err = e as { data?: { error?: string }; message?: string };
  return err?.data?.error ?? err?.message ?? String(e);
}

// Dev-only fault injection for the e2e retry tests. FAULT_INJECT is a comma list of
// `kind` or `kind:id`, e.g. `dm:U0ABC,item:A2,lock,assignee:U0DEF`.
type FaultKind = "lock" | "canvas_write" | "list" | "dm" | "assignee" | "item";

export function shouldFail(spec: string, kind: FaultKind, id?: string): boolean {
  const faults = spec.split(",").map((s) => s.trim());
  return faults.includes(kind) || (id !== undefined && faults.includes(`${kind}:${id}`));
}

export function maybeFail(ctx: Ctx, kind: FaultKind, id?: string): void {
  if (shouldFail(ctx.cfg.FAULT_INJECT, kind, id))
    throw new Error(`FAULT_INJECT ${kind}${id ? `:${id}` : ""}`);
}
