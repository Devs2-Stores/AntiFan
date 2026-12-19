// Read-only owner projection. Do not use board rows: those intentionally
// contain private job names, question text, gate titles and worker messages.
import fs from "node:fs";
import path from "node:path";
import { actorFromMain, autonomyRoot, localBytes, localJson } from "./autonomy-host.mjs";
import { isPilot } from "./autonomy-binding.mjs";
import { readLedger } from "./autonomy-cases.mjs";
import { deadlineRisk, readShift } from "./autonomy-policy.mjs";
import { isId, isTime, readOwner } from "./autonomy-recovery.mjs";
import { jobsRoot } from "./autonomy-report.mjs";
import { requireReconciled, shiftCommand } from "./autonomy-shift.mjs";
import { evaluateDelivery, readProofs } from "./autonomy-verdict.mjs";
import { JOB_SCHEMA } from "./job-ready.mjs";
import { isOpenRound, isSupersededRound } from "./round-fence.mjs";
import { CHECK_GUIDANCE, fingerprint, ROUND_KINDS, roundEstimates, skillProposals } from "./ops-history.mjs";
import { unresolvedWarnings } from "./ops-warnings.mjs";

const options = {
  INCOMPLETE_DATA: [0, "Can the missing ledger data be reconciled?", "Hold affected work. Do not infer acceptance from missing data.", "Inspect the local jobs and signed ledger before retrying."],
  SAFETY_STOP: [0, "Has the incident been reconciled?", "Keep the trial stopped.", "Review the signed incident with the owner."],
  SHIFT_BLOCKED: [0, "How should the blocked step be handled?", "Preserve the hold and all limits. Do not replay effects.", "Reconcile, then reassess independently authorized work."],
  GATE_PENDING: [1, "Does the owner approve this exact gate?", "Leave the gate pending.", "Review locally, then use gate-resolve with the required owner decision."],
  NEEDS_INPUT: [1, "What decision is missing from the worker?", "Pause the affected work.", "Review the request privately; answer only within the approved scope."],
  QUESTION_PENDING: [1, "Can this worker question be answered within scope?", "Leave the question pending.", "Review questions locally and reply only with an authorized answer."],
  DEADLINE_RISK: [1, "Reprioritize before the deadline?", "Keep all existing limits and inform the owner of the risk.", "Reassess independent work through autonomy next. Do not expand the shift."],
  UNRESOLVED_WARN: [2, "Has this check been independently resolved?", "Keep the warning open, including after close.", "Remeasure the same scope after repair or provide a signed resolve-warning decision."],
  REVIEW_DELIVERY: [2, "Is independent verification complete?", "Do not treat closure as acceptance.", "Inspect the case verdict and obtain fresh evidence for the affected scope."],
  APPROVAL_PENDING: [2, "Does the owner accept the verified work?", "Do not close without approval.", "Review evidence privately and request corrections if needed."],
  UNASSIGNED: [2, "Who owns this request?", "Do not start unassigned work.", "Bind a new job only within the authorized project."],
  SKILL_PROPOSAL: [3, "Review this recurring failure pattern?", "Leave the skill unchanged.", "Review the proposed guidance and its verification scenario offline."],
  TRIAL_REVIEW: [3, "Review the measured candidate?", "Keep the current baseline.", "Inspect the isolated trial and its samples; no automatic application."],
};

export const jobRef = name => fingerprint(["job", name]);
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const validRound = r => Number.isSafeInteger(r?.n) && r.n > 0 && ROUND_KINDS.includes(r.kind) &&
  isTime(r.dispatchedAt) && (r.warningHistory === undefined || Array.isArray(r.warningHistory));

