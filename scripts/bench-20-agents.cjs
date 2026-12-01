#!/usr/bin/env node
/**
 * Real-app 20-agent load benchmark for AntiFan Browser Desktop.
 *
 * Boots the shipping main process from a compiled tree (ANTIFAN_COMPILED_ROOT or .compiled)
 * inside an isolated instance (scripts/lib/isolated-instance.cjs), WITHOUT appending Chromium
 * occlusion/backgrounding switches (so src/main/index.ts decides them as shipped).
 *
 * Workload ("20 agents"):
 *   - 1 project window with terminal sidebar open
 *   - 20 terminal panes streaming bursty OMP-like ANSI output (5-20 KB/s each); only 1 presented
 *   - 20 browser tabs on local static storefront pages (images, CSS carousel animation, setInterval)
 *     served over loopback HTTP (zero external network); only 1 tab presented/focused
 *   - Agent-working state toggled on all 20 tabs via TabAutomationHost (1-3 s active every 5-15 s)
 *   - Two variants run in separate Electron processes: "uncovered" and "covered" (partially
 *     covered by another non-AntiFan window)
 *
 * Usage:
 *   node scripts/bench-20-agents.cjs [options]
 *
 * Options:
 *   --variant <both|uncovered|covered>   Variants to run (default: both)
 *   --seconds <N>                        Measurement window after warm-up (default: 60)
 *   --warmup <N>                         Warm-up seconds before sampling (default: 10)
 *   --interval-ms <N>                    app.getAppMetrics() sample interval ms (default: 1000)
 *   --agents <N>                         Terminal/tab count (default: 20)
 *   --label <name>                       Report label (default: baseline)
 *   --out-dir <dir>                      Output directory (default: plans/reports)
 *   --compare <baseline.json>            Compare against an earlier JSON report and print deltas
 *   --daemon                             Route terminals through the detached terminal daemon
 *   --compiled-root <dir>                Compiled tree to boot (default: .compiled)
 */
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');

const ROOT = path.resolve(__dirname, '..');
const IS_ELECTRON_WORKER = Boolean(process.versions.electron) && process.argv.includes('--worker');

