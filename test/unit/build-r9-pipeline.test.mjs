import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildExtension } from '../../scripts/build-extension.mjs';
import { buildPipelinePlan } from '../../scripts/compile-pipeline.mjs';
import { shouldSkipBuildInfo } from '../../scripts/tsc-gate.mjs';

const require = createRequire(import.meta.url);
const { inspectCompiledBundle } = require('../../scripts/launch-guard.cjs');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('no leftover .compiled/_tmp-* directories exist in repo', () => {
  const compiledDir = path.join(ROOT, '.compiled');
  assert.equal(fs.existsSync(compiledDir), true, '.compiled directory must exist');
  const tmpDirs = fs
    .readdirSync(compiledDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('_tmp-'))
    .map((entry) => entry.name);
  assert.deepEqual(tmpDirs, []);
});

test('prune-orphan-emit prunes stale _tmp-* dirs and keeps recent ones by default', (t) => {
  const tmpCompiled = makeTempDir(t, 'r9-prune-');
  const staleDir = path.join(tmpCompiled, '_tmp-stale-test');
  const freshDir = path.join(tmpCompiled, '_tmp-fresh-test');
  fs.mkdirSync(staleDir, { recursive: true });
  fs.mkdirSync(freshDir, { recursive: true });
  fs.writeFileSync(path.join(staleDir, 'a.js'), '1');
  fs.writeFileSync(path.join(freshDir, 'b.js'), '2');

  const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(path.join(staleDir, 'a.js'), oldDate, oldDate);
  fs.utimesSync(staleDir, oldDate, oldDate);

  const res1 = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'prune-orphan-emit.mjs')], {
    cwd: ROOT,
    env: { ...process.env, ANTIFAN_COMPILED_ROOT: tmpCompiled },
    encoding: 'utf8',
  });
  assert.equal(res1.status, 0);
  assert.equal(fs.existsSync(staleDir), false, 'stale _tmp-* dir should be pruned');
  assert.equal(fs.existsSync(freshDir), true, 'recent _tmp-* dir should be preserved');

  const res2 = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'prune-orphan-emit.mjs'), '--prune-tmp'],
    {
      cwd: ROOT,
      env: { ...process.env, ANTIFAN_COMPILED_ROOT: tmpCompiled },
      encoding: 'utf8',
    }
  );
  assert.equal(res2.status, 0);
  assert.equal(fs.existsSync(freshDir), false, '--prune-tmp should remove remaining _tmp-* dir');
});

