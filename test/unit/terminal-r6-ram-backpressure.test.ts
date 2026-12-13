/**
 * Round 6: Terminal Daemon RAM Diet, In-Memory Transcript Compression,
 * Multi-Reason PTY Pause + Failsafe Auto-Resume, and V8 Young-Gen Cap.
 */
import { describe, it, before, beforeEach, after, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  TerminalManager,
  SessionRecord,
  MAX_PERSISTED_BYTES,
  RESTORED_TAIL_COMPRESS_THRESHOLD_BYTES,
  COLD_SESSION_COMPRESS_AFTER_MS,
  BACKPRESSURE_HIGH_WATERMARK_BYTES,
  BACKPRESSURE_LOW_WATERMARK_BYTES,
  PTY_PAUSE_FAILSAFE_TIMEOUT_MS,
  RESTORE_SEPARATOR,
  safeSliceTail,
} from '../../src/main/browser/terminal-manager';
import {
  DAEMON_MAX_SEMI_SPACE_SIZE_MB,
  DAEMON_SEMI_SPACE_FLAG,
  buildDaemonExecArgv,
  buildDaemonSpawnArgs,
} from '../../src/main/terminal-daemon/daemon-spawner';
import {
  PTY_WORKER_MAX_YOUNG_GEN_MB,
  PTY_WORKER_RESOURCE_LIMITS,
} from '../../src/main/browser/pty-worker-host';

class FakePty {
  public cols: number;
  public rows: number;
  public readonly pid = 0;
  public killed = false;
  public paused = false;
  public pauseCount = 0;
  public resumeCount = 0;
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: { exitCode: number; signal?: number }) => void> = [];

  constructor(_shell: string, options: Record<string, unknown>) {
    this.cols = typeof options.cols === 'number' ? options.cols : 120;
    this.rows = typeof options.rows === 'number' ? options.rows : 30;
  }

  onData(cb: (d: string) => void) {
    this.dataListeners.push(cb);
    return { dispose: () => { this.dataListeners = this.dataListeners.filter((f) => f !== cb); } };
  }

  onExit(cb: (e: { exitCode: number; signal?: number }) => void) {
    this.exitListeners.push(cb);
    return { dispose: () => { this.exitListeners = this.exitListeners.filter((f) => f !== cb); } };
  }

  write(): void {}
  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
  }
  pause(): void {
    this.paused = true;
    this.pauseCount++;
  }
  resume(): void {
    this.paused = false;
    this.resumeCount++;
  }
  kill(): void {
    this.killed = true;
  }
  emitData(chunk: string): void {
    for (const cb of [...this.dataListeners]) cb(chunk);
  }
  emitExit(code = 0): void {
    for (const cb of [...this.exitListeners]) cb({ exitCode: code });
  }
}

interface ManagerInternals {
  statePath: () => string;
  sessions: Map<string, SessionRecord>;
  sessionGenerations: Map<string, number>;
  persistedFragments: Map<string, unknown>;
  activeSessionId: string;
  isDisposed: boolean;
  persistTimer: NodeJS.Timeout | null;
}