function parseCliArgs(argv) {
  const opts = {
    worker: false,
    variant: 'both',
    seconds: 60,
    warmup: 10,
    intervalMs: 1000,
    agents: 20,
    label: 'baseline',
    outDir: path.join(ROOT, 'plans', 'reports'),
    comparePath: null,
    daemon: false,
    compiledRoot: process.env.ANTIFAN_COMPILED_ROOT
      ? path.resolve(process.env.ANTIFAN_COMPILED_ROOT)
      : path.join(ROOT, '.compiled'),
    resultFile: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--worker') {
      opts.worker = true;
    } else if (arg === '--variant') {
      const val = requireValue(argv[++i], '--variant');
      if (!['both', 'uncovered', 'covered'].includes(val)) {
        throw new Error(`Invalid --variant "${val}". Expected both, uncovered, or covered.`);
      }
      opts.variant = val;
    } else if (arg === '--seconds') {
      opts.seconds = parsePosNum(argv[++i], '--seconds');
    } else if (arg === '--warmup') {
      opts.warmup = parseNonNegNum(argv[++i], '--warmup');
    } else if (arg === '--interval-ms') {
      opts.intervalMs = parsePosInt(argv[++i], '--interval-ms');
    } else if (arg === '--agents') {
      opts.agents = parsePosInt(argv[++i], '--agents');
    } else if (arg === '--label') {
      opts.label = String(requireValue(argv[++i], '--label')).replace(/[^\w.-]/g, '_');
    } else if (arg === '--out-dir') {
      opts.outDir = path.resolve(process.cwd(), requireValue(argv[++i], '--out-dir'));
    } else if (arg === '--compare') {
      opts.comparePath = path.resolve(process.cwd(), requireValue(argv[++i], '--compare'));
    } else if (arg === '--daemon') {
      opts.daemon = true;
    } else if (arg === '--compiled-root') {
      opts.compiledRoot = path.resolve(process.cwd(), requireValue(argv[++i], '--compiled-root'));
    } else if (arg === '--result-file') {
      opts.resultFile = path.resolve(process.cwd(), requireValue(argv[++i], '--result-file'));
    } else if (arg === '--allow-eval' || arg === '--mcp-high-risk') {
      // Appended automatically by scripts/run-electron.cjs for dev launches.
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function requireValue(val, flag) {
  if (!val || val.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  return val;
}

function parsePosInt(raw, flag) {
  const n = Number.parseInt(requireValue(raw, flag), 10);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid integer for ${flag}: ${raw}`);
  return n;
}

function parsePosNum(raw, flag) {
  const n = Number.parseFloat(requireValue(raw, flag));
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid positive number for ${flag}: ${raw}`);
  return n;
}

function parseNonNegNum(raw, flag) {
  const n = Number.parseFloat(requireValue(raw, flag));
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid non-negative number for ${flag}: ${raw}`);
  return n;
}

function printUsage() {
  console.log(`Usage: node scripts/bench-20-agents.cjs [options]
  --variant <both|uncovered|covered>   Variants to measure (default: both)
  --seconds <N>                        Measurement window seconds (default: 60)
  --warmup <N>                         Warm-up seconds (default: 10)
  --interval-ms <N>                    app.getAppMetrics() interval ms (default: 1000)
  --agents <N>                         Terminals + browser tabs count (default: 20)
  --label <name>                       Report label (default: baseline)
  --out-dir <dir>                      Output directory (default: plans/reports)
  --compare <baseline.json>            Compare against baseline JSON report
  --daemon                             Use detached terminal daemon (default: off)
  --compiled-root <dir>                Compiled root (default: .compiled)`);
}

function round2(n) {
  return typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function summarize(values) {
  if (!values || !values.length) return { count: 0, mean: null, p50: null, p95: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    mean: round2(sum / sorted.length),
    p50: round2(percentile(sorted, 50)),
    p95: round2(percentile(sorted, 95)),
    max: round2(sorted[sorted.length - 1]),
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readGitIdentity(compiledRoot) {
  try {
    const treeRoot = path.resolve(compiledRoot, '..');
    const git = (args) => execFileSync('git', ['-C', treeRoot, ...args], { encoding: 'utf8' }).trim();
    return {
      root: treeRoot,
      head: git(['rev-parse', '--short', 'HEAD']),
      headFull: git(['rev-parse', 'HEAD']),
      branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
      dirty: git(['status', '--porcelain']).length > 0,
    };
  } catch {
    return null;
  }
}

function collectMachineInfo() {
  const cpus = os.cpus();
  return {
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    cpuModel: cpus[0]?.model || 'unknown',
    logicalCores: cpus.length,
    totalRamGB: round2(os.totalmem() / 1024 ** 3),
    nodeVersion: process.version,
  };
}

function countExternalElectronProcesses() {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', "@(Get-Process -Name electron,AntiFan -ErrorAction SilentlyContinue).Count"],
      { encoding: 'utf8', windowsHide: true },
    ).trim();
    const parsed = Number.parseInt(out, 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
}

// ============================================================================
// Node Orchestrator Mode
// ============================================================================

function spawnVariantWorker(opts, variant) {
  const resDir = fs.mkdtempSync(path.join(os.tmpdir(), `antifan-bench20-res-${variant}-`));
  const resultFile = path.join(resDir, 'result.json');
  const launcher = path.join(ROOT, 'scripts', 'run-electron.cjs');

  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTIFAN_')) delete env[key];
  }
  delete env.ELECTRON_RUN_AS_NODE;
  env.ANTIFAN_COMPILED_ROOT = opts.compiledRoot;
  env.ANTIFAN_BENCH_NODE_BIN = process.execPath;

  const args = [
    launcher,
    __filename,
    '--worker',
    '--variant',
    variant,
    '--seconds',
    String(opts.seconds),
    '--warmup',
    String(opts.warmup),
    '--interval-ms',
    String(opts.intervalMs),
    '--agents',
    String(opts.agents),
    '--label',
    opts.label,
    '--compiled-root',
    opts.compiledRoot,
    '--result-file',
    resultFile,
  ];
  if (opts.daemon) args.push('--daemon');

  const timeoutMs = Math.round((opts.warmup + opts.seconds) * 1000 + 240_000);
  console.log(`[bench-20] Starting variant="${variant}" (warmup=${opts.warmup}s, window=${opts.seconds}s, agents=${opts.agents})...`);

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let logs = '';
    const appendLog = (chunk, isErr) => {
      const s = chunk.toString('utf8');
      logs += s;
      if (logs.length > 32768) logs = logs.slice(-32768);
      for (const line of s.split(/\r?\n/)) {
        if (!line.trim()) continue;
        if (line.includes('[bench-20]') || line.includes('[run-electron]') || isErr) {
          console.log(`  [${variant}] ${line}`);
        }
      }
    };

    child.stdout.on('data', (c) => appendLog(c, false));
    child.stderr.on('data', (c) => appendLog(c, true));

    let settled = false;
    const cleanupDir = () => {
      try { fs.rmSync(resDir, { recursive: true, force: true }); } catch {}
    };
    const onSig = () => killProcessTree(child.pid);
    process.once('SIGINT', onSig);
    process.once('SIGTERM', onSig);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      process.removeListener('SIGINT', onSig);
      process.removeListener('SIGTERM', onSig);
      killProcessTree(child.pid);
      cleanupDir();
      reject(new Error(`Variant "${variant}" timed out after ${timeoutMs}ms.\nLast logs:\n${logs}`));
    }, timeoutMs);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener('SIGINT', onSig);
      process.removeListener('SIGTERM', onSig);
      cleanupDir();
      reject(err);
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener('SIGINT', onSig);
      process.removeListener('SIGTERM', onSig);
      try {
        if (code !== 0) {
          throw new Error(`Variant "${variant}" exited with code=${code} signal=${signal ?? 'none'}.\nLast logs:\n${logs}`);
        }
        if (!fs.existsSync(resultFile)) {
          throw new Error(`Variant "${variant}" exited 0 without writing ${resultFile}.\nLast logs:\n${logs}`);
        }
        resolve(JSON.parse(fs.readFileSync(resultFile, 'utf8')));
      } catch (err) {
        reject(err);
      } finally {
        cleanupDir();
      }
    });
  });
}

function pad(text, width, right = false) {
  const s = String(text);
  if (s.length >= width) return s;
  return right ? s.padStart(width, ' ') : s.padEnd(width, ' ');
}

function fmt(val, suffix = '') {
  if (val === null || val === undefined || !Number.isFinite(val)) return 'n/a';
  return `${val.toFixed(2)}${suffix}`;
}

function fmtDelta(before, after, suffix = '') {
  if (typeof before !== 'number' || typeof after !== 'number' || !Number.isFinite(before) || !Number.isFinite(after)) return 'n/a';
  const diff = after - before;
  const sign = diff > 0 ? '+' : '';
  const pct = before !== 0 ? ` (${diff > 0 ? '+' : ''}${((diff / before) * 100).toFixed(1)}%)` : '';
  return `${sign}${diff.toFixed(2)}${suffix}${pct}`;
}

function formatVariantText(v, name) {
  const lines = [];
  lines.push(`--- Variant: ${name} (${v.windowSeconds}s window, warmup=${v.warmupSeconds}s, interval=${v.intervalMs}ms) ---`);
  lines.push(
    `Self-check: terminals=${v.selfCheck.terminalCount}/${v.agents} (${v.selfCheck.streamingTerminals} streaming, ` +
    `rate mean=${fmt(v.selfCheck.terminalRateKBps.mean, ' KB/s')} min=${fmt(v.selfCheck.terminalRateKBps.min, ' KB/s')} max=${fmt(v.selfCheck.terminalRateKBps.max, ' KB/s')})`,
  );
  lines.push(
    `Tabs: count=${v.selfCheck.tabCount}/${v.agents}, loaded=${v.selfCheck.loadedTabs}/${v.agents}, ` +
    `workingBegins=${v.selfCheck.agentWorkingBegins}, workingEnds=${v.selfCheck.agentWorkingEnds}, ` +
    `concurrentWorking(mean/max)=${fmt(v.selfCheck.concurrentWorkingTabs.mean)}/${v.selfCheck.concurrentWorkingTabs.max ?? 'n/a'}`,
  );
  if (v.selfCheck.focusedTerminalDiag) {
    const fd = v.selfCheck.focusedTerminalDiag;
    lines.push(
      `Focused terminal diag: ptyRaw=${fmt(fd.ptyRawKBps, ' KB/s')}, bpPausedTicks=${fd.backpressurePausedTicks}, ` +
      `maxUnacked=${fd.maxUnackedBytes}B, maxPendingQ=${fd.maxPendingEmitQueue} (${fd.maxPendingEmitBytes}B), ` +
      `ptyRawEcho p50/p95=${fmt(fd.ptyRawEchoMs?.p50)}/${fmt(fd.ptyRawEchoMs?.p95)} ms`,
    );
  }
  if (v.coverInfo) {
    lines.push(
      `Cover window: overlap=${fmt(v.coverInfo.overlapPct, '%')}, antiWinFocused=${v.coverInfo.antiWinFocused}, ` +
      `coverWinFocused=${v.coverInfo.coverWinFocused}, antiBounds=${JSON.stringify(v.coverInfo.antiBounds)}, coverBounds=${JSON.stringify(v.coverInfo.coverBounds)}`,
    );
  } else {
    lines.push(`Window focus: antiWinFocused=${v.windowState.antiWinFocused}, bounds=${JSON.stringify(v.windowState.antiBounds)}`);
  }
  lines.push('');

  lines.push('CPU % by Process Type (% of 1 core; 100% = 1 full logical core):');
  lines.push(
    `${pad('Process Type', 24)} | ${pad('Procs', 5, true)} | ${pad('Mean %', 9, true)} | ${pad('p95 %', 9, true)} | ${pad('Max %', 9, true)} | ${pad('CumMean %', 10, true)} | Notes`,
  );
  lines.push(`${'-'.repeat(24)}-+-${'-'.repeat(5)}-+-${'-'.repeat(9)}-+-${'-'.repeat(9)}-+-${'-'.repeat(9)}-+-${'-'.repeat(10)}-+-${'-'.repeat(26)}`);

  const order = [
    ['main', 'main'],
    ['gpu', 'GPU'],
    ['terminal-window', 'terminal window'],
    ['toolbar', 'toolbar'],
    ['frame-backdrop', 'frame-backdrop'],
    ['chrome-shared', 'chrome-shared (file://)'],
    ['tabs', 'tabs (all page renderers)'],
    ['utility', 'utility'],
    ['other', 'other'],
    ['totalAntiFan', 'TOTAL AntiFan'],
  ];

  for (const [key, label] of order) {
    const row = v.metrics.cpuByKind[key];
    if (!row) continue;
    lines.push(
      `${pad(label, 24)} | ${pad(row.procsLast ?? 0, 5, true)} | ${pad(fmt(row.cpuPct.mean, '%'), 9, true)} | ` +
      `${pad(fmt(row.cpuPct.p95, '%'), 9, true)} | ${pad(fmt(row.cpuPct.max, '%'), 9, true)} | ` +
      `${pad(fmt(row.cumulativeMeanPct, '%'), 10, true)} | ${row.note || ''}`,
    );
  }

  lines.push('');
  lines.push('Latency, Memory & Frame Rate:');
  lines.push(`${pad('Metric', 38)} | ${pad('Value', 28, true)} | Detail`);
  lines.push(`${'-'.repeat(38)}-+-${'-'.repeat(28)}-+-${'-'.repeat(34)}`);
  const g = v.metrics.gpuMemoryMB;
  lines.push(`${pad('GPU Private MB (mean / p95 / max)', 38)} | ${pad(`${fmt(g.privateBytes.mean)} / ${fmt(g.privateBytes.p95)} / ${fmt(g.privateBytes.max)} MB`, 28, true)} | workingSet mean=${fmt(g.workingSet.mean, ' MB')}`);
  const el = v.metrics.mainEventLoopDelayMs;
  lines.push(`${pad('Main Event-Loop Delay (p50 / p95 / max)', 38)} | ${pad(`${fmt(el.p50)} / ${fmt(el.p95)} / ${fmt(el.max)} ms`, 28, true)} | p99=${fmt(el.p99, ' ms')}`);
  const echo = v.metrics.keystrokeEchoLatencyMs;
  lines.push(`${pad('Keystroke Echo IPC (p50 / p95 / max)', 38)} | ${pad(`${fmt(echo.ipc.p50)} / ${fmt(echo.ipc.p95)} / ${fmt(echo.ipc.max)} ms`, 28, true)} | samples=${echo.samples}, lost=${echo.lost}`);
  lines.push(`${pad('Keystroke Echo Paint (p50 / p95 / max)', 38)} | ${pad(`${fmt(echo.paint.p50)} / ${fmt(echo.paint.p95)} / ${fmt(echo.paint.max)} ms`, 28, true)} | mainHop p95=${fmt(echo.mainHop.p95, ' ms')}`);
  const fps = v.metrics.focusedTabFps;
  lines.push(`${pad('Focused Tab FPS (mean / p05_1s / min_1s)', 38)} | ${pad(`${fmt(fps.mean)} / ${fmt(fps.p05_1s)} / ${fmt(fps.min_1s)} fps`, 28, true)} | totalFrames=${fps.totalFrames}, dt p95=${fmt(fps.frameDeltaMs.p95, ' ms')}`);
  return lines.join('\n');
}

function formatCompareText(baseReport, curReport) {
  const lines = [];
  lines.push('=== Baseline vs After Comparison ===');
  lines.push(`Baseline: ${baseReport.label} (${baseReport.tree?.head || 'unknown'})`);
  lines.push(`After:    ${curReport.label} (${curReport.tree?.head || 'unknown'})`);
  lines.push('');

  for (const variantName of ['uncovered', 'covered']) {
    const b = baseReport.variants?.[variantName];
    const a = curReport.variants?.[variantName];
    if (!b || !a) continue;
    lines.push(`--- Comparison: ${variantName} ---`);
    lines.push(`${pad('Metric', 34)} | ${pad('Baseline', 14, true)} | ${pad('After', 14, true)} | Delta`);
    lines.push(`${'-'.repeat(34)}-+-${'-'.repeat(14)}-+-${'-'.repeat(14)}-+-${'-'.repeat(24)}`);

    const rows = [
      ['Total AntiFan CPU mean (%)', b.metrics.cpuByKind.totalAntiFan?.cpuPct.mean, a.metrics.cpuByKind.totalAntiFan?.cpuPct.mean, '%'],
      ['Total AntiFan CPU p95 (%)', b.metrics.cpuByKind.totalAntiFan?.cpuPct.p95, a.metrics.cpuByKind.totalAntiFan?.cpuPct.p95, '%'],
      ['Main CPU mean (%)', b.metrics.cpuByKind.main?.cpuPct.mean, a.metrics.cpuByKind.main?.cpuPct.mean, '%'],
      ['Main CPU p95 (%)', b.metrics.cpuByKind.main?.cpuPct.p95, a.metrics.cpuByKind.main?.cpuPct.p95, '%'],
      ['GPU CPU mean (%)', b.metrics.cpuByKind.gpu?.cpuPct.mean, a.metrics.cpuByKind.gpu?.cpuPct.mean, '%'],
      ['GPU CPU p95 (%)', b.metrics.cpuByKind.gpu?.cpuPct.p95, a.metrics.cpuByKind.gpu?.cpuPct.p95, '%'],
      ['Tabs CPU mean (%)', b.metrics.cpuByKind.tabs?.cpuPct.mean, a.metrics.cpuByKind.tabs?.cpuPct.mean, '%'],
      ['Tabs CPU p95 (%)', b.metrics.cpuByKind.tabs?.cpuPct.p95, a.metrics.cpuByKind.tabs?.cpuPct.p95, '%'],
      ['Chrome-shared CPU mean (%)', b.metrics.cpuByKind['chrome-shared']?.cpuPct.mean, a.metrics.cpuByKind['chrome-shared']?.cpuPct.mean, '%'],
      ['Terminal-win CPU mean (%)', b.metrics.cpuByKind['terminal-window']?.cpuPct.mean, a.metrics.cpuByKind['terminal-window']?.cpuPct.mean, '%'],
      ['Toolbar CPU mean (%)', b.metrics.cpuByKind.toolbar?.cpuPct.mean, a.metrics.cpuByKind.toolbar?.cpuPct.mean, '%'],
      ['Backdrop CPU mean (%)', b.metrics.cpuByKind['frame-backdrop']?.cpuPct.mean, a.metrics.cpuByKind['frame-backdrop']?.cpuPct.mean, '%'],
      ['GPU Private MB mean', b.metrics.gpuMemoryMB.privateBytes.mean, a.metrics.gpuMemoryMB.privateBytes.mean, ' MB'],
      ['GPU Private MB p95', b.metrics.gpuMemoryMB.privateBytes.p95, a.metrics.gpuMemoryMB.privateBytes.p95, ' MB'],
      ['Main EL delay p95 (ms)', b.metrics.mainEventLoopDelayMs.p95, a.metrics.mainEventLoopDelayMs.p95, ' ms'],
      ['Main EL delay max (ms)', b.metrics.mainEventLoopDelayMs.max, a.metrics.mainEventLoopDelayMs.max, ' ms'],
      ['Echo IPC p95 (ms)', b.metrics.keystrokeEchoLatencyMs.ipc.p95, a.metrics.keystrokeEchoLatencyMs.ipc.p95, ' ms'],
      ['Echo Paint p95 (ms)', b.metrics.keystrokeEchoLatencyMs.paint.p95, a.metrics.keystrokeEchoLatencyMs.paint.p95, ' ms'],
      ['Focused Tab FPS mean', b.metrics.focusedTabFps.mean, a.metrics.focusedTabFps.mean, ' fps'],
    ];

    for (const [label, bv, av, unit] of rows) {
      if ((bv === null || bv === undefined) && (av === null || av === undefined)) continue;
      lines.push(`${pad(label, 34)} | ${pad(fmt(bv, unit), 14, true)} | ${pad(fmt(av, unit), 14, true)} | ${fmtDelta(bv, av, unit)}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function buildReportText(report, compareReport) {
  const lines = [];
  lines.push(`=== AntiFan Real-App 20-Agent Benchmark (${report.label}) ===`);
  lines.push(`Measured at: ${report.measuredAt}`);
  lines.push(`Tree: branch=${report.tree?.branch || '?'} head=${report.tree?.head || '?'} dirty=${report.tree?.dirty ?? '?'}`);
  lines.push(
    `Machine: ${report.machine.cpuModel} | ${report.machine.logicalCores} logical cores | ` +
    `${report.machine.totalRamGB} GB RAM | Windows ${report.machine.osRelease} | Node ${report.machine.nodeVersion}`,
  );
  const firstVariant = Object.values(report.variants)[0];
  if (firstVariant) {
    lines.push(`Runtime: Electron ${firstVariant.electronVersion} / Chromium ${firstVariant.chromeVersion} | gpuCompositing=${firstVariant.gpuFeatureStatus?.gpu_compositing ?? 'unknown'}`);
  }
  lines.push(`Config: agents=${report.config.agents}, window=${report.config.seconds}s, warmup=${report.config.warmup}s, interval=${report.config.intervalMs}ms, daemon=${report.config.daemon}`);
  lines.push('');

  for (const [name, v] of Object.entries(report.variants)) {
    lines.push(formatVariantText(v, name));
    lines.push('');
  }

  if (compareReport) {
    lines.push(formatCompareText(compareReport, report));
  }

  lines.push('Caveats:');
  for (const c of report.caveats) {
    lines.push(`- ${c}`);
  }
  return `${lines.join('\n')}\n`;
}

async function runOrchestrator(opts) {
  if (!fs.existsSync(path.join(opts.compiledRoot, 'src', 'main', 'index.js'))) {
    throw new Error(`Compiled main entry not found under ${opts.compiledRoot}. Run isolated compile first.`);
  }

  const machine = collectMachineInfo();
  const tree = readGitIdentity(opts.compiledRoot);
  const externalElectrons = countExternalElectronProcesses();
  const variantNames = opts.variant === 'both' ? ['uncovered', 'covered'] : [opts.variant];
  const variants = {};

  for (const vName of variantNames) {
    variants[vName] = await spawnVariantWorker(opts, vName);
    if (variantNames.length > 1) await sleep(1500);
  }

  const sampleV = Object.values(variants)[0];
  const caveats = [
    'No Chromium occlusion/backgrounding switches were appended by the benchmark; src/main/index.ts decides all flags.',
    `AntiFan main switches observed: ${JSON.stringify(sampleV?.runtimeSwitches || {})}`,
    'CPU % is reported as % of 1 logical core (percentCPUUsage * logicalCores), cross-checked against cumulativeCPUUsage deltas.',
    'Because src/main/index.ts enables --process-per-site and chrome views load from file://, toolbar, sidebar (terminal window), and frame-backdrop share one renderer PID unless split in future commits (reported explicitly under chrome-shared when shared).',
    '20 local loopback HTTP servers (127.0.0.1..127.0.0.20) serve static storefront HTML + generated PNG images (zero external network).',
    `External Electron/AntiFan processes running on the host when benchmark started: ${externalElectrons ?? 'unknown'} (not touched; isolated instance used).`,
  ];

  const report = {
    schemaVersion: 1,
    label: opts.label,
    measuredAt: new Date().toISOString(),
    tree,
    machine,
    config: {
      variant: opts.variant,
      agents: opts.agents,
      seconds: opts.seconds,
      warmup: opts.warmup,
      intervalMs: opts.intervalMs,
      daemon: opts.daemon,
      compiledRoot: opts.compiledRoot,
    },
    variants,
    caveats,
  };

  let compareReport = null;
  if (opts.comparePath && fs.existsSync(opts.comparePath)) {
    compareReport = JSON.parse(fs.readFileSync(opts.comparePath, 'utf8'));
  }

  fs.mkdirSync(opts.outDir, { recursive: true });
  const jsonOut = path.join(opts.outDir, `bench-20-agents-${opts.label}.json`);
  const txtOut = path.join(opts.outDir, `bench-20-agents-${opts.label}.txt`);
  const text = buildReportText(report, compareReport);

  fs.writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(txtOut, text, 'utf8');

  console.log('');
  console.log(text);
  console.log(`[bench-20] JSON report: ${jsonOut}`);
  console.log(`[bench-20] Text report: ${txtOut}`);
}

// ============================================================================
// Local Storefront Asset & Loopback Server Farm (Zero Network)
// ============================================================================

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let b = 0; b < 8; b += 1) {
      crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeSolidPatternPng(width, height, r, g, b, accentR, accentG, accentB) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter none
    const stripe = ((y >> 4) & 1) === 0;
    for (let x = 0; x < width; x += 1) {
      const pxOff = rowOff + 1 + x * 3;
      const diag = ((x + y) % 48) < 12;
      if (diag && stripe) {
        raw[pxOff] = accentR;
        raw[pxOff + 1] = accentG;
        raw[pxOff + 2] = accentB;
      } else {
        raw[pxOff] = Math.min(255, r + ((x * 29) >> 8));
        raw[pxOff + 1] = Math.min(255, g + ((y * 23) >> 8));
        raw[pxOff + 2] = b;
      }
    }
  }
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildStorefrontAssets() {
  const heroImgs = [
    makeSolidPatternPng(600, 320, 24, 58, 110, 56, 189, 248),
    makeSolidPatternPng(600, 320, 92, 34, 68, 251, 146, 60),
    makeSolidPatternPng(600, 320, 20, 78, 62, 74, 222, 128),
  ];
  const prodImgs = [];
  for (let i = 0; i < 8; i += 1) {
    prodImgs.push(makeSolidPatternPng(
      260,
      260,
      30 + ((i * 27) % 140),
      40 + ((i * 43) % 130),
      65 + ((i * 59) % 140),
      230,
      190,
      90,
    ));
  }
  return { heroImgs, prodImgs };
}

function renderStorefrontHtml(tabIndex, assets) {
  const productCards = Array.from({ length: 16 }, (_, p) => {
    const imgIdx = (tabIndex + p) % assets.prodImgs.length;
    const price = 149000 + ((p * 47 + tabIndex * 13) % 850) * 1000;
    const oldPrice = Math.round(price * 1.25);
    return `
      <article class="card" data-prod="${p}">
        <div class="thumb-wrap">
          <img src="/img/prod-${imgIdx}.png" width="260" height="260" alt="Product ${p + 1}" />
          <span class="badge">-${10 + (p % 25)}%</span>
        </div>
        <div class="card-body">
          <h3 class="title">San pham Store ${tabIndex + 1} #${p + 1}</h3>
          <div class="meta">
            <span class="rating">4.${7 + (p % 3)} (1${p}4)</span>
            <span class="stock" data-stock="${12 + ((p + tabIndex) % 20)}">Con ${12 + ((p + tabIndex) % 20)} sp</span>
          </div>
          <div class="price-row">
            <strong class="price">${price.toLocaleString('en-US')}d</strong>
            <s class="old">${oldPrice.toLocaleString('en-US')}d</s>
          </div>
          <button type="button" class="btn">Them vao gio</button>
        </div>
      </article>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<title>Storefront Bench Tab ${tabIndex + 1}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #f5f7fb; color: #161b26; }
  header { position: sticky; top: 0; z-index: 10; display: flex; align-items: center; justify-content: space-between; padding: 12px 24px; background: #ffffff; border-bottom: 1px solid #e2e8f0; }
  .brand { font-weight: 800; font-size: 18px; color: #0f172a; }
  nav { display: flex; gap: 16px; font-size: 13px; color: #475569; }
  .timer-pill { background: #dc2626; color: #fff; font-weight: 700; font-size: 12px; padding: 5px 10px; border-radius: 999px; }
  .hero { position: relative; max-width: 1180px; margin: 16px auto; border-radius: 14px; overflow: hidden; height: 280px; background: #0f172a; }
  @keyframes benchCarouselSlide {
    0%, 28% { transform: translateX(0%); }
    33%, 61% { transform: translateX(-33.3333%); }
    66%, 94% { transform: translateX(-66.6666%); }
    100% { transform: translateX(0%); }
  }
  .carousel-track { display: flex; width: 300%; height: 100%; animation: benchCarouselSlide 9s ease-in-out infinite; will-change: transform; }
  .slide { width: 33.3333%; height: 100%; position: relative; flex-shrink: 0; display: flex; align-items: center; justify-content: space-between; padding: 24px 36px; color: #fff; }
  .slide img { width: 420px; height: 224px; object-fit: cover; border-radius: 10px; border: 1px solid rgba(255,255,255,0.2); }
  .slide-copy h1 { margin: 0 0 8px; font-size: 26px; }
  .slide-copy p { margin: 0; opacity: 0.85; font-size: 14px; }
  .dots { position: absolute; bottom: 12px; left: 50%; transform: translateX(-50%); display: flex; gap: 8px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: rgba(255,255,255,0.4); }
  .dot.active { background: #fff; width: 22px; border-radius: 4px; }
  main { max-width: 1180px; margin: 0 auto 36px; padding: 0 16px; }
  .section-head { display: flex; align-items: center; justify-content: space-between; margin: 18px 0 12px; }
  .grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; display: flex; flex-direction: column; }
  .thumb-wrap { position: relative; aspect-ratio: 1 / 1; background: #eef2f7; overflow: hidden; }
  .thumb-wrap img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .badge { position: absolute; top: 8px; left: 8px; background: #ef4444; color: #fff; font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 6px; }
  .card-body { padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
  .title { margin: 0; font-size: 14px; line-height: 1.3; color: #0f172a; }
  .meta { display: flex; justify-content: space-between; font-size: 12px; color: #64748b; }
  .price-row { display: flex; align-items: baseline; gap: 8px; }
  .price { color: #b91c1c; font-size: 15px; }
  .old { color: #94a3b8; font-size: 12px; }
  .btn { margin-top: 4px; border: 0; border-radius: 8px; padding: 8px 10px; background: #0f172a; color: #fff; font-weight: 600; font-size: 12px; cursor: pointer; }
</style>
</head>
<body>
  <header>
    <div class="brand">Storefront #${tabIndex + 1}</div>
    <nav><span>Trang chu</span><span>San pham moi</span><span>Flash Sale</span><span>Bo suu tap</span><span>Lien he</span></nav>
    <div class="timer-pill">Flash Sale: <span id="countdown">02:59:59</span></div>
  </header>
  <section class="hero">
    <div class="carousel-track" id="carouselTrack">
      <div class="slide"><div class="slide-copy"><h1>Bo suu tap Mua Dong ${tabIndex + 1}</h1><p>Giam den 40% toan bo cua hang</p></div><img src="/img/hero-0.png" width="600" height="320" alt="Hero 1"/></div>
      <div class="slide"><div class="slide-copy"><h1>San pham Ban Chay</h1><p>Mien phi van chuyen don tu 299k</p></div><img src="/img/hero-1.png" width="600" height="320" alt="Hero 2"/></div>
      <div class="slide"><div class="slide-copy"><h1>Uu dai Thanh Vien</h1><p>Tich diem doi qua moi ngay</p></div><img src="/img/hero-2.png" width="600" height="320" alt="Hero 3"/></div>
    </div>
    <div class="dots" id="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>
  </section>
  <main>
    <div class="section-head">
      <h2>San pham noi bat</h2>
      <span id="liveViewers">Dang xem: ${18 + tabIndex}</span>
    </div>
    <section class="grid">${productCards}</section>
  </main>
  <script>
    (function () {
      let remaining = 10799 - ${tabIndex * 37};
      let tick = 0;
      const countdownEl = document.getElementById('countdown');
      const viewersEl = document.getElementById('liveViewers');
      const dots = Array.from(document.querySelectorAll('#dots .dot'));
      setInterval(() => {
        remaining = remaining > 0 ? remaining - 1 : 10799;
        const h = String(Math.floor(remaining / 3600)).padStart(2, '0');
        const m = String(Math.floor((remaining % 3600) / 60)).padStart(2, '0');
        const s = String(remaining % 60).padStart(2, '0');
        if (countdownEl) countdownEl.textContent = h + ':' + m + ':' + s;
        if (viewersEl) viewersEl.textContent = 'Dang xem: ' + (18 + ${tabIndex} + (remaining % 7));
      }, 1000);
      setInterval(() => {
        tick = (tick + 1) % 3;
        dots.forEach((d, idx) => d.classList.toggle('active', idx === tick));
      }, 3000);
    })();
  </script>
</body>
</html>`;
}

async function startStorefrontServers(count) {
  const assets = buildStorefrontAssets();
  const servers = [];
  for (let i = 0; i < count; i += 1) {
    const host = `127.0.0.${i + 1}`;
    const html = renderStorefrontHtml(i, assets);
    const server = http.createServer((req, res) => {
      const reqUrl = (req.url || '/').split('?')[0];
      if (reqUrl === '/' || reqUrl === '/store.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
        res.end(html);
        return;
      }
      const heroMatch = /^\/img\/hero-(\d+)\.png$/.exec(reqUrl);
      if (heroMatch) {
        const idx = Number(heroMatch[1]) % assets.heroImgs.length;
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' });
        res.end(assets.heroImgs[idx]);
        return;
      }
      const prodMatch = /^\/img\/prod-(\d+)\.png$/.exec(reqUrl);
      if (prodMatch) {
        const idx = Number(prodMatch[1]) % assets.prodImgs.length;
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' });
        res.end(assets.prodImgs[idx]);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, host, resolve);
    });
    const addr = server.address();
    servers.push({ host, port: addr.port, url: `http://${host}:${addr.port}/store.html?tab=${i}`, server });
  }
  return servers;
}

// ============================================================================
// OMP-Like Terminal Output Producer Script (written to isolated tempRoot)
// ============================================================================

function writeOmpStreamScript(tempRoot) {
  const scriptPath = path.join(tempRoot, 'omp-stream.cjs');
  const source = `'use strict';
const idx = Number(process.argv[2] || 0);
const isFocused = process.argv[3] === '1';
const targetBps = Math.max(5500, Math.min(18500, Number(process.argv[4] || 11000)));
let seed = (0x9e3779b9 + idx * 7919) >>> 0;
function rng() {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const tools = ['read_file', 'run_command', 'edit_file', 'search_web', 'grep_search'];
const files = ['src/main/index.ts', 'src/renderer/toolbar.css', 'src/main/browser/native-tab-host.ts', 'src/renderer/standalone.js'];
let lineNo = 0;
let bytesSent = 0;
const startedAt = Date.now();
let stopped = false;

if (isFocused) {
  process.stdin.setEncoding('utf8');
  let inBuf = '';
  process.stdin.on('data', (chunk) => {
    if (chunk.includes('\\x03')) {
      stopped = true;
      process.exit(0);
    }
    inBuf += chunk;
    if (inBuf.length > 4096) inBuf = inBuf.slice(-2048);
    let m;
    while ((m = /BENCHKEY(\\d+)X/.exec(inBuf)) !== null) {
      inBuf = inBuf.slice(m.index + m[0].length);
      process.stdout.write('\\r\\nBENCHACK' + m[1] + 'X\\r\\n');
    }
  });
  process.stdin.resume();
}

process.stdout.write('OMP_STREAM_READY_' + idx + '\\r\\n');

function makeOmpBurst(budgetBytes) {
  let out = '';
  while (Buffer.byteLength(out) < budgetBytes) {
    lineNo += 1;
    const sp = frames[lineNo % frames.length];
    const tool = tools[(lineNo + idx) % tools.length];
    const file = files[(lineNo * 3 + idx) % files.length];
    if (lineNo % 9 === 0) {
      out += '\\x1b[36m' + sp + ' [in_progress]\\x1b[0m \\x1b[1mAgent ' + idx + '\\x1b[0m Thinking... step=' + lineNo + ' tool=' + tool + ' path=' + file + '\\r\\n';
    } else if (lineNo % 4 === 0) {
      out += '\\x1b[32m+\\x1b[0m \\x1b[90m' + lineNo + ' |\\x1b[0m const delta_' + lineNo + ' = measureSample({ pane: ' + idx + ', status: "active" }); // verify render cadence & layout\\r\\n';
    } else {
      out += '\\x1b[33m' + sp + '\\x1b[0m [' + tool + '] scanned ' + file + ' -> ' + (120 + (lineNo % 400)) + ' lines ok (latency=' + (2 + (lineNo % 14)) + 'ms)\\r\\n';
    }
  }
  return out;
}

function scheduleNext() {
  if (stopped) return;
  const isPause = rng() < 0.25;
  if (isPause) {
    setTimeout(scheduleNext, 160 + Math.floor(rng() * 240));
    return;
  }
  const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
  const expectedBytes = elapsedSec * targetBps;
  const deficit = expectedBytes - bytesSent;
  const burstBudget = Math.max(320, Math.min(3600, Math.round(deficit > 0 ? Math.min(deficit, targetBps * 0.35) : targetBps * 0.08)));
  const chunk = makeOmpBurst(burstBudget);
  bytesSent += Buffer.byteLength(chunk);
  process.stdout.write(chunk);
  setTimeout(scheduleNext, 65 + Math.floor(rng() * 85));
}

setTimeout(scheduleNext, 80 + (idx % 10) * 15);
`;
  fs.writeFileSync(scriptPath, source, 'utf8');
  return scriptPath;
}

// ============================================================================
// Electron Worker Mode
// ============================================================================

async function runElectronWorker(opts) {
  const { createIsolatedInstance } = require('./lib/isolated-instance.cjs');
  const { app, BrowserWindow, screen, webContents: allWebContents } = require('electron');

  // IMPORTANT: Do NOT append Chromium occlusion/backgrounding switches here.
  // src/main/index.ts must decide all runtime switches for the build being measured.
  const compiledModule = (relative) => path.join(opts.compiledRoot, 'src', 'main', relative.split('/').join(path.sep));

  const isolated = createIsolatedInstance({
    prefix: 'antifan-bench20-',
    projects: [{
      projectId: 'project-00000000-0000-4000-8000-0000000000b1',
      workspaceId: 'workspace-00000000-0000-4000-8000-0000000000b1',
      capsuleId: 'capsule-bench20-0',
      name: 'Bench20',
      dir: 'project-0',
    }],
    bridgePortBase: 22500,
    bridgePortSpan: 400,
    terminalDaemon: opts.daemon,
  });

  const { tempRoot, projects } = isolated;
  const project = projects[0];
  let stagedDaemon = null;
  if (opts.daemon) {
    const treeRoot = path.resolve(opts.compiledRoot, '..');
    const staged = execFileSync(
      process.env.ANTIFAN_BENCH_NODE_BIN || 'node',
      [path.join(treeRoot, 'scripts', 'stage-daemon-host.mjs'), '--json'],
      { cwd: treeRoot, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' },
    );
    stagedDaemon = JSON.parse(staged.slice(staged.indexOf('{')));
  }

  // Install read-only chunk observers on TerminalManager & NativeTabHost BEFORE booting index.js.
  const tmMod = require(compiledModule('browser/terminal-manager.js'));
  const TM = tmMod.TerminalManager;
  const hostMod = require(compiledModule('browser/native-tab-host.js'));
  const NativeTabHost = hostMod.NativeTabHost;
  const chunkObservers = {
    promptSeen: new Set(),
    readySeen: new Set(),
    sessionBytes: new Map(),
    counting: false,
    ackMainAt: new Map(),
    focusedSid: null,
    ptyRawBytes: 0,
    ptyRawAckAt: new Map(),
  };
  const origAppendData = TM.prototype.appendData;
  TM.prototype.appendData = function observedAppendData(s, data, dataBytes, persistDelayMs) {
    if (chunkObservers.counting && chunkObservers.focusedSid && s && s.id === chunkObservers.focusedSid && typeof data === 'string') {
      chunkObservers.ptyRawBytes += typeof dataBytes === 'number' ? dataBytes : Buffer.byteLength(data, 'utf8');
      for (const m of data.matchAll(/BENCHACK(\d+)X/g)) {
        if (!chunkObservers.ptyRawAckAt.has(m[1])) {
          chunkObservers.ptyRawAckAt.set(m[1], performance.now());
        }
      }
    }
    return origAppendData.call(this, s, data, dataBytes, persistDelayMs);
  };
  const origHandleChunk = NativeTabHost.prototype.handleTerminalDataChunk;
  NativeTabHost.prototype.handleTerminalDataChunk = function observedChunk(payload) {
    if (payload && typeof payload.data === 'string' && payload.sessionId) {
      chunkObservers.promptSeen.add(payload.sessionId);
      for (const m of payload.data.matchAll(/OMP_STREAM_READY_(\d+)/g)) {
        chunkObservers.readySeen.add(Number(m[1]));
      }
      if (chunkObservers.counting) {
        const bytes = Buffer.byteLength(payload.data, 'utf8');
        chunkObservers.sessionBytes.set(payload.sessionId, (chunkObservers.sessionBytes.get(payload.sessionId) || 0) + bytes);
      }
      for (const m of payload.data.matchAll(/BENCHACK(\d+)X/g)) {
        if (!chunkObservers.ackMainAt.has(m[1])) {
          chunkObservers.ackMainAt.set(m[1], performance.now());
        }
      }
    }
    return origHandleChunk.call(this, payload);
  };

  const mainProcess = require(compiledModule('index.js'));

  const waitFor = async (predicate, desc, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      last = await predicate();
      if (last) return last;
      await sleep(100);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for ${desc} (last=${JSON.stringify(last)})`);
  };

  const waitForApi = async (wc, expr) => {
    await waitFor(async () => {
      if (!wc || wc.isDestroyed()) return false;
      try { return (await wc.executeJavaScript(expr, true)) === true; } catch { return false; }
    }, `surface API ${expr}`, 45_000);
  };

  let servers = [];
  let coverWin = null;
  let stopAgentLoops = false;
  const agentTimers = new Set();
  const terminalIds = [];
  let host = null;
  let shell = null;
  let exitCode = 1;

  try {
    servers = await startStorefrontServers(opts.agents);
    const streamScript = writeOmpStreamScript(tempRoot);

    const authority = mainProcess.projectWindowAuthority;
    await app.whenReady();

    const startup = await waitFor(
      () => authority.snapshot().find((e) => e.owner.kind === 'project') || false,
      'startup project window',
    );
    const ownerKey = startup.ownerKey;
    shell = authority.shellFor(ownerKey);
    host = authority.hostForOwner(ownerKey);
    if (!shell || !host) throw new Error(`Missing shell or host for ${ownerKey}`);

    const antiWin = shell.window;
    const workArea = screen.getPrimaryDisplay().workArea;
    const winW = Math.min(1440, Math.max(900, workArea.width - 40));
    const winH = Math.min(900, Math.max(650, workArea.height - 40));
    antiWin.setBounds({ x: workArea.x + 20, y: workArea.y + 20, width: winW, height: winH });
    antiWin.show();
    antiWin.focus();

    const toolbar = shell.toolbarView?.webContents;
    const sidebar = shell.sidebarView?.webContents;
    await waitForApi(toolbar, "typeof window.antifanToolbar === 'object' && typeof window.antifanToolbar.toggleSidebar === 'function'");
    await waitForApi(sidebar, "typeof window.antifanStandalone === 'object' && typeof window.antifanStandalone.newTerminal === 'function'");

    if (!shell.isSidebarOpen) {
      await toolbar.executeJavaScript('window.antifanToolbar.toggleSidebar()', true);
    }
    await waitFor(() => shell.isSidebarOpen === true, 'sidebar open');

    // 1. Create 20 browser tabs on local storefront servers (only tab 0 presented)
    const initialTabIds = host.getTabList().map((t) => t.id);
    const tabIds = [];
    for (let i = 0; i < opts.agents; i += 1) {
      const id = host.createTab(servers[i].url, i === 0, { plane: 'user' });
      if (!id) throw new Error(`createTab failed at index ${i}`);
      tabIds.push(id);
    }
    for (const oldId of initialTabIds) {
      if (!tabIds.includes(oldId)) {
        try { host.closeTab(oldId); } catch {}
      }
    }
    if (host.getTabList().length !== opts.agents) {
      throw new Error(`Expected ${opts.agents} tabs, got ${host.getTabList().length}`);
    }

    // Wait for all 20 tabs to finish loading local storefront HTML + images + CSS animation
    await waitFor(() => {
      for (const id of tabIds) {
        const wc = host.getTabWebContents(id, 'desktop');
        if (!wc || wc.isDestroyed() || wc.isLoading()) return false;
      }
      return true;
    }, 'all 20 tabs finish loading', 60_000);

    let loadedTabs = 0;
    for (const id of tabIds) {
      const wc = host.getTabWebContents(id, 'desktop');
      const ok = await wc.executeJavaScript(`(() => {
        const imgs = Array.from(document.images);
        const imgsOk = imgs.length >= 16 && imgs.every((im) => im.complete && im.naturalWidth > 0);
        const anims = document.getAnimations({ subtree: true });
        return document.readyState === 'complete' && imgsOk && anims.length >= 1;
      })()`, true).catch(() => false);
      if (ok) loadedTabs += 1;
      await host.ensureAgentBrowserInjected(id, 'desktop');
    }
    host.switchTab(tabIds[0], { plane: 'user' });
    host.applyTabThrottling();

    // 2. Create 20 terminal panes and launch OMP-like output producer in each PTY
    const existingTerms = await waitFor(async () => {
      const list = await sidebar.executeJavaScript('window.antifanStandalone.listTerminals()', true);
      return Array.isArray(list) && list.length > 0 ? list : false;
    }, 'initial terminal session');
    for (const s of existingTerms) {
      if (s?.id && !terminalIds.includes(s.id) && terminalIds.length < opts.agents) {
        terminalIds.push(s.id);
      }
    }
    while (terminalIds.length < opts.agents) {
      const created = await sidebar.executeJavaScript(`window.antifanStandalone.newTerminal(${JSON.stringify(project.path)})`, true);
      if (typeof created !== 'string' || !created) {
        throw new Error(`newTerminal returned ${JSON.stringify(created)} at count=${terminalIds.length}`);
      }
      if (!terminalIds.includes(created)) terminalIds.push(created);
    }

    // Cycle briefly through terminals once to match user-opened pool state, then focus terminal 0
    for (let i = 1; i < terminalIds.length; i += 1) {
      await sidebar.executeJavaScript(`window.antifanStandalone.switchTerminal(${JSON.stringify(terminalIds[i])})`, true);
      await sleep(35);
    }
    await sidebar.executeJavaScript(`window.antifanStandalone.switchTerminal(${JSON.stringify(terminalIds[0])})`, true);
    await sleep(300);

    // Wait for every PowerShell prompt before issuing producer command
    await waitFor(
      () => terminalIds.every((id) => chunkObservers.promptSeen.has(id)),
      'all 20 PTY prompts',
      45_000,
    );
    await sleep(2500);

    const nodeBin = process.env.ANTIFAN_BENCH_NODE_BIN || 'node';
    const rateRng = mulberry32(0x517cc1b7);
    const targetBpsByIndex = [];
    for (let i = 0; i < opts.agents; i += 1) {
      // Spread per-terminal rates deterministically within 7-17 KB/s (safely inside 5-20 KB/s).
      const targetBps = i === 0 ? 12000 : Math.round(7000 + rateRng() * 10000);
      targetBpsByIndex.push(targetBps);
      const isFocused = i === 0 ? 1 : 0;
      const cmd = `& ${JSON.stringify(nodeBin)} ${JSON.stringify(streamScript)} ${i} ${isFocused} ${targetBps}\r`;
      await sidebar.executeJavaScript(
        `window.antifanStandalone.sendTerminalInputTo(${JSON.stringify(terminalIds[i])}, ${JSON.stringify(cmd)})`,
        true,
      );
      await sleep(40);
    }

    await waitFor(
      () => chunkObservers.readySeen.size === opts.agents,
      `all ${opts.agents} OMP stream producers ready`,
      60_000,
    );

    // 3. Variant setup: "covered" spawns another non-AntiFan window partially covering AntiFan
    let coverInfo = null;
    let coverWcId = null;
    if (opts.variant === 'covered') {
      const b = antiWin.getBounds();
      const coverBounds = {
        x: b.x + Math.round(b.width * 0.15),
        y: b.y + Math.round(b.height * 0.08),
        width: Math.round(b.width * 0.85),
        height: Math.round(b.height * 0.88),
      };
      coverWin = new BrowserWindow({
        ...coverBounds,
        show: false,
        backgroundColor: '#1e222a',
        title: 'Bench Cover Window',
        webPreferences: {
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      });
      await coverWin.loadURL('data:text/html,<!doctype html><html><body style="margin:0;background:#1e222a;color:#9aa4b2;font-family:system-ui;padding:24px;"><h3>Benchmark Covering Window (Static)</h3></body></html>');
      coverWin.show();
      coverWin.focus();
      coverWcId = coverWin.webContents.id;
      await sleep(300);

      const actualAnti = antiWin.getBounds();
      const actualCover = coverWin.getBounds();
      const ix = Math.max(0, Math.min(actualAnti.x + actualAnti.width, actualCover.x + actualCover.width) - Math.max(actualAnti.x, actualCover.x));
      const iy = Math.max(0, Math.min(actualAnti.y + actualAnti.height, actualCover.y + actualCover.height) - Math.max(actualAnti.y, actualCover.y));
      const overlapPct = round2(((ix * iy) / Math.max(1, actualAnti.width * actualAnti.height)) * 100);
      coverInfo = {
        antiBounds: actualAnti,
        coverBounds: actualCover,
        overlapPct,
        antiWinFocused: antiWin.isFocused(),
        coverWinFocused: coverWin.isFocused(),
      };
    }

    // 4. Arm echo probe on focused terminal (terminalIds[0]) inside sidebarView
    const focusedSid = terminalIds[0];
    await sidebar.executeJavaScript(`(() => {
      const api = window.antifanStandalone;
      if (window.__benchEchoUnsub) { try { window.__benchEchoUnsub(); } catch {} }
      const state = {
        sid: ${JSON.stringify(focusedSid)},
        sent: new Map(),
        ipcAck: new Map(),
        paintAck: new Map(),
      };
      window.__benchEcho = state;
      window.__benchEchoUnsub = api.onTerminalData((payload) => {
        if (!payload || payload.sessionId !== state.sid) return;
        const text = String(payload.data || '');
        const now = performance.now();
        for (const m of text.matchAll(/BENCHACK(\\d+)X/g)) {
          const id = m[1];
          if (!state.ipcAck.has(id)) {
            state.ipcAck.set(id, now);
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => {
                if (!state.paintAck.has(id)) state.paintAck.set(id, performance.now());
              });
            }
          }
        }
      });
      window.__benchSendKey = (id) => {
        state.sent.set(String(id), performance.now());
        api.sendTerminalInputTo(state.sid, 'BENCHKEY' + id + 'X\\r');
      };
      return true;
    })()`, true);

    // Warm-up echo probe (verifies pipe works before sampling)
    await sidebar.executeJavaScript('window.__benchSendKey(0)', true);
    await waitFor(
      () => sidebar.executeJavaScript('window.__benchEcho.ipcAck.has("0")', true).catch(() => false),
      'warm-up echo BENCHACK0X',
      20_000,
    );

    // 5. Start realistic agent-working cadence on all 20 tabs (1-3 s working every 5-15 s)
    const automationHost = host.getAutomationHost();
    let agentWorkingBegins = 0;
    let agentWorkingEnds = 0;
    const activeWorkingSet = new Set();

    for (let i = 0; i < tabIds.length; i += 1) {
      const tabId = tabIds[i];
      const rng = mulberry32(0x20a6e000 + i * 977);
      const initialDelayMs = Math.floor(rng() * 9000);

      const scheduleTimer = (fn, delayMs) => {
        const t = setTimeout(() => {
          agentTimers.delete(t);
          if (!stopAgentLoops) fn();
        }, delayMs);
        agentTimers.add(t);
      };

      const stepCycle = () => {
        if (stopAgentLoops) return;
        const workMs = 1000 + Math.floor(rng() * 2000); // 1-3 s
        try {
          automationHost.beginTabAgentWorking(tabId);
          agentWorkingBegins += 1;
          activeWorkingSet.add(tabId);
        } catch {}

        scheduleTimer(() => {
          try {
            automationHost.endTabAgentWorking(tabId);
            agentWorkingEnds += 1;
            activeWorkingSet.delete(tabId);
          } catch {}
          const idleMs = 5000 + Math.floor(rng() * 10000); // 5-15 s
          scheduleTimer(stepCycle, idleMs);
        }, workMs);
      };

      scheduleTimer(stepCycle, initialDelayMs);
    }

    if (opts.warmup > 0) {
      console.log(`[bench-20] [${opts.variant}] warming up for ${opts.warmup}s...`);
      await sleep(opts.warmup * 1000);
    }

    // 6. Measurement window (60s)
    console.log(`[bench-20] [${opts.variant}] measuring for ${opts.seconds}s...`);
    const focusedTabWc = host.getTabWebContents(tabIds[0], 'desktop');
    const cpuCores = Math.max(1, os.cpus().length);

    const resolvePidKinds = () => {
      const pidMap = new Map();
      const addRole = (wc, kind, detail) => {
        if (!wc || wc.isDestroyed()) return;
        let pid = 0;
        try { pid = wc.getOSProcessId(); } catch { return; }
        if (!pid) return;
        let entry = pidMap.get(pid);
        if (!entry) {
          entry = { kinds: new Set(), detail: [] };
          pidMap.set(pid, entry);
        }
        entry.kinds.add(kind);
        if (detail && !entry.detail.includes(detail)) entry.detail.push(detail);
      };

      if (coverWin && !coverWin.isDestroyed()) {
        addRole(coverWin.webContents, 'cover', 'cover');
      }
      addRole(shell.sidebarView?.webContents, 'terminal-window', 'sidebar');
      addRole(shell.toolbarView?.webContents, 'toolbar', 'toolbar');
      addRole(shell.frameBackdropView?.webContents, 'frame-backdrop', 'frame-backdrop');

      for (const tab of host.getTabList()) {
        const wc = host.getTabWebContents(tab.id, 'desktop');
        addRole(wc, 'tabs', tab.id.slice(0, 8));
      }

      for (const wc of allWebContents.getAllWebContents()) {
        if (wc.isDestroyed()) continue;
        if (coverWcId && wc.id === coverWcId) continue;
        let pid = 0;
        try { pid = wc.getOSProcessId(); } catch { continue; }
        if (!pid || pidMap.has(pid)) continue;
        addRole(wc, 'other-renderer', wc.getType());
      }
      return pidMap;
    };

    const classifyMetric = (m, pidKinds) => {
      if (m.type === 'Browser') return 'main';
      if (m.type === 'GPU') return 'gpu';
      if (m.type === 'Utility') return 'utility';
      if (m.type !== 'Tab') return 'other';

      const info = pidKinds.get(m.pid);
      if (!info) return 'other';
      const kinds = info.kinds;
      if (kinds.has('cover') && kinds.size === 1) return 'cover';
      const chromeKinds = ['terminal-window', 'toolbar', 'frame-backdrop'].filter((k) => kinds.has(k));
      if (chromeKinds.length === 1 && kinds.size === 1) return chromeKinds[0];
      if (chromeKinds.length > 1 && !kinds.has('tabs')) return 'chrome-shared';
      if (kinds.has('tabs') && chromeKinds.length === 0) return 'tabs';
      return 'other';
    };

    // Start rAF counter on focused tab
    await focusedTabWc.executeJavaScript(`(() => {
      window.__benchFps = { running: true, startTs: performance.now(), lastTs: 0, totalFrames: 0, deltas: [], secCounts: Object.create(null) };
      const tick = (ts) => {
        const st = window.__benchFps;
        if (!st || !st.running) return;
        st.totalFrames += 1;
        if (st.lastTs > 0) st.deltas.push(ts - st.lastTs);
        st.lastTs = ts;
        const sec = Math.floor((ts - st.startTs) / 1000);
        st.secCounts[sec] = (st.secCounts[sec] || 0) + 1;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return true;
    })()`, true);

    // Clear counters & prime getAppMetrics()
    chunkObservers.focusedSid = focusedSid;
    chunkObservers.ptyRawBytes = 0;
    chunkObservers.ptyRawAckAt.clear();
    chunkObservers.sessionBytes.clear();
    chunkObservers.ackMainAt.clear();
    chunkObservers.counting = true;
    await sidebar.executeJavaScript('window.__benchEcho.sent.clear(); window.__benchEcho.ipcAck.clear(); window.__benchEcho.paintAck.clear(); true', true);

    const loop = monitorEventLoopDelay({ resolution: 5 });
    loop.enable();

    const primerMetrics = app.getAppMetrics();
    const cumStartMs = performance.now();
    const initialCumByPid = new Map();
    for (const m of primerMetrics) {
      if (typeof m.cpu?.cumulativeCPUUsage === 'number') {
        initialCumByPid.set(m.pid, { cum: m.cpu.cumulativeCPUUsage, type: m.type });
      }
    }

    const cpuSeries = new Map();
    const lastProcsByKind = new Map();
    const kindNotes = new Map();
    const gpuPrivateSamples = [];
    const gpuWorkingSetSamples = [];
    const workingTabCounts = [];
    const bpDiag = {
      backpressurePausedTicks: 0,
      maxUnackedBytes: 0,
      maxPendingEmitQueue: 0,
      maxPendingEmitBytes: 0,
    };
    let lastMetrics = primerMetrics;
    let lastPidKinds = resolvePidKinds();
    let lastSampleAtMs = cumStartMs;

    const sampleMetricsOnce = () => {
      const metrics = app.getAppMetrics();
      lastMetrics = metrics;
      const pidKinds = resolvePidKinds();
      lastPidKinds = pidKinds;

      const tickSums = new Map();
      const tickProcs = new Map();
      let gpuPriv = 0;
      let gpuWs = 0;
      let totalAntiFan = 0;

      for (const m of metrics) {
        const kind = classifyMetric(m, pidKinds);
        if (kind === 'cover') continue;
        const cpuPct = (m.cpu?.percentCPUUsage ?? 0) * cpuCores;
        tickSums.set(kind, (tickSums.get(kind) || 0) + cpuPct);
        tickProcs.set(kind, (tickProcs.get(kind) || 0) + 1);
        totalAntiFan += cpuPct;

        if (kind === 'chrome-shared') {
          const info = pidKinds.get(m.pid);
          kindNotes.set('chrome-shared', `PID ${m.pid} hosts [${Array.from(info.kinds).join(', ')}]`);
        }
        if (m.type === 'GPU') {
          gpuPriv += (m.memory?.privateBytes ?? m.memory?.workingSetSize ?? 0) / 1024;
          gpuWs += (m.memory?.workingSetSize ?? 0) / 1024;
        }
      }
      tickSums.set('totalAntiFan', totalAntiFan);
      tickProcs.set('totalAntiFan', Array.from(tickProcs.values()).reduce((a, b) => a + b, 0));

      const trackedKinds = ['main', 'gpu', 'terminal-window', 'toolbar', 'frame-backdrop', 'chrome-shared', 'tabs', 'utility', 'other', 'totalAntiFan'];
      for (const k of trackedKinds) {
        if (!tickSums.has(k) && (k === 'chrome-shared' || k === 'other' || k === 'utility')) {
          if (!cpuSeries.has(k)) continue;
        }
        if (!cpuSeries.has(k)) cpuSeries.set(k, []);
        cpuSeries.get(k).push(tickSums.get(k) || 0);
        lastProcsByKind.set(k, tickProcs.get(k) || 0);
      }

      try {
        const fsSess = TM.getInstance?.()?.getSession?.(focusedSid);
        if (fsSess) {
          if (fsSess.pausedForBackpressure) bpDiag.backpressurePausedTicks += 1;
          bpDiag.maxUnackedBytes = Math.max(bpDiag.maxUnackedBytes, fsSess.unackedBytes || 0);
          bpDiag.maxPendingEmitQueue = Math.max(bpDiag.maxPendingEmitQueue, fsSess.pendingEmitQueue?.length || 0);
          bpDiag.maxPendingEmitBytes = Math.max(bpDiag.maxPendingEmitBytes, fsSess.pendingEmitBytes || 0);
        }
      } catch {}

      gpuPrivateSamples.push(gpuPriv);
      gpuWorkingSetSamples.push(gpuWs);
      workingTabCounts.push(activeWorkingSet.size);
      lastSampleAtMs = performance.now();
    };

    const measureStartMs = performance.now();
    const windowMs = opts.seconds * 1000;
    let nextSampleMs = measureStartMs + opts.intervalMs;
    let nextEchoMs = measureStartMs + 200;
    let echoSeq = 0;
    const mainEchoSentAt = new Map();

    while (true) {
      const now = performance.now();
      if (now >= measureStartMs + windowMs) break;

      if (now >= nextEchoMs) {
        echoSeq += 1;
        const seq = echoSeq;
        mainEchoSentAt.set(String(seq), performance.now());
        // Trigger send without blocking the sample schedule
        sidebar.executeJavaScript(`window.__benchSendKey(${seq})`, true).catch(() => {});
        nextEchoMs += 250;
      }

      if (now >= nextSampleMs) {
        sampleMetricsOnce();
        nextSampleMs += opts.intervalMs;
      }

      const sleepFor = Math.max(10, Math.min(50, Math.min(nextEchoMs, nextSampleMs) - performance.now()));
      await sleep(sleepFor);
    }

    if (performance.now() - lastSampleAtMs >= 100) {
      sampleMetricsOnce();
    }
    const cumElapsedSec = (performance.now() - cumStartMs) / 1000;
    const elapsedSec = (performance.now() - measureStartMs) / 1000;
    loop.disable();
    chunkObservers.counting = false;

    // Wait briefly for the last keystroke echo + rAF before reading
    await sleep(400);

    // Stop rAF counter and collect focused tab FPS
    const fpsRaw = await focusedTabWc.executeJavaScript(`(() => {
      const st = window.__benchFps;
      if (!st) return null;
      st.running = false;
      const elapsedMs = Math.max(1, (st.lastTs || performance.now()) - st.startTs);
      return { totalFrames: st.totalFrames, elapsedMs, deltas: st.deltas, secCounts: st.secCounts };
    })()`, true);

    const echoRaw = await sidebar.executeJavaScript(`(() => {
      const st = window.__benchEcho;
      if (!st) return { sent: [], ipcAck: [], paintAck: [] };
      return {
        sent: Array.from(st.sent.entries()),
        ipcAck: Array.from(st.ipcAck.entries()),
        paintAck: Array.from(st.paintAck.entries()),
      };
    })()`, true);

    // Stop agent loops & producers cleanly
    stopAgentLoops = true;
    for (const t of agentTimers) clearTimeout(t);
    agentTimers.clear();
    try { host.clearAllAgentWorking(); } catch {}

    // Compute cumulativeCPUUsage cross-check per bucket over the window
    const cumByKind = new Map();
    for (const m of lastMetrics) {
      const kind = classifyMetric(m, lastPidKinds);
      if (kind === 'cover') continue;
      const init = initialCumByPid.get(m.pid);
      if (init && typeof m.cpu?.cumulativeCPUUsage === 'number' && cumElapsedSec > 0) {
        const pct = ((m.cpu.cumulativeCPUUsage - init.cum) / cumElapsedSec) * 100;
        cumByKind.set(kind, (cumByKind.get(kind) || 0) + pct);
        cumByKind.set('totalAntiFan', (cumByKind.get('totalAntiFan') || 0) + pct);
      }
    }

    // Build cpuByKind summary
    const cpuByKind = {};
    for (const [kind, samples] of cpuSeries.entries()) {
      const procs = lastProcsByKind.get(kind) || 0;
      if (procs === 0 && samples.every((x) => x === 0) && !['terminal-window', 'toolbar', 'frame-backdrop'].includes(kind)) {
        continue;
      }
      let note = kindNotes.get(kind) || '';
      if (procs === 0 && ['terminal-window', 'toolbar', 'frame-backdrop'].includes(kind) && cpuSeries.has('chrome-shared')) {
        note = 'Shared inside chrome-shared (file://)';
      } else if (kind === 'tabs') {
        note = `${procs} tab renderer PID(s) for ${opts.agents} tabs`;
      }
      cpuByKind[kind] = {
        procsLast: procs,
        cpuPct: summarize(samples),
        cumulativeMeanPct: cumByKind.has(kind) ? round2(cumByKind.get(kind)) : null,
        note,
      };
    }

    // Echo latency summaries
    const ipcSentMap = new Map(echoRaw.sent);
    const ipcAckMap = new Map(echoRaw.ipcAck);
    const paintAckMap = new Map(echoRaw.paintAck);
    const ipcLatencies = [];
    const paintLatencies = [];
    const mainHopLatencies = [];
    const ptyRawLatencies = [];
    const echoSamplesDetail = [];
    let echoLost = 0;

    for (const [id, sentAt] of ipcSentMap.entries()) {
      const ackAt = ipcAckMap.get(id);
      let ipcMs = null;
      if (ackAt === undefined) {
        echoLost += 1;
      } else {
        ipcMs = round2(ackAt - sentAt);
        ipcLatencies.push(ackAt - sentAt);
        const paintAt = paintAckMap.get(id);
        if (paintAt !== undefined) paintLatencies.push(paintAt - sentAt);
      }
      const mainSent = mainEchoSentAt.get(id);
      const mainAck = chunkObservers.ackMainAt.get(id);
      const ptyAck = chunkObservers.ptyRawAckAt.get(id);
      const mainHopMs = (mainSent !== undefined && mainAck !== undefined) ? round2(mainAck - mainSent) : null;
      const ptyRawMs = (mainSent !== undefined && ptyAck !== undefined) ? round2(ptyAck - mainSent) : null;
      if (mainHopMs !== null) mainHopLatencies.push(mainAck - mainSent);
      if (ptyRawMs !== null) ptyRawLatencies.push(ptyAck - mainSent);
      echoSamplesDetail.push({ seq: Number(id), ptyRawMs, mainHopMs, ipcMs });
    }
    echoSamplesDetail.sort((a, b) => (b.ipcMs ?? b.ptyRawMs ?? -1) - (a.ipcMs ?? a.ptyRawMs ?? -1));
    const focusedTerminalDiag = {
      ptyRawKBps: round2(chunkObservers.ptyRawBytes / 1024 / Math.max(0.1, elapsedSec)),
      backpressurePausedTicks: bpDiag.backpressurePausedTicks,
      maxUnackedBytes: bpDiag.maxUnackedBytes,
      maxPendingEmitQueue: bpDiag.maxPendingEmitQueue,
      maxPendingEmitBytes: bpDiag.maxPendingEmitBytes,
      ptyRawEchoMs: summarize(ptyRawLatencies),
      slowestEchoSamples: echoSamplesDetail.slice(0, 5),
    };

    // Focused tab FPS summary
    const fullSecCounts = [];
    if (fpsRaw && fpsRaw.secCounts) {
      const maxSec = Math.floor(opts.seconds) - 1;
      for (let s = 1; s < maxSec; s += 1) {
        fullSecCounts.push(fpsRaw.secCounts[String(s)] || 0);
      }
    }
    const sortedFullSec = [...fullSecCounts].sort((a, b) => a - b);

    // Per-terminal measured KB/s
    const terminalRates = terminalIds.map((id, i) => {
      const bytes = chunkObservers.sessionBytes.get(id) || 0;
      return {
        index: i,
        sessionId: id,
        targetKBps: round2(targetBpsByIndex[i] / 1024),
        measuredKBps: round2(bytes / 1024 / Math.max(0.1, elapsedSec)),
      };
    });
    const measuredKbpsVals = terminalRates.map((r) => r.measuredKBps);

    const nsToMs = (ns) => round2(ns / 1e6);
    const runtimeSwitches = {
      calculateNativeWinOcclusionDisabled: app.commandLine.getSwitchValue('disable-features').includes('CalculateNativeWinOcclusion'),
      disableBackgroundingOccludedWindows: app.commandLine.hasSwitch('disable-backgrounding-occluded-windows'),
      processPerSite: app.commandLine.hasSwitch('process-per-site'),
      rendererProcessLimit: app.commandLine.getSwitchValue('renderer-process-limit') || null,
    };

    const result = {
      variant: opts.variant,
      agents: opts.agents,
      warmupSeconds: opts.warmup,
      windowSeconds: round2(elapsedSec),
      intervalMs: opts.intervalMs,
      daemon: opts.daemon,
      stagedDaemon,
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      gpuFeatureStatus: app.getGPUFeatureStatus(),
      runtimeSwitches,
      windowState: {
        antiBounds: antiWin.getBounds(),
        antiWinFocused: antiWin.isFocused(),
      },
      coverInfo,
      selfCheck: {
        terminalCount: terminalIds.length,
        streamingTerminals: terminalRates.filter((r) => r.measuredKBps >= 3).length,
        terminalRateKBps: {
          mean: summarize(measuredKbpsVals).mean,
          min: measuredKbpsVals.length ? Math.min(...measuredKbpsVals) : null,
          max: measuredKbpsVals.length ? Math.max(...measuredKbpsVals) : null,
        },
        terminalRates,
        tabCount: host.getTabList().length,
        loadedTabs,
        hibernatedTabsEnd: host.getTabList().filter((t) => t.hibernated === true).length,
        agentWorkingBegins,
        agentWorkingEnds,
        concurrentWorkingTabs: summarize(workingTabCounts),
        focusedTerminalDiag,
      },
      metrics: {
        cpuByKind,
        gpuMemoryMB: {
          privateBytes: summarize(gpuPrivateSamples),
          workingSet: summarize(gpuWorkingSetSamples),
        },
        mainEventLoopDelayMs: {
          p50: nsToMs(loop.percentile(50)),
          p95: nsToMs(loop.percentile(95)),
          p99: nsToMs(loop.percentile(99)),
          max: nsToMs(loop.max),
        },
        keystrokeEchoLatencyMs: {
          samples: ipcLatencies.length,
          lost: echoLost,
          ipc: summarize(ipcLatencies),
          paint: summarize(paintLatencies),
          mainHop: summarize(mainHopLatencies),
        },
        focusedTabFps: {
          totalFrames: fpsRaw?.totalFrames ?? 0,
          mean: fpsRaw ? round2(fpsRaw.totalFrames / (fpsRaw.elapsedMs / 1000)) : null,
          p05_1s: percentile(sortedFullSec, 5),
          min_1s: sortedFullSec.length ? sortedFullSec[0] : null,
          max_1s: sortedFullSec.length ? sortedFullSec[sortedFullSec.length - 1] : null,
          frameDeltaMs: summarize(fpsRaw?.deltas || []),
        },
      },
    };

    if (!opts.resultFile) throw new Error('Missing --result-file in --worker mode');
    fs.writeFileSync(opts.resultFile, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    exitCode = 0;
  } finally {
    stopAgentLoops = true;
    for (const t of agentTimers) clearTimeout(t);
    agentTimers.clear();

    // Send Ctrl+C to every spawned producer in our PTYs
    try {
      const tmMod = require(compiledModule('browser/terminal-manager.js'));
      const tm = tmMod.TerminalManager.getInstance();
      for (const sid of terminalIds) {
        try { tm.writeTo(sid, '\x03'); } catch {}
      }
    } catch {}
    await sleep(400);

    for (const s of servers) {
      try { s.server.close(); } catch {}
    }
    if (coverWin && !coverWin.isDestroyed()) {
      try { coverWin.destroy(); } catch {}
    }

    const daemonPids = probeDaemonPids(tempRoot);
    stopProbeDaemon(daemonPids);
    for (let i = 0; i < 40 && daemonPids.some((pid) => isAlive(pid)); i += 1) await sleep(100);

    for (const win of BrowserWindow.getAllWindows()) {
      try { win.destroy(); } catch {}
    }
    await sleep(300);
    isolated.dispose();
    app.exit(exitCode);
  }
}

function probeDaemonPids(tempRoot) {
  const pids = [];
  const stack = [tempRoot];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name === 'daemon-handshake.json' || entry.name === 'daemon.json') {
        try {
          const pid = Number(JSON.parse(fs.readFileSync(full, 'utf8')).pid);
          if (Number.isInteger(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
        } catch {}
      }
    }
  }
  return pids;
}

function stopProbeDaemon(pids) {
  for (const pid of pids) killProcessTree(pid);
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// ============================================================================
// Entrypoint
// ============================================================================

try {
  const opts = parseCliArgs(process.argv.slice(2));
  if (IS_ELECTRON_WORKER) {
    runElectronWorker(opts).catch((err) => {
      console.error(`[bench-20] WORKER FAILED: ${err && err.stack ? err.stack : err}`);
      try {
        require('electron').app.exit(1);
      } catch {
        process.exit(1);
      }
    });
  } else {
    runOrchestrator(opts).catch((err) => {
      console.error(`[bench-20] FAILED: ${err && err.stack ? err.stack : err}`);
      process.exit(1);
    });
  }
} catch (err) {
  console.error(`[bench-20] FATAL: ${err && err.stack ? err.stack : err}`);
  if (process.versions.electron) {
    try { require('electron').app.exit(1); } catch { process.exit(1); }
  } else {
    process.exit(1);
  }
}
