import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCli } from '../../src/main/automation/cli';
import { BoundedTailBuffer, runAutomation } from '../../src/main/automation/runner';
import { AutomationStore } from '../../src/main/automation/store';
import { setMachinePressureProbeOverride } from '../../src/main/spawn/machine-pressure-probe';

before(() => {
  setMachinePressureProbeOverride({ freeMb: 8192, totalMb: 16384, cpuPct: 10, lagMs: 2 });
});

after(() => {
  setMachinePressureProbeOverride(null);
});

function makeTempDataRoot(prefix = 'antifan-automation-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on Windows
  }
}

function nodeEvalCmd(jsCode: string): string {
  const escaped = jsCode.replace(/"/g, '\\"');
  return `"${process.execPath}" -e "${escaped}"`;
}

describe('BoundedTailBuffer', () => {
  it('keeps exact-capacity writes without marking truncated', () => {
    const buf = new BoundedTailBuffer(10);
    buf.push('0123456789');
    assert.equal(buf.toString(), '0123456789');
    assert.equal(buf.truncated, false);
  });

  it('retains only the trailing bytes and drops sliced UTF-8 continuation bytes', () => {
    const buf = new BoundedTailBuffer(8);
    buf.push('abcdef');
    buf.push('ghijkl');
    assert.equal(buf.truncated, true);
    assert.equal(buf.toString(), 'efghijkl');

    // Multi-byte Vietnamese UTF-8 characters sliced mid-codepoint should not emit U+FFFD
    const utf8Buf = new BoundedTailBuffer(5);
    utf8Buf.push('Gác Studio');
    assert.equal(utf8Buf.truncated, true);
    const tail = utf8Buf.toString();
    assert.ok(!tail.includes('\uFFFD'), `Unexpected replacement char in "${tail}"`);
    assert.ok(tail.endsWith('udio'));
  });
});

describe('AutomationStore persistence & JSONL history', () => {
  it('persists definitions in JSON under data root and handles CRUD + validation', () => {
    const dataRoot = makeTempDataRoot();
    try {
      const store = new AutomationStore(dataRoot);
      assert.equal(store.getDefinitionsPath(), path.join(path.resolve(dataRoot), 'automations', 'automations.json'));
      assert.equal(store.getHistoryPath(), path.join(path.resolve(dataRoot), 'automations', 'runs.jsonl'));

      const first = store.create({
        name: 'Gác Sync Hằng Ngày',
        schedule: 'daily@05:30',
        command: 'echo hello',
        cwd: dataRoot,
        precheck: 'exit 0',
        precheckTimeout: 45,
        timeout: 120,
      });
      assert.equal(first.id, 'gac-sync-hang-ngay');
      assert.equal(first.enabled, true);
      assert.equal(first.timeout, 120);
      assert.equal(first.precheckTimeout, 45);
      assert.ok(fs.existsSync(store.getDefinitionsPath()));

      // Duplicate name gets a unique suffixed slug
      const second = store.create({
        name: 'Gác Sync Hằng Ngày',
        schedule: 'hourly',
        command: 'echo second',
        enabled: false,
      });
      assert.equal(second.id, 'gac-sync-hang-ngay-2');
      assert.equal(second.enabled, false);

      // Explicit duplicate id fails
      assert.throws(() => {
        store.create({ id: first.id, name: 'Dup', schedule: 'hourly', command: 'echo x' });
      }, /already exists/i);

      // Invalid schedule or non-positive timeout fails
      assert.throws(() => {
        store.create({ name: 'Bad cron', schedule: '99 * * * *', command: 'echo x' });
      });
      assert.throws(() => {
        store.create({ name: 'Bad timeout', schedule: 'hourly', command: 'echo x', timeout: 0 });
      });

      // Update + clear optional fields
      const updated = store.update(first.id, {
        schedule: 'weekdays@08:00',
        precheck: null,
        enabled: false,
      });
      assert.equal(updated.schedule, 'weekdays@08:00');
      assert.equal(updated.precheck, undefined);
      assert.equal(updated.enabled, false);

      assert.equal(store.list().length, 2);
      assert.equal(store.remove(second.id), true);
      assert.equal(store.remove('missing-id'), false);
      assert.equal(store.list().length, 1);
    } finally {
      cleanupDir(dataRoot);
    }
  });

  it('reads JSONL history newest-first, applies filters, and tolerates corrupted trailing lines', () => {
    const dataRoot = makeTempDataRoot();
    try {
      const store = new AutomationStore(dataRoot);
      const base = {
        automationName: 'Job',
        trigger: 'scheduled' as const,
        startedAt: '2026-12-02T01:00:00.000Z',
        endedAt: '2026-12-02T01:00:01.000Z',
        durationMs: 1000,
        exitCode: 0,
        signal: null,
        stdoutTail: '',
        stderrTail: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        precheckRan: false,
      };
      store.appendRun({ ...base, runId: 'r1', automationId: 'job-a', status: 'ok' });
      store.appendRun({ ...base, runId: 'r2', automationId: 'job-b', status: 'failed', exitCode: 1 });
      store.appendRun({ ...base, runId: 'r3', automationId: 'job-a', status: 'skipped_precheck', exitCode: 2 });

      // Simulate an interrupted write at end of JSONL
      fs.appendFileSync(store.getHistoryPath(), '{"runId":"broken"\n', 'utf8');

      assert.deepEqual(
        store.listRuns().map((r) => r.runId),
        ['r3', 'r2', 'r1'],
      );
      assert.deepEqual(
        store.listRuns({ automationId: 'job-a' }).map((r) => r.runId),
        ['r3', 'r1'],
      );
      assert.deepEqual(
        store.listRuns({ status: 'failed' }).map((r) => r.runId),
        ['r2'],
      );
      assert.deepEqual(
        store.listRuns({ limit: 1 }).map((r) => r.runId),
        ['r3'],
      );
      assert.deepEqual(store.listRuns({ limit: 0 }), []);
    } finally {
      cleanupDir(dataRoot);
    }
  });
});

describe('runAutomation execution semantics', () => {
  it('records ok and failed runs with bounded stdout/stderr tails in JSONL history', async () => {
    const dataRoot = makeTempDataRoot();
    try {
      const store = new AutomationStore(dataRoot);
      const okJob = store.create({
        id: 'noisy-ok',
        name: 'Noisy OK',
        schedule: 'hourly',
        command: nodeEvalCmd("process.stdout.write('A'.repeat(200) + 'TAIL_OK'); process.stderr.write('E'.repeat(120) + 'TAIL_ERR');"),
        timeout: 15,
      });

      const okRun = await runAutomation(store, okJob.id, { maxTailBytes: 32 });
      assert.equal(okRun.status, 'ok');
      assert.equal(okRun.exitCode, 0);
      assert.equal(okRun.stdoutTruncated, true);
      assert.equal(okRun.stderrTruncated, true);
      assert.ok(okRun.stdoutTail.endsWith('TAIL_OK'));
      assert.ok(okRun.stderrTail.endsWith('TAIL_ERR'));
      assert.ok(Buffer.byteLength(okRun.stdoutTail, 'utf8') <= 32);
      assert.ok(Buffer.byteLength(okRun.stderrTail, 'utf8') <= 32);
      assert.ok(okRun.startedAt <= okRun.endedAt);

      const failJob = store.create({
        id: 'fail-job',
        name: 'Fail Job',
        schedule: 'hourly',
        command: nodeEvalCmd('process.stderr.write("boom"); process.exit(7);'),
        timeout: 15,
      });

      const failRun = await runAutomation(store, failJob.id);
      assert.equal(failRun.status, 'failed');
      assert.equal(failRun.exitCode, 7);
      assert.ok(failRun.stderrTail.includes('boom'));

      const persisted = store.listRuns();
      assert.equal(persisted.length, 2);
      assert.equal(persisted[0]?.runId, failRun.runId);
      assert.equal(persisted[1]?.runId, okRun.runId);
    } finally {
      cleanupDir(dataRoot);
    }
  });

  it('skips main command on failed precheck when scheduled, but bypasses precheck on manual run-now', async () => {
    const dataRoot = makeTempDataRoot();
    const markerFile = path.join(dataRoot, 'ran.txt');
    try {
      const store = new AutomationStore(dataRoot);
      const markerLiteral = JSON.stringify(markerFile);
      const job = store.create({
        id: 'guarded-job',
        name: 'Guarded Job',
        schedule: 'hourly',
        precheck: nodeEvalCmd('process.stderr.write("not ready"); process.exit(1);'),
        command: nodeEvalCmd(`require('node:fs').writeFileSync(${markerLiteral}, 'ran'); console.log('MAIN_RAN');`),
        timeout: 15,
      });

      // Scheduled run executes precheck -> non-zero -> skipped_precheck, main command must NOT run
      const skipped = await runAutomation(store, job.id, { trigger: 'scheduled' });
      assert.equal(skipped.status, 'skipped_precheck');
      assert.equal(skipped.precheckRan, true);
      assert.equal(skipped.precheckExitCode, 1);
      assert.ok((skipped.precheckStderrTail ?? '').includes('not ready'));
      assert.equal(fs.existsSync(markerFile), false, 'Main command must not execute when precheck fails');

      // Manual run-now (default trigger='manual') skips precheck -> main command runs
      const manual = await runAutomation(store, job.id);
      assert.equal(manual.status, 'ok');
      assert.equal(manual.precheckRan, false);
      assert.ok(manual.stdoutTail.includes('MAIN_RAN'));
      assert.equal(fs.existsSync(markerFile), true);

      // Scheduled run with passing precheck runs main command
      store.update(job.id, { precheck: nodeEvalCmd('process.exit(0);') });
      const passed = await runAutomation(store, job.id, { trigger: 'scheduled' });
      assert.equal(passed.status, 'ok');
      assert.equal(passed.precheckRan, true);
      assert.equal(passed.precheckExitCode, 0);
      assert.equal(passed.precheckTimedOut, false);
    } finally {
      cleanupDir(dataRoot);
    }
  });

  it('records skipped_precheck when precheck times out and timeout when main command exceeds timeout', async () => {
    const dataRoot = makeTempDataRoot();
    try {
      const store = new AutomationStore(dataRoot);

      const precheckTimeoutJob = store.create({
        id: 'slow-precheck',
        name: 'Slow Precheck',
        schedule: 'hourly',
        precheck: nodeEvalCmd('setTimeout(() => {}, 15000);'),
        precheckTimeout: 0.4,
        command: nodeEvalCmd('console.log("SHOULD_NOT_RUN");'),
        timeout: 10,
      });

      const preRun = await runAutomation(store, precheckTimeoutJob.id, { trigger: 'scheduled' });
      assert.equal(preRun.status, 'skipped_precheck');
      assert.equal(preRun.precheckRan, true);
      assert.equal(preRun.precheckTimedOut, true);
      assert.ok(!preRun.stdoutTail.includes('SHOULD_NOT_RUN'));

      const slowMainJob = store.create({
        id: 'slow-main',
        name: 'Slow Main',
        schedule: 'hourly',
        command: nodeEvalCmd('console.log("STARTED"); setTimeout(() => { console.log("DONE"); }, 15000);'),
        timeout: 0.5,
      });

      const timeoutRun = await runAutomation(store, slowMainJob.id);
      assert.equal(timeoutRun.status, 'timeout');
      assert.ok((timeoutRun.error ?? '').includes('timed out'));

      const history = store.listRuns({ status: 'timeout' });
      assert.equal(history.length, 1);
      assert.equal(history[0]?.automationId, 'slow-main');
    } finally {
      cleanupDir(dataRoot);
    }
  });

  it('reports failed status cleanly when cwd does not exist', async () => {
    const dataRoot = makeTempDataRoot();
    try {
      const store = new AutomationStore(dataRoot);
      const missingCwd = path.join(dataRoot, 'does-not-exist');
      const job = store.create({
        id: 'bad-cwd',
        name: 'Bad CWD',
        schedule: 'daily',
        command: 'echo hi',
        cwd: missingCwd,
        timeout: 10,
      });
      const rec = await runAutomation(store, job.id);
      assert.equal(rec.status, 'failed');
      assert.equal(rec.exitCode, null);
      assert.ok((rec.error ?? '').includes('Working directory does not exist'));
    } finally {
      cleanupDir(dataRoot);
    }
  });
});

describe('Automation CLI (in-process & entrypoint smoke)', () => {
  async function invoke(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = '';
    let stderr = '';
    const code = await runCli(argv, {
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    });
    return { code, stdout, stderr };
  }

  it('supports create, list, show, edit, disable, enable, run, runs, remove and rejects bad flags', async () => {
    const dataRoot = makeTempDataRoot();
    try {
      const cmd = nodeEvalCmd('console.log("CLI_OK");');
      const failPrecheck = nodeEvalCmd('process.exit(1);');

      // create
      const createdRes = await invoke([
        'create',
        '--data-root',
        dataRoot,
        '--id',
        'demo-task',
        '--name',
        'Demo Task',
        '--schedule',
        'daily@06:00',
        '--command',
        cmd,
        '--precheck',
        failPrecheck,
        '--timeout',
        '20',
        '--json',
      ]);
      assert.equal(createdRes.code, 0, createdRes.stderr);
      const created = JSON.parse(createdRes.stdout);
      assert.equal(created.id, 'demo-task');
      assert.equal(created.enabled, true);
      assert.ok(created.nextRunAt);

      // list
      const listRes = await invoke(['list', '--data-root', dataRoot, '--json']);
      assert.equal(listRes.code, 0);
      const listed = JSON.parse(listRes.stdout);
      assert.equal(listed.length, 1);
      assert.equal(listed[0].id, 'demo-task');

      // show
      const showRes = await invoke(['show', 'demo-task', '--next', '3', '--data-root', dataRoot, '--json']);
      assert.equal(showRes.code, 0);
      const shown = JSON.parse(showRes.stdout);
      assert.equal(shown.canonicalCron, '0 6 * * *');
      assert.equal(shown.nextRuns.length, 3);

      // run with --with-precheck -> skipped_precheck (exit 0)
      const skippedRes = await invoke(['run', 'demo-task', '--with-precheck', '--data-root', dataRoot, '--json']);
      assert.equal(skippedRes.code, 0, skippedRes.stderr);
      assert.equal(JSON.parse(skippedRes.stdout).status, 'skipped_precheck');

      // run default (manual run-now skips precheck) -> ok (exit 0)
      const runNowRes = await invoke(['run', 'demo-task', '--data-root', dataRoot, '--json']);
      assert.equal(runNowRes.code, 0, runNowRes.stderr);
      const runNow = JSON.parse(runNowRes.stdout);
      assert.equal(runNow.status, 'ok');
      assert.ok(runNow.stdoutTail.includes('CLI_OK'));

      // runs history
      const runsRes = await invoke(['runs', 'demo-task', '--limit', '10', '--data-root', dataRoot, '--json']);
      assert.equal(runsRes.code, 0);
      const runs = JSON.parse(runsRes.stdout);
      assert.equal(runs.length, 2);
      assert.equal(runs[0].status, 'ok');
      assert.equal(runs[1].status, 'skipped_precheck');

      // edit + disable/enable
      const editRes = await invoke([
        'edit',
        'demo-task',
        '--schedule',
        'hourly:15',
        '--disable',
        '--data-root',
        dataRoot,
        '--json',
      ]);
      assert.equal(editRes.code, 0, editRes.stderr);
      const edited = JSON.parse(editRes.stdout);
      assert.equal(edited.schedule, 'hourly:15');
      assert.equal(edited.enabled, false);

      // edit with no fields -> usage error (2)
      const emptyEdit = await invoke(['edit', 'demo-task', '--data-root', dataRoot]);
      assert.equal(emptyEdit.code, 2);

      // unknown flag -> usage error (2)
      const badFlag = await invoke(['list', '--unknown-flag', '--data-root', dataRoot]);
      assert.equal(badFlag.code, 2);
      assert.ok(badFlag.stderr.includes('Unknown option'));

      // remove
      const rmRes = await invoke(['remove', 'demo-task', '--data-root', dataRoot, '--json']);
      assert.equal(rmRes.code, 0);
      assert.equal(JSON.parse(rmRes.stdout).removed, true);

      // verify empty list
      const afterRm = await invoke(['list', '--data-root', dataRoot, '--json']);
      assert.equal(afterRm.code, 0);
      assert.deepEqual(JSON.parse(afterRm.stdout), []);
    } finally {
      cleanupDir(dataRoot);
    }
  });

  it('runs scripts/antifan-automation.cjs entrypoint end-to-end against compiled output', () => {
    const repoRoot = path.resolve(__dirname, '../../..');
    const entrypoint = path.join(repoRoot, 'scripts', 'antifan-automation.cjs');
    assert.ok(fs.existsSync(entrypoint), `Missing CLI entrypoint at ${entrypoint}`);

    const defaultCompiledCli = path.join(repoRoot, '.compiled', 'src', 'main', 'automation', 'cli.js');
    const activeCompiledCli = path.resolve(__dirname, '../../src/main/automation/cli.js');
    const useEntrypoint = fs.existsSync(defaultCompiledCli);
    const runSubprocess = (cliArgs: string[]): string => {
      if (useEntrypoint) {
        return cp.execFileSync(process.execPath, [entrypoint, ...cliArgs], { encoding: 'utf8' });
      }
      const invokeScript = `const { runCli } = require(${JSON.stringify(activeCompiledCli)}); runCli(process.argv.slice(1)).then((c) => { process.exitCode = c; });`;
      return cp.execFileSync(process.execPath, ['-e', invokeScript, '--', ...cliArgs], { encoding: 'utf8' });
    };

    const dataRoot = makeTempDataRoot();
    try {
      const help = runSubprocess(['--help']);
      assert.ok(help.includes('AntiFan Local Automation Runner CLI'));

      const listed = runSubprocess(['list', '--data-root', dataRoot, '--json']);
      assert.deepEqual(JSON.parse(listed), []);
    } finally {
      cleanupDir(dataRoot);
    }
  });
});
