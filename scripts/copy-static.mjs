/**
 * AntiFan Browser Desktop — Copy Static Assets Script
 * Copies HTML, CSS, and Markdown assets to .compiled output directory.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import GENERATED_RENDERER_ASSETS from './lib/generated-renderer-assets.cjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FORCE = process.argv.includes('--force') || process.env.ANTIFAN_FORCE_COPY_STATIC === '1';

let copiedCount = 0;
let skippedCount = 0;

function isFileUpToDate(from, to) {
  try {
    const srcStat = fs.statSync(from);
    const dstStat = fs.statSync(to);
    return dstStat.isFile() && srcStat.size === dstStat.size && srcStat.mtimeMs <= dstStat.mtimeMs;
  } catch {
    return false;
  }
}

function safeCopyFile(from, to) {
  if (!FORCE && isFileUpToDate(from, to)) {
    skippedCount += 1;
    return false;
  }
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    copiedCount += 1;
    return true;
  } catch (firstErr) {
    try {
      // The first attempt can fail before creating the parent directory; retrying the copy
      // alone would then fail with ENOENT instead of recovering.
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      copiedCount += 1;
      return true;
    } catch (retryErr) {
      // A static asset that never lands leaves the build looking green while the app runs
      // without it (or without the exports shim the renderer needs), so fail the compile.
      throw new Error(
        `copy-static: failed to copy ${from} -> ${to}: ${retryErr.message} (first attempt: ${firstErr.message})`
      );
    }
  }
}

// Copy static renderer files
// Same override the Electron probes and e2e drivers honor, so an isolated build tree
// (`tsc --outDir <dir>`) can be completed with its static assets.
const COMPILED_ROOT = process.env.ANTIFAN_COMPILED_ROOT
  ? path.resolve(process.env.ANTIFAN_COMPILED_ROOT)
  : path.join(ROOT, '.compiled');
const rendererSrcDir = path.join(ROOT, 'src', 'renderer');
const rendererOutDir = path.join(COMPILED_ROOT, 'src', 'renderer');

const filesToCopy = [
  'exports-shim.js', 'canvas-font-shim.js',
  'toolbar.html', 'toolbar.css',
  'standalone.html', 'standalone.css', 'standalone-overrides.css', 'standalone.js',
  'connectors.js', 'connectors.css',
  // Plain renderer scripts with no compiled counterpart: the typing-latency probe.
  'typing-latency.js',
  // The Web Hub window page: a project list around the docked pages of one project.
  'webhub.html', 'webhub.css', 'webhub.js',
  'frame-backdrop.html', 'frame-backdrop.css',
  'antifan-logo.jpg',
  'fonts/SymbolsNerdFontMono-Regular.woff2',
  'fonts/LICENSE-SymbolsNerdFontMono.txt',
  'fonts/THIRD_PARTY_NOTICES.txt'
];
for (const file of filesToCopy) {
  const src = path.join(rendererSrcDir, file);
  const dst = path.join(rendererOutDir, file);
  // A listed source that is missing must fail the compile: silently skipping it is
  // how the standalone renderer assets vanished from packaged builds unnoticed.
  if (!fs.existsSync(src)) {
    throw new Error(`copy-static: filesToCopy source is missing: ${src}`);
  }
  safeCopyFile(src, dst);
}

// The toolbar renderer is a classic script with no `require`, so a value
// `import` in toolbar.ts can never resolve at runtime. Inline the compiled
// shared checklist module into toolbar.js instead: it runs before the toolbar
// body and binds its exports to `ThemeChecklistShared`, the ambient name
// toolbar.ts reads through `themeShared()`. The eval-based jsdom harnesses
// inherit the binding for free — no extra script tag or require shim needed.
const themeChecklistPrelude = (() => {
  const sharedSrc = path.join(COMPILED_ROOT, 'src', 'shared', 'theme-checklist.js');
  if (!fs.existsSync(sharedSrc)) return '';
  const sharedRaw = fs.readFileSync(sharedSrc, 'utf8');
  return '(function() {\n' +
    'var module = { exports: {} };\n' +
    'var exports = module.exports;\n' +
    sharedRaw + '\n' +
    'window.ThemeChecklistShared = module.exports;\n' +
    '})();\n';
})();

// Prepend exports fallback to compiled renderer JS files to avoid inline script requirement
const jsFiles = ['toolbar.js', 'frame-backdrop.js'];
for (const jsFile of jsFiles) {
  const dst = path.join(rendererOutDir, jsFile);
  if (fs.existsSync(dst)) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const original = fs.readFileSync(dst, 'utf8');
        const prelude = jsFile === 'toolbar.js' ? themeChecklistPrelude : '';
        const guard = 'var exports = exports || {};\n';
        const preludeStart = '(function() {\nvar module = { exports: {} };\n';
        const preludeEnd = 'window.ThemeChecklistShared = module.exports;\n})();\n';
        // An incremental tsc build leaves toolbar.js untouched when only the shared module
        // changed, so a prelude already spliced in is stale and must be replaced, not kept.
        let body = original.startsWith(guard) ? original.slice(guard.length) : original;
        if (body.startsWith(preludeStart)) {
          const end = body.indexOf(preludeEnd);
          if (end === -1) throw new Error(`copy-static: unterminated theme-checklist prelude in ${dst}`);
          body = body.slice(end + preludeEnd.length);
        }
        const next = guard + prelude + body;
        if (next !== original) fs.writeFileSync(dst, next, 'utf8');
        break;
      } catch (err) {
        // Giving up silently ships a renderer file without its exports fallback.
        if (attempt === 2) {
          throw new Error(`copy-static: could not prepend the exports fallback to ${dst}: ${err.message}`);
        }
      }
    }
  }
}

// Ship shared modules to the standalone renderer as classic-script globals
// (standalone.html loads classic scripts; it cannot `import` the compiled CJS module).
const sharedSrcDir = path.join(COMPILED_ROOT, 'src', 'shared');
for (const spec of GENERATED_RENDERER_ASSETS) {
  const sharedDst = path.join(rendererOutDir, spec.file);
  const sharedSrc = path.join(sharedSrcDir, spec.file);
  if (!fs.existsSync(sharedSrc)) continue;
  const sharedRaw = fs.readFileSync(sharedSrc, 'utf8');
  // `scoped` modules keep their helpers out of the page's global scope: a classic script shares
  // one top-level lexical scope with standalone.js, where a duplicate `const` is a SyntaxError.
  const sharedWrapped = spec.scoped
    ? `(function () {\n'use strict';\nvar exports = {};\nvar module = { exports: exports };\n${sharedRaw}${spec.globals.map((name) => `\nwindow.${name} = exports.${name};`).join('')}\n})();\n`
    : 'var exports = exports || {};\nvar module = { exports: exports };\n' +
      sharedRaw +
      spec.globals.map((name) => `\nwindow.${name} = exports.${name};`).join('') + '\n';
  let existingDst = null;
  if (!FORCE) {
    try {
      existingDst = fs.readFileSync(sharedDst, 'utf8');
    } catch {
      existingDst = null;
    }
  }
  if (existingDst === sharedWrapped) {
    skippedCount += 1;
  } else {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.mkdirSync(path.dirname(sharedDst), { recursive: true });
        fs.writeFileSync(sharedDst, sharedWrapped, 'utf8');
        copiedCount += 1;
        break;
      } catch (err) {
        // A running Electron window holds files under .compiled/ open, so a lock here is transient.
        if (attempt === 2) {
          throw new Error(`copy-static: could not write the shared module to ${sharedDst}: ${err.message}`);
        }
      }
    }
  }
  // The source-tree copy is a developer convenience for the default `.compiled` loop; an
  // isolated build (ANTIFAN_COMPILED_ROOT set) must not mutate the source tree at all.
  if (!process.env.ANTIFAN_COMPILED_ROOT) {
    const srcDst = path.join(rendererSrcDir, spec.file);
    try {
      const existingSrc = !FORCE && fs.existsSync(srcDst) ? fs.readFileSync(srcDst, 'utf8') : null;
      if (existingSrc !== sharedWrapped) {
        fs.writeFileSync(srcDst, sharedWrapped, 'utf8');
      }
    } catch (err) {
      console.warn(`[antifan] copy-static: skipped the source-tree shared-module copy (${srcDst}): ${err.message}`);
    }
  }
}
// Copy scripts to .compiled/scripts for standalone deployment
const scriptsSrcDir = path.join(ROOT, 'scripts');
const scriptsOutDir = path.join(COMPILED_ROOT, 'scripts');
const scriptsToCopy = [
  'antifan-agent.cjs',
  'antifan-agent.cmd',
  'antifan-omp-mcp.cjs',
  'mcp-profiles.json',
  'mcp-annotations.json',
  'dev-watcher-helpers.mjs',
  'lighthouse-run.mjs',
  'leader/otp-fetch.mjs',
];
for (const scriptFile of scriptsToCopy) {
  const src = path.join(scriptsSrcDir, scriptFile);
  const dst = path.join(scriptsOutDir, scriptFile);
  if (!fs.existsSync(src)) {
    throw new Error(`copy-static: scriptsToCopy source is missing: ${src}`);
  }
  safeCopyFile(src, dst);
}
console.log(`[antifan] Copied static renderer assets (${copiedCount} copied, ${skippedCount} skipped).`);

