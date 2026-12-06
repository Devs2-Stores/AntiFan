/**
 * Lifecycle journal write contract.
 *
 * Runtime events (the 5-second heartbeat among them) must never block the main thread:
 * they are queued and appended off-thread in arrival order. Exit-path events are the
 * exception - nothing asynchronous is guaranteed to run once the process is leaving -
 * so a `sync` record flushes the queue and itself with blocking writes before returning.
 * The runtime dir is pinned to a scratch directory BEFORE the module is imported, because
 * the journal resolves its file once on first use.
 */
import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-lifecycle-log-'));
process.env.ANTIFAN_RUNTIME_DIR = runtimeDir;

import {
  MAX_LOG_BYTES,
  MAX_LOG_FILES,
  getLifecycleLogPath,
  installExitInterceptor,
  lifecycleLogDrained,
  formatLifecycleRecord,
  recordLifecycleFailure,
  recordLifecycleEvent,
  createHeartbeatLogState,
  shouldJournalHeartbeat,
} from '../../src/main/diagnostics/main-lifecycle-log';

function readEvents(): string[] {
  const file = getLifecycleLogPath();
  assert.ok(file, 'journal path must resolve under the pinned runtime dir');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => String((JSON.parse(line) as { event: string }).event));
}

describe('lifecycle journal writes', () => {
  it('queues runtime events off the main thread and lands them in arrival order', async () => {
    recordLifecycleEvent('heartbeat', { n: 1 });
    recordLifecycleEvent('heartbeat', { n: 2 });
    recordLifecycleEvent('tab.opened');
    assert.deepEqual(readEvents(), [], 'a runtime record returns before any byte reaches disk');

    await lifecycleLogDrained();
    assert.deepEqual(readEvents(), ['heartbeat', 'heartbeat', 'tab.opened']);
  });

  it('a sync exit record flushes everything queued before it, then itself, before returning', () => {
    const before = readEvents().length;
    recordLifecycleEvent('shutdown.step.begin', { step: 'flush' });
    recordLifecycleEvent('shutdown.step.done', { step: 'flush' });
    recordLifecycleEvent('process.exit', { code: 0 }, { sync: true });

    const landed = readEvents().slice(before);
    assert.deepEqual(landed, ['shutdown.step.begin', 'shutdown.step.done', 'process.exit']);
  });

  it('the exit interceptor journals synchronously so the record survives the exit it wraps', async () => {
    await lifecycleLogDrained();
    const before = readEvents().length;
    const exits: number[] = [];
    const target = { exit: (code?: number) => { exits.push(code ?? 0); }, quit: () => undefined };
    const proc = { exit: (_code?: number) => undefined };
    installExitInterceptor(target, proc);

    recordLifecycleEvent('last.heartbeat');
    target.exit(3);

    assert.deepEqual(exits, [3], 'the wrapped exit still runs');
    assert.deepEqual(readEvents().slice(before), ['last.heartbeat', 'app.exit'], 'both rows are on disk when exit returns');
  });

  it('rotates main.log to main.log.1 when size exceeds MAX_LOG_BYTES during active async drain without losing lines or throwing EBUSY', async () => {
    await lifecycleLogDrained();

    const mainLog = getLifecycleLogPath();
    assert.ok(mainLog, 'main.log path must resolve');
    const mainLog1 = path.join(path.dirname(mainLog), 'main.log.1');

    // 55 records of ~41 KB payload each ≈ 2.3 MB total, safely exceeding MAX_LOG_BYTES (2 MB)
    const totalRecords = 55;
    const padding = 'x'.repeat(40 * 1024);

    for (let i = 0; i < totalRecords; i++) {
      recordLifecycleEvent('rotation.test', { seq: i, padding });
    }

    await lifecycleLogDrained();

    assert.ok(fs.existsSync(mainLog), 'main.log must exist');
    assert.ok(fs.existsSync(mainLog1), 'main.log.1 must exist after exceeding MAX_LOG_BYTES');

    const parseTestRecords = (filePath: string): Array<{ seq: number }> => {
      if (!fs.existsSync(filePath)) return [];
      return fs
        .readFileSync(filePath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string; seq: number })
        .filter((rec) => rec.event === 'rotation.test');
    };

    const recordsOld = parseTestRecords(mainLog1);
    const recordsNew = parseTestRecords(mainLog);

    assert.ok(recordsOld.length > 0, 'main.log.1 must contain pre-rotation entries');
    assert.ok(recordsNew.length > 0, 'main.log must contain post-rotation entries');
    assert.strictEqual(
      recordsOld.length + recordsNew.length,
      totalRecords,
      'all queued records must be preserved across rotation with zero lost lines'
    );

    // Verify ordering and absence of inversion
    const allSeq = [...recordsOld.map((r) => r.seq), ...recordsNew.map((r) => r.seq)];
    for (let i = 0; i < totalRecords; i++) {
      assert.strictEqual(allSeq[i], i, `record at index ${i} must match seq ${i} without inversion`);
    }

    const lastOldSeq = recordsOld[recordsOld.length - 1]!.seq;
    const firstNewSeq = recordsNew[0]!.seq;
    assert.strictEqual(firstNewSeq, lastOldSeq + 1, 'post-rotation entries must immediately succeed pre-rotation entries');
  });

  it('a credential in a journaled string field never reaches main.log', async () => {
    recordLifecycleEvent('cred.probe', { detail: 'GET /x?token=abc123 Bearer zzz', n: 3 });
    await lifecycleLogDrained();
    const raw = fs.readFileSync(getLifecycleLogPath()!, 'utf8');
    const row = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((r) => r.event === 'cred.probe');
    assert.ok(row, 'probe row must be journaled');
    assert.ok(String(row.detail).includes('[REDACTED]'));
    assert.ok(!raw.includes('abc123'), 'token value must not be written');
    assert.ok(!raw.includes('zzz'), 'bearer value must not be written');
    assert.equal(row.n, 3);
  });

  it('a field named pid cannot overwrite the core pid', () => {
    const rec = formatLifecycleRecord('e', { pid: 1, ts: 2, x: 3 }, 10, 99, 5);
    assert.equal(rec.pid, 99);
    assert.equal(rec.ts, 10);
    assert.equal(rec.field_pid, 1);
    assert.equal(rec.field_ts, 2);
    assert.equal(rec.x, 3);
    assert.equal(rec.event, 'e');
  });

  it('recordLifecycleFailure journals the stack of an Error and redacts credentials in it', async () => {
    const warn = console.warn;
    const printed: string[] = [];
    console.warn = (...args: unknown[]) => { printed.push(args.map(String).join(' ')); };
    try {
      recordLifecycleFailure('failure.probe', new Error('boom token=abc999'));
    } finally {
      console.warn = warn;
    }
    await lifecycleLogDrained();
    const raw = fs.readFileSync(getLifecycleLogPath()!, 'utf8');
    const row = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((r) => r.event === 'failure.probe');
    assert.ok(row, 'failure row must be journaled');
    assert.ok(String(row.detail).includes('boom'));
    assert.ok(String(row.detail).includes('at '), 'detail carries the stack');
    assert.ok(!raw.includes('abc999'), 'credential must not reach the journal');
    assert.ok(printed.length === 1 && printed[0]!.includes('failure.probe') && !printed[0]!.includes('abc999'));
  });

  it('retains up to MAX_LOG_FILES (5) archives across repeated rotations without losing entries', async () => {
    await lifecycleLogDrained();
    assert.equal(MAX_LOG_FILES, 5);
    const mainLog = getLifecycleLogPath()!;
    const logDir = path.dirname(mainLog);
    const padding = 'y'.repeat(160 * 1024); // ~160 KB per line -> ~13 lines per 2 MB file
    const batchCount = 70; // ~11.2 MB total -> rotates 5+ times, populating .1 .. .4

    for (let i = 0; i < batchCount; i++) {
      recordLifecycleEvent('multi.rotation.test', { seq: i, padding });
    }
    await lifecycleLogDrained();

    for (const suffix of ['', '.1', '.2', '.3', '.4']) {
      assert.ok(fs.existsSync(path.join(logDir, `main.log${suffix}`)), `main.log${suffix} must exist`);
    }
    assert.equal(fs.existsSync(path.join(logDir, 'main.log.5')), false, 'rotation must keep at most MAX_LOG_FILES (5) files total');

    const retainedSeqs: number[] = [];
    for (const suffix of ['.4', '.3', '.2', '.1', '']) {
      const content = fs.readFileSync(path.join(logDir, `main.log${suffix}`), 'utf8');
      for (const line of content.split('\n').filter(Boolean)) {
        const rec = JSON.parse(line) as { event: string; seq?: number };
        if (rec.event === 'multi.rotation.test' && typeof rec.seq === 'number') {
          retainedSeqs.push(rec.seq);
        }
      }
    }
    assert.ok(retainedSeqs.length > 50, '5x2MB rotation retains substantially more history than 2 files');
    for (let i = 1; i < retainedSeqs.length; i++) {
      assert.equal(retainedSeqs[i], retainedSeqs[i - 1]! + 1, 'retained sequence across .4 -> .1 -> current must stay strictly contiguous');
    }
    assert.equal(retainedSeqs[retainedSeqs.length - 1], batchCount - 1, 'newest entry must be retained');
  });

  it('throttles steady heartbeat writes (~90% fewer lines) while flushing on count changes, lag >= 100ms, or 60s elapsed', () => {
    const state = createHeartbeatLogState();
    const emitted: Array<{ nowMs: number; suppressedBeats: number; reason: string }> = [];

    // Simulate 12 beats at 5s intervals (60s) with identical counts and normal lag (<100ms).
    for (let i = 0; i < 12; i++) {
      const nowMs = 1_000_000 + i * 5_000;
      const d = shouldJournalHeartbeat(state, { nowMs, lagMs: 4, tabCount: 6, webContentsCount: 22 });
      if (d.emit) emitted.push({ nowMs, suppressedBeats: d.suppressedBeats, reason: 'initial-or-steady' });
    }
    assert.equal(emitted.length, 1, '12 identical beats inside 60s emit only the initial beat');
    assert.equal(state.suppressedBeats, 11);

    // Beat 13 at +60s flushes with suppressedBeats = 11.
    const d13 = shouldJournalHeartbeat(state, { nowMs: 1_060_000, lagMs: 5, tabCount: 6, webContentsCount: 22 });
    assert.deepEqual(d13, { emit: true, suppressedBeats: 11 });

    // Steady beat right after is suppressed again.
    assert.deepEqual(shouldJournalHeartbeat(state, { nowMs: 1_065_000, lagMs: 8, tabCount: 6, webContentsCount: 22 }), { emit: false, suppressedBeats: 1 });

    // Count change or high lag emits immediately and carries suppressedBeats.
    assert.deepEqual(shouldJournalHeartbeat(state, { nowMs: 1_070_000, lagMs: 3, tabCount: 7, webContentsCount: 22 }), { emit: true, suppressedBeats: 1 });
    assert.deepEqual(shouldJournalHeartbeat(state, { nowMs: 1_075_000, lagMs: 125, tabCount: 7, webContentsCount: 22 }), { emit: true, suppressedBeats: 0 });
  });

  after(async () => {
    await lifecycleLogDrained();
    try {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    } catch {}
  });
});
