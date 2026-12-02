import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSuperCoreIfStale, superCoreStaleReason } from '../../scripts/build-super-core-if-stale.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tsc = path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-super-core-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const pkg = path.join(root, 'packages', 'super-core');
fs.mkdirSync(path.join(pkg, 'src'), { recursive: true });
fs.writeFileSync(path.join(pkg, 'src', 'index.ts'), 'export const answer: number = 42;\n');
fs.writeFileSync(path.join(pkg, 'tsconfig.json'), JSON.stringify({
  compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', outDir: './dist', rootDir: './src', strict: true, types: [] },
  include: ['src/**/*'],
}));

const opts = { root, tsc, log: () => {} };

describe('build-super-core-if-stale', () => {
  it('builds dist when it is missing', () => {
    assert.equal(superCoreStaleReason(root), 'dist/index.js is missing');
    assert.equal(buildSuperCoreIfStale(opts), true);
    assert.ok(fs.existsSync(path.join(pkg, 'dist', 'index.js')));
  });

  it('does not build again when dist is current, and answers without spawning tsc', () => {
    assert.equal(superCoreStaleReason(root), null);
    const started = performance.now();
    assert.equal(buildSuperCoreIfStale({ ...opts, tsc: path.join(root, 'no-such-tsc') }), false);
    assert.ok(performance.now() - started < 200);
  });

  it('rebuilds after a source file changes', () => {
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(pkg, 'src', 'index.ts'), future, future);
    assert.equal(superCoreStaleReason(root), 'sources are newer than dist/index.js');
    // dist ends up older than the future-dated source, so only the reason is asserted for staleness; a build still succeeds.
    assert.equal(buildSuperCoreIfStale(opts), true);
  });
});