// Unlike the legacy best-effort board, a partial read must be visible. Do not
// follow a job's reportPath, cwd, evidence paths or links into another project.
function snapshot() {
  const base = jobsRoot();
  const entries = [];
  let incomplete = false;
  const baseStat = stat(base);
  if (!baseStat) return { entries, incomplete };
  if (!baseStat.isDirectory()) throw new Error("Unsafe job directory");
  for (const dirent of fs.readdirSync(base, { withFileTypes: true })) {
    if (dirent.isSymbolicLink()) { incomplete = true; continue; }
    if (!dirent.isDirectory()) continue;
    const dir = path.join(base, dirent.name);
    const file = path.join(dir, "job.json");
    try {
      if (!stat(file) && !stat(path.join(dir, ".pilot"))) continue;
      const job = JSON.parse(localBytes(file, 8 * 1024 * 1024).toString("utf8"));
      if (job?.schema !== JOB_SCHEMA || job.job !== dirent.name || !isId(job.leader?.terminal) ||
          !["feedback", "adhoc"].includes(job.subject?.kind) || !Array.isArray(job.rounds) || !job.rounds.every(validRound) ||
          new Set(job.rounds.map(r => r.n)).size !== job.rounds.length || !Array.isArray(job.gates ?? [])) {
        incomplete = true;
        continue;
      }
      entries.push({ dir, job });
    } catch { incomplete = true; }
  }
  return { entries, incomplete };
}

// Reuse the delivery proof rules, never infer learning from a close, an
// unreviewed Core candidate, a report summary or a typed PASS. Only historical
// measurements are projected here; this does not certify the live product.
function readCases(root, entries, now, partial) {
  const byKey = new Map();
  let incomplete = partial;
  let ledger;
  try { ledger = readLedger(root); } catch { return { byKey, incomplete: true }; }
  for (const spec of ledger.cases) byKey.set(spec.caseKey, { spec, jobs: [], dueAt: spec.dueAt, proofs: [], accepted: false });
  for (const { job, dir } of entries) {
    if (!job.autonomy && !stat(path.join(dir, ".pilot"))) continue;
    const data = byKey.get(job.autonomy?.caseKey);
    if (!data) { incomplete = true; continue; }
    data.jobs.push(job);
    try { isPilot(dir, job); } catch { data.invalid = true; incomplete = true; }
  }
  for (const event of ledger.events) {
    const data = byKey.get(event.caseKey);
    if (event.kind === "reopen") data.reopenedAt = Math.max(data.reopenedAt ?? 0, event.startedAt);
    if (event.kind === "safety" || (data.spec.mode === "pilot" && event.costMicros > 0)) data.unsafe = true;
  }
  for (const data of byKey.values()) {
    const { spec, jobs } = data;
    if (data.invalid || !jobs.length) continue;
    try {
      data.proofs = readProofs(root, spec.caseKey);
      const verdict = evaluateDelivery({ ...spec, reopenedAt: data.reopenedAt }, jobs, data.proofs, now);
      if (spec.mode === "pilot") {
        const owner = readOwner(root, spec.caseKey);
        const shift = readShift(root, owner.shiftId);
        data.dueAt = Math.min(spec.dueAt, owner.dueAt, shift.dueAt);
        if (owner.status !== "active" || !shift.caseKeys.includes(spec.caseKey) || shift.projectId !== spec.projectId ||
            jobs.some(j => j.autonomy.epoch !== owner.epoch)) throw new Error("Unreconciled case");
        requireReconciled(root, spec.caseKey, jobs.map(job => ({ dir: path.join(jobsRoot(), job.job), job })));
      }
      data.accepted = !partial && !data.unsafe && verdict.verdict === "accepted" &&
        jobs.every(j => !j.gates?.some(g => g?.state !== "approved"));
      data.qualifiedAt = verdict.qualifiedAt;
      data.review = ["failed", "needs-review"].includes(verdict.verdict) || (!data.accepted && jobs.every(j => j.state === "closed"));
    } catch { incomplete = true; data.invalid = true; }
  }
  return { byKey, incomplete };
}

