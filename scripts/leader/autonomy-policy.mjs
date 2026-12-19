// No prompt, gate text, client flag or decision reference is an authority. Caller verifies the
// signature, live identity, project binding and exact local plan again at the point of use.
import { createHash } from "node:crypto";
import {
  actorRef, createShiftRecord, isDigest, isId, isReadAction, isTime, matchesOwner, readOwner,
  readShift, readSteps, sameActor, updateShiftRecord, validActor,
} from "./autonomy-recovery.mjs";

export { holdShift, readShift } from "./autonomy-recovery.mjs";
const MAX_SHIFT_MS = 12 * 60 * 60_000;
const WARNING_MS = 30 * 60_000;
const unique = (values) => Array.isArray(values) && values.length > 0 && new Set(values).size === values.length;
const allowed = (action) => isReadAction(action) || action === "stage";
const digestFields = ["caseKey", "scopeDigest", "revision", "targetDigest", "resourceId", "inputDigest"];

function requirePolicy(ok, code) {
  if (!ok) throw new Error(`AUTONOMY_${code}`);
}

function validateTarget(target, spec, actions) {
  const { caseKey, scopeDigest, revision, targetDigest, action = "inspect", resourceId, inputDigest, outputDigest } = target;
  requirePolicy(spec && digestFields.every((k) => isDigest(target[k])) && scopeDigest === spec.scopeDigest && revision === spec.revision &&
    actions.includes(action) && (isDigest(outputDigest) || (action !== "stage" && outputDigest === undefined)) &&
    Array.isArray(spec.requiredChecks) && spec.requiredChecks.some((check) => isId(check?.checkId) && check.targetDigest === targetDigest),
  "INVALID_TARGET");
  return { caseKey, scopeDigest, revision, targetDigest, action, resourceId, inputDigest, ...(outputDigest ? { outputDigest } : {}) };
}

export function startShift(root, contract, specs, actor, now) {
  const { shiftId, projectId, owner, fallback = null, caseKeys, expiresAt, dueAt, maxExtraCostVnd, maxRounds,
    ownerDecisionRef, actions = ["inspect"], targets } = contract;
  requirePolicy(isId(shiftId) && sameActor(owner, actor) && owner.projectId === projectId &&
    (fallback === null || (validActor(fallback) && fallback.projectId === projectId &&
      fallback.terminal !== owner.terminal && fallback.ompSessionId !== owner.ompSessionId)), "INVALID_SHIFT_OWNER");
  requirePolicy(isTime(now) && isTime(expiresAt) && expiresAt > now && expiresAt - now <= MAX_SHIFT_MS &&
    isTime(dueAt) && isId(ownerDecisionRef) && maxExtraCostVnd === 0 && [1, 2].includes(maxRounds) &&
    unique(actions) && actions.every(allowed), "INVALID_SHIFT_LIMITS");
  requirePolicy(unique(caseKeys) && caseKeys.length <= 256 && caseKeys.every(isDigest) && Array.isArray(specs) &&
    specs.length === caseKeys.length && Array.isArray(targets) && targets.length > 0, "INVALID_SHIFT_CASES");
  const byKey = new Map(specs.map((s) => [s.caseKey, s]));
  const dueDates = new Map();
  for (const key of caseKeys) {
    const spec = byKey.get(key);
    requirePolicy(spec?.mode === "pilot" && spec.projectId === projectId && isTime(spec.dueAt), "CASE_MISMATCH");
    dueDates.set(key, spec.dueAt);
  }
  const plans = targets.map((t) => validateTarget(t, byKey.get(t.caseKey), actions));
  const bound = new Set(plans.map((t) => t.caseKey));
  requirePolicy(bound.size === caseKeys.length && unique(plans.map((t) => [t.caseKey, t.action, t.targetDigest, t.inputDigest].join(":"))),
    "MISSING_OR_AMBIGUOUS_TARGET");
  return createShiftRecord(root, {
    shiftId, projectId, owner: actorRef(owner), fallback: fallback && actorRef(fallback), caseKeys: [...caseKeys],
    expiresAt, dueAt, maxExtraCostVnd, maxRounds, ownerDecisionRef, actions: [...actions], targets: plans,
    startedAt: now, decisionRefs: [ownerDecisionRef], alertIds: [],
  }, dueDates);
}

function checkOwner(root, shift, key, actor) {
  const owner = readOwner(root, key);
  requirePolicy(matchesOwner(shift, owner) && sameActor(owner.actor, actor), "OWNER_FENCED");
}

