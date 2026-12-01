import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cp from 'node:child_process';
import {
  parseLinuxProcStat,
  parsePosixPsOutput,
  snapshotProcessPids,
  snapshotProcessPidsCached,
  snapshotProcessPidsSync,
  type ProcessPidPair,
} from '../../src/main/process/process-tree-snapshot';

describe('parseLinuxProcStat', () => {
  it('extracts pid and ppid even when comm contains spaces or nested parentheses', () => {
    assert.deepEqual(
      parseLinuxProcStat('421 (Web Content (isolated)) S 105 421 421 0 -1 4194304'),
      { pid: 421, ppid: 105 }
    );
    assert.deepEqual(parseLinuxProcStat('1 (systemd) S 0 1 1 0'), { pid: 1, ppid: 0 });
  });

  it('returns null for malformed stat lines', () => {
    assert.equal(parseLinuxProcStat(''), null);
    assert.equal(parseLinuxProcStat('not-a-pid (node) S 1'), null);
    assert.equal(parseLinuxProcStat('123 (node) S not-ppid'), null);
    assert.equal(parseLinuxProcStat('123 missing-parens S 1'), null);
  });
});

describe('parsePosixPsOutput', () => {
  it('parses pid/ppid pairs and skips headers or malformed lines', () => {
    const out = ['  PID  PPID', '    1     0', '  420   100  ', 'garbage', '  555  abc'].join('\n');
    assert.deepEqual(parsePosixPsOutput(out), [
      { pid: 1, ppid: 0 },
      { pid: 420, ppid: 100 },
    ]);
  });
});

describe('snapshotProcessPids', () => {
  it('lists the current process and tracks a spawned child without spawning PowerShell', async () => {
    const rows = await snapshotProcessPids();
    assert.ok(rows && rows.length > 0, 'the OS process table was readable');
    const self = rows.find((row) => row.pid === process.pid);
    assert.deepEqual(self, { pid: process.pid, ppid: process.ppid });

    if (process.platform === 'win32' || process.platform === 'linux') {
      const syncRows = snapshotProcessPidsSync();
      assert.ok(syncRows && syncRows.some((row) => row.pid === process.pid && row.ppid === process.ppid));
    }

    const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      assert.ok(child.pid, 'child process started');
      const withChild = await snapshotProcessPids();
      assert.ok(withChild);
      assert.deepEqual(
        withChild.find((row) => row.pid === child.pid),
        { pid: child.pid, ppid: process.pid }
      );
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        child.kill();
        await exited;
      }
    }

    const afterExit = await snapshotProcessPids();
    assert.ok(afterExit);
    assert.equal(
      afterExit.find((row) => row.pid === child.pid && row.ppid === process.pid),
      undefined
    );
  });
});

describe('snapshotProcessPidsCached', () => {
  it('deduplicates concurrent probes and does not cache failed null results', async () => {
    let probes = 0;
    let release: (rows: readonly ProcessPidPair[] | null) => void = () => {};
    const slow = (): Promise<readonly ProcessPidPair[] | null> => {
      probes += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    };

    const calls = [
      snapshotProcessPidsCached(-1, undefined, slow),
      snapshotProcessPidsCached(-1, undefined, slow),
      snapshotProcessPidsCached(-1, undefined, slow),
    ];
    assert.equal(probes, 1, 'three concurrent callers share one in-flight probe');
    release(null);
    assert.deepEqual(await Promise.all(calls), [null, null, null]);

    const rows: ProcessPidPair[] = [{ pid: 10, ppid: 1 }];
    const next = snapshotProcessPidsCached(60_000, undefined, async () => {
      probes += 1;
      return rows;
    });
    assert.equal(await next, rows);
    assert.equal(probes, 2, 'null result was not cached');
  });

  it('reuses a recent snapshot within maxAgeMs and re-probes once expired', async () => {
    const first = await snapshotProcessPidsCached(60_000);
    assert.ok(first && first.length > 0);
    assert.equal(await snapshotProcessPidsCached(60_000), first);
    const fresh = await snapshotProcessPidsCached(-1);
    assert.ok(fresh && fresh.length > 0);
    assert.notEqual(fresh, first);
  });
});
