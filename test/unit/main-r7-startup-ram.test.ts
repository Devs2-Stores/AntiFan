import { describe, it, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { installElectronStub } from '../support/electron-stub';

installElectronStub();

const SCRATCH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-r7-startup-ram-'));
const PREV_CONFIG_DIR = process.env.ANTIFAN_CONFIG_DIR;
const PREV_DATA_ROOT = process.env.ANTIFAN_DATA_ROOT;
const PREV_USER_DATA = process.env.ANTIFAN_USER_DATA;
const PREV_USER_DATA_DIR = process.env.ANTIFAN_USER_DATA_DIR;

process.env.ANTIFAN_CONFIG_DIR = path.join(SCRATCH_DIR, 'config');
process.env.ANTIFAN_DATA_ROOT = SCRATCH_DIR;
process.env.ANTIFAN_USER_DATA = path.join(SCRATCH_DIR, 'user-data');
delete process.env.ANTIFAN_USER_DATA_DIR;
fs.mkdirSync(process.env.ANTIFAN_USER_DATA, { recursive: true });

const recordedSwitches: Array<{ name: string; value: string | undefined }> = [];
const electronStub = require('electron') as {
  app: {
    commandLine: {
      appendSwitch: (theSwitch: string, value?: string) => void;
    };
  };
};
const originalAppendSwitch = electronStub.app.commandLine.appendSwitch;
electronStub.app.commandLine.appendSwitch = (theSwitch: string, value?: string) => {
  recordedSwitches.push({ name: theSwitch, value });
  originalAppendSwitch(theSwitch, value);
};

import {
  enablePortableCompileCache,
  isCompileCacheTestRuntime,
  resolvePortableCompileCacheDir,
} from '../../src/main/bootstrap/enable-compile-cache';
import { rendererProcessLimit } from '../../src/main/config/storage-locations';
import { ArtifactStore } from '../../src/main/tools/artifact-store';
import { ControlPlaneRuntime } from '../../src/main/control-plane/control-plane-runtime';
import { makeControlPlaneId } from '../../src/shared/control-plane-contracts';
import {
  HangWatchdog,
  StallDetector,
  type HangIncident,
  type SystemSleepGap,
} from '../../src/main/diagnostics/hang-watchdog';

const {
  CHROMIUM_ENABLE_FEATURES,
  LIFECYCLE_HEARTBEAT_IDLE_MS,
  LIFECYCLE_HEARTBEAT_MS,
  appendChromiumEnableFeatures,
  createLifecycleHeartbeatController,
} = require('../../src/main/index') as typeof import('../../src/main/index');

after(() => {
  electronStub.app.commandLine.appendSwitch = originalAppendSwitch;
  if (PREV_CONFIG_DIR === undefined) delete process.env.ANTIFAN_CONFIG_DIR;
  else process.env.ANTIFAN_CONFIG_DIR = PREV_CONFIG_DIR;
  if (PREV_DATA_ROOT === undefined) delete process.env.ANTIFAN_DATA_ROOT;
  else process.env.ANTIFAN_DATA_ROOT = PREV_DATA_ROOT;
  if (PREV_USER_DATA === undefined) delete process.env.ANTIFAN_USER_DATA;
  else process.env.ANTIFAN_USER_DATA = PREV_USER_DATA;
  if (PREV_USER_DATA_DIR === undefined) delete process.env.ANTIFAN_USER_DATA_DIR;
  else process.env.ANTIFAN_USER_DATA_DIR = PREV_USER_DATA_DIR;
  try {
    fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
  } catch {}
});

function findRepoRoot(): string {
  const candidates = [
    process.cwd(),
    path.resolve(__dirname, '../..'),
    path.resolve(__dirname, '../../..'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'src', 'main', 'index.ts'))) return dir;
  }
  return process.cwd();
}

