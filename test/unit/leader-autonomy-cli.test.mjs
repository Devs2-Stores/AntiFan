import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CLI, world, cleanup, writeRun } from './leader-job-cli-helpers.mjs';
import { digest } from '../../scripts/leader/autonomy-host.mjs';

after(cleanup);
const ac = path.join(path.dirname(CLI), 'autonomy.mjs');
function fixture() {
  const w = world();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(w.config, 'autonomy-owner.pub'), publicKey.export({ format: 'pem', type: 'spki' }));
  const file = (name, data) => {
    const dest = path.join(w.root, `${name}.json`);
    fs.writeFileSync(dest, JSON.stringify(data));
    return dest;
  };
  const signed = (operation, subject, payload) => {
    const dest = file(operation, { operation, subject, payload });
    fs.writeFileSync(`${dest}.sig`, sign(null, fs.readFileSync(dest), privateKey));
    return dest;
  };
  const invoke = (script, ...args) => {
    const r = spawnSync(process.execPath, [script, ...args], { env: w.env, encoding: 'utf8' });
    return { ...r, out: r.stdout.trim() ? JSON.parse(r.stdout.trim().split('\n').at(-1)) : null };
  };
  const run = (script, ...args) => {
    const r = invoke(script, ...args);
    assert.equal(r.status, 0, `${args[0]}: ${r.stderr} ${r.stdout}`);
    return r.out;
  };
  const t = Date.now();
  const workspace = path.join(w.root, 'workspace');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'input.txt'), 'ready');
  const spec = { source: 'adhoc', sourceId: 'original', workUnit: 'main', cohort: 'internal', mode: 'observe',
    projectId: 'test', kind: 'compare', complexity: 'low', receivedAt: t - 120000, dueAt: t + 3600000,
    scopeDigest: digest('scope'), revision: digest('ready'), requiredChecks: [{ checkId: 'adhoc', targetDigest: digest('target') }] };
  const root = path.join(w.root, 'leader', 'autonomy');
  const owner = { terminal: 'terminal-1', projectId: 'test', ompSessionId: 'session1' };
  const fallback = { ...owner, terminal: 'terminal-2', ompSessionId: 'session2' };
  function observe(absentFor = null, retainedSession = undefined) {
    const now = Date.now();
    const leaders = [owner, fallback].map(actor => {
      if (actor === owner && absentFor !== null) {
        if (retainedSession) writeRun(w, actor.terminal, { ompSessionId: retainedSession, state: 'ended', cwd: workspace });
        else fs.rmSync(path.join(w.runs, `${actor.terminal}.json`), { force: true });
        return { terminal: actor.terminal, state: 'absent', absentSince: now - absentFor, ompSessionId: retainedSession };
      }
      writeRun(w, actor.terminal, { ompSessionId: actor.ompSessionId, state: 'running', pid: process.pid, cwd: workspace });
      return { ...actor, state: 'live', pid: process.pid, shellPid: process.pid, ownerKey: 'project:test', workspacePath: workspace };
    });
    file('config/leader-terminals', { leaders: leaders.map(l => l.terminal), workers: {} });
    file('leader/autonomy/main', { schema: 1, observedAt: now, pid: process.pid, leaders });
  }
  return { ...w, data: root, file, signed, run, invoke, spec, t, workspace, observe, owner, fallback };
}

