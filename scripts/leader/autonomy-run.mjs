// Only explicit pilot jobs use this path. A model, pane, network request or a
// queued send would carry ambient authority beyond the signed file operation.
import path from 'node:path';
import { actorFromMain, autonomyRoot, digest, localBytes, localJson, ownerDocument } from './autonomy-host.mjs';
import { activeShift, assertLocation, checkBinding, isPilot, matchesLeader, requireState, savePilot, stoppedPolicies } from './autonomy-binding.mjs';
import { beginStep, finishStep, assertOwner, withCaseLock } from './autonomy-recovery.mjs';
import { boundJobs, caseVerdict, inventory } from './autonomy-report.mjs';
import { admission, requireReconciled, shiftPlan } from './autonomy-shift.mjs';
import { recordProof } from './autonomy-verdict.mjs';
import { describeAction, performAction } from './autonomy-local.mjs';
import { createGate, resolveGate } from './job-gates.mjs';
import { checkIdempotentRequest, recordRequest } from './request-ledger.mjs';
import { ingestOutcome } from './learn.mjs';

export { bindCase, checkBinding, isPilot, publishPilot } from './autonomy-binding.mjs';
export { caseVerdict } from './autonomy-report.mjs';

export function boardStatus(job) {
  try {
    const result = caseVerdict(job.autonomy.caseKey);
    return { verdict: result.verdict, reasonCode: result.reasonCode ?? result.failed[0] ?? result.warnings[0] ?? result.missing[0] ?? 'internal-only',
      needsMe: result.verdict !== 'accepted' };
  } catch {
    // One unreadable job must not hide the rest of the board.
    return { verdict: 'incomplete', reasonCode: 'RECONCILE_REQUIRED', needsMe: true };
  }
}

export function attachProof(job, round, kind, artifactPath) {
  const root = autonomyRoot();
  const spec = checkBinding(job);
  const { actor } = actorFromMain(root);
  requireState(matchesLeader(job, actor) && typeof artifactPath === 'string' && path.isAbsolute(artifactPath), 'Authenticated Leader and absolute proof required');
  const entry = round.verification[kind];
  const check = spec.requiredChecks.find(c => c.checkId === kind);
  requireState(check && entry, 'Not a required check');
  const bytes = localBytes(artifactPath);
  const hash = digest(bytes);
  if (!entry.evidence?.some(e => e.sha256 === hash && e.bytes === bytes.length)) {
    // Same shape as qa-gates evidenceRecord, so legacy readers see one format.
    (entry.evidence ??= []).push({ path: artifactPath.replace(/\\/g, '/'), sha256: hash, bytes: bytes.length });
  }
  if (round.worker.cli === 'local') {
    const { measurement } = JSON.parse(bytes.toString('utf8'));
    requireState(round.receipt?.targetDigest === check.targetDigest && (entry.status !== 'PASS' || round.receipt.matched),
      'Wrong delivery or failed comparison');
    if (kind === 'adhoc') requireState(measurement?.productPath === round.receipt.productPath &&
      measurement.actualDigest === round.receipt.actualDigest, 'Proof must measure the delivered file');
  }
  const proof = recordProof(root, spec, job, round, { checkId: kind, revision: spec.revision, targetDigest: check.targetDigest,
    actor: actor.terminal, result: entry.status, artifactPath });
  entry.proofId = proof.proofId;
  return proof.proofId;
}

const options = {
  assess: ['plan'], dispatch: ['plan', 'assessment', 'request-id'], record: ['kind', 'status', 'proof', 'request-id'],
  'gate-create': ['title', 'blocks'], 'gate-resolve': ['id', 'decision'], park: [], close: ['request-id'],
};

function parse(cmd, flags) {
  requireState(Object.hasOwn(options, cmd), 'Command not available for a pilot');
  const args = {};
  for (const [key, values] of flags) {
    requireState((key === 'job' || options[cmd].includes(key)) && values.length === 1 && typeof values[0] === 'string', 'Invalid pilot option');
    args[key] = values[0];
  }
  return args;
}

function prepare(root, job, spec, session, shift, args, steps, loadOk) {
  const plan = localJson(args.plan);
  const target = describeAction(session.workspace, plan);
  const allowed = shift.targets.find(t => t.caseKey === spec.caseKey && t.targetDigest === target.targetDigest);
  requireState(allowed && Object.entries(target).every(([k, v]) => v === allowed[k]) && allowed.revision === spec.revision,
    'Action, project, target or inputs changed');
  requireState(plan.expected === undefined || plan.expected === spec.revision, 'Wrong comparison baseline');
  const preferred = { caseKey: spec.caseKey, targetDigest: target.targetDigest, job: job.job };
  const decision = shiftPlan(root, shift, session, loadOk, preferred).find(d => d.caseKey === spec.caseKey);
  const stepId = digest(JSON.stringify([spec.caseKey, target.action, target.targetDigest, target.inputDigest]));
  requireState(!steps.some(s => s.stepId === stepId), 'Step already attempted');
  const assessment = digest(JSON.stringify([job.job, job.autonomy, job.updatedAt, shift.shiftId, shift.ownerDecisionRef, stepId, steps.length]));
  return { decision, assessment, stepId, plan, target };
}

