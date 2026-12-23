import type { WebClient } from "@slack/web-api";
import { z } from "zod";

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
  client: WebClient;
  log: Pick<Console, "info" | "warn" | "error">;
}

export function errMsg(e: unknown): string {
  // Slack's WebAPIPlatformError carries the error code in data.error.
  const data = e instanceof Error && "data" in e ? e.data : undefined;
  const code =
    typeof data === "object" && data !== null && "error" in data && typeof data.error === "string"
      ? data.error
      : undefined;
  return code ?? (e instanceof Error ? e.message : String(e));
}

// Dev-only fault injection for the e2e retry tests. FAULT_INJECT is a comma list of
// `kind` or `kind:id`, e.g. `dm:U0ABC,item:A2,lock,list_access,assignee:U0DEF`. Each matching call fails
// only the first time, so Retry succeeds without a restart (a restart would lose all state).
type FaultKind = "lock" | "canvas_write" | "list" | "dm" | "assignee" | "item" | "list_access";

export function shouldFail(spec: string, kind: FaultKind, id?: string): boolean {
  const faults = spec.split(",").map((s) => s.trim());
  return faults.includes(kind) || (id !== undefined && faults.includes(`${kind}:${id}`));
}

const fired = new Set<string>();

export function maybeFail(ctx: Ctx, kind: FaultKind, id?: string): void {
  const key = `${kind}:${id ?? ""}`;
  if (fired.has(key) || !shouldFail(ctx.cfg.FAULT_INJECT, kind, id)) return;
  fired.add(key);
  throw new Error(`FAULT_INJECT ${kind}${id ? `:${id}` : ""}`);
}
