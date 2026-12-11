import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createLazyCorePort,
  resolveSuperCorePaths,
  resolveSuperCoreRepoRoot,
} from '../../src/main/tools/core-capabilities';
import { CapabilityError } from '../../src/shared/control-plane-contracts';

describe('core-capabilities Super Core path resolution', () => {
  let tmpBase = '';
  let fakeRepoRoot = '';
  let expectedEntry = '';
  let outOfTreeCompiled = '';
  let emptyRepoRoot = '';

  before(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-core-cap-'));
    fakeRepoRoot = path.join(tmpBase, 'repo');
    expectedEntry = path.join(fakeRepoRoot, 'packages', 'super-core', 'dist', 'index.js');
    fs.mkdirSync(path.dirname(expectedEntry), { recursive: true });
    fs.writeFileSync(
      expectedEntry,
      'module.exports = { openCore(dbPath) { return { stats: () => ({ opened: true, dbPath }) }; } };\n',
      'utf8',
    );

    fs.mkdirSync(path.join(fakeRepoRoot, '.compiled', 'src', 'main', 'tools'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepoRoot, '.compiled', 'main', 'tools'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepoRoot, 'src', 'main', 'tools'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepoRoot, '.tmp', 'verify-run', 'src', 'main', 'tools'), { recursive: true });

    outOfTreeCompiled = path.join(tmpBase, 'external-out', 'src', 'main', 'tools');
    fs.mkdirSync(outOfTreeCompiled, { recursive: true });

    emptyRepoRoot = path.join(tmpBase, 'unbuilt-repo');
    fs.mkdirSync(path.join(emptyRepoRoot, '.compiled', 'src', 'main', 'tools'), { recursive: true });
  });

  after(() => {
    if (tmpBase) {
      try {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      } catch {}
    }
  });

  it('resolves packages/super-core/dist/index.js 4 levels up from .compiled/src/main/tools', () => {
    const compiledToolsDir = path.join(fakeRepoRoot, '.compiled', 'src', 'main', 'tools');
    const resolved = resolveSuperCorePaths({
      startDir: compiledToolsDir,
      cwd: '',
      compiledRoot: '',
      superCoreDb: '',
    });

    assert.equal(resolved.repoRoot, fakeRepoRoot);
    assert.equal(resolved.entryPath, expectedEntry);
    assert.equal(resolved.dbPath, path.join(fakeRepoRoot, '.super-core', 'core.db'));
  });

  it('falls back to 3 levels up for flat compiled (.compiled/main/tools) and source (src/main/tools) layouts', () => {
    for (const relDir of [path.join('.compiled', 'main', 'tools'), path.join('src', 'main', 'tools')]) {
      const resolved = resolveSuperCorePaths({
        startDir: path.join(fakeRepoRoot, relDir),
        cwd: '',
        compiledRoot: '',
        superCoreDb: '',
      });
      assert.equal(resolved.repoRoot, fakeRepoRoot, `layout ${relDir}`);
      assert.equal(resolved.entryPath, expectedEntry, `entry for ${relDir}`);
    }
  });

  it('resolves repo root under nested or out-of-tree ANTIFAN_COMPILED_ROOT', () => {
    const nestedOutDir = path.join(fakeRepoRoot, '.tmp', 'verify-run', 'src', 'main', 'tools');
    assert.equal(
      resolveSuperCoreRepoRoot({
        startDir: nestedOutDir,
        compiledRoot: path.join(fakeRepoRoot, '.tmp', 'verify-run'),
        cwd: '',
      }),
      fakeRepoRoot,
    );

    assert.equal(
      resolveSuperCoreRepoRoot({
        startDir: outOfTreeCompiled,
        compiledRoot: path.join(tmpBase, 'external-out'),
        cwd: fakeRepoRoot,
      }),
      fakeRepoRoot,
    );
  });

  it('respects SUPER_CORE_DB override when provided', () => {
    const customDb = path.join(tmpBase, 'custom', 'test.db');
    const resolved = resolveSuperCorePaths({
      startDir: path.join(fakeRepoRoot, '.compiled', 'src', 'main', 'tools'),
      cwd: '',
      compiledRoot: '',
      superCoreDb: customDb,
    });
    assert.equal(resolved.dbPath, customDb);
  });

  it('loads the Super Core module from 4 levels up via createLazyCorePort', () => {
    const compiledToolsDir = path.join(fakeRepoRoot, '.compiled', 'src', 'main', 'tools');
    const port = createLazyCorePort({
      startDir: compiledToolsDir,
      cwd: '',
      compiledRoot: '',
      superCoreDb: '',
    });

    assert.deepEqual(port.stats(), {
      opened: true,
      dbPath: path.join(fakeRepoRoot, '.super-core', 'core.db'),
    });
  });

  it('falls back to 4 levels up and fails closed with CAPABILITY_NOT_FOUND when super-core is not built', () => {
    const unbuiltToolsDir = path.join(emptyRepoRoot, '.compiled', 'src', 'main', 'tools');
    assert.equal(
      resolveSuperCoreRepoRoot({ startDir: unbuiltToolsDir, cwd: '', compiledRoot: '' }),
      emptyRepoRoot,
    );

    const port = createLazyCorePort({ startDir: unbuiltToolsDir, cwd: '', compiledRoot: '', superCoreDb: '' });
    assert.throws(
      () => port.stats(),
      (err: unknown) => err instanceof CapabilityError && err.code === 'CAPABILITY_NOT_FOUND',
    );
  });
});
