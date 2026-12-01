#!/usr/bin/env node
/**
 * Repeatable GPU & renderer CPU benchmark for AntiFan's agent-activity CSS animations
 * and in-page cursor glow.
 *
 * Self-contained ESM launcher + Electron worker:
 *   - Node side exports `HEAD` assets via `git show HEAD:<path>` into a temp dir when
 *     benchmarking baseline/compare, spawns isolated `node_modules/electron`, and prints
 *     a single-run or side-by-side comparison table (plus optional JSON).
 *   - Electron side opens N visible BrowserWindows/WebContentsViews loading local file://
 *     pages wired to the exact CSS selectors from <css-root>, verifies running animations,
 *     and samples `app.getAppMetrics()` after warm-up.
 *
 * Usage:
 *   node scripts/bench-agent-animation-gpu.mjs [options]
 *
 * Options:
 *   --panes <N>              Number of visible panes/windows (default: 10)
 *   --seconds <S>            Sampling duration in seconds after warmup (default: 15)
 *   --warmup <W>             Warmup duration in seconds before sampling (default: 3)
 *   --interval-ms <ms>       app.getAppMetrics() polling interval in ms (default: 500)
 *   --css-root <dir>         Read CSS + agent-browser.ts from <dir> (single run)
 *   --mode <compare|head|worktree>
 *                            Benchmark mode (default: compare, or single if --css-root set)
 *   --window-mode <windows|views>
 *                            Open N staggered BrowserWindows or 1 window with N WebContentsViews
 *                            (default: windows)
 *   --json [path]            With no path (or followed by --flag), print JSON only to stdout;
 *                            with <path>, print text summary and write JSON to <path>
 */
import { createRequire } from 'node:module';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const TARGET_FILES = [
  'src/renderer/frame-backdrop.css',
  'src/renderer/standalone.css',
  'src/renderer/standalone-overrides.css',
  'src/renderer/toolbar.css',
  'src/main/browser/agent-browser.ts',
];

function parseCliArgs(argv) {
  const opts = {
    electronWorker: false,
    panes: 10,
    seconds: 15,
    warmup: 3,
    intervalMs: 500,
    cssRoot: null,
    mode: null,
    windowMode: 'windows',
    jsonStdout: false,
    jsonPath: null,
    resultFile: null,
    userDataDir: null,
    label: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--electron-worker') {
      opts.electronWorker = true;
    } else if (arg === '--panes') {
      opts.panes = parsePositiveInt(argv[++i], '--panes');
    } else if (arg === '--seconds') {
      opts.seconds = parsePositiveNumber(argv[++i], '--seconds');
    } else if (arg === '--warmup') {
      opts.warmup = parseNonNegativeNumber(argv[++i], '--warmup');
    } else if (arg === '--interval-ms') {
      opts.intervalMs = parsePositiveInt(argv[++i], '--interval-ms');
    } else if (arg === '--css-root') {
      opts.cssRoot = requireFlagValue(argv[++i], '--css-root');
    } else if (arg === '--mode') {
      const val = requireFlagValue(argv[++i], '--mode');
      if (!['compare', 'head', 'worktree'].includes(val)) {
        throw new Error(`Invalid --mode "${val}". Expected compare, head, or worktree.`);
      }
      opts.mode = val;
    } else if (arg === '--window-mode') {
      const val = requireFlagValue(argv[++i], '--window-mode');
      if (!['windows', 'views'].includes(val)) {
        throw new Error(`Invalid --window-mode "${val}". Expected windows or views.`);
      }
      opts.windowMode = val;
    } else if (arg === '--json') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        opts.jsonStdout = true;
      } else {
        opts.jsonPath = next;
        i += 1;
      }
    } else if (arg === '--result-file') {
      opts.resultFile = requireFlagValue(argv[++i], '--result-file');
    } else if (arg === '--user-data-dir') {
      opts.userDataDir = requireFlagValue(argv[++i], '--user-data-dir');
    } else if (arg.startsWith('--user-data-dir=')) {
      opts.userDataDir = requireFlagValue(arg.slice('--user-data-dir='.length), '--user-data-dir');
    } else if (arg === '--label') {
      opts.label = requireFlagValue(argv[++i], '--label');
    } else if (arg === '--help' || arg === '-h') {
      printUsageAndExit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.electronWorker && !opts.mode) {
    opts.mode = opts.cssRoot ? 'custom' : 'compare';
  }
  return opts;
}