function buildRealisticTerminalLog(targetBytes: number): string {
  const lines: string[] = [];
  let bytes = 0;
  let step = 0;
  const templates = [
    (i: number) => `\x1b[32m[10:15:${String(i % 60).padStart(2, '0')}] PASS\x1b[0m src/main/browser/terminal-manager.ts (${12 + (i % 80)}ms) ✓ kiểm tra bộ đệm #${i}\r\n`,
    (i: number) => `\x1b[36m[compile]\x1b[0m tsc --incremental file=src/renderer/pane-${i % 17}.js chunks=${i % 9} bytes=${1024 + (i % 512)}\r\n`,
    (i: number) => `\x1b[33m[daemon]\x1b[0m session=terminal-${(i % 12) + 1} seq=${i} state=running cwd=C:\\workspace\\demo-app\r\n`,
    (i: number) => `  at processTicksAndRejections (node:internal/process/task_queues:95:${1 + (i % 40)}) [worker-frame-${i}]\r\n`,
  ];
  while (bytes < targetBytes) {
    const line = templates[step % templates.length]!(step);
    lines.push(line);
    bytes += Buffer.byteLength(line, 'utf8');
    step++;
  }
  return lines.join('');
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('R6: Terminal Daemon RAM Diet, Compression, Multi-Reason Backpressure & V8 Young-Gen Cap', () => {
  let tm: TerminalManager;
  let internals: ManagerInternals;
  let scratchDir: string;
  let stateFile: string;
  let previousDataRoot: string | undefined;
  let originalSpawn: unknown;
  const spawnedPtys: FakePty[] = [];

  const latestPty = (): FakePty => {
    const p = spawnedPtys[spawnedPtys.length - 1];
    assert.ok(p, 'expected stubbed FakePty');
    return p;
  };

  const getRecord = (id: string): SessionRecord => {
    const s = internals.sessions.get(id);
    assert.ok(s, `session ${id} should exist`);
    return s;
  };

  before(() => {
    previousDataRoot = process.env.ANTIFAN_DATA_ROOT;
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-r6-ram-'));
    process.env.ANTIFAN_DATA_ROOT = scratchDir;
    stateFile = path.join(scratchDir, 'config', 'terminal-sessions.json');
    const ptyModule = require('node-pty') as { spawn: (shell: string, args: string[], options: Record<string, unknown>) => FakePty };
    originalSpawn = ptyModule.spawn;
    ptyModule.spawn = (shell: string, _args: string[], options: Record<string, unknown>) => {
      const stub = new FakePty(shell, options);
      spawnedPtys.push(stub);
      return stub;
    };
    tm = TerminalManager.getInstance();
    internals = tm as unknown as ManagerInternals;
    internals.statePath = () => stateFile;
  });

  beforeEach(() => {
    internals.sessions.clear();
    internals.sessionGenerations.clear();
    internals.persistedFragments.clear();
    internals.activeSessionId = '';
    internals.isDisposed = false;
    spawnedPtys.length = 0;
    tm.setPauseFailsafeTimeoutForTesting(PTY_PAUSE_FAILSAFE_TIMEOUT_MS);
  });

  afterEach(async () => {
    await tm.dispose();
    internals.statePath = () => stateFile;
  });

  after(() => {
    const ptyModule = require('node-pty') as { spawn: unknown };
    if (originalSpawn) ptyModule.spawn = originalSpawn;
    if (previousDataRoot === undefined) delete process.env.ANTIFAN_DATA_ROOT;
    else process.env.ANTIFAN_DATA_ROOT = previousDataRoot;
    try {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    } catch {}
  });

  it('parkRecord() caps sleeping transcript at MAX_PERSISTED_BYTES, compresses >=70%, drops persistedFragments & restores losslessly', () => {
    const id = tm.createSession('/workspace/demo-app');
    const pty = latestPty();

    // Feed ~2.4 MiB of realistic ANSI + UTF-8 terminal logs (well over 1 MiB MAX_PERSISTED_BYTES).
    const rawLog = buildRealisticTerminalLog(Math.floor(2.4 * 1024 * 1024));
    const chunkSize = 64 * 1024;
    for (let offset = 0; offset < rawLog.length; offset += chunkSize) {
      pty.emitData(rawLog.slice(offset, offset + chunkSize));
    }

    const expectedCappedTail = safeSliceTail(rawLog, MAX_PERSISTED_BYTES);
    const s = getRecord(id);
    assert.ok(s.bufferBytes > 2 * 1024 * 1024, 'live session holds >2 MiB before sleep');

    // Trigger persist while running so persistedFragments holds a cached entry.
    tm.persistSync();
    assert.ok(internals.persistedFragments.has(id), 'running session caches persistedFragment');

    // Materialize buffer once to verify parkRecord releases _materialized too.
    assert.ok(s.buffer.length > 0);
    assert.notEqual(s.materializedBuffer, null);

    // Park (sleep) the session.
    const sleepRes = tm.sleepSession(id);
    assert.deepEqual(sleepRes, { ok: true });

    // 1. Transcript capped strictly <= MAX_PERSISTED_BYTES (1 MiB)
    assert.ok(s.restoredTailByteLength > 0, 'restoredTailByteLength recorded');
    assert.ok(
      s.restoredTailByteLength <= MAX_PERSISTED_BYTES,
      `expected restoredTailByteLength <= ${MAX_PERSISTED_BYTES}, got ${s.restoredTailByteLength}`,
    );

    // 2. In-memory DEFLATE compression active with >= 70% RAM reduction
    assert.ok(Buffer.isBuffer(s.compressedRestoredTail), 'sleeping transcript must be stored as compressed Buffer');
    const compressedBytes = s.compressedRestoredTail.length;
    const reductionRatio = 1 - compressedBytes / s.restoredTailByteLength;
    assert.ok(
      reductionRatio >= 0.70,
      `expected >=70% RAM reduction on realistic terminal logs, got ${(reductionRatio * 100).toFixed(2)}% (${s.restoredTailByteLength} -> ${compressedBytes} bytes)`,
    );

    // 3. _materialized and stale persistedFragments released
    assert.equal(s.materializedBuffer, null, '_materialized must be released on sleep');
    assert.equal(s.bufferBytes, 0, 'live bufferBytes must be 0 while sleeping');
    assert.equal(internals.persistedFragments.has(id), false, 'parkRecord must evict stale persistedFragment');

    // Persist sleeping state to disk — sleeping compressed record must not re-pin a 1 MiB JSON Buffer in persistedFragments.
    tm.persistSync();
    assert.equal(internals.persistedFragments.has(id), false, 'persist must not pin uncompressed JSON fragment for compressed sleeping session');

    // 4. All reader APIs remain 100% transparent & lossless without keeping uncompressed string pinned.
    assert.equal(s.restoredTail, expectedCappedTail, 'restoredTail getter must inflate losslessly');
    assert.ok(Buffer.isBuffer(s.compressedRestoredTail), 'on-demand read must keep storage compressed');
    assert.equal(tm.getFullBuffer(id).buffer, expectedCappedTail + RESTORE_SEPARATOR, 'getFullBuffer must match losslessly');
    const unpaged = tm.listSessions(false).find((x) => x.id === id);
    assert.equal(unpaged?.buffer, expectedCappedTail + RESTORE_SEPARATOR, 'unpaged listSessions must match losslessly');
    const paged = tm.listSessions(true).find((x) => x.id === id);
    assert.ok(paged && paged.buffer.length > 0, 'paged listSessions must still return preview tail');
    assert.equal(tm.getStats().transcriptBytes, s.restoredTailByteLength, 'getStats reports logical transcript byte length');

    // 5. Wake restores 100% lossless transcript into live buffer and releases large _materialized copy.
    assert.equal(tm.wakeSession(id), true);
    const woken = getRecord(id);
    assert.equal(woken.state, 'running');
    assert.equal(woken.compressedRestoredTail, null);
    assert.equal(woken.materializedBuffer, null, 'large woken buffer should not pin duplicate UTF-16 _materialized');
    assert.equal(woken.readBufferTransient(), expectedCappedTail, 'wakeSession must restore transcript losslessly');
  });

  it('compresses cold/hidden sessions (>60s) above 32 KiB threshold and releases stale _materialized copies', () => {
    const firstId = tm.createSession('/workspace/demo-app');
    const firstPty = latestPty();
    firstPty.emitData('active session output\r\n'.repeat(100));

    const hiddenId = tm.createSession('/workspace/demo-app');
    const hidden = getRecord(hiddenId);
    const smallId = tm.createSession('/workspace/demo-app');
    const small = getRecord(smallId);

    // Ensure firstId is active; hiddenId & smallId are background/hidden.
    assert.equal(tm.switchSession(firstId), true);

    const largeTail = buildRealisticTerminalLog(96 * 1024); // 96 KiB > 32 KiB
    const smallTail = 'short log line\r\n'.repeat(200);     // ~3.2 KiB <= 32 KiB
    hidden.restoredTail = largeTail;
    small.restoredTail = smallTail;

    // Force _materialized population on firstId and hiddenId.
    const firstRec = getRecord(firstId);
    assert.ok(firstRec.buffer.length > 0);
    assert.notEqual(firstRec.materializedBuffer, null);
    hidden.appendData('hidden live output\r\n'.repeat(50));
    assert.ok(hidden.buffer.length > 0);
    assert.notEqual(hidden.materializedBuffer, null);

    // Switching away from firstId immediately releases its _materialized copy.
    assert.equal(tm.switchSession(smallId), true);
    assert.equal(firstRec.materializedBuffer, null, 'switching away should release previous active _materialized');

    // Before 60s cold window, hiddenId is not yet compressed by sweep.
    const now = Date.now();
    const early = tm.compressColdSessionTranscripts(now + 10_000, COLD_SESSION_COMPRESS_AFTER_MS);
    assert.equal(early.compressedSessions, 0);
    assert.equal(hidden.compressedRestoredTail, null);

    // Past 60s cold window: hiddenId (>32 KiB) is compressed, smallId (<=32 KiB) stays uncompressed,
    // and stale _materialized on hiddenId is released.
    const afterCold = tm.compressColdSessionTranscripts(now + COLD_SESSION_COMPRESS_AFTER_MS + 5_000, COLD_SESSION_COMPRESS_AFTER_MS);
    assert.equal(afterCold.compressedSessions, 1);
    assert.ok(afterCold.releasedMaterialized >= 1);
    assert.ok(Buffer.isBuffer(hidden.compressedRestoredTail), 'cold hidden session >32 KiB must compress');
    assert.ok(hidden.restoredTailByteLength > RESTORED_TAIL_COMPRESS_THRESHOLD_BYTES);
    assert.equal(hidden.restoredTail, largeTail, 'cold compressed session inflates losslessly');
    assert.equal(hidden.materializedBuffer, null, 'stale _materialized released by cold sweep');
    assert.equal(small.compressedRestoredTail, null, 'session <=32 KiB must remain uncompressed');
    assert.equal(small.restoredTail, smallTail);
  });

  it('tracks independent multi-reason PTY pause (queue + ws + handover) without clobbering', () => {
    const id = tm.createSession('/workspace/demo-app');
    const pty = latestPty();
    const frames: Array<{ sessionId: string; seq: number; data: string }> = [];
    tm.on('data', (f: { sessionId: string; seq: number; data: string }) => frames.push(f));

    // Register subscriber and exceed queue high watermark.
    tm.recordSubscriberAck({ rendererInstanceId: 'r1', sessionId: id, generation: 1, seq: 0, role: 'DOCK' });
    for (let i = 0; i < 300; i++) pty.emitData('a'.repeat(1024));

    const s = getRecord(id);
    assert.equal(s.pauseReasons.has('queue'), true);
    assert.equal(s.pausedForBackpressure, true);
    assert.equal(pty.paused, true);
    assert.equal(pty.pauseCount, 1, 'PTY paused once on transition 0 -> 1');

    // Add independent 'ws' reason while 'queue' is already active.
    tm.setStreamBackpressure(id, true);
    assert.equal(s.pauseReasons.has('ws'), true);
    assert.equal(s.pauseReasons.size, 2);
    assert.equal(pty.pauseCount, 1, 'adding a second pause reason must not call pty.pause() twice');

    // Repeated 'ws' active calls are idempotent.
    tm.setStreamBackpressure(id, true);
    assert.equal(pty.pauseCount, 1);

    // Ack enough chunks to drain 'queue' below low watermark.
    const lastEmittedSeq = frames.at(-1)?.seq ?? 0;
    const targetUnacked = BACKPRESSURE_LOW_WATERMARK_BYTES - 1024;
    const ackedSeq = lastEmittedSeq - Math.ceil(targetUnacked / 1024);
    tm.recordSubscriberAck({ rendererInstanceId: 'r1', sessionId: id, generation: 1, seq: ackedSeq, role: 'DOCK' });

    assert.equal(s.pauseReasons.has('queue'), false, 'queue reason cleared after drain');
    assert.equal(s.pauseReasons.has('ws'), true, 'ws reason must survive queue drain');
    assert.equal(s.pausedForBackpressure, true, 'session stays paused while ws reason remains');
    assert.equal(pty.paused, true, 'PTY must NOT resume while ws reason is still active');
    assert.equal(pty.resumeCount, 0);

    // Also add 'handover', clear 'ws', verify still paused until 'handover' clears.
    tm.setPauseReason(id, 'handover', true);
    tm.setStreamBackpressure(id, false);
    assert.equal(s.pauseReasons.has('ws'), false);
    assert.equal(s.pauseReasons.has('handover'), true);
    assert.equal(pty.paused, true);
    assert.equal(pty.resumeCount, 0);

    tm.setPauseReason(id, 'handover', false);
    assert.equal(s.pauseReasons.size, 0);
    assert.equal(s.pausedForBackpressure, false);
    assert.equal(pty.paused, false);
    assert.equal(pty.resumeCount, 1, 'PTY resumes once all reasons clear');
  });

  it('failsafe auto-resume unlocks wedged ws and queue pauses after timeout and cleans up on close', async () => {
    tm.setPauseFailsafeTimeoutForTesting(50);

    // Case 1: 'ws' failsafe auto-resume even if caller keeps re-asserting active=true.
    const wsId = tm.createSession('/workspace/demo-app');
    const wsPty = latestPty();
    const wsRec = getRecord(wsId);

    tm.setStreamBackpressure(wsId, true);
    assert.equal(wsPty.paused, true);
    assert.equal(wsRec.pauseReasons.has('ws'), true);
    assert.equal(wsRec.pauseFailsafeTimers.has('ws'), true);

    await delay(25);
    // Repeated active=true must not postpone the original failsafe deadline forever.
    tm.setStreamBackpressure(wsId, true);
    await delay(60);

    assert.equal(wsRec.pauseReasons.has('ws'), false, 'ws pause reason must auto-clear after failsafe timeout');
    assert.equal(wsRec.pauseFailsafeTimers.size, 0, 'failsafe timer cleaned up');
    assert.equal(wsPty.paused, false, 'PTY auto-resumed after ws failsafe');
    assert.equal(wsPty.resumeCount, 1);

    // Case 2: 'queue' failsafe auto-resume when subscriber hangs and never acks.
    const qId = tm.createSession('/workspace/demo-app');
    const qPty = latestPty();
    const qRec = getRecord(qId);
    const frames: Array<{ sessionId: string; seq: number }> = [];
    tm.on('data', (f: { sessionId: string; seq: number }) => {
      if (f.sessionId === qId) frames.push(f);
    });

    tm.recordSubscriberAck({ rendererInstanceId: 'hung-r', sessionId: qId, generation: 1, seq: 0, role: 'DOCK' });
    const countOverWatermark = Math.ceil(BACKPRESSURE_HIGH_WATERMARK_BYTES / 1024) + 20;
    for (let i = 0; i < countOverWatermark; i++) qPty.emitData('q'.repeat(1024));

    assert.equal(qRec.pauseReasons.has('queue'), true);
    assert.equal(qPty.paused, true);
    assert.ok(qRec.pendingEmitQueue.length > 0);

    await delay(90);

    assert.equal(qRec.pauseReasons.has('queue'), false, 'queue pause reason must auto-clear after failsafe timeout');
    assert.equal(qPty.paused, false, 'PTY auto-resumed after queue failsafe');
    assert.equal(qRec.pendingEmitQueue.length, 0, 'queued chunks drained on failsafe recovery');
    assert.equal(frames.length, countOverWatermark, 'all chunks delivered after failsafe recovery');

    // Case 3: Closing a paused session clears failsafe timers immediately.
    const closeId = tm.createSession('/workspace/demo-app');
    const closeRec = getRecord(closeId);
    tm.setStreamBackpressure(closeId, true);
    assert.equal(closeRec.pauseFailsafeTimers.size, 1);
    await tm.closeSession(closeId);
    assert.equal(closeRec.pauseFailsafeTimers.size, 0, 'closing session must clear all failsafe timers');
  });

  it('daemon-spawner injects --max-semi-space-size=8 once and pty-worker sets maxYoungGenerationSizeMb=8', () => {
    assert.equal(DAEMON_MAX_SEMI_SPACE_SIZE_MB, 8);
    assert.equal(DAEMON_SEMI_SPACE_FLAG, '--max-semi-space-size=8');

    // Default injects flag once.
    assert.deepEqual(buildDaemonExecArgv([], undefined), ['--max-semi-space-size=8']);
    assert.deepEqual(buildDaemonExecArgv(['--enable-source-maps'], ''), [
      '--enable-source-maps',
      '--max-semi-space-size=8',
    ]);

    // Does not duplicate if already in execArgv (= form or space-separated form).
    assert.deepEqual(buildDaemonExecArgv(['--max-semi-space-size=16'], undefined), ['--max-semi-space-size=16']);
    assert.deepEqual(buildDaemonExecArgv(['--max-semi-space-size', '16'], undefined), ['--max-semi-space-size', '16']);

    // Does not duplicate if already in NODE_OPTIONS.
    assert.deepEqual(buildDaemonExecArgv([], '--max-semi-space-size=16'), []);
    assert.deepEqual(buildDaemonExecArgv([], '--trace-warnings --max-semi-space-size 12'), []);

    // Spawn args place execArgv BEFORE script entry.
    const args = buildDaemonSpawnArgs('C:\\daemon\\entry.js', 'hs.json', 'd.log', 'C:\\workspace', { nodeOptions: '' });
    assert.equal(args[0], '--max-semi-space-size=8');
    assert.equal(args[1], 'C:\\daemon\\entry.js');
    assert.equal(args.filter((a) => a.startsWith('--max-semi-space-size')).length, 1);

    const argsWithExisting = buildDaemonSpawnArgs('C:\\daemon\\entry.js', 'hs.json', 'd.log', 'C:\\workspace', {
      nodeOptions: '--max-semi-space-size=16',
    });
    assert.equal(argsWithExisting[0], 'C:\\daemon\\entry.js');
    assert.equal(argsWithExisting.filter((a) => a.startsWith('--max-semi-space-size')).length, 0);

    // Worker thread resourceLimits caps young generation at 8 MiB without capping old generation.
    assert.equal(PTY_WORKER_MAX_YOUNG_GEN_MB, 8);
    assert.equal(PTY_WORKER_RESOURCE_LIMITS.maxYoungGenerationSizeMb, 8);
    assert.equal('maxOldGenerationSizeMb' in PTY_WORKER_RESOURCE_LIMITS, false);
  });
});
