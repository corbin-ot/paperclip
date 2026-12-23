import { describe, expect, it } from "vitest";
import { capReason, failureMessage, gateReason, latestCompletion } from "../src/policy.js";

const candidate = "invoice-credit-rounding-v1";
const author = "invoice-fix-worker";
const steward = "invoice-steward";
const failure = { kind: "regression_failed", revision: candidate, actor_id: author };
const green = { kind: "regression_passed", revision: candidate, actor_id: author };
const review = { kind: "peer_review", revision: candidate, actor_id: steward };
const merge = { kind: "human_merge", revision: candidate, actor_id: "board-operator" };

describe("Goal Loop prototype: fixed is a gated verdict, not a scripted approach", () => {
  it("refuses a fix with no failing baseline, or with tests recorded out of order", () => {
    expect(gateReason([green, review, merge], candidate, true)).toBe("Record a failing regression first");
    expect(gateReason([green, failure, review, merge], candidate, true)).toBe("Record the passing regression for this revision after the failure");
  });

  it("refuses self-review and does not borrow a review from a different candidate", () => {
    const reason = "A different reviewer must review this revision after the passing test";
    expect(gateReason([failure, green, { ...review, actor_id: author }, merge], candidate, true)).toBe(reason);
    expect(gateReason([failure, green, { ...review, revision: "invoice-credit-rounding-v2" }, merge], candidate, true)).toBe(reason);
  });

  it("requires a human merge after review and accepts a complete record", () => {
    expect(gateReason([failure, green, merge, review], candidate, true)).toBe("A board user must record the human merge after review");
    expect(gateReason([failure, green, review], candidate, false)).toBeNull();
    expect(gateReason([failure, green, review, merge], candidate, true)).toBeNull();
  });
});

describe("Goal Loop prototype: one wake for the current worker result", () => {
  const failed = { id: "invoice-original-worker", status: "failed", createdAt: "2026-12-23T12:00:00Z", finishedAt: "2026-12-23T12:02:00Z" };
  const retried = { id: "invoice-recovery-worker", status: "succeeded", createdAt: "2026-12-23T12:03:00Z", finishedAt: "2026-12-23T12:04:00Z" };

  it("does not wake the steward for a superseded failure when a retry already succeeded", () => {
    expect(latestCompletion([retried, failed])?.id).toBe("invoice-recovery-worker");
    expect(latestCompletion([failed, retried])?.id).toBe("invoice-recovery-worker");
  });

  it("does not wake on the old failure while the retry is running", () => {
    expect(latestCompletion([failed, { ...retried, status: "running", finishedAt: null }])).toBeNull();
  });
});

describe("Goal Loop prototype: each bug has a spend, attempt and time cap", () => {
  const run = { created_at: "2026-12-23T12:00:00Z", cap_cents: 250, cap_attempts: 2, cap_minutes: 30, spent_cents: 249, attempts: 1 };
  const before = Date.parse("2026-12-23T12:29:59Z");

  it("allows remaining work but refuses new worker attempts at each cap", () => {
    expect(capReason(run, before, true)).toBeNull();
    expect(capReason({ ...run, spent_cents: 250 }, before, true)).toBe("Spend cap reached");
    expect(capReason({ ...run, attempts: 2 }, before, true)).toBe("Attempt cap reached");
    expect(capReason(run, Date.parse("2026-12-23T12:30:00Z"), true)).toBe("Time cap reached");
  });

  it("permits steward assessment when the last allowed worker attempt has settled", () => {
    expect(capReason({ ...run, attempts: 2 }, before, false)).toBeNull();
  });
});

describe("Goal Loop prototype: a refused action tells the operator why", () => {
  it("shows the reason from the host's plain bridge error, which is not an Error instance", () => {
    expect(failureMessage({ code: "WORKER_ERROR", message: "Record a failing regression first" })).toBe("Record a failing regression first");
  });
});