describe('R7 #1: Portable V8 Compile Cache & EarlyEstablishGpuChannel', () => {
  it('imports enable-compile-cache as the very first import in src/main/index.ts', () => {
    const indexPath = path.join(findRepoRoot(), 'src', 'main', 'index.ts');
    const source = fs.readFileSync(indexPath, 'utf8');
    const importLines = source
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('import '));
    assert.strictEqual(
      importLines[0],
      "import './bootstrap/enable-compile-cache';",
      'compile-cache bootstrap must execute before every heavy runtime import',
    );
  });

  it('skips enabling compile cache under test runtimes and honors NODE_DISABLE_COMPILE_CACHE', () => {
    assert.strictEqual(isCompileCacheTestRuntime({ NODE_TEST_CONTEXT: 'child' }, []), true);
    assert.strictEqual(isCompileCacheTestRuntime({}, ['node', '--test']), true);
    assert.strictEqual(isCompileCacheTestRuntime({ ANTIFAN_TEST_MODE: '1' }, []), true);
    assert.strictEqual(isCompileCacheTestRuntime({}, ['electron', '.']), false);

    let called = false;
    const skipped = enablePortableCompileCache({
      env: { NODE_TEST_CONTEXT: 'child' },
      argv: ['node'],
      enableFn: () => {
        called = true;
        return undefined;
      },
    });
    assert.strictEqual(skipped.enabled, false);
    assert.strictEqual(skipped.skipped, true);
    assert.strictEqual(called, false);
  });

  it('enables portable compile cache with { directory, portable: true } and falls back safely', () => {
    const calls: unknown[] = [];
    const customDir = path.join(SCRATCH_DIR, 'v8-cache');
    const res = enablePortableCompileCache({
      env: {},
      argv: ['electron', '.'],
      directory: customDir,
      enableFn: (opts) => {
        calls.push(opts);
        return { status: 1, directory: customDir };
      },
    });
    assert.strictEqual(res.enabled, true);
    assert.strictEqual(res.directory, customDir);
    assert.deepStrictEqual(calls, [{ directory: customDir, portable: true }]);

    // Fallback when an older runtime only accepts a string directory.
    const fallbackCalls: unknown[] = [];
    const fallbackRes = enablePortableCompileCache({
      env: {},
      argv: ['electron', '.'],
      directory: customDir,
      enableFn: (opts) => {
        fallbackCalls.push(opts);
        if (typeof opts === 'object') throw new TypeError('string expected');
        return { status: 1, directory: customDir };
      },
    });
    assert.strictEqual(fallbackRes.enabled, true);
    assert.deepStrictEqual(fallbackCalls, [{ directory: customDir, portable: true }, customDir]);

    // Explicit env override resolution.
    assert.strictEqual(resolvePortableCompileCacheDir({ NODE_COMPILE_CACHE: 'E:\\custom\\cache' }), 'E:\\custom\\cache');
    assert.strictEqual(
      resolvePortableCompileCacheDir({ ANTIFAN_DATA_ROOT: SCRATCH_DIR }),
      path.join(path.resolve(SCRATCH_DIR), 'Profile-cache', 'node-compile-cache'),
    );
  });

  it('registers EarlyEstablishGpuChannel and EstablishGpuChannelAsync in enable-features without duplicates', () => {
    assert.ok(CHROMIUM_ENABLE_FEATURES.includes('EarlyEstablishGpuChannel'));
    assert.ok(CHROMIUM_ENABLE_FEATURES.includes('EstablishGpuChannelAsync'));

    const enableCalls = recordedSwitches.filter((s) => s.name === 'enable-features');
    assert.strictEqual(enableCalls.length, 1, 'enable-features must be appended once at boot');
    const features = (enableCalls[0]?.value ?? '').split(',').filter(Boolean);
    assert.strictEqual(new Set(features).size, features.length, 'enable-features must not contain duplicates');
    assert.ok(features.includes('EarlyEstablishGpuChannel'));
    assert.ok(features.includes('EstablishGpuChannelAsync'));
    assert.ok(features.includes('AsyncImageDecoding'));

    const calls: Array<{ name: string; value: string | undefined }> = [];
    const fakeCmd = {
      getSwitchValue: (name: string) =>
        name === 'enable-features' ? 'CustomFlag, EarlyEstablishGpuChannel, ' : '',
      appendSwitch: (name: string, value?: string) => calls.push({ name, value }),
    };
    const merged = appendChromiumEnableFeatures(fakeCmd, [
      'EarlyEstablishGpuChannel',
      'EstablishGpuChannelAsync',
    ]);
    assert.strictEqual(merged, 'CustomFlag,EarlyEstablishGpuChannel,EstablishGpuChannelAsync');
    assert.deepStrictEqual(calls, [{ name: 'enable-features', value: merged }]);
  });
});

