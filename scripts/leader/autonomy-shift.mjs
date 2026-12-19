// Reconstruct decisions from authoritative files. Neither a preview, a wake,
// nor a caller's --leader is permission to execute a step.
import fs from 'node:fs';
import path from 'node:path';
import { readCase } from './autonomy-cases.mjs';
import { actorFromMain, digest, localJson, ownerDocument, pendingTickets, readHost } from './autonomy-host.mjs';
import { assertLocation, isPilot, matchesLeader, requireState, sameActor, savePilot, stoppedPolicies } from './autonomy-binding.mjs';
import { readOwner, readSteps, classifyRecovery, claimCase } from './autonomy-recovery.mjs';
import { startShift, readShift, holdShift, resumeShift, planSteps, pendingAlerts, ackAlerts } from './autonomy-policy.mjs';
import { boundJobs, caseVerdict, inventory, jobsRoot } from './autonomy-report.mjs';
import { appendInboxEvents, defaultDirs, inboxFileOf } from './fleet-watch.mjs';
import { findReadyJobs } from './job-ready.mjs';
import { checkLoadAdmission } from './load-gate.mjs';
import { roundEstimates } from './ops-history.mjs';

// The wake cache reports job directories with forward slashes; the inventory does not.
const sameDir = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

function hasTicket(jobs, tickets) {
  return tickets.some(t => jobs.some(({ dir, job }) => t.jobName === job.job || t.job === job.job ||
    [t.jobDir, t.payload?.jobDir].some(d => typeof d === 'string' && sameDir(d, dir))));
}

function evidence(root, key, jobs) {
  const steps = readSteps(root, key);
  const receipts = new Map();
  const unresolved = [];
  for (const { job } of jobs) {
    for (const r of job.rounds) {
      if (r?.worker?.cli !== 'local' || !r.receipt || r.receipt.job !== job.job || r.receipt.round !== r.n ||
          receipts.has(r.receipt.stepId)) {
        unresolved.push('invalid-receipt');
        continue;
      }
      receipts.set(r.receipt.stepId, digest(JSON.stringify(r.receipt)));
    }
  }
  for (const s of steps) {
    if (s.status !== 'confirmed' || receipts.get(s.stepId) !== s.receiptDigest) unresolved.push(s.stepId);
  }
  if (receipts.size !== steps.length) unresolved.push('receipt-mismatch');
  return { steps, unresolved };
}

export function requireReconciled(root, key, jobs) {
  const state = evidence(root, key, jobs);
  requireState(!state.unresolved.length && !hasTicket(jobs, pendingTickets()), 'Unconfirmed step or pending ticket');
  return state.steps;
}

export async function admission() {
  const { runsDir, dataRoot } = defaultDirs();
  const result = await checkLoadAdmission({ runsDir, dataRoot, commitFile: path.join(path.dirname(runsDir), 'commit-pressure.json') });
  return result.ok === true;
}

function eligibleJobs(entries, tickets, now) {
  const candidates = entries.filter(e => e.job.autonomy?.mode === 'pilot' && e.job.state === 'open');
  const dirs = new Map(entries.map(e => [path.resolve(e.dir).toLowerCase(), e.job]));
  const safe = candidates.filter(({ job }) => (job.deps ?? []).every(dep => {
    const parent = dirs.get(path.resolve(dep).toLowerCase());
    return parent?.state === 'closed' && parent.autonomy?.caseKey &&
      caseVerdict(parent.autonomy.caseKey, now, entries).verdict === 'accepted';
  }));
  const { ready } = findReadyJobs({ jobsRoot: jobsRoot(), entries: safe, queuedTickets: tickets });
  return new Set(ready.map(j => j.job));
}

