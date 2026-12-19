// Historical signals are projections, never dispatch or promotion decisions. No
// paths, explanations, worker-selected skill names or commands leave the ledger.
import { createHash } from "node:crypto";
import { isSupersededRound } from "./round-fence.mjs";

export const CHECKS = ["adhoc", "storefront", "dashboard", "sheet"];
export const ROUND_KINDS = ["work", "followup", "review", "close"];
const positive = v => Number.isSafeInteger(v) && v > 0;
export const fingerprint = values => createHash("sha256").update(JSON.stringify(values)).digest("hex");

function usable(job, r, now) {
  return positive(r?.n) && ROUND_KINDS.includes(r.kind) && positive(r.dispatchedAt) && r.dispatchedAt <= now &&
    !r.abandoned && !r.parked && !isSupersededRound(job, r);
}

// The planner and offline trials must agree on what constitutes a timed round.
export function measuredRound(job, r, now) {
  return usable(job, r, now) && r.deadAt == null && !r.recoveredFromDead && !r.undelivered &&
    (r.sent === undefined || r.sent === true) && r.supersededBy == null && r.report?.status !== "NEEDS_INPUT" &&
    positive(r.settledAt) && r.settledAt > r.dispatchedAt && r.settledAt <= now;
}

// Nearest-rank P75 leaves headroom for slower rounds without trusting a
// single outlier. Below three observations keep the policy's fixed lead time.
export function forecastMs(sorted) {
  return sorted.length < 3 ? 0 : sorted[Math.ceil(sorted.length * 0.75) - 1];
}

export function roundEstimates(entries, now) {
  const values = new Map(ROUND_KINDS.map(k => [k, []]));
  for (const { job } of entries) {
    for (const r of job.rounds) {
      if (!measuredRound(job, r, now)) continue;
      values.get(r.kind).push(r.settledAt - r.dispatchedAt);
    }
  }
  const estimates = {};
  for (const [kind, times] of values) {
    const samples = times.length;
    const estimateMs = forecastMs(times.sort((a, b) => a - b));
    estimates[kind] = { estimateMs, samples };
  }
  return estimates;
}

export const CHECK_GUIDANCE = {
  adhoc: "Measure the stated outcome after handover. Record passing and failing counts or compare the delivered digest with the expected revision.",
  storefront: "Measure the same storefront target after handover on mobile and desktop. Require certified QA and a passing matrix.",
  dashboard: "Re-read the exact issue, host and shop. Check the comment count from the dashboard, not the worker summary.",
  sheet: "Compare the sheet readback with the claimed cells. Recheck foreign, added and removed cells before reporting success.",
};

const FIXES = {
  INVALID_REPORT: ["leader-worker-report-envelope", "Add a worked report example and lint it before handover.", "A valid envelope passes; malformed and mismatched rounds fail."],
  UNDELIVERED: ["antifan-leader", "Add a delivery check before retrying a silent worker.", "A late start is reconciled without sending duplicate work."],
  WORKER_DEAD: ["antifan-leader", "Document checking activity and settlement before replacing an exited worker.", "A live slow worker is not replaced; a late report cannot supersede its retry."],
};

// One failure per original request and signal, not one per attempt, message or
// child job. Feedback jobs without a case can still share a single issue.
export function skillProposals(entries, now) {
  const groups = new Map();
  for (const { job } of entries) {
    const { kind, issueId, host, shop } = job.subject;
    const request = job.autonomy?.caseKey ?? (kind === "feedback" && issueId && shop && host
      ? fingerprint([host, shop, issueId]) : job.job);
    function add(signal, check = null) {
      const id = fingerprint(["skill", kind, signal, check]);
      if (!groups.has(id)) groups.set(id, { id, signal, kind, check, requests: new Set() });
      groups.get(id).requests.add(request);
    }
    for (const r of job.rounds) {
      if (!usable(job, r, now)) continue;
      if (r.deadAt || r.undelivered) {
        if (positive(r.deadAt) && r.deadAt >= r.dispatchedAt && r.deadAt <= now && !r.settledAt) add(r.undelivered ? "UNDELIVERED" : "WORKER_DEAD");
        continue;
      }
      if (!positive(r.settledAt) || r.settledAt < r.dispatchedAt || r.settledAt > now) continue;
      if (r.report?.valid === false && Array.isArray(r.report.errors) && r.report.errors.length) add("INVALID_REPORT");
      if (r.kind === "review" || r.report?.valid !== true || r.report.status !== "DONE") continue;
      for (const check of CHECKS) {
        const entry = r.verification?.[check];
        const at = entry?.recordedAt ?? entry?.at;
        if (entry?.status === "FAIL" && !entry.override && positive(at) && at >= r.settledAt && at <= now) add("CHECK_FAILED", check);
      }
    }
  }
  const proposals = [];
  for (const { id, signal, kind, check, requests } of groups.values()) {
    if (requests.size < 2) continue;
    const [skill, change, verify] = check ? ["antifan-leader", `Add a ${check} example: ${CHECK_GUIDANCE[check]}`,
      "An independent recheck of the repaired scope passes; an unrelated PASS does not count."] : FIXES[signal];
    proposals.push({ id, signal, kind, check, cases: requests.size, state: "proposed", skill, change, verify });
  }
  return proposals.sort((a, b) => b.cases - a.cases || a.id.localeCompare(b.id));
}