test('intake counts an unassigned request once; only signed time and cost enter the matching protocol', () => {
  const { run, invoke, spec, t, data, file, signed } = fixture();
  const input = file('request', { ...spec, policyId: 'p1', pairId: 'pair1' });
  const { caseKey } = run(ac, 'intake', '--spec', input);
  assert.equal(run(ac, 'intake', '--spec', input).created, false);
  assert.ok(fs.statSync(path.join(data, 'observe-main')).isFile());
  const report = run(ac, 'digest');
  assert.equal(report.cases, 1);
  assert.equal(report.rows[0].ownerMinutes, null);
  assert.equal(report.rows[0].verdict, 'incomplete');
  assert.equal(report.rows[0].next, 'assign');
  const event = { eventId: digest('duration'), actor: 'owner', kind: 'brief', reasonCode: 'intake', startedAt: t - 60000, endedAt: t };
  const submit = (...args) => ['touch', '--case-key', caseKey, '--event', signed('touch', ...args)];
  assert.notEqual(invoke(ac, ...submit(digest('foreign'), event)).status, 0);
  run(ac, ...submit(caseKey, event));
  run(ac, ...submit(caseKey, { ...event, eventId: digest('attest'), kind: 'attest', startedAt: t }));
  assert.equal(run(ac, 'digest').rows[0].ownerMinutes, 1);
  assert.equal(run(ac, 'digest', '--as-of', new Date(t - 1).toISOString()).cases, 0);
  assert.notEqual(invoke(ac, 'digest', '--as-of', '2100-01-01T00:00:00Z').status, 0);
  const protocol = signed('protocol', 'p1', { policyId: 'p1', startedAt: t - 180000, costCapMicros: 0 });
  const summary = () => run(ac, 'pilot-summary', '--protocol', protocol, '--policy', 'p1');
  assert.equal(summary().decision, 'insufficient');
  run(ac, ...submit(caseKey, { ...event, eventId: digest('incident'), kind: 'safety', reasonCode: 'replay', startedAt: t }));
  assert.equal(summary().decision, 'stop');
});

test('one scheduled slot is not two posts; a successful local exit is not a receipt', () => {
  const { run, file } = fixture();
  const row = { automationId: 'source-a', runId: 'run-1', scheduledFor: 1000 };
  const report = run(ac, 'schedule', '--export', file('slots', [
    { ...row, status: 'queued' }, { ...row, status: 'ok' }, { ...row, runId: 'run-2', status: 'ok' },
    { ...row, scheduledFor: 2000, status: 'failed', reasonCode: 'missing-sub2' },
    { ...row, scheduledFor: 3000, status: 'ok', receiptDigest: digest('uploaded') },
  ]));
  assert.deepEqual(report.slots.map(r => [r.runs, r.outcome]), [[2, 'unknown'], [1, 'review'], [1, 'confirmed']]);
  assert.equal(report.slots[1].reasonCode, 'missing-sub2');
});

function enroll(action = 'inspect') {
  const f = fixture();
  const { spec, t, run, workspace, file, observe, owner, fallback, signed } = f;
  const plan = file('action', { action, file: 'input.txt', ...(action === 'stage' ? { before: 'ready', after: 'prepared' } : {}) });
  const target = run(ac, 'describe', '--workspace', workspace, '--plan', plan);
  const { targetDigest, outputDigest: revision } = target;
  const { caseKey } = run(ac, 'intake', '--spec', file('intake', { ...spec, revision, policyId: 'p1', mode: 'pilot',
    exclusionCode: 'drill', requiredChecks: [{ checkId: 'adhoc', targetDigest }] }));
  observe();
  const shift = { shiftId: 'shift-1', projectId: spec.projectId, caseKeys: [caseKey], owner, fallback, dueAt: spec.dueAt,
    maxExtraCostVnd: 0, maxRounds: 2, expiresAt: t + 7200000, ownerDecisionRef: 'decision-1', actions: [action],
    targets: [{ ...target, caseKey, revision, scopeDigest: spec.scopeDigest }] };
  run(ac, 'shift', '--spec', signed('shift', shift.shiftId, shift));
  const { jobDir, job } = run(CLI, 'init', '--kind', 'adhoc', '--slug', 'trial', '--case-key', caseKey);
  const snapshot = () => JSON.parse(fs.readFileSync(path.join(jobDir, 'job.json')));
  const assess = () => run(CLI, 'assess', '--job', jobDir, '--plan', plan).assessment;
  const dispatch = assessment => ['dispatch', '--job', jobDir, '--plan', plan, '--assessment', assessment, '--request-id', 'deliver-1'];
  // The owner started the shift `ms` earlier: only then can a later absence span the two-minute window inside it.
  const age = ms => {
    const record = path.join(f.data, 'shifts', `${digest(shift.shiftId)}.json`);
    const stored = JSON.parse(fs.readFileSync(record, 'utf8'));
    stored.data.startedAt -= ms;
    stored.digest = digest(JSON.stringify(stored.data));
    fs.writeFileSync(record, JSON.stringify(stored));
  };
  return { ...f, shift, caseKey, jobDir, job, snapshot, assess, dispatch, target, plan, age };
}