export function shiftPlan(root, shift, session, loadOk, preferred = null) {
  const { actor } = session;
  const entries = inventory();
  const tickets = pendingTickets();
  const stopped = stoppedPolicies(root);
  const now = Date.now();
  const ready = eligibleJobs(entries, tickets, now);
  const estimates = roundEstimates(entries, now);
  const contexts = shift.caseKeys.map(key => {
    const spec = readCase(root, key);
    const owner = readOwner(root, key);
    const jobs = boundJobs(key, entries);
    const { steps, unresolved } = evidence(root, key, jobs);
    const open = jobs.filter(e => e.job.state === 'open');
    const own = shift.targets.filter(t => t.caseKey === key);
    const attempted = t => steps.some(s => s.action === t.action && s.targetDigest === t.targetDigest && s.inputDigest === t.inputDigest);
    // beginStep refuses a repeated effect, so advise the first declared target not yet attempted.
    const target = preferred?.caseKey === key ? own.find(t => t.targetDigest === preferred.targetDigest) : own.find(t => !attempted(t)) ?? own[0];
    requireState(target, 'No approved target for this case');
    const valid = jobs.every(({ dir, job }) => isPilot(dir, job) && job.autonomy.epoch === owner.epoch && matchesLeader(job, owner.actor)
      && job.autonomy.workspaceDigest === digest(session.workspace));
    const selected = preferred?.caseKey === key ? open.find(e => e.job.job === preferred.job) : open.find(e => ready.has(e.job.job));
    const rounds = steps.filter(s => s.kind === 'work').length;
    return { ...target, actor, owner, kind: 'work', dueAt: spec.dueAt, authority: valid && !stopped.has(spec.policyId),
      ...(rounds ? estimates.followup : estimates.work),
      isolated: true, activity: jobs.every(e => ['open', 'closed'].includes(e.job.state)) ? 'idle' : 'busy',
      ready: !!open.length && !attempted(target), dependenciesMet: !!selected && ready.has(selected.job.job), loadOk, costVnd: 0,
      gates: jobs.flatMap(e => e.job.gates ?? []), ticket: hasTicket(jobs, tickets), unresolvedEffects: !!unresolved.length,
      rounds, reviews: steps.filter(s => s.kind === 'review').length };
  });
  return planSteps(shift, contexts, Date.now());
}

function liveActor(host, actor) {
  return actor && host.leaders.some(p => p.state === 'live' && sameActor(p, actor) && p.ownerKey === `project:${actor.projectId}`);
}

function recoverySnapshot(root, spec, host, entries) {
  const key = spec.caseKey;
  const owner = readOwner(root, key);
  const shift = readShift(root, owner.shiftId);
  const pane = host.leaders.find(p => p.terminal === owner.actor.terminal);
  const samples = pane?.state === 'absent' && Number.isSafeInteger(pane.absentSince) ? [pane.absentSince, host.observedAt] : [host.observedAt];
  const observations = samples.map(observedAt => ({ terminal: owner.actor.terminal, ompSessionId: pane?.ompSessionId ?? owner.actor.ompSessionId,
    observedAt, state: pane?.state ?? 'unknown' }));
  const linked = boundJobs(key, entries);
  const { unresolved, steps } = evidence(root, key, linked);
  const tickets = pendingTickets();
  const available = eligibleJobs(entries, tickets, host.observedAt);
  const jobs = linked.map(({ dir, job }) => {
    requireState(isPilot(dir, job) && matchesLeader(job, owner.actor) && job.autonomy.epoch === owner.epoch, 'Conflicting owner');
    const last = job.rounds.at(-1);
    return { job: job.job, round: last?.n ?? 0, state: job.state,
      worker: !last || (last.worker.cli === 'local' && last.settledAt) ? 'absent' : 'unknown',
      ticket: hasTicket([{ dir, job }], tickets), writing: fs.readdirSync(dir).some(n => n.startsWith('.publishing-')),
      report: !last ? 'none' : last.report?.valid && last.report.status === 'DONE' && last.report.checkedAt >= last.settledAt ? 'verified' : 'late' };
  });
  const nextStep = shift.targets.find(t => t.caseKey === key && t.action !== 'stage' && !steps.some(s => s.targetDigest === t.targetDigest))?.action;
  const eligible = liveActor(host, shift.fallback) ? shift.fallback : null;
  const pendingQuestionRefs = linked.flatMap(({ job }) => (job.gates ?? []).filter(g => g.state !== 'approved').map(g => g.id));
  const complete = !!jobs.length && jobs.every(j => available.has(j.job)) && owner.status === 'active' && !shift.heldAt &&
    shift.expiresAt > Date.now() && !stoppedPolicies(root).has(spec.policyId) && !owner.readOnly && !!nextStep &&
    linked.every(e => e.job.createdAt <= host.observedAt && e.job.updatedAt <= host.observedAt);
  return { owner, fallback: eligible, observations, jobs, unresolvedEffects: unresolved, pendingQuestionRefs,
    lastVerified: steps.findLast(s => s.status === 'confirmed')?.receiptDigest ?? null, nextStep, dueAt: spec.dueAt,
    proofRefs: [digest(JSON.stringify(observations))], complete };
}