test('copy-static skips unchanged files on warm run and re-copies modified target', (t) => {
  const tmpCompiled = makeTempDir(t, 'r9-copy-static-');
  const env = { ...process.env, ANTIFAN_COMPILED_ROOT: tmpCompiled };
  const script = path.join(ROOT, 'scripts', 'copy-static.mjs');

  const run1 = spawnSync(process.execPath, [script], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(run1.status, 0, run1.stderr);
  const m1 = run1.stdout.match(/\((\d+) copied, (\d+) skipped\)/);
  assert.ok(m1, `expected copied/skipped summary, got: ${run1.stdout}`);
  assert.ok(Number(m1[1]) >= 20, `expected >= 20 copied on cold run, got ${m1[1]}`);
  assert.equal(Number(m1[2]), 0);

  // The deployed proxy reads profile filters and tool hints beside its script.
  for (const asset of ['mcp-profiles.json', 'mcp-annotations.json']) {
    assert.deepEqual(
      fs.readFileSync(path.join(tmpCompiled, 'scripts', asset)),
      fs.readFileSync(path.join(ROOT, 'scripts', asset)),
    );
  }

  // Verify bundled Nerd Font ships with its adjacent original license & third-party notices
  for (const fontRel of [
    'SymbolsNerdFontMono-Regular.woff2',
    'LICENSE-SymbolsNerdFontMono.txt',
    'THIRD_PARTY_NOTICES.txt',
  ]) {
    const srcPath = path.join(ROOT, 'src', 'renderer', 'fonts', fontRel);
    const dstPath = path.join(tmpCompiled, 'src', 'renderer', 'fonts', fontRel);
    assert.equal(fs.existsSync(dstPath), true, `expected ${fontRel} to be copied into isolated output`);
    assert.equal(
      Buffer.compare(fs.readFileSync(srcPath), fs.readFileSync(dstPath)),
      0,
      `copied ${fontRel} must match source byte-for-byte`
    );
  }

  const run2 = spawnSync(process.execPath, [script], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(run2.status, 0, run2.stderr);
  const m2 = run2.stdout.match(/\((\d+) copied, (\d+) skipped\)/);
  assert.ok(m2, `expected copied/skipped summary, got: ${run2.stdout}`);
  assert.equal(Number(m2[1]), 0, 'warm run should copy 0 unchanged files');
  assert.equal(Number(m2[2]), Number(m1[1]), 'warm run should skip all previously copied files');

  // Corrupt one destination file so size differs; only that single file should be re-copied.
  const targetFile = path.join(tmpCompiled, 'src', 'renderer', 'standalone.css');
  fs.writeFileSync(targetFile, '/* mutated */', 'utf8');
  const run3 = spawnSync(process.execPath, [script], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(run3.status, 0, run3.stderr);
  const m3 = run3.stdout.match(/\((\d+) copied, (\d+) skipped\)/);
  assert.ok(m3);
  assert.equal(Number(m3[1]), 1, 'only the single mutated file should be re-copied');
  assert.equal(Number(m3[2]), Number(m1[1]) - 1);
});

test('extension/background.js is minified, syntactically valid, and preserves Chrome API hooks', () => {
  const bundlePath = path.join(ROOT, 'extension', 'background.js');
  assert.equal(fs.existsSync(bundlePath), true, 'extension/background.js must exist');
  const code = fs.readFileSync(bundlePath, 'utf8');
  const bytes = Buffer.byteLength(code, 'utf8');
  assert.ok(bytes > 20_000, `bundle unexpectedly tiny: ${bytes} bytes`);
  assert.ok(bytes < 160_000, `expected minified bundle < 160 KB (was 202,387 B), got ${bytes} bytes`);
  assert.ok(code.split('\n').length <= 5, 'minified bundle should be compact (<= 5 lines)');

  // Parse without executing to guarantee valid JS syntax.
  assert.doesNotThrow(() => new Function(code));

  // Verify key Chrome MV3 APIs and message contracts survived minification.
  for (const token of [
    'com.antifan.bridge',
    'SYNC_ACTIVE_TAB',
    'GET_STATUS',
    'RECONNECT',
    'chrome.runtime',
    'chrome.cookies',
    'chrome.storage',
  ]) {
    assert.ok(code.includes(token), `expected minified bundle to contain "${token}"`);
  }
});

test('build-extension minifies output, skips when fresh, and rebuilds on --force or input change', async (t) => {
  const tmpRoot = makeTempDir(t, 'r9-ext-root-');
  const tmpSync = makeTempDir(t, 'r9-ext-sync-');

  const extSrcDir = path.join(tmpRoot, 'src', 'extension');
  const extOutDir = path.join(tmpRoot, 'extension');
  const fakeScript = path.join(tmpRoot, 'build-extension.mjs');
  fs.mkdirSync(extSrcDir, { recursive: true });
  fs.mkdirSync(extOutDir, { recursive: true });

  const bgTs = path.join(extSrcDir, 'background.ts');
  fs.writeFileSync(
    bgTs,
    `// comment that should be stripped by minification\nconst greeting = "hello-antifan-extension";\nexport function run(x: number) { return x + greeting.length; }\nconsole.log(run(1));\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(extOutDir, 'manifest.json'), '{"manifest_version":3}\n', 'utf8');
  fs.writeFileSync(fakeScript, '// script marker\n', 'utf8');

  const logs = [];
  const opts = {
    rootDir: tmpRoot,
    permanentExtDir: tmpSync,
    scriptPath: fakeScript,
    force: false,
    log: (msg) => logs.push(msg),
    warn: (msg) => logs.push(msg),
  };

  // Run 1: cold build -> builds & syncs
  const r1 = await buildExtension(opts);
  assert.equal(r1.built, true);
  assert.equal(r1.synced, 2);
  const outCode = fs.readFileSync(path.join(extOutDir, 'background.js'), 'utf8');
  assert.equal(outCode.includes('comment that should be stripped'), false, 'output must be minified');
  assert.equal(fs.existsSync(path.join(tmpSync, 'background.js')), true);

  // Run 2: warm -> skips esbuild & sync
  const r2 = await buildExtension(opts);
  assert.equal(r2.built, false);
  assert.equal(r2.synced, 0);
  assert.equal(r2.skippedSync, 2);

  // Run 3: force -> rebuilds
  const r3 = await buildExtension({ ...opts, force: true });
  assert.equal(r3.built, true);

  // Run 4: touch input mtime into the future -> rebuilds automatically
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(bgTs, future, future);
  const r4 = await buildExtension(opts);
  assert.equal(r4.built, true);
});

test('stage-daemon-host uses fast-path manifest skip on warm run and honors --force', (t) => {
  const tmpDataRoot = makeTempDir(t, 'r9-stage-');
  const script = path.join(ROOT, 'scripts', 'stage-daemon-host.mjs');
  const env = { ...process.env, ANTIFAN_DATA_ROOT: tmpDataRoot };

  const run1 = spawnSync(process.execPath, [script, '--json'], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(run1.status, 0, run1.stderr);
  const out1 = JSON.parse(run1.stdout);
  assert.equal(out1.cached, false);
  assert.ok(out1.files > 0);
  assert.equal(fs.existsSync(out1.entry), true);

  const manifestPath = path.join(out1.stageDir, 'staged-manifest.json');
  const manifestBefore = fs.readFileSync(manifestPath, 'utf8');

  const t0 = performance.now();
  const run2 = spawnSync(process.execPath, [script, '--json'], { cwd: ROOT, env, encoding: 'utf8' });
  const warmMs = performance.now() - t0;
  assert.equal(run2.status, 0, run2.stderr);
  const out2 = JSON.parse(run2.stdout);
  assert.equal(out2.cached, true);
  assert.equal(out2.version, out1.version);
  assert.equal(out2.files, out1.files);
  assert.equal(out2.bytes, out1.bytes);
  assert.equal(
    fs.readFileSync(manifestPath, 'utf8'),
    manifestBefore,
    'fast-path should not rewrite staged-manifest.json'
  );
  assert.ok(warmMs < 2000, `warm stage-daemon-host should be fast, took ${warmMs.toFixed(0)}ms`);

  const run3 = spawnSync(process.execPath, [script, '--json', '--force'], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
  assert.equal(run3.status, 0, run3.stderr);
  const out3 = JSON.parse(run3.stdout);
  assert.equal(out3.cached, false);
  assert.equal(out3.version, out1.version);
});

test('tsc-gate strips --no-build-info before spawning tsc', (t) => {
  const dir = makeTempDir(t, 'r9-tsc-gate-');
  const fakeTsc = path.join(dir, 'fake-tsc.mjs');
  const argvLog = path.join(dir, 'argv.json');
  fs.writeFileSync(
    fakeTsc,
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));`,
    'utf8'
  );
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'tsc-gate.mjs'), '-p', './', '--no-build-info'],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        ANTIFAN_DATA_ROOT: path.join(dir, 'data'),
        ANTIFAN_TSC_BIN: fakeTsc,
        ANTIFAN_TSC_GATE: '',
      },
      encoding: 'utf8',
    }
  );
  assert.equal(res.status, 0, res.stderr);
  const forwarded = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
  assert.deepEqual(forwarded, ['-p', './']);
});

