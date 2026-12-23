/** Shared helpers for the M0 spikes: run one call, print the raw response or error, keep going. */
import { WebClient, type WebAPICallResult } from "@slack/web-api";

export function client(): { web: WebClient; token: string } {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) throw new Error("SLACK_BOT_TOKEN is not set");
  return { web: new WebClient(token, { retryConfig: { retries: 0 } }), token };
}

export async function call(
  web: WebClient,
  method: string,
  args: NonNullable<Parameters<WebClient["apiCall"]>[1]>,
): Promise<WebAPICallResult | null> {
  console.log(`\n=== ${method}\n>>> ${JSON.stringify(args)}`);
  try {
    const r = await web.apiCall(method, args);
    delete r.response_metadata;
    console.log(`<<< ${JSON.stringify(r, null, 2)}`);
    return r;
  } catch (e) {
    const data = e instanceof Error && "data" in e ? e.data : null;
    console.log(
      `!!! ${e instanceof Error ? e.message : String(e)}\n${JSON.stringify(data, null, 2)}`,
    );
    return null;
  }
}

/** Lenient read for spikes, which explore unknown shapes: the value at `path`, else undefined. */
export function get(v: unknown, ...path: string[]): unknown {
  for (const k of path) v = typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;
  return v;
}

export function str(v: unknown, ...path: string[]): string | undefined {
  const x = get(v, ...path);
  return typeof x === "string" ? x : undefined;
}

export async function download(url: string, token: string): Promise<string> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const body = await res.text();
  console.log(
    `<<< GET ${new URL(url).pathname} HTTP ${res.status} ${res.headers.get("content-type")}\n${body}`,
  );
  return body;
}

export function pause(prompt: string): Promise<void> {
  if (!process.stdin.isTTY || process.env.SPIKE_NO_PAUSE === "1") return Promise.resolve();
  process.stdout.write(`\n--- ${prompt} [Enter] `);
  return new Promise((r) => process.stdin.once("data", () => r()));
}

export function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0
    ? process.argv[i + 1]
    : process.env[`SPIKE_${name.toUpperCase().replace(/-/g, "_")}`];
}
