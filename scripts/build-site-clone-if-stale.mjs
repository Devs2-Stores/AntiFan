/**
 * Builds `packages/site-clone` when its `dist` is missing or older than its sources.
 *
 * `scripts/probes/sapo-boundary-probe.ts` and localization runners import
 * `packages/site-clone/dist/index.js`, so a fresh worktree used to fail `npm run typecheck`
 * with `TS2307` until `build:site-clone` was run manually. This helper auto-builds when
 * stale or missing, and costs only stat calls when `dist` is current.
 *
 *   node scripts/build-site-clone-if-stale.mjs [--force]
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function newestMtimeMs(dir) {
  if (!fs.existsSync(dir)) return 0;
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtimeMs(full));
    else if (/\.[cm]?ts$/.test(entry.name)) newest = Math.max(newest, fs.statSync(full).mtimeMs);
  }
  return newest;
}

/** Why `packages/site-clone/dist` must be rebuilt, or null when it is current. */
export function siteCloneStaleReason(root = DEFAULT_ROOT) {
  const pkg = path.join(root, 'packages', 'site-clone');
  const entryJs = path.join(pkg, 'dist', 'index.js');
  const entryDts = path.join(pkg, 'dist', 'index.d.ts');
  if (!fs.existsSync(entryJs)) return 'dist/index.js is missing';
  if (!fs.existsSync(entryDts)) return 'dist/index.d.ts is missing';
  const builtAt = Math.min(fs.statSync(entryJs).mtimeMs, fs.statSync(entryDts).mtimeMs);
  const tsconfigPath = path.join(pkg, 'tsconfig.json');
  const pkgJsonPath = path.join(pkg, 'package.json');
  const inputs = [
    newestMtimeMs(path.join(pkg, 'src')),
    fs.existsSync(tsconfigPath) ? fs.statSync(tsconfigPath).mtimeMs : 0,
    fs.existsSync(pkgJsonPath) ? fs.statSync(pkgJsonPath).mtimeMs : 0,
  ];
  return Math.max(...inputs) > builtAt ? 'sources are newer than dist/index.js' : null;
}

/** Builds `packages/site-clone` when stale (or forced); returns whether `tsc` ran. */
export function buildSiteCloneIfStale({
  root = DEFAULT_ROOT,
  force = false,
  tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
  log = console.log,
} = {}) {
  const reason = force ? 'forced' : siteCloneStaleReason(root);
  if (!reason) return false;
  log(`[site-clone] building packages/site-clone: ${reason}`);
  const result = spawnSync(process.execPath, [tsc, '-p', path.join(root, 'packages', 'site-clone')], {
    stdio: 'inherit',
  });
  if (result.status !== 0) throw new Error(`packages/site-clone build failed (exit ${result.status})`);
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    buildSiteCloneIfStale({ force: process.argv.includes('--force') });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