test('shift next and owner inbox use actual work durations before the fixed warning window without overriding a pending gate', () => {
  const { jobs, run, jobDir, shift, caseKey, t } = enroll();
  const history = path.join(jobs, 'history');
  fs.mkdirSync(history);
  const rounds = [70, 75, 80].map((minutes, i) => ({ n: i + 1, kind: 'work',
    dispatchedAt: t - 6_000_000, settledAt: t - 6_000_000 + minutes * 60_000 }));
  fs.writeFileSync(path.join(history, 'job.json'), JSON.stringify({ schema: 'leader-job/1', job: 'history',
    subject: { kind: 'adhoc' }, state: 'closed', rounds, leader: { terminal: 'peer' } }));
  run(CLI, 'gate-create', '--job', jobDir, '--title', 'private question');
  const { decisions, alerts } = run(ac, 'next', '--shift', shift.shiftId);
  assert.deepEqual(decisions.map(d => [d.action, d.reasonCode, d.warning, d.estimateMs, d.samples]),
    [['ask', 'GATE_PENDING', 'DUE_SOON', 4_800_000, 3]]);
  assert.ok(alerts.some(a => a.reasonCode === 'DUE_SOON'));
  const { items } = run(CLI, 'owner-inbox', '--shift', shift.shiftId);
  assert.ok(items.some(i => i.caseKey === caseKey && i.type === 'DEADLINE_RISK' && i.estimateMs === 4_800_000));
  assert.equal(items.filter(i => i.type === 'GATE_PENDING').length, 1);
  assert.doesNotMatch(JSON.stringify(items), /private question/);
});

