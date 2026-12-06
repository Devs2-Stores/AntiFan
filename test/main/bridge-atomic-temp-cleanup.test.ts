import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ATOMIC_TEMP_STALE_MAX_AGE_MS,
  cleanupStaleAtomicTempFiles,
} from '../../src/main/bridge/atomic-temp-cleanup';

describe('cleanupStaleAtomicTempFiles', () => {
  it('removes aged orphaned .tmp.* files matching target prefix while preserving fresh temps and non-matching files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-bridge-tmp-cleanup-'));
    try {
      const targetPath = path.join(dir, 'antifan_bridge_dev.json');
      fs.writeFileSync(targetPath, '{"status":"listening"}', 'utf8');

      const nowMs = 1_700_000_000_000;
      const staleTime = new Date(nowMs - ATOMIC_TEMP_STALE_MAX_AGE_MS - 60_000);
      const freshTime = new Date(nowMs - 10_000);

      const staleFiles: string[] = [];
      for (let i = 0; i < 5; i++) {
        const p = path.join(dir, `.antifan_bridge_dev.json.tmp.${1000 + i}-deadbeef${i}`);
        fs.writeFileSync(p, '', 'utf8');
        fs.utimesSync(p, staleTime, staleTime);
        staleFiles.push(p);
      }

      const freshSame = path.join(dir, `.antifan_bridge_dev.json.tmp.${nowMs}-active1`);
      fs.writeFileSync(freshSame, '', 'utf8');
      fs.utimesSync(freshSame, freshTime, freshTime);

      const otherPrefix = path.join(dir, `.antifan_bridge.json.tmp.${1000}-other`);
      fs.writeFileSync(otherPrefix, '', 'utf8');
      fs.utimesSync(otherPrefix, staleTime, staleTime);

      const unrelated = path.join(dir, '.other.tmp.123');
      fs.writeFileSync(unrelated, '', 'utf8');
      fs.utimesSync(unrelated, staleTime, staleTime);

      const removed = cleanupStaleAtomicTempFiles(targetPath, { nowMs });
      assert.equal(removed, 5);

      for (const p of staleFiles) {
        assert.equal(fs.existsSync(p), false, `stale orphan ${path.basename(p)} must be removed`);
      }
      assert.equal(fs.existsSync(freshSame), true, 'fresh .tmp.* inside active age window must survive');
      assert.equal(fs.existsSync(targetPath), true, 'primary bridge target must never be removed');
      assert.equal(fs.existsSync(otherPrefix), true, 'different target prefix must not be removed by this target sweep');
      assert.equal(fs.existsSync(unrelated), true, 'unrelated temp files must stay untouched');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns 0 cleanly when the target directory does not exist', () => {
    const missing = path.join(os.tmpdir(), `antifan-missing-dir-${process.pid}-${Date.now()}`, 'bridge.json');
    assert.equal(cleanupStaleAtomicTempFiles(missing), 0);
  });
});
