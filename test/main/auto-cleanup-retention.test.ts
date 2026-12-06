import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  cleanupStalePidTempFiles,
  isPidAlive,
  writeFileAtomicBestEffort,
} from '../../src/main/bridge/atomic-temp-cleanup';
import { pruneNeutralRuntimeAnnotations } from '../../src/main/bridge/annotation-manager';

describe('Auto-cleanup and retention utilities (Round 4)', () => {
  it('writes atomically with Windows EPERM retry and unlinks .tmp-<pid> cleanly when rename fails permanently', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-atomic-write-'));
    const target = path.join(dir, 'commit-pressure.json');
    try {
      // 1. Transient EPERM succeeds on retry without leaving temp files
      let attempts = 0;
      const origRename = fs.promises.rename;
      const ok = await writeFileAtomicBestEffort(target, '{"ok":true}\n', {
        pid: 4242,
        retryDelaysMs: [1, 1],
        renameFn: async (a, b) => {
          attempts += 1;
          if (attempts === 1) {
            const err = new Error('EPERM') as NodeJS.ErrnoException;
            err.code = 'EPERM';
            throw err;
          }
          return origRename(a, b);
        },
      });
      assert.equal(ok, true);
      assert.equal(attempts, 2);
      assert.equal(fs.readFileSync(target, 'utf8'), '{"ok":true}\n');
      assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp-')), []);

      // 2. Permanent EPERM unlinks .tmp-<pid> cleanly (0 leaked .tmp files)
      const ok2 = await writeFileAtomicBestEffort(target, '{"ok":false}\n', {
        pid: 4242,
        retryDelaysMs: [1, 1],
        renameFn: async () => {
          const err = new Error('EPERM') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        },
      });
      assert.equal(ok2, false);
      assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp-')), []);
      assert.equal(fs.readFileSync(target, 'utf8'), '{"ok":true}\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cleans orphaned .tmp-<deadPid> pressure files while preserving live-PID recent tmps and state files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-pid-tmp-'));
    try {
      const commitFile = path.join(dir, 'commit-pressure.json');
      const diskFile = path.join(dir, 'disk-pressure.json');
      const deadCommitTmp = `${commitFile}.tmp-999991`;
      const deadDiskTmp1 = `${diskFile}.tmp-999992`;
      const deadDiskTmp2 = `${diskFile}.tmp-999993`;
      const liveDiskTmp = `${diskFile}.tmp-${process.pid}`;
      const livePeerTmp = `${commitFile}.tmp-888888`;

      fs.writeFileSync(commitFile, 'live-commit', 'utf8');
      fs.writeFileSync(diskFile, 'live-disk', 'utf8');
      fs.writeFileSync(deadCommitTmp, 'stale-1', 'utf8');
      fs.writeFileSync(deadDiskTmp1, 'stale-2', 'utf8');
      fs.writeFileSync(deadDiskTmp2, 'stale-3', 'utf8');
      fs.writeFileSync(liveDiskTmp, 'current-proc', 'utf8');
      fs.writeFileSync(livePeerTmp, 'alive-peer', 'utf8');

      assert.equal(isPidAlive(process.pid), true);
      assert.equal(isPidAlive(-1), false);

      const res = cleanupStalePidTempFiles([commitFile, diskFile], {
        currentPid: process.pid,
        isPidAlive: (pid) => pid === 888888 || pid === process.pid,
        nowMs: Date.now(),
        maxAgeMs: 60_000,
      });

      assert.equal(res.scanned, 5);
      assert.equal(res.removed, 3);
      assert.ok(res.freedBytes >= 21);
      assert.equal(fs.existsSync(deadCommitTmp), false);
      assert.equal(fs.existsSync(deadDiskTmp1), false);
      assert.equal(fs.existsSync(deadDiskTmp2), false);
      assert.equal(fs.existsSync(liveDiskTmp), true);
      assert.equal(fs.existsSync(livePeerTmp), true);
      assert.equal(fs.existsSync(commitFile), true);
      assert.equal(fs.existsSync(diskFile), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes neutral runtime annotations past TTL and cap while protecting recent files and qa-receipts', () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-neutral-ann-'));
    try {
      const base = path.join(runtimeDir, 'annotations', '.antifan');
      const annDir = path.join(base, 'annotations');
      const snapDir = path.join(base, 'snapshots');
      const receiptsDir = path.join(base, 'qa-receipts');
      fs.mkdirSync(annDir, { recursive: true });
      fs.mkdirSync(snapDir, { recursive: true });
      fs.mkdirSync(receiptsDir, { recursive: true });

      const nowMs = Date.now();
      const oldSec = (nowMs - 20 * 24 * 3600 * 1000) / 1000;
      const midSec = (nowMs - 3 * 24 * 3600 * 1000) / 1000;
      const freshSec = (nowMs - 2 * 3600 * 1000) / 1000;

      // 10 expired (>14d), 15 mid-aged (3d, capped to 10 total remaining with fresh), 5 fresh (<24h protected)
      const oldFiles: string[] = [];
      for (let i = 0; i < 10; i += 1) {
        const p = path.join(i % 2 === 0 ? annDir : snapDir, `element_old_${i}.${i % 2 === 0 ? 'md' : 'png'}`);
        fs.writeFileSync(p, Buffer.alloc(1024, 'o'));
        fs.utimesSync(p, oldSec, oldSec);
        oldFiles.push(p);
      }
      const midFiles: string[] = [];
      for (let i = 0; i < 15; i += 1) {
        const p = path.join(annDir, `element_mid_${i}.md`);
        fs.writeFileSync(p, Buffer.alloc(1024, 'm'));
        fs.utimesSync(p, midSec + i * 10, midSec + i * 10);
        midFiles.push(p);
      }
      const freshFiles: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const p = path.join(annDir, `element_fresh_${i}.md`);
        fs.writeFileSync(p, Buffer.alloc(1024, 'f'));
        fs.utimesSync(p, freshSec, freshSec);
        freshFiles.push(p);
      }
      const receiptFile = path.join(receiptsDir, 'receipt.json');
      fs.writeFileSync(receiptFile, '{"keep":true}');
      fs.utimesSync(receiptFile, oldSec, oldSec);

      const res = pruneNeutralRuntimeAnnotations(runtimeDir, {
        maxAgeMs: 14 * 24 * 3600 * 1000,
        minProtectAgeMs: 24 * 3600 * 1000,
        maxFiles: 10,
        nowMs,
      });

      // 30 files initially -> 10 expired removed + 10 oldest mid removed to cap at 10 (5 newest mid + 5 fresh)
      assert.equal(res.scannedFiles, 30);
      assert.equal(res.deletedFiles, 20);
      assert.equal(res.freedBytes, 20 * 1024);
      assert.equal(oldFiles.some((f) => fs.existsSync(f)), false);
      assert.equal(freshFiles.every((f) => fs.existsSync(f)), true);
      assert.equal(midFiles.slice(0, 10).some((f) => fs.existsSync(f)), false);
      assert.equal(midFiles.slice(10).every((f) => fs.existsSync(f)), true);
      assert.equal(fs.existsSync(receiptFile), true, 'qa-receipts must never be touched');
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it('never follows symlink or junction parent directories when pruning neutral runtime annotations', () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-neutral-sym-rt-'));
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-neutral-sym-ext-'));
    try {
      const antifanDir = path.join(runtimeDir, 'annotations', '.antifan');
      fs.mkdirSync(antifanDir, { recursive: true });
      const nowMs = Date.now();
      const oldSec = (nowMs - 20 * 24 * 3600 * 1000) / 1000;
      const extFile = path.join(externalDir, 'keep-external.md');
      fs.writeFileSync(extFile, Buffer.alloc(1024, 'e'));
      fs.utimesSync(extFile, oldSec, oldSec);

      fs.symlinkSync(externalDir, path.join(antifanDir, 'annotations'), process.platform === 'win32' ? 'junction' : 'dir');

      const res = pruneNeutralRuntimeAnnotations(runtimeDir, { nowMs });
      assert.equal(res.scannedFiles, 0);
      assert.equal(res.deletedFiles, 0);
      assert.equal(fs.existsSync(extFile), true, 'files behind a symlink/junction directory must remain untouched');
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
      fs.rmSync(externalDir, { recursive: true, force: true });
    }
  });
});
