import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { safeResolveAndOpenFile } from '../../src/main/server/safe-fs-resolver';

const PROTECTED_FILENAMES = [
  '.haravan-cli_local.json',
  '.sapo-cli_local.json',
  'config.yml',
  'config.yaml',
  'debug.log',
  'settings.json.bak',
  'session-vault.json',
  'password-vault.json',
];

const PROTECTED_CASE_VARIANTS = [
  'CONFIG.YAML',
  'Error.LOG',
  'Backup.BAK',
  'Session-Vault.json',
  'Password-Vault.json',
];

describe('safe-fs-resolver protected workspace resources', () => {
  let tmpDir = '';
  let canonicalRoot = '';

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-safe-fs-resolver-'));
    canonicalRoot = fs.realpathSync.native(tmpDir);

    const nestedDir = path.join(tmpDir, 'nested', 'deep');
    const assetsDir = path.join(tmpDir, 'assets');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(assetsDir, { recursive: true });

    for (const name of [...PROTECTED_FILENAMES, ...PROTECTED_CASE_VARIANTS]) {
      fs.writeFileSync(path.join(tmpDir, name), `secret:${name}`, 'utf8');
      fs.writeFileSync(path.join(nestedDir, name), `nested-secret:${name}`, 'utf8');
    }

    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html>ok</html>', 'utf8');
    fs.writeFileSync(path.join(assetsDir, 'catalog.json'), '{"ok":true}', 'utf8');
    fs.writeFileSync(path.join(assetsDir, 'blog.html'), '<article>ok</article>', 'utf8');
  });

  after(() => {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('blocks CLI configs, YAML configs, logs, backups, and vaults at the workspace root', async () => {
    for (const name of [...PROTECTED_FILENAMES, ...PROTECTED_CASE_VARIANTS]) {
      const res = await safeResolveAndOpenFile(canonicalRoot, name);
      assert.equal(res.ok, false, `root ${name} must be blocked`);
      if (!res.ok) {
        assert.equal(res.status, 404, `root ${name} status`);
        assert.equal(res.message, 'File Not Found (Protected Resource)', `root ${name} message`);
      }
    }
  });

  it('blocks CLI configs, YAML configs, logs, backups, and vaults inside nested subdirectories', async () => {
    for (const name of [...PROTECTED_FILENAMES, ...PROTECTED_CASE_VARIANTS]) {
      const rel = `nested/deep/${name}`;
      const res = await safeResolveAndOpenFile(canonicalRoot, rel);
      assert.equal(res.ok, false, `${rel} must be blocked`);
      if (!res.ok) {
        assert.equal(res.status, 404, `${rel} status`);
        assert.equal(res.message, 'File Not Found (Protected Resource)', `${rel} message`);
      }
    }
  });

  it('continues serving normal web assets whose names only partially resemble blocked extensions', async () => {
    for (const rel of ['index.html', 'assets/catalog.json', 'assets/blog.html']) {
      const res = await safeResolveAndOpenFile(canonicalRoot, rel);
      assert.equal(res.ok, true, `${rel} should be allowed`);
      if (res.ok) {
        res.stream.destroy();
      }
    }
  });
});
