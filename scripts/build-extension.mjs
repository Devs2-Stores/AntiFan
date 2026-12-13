import * as esbuild from 'esbuild';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

function statSafe(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function collectExtensionInputs(rootDir, scriptPath) {
  const inputs = new Set();
  if (scriptPath && fs.existsSync(scriptPath)) inputs.add(scriptPath);

  const extSrcRoot = path.join(rootDir, 'src', 'extension');
  const queue = [];

  const walkSrc = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkSrc(full);
      } else if (entry.isFile()) {
        inputs.add(full);
        if (/\.[cm]?[jt]sx?$/i.test(entry.name)) queue.push(full);
      }
    }
  };
  walkSrc(extSrcRoot);

  // Follow relative imports outside src/extension (e.g. ../shared/identity-cookie-patterns)
  const visited = new Set(queue);
  const importRe = /\b(?:from|import)\s*['"](\.[^'"]+)['"]/g;
  while (queue.length > 0) {
    const file = queue.pop();
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    let match;
    while ((match = importRe.exec(text))) {
      const base = path.resolve(path.dirname(file), match[1]);
      const candidates = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.js`,
        `${base}.mjs`,
        path.join(base, 'index.ts'),
        path.join(base, 'index.js'),
      ];
      for (const candidate of candidates) {
        const st = statSafe(candidate);
        if (st && st.isFile()) {
          inputs.add(candidate);
          if (!visited.has(candidate)) {
            visited.add(candidate);
            queue.push(candidate);
          }
          break;
        }
      }
    }
  }

  const tldtsPkg = path.join(rootDir, 'node_modules', 'tldts', 'package.json');
  if (fs.existsSync(tldtsPkg)) inputs.add(tldtsPkg);

  return [...inputs];
}

function maxMtimeMs(files) {
  let newest = 0;
  for (const file of files) {
    const st = statSafe(file);
    if (st && st.mtimeMs > newest) newest = st.mtimeMs;
  }
  return newest;
}

function syncDirectoryIncremental(srcDir, destDir, force) {
  let copied = 0;
  let skipped = 0;
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      const sub = syncDirectoryIncremental(srcPath, destPath, force);
      copied += sub.copied;
      skipped += sub.skipped;
    } else if (entry.isFile()) {
      const srcStat = statSafe(srcPath);
      const destStat = statSafe(destPath);
      if (
        !force &&
        srcStat &&
        destStat &&
        destStat.isFile() &&
        srcStat.size === destStat.size &&
        srcStat.mtimeMs <= destStat.mtimeMs
      ) {
        skipped += 1;
        continue;
      }
      fs.copyFileSync(srcPath, destPath);
      copied += 1;
    }
  }
  return { copied, skipped };
}

export async function buildExtension({
  rootDir = DEFAULT_ROOT,
  force = process.argv.includes('--force') || process.env.ANTIFAN_FORCE_BUILD_EXTENSION === '1',
  permanentExtDir = process.env.ANTIFAN_EXTENSION_SYNC_DIR !== undefined
    ? process.env.ANTIFAN_EXTENSION_SYNC_DIR || null
    : process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'AntiFan', 'extension')
      : null,
  scriptPath = __filename,
  log = console.log,
  warn = console.warn,
} = {}) {
  const entryPoint = path.join(rootDir, 'src', 'extension', 'background.ts');
  const extSrcDir = path.join(rootDir, 'extension');
  const outfile = path.join(extSrcDir, 'background.js');

  const inputs = collectExtensionInputs(rootDir, scriptPath);
  const newestInputMs = maxMtimeMs(inputs);
  const outStat = statSafe(outfile);
  const bundleFresh = Boolean(!force && outStat && outStat.isFile() && outStat.size > 0 && outStat.mtimeMs >= newestInputMs);

  let built = false;
  let synced = 0;
  let skippedSync = 0;

  if (bundleFresh) {
    if (permanentExtDir) {
      try {
        const permBgStat = statSafe(path.join(permanentExtDir, 'background.js'));
        const permBgFresh = Boolean(
          permBgStat &&
            permBgStat.isFile() &&
            permBgStat.size === outStat.size &&
            permBgStat.mtimeMs >= newestInputMs
        );
        const syncRes = syncDirectoryIncremental(extSrcDir, permanentExtDir, false);
        synced = syncRes.copied;
        skippedSync = syncRes.skipped;
        if (permBgFresh && synced === 0) {
          log(`[build:extension] Up to date (skipped esbuild & sync; ${outStat.size} bytes).`);
          return { built: false, synced: 0, skippedSync, size: outStat.size, outfile, permanentExtDir };
        }
        log(
          `[build:extension] Bundle up to date (skipped esbuild; synced ${synced}, skipped ${skippedSync} in ${permanentExtDir}).`
        );
        return { built: false, synced, skippedSync, size: outStat.size, outfile, permanentExtDir };
      } catch (copyErr) {
        warn(
          '[build:extension] Notice: Could not sync to permanent AppData extension dir:',
          copyErr?.message || copyErr
        );
        return { built: false, synced: 0, skippedSync: 0, size: outStat.size, outfile, permanentExtDir };
      }
    }
    log(`[build:extension] Up to date (skipped esbuild; ${outStat.size} bytes).`);
    return { built: false, synced: 0, skippedSync: 0, size: outStat.size, outfile, permanentExtDir };
  }

  log(`[build:extension] Bundling ${entryPoint} -> ${outfile}...`);

  await esbuild.build({
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['chrome110'],
    treeShaking: true,
    sourcemap: false,
    minify: true,
  });
  built = true;

  const stats = fs.statSync(outfile);
  log(`[build:extension] Successfully generated extension/background.js (${stats.size} bytes, minified).`);

  // Also synchronize to the permanent %LOCALAPPDATA%\AntiFan\extension directory if on Windows
  if (permanentExtDir) {
    try {
      const syncRes = syncDirectoryIncremental(extSrcDir, permanentExtDir, force);
      synced = syncRes.copied;
      skippedSync = syncRes.skipped;
      log(
        `[build:extension] Synced extension bundle to permanent directory: ${permanentExtDir} (${synced} copied, ${skippedSync} skipped)`
      );
    } catch (copyErr) {
      warn(
        '[build:extension] Notice: Could not sync to permanent AppData extension dir:',
        copyErr?.message || copyErr
      );
    }
  }

  return { built, synced, skippedSync, size: stats.size, outfile, permanentExtDir };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  buildExtension().catch((err) => {
    console.error('[build:extension] Build failed:', err);
    process.exit(1);
  });
}