test('tsc-gate skips build-info write for --noEmit and alternate --outDir while preserving canonical builds', (t) => {
  const dir = makeTempDir(t, 'r9-tsc-stamp-');
  const fakeTsc = path.join(dir, 'fake-tsc.mjs');
  const fakeStamp = path.join(dir, 'fake-stamp.mjs');
  const stampLog = path.join(dir, 'stamp-count.txt');
  fs.writeFileSync(fakeTsc, 'process.exit(0);\n', 'utf8');
  fs.writeFileSync(
    fakeStamp,
    `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(stampLog)}, 'stamped\\n', 'utf8');\n`,
    'utf8'
  );

  // Pure helper assertions across argument forms
  assert.equal(shouldSkipBuildInfo(['-p', './', '--noEmit'], { cwd: ROOT, repoRoot: ROOT, env: {} }), true);
  assert.equal(shouldSkipBuildInfo(['-p', './', '--noEmit=true'], { cwd: ROOT, repoRoot: ROOT, env: {} }), true);
  assert.equal(shouldSkipBuildInfo(['-p', './', '--outDir', '.compiled-alt'], { cwd: ROOT, repoRoot: ROOT, env: {} }), true);
  assert.equal(shouldSkipBuildInfo(['-p', './', '--outDir=.compiled-alt'], { cwd: ROOT, repoRoot: ROOT, env: {} }), true);
  assert.equal(shouldSkipBuildInfo(['-p', './', '--no-build-info', '--outDir', '.compiled-alt'], { cwd: ROOT, repoRoot: ROOT, env: {} }), true);
  assert.equal(shouldSkipBuildInfo(['-p', './'], { cwd: ROOT, repoRoot: ROOT, env: {} }), false);
  assert.equal(shouldSkipBuildInfo(['-p', './', '--outDir', '.compiled'], { cwd: ROOT, repoRoot: ROOT, env: {} }), false);
  assert.equal(shouldSkipBuildInfo(['-p', './', '--outDir=.compiled'], { cwd: ROOT, repoRoot: ROOT, env: {} }), false);
  assert.equal(shouldSkipBuildInfo(['-p', './', '--outDir', path.join(ROOT, '.compiled')], { cwd: ROOT, repoRoot: ROOT, env: {} }), false);
  assert.equal(shouldSkipBuildInfo(['-p', './'], { cwd: dir, repoRoot: ROOT, env: {} }), true);

  const runGate = (gateArgs) => {
    if (fs.existsSync(stampLog)) fs.unlinkSync(stampLog);
    const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'tsc-gate.mjs'), ...gateArgs], {
      cwd: ROOT,
      env: {
        ...process.env,
        ANTIFAN_DATA_ROOT: path.join(dir, 'data'),
        ANTIFAN_TSC_BIN: fakeTsc,
        ANTIFAN_BUILD_INFO_SCRIPT: fakeStamp,
        ANTIFAN_TSC_GATE: '',
        ANTIFAN_SKIP_TSC_BUILD_INFO: '',
      },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    return fs.existsSync(stampLog) ? fs.readFileSync(stampLog, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  };

  // Must skip stamp for --noEmit, separate --outDir, assignment --outDir=, and idempotent --no-build-info
  assert.equal(runGate(['-p', './', '--noEmit']), 0);
  assert.equal(runGate(['-p', './', '--outDir', '.compiled-private']), 0);
  assert.equal(runGate(['-p', './', '--outDir=.compiled-private']), 0);
  assert.equal(runGate(['-p', './', '--no-build-info', '--outDir', '.compiled-private']), 0);

  // Must preserve stamp for real default build and explicit canonical output
  assert.equal(runGate(['-p', './']), 1);
  assert.equal(runGate(['-p', './', '--outDir', '.compiled']), 1);
  assert.equal(runGate(['-p', './', '--outDir=.compiled']), 1);
});

