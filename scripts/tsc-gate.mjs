#!/usr/bin/env node
/**
 * Machine-wide counting semaphore around a full `tsc` run, so many concurrent workers do not
 * each hold 1+ GB of compiler heap at once. Usage: node scripts/tsc-gate.mjs <tsc args...>
 *
 * ANTIFAN_TSC_SLOTS  max concurrent compiles (default 2, min 1)
 * ANTIFAN_TSC_GATE=off  bypass the gate
 * ANTIFAN_TSC_BIN    override the tsc entry (tests)
 * ANTIFAN_DATA_ROOT  data root (default E:/Work/.antifan-data); slots live in runtime/tsc-gate/
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HARD_CAP_MS = 30 * 60 * 1000;
const POLL_MS = 1000;
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

function normalizeDirForCompare(dirPath) {
  const resolved = path.resolve(dirPath).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Decide whether a `tsc-gate` invocation must skip stamping `.compiled/build-info.json`.
 * Skips for `--no-build-info`, `ANTIFAN_SKIP_TSC_BUILD_INFO=1`, type-only flags (`--noEmit`,
 * `--emitDeclarationOnly`, `--listFilesOnly`, `--showConfig`), or any `--outDir` (or cwd default
 * `.compiled`) that does not target `<repoRoot>/.compiled`.
 */
export function shouldSkipBuildInfo(
  rawArgs,
  options = {},
) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = options.repoRoot ?? REPO_ROOT;

  if (env.ANTIFAN_SKIP_TSC_BUILD_INFO === '1') return true;
  if (rawArgs.includes('--no-build-info')) return true;

  let outDirArg = null;
  let noEmit = false;

  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = String(rawArgs[i] ?? '');
    const lower = token.toLowerCase();
    if (lower === '--noemit' || lower === '--noemit=true') {
      noEmit = true;
      continue;
    }
    if (lower === '--noemit=false') {
      noEmit = false;
      continue;
    }
    if (
      lower === '--emitdeclarationonly' ||
      lower === '--emitdeclarationonly=true' ||
      lower === '--listfilesonly' ||
      lower === '--showconfig' ||
      lower === '--version' ||
      lower === '-v' ||
      lower === '--help' ||
      lower === '-h'
    ) {
      return true;
    }
    if (lower === '--outdir') {
      const next = rawArgs[i + 1];
      if (typeof next === 'string' && next.length > 0) {
        outDirArg = next;
        i += 1;
      } else {
        // Malformed bare --outDir: fail safe by not stamping production build info.
        return true;
      }
      continue;
    }
    if (lower.startsWith('--outdir=')) {
      const value = token.slice('--outDir='.length);
      if (!value) return true;
      outDirArg = value;
      continue;
    }
  }

  if (noEmit) return true;

  const canonicalOutDir = path.resolve(repoRoot, '.compiled');
  const effectiveOutDir = outDirArg !== null ? path.resolve(cwd, outDirArg) : path.resolve(cwd, '.compiled');
  return normalizeDirForCompare(effectiveOutDir) !== normalizeDirForCompare(canonicalOutDir);
}

const rawArgs = process.argv.slice(2);
const skipBuildInfo = shouldSkipBuildInfo(rawArgs);
const args = rawArgs.filter((arg) => arg !== '--no-build-info');
const dataRoot = process.env.ANTIFAN_DATA_ROOT ? path.resolve(process.env.ANTIFAN_DATA_ROOT) : 'E:/Work/.antifan-data';
const slotDir = path.join(dataRoot, 'runtime', 'tsc-gate');
const slots = Math.max(1, Number.parseInt(process.env.ANTIFAN_TSC_SLOTS ?? '', 10) || 2);

function resolveTsc() {
  if (process.env.ANTIFAN_TSC_BIN) return process.env.ANTIFAN_TSC_BIN;
  const bases = [path.join(process.cwd(), 'package.json'), fileURLToPath(import.meta.url)];
  for (const base of bases) {
    try { return createRequire(base).resolve('typescript/bin/tsc'); } catch { /* next */ }
  }
  console.error('tsc-gate: cannot resolve typescript/bin/tsc');
  process.exit(2);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function isStale(file) {
  try {
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs > HARD_CAP_MS) return true;
    const info = JSON.parse(fs.readFileSync(file, 'utf8'));
    return !pidAlive(info.pid);
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    // Unreadable/partial file: only stale once it is old enough to not be mid-write.
    try { return Date.now() - fs.statSync(file).mtimeMs > 5000; } catch { return false; }
  }
}

function tryAcquire() {
  for (let i = 0; i < slots; i++) {
    const file = path.join(slotDir, `slot-${i}.lock`);
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, cwd: process.cwd(), startedAt: new Date().toISOString() }));
      fs.closeSync(fd);
      return file;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  return null;
}

async function acquire() {
  fs.mkdirSync(slotDir, { recursive: true });
  let warned = false;
  for (;;) {
    const got = tryAcquire();
    if (got) return got;
    let reclaimed = false;
    let busy = 0;
    for (let i = 0; i < slots; i++) {
      const file = path.join(slotDir, `slot-${i}.lock`);
      if (isStale(file)) {
        // Rename first so only one waiter wins the reclaim. A waiter that lost the race may have
        // renamed a slot someone just re-acquired: re-check the moved file and put a live one back.
        const grave = `${file}.stale-${process.pid}-${Date.now()}`;
        try { fs.renameSync(file, grave); } catch { continue; }
        if (isStale(grave)) reclaimed = true;
        else {
          try { fs.linkSync(grave, file); } catch { /* slot path re-taken meanwhile */ }
          busy++;
        }
        try { fs.unlinkSync(grave); } catch { /* ignore */ }
      } else busy++;
    }
    if (reclaimed) continue;
    if (!warned) {
      console.error(`tsc-gate: waiting for a free slot (${busy} busy)`);
      warned = true;
    }
    await new Promise((r) => setTimeout(r, POLL_MS + Math.random() * 1000));
  }
}

function run(tsc) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tsc, ...args], { stdio: 'inherit', cwd: process.cwd() });
    child.on('error', (e) => { console.error(`tsc-gate: ${e.message}`); resolve(1); });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

async function main() {
  const tsc = resolveTsc();
  if (process.env.ANTIFAN_TSC_GATE === 'off') {
    process.exit(await run(tsc));
  }

  const slotFile = await acquire();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { fs.unlinkSync(slotFile); } catch { /* already gone */ }
  };
  process.on('exit', release);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { release(); process.exit(130); });

  let code = 1;
  try {
    code = await run(tsc);
  } finally {
    release();
  }
  // Every successful production build stamps `.compiled/build-info.json`, not only `npm run compile`:
  // type-only (`--noEmit`) and alternate `--outDir` builds skip stamping so private checks never
  // overwrite the live build marker. A stamp failure must never fail the build.
  if (code === 0 && !skipBuildInfo) {
    try {
      const stamp = process.env.ANTIFAN_BUILD_INFO_SCRIPT
        ? path.resolve(process.env.ANTIFAN_BUILD_INFO_SCRIPT)
        : path.join(path.dirname(SCRIPT_PATH), 'write-build-info.mjs');
      await new Promise((resolve) => {
        const child = spawn(process.execPath, [stamp], { stdio: 'inherit', windowsHide: true });
        child.on('error', () => resolve());
        child.on('close', () => resolve());
      });
    } catch {
      /* the build is what matters; the label falls back to the previous stamp */
    }
  }
  process.exit(code);
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  normalizeDirForCompare(process.argv[1]) === normalizeDirForCompare(SCRIPT_PATH);

if (isDirectExecution) {
  await main();
}
