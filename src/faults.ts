/**
 * Dev-only fault injection (FAULT_INJECT), used by the e2e retry tests.
 * Format: comma list of `kind` or `kind:id`, e.g. `dm:U0ABC,item:A2,lock,assignee:U0DEF`.
 */
export type FaultKind =
  | "lock"
  | "canvas_write"
  | "canvas_access"
  | "list"
  | "list_access"
  | "dm"
  | "assignee"
  | "item";

export function parseFaults(spec: string): Set<string> {
  return new Set(
    spec
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

let active = new Set<string>();

export function setFaults(spec: string): void {
  active = parseFaults(spec);
}

export function shouldFail(kind: FaultKind, id?: string, faults: Set<string> = active): boolean {
  if (faults.has(kind)) return true;
  return id !== undefined && faults.has(`${kind}:${id}`);
}

export function maybeFail(kind: FaultKind, id?: string): void {
  if (shouldFail(kind, id)) throw new Error(`FAULT_INJECT ${kind}${id ? `:${id}` : ""}`);
}