test('launch-guard tracks copied font and notice assets without treating unrelated txt files as required', (t) => {
  const root = makeTempDir(t, 'r9-launch-fonts-');
  const srcDir = path.join(root, 'src');
  const compiledDir = path.join(root, '.compiled');
  const bundlePath = path.join(compiledDir, 'src', 'main', 'index.js');
  const srcMain = path.join(srcDir, 'main', 'index.ts');
  const fontSrcDir = path.join(srcDir, 'renderer', 'fonts');
  const fontOutDir = path.join(compiledDir, 'src', 'renderer', 'fonts');

  fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
  fs.mkdirSync(path.dirname(srcMain), { recursive: true });
  fs.mkdirSync(fontSrcDir, { recursive: true });
  fs.mkdirSync(fontOutDir, { recursive: true });

  const oldMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const newMs = Date.UTC(2026, 0, 2, 0, 0, 0);
  const setTime = (p, ms) => fs.utimesSync(p, new Date(ms), new Date(ms));

  fs.writeFileSync(srcMain, 'export const ok = true;\n', 'utf8');
  setTime(srcMain, oldMs);
  fs.writeFileSync(bundlePath, 'exports.ok = true;\n', 'utf8');
  setTime(bundlePath, newMs);

  const requiredFonts = [
    'SymbolsNerdFontMono-Regular.woff2',
    'LICENSE-SymbolsNerdFontMono.txt',
    'THIRD_PARTY_NOTICES.txt',
  ];
  for (const name of requiredFonts) {
    fs.writeFileSync(path.join(fontSrcDir, name), `src:${name}`, 'utf8');
    setTime(path.join(fontSrcDir, name), oldMs);
    fs.writeFileSync(path.join(fontOutDir, name), `out:${name}`, 'utf8');
    setTime(path.join(fontOutDir, name), newMs);
  }

  // Unrelated .txt files (missing from .compiled or newer) must NEVER make bundle stale
  const unrelatedTxt = path.join(srcDir, 'renderer', 'scratch-notes.txt');
  fs.writeFileSync(unrelatedTxt, 'unrelated note', 'utf8');
  setTime(unrelatedTxt, newMs + 5000);

  const fresh = inspectCompiledBundle({ bundlePath, sourceRoots: [srcDir] });
  assert.equal(fresh.state, 'fresh', `expected fresh with unrelated txt, got ${fresh.state}: ${fresh.reason}`);

  // Missing copied notice file must be caught as stale
  const noticeOut = path.join(fontOutDir, 'THIRD_PARTY_NOTICES.txt');
  fs.unlinkSync(noticeOut);
  const missingNotice = inspectCompiledBundle({ bundlePath, sourceRoots: [srcDir] });
  assert.equal(missingNotice.state, 'stale');
  assert.ok(
    missingNotice.staleMirroredAssets?.includes(path.join('renderer', 'fonts', 'THIRD_PARTY_NOTICES.txt')),
    `expected THIRD_PARTY_NOTICES.txt in ${JSON.stringify(missingNotice.staleMirroredAssets)}`
  );

  // Restore notice, then make .woff2 source newer than compiled copy -> must flag stale
  fs.writeFileSync(noticeOut, 'out:THIRD_PARTY_NOTICES.txt', 'utf8');
  setTime(noticeOut, newMs);
  const fontSrc = path.join(fontSrcDir, 'SymbolsNerdFontMono-Regular.woff2');
  setTime(fontSrc, newMs + 5000);
  const staleFont = inspectCompiledBundle({ bundlePath, sourceRoots: [srcDir] });
  assert.equal(staleFont.state, 'stale');
  assert.ok(
    staleFont.staleMirroredAssets?.includes(path.join('renderer', 'fonts', 'SymbolsNerdFontMono-Regular.woff2')),
    `expected .woff2 in ${JSON.stringify(staleFont.staleMirroredAssets)}`
  );
});