describe('R7 #2: RAM-aware rendererProcessLimit()', () => {
  const GIB = 1024 ** 3;

  it('caps renderers based on total physical RAM while preserving the floor of 4', () => {
    // <= 8.5 GiB -> cap 4 regardless of core count
    assert.strictEqual(rendererProcessLimit(4 * GIB, 2), 4);
    assert.strictEqual(rendererProcessLimit(8 * GIB, 16), 4);
    assert.strictEqual(rendererProcessLimit(8.5 * GIB, 12), 4);

    // <= 16.5 GiB -> cap 6 (bounded by cores, floor 4)
    assert.strictEqual(rendererProcessLimit(16 * GIB, 4), 4);
    assert.strictEqual(rendererProcessLimit(16 * GIB, 8), 6);
    assert.strictEqual(rendererProcessLimit(16 * GIB, 16), 6);
    assert.strictEqual(rendererProcessLimit(16.5 * GIB, 12), 6);

    // <= 32.5 GiB -> cap 10
    assert.strictEqual(rendererProcessLimit(32 * GIB, 8), 8);
    assert.strictEqual(rendererProcessLimit(32 * GIB, 12), 10);
    assert.strictEqual(rendererProcessLimit(32 * GIB, 16), 10);

    // > 32.5 GiB -> Math.min(cores, 16)
    assert.strictEqual(rendererProcessLimit(64 * GIB, 12), 12);
    assert.strictEqual(rendererProcessLimit(64 * GIB, 24), 16);
    assert.strictEqual(rendererProcessLimit(64 * GIB, 4), 4);
  });
});

describe('R7 #3: Idle-throttled lifecycleHeartbeat', () => {
  it('relaxes from 5s to 30s when idle and restores 5s immediately on window focus/show without fake lag', () => {
    let nowMs = 1_000;
    let idle = false;
    const beats: Array<{ nowMs: number; lagMs: number; intervalMs: number; idle: boolean }> = [];
    interface PendingTimer {
      id: number;
      delayMs: number;
      cb: () => void;
      cleared: boolean;
    }
    const timerState: { pending: PendingTimer | null } = { pending: null };
    let nextId = 1;
    let clearCount = 0;

    const controller = createLifecycleHeartbeatController({
      activeIntervalMs: LIFECYCLE_HEARTBEAT_MS,
      idleIntervalMs: LIFECYCLE_HEARTBEAT_IDLE_MS,
      isIdle: () => idle,
      now: () => nowMs,
      onBeat: (meta) => beats.push(meta),
      setTimeoutFn: (cb, ms) => {
        const entry: PendingTimer = { id: nextId++, delayMs: ms, cb, cleared: false };
        timerState.pending = entry;
        return {
          ...entry,
          unref: () => undefined,
        } as unknown as NodeJS.Timeout;
      },
      clearTimeoutFn: (handle) => {
        const h = handle as unknown as { id: number };
        if (timerState.pending && timerState.pending.id === h.id) {
          timerState.pending.cleared = true;
          timerState.pending = null;
        }
        clearCount += 1;
      },
    });

    controller.start();
    assert.strictEqual(beats.length, 1);
    assert.strictEqual(controller.currentIntervalMs(), 5_000);
    assert.strictEqual(timerState.pending?.delayMs, 5_000);

    // All windows become hidden/minimized with no active lease -> switches to 30s.
    idle = true;
    nowMs += 5_000;
    timerState.pending!.cb();
    assert.strictEqual(beats.length, 2);
    assert.strictEqual(beats[1]!.lagMs, 0);
    assert.strictEqual(controller.currentIntervalMs(), 30_000);
    assert.strictEqual(timerState.pending?.delayMs, 30_000);

    // Idle beat arrives on time after 30s -> lagMs must be 0 (not 25,000!).
    nowMs += 30_000;
    timerState.pending!.cb();
    assert.strictEqual(beats.length, 3);
    assert.strictEqual(beats[2]!.lagMs, 0);
    assert.strictEqual(timerState.pending?.delayMs, 30_000);

    // User focuses a window 7s into the 30s idle wait -> immediately reschedules back to 5s.
    idle = false;
    nowMs += 7_000;
    const prevClears = clearCount;
    controller.notifyWindowActive();
    assert.strictEqual(clearCount, prevClears + 1, 'pending 30s timer must be cancelled');
    assert.strictEqual(controller.currentIntervalMs(), 5_000);
    assert.strictEqual(timerState.pending?.delayMs, 5_000);

    // Active beat fires 5s after wake -> lagMs is 0 and stays at 5s.
    nowMs += 5_000;
    timerState.pending!.cb();
    assert.strictEqual(beats.length, 4);
    assert.strictEqual(beats[3]!.lagMs, 0);
    assert.strictEqual(controller.currentIntervalMs(), 5_000);

    controller.stop();
    assert.strictEqual(timerState.pending, null);
  });
});

