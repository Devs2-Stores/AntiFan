// An inbox resolution is not a verification, gate decision, or case verdict.
// The original occurrence remains auditable even if a check gets re-recorded.
import fs from "node:fs";
import path from "node:path";
import { ownerDocument } from "./autonomy-host.mjs";
import { isDigest, isTime } from "./autonomy-recovery.mjs";
import { isSupersededRound } from "./round-fence.mjs";
import { CHECKS, fingerprint } from "./ops-history.mjs";

function occurrence(check, entry) {
  return { check, at: entry.recordedAt ?? entry.at, digest: fingerprint(entry),
    ...(isDigest(entry.proofId) ? { proofId: entry.proofId } : {}) };
}

/** The ledger's latest value remains the public verification. Do not retain
 * a duplicate of its free text or evidence paths when that value changes. */
export function setVerification(round, check, entry) {
  const old = round.verification[check];
  if (old?.status === "WARN") {
    (round.warningHistory ??= []).push(occurrence(check, old));
  }
  round.verification[check] = entry;
}

function resolvedByOwner(root, id, at, now) {
  const dir = path.join(root, "warning-resolutions");
  const file = path.join(dir, `${id}.json`);
  try {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || !fs.lstatSync(file, { throwIfNoEntry: false })) return false;
    const doc = ownerDocument(root, file, "resolve-warning", id);
    return doc.decision === "resolved" && isTime(doc.decidedAt) && doc.decidedAt >= at && doc.decidedAt <= now;
  } catch {
    // Missing, unreadable, tampered or wrongly scoped signatures never retire a warning.
    return false;
  }
}

export function unresolvedWarnings(root, job, delivery, now) {
  const out = [];
  for (const r of job.rounds) {
    if (r.deadAt || r.undelivered || isSupersededRound(job, r)) continue;
    const warnings = new Map();
    const remember = w => warnings.set(`${w.check}:${isDigest(w.proofId) ? w.proofId : w.digest}`, w);
    for (const old of r.warningHistory ?? []) {
      if (CHECKS.includes(old?.check) && isDigest(old.digest)) remember(old);
    }
    // Pilot records are written only under the existing case lock. Their
    // immutable proof store also covers same-round overwrites on older jobs.
    const proofs = delivery?.proofs.filter(p => p.job === job.job && p.epoch === job.autonomy.epoch && p.round === r.n &&
      p.result === "WARN" && CHECKS.includes(p.checkId) && isTime(p.recordedAt) && p.recordedAt <= now) ?? [];
    for (const p of proofs) {
      remember({ check: p.checkId, at: p.recordedAt, digest: p.proofId, proofId: p.proofId });
    }
    for (const check of CHECKS) {
      const entry = r.verification?.[check];
      if (entry?.status === "WARN") remember(occurrence(check, entry));
    }
    for (const w of warnings.values()) {
      // A later PASS alone is never enough. Require the same job, check,
      // revision and target, a distinct handover, and independent acceptance.
      const proof = proofs.find(p => p.proofId === w.proofId && p.checkId === w.check && p.recordedAt === w.at);
      if (delivery?.accepted && proof && delivery.proofs.some(p => p.result === "PASS" && p.job === job.job &&
          p.checkId === proof.checkId && p.round > r.n && p.epoch === proof.epoch && p.revision === proof.revision &&
          p.targetDigest === proof.targetDigest && p.measuredAt > proof.recordedAt && job.rounds.some(later =>
            later.n === p.round && ["work", "followup"].includes(later.kind) && !later.deadAt && !isSupersededRound(job, later) &&
            later.verification?.[w.check]?.proofId === p.proofId))) continue;
      const at = isTime(w.at) ? w.at : r.dispatchedAt;
      const id = fingerprint(["warning", job.job, job.createdAt, job.leader, job.subject, job.scope, job.autonomy,
        r.n, r.dispatchedAt, r.autonomyRevision, w.check, at, proof?.proofId ?? w.digest]);
      if (!resolvedByOwner(root, id, at, now)) out.push({ id, round: r.n, check: w.check, closed: job.state === "closed" });
    }
  }
  return out;
}