function execute(root, job, dir, spec, owner, prepared) {
  const { target, stepId, plan } = prepared;
  const key = spec.caseKey;
  const n = job.rounds.length + 1;
  const { actor, workspace } = actorFromMain(root);
  assertLocation(dir, job, workspace);
  assertOwner(root, key, actor, owner.epoch);
  requireState(!stoppedPolicies(root).has(spec.policyId), 'Trial stopped');
  activeShift(root, spec, owner);
  const dispatchedAt = Date.now();
  const { action, targetDigest, inputDigest } = target;
  beginStep(root, key, actor, owner.epoch, { stepId, action, targetDigest, inputDigest, kind: 'work' }, dispatchedAt);
  try {
    activeShift(root, spec, owner);
    const result = performAction(workspace, plan, target, dir, n, owner.readOnly);
    const receipt = { job: job.job, round: n, epoch: owner.epoch, stepId, action, targetDigest, ...result };
    const at = Date.now();
    job.rounds.push({ n, kind: n === 1 ? 'work' : 'followup', autonomyEpoch: owner.epoch, autonomyRevision: spec.revision,
      worker: { terminal: `local-${stepId.slice(0, 16)}`, cli: 'local' }, cwd: action === 'stage' ? dir : workspace,
      dispatchedAt, settledAt: at, receipt, verification: {}, report: { status: 'DONE', valid: true, checkedAt: at } });
    return receipt;
  } catch (error) {
    finishStep(root, key, stepId, 'uncertain', null, Date.now());
    throw error;
  }
}

function admin(root, cmd, job, spec, args, owner, entries) {
  if (cmd === 'record') {
    const round = job.rounds.at(-1);
    requireState(round?.autonomyEpoch === owner.epoch && spec.requiredChecks.some(c => c.checkId === args.kind), 'Missing current work');
    round.verification[args.kind] = { status: args.status, at: Date.now() };
    return { proofId: attachProof(job, round, args.kind, args.proof), result: args.status };
  }
  if (cmd === 'gate-create') {
    const result = createGate(job, args);
    requireState(result.ok, result.error);
    return { id: result.gate.id };
  }
  if (cmd === 'gate-resolve') {
    const decision = ownerDocument(root, args.decision, 'gate', spec.caseKey);
    requireState(decision.job === job.job && decision.epoch === owner.epoch && decision.id === args.id &&
      decision.shiftId === owner.shiftId && decision.approvedAt >= job.gates?.find(g => g.id === args.id)?.createdAt &&
      decision.approvedAt <= Date.now() && decision.expiresAt > Date.now(), 'Decision does not match this gate');
    const result = resolveGate(job, decision);
    requireState(result.ok, result.error);
    return { id: args.id, gateState: result.gate.state };
  }
  if (cmd === 'park') {
    job.state = 'parked';
    return {};
  }
  requireState(cmd === 'close' && !job.gates?.some(g => g.state !== 'approved'), 'Unresolved gate');
  const delivery = caseVerdict(spec.caseKey, Date.now(), entries);
  requireState(delivery.verdict === 'accepted', 'No independent acceptance for this revision');
  job.state = 'closed';
  job.closedAt = Date.now();
  return { verdict: delivery.verdict, scope: 'internal-only' };
}

export async function pilotCommand(cmd, flags, dir, previous, opts = {}) {
  const args = parse(cmd, flags);
  const root = autonomyRoot();
  const { caseKey: key, epoch } = previous.autonomy;
  const execution = cmd === 'assess' || cmd === 'dispatch';
  const loadOk = execution && await admission(); // never await a probe while locked
  return withCaseLock(root, key, () => {
    const entries = inventory();
    const linked = boundJobs(key, entries);
    const job = linked.find(e => e.dir === path.resolve(dir))?.job;
    requireState(job && isPilot(dir, job) && job.autonomy.epoch === epoch, 'Pilot changed');
    const spec = checkBinding(job);
    const session = actorFromMain(root);
    assertLocation(dir, job, session.workspace);
    requireState(matchesLeader(job, session.actor), 'Wrong Leader');
    const owner = assertOwner(root, key, session.actor, epoch);
    const steps = requireReconciled(root, key, linked);
    const request = checkIdempotentRequest(job, cmd, flags);
    if (request.mode === 'replay') return request.receipt;
    requireState(!request.error, request.error);
    // Parking is a stop: it needs the current owner, never an active shift or a running trial.
    const stop = cmd === 'park';
    const shift = stop ? null : activeShift(root, spec, owner);
    requireState(job.state === 'open' && (stop || !stoppedPolicies(root).has(spec.policyId)), 'Inactive job or stopped trial');
    const base = { cmd, ok: true, job: job.job, caseKey: key, epoch };
    let fields;
    if (execution) {
      const prepared = prepare(root, job, spec, session, shift, args, steps, loadOk);
      const { decision, assessment } = prepared;
      requireState(decision?.action === 'run', decision?.reasonCode ?? 'Not authorized');
      if (cmd === 'assess') return { ...base, decision, assessment, executor: 'local' };
      requireState(args.assessment === assessment, 'Reassess before dispatch');
      fields = execute(root, job, dir, spec, owner, prepared);
    } else {
      fields = admin(root, cmd, job, spec, args, owner, entries);
    }
    const result = recordRequest(job, request, { ...base, ...fields, state: job.state });
    // A crash on either side of this rename leaves an intent, never a replayable vacancy.
    savePilot(dir, job);
    if (cmd === 'dispatch') finishStep(root, key, fields.stepId, 'confirmed', digest(JSON.stringify(fields)), Date.now());
    if (cmd === 'close' && !owner.readOnly) {
      const r = ingestOutcome(job, { ...opts.learn, deliveryVerdict: caseVerdict(key, Date.now(), entries) });
      job.lesson = { ok: r.ok, caseId: r.caseId ?? null, packIds: r.packIds ?? [], claimIds: r.claimIds ?? [] };
      savePilot(dir, job);
    }
    return result;
  });
}
