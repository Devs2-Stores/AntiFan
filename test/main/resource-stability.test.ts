import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ArtifactStore } from '../../src/main/tools/artifact-store';
import { CapabilityError } from '../../src/shared/control-plane-contracts';

describe('P1-8: Resource Stability & Eviction Bounds', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-resource-stability-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  describe('ArtifactStore Resource Stability & Eviction Bounds', () => {
    it('enforces single-artifact ceiling (maxArtifactBytes) via truncation by default', () => {
      const maxArtifactBytes = 512;
      const store = new ArtifactStore({
        root: path.join(tempDir, 'artifacts-single-cap'),
        maxArtifactBytes,
      });

      const oversizedData = Buffer.alloc(2048, 0x41); // 2 KB of 'A's
      const ref = store.stage({
        kind: 'screenshot',
        mime: 'image/png',
        data: oversizedData,
        runId: 'run-trunc-test',
        attemptId: 'att-1',
        projectId: 'project-test',
        workspaceId: 'workspace-test',
        overflowMode: 'truncate',
      });

      assert.strictEqual(ref.byteLength, maxArtifactBytes, 'Payload must be capped to maxArtifactBytes');
      assert.strictEqual(ref.truncated, true, 'Truncated flag must be true');

      const stat = fs.statSync(ref.path);
      assert.strictEqual(stat.size, maxArtifactBytes, 'On-disk file size must not exceed maxArtifactBytes');

      const stats = store.getStats();
      assert.strictEqual(stats.storedBytes, maxArtifactBytes, 'Store stats must reflect capped byte count');
    });

    it('enforces single-artifact ceiling (maxArtifactBytes) via reject mode without writing bytes', () => {
      const maxArtifactBytes = 512;
      const store = new ArtifactStore({
        root: path.join(tempDir, 'artifacts-reject-cap'),
        maxArtifactBytes,
      });

      const oversizedData = Buffer.alloc(2048, 0x42);
      assert.throws(
        () =>
          store.stage({
            kind: 'screenshot',
            mime: 'image/png',
            data: oversizedData,
            runId: 'run-reject-test',
            attemptId: 'att-1',
            projectId: 'project-test',
            workspaceId: 'workspace-test',
            overflowMode: 'reject',
          }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'ARTIFACT_TOO_LARGE'
      );

      const stats = store.getStats();
      assert.strictEqual(stats.artifactCount, 0, 'No artifact must be indexed on reject');
      assert.strictEqual(stats.storedBytes, 0, 'Zero bytes stored on reject');
    });

    it('enforces run-level budget ceiling (maxRunBytes) and rejects staging when budget is exceeded', () => {
      const maxRunBytes = 3000;
      const maxArtifactBytes = 2000;
      const store = new ArtifactStore({
        root: path.join(tempDir, 'artifacts-run-cap'),
        maxRunBytes,
        maxArtifactBytes,
      });

      const runId = 'run-budget-1';
      // Artifact 1: 1500 bytes -> committed: 1500
      const ref1 = store.stage({
        kind: 'dom',
        mime: 'text/html',
        data: Buffer.alloc(1500, 0x61),
        runId,
        attemptId: 'att-1',
        projectId: 'project-test',
        workspaceId: 'workspace-test',
      });
      assert.strictEqual(ref1.byteLength, 1500);

      // Artifact 2: 1000 bytes -> committed: 2500 <= 3000
      const ref2 = store.stage({
        kind: 'dom',
        mime: 'text/html',
        data: Buffer.alloc(1000, 0x62),
        runId,
        attemptId: 'att-1',
        projectId: 'project-test',
        workspaceId: 'workspace-test',
      });
      assert.strictEqual(ref2.byteLength, 1000);

      // Artifact 3: 1000 bytes -> 2500 + 1000 = 3500 > 3000 -> must fail closed
      assert.throws(
        () =>
          store.stage({
            kind: 'dom',
            mime: 'text/html',
            data: Buffer.alloc(1000, 0x63),
            runId,
            attemptId: 'att-1',
            projectId: 'project-test',
            workspaceId: 'workspace-test',
          }),
        (err: unknown) =>
          err instanceof CapabilityError &&
          err.code === 'ARTIFACT_TOO_LARGE' &&
          err.message.includes('Run artifact budget exceeded')
      );

      // Verify disk usage for the run stayed capped at 2500 bytes (<= 3000)
      const runDir = path.join(tempDir, 'artifacts-run-cap', runId);
      const files = fs.readdirSync(runDir).filter((f) => f.endsWith('.artifact'));
      let diskTotal = 0;
      for (const file of files) {
        diskTotal += fs.statSync(path.join(runDir, file)).size;
      }
      assert.strictEqual(diskTotal, 2500, 'On-disk run bytes must not exceed budget');

      // Preflight confirms the shortfall
      const preflightDenied = store.preflight({ runId, artifactBytes: 600 });
      assert.strictEqual(preflightDenied.granted, false);
      assert.strictEqual(preflightDenied.reason, 'RUN_BUDGET_EXCEEDED');

      const preflightGranted = store.preflight({ runId, artifactBytes: 400 });
      assert.strictEqual(preflightGranted.granted, true);
      assert.ok(preflightGranted.leaseToken);
      store.releaseLease(runId, preflightGranted.leaseToken);
    });

    it('enforces store-wide retention budget (sweepRetention) and reconciles in-memory tracking', () => {
      const storeRoot = path.join(tempDir, 'artifacts-sweep-budget');
      const store = new ArtifactStore({ root: storeRoot });

      // Stage 5 artifacts in separate runs, 1000 bytes each (total 5000 bytes)
      const refs: Array<{ id: string; path: string; runId: string }> = [];
      for (let i = 1; i <= 5; i++) {
        const isPermanent = i === 1; // First artifact is permanent evidence
        const ref = store.stage({
          kind: isPermanent ? 'report' : 'screenshot',
          mime: isPermanent ? 'application/json' : 'image/png',
          data: Buffer.alloc(1000, i),
          runId: `run-sweep-${i}`,
          attemptId: 'att-1',
          projectId: 'project-test',
          workspaceId: 'workspace-test',
          retentionPolicy: isPermanent ? 'permanent' : undefined,
        });
        refs.push({ id: ref.id, path: ref.path, runId: ref.runId });
      }

      // Age files deterministically via fs.utimesSync from oldest (i=1) to newest (i=5).
      // Note: fs.utimesSync sets explicit timestamps instead of wall-clock sleep to maintain
      // deterministic LRU ordering without stalling the test suite.
      const now = Date.now();
      for (let i = 0; i < refs.length; i++) {
        const mtimeSec = (now - (10 - i) * 60 * 1000) / 1000;
        fs.utimesSync(refs[i]!.path, mtimeSec, mtimeSec);
      }

      // Sweep with budget of 2500 bytes, minProtectAgeMs: 0
      const sweepResult = store.sweepRetention({
        maxBytes: 2500,
        minProtectAgeMs: 0,
      });

      assert.ok(sweepResult.deletedFiles >= 2, `Expected at least 2 deletions, got ${sweepResult.deletedFiles}`);
      assert.ok(sweepResult.remainingBytes <= 2500, `Remaining bytes ${sweepResult.remainingBytes} must be <= 2500`);

      // Permanent artifact (i=1) must survive even though it was the oldest
      assert.strictEqual(fs.existsSync(refs[0]!.path), true, 'Permanent artifact must survive budget sweep');
      assert.ok(store.get(refs[0]!.id), 'Permanent artifact must remain in store index');

      // The next oldest non-permanent artifacts (i=2, i=3) must have been evicted
      assert.strictEqual(fs.existsSync(refs[1]!.path), false, 'Oldest non-permanent artifact must be unlinked');
      assert.strictEqual(store.get(refs[1]!.id), undefined, 'Evicted artifact must be purged from store index');

      // Reconciled store stats must accurately match remaining on-disk files
      const stats = store.getStats();
      assert.strictEqual(stats.artifactCount, sweepResult.scannedFiles - sweepResult.deletedFiles);
      assert.strictEqual(stats.storedBytes, sweepResult.remainingBytes);
      assert.ok(stats.storedBytes <= 2500, 'Reconciled storedBytes must stay under maxBytes cap');
    });

    it('enforces age-based retention and purges stale artifacts deterministically', () => {
      const storeRoot = path.join(tempDir, 'artifacts-sweep-age');
      const store = new ArtifactStore({ root: storeRoot });

      // Stale artifact: backdated to 48 hours ago
      // Note: fs.utimesSync deterministically simulates 48-hour age without wall-clock sleep.
      const staleRef = store.stage({
        kind: 'dom',
        mime: 'text/html',
        data: '<div>stale content</div>',
        runId: 'run-stale',
        attemptId: 'att-1',
        projectId: 'project-test',
        workspaceId: 'workspace-test',
      });
      const twoDaysAgoSec = (Date.now() - 48 * 3600 * 1000) / 1000;
      fs.utimesSync(staleRef.path, twoDaysAgoSec, twoDaysAgoSec);

      // Fresh artifact: created now
      const freshRef = store.stage({
        kind: 'dom',
        mime: 'text/html',
        data: '<div>fresh content</div>',
        runId: 'run-fresh',
        attemptId: 'att-1',
        projectId: 'project-test',
        workspaceId: 'workspace-test',
      });

      const sweepResult = store.sweepRetention({
        maxAgeMs: 24 * 3600 * 1000,
        minProtectAgeMs: 0,
      });

      assert.strictEqual(sweepResult.deletedFiles, 1, 'Exactly one stale file must be deleted');
      assert.strictEqual(fs.existsSync(staleRef.path), false, 'Stale file must be unlinked');
      assert.strictEqual(fs.existsSync(freshRef.path), true, 'Fresh file must be preserved');
      assert.strictEqual(store.get(staleRef.id), undefined, 'Stale artifact must be purged from store index');
      assert.ok(store.get(freshRef.id), 'Fresh artifact must remain indexed');
    });
  });
});