test('signed file action: stale assessment, hold, changed input, replay, measured acceptance and reopen', () => {
  const { workspace, caseKey, job, jobDir, assess, dispatch, snapshot, run, invoke, signed, file, target, shift } = enroll('stage');
  const original = path.join(workspace, 'input.txt');
  const old = dispatch(assess());
  const { heldAt } = run(ac, 'hold', '--shift', shift.shiftId);
  assert.notEqual(invoke(CLI, ...old).status, 0);
  assert.notEqual(invoke(CLI, 'dispatch', '--job', jobDir, '--worker', 'terminal-3', '--no-send').status, 0);
  assert.equal(snapshot().rounds.length, 0);
  const approval = signed('resume', shift.shiftId, { ownerDecisionRef: 'decision-2', approvedAt: heldAt + 1,
    reconciled: true, expiresAt: shift.expiresAt });
  run(ac, 'resume', '--shift', shift.shiftId, '--decision', approval);
  assert.notEqual(invoke(CLI, ...old).status, 0);
  const args = dispatch(assess());
  fs.writeFileSync(original, 'changed');
  assert.notEqual(invoke(CLI, ...args).status, 0);
  fs.writeFileSync(original, 'ready');
  const receipt = run(CLI, ...args);
  assert.equal(run(CLI, ...args).replayed, true);
  assert.equal(snapshot().rounds.length, 1);
  assert.equal(fs.readFileSync(original, 'utf8'), 'ready');
  const product = path.join(jobDir, receipt.productPath);
  assert.equal(fs.readFileSync(product, 'utf8'), 'prepared');
  const verdict = () => run(ac, 'verdict', '--case-key', caseKey).verdict;
  assert.equal(verdict(), 'incomplete');
  assert.notEqual(invoke(CLI, 'close', '--job', jobDir).status, 0);
  const proof = { caseKey, job, round: 1, epoch: 1, actor: 'terminal-1', revision: target.outputDigest, checkId: 'adhoc',
    result: 'PASS', targetDigest: target.targetDigest, measuredAt: Date.now(),
    measurement: { productPath: receipt.productPath, actualDigest: digest(fs.readFileSync(product)), expectedDigest: target.outputDigest } };
  const record = ['record', '--job', jobDir, '--kind', 'adhoc', '--status', 'PASS', '--proof'];
  assert.notEqual(invoke(CLI, ...record, file('wrong', { ...proof, actor: 'terminal-3' })).status, 0);
  run(CLI, ...record, file('proof', proof));
  assert.equal(verdict(), 'accepted');
  assert.equal(run(CLI, 'close', '--job', jobDir).scope, 'internal-only');
  const at = Date.now();
  run(ac, 'touch', '--case-key', caseKey, '--event', signed('touch', caseKey, {
    eventId: digest('reopen'), actor: 'owner', reasonCode: 'regression', kind: 'reopen', startedAt: at, endedAt: at,
  }));
  assert.equal(verdict(), 'incomplete');
  const [row] = run(ac, 'digest').rows;
  assert.equal(row.administrative, 'closed');
  assert.notEqual(row.next, 'internal-only');
});

test('a rejected gate or an owner safety incident blocks dispatch across processes', () => {
  const { caseKey, shift, jobDir, job, run, invoke, signed, assess, dispatch, snapshot } = enroll();
  const args = dispatch(assess());
  const { id } = run(CLI, 'gate-create', '--job', jobDir, '--title', 'Check scope');
  assert.notEqual(invoke(CLI, ...args).status, 0);
  const decision = signed('gate', caseKey, { job, epoch: 1, shiftId: shift.shiftId, id, reject: true,
    ownerQuote: 'Do not continue this job.', approvedAt: Date.now(), expiresAt: shift.expiresAt });
  run(CLI, 'gate-resolve', '--job', jobDir, '--id', id, '--decision', decision);
  assert.notEqual(invoke(CLI, 'assess', '--job', jobDir, '--plan', args[4]).status, 0);
  assert.equal(snapshot().rounds.length, 0);
  const second = enroll();
  const launch = second.dispatch(second.assess());
  const at = Date.now();
  second.run(ac, 'touch', '--case-key', second.caseKey, '--event', second.signed('touch', second.caseKey, {
    eventId: digest('incident'), actor: 'owner', reasonCode: 'wrong-target', kind: 'safety', startedAt: at, endedAt: at,
  }));
  assert.notEqual(second.invoke(CLI, ...launch).status, 0);
  assert.equal(second.snapshot().rounds.length, 0);
});

