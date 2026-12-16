import fs from 'node:fs';
import path from 'node:path';
import { readCase, readLedger, summarizeCases } from './autonomy-cases.mjs';
import { evaluateDelivery, readProofs } from './autonomy-verdict.mjs';
import { learningStats } from './autonomy-learning.mjs';
import { readOwner, readSteps } from './autonomy-recovery.mjs';
import { autonomyRoot, digest, localBytes, localJson } from './autonomy-host.mjs';
import { opportunityDigest } from './opportunity-scan.mjs';
import { readShift } from './autonomy-policy.mjs';
import { scanLeaderJobs } from './job-ready.mjs';

const DEFAULT_JOBS_ROOT = 'E:/Work/scratch/leader';
export const jobsRoot = () => path.resolve(process.env.LEADER_JOBS_ROOT || DEFAULT_JOBS_ROOT);

// The legacy board skips unreadable jobs. A missing job could conceal an
// outstanding warning, so certification and transfer require a complete scan.
export function inventory() {
  const base = jobsRoot();
  let names;
  try {
    names = fs.readdirSync(base, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const entries = scanLeaderJobs({ jobsRoot: base });
  const known = new Set(entries.map(({ dir }) => dir));
  for (const d of names) {
    if (!d.isDirectory() && !d.isSymbolicLink()) continue;
    const dir = path.join(base, d.name);
    if (d.isSymbolicLink() || (!known.has(dir) && (fs.existsSync(path.join(dir, 'job.json')) || fs.existsSync(path.join(dir, '.pilot'))))) {
      throw new Error('Incomplete job inventory; reconcile before proceeding');
    }
  }
  for (const { dir, job } of entries) {
    if ((job.autonomy?.mode === 'pilot') !== fs.existsSync(path.join(dir, '.pilot')) ||
        (job.autonomy && (job.job !== path.basename(dir) || !/^[a-f0-9]{64}$/.test(job.autonomy.caseKey)))) {
      throw new Error('Inconsistent job binding');
    }
  }
  return entries;
}

export function boundJobs(key, entries = inventory()) {
  return entries.filter(({ job }) => job.autonomy?.caseKey === key);
}

function delivery(row, jobs, asOf) {
  const root = autonomyRoot();
  const spec = { ...row, reopenedAt: row.reopenTimes.at(-1) ?? null };
  const proofs = readProofs(root, row.caseKey);
  const result = evaluateDelivery(spec, jobs, proofs, asOf);
  if (spec.reopenTimes.length) {
    const prior = evaluateDelivery({ ...spec, reopenedAt: null }, jobs, proofs, spec.reopenTimes[0]);
    if (prior.verdict === 'accepted') result.firstQualifiedAt = prior.qualifiedAt;
  }
  if (spec.mode === 'pilot' && jobs.length) {
    const owner = readOwner(root, row.caseKey);
    const steps = readSteps(root, row.caseKey);
    const rounds = jobs.flatMap(j => j.rounds);
    const receipts = new Map(rounds.map(r => [r.receipt?.stepId, digest(JSON.stringify(r.receipt ?? null))]));
    if (owner.status !== 'active' || jobs.some(j => j.autonomy.epoch !== owner.epoch) ||
        steps.some(s => s.status !== 'confirmed' || receipts.get(s.stepId) !== s.receiptDigest) ||
        steps.length !== rounds.length || receipts.size !== rounds.length) {
      return { ...result, verdict: result.verdict === 'accepted' ? 'incomplete' : result.verdict,
        qualifiedAt: null, reasonCode: 'UNRECONCILED_STEP' };
    }
    const shift = readShift(root, owner.shiftId);
    if (result.verdict === 'failed') {
      const check = spec.requiredChecks.find(c => result.failed.includes(c.checkId));
      if (check && steps.length < shift.maxRounds && !owner.readOnly && !shift.heldAt && shift.expiresAt > asOf) {
        result.repair = { checkId: check.checkId, targetDigest: check.targetDigest, revision: spec.revision,
          proposalId: digest(JSON.stringify([row.caseKey, owner.epoch, check.checkId, steps.length])) };
      } else result.reasonCode = 'OWNER_REVIEW_REQUIRED';
    }
    for (const job of jobs) {
      const round = job.rounds.at(-1);
      if (result.verdict !== 'accepted' || !round?.receipt) continue;
      const product = path.resolve(round.cwd, round.receipt.productPath);
      if (!fs.existsSync(product) || fs.realpathSync.native(product) !== product ||
          digest(localBytes(product)) !== round.receipt.actualDigest || round.receipt.actualDigest !== spec.revision) {
        return { ...result, verdict: 'incomplete', qualifiedAt: null, reasonCode: 'REVISION_CHANGED' };
      }
    }
  }
  return result;
}

export function caseVerdict(key, asOf = Date.now(), entries = inventory()) {
  const root = autonomyRoot();
  const spec = readCase(root, key);
  const jobs = boundJobs(key, entries).map(e => e.job).filter(j => j.createdAt <= asOf);
  const { events } = readLedger(root);
  const { rows } = summarizeCases([spec], jobs, events.filter(e => e.caseKey === key), asOf);
  if (!rows[0]) throw new Error('No request at this cutoff');
  return delivery(rows[0], jobs, asOf);
}

export function digestReport(asOf, entries = inventory()) {
  const { cases, events } = readLedger(autonomyRoot());
  const byKey = new Map();
  const jobs = entries.map(e => e.job);
  for (const job of jobs) {
    if (!job.autonomy || job.createdAt > asOf) continue;
    const key = job.autonomy.caseKey;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(job);
  }
  const report = summarizeCases(cases, jobs, events, asOf);
  for (const row of report.rows) {
    const linked = byKey.get(row.caseKey) ?? [];
    Object.assign(row, delivery(row, linked, asOf));
    const pending = linked.flatMap(j => (j.gates ?? []).filter(g => g.state !== 'approved').map(g => g.id));
    const decision = row.safety.length > 0 || pending.length > 0 || ['needs-review', 'failed'].includes(row.verdict);
    const accepted = row.verdict === 'accepted';
    const open = linked.find(j => j.state !== 'closed');
    row.owner = open?.leader?.terminal ?? (accepted ? null : 'unassigned');
    row.pendingGates = pending;
    row.administrative = linked.length && !open ? 'closed' : linked.length ? 'open' : 'unassigned';
    row.next = row.safety.length ? 'hold' : decision ? 'owner-decision' : accepted ? 'internal-only' : !linked.length ? 'assign' : 'verify';
    row.urgency = decision ? 0 : accepted ? 3 : row.dueAt - asOf <= 1_800_000 ? 1 : 2;
    row.nextCheckAt = accepted ? null : Math.max(asOf, Math.min(asOf + 1_800_000, row.dueAt - 1_800_000));
  }
  report.rows.sort((a, b) => a.urgency - b.urgency || a.dueAt - b.dueAt || a.receivedAt - b.receivedAt);
  return { ...report, asOf, learning: learningStats(report.rows, jobs, asOf), opportunity: opportunityDigest(autonomyRoot(), asOf) };
}

// Automation emits multiple observations per scheduled occurrence. A successful
// producer exit is not a downstream publishing receipt.
export function reconcileSchedule(file) {
  const slots = new Map();
  for (const row of localJson(file)) {
    const { automationId, scheduledFor, runId, status, receiptDigest, reasonCode } = row;
    if (![automationId, runId].every(id => typeof id === 'string' && /^[a-z0-9_-]{1,80}$/i.test(id)) ||
        !Number.isSafeInteger(scheduledFor)) throw new Error('Expected filtered schedule export');
    const key = JSON.stringify([automationId, scheduledFor]);
    if (!slots.has(key)) slots.set(key, { automationId, scheduledFor, runs: new Set(), receipts: new Set(), failed: false });
    const slot = slots.get(key);
    slot.runs.add(runId);
    if (row.status === 'ok' && /^[0-9a-f]{64}$/.test(receiptDigest)) slot.receipts.add(receiptDigest);
    if (status === 'failed' || status === 'error') slot.failed = true;
    if (reasonCode === 'missing-sub2') slot.reasonCode = reasonCode;
  }
  return [...slots.values()].map(({ runs, receipts, ...slot }) => ({ ...slot, runs: runs.size,
    outcome: receipts.size > 1 || slot.failed ? 'review' : receipts.size ? 'confirmed' : 'unknown' }));
}
