import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  MAIN_OBSERVATION_FILE,
  MAIN_OBSERVATION_SCHEMA,
  OBSERVATION_MAX_GAP_MS,
  OBSERVE_MARKER_NAME,
  autonomyDirOf,
  createLeaderObservationRecorder,
  observationOptedIn,
  type LeaderObservationInput,
  type LeaderPaneObservationPorts,
  type MainObservation,
  type ObservedTerminalSession,
} from '../../src/main/leader/leader-observations';

/**
 * Main's pane sample for the opt-in autonomy ledger, against scratch folders and injected Manager ports:
 * nothing here reads the live Manager, the live runs folder or the live ledger.
 */

const NOW = 1_800_000_000_000;
const OMP_PID = 4242;
const SHELL_PID = 777;

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leader-observations-'));
  process.on('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return dir;
}

function optIn(ledgerDir: string): void {
  fs.mkdirSync(autonomyDirOf(ledgerDir), { recursive: true });
  fs.writeFileSync(path.join(autonomyDirOf(ledgerDir), OBSERVE_MARKER_NAME), '', 'utf8');
}

interface World {
  ledgerDir: string;
  runsDir: string;
  workspace: string;
  mainFile: string;
  sessions: Map<string, ObservedTerminalSession | 'throw'>;
  workspaces: Map<string, string[]>;
  ports: LeaderPaneObservationPorts;
  input: (now: number, registered: string[], unregistered?: string[]) => LeaderObservationInput;
}

function world(optedIn = true): World {
  const root = scratch();
  const ledgerDir = path.join(root, 'leader');
  const runsDir = path.join(root, 'runs');
  const workspace = path.join(root, 'workspace');
  for (const dir of [ledgerDir, runsDir, workspace]) fs.mkdirSync(dir, { recursive: true });
  if (optedIn) optIn(ledgerDir);
  const sessions = new Map<string, ObservedTerminalSession | 'throw'>();
  const workspaces = new Map<string, string[]>();
  const ports: LeaderPaneObservationPorts = {
    session: (terminal) => {
      const session = sessions.get(terminal);
      if (session === 'throw') throw new Error('Manager unavailable');
      return session;
    },
    workspaces: (projectId) => {
      const roots = workspaces.get(projectId);
      if (!roots) throw new Error(`Unknown project ${projectId}`);
      return roots;
    },
    isPidAlive: (pid) => pid === OMP_PID,
  };
  return {
    ledgerDir,
    runsDir,
    workspace,
    mainFile: path.join(autonomyDirOf(ledgerDir), MAIN_OBSERVATION_FILE),
    sessions,
    workspaces,
    ports,
    input: (now, registered, unregistered = []) => ({ ledgerDir, runsDir, registered, unregistered, now }),
  };
}

/** The OMP run file a pane's hook keeps, fresh and in the world's workspace unless a field says otherwise. */
function writeRun(w: World, terminal: string, fields: Record<string, unknown> = {}): void {
  const run = {
    schema: 1,
    terminalSessionId: terminal,
    ompSessionId: `omp-${terminal}`,
    pid: OMP_PID,
    cwd: w.workspace,
    state: 'running',
    updatedAt: NOW - 1_000,
    ...fields,
  };
  fs.writeFileSync(path.join(w.runsDir, `${terminal}.json`), JSON.stringify(run), 'utf8');
}

const autonomyEntries = (w: World): string[] => fs.readdirSync(autonomyDirOf(w.ledgerDir)).sort();

describe('observationOptedIn', () => {
  it('opts in only through a regular observe-main file inside the autonomy folder', () => {
    const w = world(false);
    assert.equal(observationOptedIn(w.ledgerDir), false, 'no autonomy folder');
    fs.mkdirSync(autonomyDirOf(w.ledgerDir));
    assert.equal(observationOptedIn(w.ledgerDir), false, 'no marker');
    fs.mkdirSync(path.join(autonomyDirOf(w.ledgerDir), OBSERVE_MARKER_NAME));
    assert.equal(observationOptedIn(w.ledgerDir), false, 'a folder is not the marker');
    fs.rmdirSync(path.join(autonomyDirOf(w.ledgerDir), OBSERVE_MARKER_NAME));
    optIn(w.ledgerDir);
    assert.equal(observationOptedIn(w.ledgerDir), true);
  });
});

