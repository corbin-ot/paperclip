export type Limits = { cap_cents: number; cap_attempts: number; cap_minutes: number };
export type RunBudget = Limits & { created_at: string; attempts: number; spent_cents: number };
export type Evidence = { kind: string; revision?: string | null; actor_id?: string | null };
export const terminalStatuses = new Set(["succeeded", "failed", "timed_out", "cancelled", "interrupted"]);

export function latestCompletion<T extends { status: string; finishedAt: string | null; createdAt: string }>(runs: T[]): T | null {
  if (runs.some((run) => !terminalStatuses.has(run.status))) return null;
  return runs.reduce<T | null>((latest, run) => {
    if (!latest) return run;
    return (run.finishedAt ?? run.createdAt) > (latest.finishedAt ?? latest.createdAt) ? run : latest;
  }, null);
}

export function capReason(run: RunBudget, now: number, startingWorker: boolean): string | null {
  if (run.spent_cents >= run.cap_cents) return "Spend cap reached";
  if (now >= Date.parse(run.created_at) + run.cap_minutes * 60_000) return "Time cap reached";
  if (startingWorker && run.attempts >= run.cap_attempts) return "Attempt cap reached";
  return null;
}

export function gateReason(entries: Evidence[], revision: string, requireMerge: boolean): string | null {
  const matching = entries.filter((entry) => entry.revision === revision);
  const fail = matching.findIndex((entry) => entry.kind === "regression_failed");
  if (fail < 0) return "Record a failing regression first";
  const pass = matching.findIndex((entry, i) => i > fail && entry.kind === "regression_passed");
  if (pass < 0) return "Record the passing regression for this revision after the failure";
  const review = matching.findIndex((entry, i) => i > pass && entry.kind === "peer_review" &&
    Boolean(entry.actor_id) && entry.actor_id !== matching[pass].actor_id);
  if (review < 0) return "A different reviewer must review this revision after the passing test";
  if (requireMerge && !matching.some((entry, i) => i > review && entry.kind === "human_merge" && entry.actor_id)) {
    return "A board user must record the human merge after review";
  }
  return null;
}

export function failureMessage(failure: unknown): string {
  const message = failure && typeof failure === "object" && "message" in failure ? failure.message : failure;
  return String(message);
}

export function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`Invalid ${name}`);
  return value.trim();
}

export function uuid(value: unknown, name: string): string {
  const id = text(value, name, 36);
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw new Error(`Invalid ${name}`);
  return id.toLowerCase();
}

export function boundedInt(value: unknown, name: string, max: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > max) throw new Error(`Invalid ${name}`);
  return Number(value);
}
