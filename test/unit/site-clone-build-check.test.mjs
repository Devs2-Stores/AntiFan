import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSiteCloneIfStale, siteCloneStaleReason } from '../../scripts/build-site-clone-if-stale.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tsc = path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-site-clone-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const pkg = path.join(root, 'packages', 'site-clone');
fs.mkdirSync(path.join(pkg, 'src'), { recursive: true });
fs.writeFileSync(path.join(pkg, 'src', 'index.ts'), 'export const cloneReady: boolean = true;\n');
fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@antifan/site-clone', version: '1.0.0' }));
fs.writeFileSync(
  path.join(pkg, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      outDir: './dist',
      rootDir: './src',
      strict: true,
      declaration: true,
      types: [],
    },
    include: ['src/**/*'],
  }),
);

const opts = { root, tsc, log: () => {} };

describe('build-site-clone-if-stale', () => {
  it('builds dist when dist/index.js is missing', () => {
    assert.equal(siteCloneStaleReason(root), 'dist/index.js is missing');
    assert.equal(buildSiteCloneIfStale(opts), true);
    assert.ok(fs.existsSync(path.join(pkg, 'dist', 'index.js')));
    assert.ok(fs.existsSync(path.join(pkg, 'dist', 'index.d.ts')));
  });

  it('does not build again when dist is current, and skips without spawning tsc', () => {
    assert.equal(siteCloneStaleReason(root), null);
    const started = performance.now();
    assert.equal(buildSiteCloneIfStale({ ...opts, tsc: path.join(root, 'no-such-tsc') }), false);
    assert.ok(performance.now() - started < 200);
  });

  it('rebuilds when dist/index.d.ts is missing', () => {
    fs.rmSync(path.join(pkg, 'dist', 'index.d.ts'));
    assert.equal(siteCloneStaleReason(root), 'dist/index.d.ts is missing');
    assert.equal(buildSiteCloneIfStale(opts), true);
    assert.ok(fs.existsSync(path.join(pkg, 'dist', 'index.d.ts')));
  });

  it('rebuilds after a source file or package.json becomes newer than dist', () => {
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(path.join(pkg, 'dist', 'index.js'), past, past);
    fs.utimesSync(path.join(pkg, 'dist', 'index.d.ts'), past, past);
    const now = new Date();
    fs.utimesSync(path.join(pkg, 'src', 'index.ts'), now, now);
    assert.equal(siteCloneStaleReason(root), 'sources are newer than dist/index.js');
    assert.equal(buildSiteCloneIfStale(opts), true);
    assert.equal(siteCloneStaleReason(root), null);

    fs.utimesSync(path.join(pkg, 'dist', 'index.js'), past, past);
    fs.utimesSync(path.join(pkg, 'package.json'), new Date(), new Date());
    assert.equal(siteCloneStaleReason(root), 'sources are newer than dist/index.js');
    assert.equal(buildSiteCloneIfStale(opts), true);
  });
});