export function resumeShift(root, shiftId, actor, decision, now) {
  return updateShiftRecord(root, shiftId, null, (shift) => {
    const { ownerDecisionRef, approvedAt, expiresAt, reconciled } = decision;
    requirePolicy(shift.heldAt !== null && isTime(now) && isTime(approvedAt) && approvedAt > shift.lastHeldAt && approvedAt <= now &&
      isTime(expiresAt) && now < expiresAt && expiresAt <= shift.expiresAt && reconciled === true &&
      isId(ownerDecisionRef) && !shift.decisionRefs.includes(ownerDecisionRef), "RESUME_DENIED");
    for (const key of shift.caseKeys) {
      checkOwner(root, shift, key, actor);
      requirePolicy(readSteps(root, key).every((s) => s.status === "confirmed"), "UNRESOLVED_EFFECT");
    }
    shift.decisionRefs.push(ownerDecisionRef);
    Object.assign(shift, { ownerDecisionRef, expiresAt });
  }, true);
}

/** Shared by the read-only owner inbox and the signed shift planner. A
 * forecast changes ordering and warning time, never permission or budget. */
export function deadlineRisk(dueAt, now, { estimateMs = 0, samples = 0 } = {}) {
  const remaining = dueAt - now;
  const lead = Math.max(WARNING_MS, estimateMs);
  const warning = remaining <= 0 ? "OVERDUE" : remaining <= lead ? "DUE_SOON" : null;
  return { dueAt, estimateMs, samples, slackMs: remaining - estimateMs, warning };
}

// Counts include every child job and retry. Missing evidence is never treated as a negative finding.
export function decideStep(shift, context, now) {
  const { caseKey, owner, actor, action = "inspect", costVnd, activity, ready, loadOk, gates, dependenciesMet,
    rounds, reviews, kind, estimateMs = 0, priority = 0 } = context;
  requirePolicy(isTime(now) && isDigest(caseKey) && isTime(shift.expiresAt) && isTime(shift.dueAt), "INVALID_DECISION");
  const target = shift.targets.find((t) => t.action === action && digestFields.every((k) => t[k] === context[k]) &&
    t.outputDigest === context.outputDigest);
  const dueAt = Math.min(shift.dueAt, isTime(owner?.dueAt) ? owner.dueAt : shift.dueAt, isTime(context.dueAt) ? context.dueAt : shift.dueAt);
  const risk = deadlineRisk(dueAt, now, { estimateMs: isTime(estimateMs) ? estimateMs : 0,
    samples: isTime(context.samples) ? context.samples : 0 });
  const nextCheckAt = Math.min(shift.expiresAt, now + 60_000, dueAt > now ? dueAt : Infinity,
    risk.warning ? Infinity : dueAt - Math.max(WARNING_MS, risk.estimateMs));
  const result = (action, reasonCode) => ({
    caseKey, action, reasonCode, nextCheckAt, ...risk, priority,
    scopeDigest: owner?.scopeDigest, revision: target?.revision ?? shift.targets.find((t) => t.caseKey === caseKey)?.revision,
  });
  if (!isTime(shift.startedAt) || now < shift.startedAt || now >= shift.expiresAt) return result("hold", "SHIFT_EXPIRED");
  if (shift.heldAt !== null) return result("hold", "SHIFT_HELD");
  if (!matchesOwner(shift, owner) || owner.caseKey !== caseKey || !sameActor(actor, owner.actor) || actor.projectId !== shift.projectId ||
      context.authority !== true || (context.epoch !== undefined && context.epoch !== owner.epoch)) return result("hold", "AUTHORITY_REQUIRED");
  if (!target || !shift.caseKeys.includes(caseKey) || owner.scopeDigest !== target.scopeDigest || !shift.actions.includes(action) ||
      !allowed(action) || context.isolated !== true || (action === "stage" && (owner.readOnly || kind === "review" || !isDigest(target.outputDigest)))) {
    return result("hold", "TARGET_NOT_APPROVED");
  }
  if (context.unresolvedEffects !== false || context.ticket !== false) return result("hold", "RECONCILE_REQUIRED");
  if (!Array.isArray(gates) || gates.some((g) => !["pending", "approved", "rejected"].includes(g?.state))) return result("hold", "GATE_UNKNOWN");
  if (gates.some((g) => g.state === "rejected")) return result("hold", "GATE_REJECTED");
  if (gates.some((g) => g.state === "pending")) return result("ask", "GATE_PENDING");
  if (!["idle", "busy"].includes(activity) || ![ready, dependenciesMet, loadOk].every((v) => typeof v === "boolean") ||
      !isTime(estimateMs) || !Number.isSafeInteger(priority) || (context.dueAt !== undefined && !isTime(context.dueAt))) {
    return result("hold", "READINESS_UNKNOWN");
  }
  if (!isTime(rounds) || !isTime(reviews) || !["work", "review"].includes(kind) || ![1, 2].includes(shift.maxRounds) ||
      rounds > shift.maxRounds || reviews > 1 || (kind === "work" ? rounds >= shift.maxRounds : reviews >= 1)) return result("hold", "ROUND_LIMIT");
  if (costVnd !== 0 || shift.maxExtraCostVnd !== 0) return result("ask", "COST_NOT_CONFIRMED");
  if (activity !== "idle" || !ready) return result("wait", "NOT_READY");
  if (!dependenciesMet) return result("wait", "DEPENDENCY_PENDING");
  if (!loadOk) return result("wait", "LOAD_PRESSURE");
  return result("run", "READY");
}

