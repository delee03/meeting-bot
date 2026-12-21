import type { WebClient } from "@slack/web-api";
import type { Config } from "./config.ts";
import type { Repo } from "./db/repo.ts";

export interface Logger {
  debug(...a: unknown[]): void;
  info(...a: unknown[]): void;
  warn(...a: unknown[]): void;
  error(...a: unknown[]): void;
}

/** Shared dependencies passed to handlers and jobs. */
export interface Ctx {
  cfg: Config;
  repo: Repo;
  client: WebClient;
  log: Logger;
}

export function errMsg(e: unknown): string {
  const err = e as { data?: { error?: string }; message?: string };
  return err?.data?.error ?? err?.message ?? String(e);
}
