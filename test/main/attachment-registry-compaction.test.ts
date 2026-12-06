import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { issueRuntimeLease, makeControlPlaneId } from '../../src/shared/control-plane-contracts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('AttachmentRegistry compaction serialization, retry backoff, and memory eviction', () => {
  it('prunes abandoned expired active records past 24h from both disk and memory while keeping fresh or in-flight ones', async () => {
    const dir = makeTempDir('antifan-att-evict-');
    const registry = new AttachmentRegistry(undefined, dir);
    try {
      const projectId = makeControlPlaneId('project');
      const workspaceId = makeControlPlaneId('workspace');
      const lease = issueRuntimeLease(projectId, workspaceId);

      const oldActive = await registry.issueAttachment(
        makeControlPlaneId('run'),
        makeControlPlaneId('attempt'),
        projectId,
        workspaceId,
        { backendId: 'mcp', grant: 'write', lease, leaseToken: lease.token }
      );
      const oldInFlight = await registry.issueAttachment(
        makeControlPlaneId('run'),
        makeControlPlaneId('attempt'),
        projectId,
        workspaceId,
        { backendId: 'mcp', grant: 'write', lease, leaseToken: lease.token }
      );
      const freshActive = await registry.issueAttachment(
        makeControlPlaneId('run'),
        makeControlPlaneId('attempt'),
        projectId,
        workspaceId,
        { backendId: 'mcp', grant: 'write', lease, leaseToken: lease.token }
      );

      const expiredPastRetention = Date.now() - 25 * 60 * 60 * 1000;
      const oldRec = registry.getAttachment(oldActive.record.id)!;
      oldRec.expiresAt = expiredPastRetention;
      const oldInFlightRec = registry.getAttachment(oldInFlight.record.id)!;
      oldInFlightRec.expiresAt = expiredPastRetention;
      (registry as unknown as { inFlightRpcCounts: Map<string, number> }).inFlightRpcCounts.set(oldInFlight.record.id, 1);

      await registry.compact();

      assert.equal(registry.getRecord(oldActive.record.id), undefined, 'expired active record past 24h must be evicted from memory');
      assert.ok(registry.getRecord(oldInFlight.record.id), 'expired record with in-flight RPC must not be evicted mid-call');
      assert.ok(registry.getRecord(freshActive.record.id), 'fresh active record must survive compaction');

      const internal = registry as unknown as {
        activeRevisionByAttachment: Map<string, string>;
        revisionHistoryByAttachment: Map<string, string[]>;
        attemptIndex: Map<string, Set<string>>;
        lastPersistedAtMs: Map<string, number>;
      };
      assert.equal(internal.activeRevisionByAttachment.has(oldActive.record.id), false);
      assert.equal(internal.revisionHistoryByAttachment.has(oldActive.record.id), false);
      assert.equal(internal.attemptIndex.has(oldActive.record.attemptId), false);
      assert.equal(internal.lastPersistedAtMs.has(oldActive.record.id), false);

      const lines = fs
        .readFileSync(path.join(dir, 'attachments-v1.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      assert.equal(lines.length, 2, 'only non-pruned records should remain on disk');

      // Evicted record's secret must be retired to the persisted ledger so it can never be reused.
      const retiredPath = path.join(dir, 'retired-attachment-secrets-v1.json');
      assert.equal(fs.existsSync(retiredPath), true, 'eviction must persist retired-attachment-secrets-v1.json');
      const retiredJson = fs.readFileSync(retiredPath, 'utf8');
      assert.ok(retiredJson.includes(oldActive.record.secretHash), 'evicted record secretHash must be recorded in retired-attachment-secrets-v1.json');
    } finally {
      registry.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries transient Windows EPERM rename errors and succeeds without leaving temp files', async () => {
    const dir = makeTempDir('antifan-att-retry-');
    const registry = new AttachmentRegistry(undefined, dir);
    const origRename = fs.promises.rename;
    let renameAttempts = 0;
    try {
      const projectId = makeControlPlaneId('project');
      const workspaceId = makeControlPlaneId('workspace');
      const lease = issueRuntimeLease(projectId, workspaceId);
      const issued = await registry.issueAttachment(
        makeControlPlaneId('run'),
        makeControlPlaneId('attempt'),
        projectId,
        workspaceId,
        { backendId: 'mcp', grant: 'write', lease, leaseToken: lease.token }
      );

      (fs.promises as unknown as { rename: typeof fs.promises.rename }).rename = (async (from: fs.PathLike, to: fs.PathLike) => {
        renameAttempts += 1;
        if (renameAttempts <= 2) {
          const err = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }
        return origRename(from, to);
      }) as typeof fs.promises.rename;

      await registry.compact();

      assert.equal(renameAttempts, 3, 'compaction should retry transient EPERM before succeeding');
      assert.ok(registry.getRecord(issued.record.id));
      const strayTmp = fs.readdirSync(dir).filter((f) => f.includes('.tmp-'));
      assert.deepEqual(strayTmp, []);
    } finally {
      (fs.promises as unknown as { rename: typeof fs.promises.rename }).rename = origRename;
      registry.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serializes auto-compaction inside mutationLock and applies cooldown backoff after persistent EPERM so appends do not storm', async () => {
    const dir = makeTempDir('antifan-att-backoff-');
    const registry = new AttachmentRegistry(undefined, dir);
    const origRename = fs.promises.rename;
    let renameAttempts = 0;
    try {
      const projectId = makeControlPlaneId('project');
      const workspaceId = makeControlPlaneId('workspace');
      const lease = issueRuntimeLease(projectId, workspaceId);

      // Force auto-compaction threshold on the next append
      (registry as unknown as { uncompactedFramesCount: number }).uncompactedFramesCount = 499;

      (fs.promises as unknown as { rename: typeof fs.promises.rename }).rename = (async () => {
        renameAttempts += 1;
        const err = new Error('EPERM: locked') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      }) as typeof fs.promises.rename;

      // First issue crosses 500 -> triggers 1 compaction (1 initial + 3 retries = 4 rename attempts), then enters 30s cooldown.
      const first = await registry.issueAttachment(
        makeControlPlaneId('run'),
        makeControlPlaneId('attempt'),
        projectId,
        workspaceId,
        { backendId: 'mcp', grant: 'write', lease, leaseToken: lease.token }
      );
      assert.equal(renameAttempts, 4, 'initial compaction should attempt 1 + 3 retries');

      // Subsequent appends during cooldown must NOT re-trigger compaction storm.
      for (let i = 0; i < 5; i++) {
        await registry.issueAttachment(
          makeControlPlaneId('run'),
          makeControlPlaneId('attempt'),
          projectId,
          workspaceId,
          { backendId: 'mcp', grant: 'write', lease, leaseToken: lease.token }
        );
      }
      assert.equal(renameAttempts, 4, 'cooldown must suppress repeated compaction storms after failure');
      assert.ok(registry.getRecord(first.record.id), 'failed compaction must preserve in-memory records');
      const strayTmp = fs.readdirSync(dir).filter((f) => f.includes('.tmp-'));
      assert.deepEqual(strayTmp, [], 'failed compaction must clean up temp files');
    } finally {
      (fs.promises as unknown as { rename: typeof fs.promises.rename }).rename = origRename;
      registry.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the 500th frame on disk across issue, revision rotation, and revoke when auto-compaction succeeds', async () => {
    const dir = makeTempDir('antifan-att-500th-');
    const registry = new AttachmentRegistry(undefined, dir);
    const replayed = new AttachmentRegistry(undefined, dir);
    try {
      const projectId = makeControlPlaneId('project');
      const workspaceId = makeControlPlaneId('workspace');
      const lease = issueRuntimeLease(projectId, workspaceId);

      // 1. Trigger auto-compaction on issueAttachment (500th frame)
      const internal = registry as unknown as { uncompactedFramesCount: number };
      internal.uncompactedFramesCount = 499;
      const issued = await registry.issueAttachment(
        makeControlPlaneId('run'),
        makeControlPlaneId('attempt'),
        projectId,
        workspaceId,
        { backendId: 'mcp', grant: 'write', lease, leaseToken: lease.token }
      );
      assert.equal(internal.uncompactedFramesCount, 0, '500th-frame issueAttachment must actually run auto-compaction');

      // 2. Trigger auto-compaction on rotateAuthorityRevision (500th frame)
      internal.uncompactedFramesCount = 499;
      const rotatedRev = await registry.rotateAuthorityRevision(issued.record.id, { documentGeneration: 2 });
      assert.equal(internal.uncompactedFramesCount, 0, '500th-frame rotateAuthorityRevision must actually run auto-compaction');

      // 3. Issue a second attachment and trigger auto-compaction on revokeAttachment (500th frame)
      const toRevoke = await registry.issueAttachment(
        makeControlPlaneId('run'),
        makeControlPlaneId('attempt'),
        projectId,
        workspaceId,
        { backendId: 'mcp', grant: 'write', lease, leaseToken: lease.token }
      );
      internal.uncompactedFramesCount = 499;
      await registry.revokeAttachment(toRevoke.record.id);
      assert.equal(internal.uncompactedFramesCount, 0, '500th-frame revokeAttachment must actually run auto-compaction');

      const compactedLines = fs
        .readFileSync(path.join(dir, 'attachments-v1.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      assert.equal(compactedLines.length, 2, 'compacted JSONL on disk must contain exactly 2 snapshots (not raw WAL frames)');

      // Replay from disk into a fresh registry to prove none of the 500th frames were lost or reverted
      await replayed.initialize();
      const reloadedIssued = replayed.getRecord(issued.record.id);
      assert.ok(reloadedIssued, '500th-frame issueAttachment must survive auto-compaction on disk');
      assert.equal(reloadedIssued.authorityRevision, rotatedRev, '500th-frame revision rotation must survive auto-compaction');
      assert.equal(reloadedIssued.documentGeneration, 2, 'rotated documentGeneration must survive auto-compaction');

      const reloadedRevoked = replayed.getRecord(toRevoke.record.id);
      assert.ok(reloadedRevoked);
      assert.equal(reloadedRevoked.state, 'revoked', '500th-frame revocation must not resurrect as active on disk');
    } finally {
      replayed.dispose();
      registry.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps attachments-v1.jsonl.quarantine-* to 5 newest files without touching invocations quarantine files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-attach-qcap-'));
    const invocationsDir = path.join(dir, 'invocations');
    fs.mkdirSync(invocationsDir, { recursive: true });
    const base = path.join(dir, 'attachments-v1.jsonl');
    for (let i = 1; i <= 7; i++) {
      fs.writeFileSync(`${base}.quarantine-${1000 + i}-aa${i}`, `old-${i}`, 'utf8');
    }
    const protectedInvocationQ = path.join(invocationsDir, 'ledger.quarantine-1');
    fs.writeFileSync(protectedInvocationQ, 'keep-me', 'utf8');
    fs.writeFileSync(base, '{corrupt-json\n', 'utf8');

    const registry = new AttachmentRegistry(undefined, dir);
    try {
      await assert.rejects(() => registry.initialize(), /quarantined/i);

      const kept = fs.readdirSync(dir).filter((n) => n.startsWith('attachments-v1.jsonl.quarantine-'));
      assert.equal(kept.length, 5, `expected max 5 quarantine files, got ${kept.length}`);
      assert.equal(kept.includes('attachments-v1.jsonl.quarantine-1001-aa1'), false);
      assert.equal(kept.includes('attachments-v1.jsonl.quarantine-1002-aa2'), false);
      assert.equal(fs.existsSync(protectedInvocationQ), true, 'invocations/*.quarantine-* must never be deleted');
    } finally {
      registry.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes attachments-v1.jsonl.quarantine-* older than 7 days on healthy initialize() while keeping fresh ones and invocations/', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-attach-qttl-'));
    const invocationsDir = path.join(dir, 'invocations');
    fs.mkdirSync(invocationsDir, { recursive: true });
    const base = path.join(dir, 'attachments-v1.jsonl');
    const staleQ = `${base}.quarantine-${Date.now() - 8 * 24 * 3600 * 1000}-old1`;
    const freshQ = `${base}.quarantine-${Date.now() - 1000}-new1`;
    const protectedInvQ = path.join(invocationsDir, 'ledger.quarantine-old');
    fs.writeFileSync(staleQ, 'stale-quarantine', 'utf8');
    fs.writeFileSync(freshQ, 'fresh-quarantine', 'utf8');
    fs.writeFileSync(protectedInvQ, 'invocations-keep', 'utf8');

    const eightDaysAgoSec = (Date.now() - 8 * 24 * 3600 * 1000) / 1000;
    fs.utimesSync(staleQ, eightDaysAgoSec, eightDaysAgoSec);

    // Seed a valid attachments-v1.jsonl (so initialize() takes the healthy path)
    const seeder = new AttachmentRegistry(undefined, dir);
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId);
    await seeder.issueAttachment(makeControlPlaneId('run'), makeControlPlaneId('attempt'), projectId, workspaceId, {
      backendId: 'mcp',
      grant: 'write',
      lease,
      leaseToken: lease.token,
    });
    seeder.dispose();

    const registry = new AttachmentRegistry(undefined, dir);
    try {
      await registry.initialize();
      assert.equal(fs.existsSync(staleQ), false, '>7d quarantine file must be pruned on startup');
      assert.equal(fs.existsSync(freshQ), true, '<7d quarantine file must be preserved');
      assert.equal(fs.existsSync(protectedInvQ), true, 'invocations quarantine must never be touched');
    } finally {
      registry.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