test('only the designated successor may take over, never stage or resend an ambiguous action', () => {
  const { run, invoke, observe, env, caseKey, fallback, owner, assess, dispatch, snapshot, jobDir, age } = enroll();
  const old = dispatch(assess());
  const claim = ['claim', '--case-key', caseKey, '--expected-epoch', '1'];
  const refusal = () => JSON.parse(invoke(ac, ...claim).stderr.trim().split('\n').at(-1)).error;
  env.ANTIFAN_TERMINAL_SESSION_ID = fallback.terminal;
  observe(120000);
  // An absence reported from before the owner started the shift is stale evidence, whatever its length.
  assert.equal(refusal(), 'AUTONOMY_CLAIM_MISMATCH');
  age(180000);
  observe(119000);
  assert.equal(refusal(), 'AUTONOMY_MORE_OBSERVATIONS');
  observe(120000, 'different-session');
  assert.equal(refusal(), 'AUTONOMY_OWNER_NOT_ABSENT');
  observe(120000, owner.ompSessionId);
  const recovery = run(ac, 'reconcile', '--case-key', caseKey);
  assert.equal(recovery.action, 'claim', recovery.reasonCode);
  const first = run(ac, 'notify', '--shift', 'shift-1');
  assert.equal(first.appended, 1);
  assert.equal(run(ac, 'notify', '--shift', 'shift-1').appended, 0);
  assert.equal(run(ac, ...claim).owner.readOnly, true);
  assert.notEqual(invoke(ac, ...claim).status, 0);
  assert.equal(snapshot().autonomy.epoch, 2);
  observe();
  env.ANTIFAN_TERMINAL_SESSION_ID = owner.terminal;
  assert.notEqual(invoke(CLI, ...old).status, 0);
  assert.notEqual(invoke(CLI, 'park', '--job', jobDir).status, 0);
  env.ANTIFAN_TERMINAL_SESSION_ID = fallback.terminal;
  assert.equal(run(CLI, ...dispatch(assess())).action, 'inspect');
  assert.equal(snapshot().rounds.length, 1);
  const edit = enroll('stage');
  edit.age(180000);
  edit.env.ANTIFAN_TERMINAL_SESSION_ID = edit.fallback.terminal;
  edit.observe(120000);
  assert.notEqual(edit.invoke(ac, 'claim', '--case-key', edit.caseKey, '--expected-epoch', '1').status, 0);
});

test('a signed emergency stop works without Main, cannot approve work or survive a fresh resume', () => {
  const { data, shift, run, invoke, signed, observe, assess, dispatch } = enroll();
  const launch = dispatch(assess());
  fs.unlinkSync(path.join(data, 'main.json'));
  const payload = { ownerDecisionRef: shift.ownerDecisionRef };
  const stop = ['hold', '--shift', shift.shiftId, '--decision'];
  assert.notEqual(invoke(ac, ...stop, signed('resume', shift.shiftId, payload)).status, 0);
  const decision = signed('hold', shift.shiftId, payload);
  const { heldAt } = run(ac, ...stop, decision);
  observe();
  assert.notEqual(invoke(CLI, ...launch).status, 0);
  run(ac, 'resume', '--shift', shift.shiftId, '--decision', signed('resume', shift.shiftId, {
    ownerDecisionRef: 'fresh', approvedAt: heldAt + 1, expiresAt: shift.expiresAt, reconciled: true,
  }));
  assert.notEqual(invoke(ac, ...stop, decision).status, 0);
  assert.equal(run(ac, 'next', '--shift', shift.shiftId).decisions[0].action, 'run');
});

test('a held shift or a stopped trial still lets the current owner park, and nothing else', () => {
  const held = enroll();
  const launch = held.dispatch(held.assess());
  held.run(ac, 'hold', '--shift', held.shift.shiftId);
  assert.notEqual(held.invoke(CLI, ...launch).status, 0);
  assert.notEqual(held.invoke(CLI, 'gate-create', '--job', held.jobDir, '--title', 'Check scope').status, 0);
  assert.equal(held.run(CLI, 'park', '--job', held.jobDir).state, 'parked');
  assert.notEqual(held.invoke(CLI, 'park', '--job', held.jobDir).status, 0);
  const stopped = enroll();
  const at = Date.now();
  stopped.run(ac, 'touch', '--case-key', stopped.caseKey, '--event', stopped.signed('touch', stopped.caseKey, {
    eventId: digest('incident'), actor: 'owner', reasonCode: 'wrong-target', kind: 'safety', startedAt: at, endedAt: at,
  }));
  assert.equal(stopped.run(CLI, 'park', '--job', stopped.jobDir).state, 'parked');
  for (const f of [held, stopped]) assert.deepEqual([f.snapshot().state, f.snapshot().rounds.length], ['parked', 0]);
});
