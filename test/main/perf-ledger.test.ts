import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  BeatLagWindow,
  PERF_LEDGER_RETENTION_DAYS,
  PerfLedger,
  classifyChromeRendererUrl,
  computeMachineCpuPct,
  computePercentile,
  extractRendererAndGpuPerf,
  formatPerfDateStamp,
  getPerfLedgerDir,
  parsePerfLedgerDateStamp,
  perfLedgerFilePath,
  pruneOldPerfLedgerFiles,
  readCpuTotals,
  type PerfLedgerRecord,
} from '../../src/main/diagnostics/perf-ledger';

function makeRecord(overrides: Partial<PerfLedgerRecord> = {}): PerfLedgerRecord {
  const ts = overrides.ts ?? new Date(2026, 11, 2, 10, 15, 0).getTime();
  return {
    iso: new Date(ts).toISOString(),
    ts,
    pid: 1234,
    machineCpuPct: 42.5,
    cpuCores: 8,
    freeRamMB: 2048,
    totalRamMB: 16384,
    terminalSessions: 6,
    terminalSessionsTotal: 8,
    leaderWorkers: 4,
    activeRuns: 3,
    webContentsCount: 42,
    tabCount: 18,
    gpuCpuPct: 88.4,
    gpuPrivateMB: 1450,
    standaloneCpuPct: 12.2,
    toolbarCpuPct: 12.2,
    chromeSharedProcess: true,
    beatLagP95Ms: 18,
    beatLagMaxMs: 25,
    beatLagSamples: 12,
    ...overrides,
  };
}

function findRepoMainIndexTs(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i += 1) {
    const candidate = path.join(dir, 'src', 'main', 'index.ts');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(process.cwd(), 'src', 'main', 'index.ts');
}

