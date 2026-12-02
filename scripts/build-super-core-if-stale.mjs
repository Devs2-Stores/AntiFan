/**
 * Builds `packages/super-core` when its `dist` is missing or older than its sources.
 *
 * `npm run compile` compiles the app but the app imports `packages/super-core/dist/index.js`, so a
 * clean checkout used to compile green and then fail at require time. This step makes one
 * `npm run compile` enough, and costs one stat pass (no `tsc` process) when `dist` is current.
 *
 *   node scripts/build-super-core-if-stale.mjs [--force]
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function newestMtimeMs(dir) {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtimeMs(full));
    else if (entry.name.endsWith('.ts')) newest = Math.max(newest, fs.statSync(full).mtimeMs);
  }
  return newest;
}

/** Why `dist` must be rebuilt, or null when it is current. */
export function superCoreStaleReason(root = DEFAULT_ROOT) {
  const pkg = path.join(root, 'packages', 'super-core');
  const entry = path.join(pkg, 'dist', 'index.js');
  if (!fs.existsSync(entry)) return 'dist/index.js is missing';
  const builtAt = fs.statSync(entry).mtimeMs;
  const inputs = [newestMtimeMs(path.join(pkg, 'src')), fs.statSync(path.join(pkg, 'tsconfig.json')).mtimeMs];
  return Math.max(...inputs) > builtAt ? 'sources are newer than dist/index.js' : null;
}

/** Builds when stale (or forced); returns whether `tsc` ran. */
export function buildSuperCoreIfStale({ root = DEFAULT_ROOT, force = false, tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), log = console.log } = {}) {
  const reason = force ? 'forced' : superCoreStaleReason(root);
  if (!reason) return false;
  log(`[super-core] building packages/super-core: ${reason}`);
  const result = spawnSync(process.execPath, [tsc, '-p', path.join(root, 'packages', 'super-core')], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`packages/super-core build failed (exit ${result.status})`);
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    buildSuperCoreIfStale({ force: process.argv.includes('--force') });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