export function reconcile(root, spec) {
  if (spec.mode !== 'pilot') return { action: 'hold', reasonCode: 'NOT_PILOT', caseKey: spec.caseKey };
  const snapshot = recoverySnapshot(root, spec, readHost(root), inventory());
  return { ...classifyRecovery(snapshot, Date.now()), caseKey: spec.caseKey, epoch: snapshot.owner.epoch,
    nextStep: snapshot.nextStep, jobs: snapshot.jobs, pendingQuestionRefs: snapshot.pendingQuestionRefs,
    unresolvedEffects: snapshot.unresolvedEffects, lastVerified: snapshot.lastVerified, dueAt: snapshot.dueAt };
}

export function claim(root, spec, epoch) {
  requireState(spec.mode === 'pilot' && Number.isSafeInteger(epoch) && epoch > 0, 'Expected pilot and epoch');
  const { actor } = actorFromMain(root);
  let linked;
  return claimCase(root, spec.caseKey, actor, epoch, {
    now: Date.now,
    snapshot() {
      const session = actorFromMain(root);
      requireState(sameActor(session.actor, actor), 'Fallback session changed');
      const entries = inventory();
      linked = boundJobs(spec.caseKey, entries);
      for (const { dir, job } of linked) assertLocation(dir, job, session.workspace);
      return recoverySnapshot(root, spec, session.host, entries);
    },
    transfer(old, successor) {
      requireState(sameActor(successor.actor, actor) && successor.readOnly && successor.epoch === old.epoch + 1, 'Invalid transfer');
      for (const { dir, job } of linked) {
        job.leader = { terminal: actor.terminal, ompSessionId: actor.ompSessionId };
        job.autonomy.epoch = successor.epoch;
        savePilot(dir, job);
      }
      return true;
    },
  });
}

// Appending a warning never grants authority. The inbox dedupes by key even if
// a process crashes after publication and before the alert acknowledgement.
// Once this pane is the designated successor, a failed check is reported, never
// read as "nothing to take over". Unreadable owner records fail the owner's own
// commands closed instead.
export function recoveryAlerts(root, leader, entries, now = Date.now()) {
  const keys = new Set(entries.filter(e => e.job.autonomy?.mode === 'pilot' && e.job.state === 'open').map(e => e.job.autonomy.caseKey));
  const alerts = [];
  let host;
  for (const key of keys) {
    let owner;
    let shift;
    try {
      owner = readOwner(root, key);
      shift = readShift(root, owner.shiftId);
    } catch {
      continue;
    }
    if (shift.fallback?.terminal !== leader || owner.readOnly) continue;
    try {
      host ??= readHost(root, now);
      if (!liveActor(host, shift.fallback)) continue;
      const sample = recoverySnapshot(root, readCase(root, key), host, entries);
      if (classifyRecovery(sample, now).action !== 'claim') continue;
      alerts.push({ kind: 'escalation', key: `handoff-${key}-${owner.epoch}`, leader,
        detail: `Read-only handoff available. Reconcile case ${key}, epoch ${owner.epoch}.` });
    } catch {
      alerts.push({ kind: 'escalation', key: `recovery-check-${key}-${new Date(now).toISOString().slice(0, 10)}`, leader,
        detail: `Recovery check failed for case ${key}. Run autonomy reconcile before acting.` });
    }
  }
  return alerts;
}