function requireFlagValue(val, flag) {
  if (!val || val.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

function parsePositiveInt(raw, flag) {
  const n = Number.parseInt(requireFlagValue(raw, flag), 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid integer for ${flag}: ${raw}`);
  }
  return n;
}

function parsePositiveNumber(raw, flag) {
  const n = Number.parseFloat(requireFlagValue(raw, flag));
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid positive number for ${flag}: ${raw}`);
  }
  return n;
}

function parseNonNegativeNumber(raw, flag) {
  const n = Number.parseFloat(requireFlagValue(raw, flag));
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid non-negative number for ${flag}: ${raw}`);
  }
  return n;
}

function printUsageAndExit(code) {
  console.log(`Usage: node scripts/bench-agent-animation-gpu.mjs [options]

Options:
  --panes <N>                    Visible panes/windows count (default: 10)
  --seconds <S>                  Sample window in seconds after warmup (default: 15)
  --warmup <W>                   Warmup seconds before sampling (default: 3)
  --interval-ms <ms>             Sample interval in ms (default: 500)
  --css-root <dir>               Read CSS & agent-browser.ts from <dir>
  --mode <compare|head|worktree> Mode (default: compare, or single when --css-root is set)
  --window-mode <windows|views>  N BrowserWindows vs 1 window with N WebContentsViews (default: windows)
  --json [path]                  Print JSON only (no path) or write JSON to <path>
`);
  process.exit(code);
}

function extractTemplateAssignment(source, anchorRegex) {
  const match = anchorRegex.exec(source);
  if (!match) return null;
  let idx = match.index + match[0].length;
  while (idx < source.length && /\s/.test(source[idx])) idx += 1;

  if (source.startsWith('\\`', idx)) {
    idx += 2;
    const end = source.indexOf('\\`', idx);
    if (end === -1) return null;
    return source.slice(idx, end).replace(/\\([`$\\])/g, '$1');
  }

  const quote = source[idx];
  if (quote === '`' || quote === '\'' || quote === '"') {
    idx += 1;
    let end = idx;
    while (end < source.length) {
      if (source[end] === '\\') {
        end += 2;
        continue;
      }
      if (source[end] === quote) break;
      end += 1;
    }
    if (end >= source.length) return null;
    return source.slice(idx, end).replace(/\\([`'"$\\])/g, '$1');
  }

  return null;
}

function extractCursorArtifacts(cssRoot) {
  const agentBrowserPath = path.join(cssRoot, 'src', 'main', 'browser', 'agent-browser.ts');
  if (!fs.existsSync(agentBrowserPath)) {
    throw new Error(`Missing required file: ${agentBrowserPath}`);
  }
  const source = fs.readFileSync(agentBrowserPath, 'utf8');
  const styleText = extractTemplateAssignment(source, /style\.textContent\s*=/);
  if (!styleText) {
    throw new Error(`Failed to extract cursor overlay <style> from ${agentBrowserPath}`);
  }
  const cursorInnerHtml = extractTemplateAssignment(source, /cur\.innerHTML\s*=/);
  if (!cursorInnerHtml) {
    throw new Error(`Failed to extract cursor innerHTML from ${agentBrowserPath}`);
  }
  return { styleText, cursorInnerHtml };
}

function verifyCssRoot(cssRoot) {
  const missing = TARGET_FILES.filter((rel) => !fs.existsSync(path.join(cssRoot, rel)));
  if (missing.length > 0) {
    throw new Error(`css-root "${cssRoot}" is missing required files: ${missing.join(', ')}`);
  }
}

function writeBenchFixtures(cssRoot, htmlDir) {
  verifyCssRoot(cssRoot);
  const { styleText, cursorInnerHtml } = extractCursorArtifacts(cssRoot);

  const toolbarCssUrl = pathToFileURL(path.join(cssRoot, 'src/renderer/toolbar.css')).href;
  const standaloneCssUrl = pathToFileURL(path.join(cssRoot, 'src/renderer/standalone.css')).href;
  const standaloneOverridesCssUrl = pathToFileURL(
    path.join(cssRoot, 'src/renderer/standalone-overrides.css'),
  ).href;
  const frameBackdropCssUrl = pathToFileURL(path.join(cssRoot, 'src/renderer/frame-backdrop.css')).href;

  const toolbarHtml = `<!DOCTYPE html>
<html lang="en" style="background:transparent;color-scheme:dark;">
<head>
  <meta charset="UTF-8">
  <link rel="stylesheet" href="${toolbarCssUrl}">
</head>
<body style="background:#121316;">
  <div id="toolbar-root">
    <div class="tab-strip" id="tabStrip">
      <div class="tab-list" id="tabList">
        <div class="tab active agent-controlled agent-working" role="tab" aria-selected="true">
          <span class="tab-index-badge">#1</span>
          <span class="tab-title">Storefront Live Preview</span>
          <span class="tab-agent-badge working" style="display:inline-flex;">⚡ AGENT</span>
          <span class="tab-status-dot agent-working" style="display:inline-block;"></span>
          <span class="tab-close"></span>
        </div>
        <div class="tab agent-controlled agent-working" role="tab" aria-selected="false">
          <span class="tab-index-badge">#2</span>
          <span class="tab-title">Theme QA Pass</span>
          <span class="tab-agent-badge working" style="display:inline-flex;">⚡ AGENT</span>
          <span class="tab-status-dot agent-working" style="display:inline-block;"></span>
          <span class="tab-close"></span>
        </div>
        <div class="tab agent-controlled agent-working" role="tab" aria-selected="false">
          <span class="tab-index-badge">#3</span>
          <span class="tab-title">Checkout Audit</span>
          <span class="tab-agent-badge working" style="display:inline-flex;">⚡ AGENT</span>
          <span class="tab-status-dot agent-working" style="display:inline-block;"></span>
          <span class="tab-close"></span>
        </div>
        <div class="tab agent-controlled ai-streaming" role="tab" aria-selected="false">
          <span class="tab-index-badge">#4</span>
          <span class="tab-title">Streaming Agent Tab</span>
          <span class="tab-agent-badge" style="display:inline-flex;">🤖 AGENT</span>
          <span class="tab-status-dot ai-streaming" style="display:inline-block;"></span>
          <span class="tab-close"></span>
        </div>
      </div>
    </div>
    <div class="toolbar">
      <div class="omnibox-wrapper">
        <div class="omnibox">
          <span id="agentActiveBadge" class="agent-active-badge" style="display:inline-flex;">
            <span class="agent-badge-pulse"></span>
            <span class="agent-badge-text">AI AGENT</span>
          </span>
          <input type="text" id="urlInput" class="omnibox-input" readonly value="https://store.example.local">
        </div>
      </div>
      <div class="toolbar-actions">
        <div class="toolbar-group">
          <span class="hub-status-pill pill-running">RUNNING</span>
          <span class="hub-step-status step-status-running">RUNNING</span>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;

  const standaloneHtml = `<!doctype html>
<html lang="vi" style="background-color:#080c13;color-scheme:dark;">
<head>
  <meta charset="UTF-8">
  <link rel="stylesheet" href="${standaloneCssUrl}">
  <link rel="stylesheet" href="${standaloneOverridesCssUrl}">
</head>
<body style="background-color:#080c13;">
  <main class="standalone">
    <header>
      <div class="heading">
        <span class="brand-wordmark" data-text="ANTIFAN">ANTIFAN</span>
        <span class="brand-subtext">TERMINAL</span>
      </div>
    </header>
    <section class="controls">
      <div id="terminalTabs" class="terminal-tabs">
        <div class="terminal-tab-wrap active is-streaming">
          <button class="terminal-tab" type="button">
            <span class="terminal-tab-icon"><span class="terminal-tab-ai-pulse">⚡</span></span>
            <span class="terminal-tab-title">worker-css-1</span>
            <span class="terminal-tab-status-beacon streaming"></span>
            <span class="terminal-run-strip-dot run-running"></span>
          </button>
        </div>
        <div class="terminal-tab-wrap is-streaming">
          <button class="terminal-tab" type="button">
            <span class="terminal-tab-icon"><span class="terminal-tab-ai-pulse">⚡</span></span>
            <span class="terminal-tab-title">worker-css-2</span>
            <span class="terminal-tab-status-beacon streaming"></span>
            <span class="terminal-run-strip-dot run-running"></span>
          </button>
        </div>
        <div class="terminal-tab-wrap is-streaming">
          <button class="terminal-tab" type="button">
            <span class="terminal-tab-icon"><span class="terminal-tab-ai-pulse">⚡</span></span>
            <span class="terminal-tab-title">worker-qa-3</span>
            <span class="terminal-tab-status-beacon streaming"></span>
            <span class="terminal-run-strip-dot run-running"></span>
          </button>
        </div>
        <div class="terminal-tab-wrap is-streaming">
          <button class="terminal-tab" type="button">
            <span class="terminal-tab-icon"><span class="terminal-tab-spinner"></span></span>
            <span class="terminal-tab-title">build-watch</span>
            <span class="terminal-tab-status-beacon streaming"></span>
            <span class="terminal-run-strip-dot run-running"></span>
          </button>
        </div>
        <div class="terminal-tab-wrap is-waiting">
          <button class="terminal-tab" type="button">
            <span class="terminal-tab-icon"><span class="terminal-tab-waiting-pulse">?</span></span>
            <span class="terminal-tab-title">approval-gate</span>
            <span class="terminal-tab-status-beacon waiting"></span>
            <span class="terminal-run-strip-dot run-waiting_user"></span>
          </button>
        </div>
      </div>
    </section>
  </main>
</body>
</html>`;

  const frameBackdropHtml = `<!DOCTYPE html>
<html lang="en" style="background-color:#060910;color-scheme:dark;">
<head>
  <meta charset="UTF-8">
  <link rel="stylesheet" href="${frameBackdropCssUrl}">
</head>
<body class="agent-working" style="background-color:#060910;">
  <div class="backdrop-studio" id="backdropStudio">
    <div class="studio-glow studio-glow-left agent-working" id="glowLeft" style="display:block; left:100px; top:50px; width:340px; height:240px;"></div>
    <div class="studio-glow studio-glow-right agent-working" id="glowRight" style="display:block; left:540px; top:60px; width:220px; height:240px;"></div>
    <div class="device-mockup laptop-mockup is-focused agent-working" id="laptopMockup" style="display:block; left:0; top:0; width:520px; height:340px;">
      <div class="laptop-lid" id="laptopLid" style="left:40px; top:20px; width:460px; height:290px;">
        <div class="laptop-top-bezel"><div class="macbook-notch"></div></div>
        <div class="laptop-screen-frame" style="width:448px; height:260px;">
          <div class="screen-inner-shadow"></div>
        </div>
        <div class="laptop-bottom-chin"><div class="macbook-chin-emboss">MacBook Pro</div></div>
      </div>
      <div class="laptop-base" id="laptopBase" style="left:24px; top:309px; width:492px; height:14px;">
        <div class="laptop-hinge-line"></div>
        <div class="macbook-thumb-indent"></div>
      </div>
      <div class="laptop-ambient-shadow" id="laptopAmbientShadow" style="left:20px; top:313px; width:500px; height:32px;"></div>
    </div>
    <div class="device-mockup phone-mockup agent-working" id="phoneMockup" style="display:block; left:0; top:0; width:860px; height:380px;">
      <div class="phone-body" id="phoneBody" style="left:560px; top:20px; width:190px; height:330px; border-radius:24px;">
        <div class="phone-top-bezel" style="height:48px; border-radius:24px 24px 0 0;"></div>
        <div class="phone-screen-frame"><div class="phone-screen-inner-shadow"></div></div>
        <div class="phone-bottom-bezel" style="height:40px; border-radius:0 0 24px 24px;">
          <div class="phone-home-indicator"></div>
        </div>
      </div>
      <div class="phone-ambient-shadow" id="phoneAmbientShadow" style="left:544px; top:338px; width:222px; height:30px;"></div>
    </div>
  </div>
</body>
</html>`;

  const agentCursorHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: linear-gradient(120deg, #0f172a 0%, #1e293b 45%, #0c4a6e 100%);
      color: #e2e8f0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .backdrop-content {
      display: flex;
      gap: 12px;
      align-items: center;
      padding: 20px 28px;
    }
    .sample-card {
      padding: 10px 14px;
      border-radius: 8px;
      background: rgba(56, 189, 248, 0.16);
      border: 1px solid rgba(56, 189, 248, 0.45);
      font-size: 13px;
      font-weight: 600;
    }
  </style>
  <style id="__antifan_agent_style__">
${styleText}
  </style>
</head>
<body>
  <div class="backdrop-content">
    <div class="sample-card">Product Card #1 — Agent Target</div>
    <div class="sample-card">Cart Drawer — Variant Selected</div>
    <div class="sample-card">Checkout Validation</div>
  </div>
  <div id="__antifan_agent_overlay__" class="active">
    <div id="__antifan_agent_cursor__" style="left: 120px; top: 38px; opacity: 1;">
${cursorInnerHtml}
    </div>
  </div>
</body>
</html>`;

  const paneHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>AntiFan Animation GPU Benchmark Pane</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: #060910;
      display: flex;
      flex-direction: column;
    }
    iframe {
      border: 0;
      width: 100%;
      display: block;
      flex-shrink: 0;
    }
    #frameToolbar { height: 78px; }
    #frameStandalone { height: 130px; }
    #frameBackdrop { flex: 1 1 auto; min-height: 200px; }
    #frameCursor { height: 120px; }
  </style>
</head>
<body>
  <iframe id="frameToolbar" src="toolbar.html"></iframe>
  <iframe id="frameStandalone" src="standalone.html"></iframe>
  <iframe id="frameBackdrop" src="frame-backdrop.html"></iframe>
  <iframe id="frameCursor" src="agent-cursor.html"></iframe>
</body>
</html>`;

  fs.writeFileSync(path.join(htmlDir, 'toolbar.html'), toolbarHtml, 'utf8');
  fs.writeFileSync(path.join(htmlDir, 'standalone.html'), standaloneHtml, 'utf8');
  fs.writeFileSync(path.join(htmlDir, 'frame-backdrop.html'), frameBackdropHtml, 'utf8');
  fs.writeFileSync(path.join(htmlDir, 'agent-cursor.html'), agentCursorHtml, 'utf8');
  fs.writeFileSync(path.join(htmlDir, 'pane.html'), paneHtml, 'utf8');
}

function summarizeSeries(values) {
  if (!values || values.length === 0) {
    return { count: 0, mean: null, p50: null, p95: null, max: null };
  }
  const sorted = values.slice().sort((a, b) => a - b);
  const sum = values.reduce((acc, v) => acc + v, 0);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
  const round2 = (n) => Math.round(n * 100) / 100;
  return {
    count: values.length,
    mean: round2(sum / values.length),
    p50: round2(pct(50)),
    p95: round2(pct(95)),
    max: round2(sorted[sorted.length - 1]),
  };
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

function exportHeadToDir(targetDir) {
  const headSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();

  for (const rel of TARGET_FILES) {
    const dest = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const content = execFileSync('git', ['show', `HEAD:${rel}`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    fs.writeFileSync(dest, content, 'utf8');
  }

  return headSha;
}

function runElectronChild(opts, cssRoot, label) {
  const electronBin = require('electron');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-anim-bench-ud-'));
  const resultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-anim-bench-res-'));
  const resultFile = path.join(resultDir, 'result.json');

  const childArgs = [
    __filename,
    '--electron-worker',
    `--user-data-dir=${userDataDir}`,
    '--css-root',
    cssRoot,
    '--panes',
    String(opts.panes),
    '--seconds',
    String(opts.seconds),
    '--warmup',
    String(opts.warmup),
    '--interval-ms',
    String(opts.intervalMs),
    '--window-mode',
    opts.windowMode,
    '--result-file',
    resultFile,
    '--label',
    label,
  ];

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ANTIFAN_USER_DATA;
  delete env.ANTIFAN_DATA_ROOT;
  delete env.ANTIFAN_CONFIG_DIR;
  delete env.ANTIFAN_BRIDGE_PORT;
  delete env.ANTIFAN_BENCHMARK;

  const timeoutMs = Math.round((opts.warmup + opts.seconds) * 1000 + 60_000);

  return new Promise((resolve, reject) => {
    const child = spawn(electronBin, childArgs, {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let stderr = '';
    let settled = false;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 16384) stderr = stderr.slice(-16384);
    });

    const cleanup = () => {
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(resultDir, { recursive: true, force: true }); } catch {}
    };

    const onSignal = () => {
      killProcessTree(child.pid);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      killProcessTree(child.pid);
      cleanup();
      reject(new Error(`Electron benchmark worker timed out after ${timeoutMs}ms (${label}). stderr:\n${stderr}`));
    }, timeoutMs);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      cleanup();
      reject(err);
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      try {
        if (code !== 0) {
          throw new Error(
            `Electron worker exited with code=${code} signal=${signal ?? 'none'} (${label}). stderr:\n${stderr}`,
          );
        }
        if (!fs.existsSync(resultFile)) {
          throw new Error(`Electron worker exited 0 without writing ${resultFile} (${label})`);
        }
        const parsed = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
        resolve(parsed);
      } catch (err) {
        reject(err);
      } finally {
        cleanup();
      }
    });
  });
}

function formatNum(val, suffix = '') {
  if (val === null || val === undefined || !Number.isFinite(val)) return 'n/a';
  return `${val.toFixed(2)}${suffix}`;
}

function formatDelta(before, after, suffix = '') {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return 'n/a';
  const diff = after - before;
  const sign = diff > 0 ? '+' : '';
  const pct = before !== 0 ? ` (${diff > 0 ? '+' : ''}${((diff / before) * 100).toFixed(1)}%)` : '';
  return `${sign}${diff.toFixed(2)}${suffix}${pct}`;
}

function padCell(text, width, alignRight = false) {
  const s = String(text);
  if (s.length >= width) return s;
  return alignRight ? s.padStart(width, ' ') : s.padEnd(width, ' ');
}

function printSingleReport(run, opts) {
  console.log(`=== AntiFan Agent-Animation GPU Benchmark (${run.label}) ===`);
  console.log(
    `Config: panes=${opts.panes}, seconds=${opts.seconds}s, warmup=${opts.warmup}s, ` +
    `interval=${opts.intervalMs}ms, windowMode=${opts.windowMode}`,
  );
  console.log(
    `Machine: ${run.cpuCores} logical cores | Electron ${run.electronVersion} / Chromium ${run.chromeVersion}`,
  );
  console.log(`CSS root: ${run.cssRoot}`);
  console.log(
    `Self-check: renderers=${run.selfCheck.rendererProcessCount}/${opts.panes}, ` +
    `animations/pane=${run.selfCheck.runningAnimationsPerPane}, ` +
    `warmupRafFps=${run.selfCheck.warmupRafFps ?? 'n/a'}, ` +
    `gpuCompositing=${run.gpuFeatureStatus?.gpu_compositing ?? 'unknown'}`,
  );
  console.log(`Active keyframes: ${run.selfCheck.runningAnimationNames.join(', ') || '(none)'}`);
  console.log('');
  console.log(
    `${padCell('Metric', 34)} | ${padCell('Value', 18, true)} | Extra`,
  );
  console.log(`${'-'.repeat(34)}-+-${'-'.repeat(18)}-+-${'-'.repeat(28)}`);
  console.log(
    `${padCell('GPU CPU mean (% of 1 core)', 34)} | ${padCell(formatNum(run.metrics.gpuCpuPct.mean, '%'), 18, true)} | cumulative=${formatNum(run.metrics.gpuCumulativeCpuPct, '%')}`,
  );
  console.log(
    `${padCell('GPU CPU p95  (% of 1 core)', 34)} | ${padCell(formatNum(run.metrics.gpuCpuPct.p95, '%'), 18, true)} | max=${formatNum(run.metrics.gpuCpuPct.max, '%')}`,
  );
  console.log(
    `${padCell('Renderer CPU mean (% of 1 core)', 34)} | ${padCell(formatNum(run.metrics.rendererCpuPct.mean, '%'), 18, true)} | total across ${run.selfCheck.rendererProcessCount} renderers`,
  );
  console.log(
    `${padCell('Renderer CPU p95  (% of 1 core)', 34)} | ${padCell(formatNum(run.metrics.rendererCpuPct.p95, '%'), 18, true)} | max=${formatNum(run.metrics.rendererCpuPct.max, '%')}`,
  );
  console.log(
    `${padCell('GPU Private MB (mean)', 34)} | ${padCell(formatNum(run.metrics.gpuPrivateMB.mean, ' MB'), 18, true)} | max=${formatNum(run.metrics.gpuPrivateMB.max, ' MB')}`,
  );
  console.log('');
  printCaveats(run);
}

function printCompareReport(headRun, worktreeRun, headSha, opts) {
  console.log('=== AntiFan Agent-Animation GPU Benchmark: HEAD vs Working Tree ===');
  console.log(
    `Config: panes=${opts.panes}, seconds=${opts.seconds}s, warmup=${opts.warmup}s, ` +
    `interval=${opts.intervalMs}ms, windowMode=${opts.windowMode}, HEAD=${headSha}`,
  );
  console.log(
    `Machine: ${headRun.cpuCores} logical cores | Electron ${headRun.electronVersion} / Chromium ${headRun.chromeVersion}`,
  );
  console.log(
    `HEAD self-check:     renderers=${headRun.selfCheck.rendererProcessCount}/${opts.panes}, ` +
    `animations/pane=${headRun.selfCheck.runningAnimationsPerPane}, ` +
    `warmupRafFps=${headRun.selfCheck.warmupRafFps ?? 'n/a'}, ` +
    `gpuCum=${formatNum(headRun.metrics.gpuCumulativeCpuPct, '%')}`,
  );
  console.log(
    `Worktree self-check: renderers=${worktreeRun.selfCheck.rendererProcessCount}/${opts.panes}, ` +
    `animations/pane=${worktreeRun.selfCheck.runningAnimationsPerPane}, ` +
    `warmupRafFps=${worktreeRun.selfCheck.warmupRafFps ?? 'n/a'}, ` +
    `gpuCum=${formatNum(worktreeRun.metrics.gpuCumulativeCpuPct, '%')}`,
  );
  console.log('');

  const headHeader = `HEAD (${headSha})`;
  console.log(
    `${padCell('Metric', 34)} | ${padCell(headHeader, 15, true)} | ${padCell('Working Tree', 15, true)} | Delta`,
  );
  console.log(`${'-'.repeat(34)}-+-${'-'.repeat(15)}-+-${'-'.repeat(15)}-+-${'-'.repeat(24)}`);

  const rows = [
    ['GPU CPU mean (% of 1 core)', headRun.metrics.gpuCpuPct.mean, worktreeRun.metrics.gpuCpuPct.mean, '%'],
    ['GPU CPU p95  (% of 1 core)', headRun.metrics.gpuCpuPct.p95, worktreeRun.metrics.gpuCpuPct.p95, '%'],
    ['Renderer CPU mean (% of 1 core)', headRun.metrics.rendererCpuPct.mean, worktreeRun.metrics.rendererCpuPct.mean, '%'],
    ['Renderer CPU p95  (% of 1 core)', headRun.metrics.rendererCpuPct.p95, worktreeRun.metrics.rendererCpuPct.p95, '%'],
    ['GPU Private MB (mean)', headRun.metrics.gpuPrivateMB.mean, worktreeRun.metrics.gpuPrivateMB.mean, ' MB'],
    ['GPU Private MB (max)', headRun.metrics.gpuPrivateMB.max, worktreeRun.metrics.gpuPrivateMB.max, ' MB'],
  ];

  for (const [name, before, after, unit] of rows) {
    console.log(
      `${padCell(name, 34)} | ${padCell(formatNum(before, unit), 15, true)} | ` +
      `${padCell(formatNum(after, unit), 15, true)} | ${formatDelta(before, after, unit)}`,
    );
  }
  console.log('');
  console.log(`HEAD keyframes (${headRun.selfCheck.runningAnimationNames.length}): ${headRun.selfCheck.runningAnimationNames.join(', ') || '(none)'}`);
  console.log(`Worktree keyframes (${worktreeRun.selfCheck.runningAnimationNames.length}): ${worktreeRun.selfCheck.runningAnimationNames.join(', ') || '(none)'}`);
  console.log('');
  printCaveats(worktreeRun);
}

function printCaveats(run) {
  console.log('Caveats:');
  console.log(
    `- Window mode: ${run.windowMode} (visible via showInactive, anti-occlusion switches ` +
    `'CalculateNativeWinOcclusion' & 'disable-backgrounding-occluded-windows' matching src/main/index.ts).`,
  );
  console.log('- body.af-quiet is NOT set on frame-backdrop/standalone/toolbar so active-working loops run continuously.');
  console.log('- Each pane isolates toolbar, standalone, frame-backdrop, and cursor overlay in 4 iframes inside its own Renderer partition.');
  console.log('- GPU CPU % is normalized to 1 core (percentCPUUsage * os.cpus().length), matching perf.hotProcess in src/main/index.ts.');
}

async function runNodeOrchestrator(opts) {
  let headTmpDir = null;
  let headSha = null;
  try {
    headSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();

    let payload;
    if (opts.mode === 'custom') {
      const cssRoot = path.resolve(REPO_ROOT, opts.cssRoot);
      const run = await runElectronChild(opts, cssRoot, `custom (${cssRoot})`);
      payload = { mode: 'custom', headSha, config: publicConfig(opts), run };
      emitOutput(payload, opts, () => printSingleReport(run, opts));
    } else if (opts.mode === 'head') {
      headTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-anim-bench-head-'));
      exportHeadToDir(headTmpDir);
      const run = await runElectronChild(opts, headTmpDir, `HEAD (${headSha})`);
      payload = { mode: 'head', headSha, config: publicConfig(opts), run };
      emitOutput(payload, opts, () => printSingleReport(run, opts));
    } else if (opts.mode === 'worktree') {
      const run = await runElectronChild(opts, REPO_ROOT, 'worktree');
      payload = { mode: 'worktree', headSha, config: publicConfig(opts), run };
      emitOutput(payload, opts, () => printSingleReport(run, opts));
    } else {
      headTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-anim-bench-head-'));
      exportHeadToDir(headTmpDir);
      const headRun = await runElectronChild(opts, headTmpDir, `HEAD (${headSha})`);
      await new Promise((r) => setTimeout(r, 1000));
      const worktreeRun = await runElectronChild(opts, REPO_ROOT, 'worktree');
      payload = {
        mode: 'compare',
        headSha,
        config: publicConfig(opts),
        head: headRun,
        worktree: worktreeRun,
      };
      emitOutput(payload, opts, () => printCompareReport(headRun, worktreeRun, headSha, opts));
    }
  } finally {
    if (headTmpDir) {
      try { fs.rmSync(headTmpDir, { recursive: true, force: true }); } catch {}
    }
  }
}

function publicConfig(opts) {
  return {
    panes: opts.panes,
    seconds: opts.seconds,
    warmup: opts.warmup,
    intervalMs: opts.intervalMs,
    windowMode: opts.windowMode,
    cpuCores: os.cpus().length,
  };
}

function emitOutput(payload, opts, renderText) {
  if (opts.jsonPath) {
    const outPath = path.resolve(process.cwd(), opts.jsonPath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
  }
  if (opts.jsonStdout) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    renderText();
  }
}

async function runElectronWorker(opts) {
  const { app, BrowserWindow, WebContentsView, screen } = require('electron');

  const userDataDir = opts.userDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-anim-bench-ew-'));
  app.setPath('userData', userDataDir);
  app.setPath('sessionData', userDataDir);
  app.commandLine.appendSwitch('disk-cache-dir', path.join(userDataDir, 'cache'));
  app.commandLine.appendSwitch('gpu-cache-dir', path.join(userDataDir, 'gpu-cache'));
  app.commandLine.appendSwitch('enable-accelerated-2d-canvas');
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

  const htmlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-anim-bench-html-'));
  const windows = [];

  const cleanupHtml = () => {
    try { fs.rmSync(htmlDir, { recursive: true, force: true }); } catch {}
  };

  try {
    writeBenchFixtures(opts.cssRoot, htmlDir);
    const paneUrl = pathToFileURL(path.join(htmlDir, 'pane.html')).href;

    await app.whenReady();

    const workArea = screen.getPrimaryDisplay().workArea;
    const loadedPromises = [];

    if (opts.windowMode === 'windows') {
      const winWidth = Math.min(900, workArea.width);
      const winHeight = Math.min(700, workArea.height);
      const stepX = Math.max(24, Math.floor((workArea.width - winWidth) / Math.max(1, opts.panes - 1)));
      const stepY = Math.max(16, Math.floor((workArea.height - winHeight) / Math.max(1, opts.panes - 1)));

      for (let i = 0; i < opts.panes; i += 1) {
        const x = workArea.x + Math.min(stepX * i, Math.max(0, workArea.width - winWidth));
        const y = workArea.y + Math.min(stepY * i, Math.max(0, workArea.height - winHeight));
        const win = new BrowserWindow({
          x,
          y,
          width: winWidth,
          height: winHeight,
          useContentSize: true,
          show: false,
          backgroundColor: '#060910',
          webPreferences: {
            partition: `bench-pane-${i}`,
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
          },
        });
        windows.push(win);
        loadedPromises.push(waitForLoadAndShow(win, paneUrl));
      }
    } else {
      const hostWidth = Math.min(1600, workArea.width);
      const hostHeight = Math.min(960, workArea.height);
      const hostWin = new BrowserWindow({
        x: workArea.x,
        y: workArea.y,
        width: hostWidth,
        height: hostHeight,
        useContentSize: true,
        show: false,
        backgroundColor: '#060910',
      });
      windows.push(hostWin);

      const cols = Math.ceil(Math.sqrt(opts.panes));
      const rows = Math.ceil(opts.panes / cols);
      const cellW = Math.max(240, Math.floor(hostWidth / cols));
      const cellH = Math.max(200, Math.floor(hostHeight / rows));

      for (let i = 0; i < opts.panes; i += 1) {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const view = new WebContentsView({
          webPreferences: {
            partition: `bench-pane-${i}`,
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
          },
        });
        hostWin.contentView.addChildView(view);
        view.setBounds({ x: col * cellW, y: row * cellH, width: cellW, height: cellH });
        loadedPromises.push(waitForWebContentsLoad(view.webContents, paneUrl));
      }
      hostWin.showInactive();
    }

    const inspectTarget = opts.windowMode === 'windows'
      ? windows[0].webContents
      : windows[0].contentView.children[0].webContents;

    await Promise.all(loadedPromises);

    const selfCheckInline = await inspectTarget.executeJavaScript(`
      (async () => {
        const iframes = Array.from(document.querySelectorAll('iframe'));
        await Promise.all(iframes.map((f) => new Promise((res) => {
          if (f.contentDocument && f.contentDocument.readyState === 'complete') return res();
          f.addEventListener('load', () => res(), { once: true });
          setTimeout(res, 2000);
        })));
        const names = new Set();
        let totalRunning = 0;
        const perFrame = [];
        for (const f of iframes) {
          const doc = f.contentDocument;
          if (!doc) continue;
          const anims = doc.getAnimations({ subtree: true });
          const running = anims.filter((a) => a.playState === 'running');
          totalRunning += running.length;
          for (const a of running) {
            if (a.animationName) names.add(a.animationName);
          }
          perFrame.push({ id: f.id, total: anims.length, running: running.length });
        }
        const rafTimestamps = [];
        await new Promise((resolve) => {
          let count = 0;
          function tick(ts) {
            rafTimestamps.push(ts);
            count += 1;
            if (count >= 16) return resolve();
            requestAnimationFrame(tick);
          }
          requestAnimationFrame(tick);
        });
        let warmupRafFps = null;
        if (rafTimestamps.length >= 2) {
          const dtMs = rafTimestamps[rafTimestamps.length - 1] - rafTimestamps[0];
          if (dtMs > 0) {
            warmupRafFps = Math.round(((rafTimestamps.length - 1) / (dtMs / 1000)) * 10) / 10;
          }
        }
        return {
          iframeCount: iframes.length,
          runningAnimationsPerPane: totalRunning,
          runningAnimationNames: Array.from(names).sort(),
          perFrame,
          warmupRafFps,
        };
      })()
    `);

    if (opts.warmup > 0) {
      await new Promise((r) => setTimeout(r, Math.round(opts.warmup * 1000)));
    }

    const cpuCores = Math.max(1, os.cpus().length);
    const primerMetrics = app.getAppMetrics();
    const t0 = performance.now();
    const initialGpu = findGpuSnapshot(primerMetrics);

    const gpuCpuSamples = [];
    const rendererCpuSamples = [];
    const browserCpuSamples = [];
    const gpuPrivateMbSamples = [];
    const gpuWorkingSetMbSamples = [];
    let lastRendererCount = 0;
    let lastGpuSnapshot = initialGpu;

    const sampleCount = Math.max(2, Math.ceil((opts.seconds * 1000) / opts.intervalMs));
    for (let s = 0; s < sampleCount; s += 1) {
      await new Promise((r) => setTimeout(r, opts.intervalMs));
      const metrics = app.getAppMetrics();
      let gpuCpu = 0;
      let rendererCpu = 0;
      let browserCpu = 0;
      let gpuPrivateMB = 0;
      let gpuWorkingSetMB = 0;
      let rendererCount = 0;

      for (const m of metrics) {
        const cpuPct = (m.cpu?.percentCPUUsage ?? 0) * cpuCores;
        if (m.type === 'GPU') {
          gpuCpu += cpuPct;
          gpuPrivateMB += (m.memory?.privateBytes ?? m.memory?.workingSetSize ?? 0) / 1024;
          gpuWorkingSetMB += (m.memory?.workingSetSize ?? 0) / 1024;
        } else if (m.type === 'Tab') {
          rendererCpu += cpuPct;
          rendererCount += 1;
        } else if (m.type === 'Browser') {
          browserCpu += cpuPct;
        }
      }

      gpuCpuSamples.push(gpuCpu);
      rendererCpuSamples.push(rendererCpu);
      browserCpuSamples.push(browserCpu);
      gpuPrivateMbSamples.push(gpuPrivateMB);
      gpuWorkingSetMbSamples.push(gpuWorkingSetMB);
      lastRendererCount = rendererCount;
      const snap = findGpuSnapshot(metrics);
      if (snap) lastGpuSnapshot = snap;
    }

    const elapsedSec = (performance.now() - t0) / 1000;
    let gpuCumulativeCpuPct = null;
    if (
      initialGpu &&
      lastGpuSnapshot &&
      initialGpu.pid === lastGpuSnapshot.pid &&
      Number.isFinite(initialGpu.cumulativeCPUUsage) &&
      Number.isFinite(lastGpuSnapshot.cumulativeCPUUsage) &&
      elapsedSec > 0
    ) {
      gpuCumulativeCpuPct = Math.round(
        (((lastGpuSnapshot.cumulativeCPUUsage - initialGpu.cumulativeCPUUsage) / elapsedSec) * 100) * 100,
      ) / 100;
    }

    const result = {
      label: opts.label || opts.cssRoot,
      cssRoot: opts.cssRoot,
      windowMode: opts.windowMode,
      panes: opts.panes,
      seconds: opts.seconds,
      warmup: opts.warmup,
      intervalMs: opts.intervalMs,
      elapsedSec: Math.round(elapsedSec * 1000) / 1000,
      cpuCores,
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      gpuFeatureStatus: app.getGPUFeatureStatus(),
      gpuPid: lastGpuSnapshot?.pid ?? null,
      selfCheck: {
        ...selfCheckInline,
        rendererProcessCount: lastRendererCount,
      },
      metrics: {
        gpuCpuPct: summarizeSeries(gpuCpuSamples),
        rendererCpuPct: summarizeSeries(rendererCpuSamples),
        browserCpuPct: summarizeSeries(browserCpuSamples),
        gpuPrivateMB: summarizeSeries(gpuPrivateMbSamples),
        gpuWorkingSetMB: summarizeSeries(gpuWorkingSetMbSamples),
        gpuCumulativeCpuPct,
      },
    };

    if (!opts.resultFile) {
      throw new Error('Missing --result-file in --electron-worker mode');
    }
    fs.writeFileSync(opts.resultFile, JSON.stringify(result, null, 2), 'utf8');
  } finally {
    for (const w of windows) {
      try {
        if (!w.isDestroyed()) w.destroy();
      } catch {}
    }
    cleanupHtml();
  }

  app.exit(0);
}

function findGpuSnapshot(metrics) {
  const gpu = metrics.find((m) => m.type === 'GPU');
  if (!gpu) return null;
  return {
    pid: gpu.pid,
    cumulativeCPUUsage: gpu.cpu?.cumulativeCPUUsage,
  };
}

function waitForLoadAndShow(win, url) {
  return new Promise((resolve, reject) => {
    win.webContents.once('did-finish-load', () => {
      try {
        if (!win.isDestroyed()) win.showInactive();
      } catch {}
      resolve();
    });
    win.webContents.once('did-fail-load', (_e, code, desc) => {
      reject(new Error(`Failed to load ${url}: ${code} ${desc}`));
    });
    win.loadURL(url).catch(reject);
  });
}

function waitForWebContentsLoad(wc, url) {
  return new Promise((resolve, reject) => {
    wc.once('did-finish-load', () => resolve());
    wc.once('did-fail-load', (_e, code, desc) => {
      reject(new Error(`Failed to load ${url}: ${code} ${desc}`));
    });
    wc.loadURL(url).catch(reject);
  });
}

try {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.electronWorker) {
    if (!process.versions.electron) {
      console.error('--electron-worker requires running under Electron');
      process.exit(1);
    }
    runElectronWorker(opts).catch((err) => {
      console.error(err?.stack || err?.message || String(err));
      try {
        const { app } = require('electron');
        app.exit(1);
      } catch {
        process.exit(1);
      }
    });
  } else {
    runNodeOrchestrator(opts).catch((err) => {
      console.error(err?.stack || err?.message || String(err));
      process.exit(1);
    });
  }
} catch (err) {
  console.error(err?.stack || err?.message || String(err));
  if (process.versions.electron) {
    try {
      const { app } = require('electron');
      app.exit(1);
    } catch {
      process.exit(1);
    }
  } else {
    process.exit(1);
  }
}