// A peer receives a check-specific operational pattern and aggregate support,
// never a claim, project identity, prompt, artifact, example or source path.
function sharedLessons(byKey, leader, kind, now) {
  const groups = new Map();
  for (const { accepted, jobs, qualifiedAt, spec, proofs } of byKey.values()) {
    if (!accepted || jobs.some(j => j.leader.terminal === leader || j.state !== "closed" || !isTime(j.closedAt) ||
        j.closedAt > now || j.closedAt < qualifiedAt)) continue;
    for (const { checkId: check, targetDigest } of spec.requiredChecks) {
      if (kind && check !== kind) continue;
      const source = jobs.find(j => {
        const latest = j.rounds.findLast(r => ["work", "followup"].includes(r.kind) && !isSupersededRound(j, r));
        const entry = latest?.verification?.[check];
        return entry?.status === "PASS" && proofs.some(p => p.proofId === entry.proofId && p.job === j.job &&
          p.round === latest.n && p.checkId === check && p.targetDigest === targetDigest && p.result === "PASS");
      });
      if (!source) continue;
      const current = source.rounds.findLast(r => ["work", "followup"].includes(r.kind) && !isSupersededRound(source, r));
      if (!groups.has(check)) groups.set(check, { cases: 0, recovered: 0, leaders: new Set() });
      const g = groups.get(check);
      g.cases++;
      g.leaders.add(source.leader.terminal);
      if (proofs.some(p => p.job === source.job && p.epoch === source.autonomy.epoch && p.checkId === check &&
          p.targetDigest === targetDigest && p.revision === spec.revision && p.round < current.n && p.recordedAt < current.dispatchedAt &&
          ["WARN", "FAIL"].includes(p.result) && source.rounds.some(r => r.n === p.round && !r.deadAt && !isSupersededRound(source, r) &&
            r.verification?.[check]?.proofId === p.proofId))) g.recovered++;
    }
  }
  return [...groups].map(([check, g]) => ({ check, cases: g.cases, recovered: g.recovered, leaders: g.leaders.size,
    guidance: CHECK_GUIDANCE[check] })).sort((a, b) => b.recovered - a.recovered || b.cases - a.cases || a.check.localeCompare(b.check));
}

function pendingQuestions(dir, job) {
  const folder = path.join(dir, "questions");
  if (!stat(folder)?.isDirectory()) return [];
  const pending = [];
  for (const id of fs.readdirSync(folder)) {
    const match = /^(q-\d{1,9})\.json$/.exec(id);
    if (!match || stat(path.join(folder, `${match[1]}.answer.json`))) continue;
    const q = localJson(path.join(folder, id));
    if (job.rounds.some(r => isOpenRound(job, r) && r.n === q?.round && isId(q.worker) && r.worker?.terminal === q.worker)) {
      pending.push({ questionId: match[1], round: q.round });
    }
  }
  return pending;
}

function ticket(items, type, fields, key) {
  const [priority, question, safeOption, alternative] = options[type];
  const id = fields.id ?? fingerprint([type, fields.jobRef, fields.caseKey, key]);
  items.set(id, { id, type, priority, question, safeOption, alternative, ...fields });
}

