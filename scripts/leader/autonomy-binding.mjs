// The marker is independent of the job snapshot. Neither losing the binding nor
// losing the marker can demote a pilot job to a legacy job.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { actorFromMain, autonomyRoot, digest, localJson } from './autonomy-host.mjs';
import { matchesFeedbackSubject, readCase, readLedger } from './autonomy-cases.mjs';
import { assertOwner, readOwner, withCaseLock } from './autonomy-recovery.mjs';
import { readShift } from './autonomy-policy.mjs';
import { inventory, jobsRoot } from './autonomy-report.mjs';

export function requireState(condition, message) {
  if (!condition) throw new Error(message);
}

export function sameActor(a, b) {
  return a?.terminal === b?.terminal && a?.projectId === b?.projectId && a?.ompSessionId === b?.ompSessionId && !!a?.terminal;
}

export function matchesLeader(job, actor) {
  return sameActor({ ...job.leader, projectId: job.autonomy.projectId }, actor);
}

export function checkBinding(job) {
  const root = autonomyRoot();
  const a = job.autonomy;
  const spec = readCase(root, a.caseKey);
  requireState(job.subject.kind === spec.source && a.mode === spec.mode && a.scopeDigest === spec.scopeDigest &&
    a.projectId === spec.projectId && Number.isSafeInteger(a.epoch) && a.epoch > 0 &&
    (spec.source !== 'feedback' || matchesFeedbackSubject(root, a.caseKey, job.subject)), 'Case or subject changed');
  return spec;
}

function marker(dir, job) {
  const { caseKey, scopeDigest, projectId, workspaceDigest } = job.autonomy;
  return digest(JSON.stringify([path.resolve(dir), job.job, job.createdAt, caseKey, scopeDigest, projectId,
    workspaceDigest, job.subject, job.deps ?? [], job.profile, job.scope]));
}

export function isPilot(dir, job) {
  const file = path.join(dir, '.pilot');
  const hasMarker = !!fs.lstatSync(file, { throwIfNoEntry: false });
  if (!hasMarker && !Object.hasOwn(job, 'autonomy')) return false;
  const spec = checkBinding(job);
  if (!hasMarker && spec.mode === 'observe') return false;
  requireState(hasMarker && spec.mode === 'pilot' && localJson(file).binding === marker(dir, job), 'Missing or mismatched pilot marker');
  return true;
}

export function activeShift(root, spec, owner, now = Date.now()) {
  const shift = readShift(root, owner.shiftId);
  requireState(shift.caseKeys.includes(spec.caseKey) && shift.projectId === spec.projectId &&
    !shift.heldAt && shift.expiresAt > now && owner.status === 'active' && owner.scopeDigest === spec.scopeDigest,
  'Inactive or conflicting shift');
  return shift;
}

// An incident stops the whole trial, including unpaired requests. Extra cost is
// always capped at zero for the local executor, even before a summary is requested.
export function stoppedPolicies(root) {
  const { cases, events } = readLedger(root);
  const byCase = new Map(cases.map(c => [c.caseKey, c]));
  const stopped = new Set();
  for (const e of events) {
    const spec = byCase.get(e.caseKey);
    if (e.kind === 'safety' || (spec.mode === 'pilot' && e.costMicros > 0)) stopped.add(spec.policyId);
  }
  return stopped;
}

export function bindCase(flags, subject) {
  if (!flags.has('case-key')) return null;
  requireState(flags.get('case-key').length === 1, 'Expected one request');
  const root = autonomyRoot();
  const spec = readCase(root, flags.get('case-key')[0]);
  const { caseKey, mode, scopeDigest, projectId } = spec;
  requireState(subject.source === spec.source && (spec.source !== 'feedback' || matchesFeedbackSubject(root, caseKey, subject)),
    'Source mismatch');
  const binding = { caseKey, mode, scopeDigest, projectId, epoch: 1 };
  if (mode === 'observe') return binding;
  for (const name of flags.keys()) {
    requireState(['case-key', 'kind', 'title', 'slug', 'leader', 'after', 'issue-id', 'shop', 'sheet', 'gid', 'profile',
      'keys', 'no-sheet', 'snapshot-file'].includes(name), 'Unsupported pilot initialization option');
  }
  if (spec.source === 'feedback') requireState(flags.get('no-sheet')?.[0] === true || typeof flags.get('snapshot-file')?.[0] === 'string',
    'Pilot intake cannot fetch a live sheet');
  const { actor, workspace } = actorFromMain(root);
  const relative = path.relative(workspace, fs.realpathSync.native(jobsRoot()));
  requireState(path.isAbsolute(relative) || relative.split(path.sep)[0] === '..', 'Jobs root must be outside the workspace');
  const owner = readOwner(root, caseKey);
  requireState(sameActor(owner.actor, actor) && actor.terminal === subject.leaderTerminal, 'Not the active Leader');
  activeShift(root, spec, owner);
  requireState(!stoppedPolicies(root).has(spec.policyId), 'Trial stopped');
  return { ...binding, epoch: owner.epoch, workspaceDigest: digest(workspace) };
}

export function assertLocation(dir, job, workspace) {
  requireState(path.resolve(dir) === path.join(jobsRoot(), job.job) && path.basename(dir) === job.job &&
    fs.realpathSync.native(dir) === path.resolve(dir) && job.autonomy.workspaceDigest === digest(workspace),
  'Foreign workspace or job directory');
}

export function savePilot(dir, job) {
  job.updatedAt = Date.now();
  const tmp = path.join(dir, `.publishing-${randomUUID()}`);
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
  fs.renameSync(tmp, path.join(dir, 'job.json'));
}

export function publishPilot(dir, job, initializeFiles) {
  const root = autonomyRoot();
  const spec = checkBinding(job);
  requireState(spec.mode === 'pilot' && !job.rounds.length && job.state === 'open', 'Expected a new pilot job');
  return withCaseLock(root, spec.caseKey, () => {
    const { actor, workspace } = actorFromMain(root);
    assertLocation(dir, job, workspace);
    requireState(matchesLeader(job, actor) && !stoppedPolicies(root).has(spec.policyId), 'Leader changed or trial stopped');
    const owner = assertOwner(root, spec.caseKey, actor, job.autonomy.epoch);
    activeShift(root, spec, owner);
    const entries = inventory();
    requireState(!entries.some(e => e.job.job === job.job), 'Existing job cannot join pilot');
    for (const dep of job.deps ?? []) {
      requireState(entries.some(e => path.resolve(dep) === e.dir && e.job.autonomy?.caseKey &&
        e.job.autonomy.caseKey !== spec.caseKey && e.job.autonomy.projectId === actor.projectId), 'Untracked dependency');
    }
    fs.writeFileSync(path.join(dir, '.pilot'), JSON.stringify({ binding: marker(dir, job) }), { flag: 'wx', mode: 0o600, flush: true });
    initializeFiles();
    savePilot(dir, job);
  });
}