// A hold takes no lock, so a concurrent writer can fail one attempt. Every attempt adds
// its own marker, so retrying never lifts or duplicates authority.
const TRANSIENT_HOLD = new Set(['AUTONOMY_UNSAFE_STATE_FILE', 'AUTONOMY_STATE_CHANGED']);
function holdDurably(root, id, actor, decisionRef) {
  for (let attempt = 1; ; attempt++) {
    try {
      return holdShift(root, id, actor, Date.now(), decisionRef);
    } catch (err) {
      if (attempt >= 6 || !(TRANSIENT_HOLD.has(err.message) || ['EPERM', 'EBUSY', 'EACCES'].includes(err.code))) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * attempt);
    }
  }
}

export async function shiftCommand(root, cmd, f, session) {
  if (cmd === 'hold') {
    // The owner can stop a signed shift even if Main is offline. No other command uses this path.
    const decision = f.decision && ownerDocument(root, f.decision, 'hold', f.shift);
    requireState(session || typeof decision?.ownerDecisionRef === 'string', 'Verified stop required');
    const { shift, draining } = holdDurably(root, f.shift, session?.actor, decision?.ownerDecisionRef);
    return { heldAt: shift.heldAt, draining };
  }
  const { actor, host } = session;
  if (cmd === 'shift') {
    const subject = localJson(f.spec).subject;
    const spec = ownerDocument(root, f.spec, 'shift', subject);
    requireState(spec.shiftId === subject && sameActor(spec.owner, actor) && (!spec.fallback || liveActor(host, spec.fallback)), 'Unverified shift participants');
    const cases = spec.caseKeys.map(k => readCase(root, k));
    const stopped = stoppedPolicies(root);
    requireState(cases.every(c => c.mode === 'pilot' && !stopped.has(c.policyId)), 'Trial stopped or not enrolled');
    const shift = startShift(root, spec, cases, actor, Date.now());
    return { shiftId: shift.shiftId, expiresAt: shift.expiresAt, cases: cases.length };
  }
  const id = f.shift;
  const shift = readShift(root, id);
  requireState(sameActor(shift.owner, actor) || sameActor(shift.fallback, actor), 'Foreign shift');
  if (cmd === 'resume') {
    const decision = ownerDocument(root, f.decision, 'resume', id);
    const entries = inventory();
    const stopped = stoppedPolicies(root);
    for (const key of shift.caseKeys) {
      const spec = readCase(root, key);
      requireState(!stopped.has(spec.policyId), 'Trial stopped');
      requireReconciled(root, key, boundJobs(key, entries));
    }
    const resumed = resumeShift(root, id, actor, decision, Date.now());
    return { shiftId: id, heldAt: resumed.heldAt, expiresAt: resumed.expiresAt };
  }
  const loadOk = await admission();
  const decisions = shiftPlan(root, shift, session, loadOk);
  const alerts = pendingAlerts(root, id, decisions);
  if (cmd === 'next') return { decisions, alerts };
  requireState(cmd === 'notify', 'Unsupported shift command');
  const leader = actor.terminal;
  const notices = alerts.filter(a => sameActor(readOwner(root, a.caseKey).actor, actor));
  const events = notices.map(a => ({ kind: 'needs-input', key: a.alertId, detail: `${a.caseKey}: ${a.reasonCode}. ${a.safeOption}` }));
  events.push(...recoveryAlerts(root, leader, inventory()));
  const sent = appendInboxEvents(inboxFileOf(defaultDirs(), leader), events, { leader });
  if (notices.length) ackAlerts(root, id, notices, actor, Date.now());
  return { decisions, alerts: notices, appended: sent.length };
}
