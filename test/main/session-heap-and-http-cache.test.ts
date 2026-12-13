import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Session } from 'electron';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { InvocationLedger } from '../../src/main/session/invocation-ledger';
import {
  DEFAULT_HTTP_CACHE_TRIM_THRESHOLD_BYTES,
  trimOversizedHttpCaches,
} from '../../src/main/browser/browser-session-partition';
import {
  issueRuntimeLease,
  makeControlPlaneId,
  type ClientInvocationIntent,
  type MainResolvedAuthority,
} from '../../src/shared/control-plane-contracts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Session heap eviction and HTTP cache trimming', () => {
  it('clears invocationNonces and fires onAttachmentDisposed on revoke and expiry', async () => {
    const dir = makeTempDir('antifan-nonce-evict-');
    const registry = new AttachmentRegistry(undefined, dir);
    const disposedIds: string[] = [];
    const unsubscribe = registry.onAttachmentDisposed((record) => {
      disposedIds.push(record.id);
    });

    try {
      const projectId = makeControlPlaneId('project');
      const workspaceId = makeControlPlaneId('workspace');
      const lease = issueRuntimeLease(projectId, workspaceId);
      const issued = await registry.issueAttachment(
        makeControlPlaneId('run'),
        makeControlPlaneId('attempt'),
        projectId,
        workspaceId,
        { backendId: 'mcp', lease, leaseToken: lease.token, boundPid: process.pid, ttlMs: 60_000 },
      );

      assert.equal(issued.record.boundPid, process.pid);
      registry.validateAttachment({
        attachmentId: issued.record.id,
        attachmentSecret: issued.launch.secret,
        ownerPid: process.pid,
        invocationId: 'inv-1',
      });
      const nonceMap = (registry as unknown as { invocationNonces: Map<string, Set<string>> }).invocationNonces;
      assert.equal(nonceMap.get(issued.record.id)?.has('inv-1'), true);

      await registry.revokeForAttempt(issued.record.attemptId);
      assert.equal(nonceMap.has(issued.record.id), false);
      assert.equal(disposedIds.includes(issued.record.id), true);

      const expiring = await registry.issueAttachment(
        makeControlPlaneId('run'),
        makeControlPlaneId('attempt'),
        projectId,
        workspaceId,
        { backendId: 'mcp', lease, leaseToken: lease.token, boundPid: process.pid, ttlMs: 150 },
      );
      registry.validateAttachment({
        attachmentId: expiring.record.id,
        attachmentSecret: expiring.launch.secret,
        ownerPid: process.pid,
        invocationId: 'inv-2',
      });
      await new Promise((r) => setTimeout(r, 200));
      const gone = await registry.revokeGoneOwnerAttachments();
      assert.deepEqual(gone.expired, [expiring.record.id]);
      assert.equal(nonceMap.has(expiring.record.id), false);
      assert.equal(disposedIds.includes(expiring.record.id), true);
    } finally {
      unsubscribe();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('InvocationLedger.evictPartition skips active in-flight claims and evicts idle partition caches cleanly', async () => {
    const dir = makeTempDir('antifan-ledger-evict-');
    const ledger = new InvocationLedger({ dataRoot: dir });
    await ledger.initialize();
    const attachmentId = makeControlPlaneId('attachment');
    const authority: MainResolvedAuthority = {
      attachmentId,
      authorityRevision: 'rev-evict-1',
      revisionNumber: 1,
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      attemptId: 'att-1',
      backendId: 'mcp',
      grant: 'write',
      hostEpoch: 1,
      runtimePid: process.pid,
      runtimeLeaseToken: 'lease-tok-1',
      leaseExpiresAt: Date.now() + 3_600_000,
      issuedAt: Date.now(),
    };
    const intent: ClientInvocationIntent = {
      requestId: 'req-1',
      idempotencyKey: 'idem-1',
      attachmentId,
      attachmentSecret: 'sec-1',
      authorityRevision: 'rev-evict-1',
      name: 'browser.eval',
      params: { expression: '1+1' },
    };

    try {
      const claim = await ledger.claimOrObserve(intent, authority, 'policy-digest-1', 1, 'public');
      assert.equal(ledger.evictPartition(attachmentId), false, 'must retain hot partition while a call is in flight');

      await ledger.settle(claim.invocationId, 'completed', { ok: true });
      assert.equal(ledger.getRecord(claim.invocationId)?.state, 'completed');

      assert.equal(ledger.evictPartition(attachmentId), true);
      assert.equal(ledger.getStats().partitionCount, 0);
      assert.equal(ledger.getRecord(claim.invocationId), undefined);
    } finally {
      await ledger.drain();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('trimOversizedHttpCaches calls clearCache only above threshold and never calls clearStorageData', async () => {
    const calls: Array<{ partition: string; method: string }> = [];
    const makeSession = (partition: string, cacheSize: number): Session => ({
      getCacheSize: async () => {
        calls.push({ partition, method: 'getCacheSize' });
        return cacheSize;
      },
      clearCache: async () => {
        calls.push({ partition, method: 'clearCache' });
      },
      clearStorageData: async () => {
        calls.push({ partition, method: 'clearStorageData' });
      },
    } as unknown as Session);

    const sessions = new Map<string, Session>([
      ['persist:profile-heavy', makeSession('persist:profile-heavy', DEFAULT_HTTP_CACHE_TRIM_THRESHOLD_BYTES + 1024)],
      ['persist:profile-light', makeSession('persist:profile-light', 1024)],
    ]);

    const res = await trimOversizedHttpCaches({
      partitions: Array.from(sessions.keys()),
      resolveSession: (p: string) => sessions.get(p),
    });

    assert.deepEqual(res, {
      scannedPartitions: 2,
      trimmedPartitions: 1,
    });
    assert.deepEqual(
      calls.filter((c) => c.method === 'clearCache').map((c) => c.partition),
      ['persist:profile-heavy'],
    );
    assert.equal(calls.some((c) => c.method === 'clearStorageData'), false);
  });

  it('trimOversizedHttpCaches bounds concurrent getCacheSize scans', async () => {
    let active = 0;
    let peak = 0;
    const partitions = Array.from({ length: 10 }, (_, idx) => `persist:p-${idx}`);
    const makeSession = (): Session => ({
      getCacheSize: async () => {
        active += 1;
        if (active > peak) peak = active;
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return 1024;
      },
      clearCache: async () => {},
    } as unknown as Session);
    const map = new Map(partitions.map((p) => [p, makeSession()]));

    const res = await trimOversizedHttpCaches({
      partitions,
      concurrency: 3,
      resolveSession: (p) => map.get(p),
    });

    assert.deepEqual(res, { scannedPartitions: 10, trimmedPartitions: 0 });
    assert.ok(peak >= 2 && peak <= 3, `expected bounded concurrency 2..3, got peak=${peak}`);
  });
});
