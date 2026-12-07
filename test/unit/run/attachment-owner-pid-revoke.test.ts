import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { AttachmentRegistry, resolveAttachmentOwnerPid } from '../../../src/main/run/attachment-registry';
import { issueRuntimeLease, makeControlPlaneId } from '../../../src/shared/control-plane-contracts';

async function mintTestAttachment(
  registry: AttachmentRegistry,
  tabId: string,
  opts: { boundPid?: number; actorOwnerPid?: number } = {},
) {
  const projectId = makeControlPlaneId('project');
  const workspaceId = makeControlPlaneId('workspace');
  const lease = issueRuntimeLease(projectId, workspaceId, 3_600_000, 1);
  return await registry.issueAttachment(makeControlPlaneId('run'), makeControlPlaneId('attempt'), projectId, workspaceId, {
    backendId: 'mcp-test',
    lease,
    leaseToken: lease.token,
    tabId,
    ...(opts.boundPid !== undefined ? { boundPid: opts.boundPid } : {}),
    ...(opts.actorOwnerPid !== undefined
      ? {
          actor: {
            clientClass: 'agent',
            actorId: 'test',
            ownerPid: opts.actorOwnerPid,
          },
        }
      : {}),
  });
}

describe('resolveAttachmentOwnerPid', () => {
  it('prefers explicit boundPid and falls back to pairing actor.ownerPid', () => {
    assert.equal(resolveAttachmentOwnerPid({ boundPid: 42, actor: { clientClass: 'agent', ownerPid: 99 } }), 42);
    assert.equal(resolveAttachmentOwnerPid({ actor: { clientClass: 'agent', ownerPid: 99 } }), 99);
    assert.equal(resolveAttachmentOwnerPid({ boundPid: 0, actor: { clientClass: 'agent', ownerPid: 77 } }), 77);
    assert.equal(resolveAttachmentOwnerPid({}), undefined);
    assert.equal(resolveAttachmentOwnerPid({ boundPid: -1, actor: { clientClass: 'agent', ownerPid: 0 } }), undefined);
  });
});

describe('AttachmentRegistry dead ownerPid revocation', () => {
  it('revokes dead actor.ownerPid attachments idempotently while keeping exact return shape and notifying listener', async () => {
    const alivePids = new Set<number>([1001]);
    const listenerRevoked: string[] = [];
    const delegateRevoked: string[] = [];
    const registry = new AttachmentRegistry({
      isOwnerProcessAlive: (pid) => alivePids.has(pid),
      onOwnerGoneRevoked: (rec) => delegateRevoked.push(rec.id),
    });
    registry.setOnOwnerGoneRevoked((rec) => listenerRevoked.push(rec.id));

    const dead = await mintTestAttachment(registry, 'tab-dead', { actorOwnerPid: 2002 });
    const alive = await mintTestAttachment(registry, 'tab-alive', { actorOwnerPid: 1001 });
    const pidless = await mintTestAttachment(registry, 'tab-pidless', {});

    assert.equal(registry.isRecordOwnerDead(registry.getRecord(dead.launch.attachmentId)!), true);
    assert.equal(registry.isRecordOwnerDead(registry.getRecord(alive.launch.attachmentId)!), false);

    const first = await registry.revokeGoneOwnerAttachments();
    assert.deepEqual(Object.keys(first).sort(), ['expired', 'retained', 'revoked']);
    assert.deepEqual(first, {
      revoked: [dead.launch.attachmentId],
      expired: [],
      retained: 2,
    });
    assert.equal(registry.getRecord(dead.launch.attachmentId)?.state, 'revoked');
    assert.equal(registry.getRecord(alive.launch.attachmentId)?.state, 'active');
    assert.equal(registry.getRecord(pidless.launch.attachmentId)?.state, 'active');
    assert.deepEqual(listenerRevoked, [dead.launch.attachmentId]);
    assert.deepEqual(delegateRevoked, []);

    const second = await registry.revokeGoneOwnerAttachments();
    assert.deepEqual(second, { revoked: [], expired: [], retained: 2 });
    assert.equal(listenerRevoked.length, 1);
  });

  it('falls back to delegate.onOwnerGoneRevoked once when setOnOwnerGoneRevoked is not set', async () => {
    const delegateRevoked: string[] = [];
    const registry = new AttachmentRegistry({
      isOwnerProcessAlive: () => false,
      onOwnerGoneRevoked: (rec) => delegateRevoked.push(rec.id),
    });
    const issued = await mintTestAttachment(registry, 'tab-delegate', { actorOwnerPid: 9009 });
    const res = await registry.revokeGoneOwnerAttachments();
    assert.deepEqual(res.revoked, [issued.launch.attachmentId]);
    assert.deepEqual(delegateRevoked, [issued.launch.attachmentId]);
  });

  it('retains a dead-owner attachment while an RPC is in flight and revokes after release', async () => {
    const registry = new AttachmentRegistry({
      isOwnerProcessAlive: () => false,
    });
    const issued = await mintTestAttachment(registry, 'tab-busy', { actorOwnerPid: 3003 });
    const releaseRpc = registry.beginActiveRpc(issued.launch.attachmentId);

    assert.equal(registry.hasInFlightRpcForTab('tab-busy'), true);
    assert.equal(registry.isRecordOwnerDead(registry.getRecord(issued.launch.attachmentId)!), false);

    const whileBusy = await registry.revokeGoneOwnerAttachments();
    assert.deepEqual(whileBusy, { revoked: [], expired: [], retained: 1 });
    assert.equal(registry.getRecord(issued.launch.attachmentId)?.state, 'active');

    releaseRpc();
    assert.equal(registry.hasInFlightRpcForTab('tab-busy'), false);
    assert.equal(registry.isRecordOwnerDead(registry.getRecord(issued.launch.attachmentId)!), true);

    const afterDone = await registry.revokeGoneOwnerAttachments();
    assert.deepEqual(afterDone, { revoked: [issued.launch.attachmentId], expired: [], retained: 0 });
  });

  it('fails closed when liveness probe throws', async () => {
    const registry = new AttachmentRegistry({
      isOwnerProcessAlive: () => {
        throw new Error('probe failed');
      },
    });
    const issued = await mintTestAttachment(registry, 'tab-err', { actorOwnerPid: 4004 });
    assert.equal(registry.isRecordOwnerDead(registry.getRecord(issued.launch.attachmentId)!), false);
    const res = await registry.revokeGoneOwnerAttachments();
    assert.deepEqual(res, { revoked: [], expired: [], retained: 1 });
  });
});