test('tsconfig.app.json, compile-pipeline plan, and package.json scripts are valid', () => {
  const tsconfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8'));
  const tsconfigApp = JSON.parse(fs.readFileSync(path.join(ROOT, 'tsconfig.app.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  // tsconfig.json must remain intact with test/**
  assert.ok(tsconfig.include.includes('test/**/*.ts'));

  // tsconfig.app.json extends tsconfig.json and excludes test/**
  assert.equal(tsconfigApp.extends, './tsconfig.json');
  assert.deepEqual(tsconfigApp.include, ['src/**/*.ts', 'scripts/**/*.ts']);
  assert.ok(tsconfigApp.exclude.includes('test/**'));
  assert.equal(tsconfigApp.compilerOptions.tsBuildInfoFile, '.compiled/.tsbuildinfo.app');

  // package.json scripts
  assert.equal(pkg.scripts.compile, 'node scripts/compile-pipeline.mjs');
  assert.equal(pkg.scripts['compile:app'], 'node scripts/compile-pipeline.mjs --app');

  // Pipeline structure: 4 waves, single write-build-info, --no-build-info on tsc-gate
  const fullPlan = buildPipelinePlan({ appOnly: false });
  assert.equal(fullPlan.waveA.length, 4);
  assert.ok(
    fullPlan.waveA.some((s) => s.script === 'scripts/build-site-clone-if-stale.mjs'),
    'full compile waveA must invoke scripts/build-site-clone-if-stale.mjs before waveB tsc-gate'
  );
  assert.deepEqual(fullPlan.waveB[0].args, ['-p', './', '--no-build-info']);
  assert.equal(fullPlan.waveC.length, 4);
  assert.equal(fullPlan.waveD.length, 2);
  assert.equal(fullPlan.waveD[0].script, 'scripts/run-post-emit-checks.mjs');
  assert.equal(fullPlan.waveD[1].script, 'scripts/write-build-info.mjs');

  const allScripts = [...fullPlan.waveA, ...fullPlan.waveB, ...fullPlan.waveC, ...fullPlan.waveD].map(
    (s) => s.script
  );
  assert.equal(
    allScripts.filter((s) => s === 'scripts/write-build-info.mjs').length,
    1,
    'write-build-info must run exactly once in the pipeline'
  );

  const appPlan = buildPipelinePlan({ appOnly: true });
  assert.ok(
    appPlan.waveA.some((s) => s.script === 'scripts/build-site-clone-if-stale.mjs'),
    'app compile waveA must invoke scripts/build-site-clone-if-stale.mjs before waveB tsc-gate'
  );
  assert.deepEqual(appPlan.waveB[0].args, ['-p', 'tsconfig.app.json', '--no-build-info']);

  // Verify actual --dry output schedules build-site-clone-if-stale before tsc-gate in both modes
  for (const args of [['--dry'], ['--app', '--dry']]) {
    const dry = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'compile-pipeline.mjs'), ...args], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(dry.status, 0, dry.stderr);
    const siteCloneIdx = dry.stdout.indexOf('node scripts/build-site-clone-if-stale.mjs');
    const tscIdx = dry.stdout.indexOf('node scripts/tsc-gate.mjs');
    assert.ok(siteCloneIdx > 0, `expected build-site-clone-if-stale in ${args.join(' ')} dry-run`);
    assert.ok(tscIdx > siteCloneIdx, `expected build-site-clone-if-stale before tsc-gate in ${args.join(' ')} dry-run`);
  }
});

test('launch-guard reports compiled bundle fresh after compile', () => {
  const state = inspectCompiledBundle({
    bundlePath: path.join(ROOT, '.compiled', 'src', 'main', 'index.js'),
    buildInfoPath: path.join(ROOT, '.compiled', '.tsbuildinfo'),
    sourceRoots: [path.join(ROOT, 'src')],
    configFiles: [path.join(ROOT, 'tsconfig.json')],
  });
  assert.equal(state.state, 'fresh', `expected fresh bundle, got ${state.state}: ${state.reason}`);
});