describe('createLeaderObservationRecorder', () => {
  it('reads and writes nothing until the ledger opts in', () => {
    const w = world(false);
    let reads = 0;
    const recorder = createLeaderObservationRecorder({
      ...w.ports,
      session: (terminal) => {
        reads += 1;
        return w.ports.session(terminal);
      },
    });
    assert.equal(recorder.observe(w.input(NOW, ['terminal-lead'])), null);
    assert.equal(reads, 0, 'no Manager read without the opt-in');
    assert.equal(fs.existsSync(autonomyDirOf(w.ledgerDir)), false, 'no folder is created');
  });

  it('lists a registered pane as live with the actor fields the ledger matches, in the main.json it writes', (t) => {
    const w = world();
    w.sessions.set('terminal-lead', { ownerKey: 'project:proj-1', shellPid: SHELL_PID, state: 'running' });
    w.workspaces.set('proj-1', [w.workspace]);
    writeRun(w, 'terminal-lead');
    const written = createLeaderObservationRecorder(w.ports).observe(w.input(NOW, ['terminal-lead']));
    assert.deepEqual(written, {
      schema: MAIN_OBSERVATION_SCHEMA,
      observedAt: NOW,
      pid: process.pid,
      leaders: [{
        terminal: 'terminal-lead',
        state: 'live',
        projectId: 'proj-1',
        ownerKey: 'project:proj-1',
        workspacePath: fs.realpathSync.native(w.workspace),
        ompSessionId: 'omp-terminal-lead',
        pid: OMP_PID,
        shellPid: SHELL_PID,
      }],
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(w.mainFile, 'utf8')) as MainObservation, written, 'the file holds the returned sample');
    assert.deepEqual(autonomyEntries(w), [MAIN_OBSERVATION_FILE, OBSERVE_MARKER_NAME].sort(), 'no temporary file is left behind');
    t.diagnostic(`main.json: ${fs.readFileSync(w.mainFile, 'utf8').trim()}`);
  });

  it('never calls a pane live without every proof', () => {
    const w = world();
    const other = path.join(path.dirname(w.workspace), 'other');
    fs.mkdirSync(other);
    w.workspaces.set('proj-1', [w.workspace]);
    w.workspaces.set('proj-2', [w.workspace, other]);
    const running: ObservedTerminalSession = { ownerKey: 'project:proj-1', shellPid: SHELL_PID, state: 'running' };
    const cases: Record<string, [ObservedTerminalSession | 'throw', Record<string, unknown> | null]> = {
      'terminal-exited': [{ ...running, state: 'exited' }, {}],
      'terminal-unowned': [{ ...running, ownerKey: 'unassigned' }, {}],
      'terminal-noshell': [{ ownerKey: 'project:proj-1', state: 'running' }, {}],
      'terminal-twoworkspaces': [{ ...running, ownerKey: 'project:proj-2' }, {}],
      'terminal-noproject': [{ ...running, ownerKey: 'project:proj-9' }, {}],
      'terminal-elsewhere': [running, { cwd: other }],
      'terminal-stale': [running, { updatedAt: NOW - 600_000 }],
      'terminal-future': [running, { updatedAt: NOW + 60_000 }],
      'terminal-deadomp': [running, { pid: OMP_PID + 1 }],
      'terminal-otherrun': [running, { terminalSessionId: 'terminal-x' }],
      'terminal-ended': [running, { state: 'ended' }],
      'terminal-norun': [running, null],
      'terminal-throws': ['throw', {}],
      'terminal-unregistered': [running, {}],
    };
    for (const [terminal, [session, run]] of Object.entries(cases)) {
      w.sessions.set(terminal, session);
      if (run) writeRun(w, terminal, run);
    }
    const registered = Object.keys(cases).filter((terminal) => terminal !== 'terminal-unregistered');
    const written = createLeaderObservationRecorder(w.ports).observe(w.input(NOW, registered, ['terminal-unregistered']));
    assert.deepEqual(written?.leaders, Object.keys(cases).map((terminal) => ({ terminal, state: 'unknown' })));
  });

  it('requires a missing session and no surviving run, and dates the streak from its first sample', () => {
    const w = world();
    writeRun(w, 'terminal-runleft');
    const recorder = createLeaderObservationRecorder(w.ports);
    const observe = (now: number): MainObservation['leaders'] | undefined =>
      recorder.observe(w.input(now, ['terminal-gone', 'terminal-runleft']))?.leaders;
    assert.deepEqual(observe(NOW), [
      { terminal: 'terminal-gone', state: 'absent' },
      { terminal: 'terminal-runleft', state: 'unknown' },
    ], 'one sample does not date a streak; a run file left behind is not an absence');
    assert.deepEqual(observe(NOW + 60_000)?.[0], { terminal: 'terminal-gone', state: 'absent', absentSince: NOW });
    assert.deepEqual(observe(NOW + 120_000)?.[0], { terminal: 'terminal-gone', state: 'absent', absentSince: NOW });
    assert.equal((JSON.parse(fs.readFileSync(w.mainFile, 'utf8')) as MainObservation).observedAt, NOW + 120_000, 'each sample replaces the file');

    const late = NOW + 120_000 + OBSERVATION_MAX_GAP_MS + 1;
    assert.deepEqual(observe(late)?.[0], { terminal: 'terminal-gone', state: 'absent' }, 'a gap past the freshness bound starts over');
    assert.deepEqual(observe(late + 60_000)?.[0], { terminal: 'terminal-gone', state: 'absent', absentSince: late });
    assert.deepEqual(observe(late + 60_000)?.[0], { terminal: 'terminal-gone', state: 'absent' }, 'a clock that does not advance starts over');

    fs.rmSync(path.join(autonomyDirOf(w.ledgerDir), OBSERVE_MARKER_NAME));
    assert.equal(recorder.observe(w.input(late + 90_000, ['terminal-gone'])), null);
    optIn(w.ledgerDir);
    assert.deepEqual(observe(late + 120_000)?.[0], { terminal: 'terminal-gone', state: 'absent' }, 'opting out forgets the streak');
  });

  it('dates a closed pane with a retained dead run, but never infers absence from a stale heartbeat or ended flag alone', () => {
    const w = world();
    const recorder = createLeaderObservationRecorder(w.ports);
    const sample = (offset: number) => recorder.observe(w.input(NOW + offset, [], ['terminal-old']))?.leaders[0];
    writeRun(w, 'terminal-old', { state: 'ended' });
    assert.equal(sample(0)?.state, 'unknown');
    writeRun(w, 'terminal-old', { updatedAt: NOW - 600_000 });
    assert.equal(sample(60_000)?.state, 'unknown');
    const gone = { state: 'ended', pid: OMP_PID + 1 };
    writeRun(w, 'terminal-old', gone);
    assert.deepEqual(sample(120_000), { terminal: 'terminal-old', state: 'absent', ompSessionId: 'omp-terminal-old' });
    sample(180_000);
    assert.equal(sample(240_000)?.absentSince, NOW + 120_000);
    writeRun(w, 'terminal-old', { ...gone, state: 'running', ompSessionId: 'new-run' });
    assert.deepEqual(sample(300_000), { terminal: 'terminal-old', state: 'absent', ompSessionId: 'new-run' });
    writeRun(w, 'terminal-old', { ...gone, terminalSessionId: 'wrong' });
    assert.equal(sample(360_000)?.state, 'unknown');
    writeRun(w, 'terminal-old', { ...gone, state: 'invalid' });
    assert.equal(sample(420_000)?.state, 'unknown');
  });

  it('never calls a pane absent when the runs folder cannot be read', () => {
    const w = world();
    const written = createLeaderObservationRecorder(w.ports).observe({
      ...w.input(NOW, ['terminal-gone']),
      runsDir: path.join(w.runsDir, 'missing'),
    });
    assert.deepEqual(written?.leaders, [{ terminal: 'terminal-gone', state: 'unknown' }]);
  });

  it('lists each well-formed terminal once, registered ones first', () => {
    const w = world();
    const written = createLeaderObservationRecorder(w.ports).observe(
      w.input(NOW, ['terminal-a', 'terminal-a', '../escape', ''], ['terminal-a', 'terminal-b', `t${'x'.repeat(128)}`]),
    );
    assert.deepEqual(written?.leaders.map((pane) => pane.terminal), ['terminal-a', 'terminal-b']);
  });

  it('throws and forgets every streak when main.json cannot be replaced, leaving no temporary file', () => {
    const w = world();
    const recorder = createLeaderObservationRecorder(w.ports);
    recorder.observe(w.input(NOW, ['terminal-gone']));
    fs.rmSync(w.mainFile);
    fs.mkdirSync(w.mainFile);
    assert.throws(() => recorder.observe(w.input(NOW + 60_000, ['terminal-gone'])));
    assert.deepEqual(autonomyEntries(w), [MAIN_OBSERVATION_FILE, OBSERVE_MARKER_NAME].sort());
    fs.rmdirSync(w.mainFile);
    assert.deepEqual(
      recorder.observe(w.input(NOW + 120_000, ['terminal-gone']))?.leaders,
      [{ terminal: 'terminal-gone', state: 'absent' }],
      'a streak restarts after a sample no reader could see',
    );
  });
});