async function ownerInbox({ root, entries, byKey, incomplete, decisions, estimates, proposals, leader, now }) {
  const items = new Map();
  const plan = decisions && new Map(decisions.map(d => [d.caseKey, d]));
  for (const { dir, job } of entries) {
    const data = byKey.get(job.autonomy?.caseKey);
    const refs = { jobRef: jobRef(job.job), ...(data ? { caseKey: data.spec.caseKey } : {}) };
    for (const warn of unresolvedWarnings(root, job, data, now)) ticket(items, "UNRESOLVED_WARN", { ...refs, ...warn });
    if (["closed", "parked"].includes(job.state)) continue;
    for (const gate of job.gates ?? []) {
      if (gate?.state !== "pending") continue;
      if (typeof gate.id !== "string" || !/^g-\d{1,9}$/.test(gate.id)) { incomplete = true; continue; }
      const alternatives = plan?.get(refs.caseKey)?.alternatives ?? [];
      ticket(items, "GATE_PENDING", { ...refs, gateId: gate.id, alternatives }, gate.id);
    }
    if (job.state === "verified" && job.subject.kind === "feedback") {
      const latest = job.rounds.findLast(r => r.kind !== "review" && !isSupersededRound(job, r));
      if (!latest?.deadAt && latest?.report?.valid === true && latest.report.status === "DONE") ticket(items, "APPROVAL_PENDING", refs);
    }
    if (job.state === "needs_input") ticket(items, "NEEDS_INPUT", refs);
    if (["dispatched", "needs_input"].includes(job.state)) {
      try {
        for (const q of pendingQuestions(dir, job)) ticket(items, "QUESTION_PENDING", { ...refs, ...q }, q.questionId);
      } catch { incomplete = true; }
    }
    if (!job.autonomy && isTime(job.dueAt) && job.dueAt > 0) {
      const active = job.rounds.findLast(r => isOpenRound(job, r));
      const risk = deadlineRisk(job.dueAt, now, estimates[active?.kind ?? (job.rounds.length ? "followup" : "work")]);
      if (risk.warning) ticket(items, "DEADLINE_RISK", { ...refs, ...risk });
    }
  }
  for (const data of byKey.values()) {
    const { spec: { caseKey }, jobs } = data;
    if ((leader && !jobs.some(j => j.leader.terminal === leader)) || (plan && !plan.has(caseKey))) continue;
    if (data.unsafe) ticket(items, "SAFETY_STOP", { caseKey });
    if (data.accepted) continue;
    if (!jobs.length) ticket(items, "UNASSIGNED", { caseKey });
    if (data.review) ticket(items, "REVIEW_DELIVERY", { caseKey });
    const row = plan?.get(caseKey);
    const alternatives = row?.alternatives ?? [];
    if (row && row.action !== "run" && row.reasonCode !== "GATE_PENDING") {
      ticket(items, "SHIFT_BLOCKED", { caseKey, reasonCode: row.reasonCode, alternatives }, row.reasonCode);
    }
    const started = jobs.some(j => j.rounds.some(r => r.settledAt && !r.deadAt && !isSupersededRound(j, r)));
    const risk = deadlineRisk(row?.dueAt ?? data.dueAt, now, row ?? (started ? estimates.followup : estimates.work));
    if (risk.warning) ticket(items, "DEADLINE_RISK", { caseKey, ...risk, alternatives });
  }
  if (incomplete) ticket(items, "INCOMPLETE_DATA", {});
  for (const proposal of proposals) ticket(items, "SKILL_PROPOSAL", proposal);
  if (!leader && !plan) {
    const { readTrialDecisions } = await import("./kaizen-trial.mjs");
    try {
      for (const { id, ...metrics } of readTrialDecisions(path.join(root, "kaizen"))) {
        ticket(items, "TRIAL_REVIEW", { trialId: id, ...metrics }, id);
      }
    } catch (error) {
      // A damaged proposal ledger must not hide outstanding safety decisions.
      if (!["invalid-history", "unsafe-directory"].includes(error.message) && !error.code) throw error;
      ticket(items, "INCOMPLETE_DATA", { source: "trial-history" }, "trial-history");
    }
  }
  return [...items.values()].sort((a, b) => a.priority - b.priority || (a.slackMs ?? Infinity) - (b.slackMs ?? Infinity) ||
    (b.cases ?? 0) - (a.cases ?? 0) || a.id.localeCompare(b.id));
}

/** Only an authenticated next preview supplies actionable alternatives. A
 * --leader selector never becomes a credential or changes any shift. */
export async function readOperations(cmd, { leader, kind, shift } = {}) {
  const root = autonomyRoot();
  if (cmd === "shared-lessons" && process.env.LEADER_LEARN === "off") return { disabled: true, lessons: [] };
  const all = snapshot();
  const decisions = shift ? (await shiftCommand(root, "next", { shift }, actorFromMain(root))).decisions : null;
  const now = Date.now();
  const entries = decisions ? all.entries.filter(e => decisions.some(d => d.caseKey === e.job.autonomy?.caseKey))
    : leader ? all.entries.filter(e => e.job.leader.terminal === leader) : all.entries;
  if (cmd === "skill-proposals") return { incomplete: all.incomplete, proposals: skillProposals(entries, now) };
  const { byKey, incomplete } = readCases(root, all.entries, now, all.incomplete);
  if (cmd === "shared-lessons") return { incomplete, lessons: incomplete ? [] : sharedLessons(byKey, leader, kind, now) };
  const items = await ownerInbox({ root, entries, byKey, incomplete, decisions, estimates: roundEstimates(all.entries, now),
    proposals: skillProposals(entries, now), leader, now });
  return { at: now, items };
}