/** A blocked branch reserves its approved resource regardless of priority or supplied context. */
export function planSteps(shift, contexts, now) {
  const byCase = new Map(contexts.map((c) => [c.caseKey, c]));
  requirePolicy(byCase.size === contexts.length, "DUPLICATE_CASE_CONTEXT");
  const rows = contexts.map((c) => decideStep(shift, c, now))
    .sort((a, b) => a.slackMs - b.slackMs || a.dueAt - b.dueAt || b.priority - a.priority || a.caseKey.localeCompare(b.caseKey));
  const ready = new Set(rows.filter((d) => d.action === "run").map((d) => d.caseKey));
  const taken = new Set(shift.targets.filter((t) => !ready.has(t.caseKey)).map((t) => t.resourceId));
  for (const row of rows) {
    if (row.action !== "run") continue;
    const resource = byCase.get(row.caseKey).resourceId;
    if (taken.has(resource)) Object.assign(row, { action: "wait", reasonCode: "RESOURCE_BUSY" });
    else taken.add(resource);
  }
  // Suggestions can only point to final, admitted rows of this actor. Keep
  // ask/wait/hold semantics: a suggestion is not authorization of this row.
  const admitted = rows.filter(d => d.action === "run");
  for (const row of rows) {
    if (row.action !== "ask" && row.action !== "wait") continue;
    const current = byCase.get(row.caseKey);
    for (const other of admitted) {
      const candidate = byCase.get(other.caseKey);
      if (current.resourceId === candidate.resourceId || !sameActor(current.actor, candidate.actor)) continue;
      (row.alternatives ??= []).push(other.caseKey);
      if (row.alternatives.length === 3) break;
    }
    if (row.reasonCode === "RESOURCE_BUSY" && row.alternatives) {
      Object.assign(row, { action: "alternate", alternateCaseKey: row.alternatives[0] });
    }
  }
  return rows;
}

// Alert text is generated locally. Only opaque group hashes are ever acknowledged on disk.
function alertKey(shift, row, reasonCode) {
  requirePolicy(isId(reasonCode) && shift.targets.some((t) => t.caseKey === row.caseKey &&
    t.scopeDigest === row.scopeDigest && t.revision === row.revision), "INVALID_ALERT");
  return createHash("sha256").update(JSON.stringify([shift.shiftId, row.caseKey, row.scopeDigest, reasonCode, row.revision])).digest("hex");
}

export function pendingAlerts(root, shiftId, decisions) {
  const shift = readShift(root, shiftId);
  const seen = new Set(shift.alertIds);
  const alerts = [];
  for (const d of decisions) {
    const reasons = d.action === "ask" || d.action === "hold" ? [d.reasonCode] : [];
    if (d.warning) reasons.push(d.warning);
    for (const reasonCode of reasons) {
      const alertId = alertKey(shift, d, reasonCode);
      if (seen.has(alertId)) continue;
      seen.add(alertId);
      const deadline = reasonCode === "DUE_SOON" || reasonCode === "OVERDUE";
      alerts.push({
        alertId, shiftId, caseKey: d.caseKey, scopeDigest: d.scopeDigest, revision: d.revision,
        reasonCode, action: d.action, dueAt: d.dueAt, nextCheckAt: d.nextCheckAt,
        ...(deadline ? { estimateMs: d.estimateMs, samples: d.samples, slackMs: d.slackMs } : {}),
        ...(d.alternatives ? { alternatives: d.alternatives } : {}),
        question: deadline ? "Reprioritize this case?" : `Review ${reasonCode} with the owner?`,
        safeOption: "Keep existing limits; do not retry an uncertain effect.",
        ifWaiting: reasonCode === "OVERDUE" ? "Deadline already missed." : "Delivery may be delayed.",
        alternative: "Continue authorized independent work only.",
      });
    }
  }
  return alerts;
}

/** Call only after publication. A fallback may acknowledge alerts only on cases it actually owns. */
export function ackAlerts(root, shiftId, alerts, actor, now) {
  requirePolicy(Array.isArray(alerts) && alerts.length > 0, "INVALID_ALERT_ACK");
  const keys = [...new Set(alerts.map((a) => a.caseKey))];
  return updateShiftRecord(root, shiftId, keys, (shift) => {
    requirePolicy(isTime(now) && now >= shift.startedAt, "INVALID_ACK_TIME");
    for (const key of keys) checkOwner(root, shift, key, actor);
    const ids = new Set(shift.alertIds);
    for (const a of alerts) {
      requirePolicy(a.shiftId === shiftId && alertKey(shift, a, a.reasonCode) === a.alertId, "INVALID_ALERT_ACK");
      ids.add(a.alertId);
    }
    shift.alertIds = [...ids];
  });
}
