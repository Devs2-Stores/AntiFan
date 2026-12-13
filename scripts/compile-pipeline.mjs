#!/usr/bin/env node
/**
 * AntiFan Browser Desktop — Parallel Compile Pipeline Orchestrator
 *
 * Replaces the long serial `&&` chain in `package.json` with 4 dependency-ordered waves:
 *   Wave A (parallel):   build-super-core-if-stale, build-site-clone-if-stale,
 *                        build-native-host-shim, check-emit-integrity (full mode only)
 *   Wave B (sequential): tsc-gate (--no-build-info so build-info is written once at Wave D)
 *   Wave C (parallel):   prune-orphan-emit, copy-static, build-extension (direct node, no npm.cmd),
 *                        stage-daemon-host
 *   Wave D (sequential): run-post-emit-checks (after copy-static & prune-orphan-emit),
 *                        write-build-info (single stamp at pipeline completion)
 *
 * Usage:
 *   node scripts/compile-pipeline.mjs          # full compile (tsconfig.json: src + scripts + test)
 *   node scripts/compile-pipeline.mjs --app    # fast app-only dev-loop (tsconfig.app.json: src + scripts)
 *   node scripts/compile-pipeline.mjs --dry    # print wave plan without executing
 */
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function buildPipelinePlan({ appOnly = false } = {}) {
  const waveA = [
    { name: 'build-super-core-if-stale', script: 'scripts/build-super-core-if-stale.mjs', args: [] },
    { name: 'build-site-clone-if-stale', script: 'scripts/build-site-clone-if-stale.mjs', args: [] },
    { name: 'build-native-host-shim', script: 'scripts/build-native-host-shim.mjs', args: [] },
  ];
  if (!appOnly) {
    waveA.push({ name: 'check-emit-integrity', script: 'scripts/check-emit-integrity.mjs', args: [] });
  }

  const waveB = [
    {
      name: appOnly ? 'tsc-gate (app)' : 'tsc-gate (full)',
      script: 'scripts/tsc-gate.mjs',
      args: ['-p', appOnly ? 'tsconfig.app.json' : './', '--no-build-info'],
    },
  ];

  const waveC = [
    { name: 'prune-orphan-emit', script: 'scripts/prune-orphan-emit.mjs', args: [] },
    { name: 'copy-static', script: 'scripts/copy-static.mjs', args: [] },
    { name: 'build-extension', script: 'scripts/build-extension.mjs', args: [] },
    { name: 'stage-daemon-host', script: 'scripts/stage-daemon-host.mjs', args: [] },
  ];

  const waveD = [
    { name: 'run-post-emit-checks', script: 'scripts/run-post-emit-checks.mjs', args: [] },
    { name: 'write-build-info', script: 'scripts/write-build-info.mjs', args: [] },
  ];

  return { waveA, waveB, waveC, waveD };
}

function runNodeStep(step, { inherit = false, cwd = ROOT } = {}) {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const chunks = [];
    const child = spawn(process.execPath, [step.script, ...step.args], {
      cwd,
      stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (!inherit) {
      child.stdout?.on('data', (d) => chunks.push(d));
      child.stderr?.on('data', (d) => chunks.push(d));
    }
    child.on('error', (err) => {
      resolve({
        step,
        code: 1,
        durationMs: performance.now() - t0,
        output: `${err.message}\n`,
      });
    });
    child.on('close', (code, signal) => {
      resolve({
        step,
        code: code ?? (signal ? 1 : 0),
        durationMs: performance.now() - t0,
        output: inherit ? '' : Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

async function runParallelWave(label, steps) {
  const t0 = performance.now();
  const results = await Promise.all(steps.map((step) => runNodeStep(step, { inherit: false })));
  for (const res of results) {
    if (res.output) process.stdout.write(res.output);
  }
  const failed = results.filter((r) => r.code !== 0);
  if (failed.length > 0) {
    for (const f of failed) {
      console.error(`[compile] ${label} FAILED: ${f.step.name} (exit ${f.code})`);
    }
    return { ok: false, exitCode: failed[0].code || 1, durationMs: performance.now() - t0, results };
  }
  return { ok: true, exitCode: 0, durationMs: performance.now() - t0, results };
}

async function runSequentialWave(label, steps, { inherit = true } = {}) {
  const t0 = performance.now();
  const results = [];
  for (const step of steps) {
    const res = await runNodeStep(step, { inherit });
    if (!inherit && res.output) process.stdout.write(res.output);
    results.push(res);
    if (res.code !== 0) {
      console.error(`[compile] ${label} FAILED: ${step.name} (exit ${res.code})`);
      return { ok: false, exitCode: res.code || 1, durationMs: performance.now() - t0, results };
    }
  }
  return { ok: true, exitCode: 0, durationMs: performance.now() - t0, results };
}

export async function main(argv = process.argv.slice(2)) {
  const appOnly = argv.includes('--app');
  const dry = argv.includes('--dry');
  const plan = buildPipelinePlan({ appOnly });

  if (dry) {
    console.log(`[compile] mode=${appOnly ? 'app' : 'full'} (dry-run)`);
    for (const [waveName, steps] of Object.entries(plan)) {
      const mode = waveName === 'waveA' || waveName === 'waveC' ? 'parallel' : 'sequential';
      console.log(`  ${waveName} (${mode}):`);
      for (const s of steps) {
        console.log(`    node ${s.script}${s.args.length ? ' ' + s.args.join(' ') : ''}`);
      }
    }
    return 0;
  }

  const totalStart = performance.now();

  const resA = await runParallelWave('Wave A', plan.waveA);
  if (!resA.ok) return resA.exitCode;

  const resB = await runSequentialWave('Wave B', plan.waveB, { inherit: true });
  if (!resB.ok) return resB.exitCode;

  const resC = await runParallelWave('Wave C', plan.waveC);
  if (!resC.ok) return resC.exitCode;

  const resD = await runSequentialWave('Wave D', plan.waveD, { inherit: true });
  if (!resD.ok) return resD.exitCode;

  const totalSec = ((performance.now() - totalStart) / 1000).toFixed(2);
  const sec = (ms) => (ms / 1000).toFixed(2);
  console.log(
    `[compile] ${appOnly ? 'app' : 'full'} done in ${totalSec}s ` +
      `(waveA=${sec(resA.durationMs)}s, waveB=${sec(resB.durationMs)}s, waveC=${sec(resC.durationMs)}s, waveD=${sec(resD.durationMs)}s)`
  );
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  process.exitCode = await main();
}