describe('perf-ledger', () => {
  const tempDirs: string[] = [];
  const makeTempDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-perf-ledger-'));
    tempDirs.push(dir);
    return dir;
  };

  after(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('JSONL writing and daily files without size rotation', () => {
    it('appends FIFO records with all required fields into perf-YYYYMMDD.jsonl', async () => {
      const dir = path.join(makeTempDir(), 'nested', 'perf');
      const ledger = new PerfLedger({ dir });
      const ts1 = new Date(2026, 11, 2, 14, 0, 0).getTime();
      const ts2 = new Date(2026, 11, 2, 14, 1, 0).getTime();

      await ledger.append(makeRecord({ ts: ts1, freeRamMB: 1900, leaderWorkers: 3 }));
      await ledger.append(makeRecord({ ts: ts2, freeRamMB: 1750, leaderWorkers: 5 }));
      await ledger.flush();

      const filePath = perfLedgerFilePath(dir, ts1);
      assert.equal(path.basename(filePath), 'perf-20261202.jsonl');
      assert.ok(fs.existsSync(filePath), 'daily ledger file must be created lazily');

      const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
      assert.equal(lines.length, 2);
      const first = JSON.parse(lines[0] ?? '{}') as PerfLedgerRecord;
      const second = JSON.parse(lines[1] ?? '{}') as PerfLedgerRecord;

      assert.equal(first.ts, ts1);
      assert.equal(first.freeRamMB, 1900);
      assert.equal(first.leaderWorkers, 3);
      assert.equal(second.ts, ts2);
      assert.equal(second.freeRamMB, 1750);
      assert.equal(second.leaderWorkers, 5);
      assert.equal(second.machineCpuPct, 42.5);
      assert.equal(second.terminalSessions, 6);
      assert.equal(second.webContentsCount, 42);
      assert.equal(second.tabCount, 18);
      assert.equal(second.gpuCpuPct, 88.4);
      assert.equal(second.gpuPrivateMB, 1450);
      assert.equal(second.standaloneCpuPct, 12.2);
      assert.equal(second.toolbarCpuPct, 12.2);
      assert.equal(second.beatLagP95Ms, 18);
    });

    it('splits files across local midnight into separate perf-YYYYMMDD.jsonl files', async () => {
      const dir = makeTempDir();
      const ledger = new PerfLedger({ dir });
      const beforeMidnight = new Date(2026, 11, 2, 23, 59, 0).getTime();
      const afterMidnight = new Date(2026, 11, 3, 0, 0, 0).getTime();

      await ledger.append(makeRecord({ ts: beforeMidnight, leaderWorkers: 2 }));
      await ledger.append(makeRecord({ ts: afterMidnight, leaderWorkers: 4 }));

      const day1 = path.join(dir, 'perf-20261202.jsonl');
      const day2 = path.join(dir, 'perf-20261203.jsonl');
      assert.ok(fs.existsSync(day1), 'day 1 file must exist');
      assert.ok(fs.existsSync(day2), 'day 2 file must exist');

      const day1Rows = fs.readFileSync(day1, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as PerfLedgerRecord);
      const day2Rows = fs.readFileSync(day2, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as PerfLedgerRecord);
      assert.equal(day1Rows.length, 1);
      assert.equal(day2Rows.length, 1);
      assert.equal(day1Rows[0]?.leaderWorkers, 2);
      assert.equal(day2Rows[0]?.leaderWorkers, 4);
    });

    it('never size-rotates a daily file when payload exceeds 2 MB', async () => {
      const dir = makeTempDir();
      const ledger = new PerfLedger({ dir });
      const baseTs = new Date(2026, 11, 2, 9, 0, 0).getTime();
      const largeRole = 'tab:heavy-'.padEnd(42 * 1024, 'x');
      const totalRecords = 55;

      for (let i = 0; i < totalRecords; i += 1) {
        void ledger.append(makeRecord({
          ts: baseTs + i * 60_000,
          beatLagSamples: i,
          hot: [{ pid: 9000 + i, type: 'Tab', cpuPct: 65, privateMB: 900, role: largeRole }],
        }));
      }
      await ledger.flush();

      const entries = fs.readdirSync(dir);
      assert.deepEqual(entries, ['perf-20261202.jsonl'], 'must keep a single daily file with no .1 rotation');

      const filePath = path.join(dir, 'perf-20261202.jsonl');
      const stat = fs.statSync(filePath);
      assert.ok(stat.size > 2 * 1024 * 1024, 'single daily file must exceed 2 MB without rotating');

      const parsed = fs.readFileSync(filePath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as PerfLedgerRecord);
      assert.equal(parsed.length, totalRecords);
      for (let i = 0; i < totalRecords; i += 1) {
        assert.equal(parsed[i]?.beatLagSamples, i);
      }
    });

    it('recreates the directory and continues appending if removed between writes', async () => {
      const dir = path.join(makeTempDir(), 'perf');
      const ledger = new PerfLedger({ dir });
      const ts1 = new Date(2026, 11, 2, 12, 0, 0).getTime();
      const ts2 = new Date(2026, 11, 2, 12, 1, 0).getTime();

      await ledger.append(makeRecord({ ts: ts1 }));
      fs.rmSync(dir, { recursive: true, force: true });
      assert.ok(!fs.existsSync(dir));

      await ledger.append(makeRecord({ ts: ts2, freeRamMB: 1111 }));
      const filePath = perfLedgerFilePath(dir, ts2);
      assert.ok(fs.existsSync(filePath));
      const rows = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
      assert.equal(rows.length, 1);
      assert.equal((JSON.parse(rows[0] ?? '{}') as PerfLedgerRecord).freeRamMB, 1111);
    });
  });

  describe('14-day retention pruning', () => {
    it('deletes files older than 14 days while keeping days 0..13, non-matching names, and future dates', async () => {
      const dir = makeTempDir();
      const nowMs = new Date(2026, 11, 15, 12, 0, 0).getTime();

      const keepToday = path.join(dir, 'perf-20261215.jsonl'); // age 0
      const keepBoundary = path.join(dir, 'perf-20261202.jsonl'); // age 13
      const removeAtBoundary = path.join(dir, 'perf-20261201.jsonl'); // age 14
      const removeOlder = path.join(dir, 'perf-20261115.jsonl'); // age 30
      const keepFuture = path.join(dir, 'perf-20261216.jsonl'); // future
      const keepNotes = path.join(dir, 'notes.txt');
      const keepMalformed = path.join(dir, 'perf-bad.jsonl');
      const keepInvalidCalendar = path.join(dir, 'perf-20260230.jsonl');
      const nestedDir = path.join(dir, 'perf-20261001.jsonl');

      for (const file of [
        keepToday,
        keepBoundary,
        removeAtBoundary,
        removeOlder,
        keepFuture,
        keepNotes,
        keepMalformed,
        keepInvalidCalendar,
      ]) {
        fs.writeFileSync(file, '{}\n', 'utf8');
      }
      fs.mkdirSync(nestedDir);

      const removed = await pruneOldPerfLedgerFiles(dir, nowMs, PERF_LEDGER_RETENTION_DAYS);
      assert.deepEqual(removed.sort(), [removeOlder, removeAtBoundary].sort());

      assert.ok(!fs.existsSync(removeAtBoundary), '14-day-old file must be pruned');
      assert.ok(!fs.existsSync(removeOlder), '30-day-old file must be pruned');
      for (const survivor of [
        keepToday,
        keepBoundary,
        keepFuture,
        keepNotes,
        keepMalformed,
        keepInvalidCalendar,
        nestedDir,
      ]) {
        assert.ok(fs.existsSync(survivor), `${path.basename(survivor)} must be retained`);
      }
    });

    it('returns empty array without throwing when directory is missing', async () => {
      const missing = path.join(os.tmpdir(), 'antifan-perf-missing', String(Date.now()));
      const removed = await pruneOldPerfLedgerFiles(missing, Date.now(), 14);
      assert.deepEqual(removed, []);
    });

    it('rejects impossible calendar dates in parsePerfLedgerDateStamp', () => {
      assert.deepEqual(parsePerfLedgerDateStamp('perf-20261202.jsonl'), { year: 2026, month: 12, day: 2 });
      assert.equal(parsePerfLedgerDateStamp('perf-20260230.jsonl'), null);
      assert.equal(parsePerfLedgerDateStamp('perf-20261301.jsonl'), null);
      assert.equal(parsePerfLedgerDateStamp('main.log'), null);
    });

    it('auto-prunes expired files on first append and again when the local date advances', async () => {
      const dir = makeTempDir();
      const staleDay1 = path.join(dir, 'perf-20261201.jsonl'); // age 14 on Dec 15
      const boundaryDay1 = path.join(dir, 'perf-20261202.jsonl'); // age 13 on Dec 15, age 14 on Dec 16
      fs.writeFileSync(staleDay1, '{}\n', 'utf8');
      fs.writeFileSync(boundaryDay1, '{}\n', 'utf8');

      const ledger = new PerfLedger({ dir, retentionDays: 14 });

      const dec15 = new Date(2026, 11, 15, 23, 59, 0).getTime();
      await ledger.append(makeRecord({ ts: dec15 }));
      assert.ok(!fs.existsSync(staleDay1), 'first append must prune >=14d old files');
      assert.ok(fs.existsSync(boundaryDay1), '13d old file survives Dec 15');

      const dec16 = new Date(2026, 11, 16, 0, 0, 0).getTime();
      await ledger.append(makeRecord({ ts: dec16 }));
      assert.ok(!fs.existsSync(boundaryDay1), 'rollover to Dec 16 must prune Dec 02');
      assert.ok(fs.existsSync(path.join(dir, 'perf-20261215.jsonl')));
      assert.ok(fs.existsSync(path.join(dir, 'perf-20261216.jsonl')));
    });
  });

  describe('pure metric calculations', () => {
    it('computes machine CPU delta percentages and handles missing/degenerate baselines', () => {
      const prev = readCpuTotals([
        { times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } },
        { times: { user: 200, nice: 0, sys: 100, idle: 700, irq: 0 } },
      ]);
      assert.equal(prev.cores, 2);
      assert.equal(computeMachineCpuPct(null, prev), null);
      assert.equal(computeMachineCpuPct(prev, prev), null);

      const halfBusy = { idle: prev.idle + 500, total: prev.total + 1000, cores: 2 };
      assert.equal(computeMachineCpuPct(prev, halfBusy), 50);

      const allIdle = { idle: prev.idle + 1000, total: prev.total + 1000, cores: 2 };
      assert.equal(computeMachineCpuPct(prev, allIdle), 0);

      const allBusy = { idle: prev.idle, total: prev.total + 1000, cores: 2 };
      assert.equal(computeMachineCpuPct(prev, allBusy), 100);

      const fractional = { idle: prev.idle + 333, total: prev.total + 1000, cores: 2 };
      assert.equal(computeMachineCpuPct(prev, fractional), 66.7);
    });

    it('computes beatLag p95/max, clamps negative jitter, drops non-finite, resets on drain, and bounds memory', () => {
      assert.equal(computePercentile([], 0.95), null);
      const win = new BeatLagWindow();
      assert.deepEqual(win.drain(), { p95Ms: null, maxMs: null, count: 0 });

      // 12 samples (one 5s-heartbeat minute)
      for (const v of [-8, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 120, Number.NaN, Infinity]) {
        win.record(v);
      }
      const firstDrain = win.drain();
      assert.equal(firstDrain.count, 12);
      assert.equal(firstDrain.p95Ms, 120);
      assert.equal(firstDrain.maxMs, 120);
      assert.deepEqual(win.drain(), { p95Ms: null, maxMs: null, count: 0 }, 'drain must reset window');

      // 20 samples -> ceil(0.95 * 20) - 1 = index 18 (19th sorted element)
      for (let i = 1; i <= 20; i += 1) {
        win.record(i * 10);
      }
      const twenty = win.drain();
      assert.equal(twenty.count, 20);
      assert.equal(twenty.p95Ms, 190);
      assert.equal(twenty.maxMs, 200);

      // Memory cap at 1024 samples drops oldest entries
      for (let i = 1; i <= 1500; i += 1) {
        win.record(i);
      }
      const capped = win.drain();
      assert.equal(capped.count, 1024);
      assert.equal(capped.maxMs, 1500);
      assert.equal(capped.p95Ms, 1449);
    });

    it('extracts GPU and standalone/toolbar renderer metrics for distinct and shared PIDs', () => {
      assert.equal(classifyChromeRendererUrl('file:///E:/Work/apps/AntiFan/src/renderer/standalone.html'), 'standalone');
      assert.equal(classifyChromeRendererUrl('file:///E:/Work/apps/AntiFan/src/renderer/toolbar.html?v=1'), 'toolbar');
      assert.equal(classifyChromeRendererUrl('https://example.com/standalone.html'), null);
      assert.equal(classifyChromeRendererUrl('not a url'), null);

      const distinct = extractRendererAndGpuPerf(
        [
          { pid: 100, type: 'GPU', cpu: { percentCPUUsage: 10 }, memory: { privateBytes: 1024 * 1500 } },
          { pid: 200, type: 'Tab', cpu: { percentCPUUsage: 2.5 }, memory: { privateBytes: 1024 * 200 } },
          { pid: 300, type: 'Tab', cpu: { percentCPUUsage: 1.25 }, memory: { privateBytes: 1024 * 100 } },
        ],
        8,
        {
          standalonePids: new Set([200]),
          toolbarPids: new Set([300]),
        },
      );
      assert.deepEqual(distinct, {
        gpuCpuPct: 80,
        gpuPrivateMB: 1500,
        standaloneCpuPct: 20,
        toolbarCpuPct: 10,
        chromeSharedProcess: false,
      });

      const shared = extractRendererAndGpuPerf(
        [
          { pid: 500, type: 'Tab', cpu: { percentCPUUsage: 3.125 }, memory: { privateBytes: 1024 * 300 } },
        ],
        8,
        {
          standalonePids: new Set([500]),
          toolbarPids: new Set([500]),
        },
      );
      assert.deepEqual(shared, {
        gpuCpuPct: null,
        gpuPrivateMB: null,
        standaloneCpuPct: 25,
        toolbarCpuPct: 25,
        chromeSharedProcess: true,
      });
    });
  });

  describe('directory resolution and single-sampler invariant', () => {
    it('resolves <runtimeDir>/perf via ANTIFAN_RUNTIME_DIR and StorageLocations fallback', () => {
      const prevRuntime = process.env.ANTIFAN_RUNTIME_DIR;
      const custom = path.join(makeTempDir(), 'custom-runtime');
      try {
        process.env.ANTIFAN_RUNTIME_DIR = custom;
        assert.equal(getPerfLedgerDir(), path.join(custom, 'perf'));
        delete process.env.ANTIFAN_RUNTIME_DIR;
        const resolved = getPerfLedgerDir();
        assert.equal(path.basename(resolved), 'perf');
        assert.equal(path.basename(path.dirname(resolved)), 'runtime');
        assert.match(formatPerfDateStamp(new Date(2026, 0, 5, 1, 2, 3).getTime()), /^20260105$/);
      } finally {
        if (prevRuntime === undefined) delete process.env.ANTIFAN_RUNTIME_DIR;
        else process.env.ANTIFAN_RUNTIME_DIR = prevRuntime;
      }
    });

    it('extends the existing hotProcess sampler in src/main/index.ts without adding a second timer', () => {
      const indexPath = findRepoMainIndexTs();
      const source = fs.readFileSync(indexPath, 'utf8');
      const hotMatches = source.match(/hotProcessTimer\s*=\s*setInterval\(/g) ?? [];
      const perfAppendMatches = source.match(/perfLedger\?\.append\(/g) ?? [];
      const newPerfLedgerMatches = source.match(/new PerfLedger\(/g) ?? [];

      assert.equal(hotMatches.length, 1, 'must keep a single hotProcessTimer interval');
      assert.equal(perfAppendMatches.length, 1, 'perf ledger must be fed from the existing sampler');
      assert.equal(newPerfLedgerMatches.length, 1, 'must instantiate only one PerfLedger in main');
    });
  });
});