describe('R7 #4: Deferred ArtifactStore rehydration & fail-safe access', () => {
  it('defers disk rehydration in constructor when deferRehydrate=true and rehydrates on ensureRehydrated() or first access', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-r7-artifact-defer-'));
    const artifactsDir = path.join(dataRoot, 'artifacts');
    try {
      // Seed one artifact on disk.
      const seeder = new ArtifactStore({ root: artifactsDir });
      const seeded = seeder.stage({
        kind: 'screenshot',
        mime: 'text/plain',
        data: 'hello-r7-artifact',
        runId: 'run-seed-1',
        attemptId: 'att-1',
        projectId: 'proj-1',
        workspaceId: 'ws-1',
      });
      seeder.dispose();

      // 1. Direct deferred ArtifactStore does NOT rehydrate in constructor.
      const deferred = new ArtifactStore({ root: artifactsDir, deferRehydrate: true });
      assert.strictEqual(deferred.isRehydrated(), false, 'constructor must not scan disk synchronously');

      // Calling get() before explicit ensureRehydrated() transparently rehydrates (fail-safe).
      const found = deferred.get(seeded.id);
      assert.strictEqual(deferred.isRehydrated(), true);
      assert.ok(found, 'fail-safe get() must find on-disk artifact even before initialize()');
      assert.strictEqual(deferred.readTextById(seeded.id).text, 'hello-r7-artifact');
      deferred.dispose();

      // 2. Staging onto an unrehydrated store preserves existing run artifacts.
      const deferredWriter = new ArtifactStore({ root: artifactsDir, deferRehydrate: true });
      assert.strictEqual(deferredWriter.isRehydrated(), false);
      const second = deferredWriter.stage({
        kind: 'screenshot',
        mime: 'text/plain',
        data: 'second-artifact',
        runId: 'run-seed-1',
        attemptId: 'att-2',
        projectId: 'proj-1',
        workspaceId: 'ws-1',
      });
      assert.strictEqual(deferredWriter.isRehydrated(), true);
      assert.ok(deferredWriter.get(seeded.id), 'existing artifact must not be lost when staging first');
      assert.ok(deferredWriter.get(second.id));
      deferredWriter.dispose();

      // 3. ControlPlaneRuntime defers rehydration in constructor and runs it inside initialize().
      const cp = new ControlPlaneRuntime({
        projectId: makeControlPlaneId('project'),
        workspaceId: makeControlPlaneId('workspace'),
        dataRoot,
      });
      assert.strictEqual(cp.artifacts.isRehydrated(), false, 'ControlPlaneRuntime ctor must defer artifact rehydration');
      await cp.initialize();
      assert.strictEqual(cp.artifacts.isRehydrated(), true, 'ControlPlaneRuntime.initialize() must trigger ensureRehydrated()');
      assert.ok(cp.artifacts.get(seeded.id));
      assert.ok(cp.artifacts.get(second.id));
      cp.artifacts.dispose();
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});

describe('R7 #5: Sleep-aware HangWatchdog & powerMonitor wiring', () => {
  it('suppresses false-positive hang incidents across suspend/resume and grace window while catching real hangs afterwards', () => {
    let nowMs = 0;
    const incidents: HangIncident[] = [];
    const sleepGaps: SystemSleepGap[] = [];
    const timer: { fire: (() => void) | null } = { fire: null };

    const watchdog = new HangWatchdog({
      intervalMs: 1_000,
      thresholdMs: 3_000,
      resumeGraceMs: 5_000,
      now: () => nowMs,
      onIncident: (inc) => incidents.push(inc),
      onSleepGap: (gap) => sleepGaps.push(gap),
      setIntervalFn: (cb) => {
        timer.fire = cb;
        return { unref: () => undefined } as unknown as NodeJS.Timeout;
      },
      clearIntervalFn: () => {
        timer.fire = null;
      },
    });
    watchdog.start();

    // Normal ticks
    nowMs = 1_000; timer.fire!();
    nowMs = 2_000; timer.fire!();
    assert.strictEqual(incidents.length, 0);

    // Case A: suspend -> 1 hour sleep -> timer fires BEFORE powerMonitor 'resume'
    nowMs = 2_500;
    watchdog.notifySystemSuspend();
    nowMs = 3_602_500;
    timer.fire!();
    assert.strictEqual(incidents.length, 0, 'sleep gap before resume must not emit a hang incident');
    assert.strictEqual(watchdog.sleepGaps, 1);
    assert.strictEqual(sleepGaps[0]?.reason, 'suspended');

    // powerMonitor 'resume' arrives 50ms later -> opens 5s grace window until 3_607_550
    nowMs = 3_602_550;
    watchdog.notifySystemResume();

    // Wake-up stall of 4s inside grace window -> suppressed
    nowMs = 3_606_550;
    timer.fire!();
    assert.strictEqual(incidents.length, 0, 'stall within post-resume grace window must be suppressed');

    // Normal tick after grace expires
    nowMs = 3_608_000;
    timer.fire!();
    assert.strictEqual(incidents.length, 0);

    // Real 6s main-thread hang after recovery -> MUST be detected!
    nowMs = 3_614_000;
    timer.fire!();
    assert.strictEqual(incidents.length, 1, 'real main-thread hang after wake recovery must be recorded');
    assert.strictEqual(incidents[0]!.stalledMs, 5_000);

    // Case B: suspend -> sleep -> 'resume' fires FIRST -> first tick arrives 6s later (exceeding 5s grace & > 3x interval)
    nowMs = 3_615_000;
    watchdog.notifySystemSuspend();
    nowMs = 4_615_000;
    watchdog.notifySystemResume();
    nowMs = 4_621_000;
    timer.fire!();
    assert.strictEqual(incidents.length, 1, 'first post-sleep tick > 3x interval must be treated as post-sleep gap');
    assert.strictEqual(sleepGaps.at(-1)?.reason, 'post-sleep-gap');

    // Subsequent real hang MUST still be caught
    nowMs = 4_627_000;
    timer.fire!();
    assert.strictEqual(incidents.length, 2);

    watchdog.stop();
  });

  it('StallDetector handles resume without prior suspend (Modern Standby)', () => {
    const detector = new StallDetector({ thresholdMs: 3_000, resumeGraceMs: 4_000, startAt: 0 });
    detector.notifySystemResume(100_000);
    assert.strictEqual(detector.isInResumeGrace(103_999), true);
    assert.strictEqual(detector.note(1_000, 103_900), null);
    assert.strictEqual(detector.note(1_000, 104_900), null);
    // Real hang afterwards
    const inc = detector.note(1_000, 110_000);
    assert.ok(inc);
    assert.strictEqual(inc.stalledMs, 4_100);
  });

  it('wires powerMonitor suspend/resume to mainHangWatchdog in src/main/index.ts', () => {
    const indexPath = path.join(findRepoRoot(), 'src', 'main', 'index.ts');
    const source = fs.readFileSync(indexPath, 'utf8');
    assert.ok(source.includes("powerMonitor.on('suspend'"), 'src/main/index.ts must hook powerMonitor suspend');
    assert.ok(source.includes('mainHangWatchdog?.notifySystemSuspend()'));
    assert.ok(source.includes('mainHangWatchdog?.notifySystemResume()'));
  });
});
