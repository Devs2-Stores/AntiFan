#!/usr/bin/env node
/**
 * AntiFan Browser Desktop — Chrome Preloads Bundler
 *
 * Bundles the three Chrome preload scripts (`toolbar-preload.ts`,
 * `standalone-preload.ts`, `frame-backdrop-preload.ts`) with esbuild into
 * standalone CJS bundles under `<COMPILED_ROOT>/src/preload/` so Electron
 * `sandbox: true` views can execute them without relative `require()` calls
 * (e.g. `require('../shared/contracts')`) or disallowed Node built-ins.
 *
 * Honors `process.env.ANTIFAN_COMPILED_ROOT` just like `scripts/copy-static.mjs`.
 */
import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const COMPILED_ROOT = process.env.ANTIFAN_COMPILED_ROOT
  ? path.resolve(process.env.ANTIFAN_COMPILED_ROOT)
  : path.join(ROOT, '.compiled');

const PRELOAD_SRC_DIR = path.join(ROOT, 'src', 'preload');
const PRELOAD_OUT_DIR = path.join(COMPILED_ROOT, 'src', 'preload');

const CHROME_PRELOAD_ENTRIES = [
  'toolbar-preload.ts',
  'standalone-preload.ts',
  'frame-backdrop-preload.ts',
];

const ALLOWED_EXTERNAL_REQUIRES = new Set(['electron']);

/**
 * Scan a bundled preload output and fail if any `require(...)` targets anything
 * other than `'electron'` (such as relative paths or Node built-ins that break
 * under Electron `sandbox: true`).
 */
function verifySandboxedPreloadOutput(outFile) {
  const code = fs.readFileSync(outFile, 'utf8');
  const disallowed = [];
  const requirePattern = /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
  for (const match of code.matchAll(requirePattern)) {
    const specifier = match[2];
    if (!ALLOWED_EXTERNAL_REQUIRES.has(specifier)) {
      disallowed.push(specifier);
    }
  }
  if (disallowed.length > 0) {
    throw new Error(
      `[build:chrome-preloads] Sandbox violation in ${outFile}: disallowed require() specifier(s): ${[...new Set(disallowed)].join(', ')}`
    );
  }
}

async function buildChromePreloads() {
  fs.mkdirSync(PRELOAD_OUT_DIR, { recursive: true });

  for (const entryName of CHROME_PRELOAD_ENTRIES) {
    const entryPoint = path.join(PRELOAD_SRC_DIR, entryName);
    if (!fs.existsSync(entryPoint)) {
      throw new Error(`[build:chrome-preloads] Entry file missing: ${entryPoint}`);
    }
    const outName = entryName.replace(/\.ts$/, '.js');
    const outfile = path.join(PRELOAD_OUT_DIR, outName);

    await esbuild.build({
      entryPoints: [entryPoint],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
      sourcemap: false,
      minify: false,
      treeShaking: true,
    });

    verifySandboxedPreloadOutput(outfile);
    const stats = fs.statSync(outfile);
    console.log(`[build:chrome-preloads] Bundled ${entryName} -> ${path.relative(ROOT, outfile)} (${stats.size} bytes)`);
  }
}

buildChromePreloads().catch((err) => {
  console.error('[build:chrome-preloads] Build failed:', err);
  process.exit(1);
});
