import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as http from 'node:http';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { ControlPlaneRuntime } from '../../src/main/control-plane/control-plane-runtime';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { BridgeServer } from '../../src/main/bridge/bridge-server';
import { makeControlPlaneId } from '../../src/shared/control-plane-contracts';
import type { NativeTabHost } from '../../src/main/browser/native-tab-host';

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createStubTabHost(): NativeTabHost {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    getTabList: () => [],
    getActiveTabId: () => undefined,
    getStatus: () => ({ running: true }),
    getTerminalAgentAffinity: () => undefined,
    isValidCapsulePartition: () => false,
  }) as unknown as NativeTabHost;
}

function fetchArtifact(
  port: number,
  artifactId: string,
  secret: string
): Promise<{ statusCode: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: `/api/artifacts/${encodeURIComponent(artifactId)}`,
        headers: {
          'x-antifan-attachment-secret': secret,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', reject);
  });
}

async function openRenewAndCloseWs(
  port: number,
  attachmentId: string,
  secret: string,
  extensionMs = 60_000
): Promise<void> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
    headers: {
      Authorization: `Bearer ${secret}`,
      'x-antifan-attachment-secret': secret,
    },
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS open timeout')), 5000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  await new Promise<void>((resolve, reject) => {
    const reqId = `renew-${Date.now()}`;
    const timer = setTimeout(() => reject(new Error('WS renew timeout')), 5000);
    const onMessage = (raw: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(raw.toString()) as { id?: string; success?: boolean; error?: string };
        if (msg.id === reqId) {
          clearTimeout(timer);
          ws.off('message', onMessage);
          if (msg.success) resolve();
          else reject(new Error(msg.error || 'renewSession failed'));
        }
      } catch {
        // Ignore initial antifan:init event
      }
    };
    ws.on('message', onMessage);
    ws.send(
      JSON.stringify({
        id: reqId,
        method: 'antifan.cli.renewSession',
        params: { attachmentId, secret, extensionMs, ownerPid: process.pid },
      })
    );
  });

  await new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
    ws.close();
  });
}

async function waitForState(
  getState: () => string | undefined,
  expected: string,
  timeoutMs = 2000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getState() === expected) return;
    await sleep(15);
  }
  assert.equal(getState(), expected);
}

test('Bridge /api/artifacts suspended grace allows valid secret within window, extends activity, enforces boundaries, and rejects stale/revoked/expired with 401', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-grace-art-'));
  const runtime = new ControlPlaneRuntime({
    projectId: makeControlPlaneId('project'),
    workspaceId: makeControlPlaneId('workspace'),
    dataRoot,
  });
  const graceMs = 240;
  runtime.runs.attachments.suspendedGraceMs = graceMs;

  const bridge = new BridgeServer(
    createStubTabHost(),
    0,
    false,
    runtime.transport,
    undefined,
    runtime.runs.attachments,
    '127.0.0.1',
    runtime
  );

  try {
    const port = await bridge.start();
    const s1 = await runtime.createCliSession({ ownerPid: process.pid, ttlMs: 30_000 });
    const s2 = await runtime.createCliSession({ ownerPid: process.pid, ttlMs: 30_000 });
    const art1 = runtime.artifacts.stage({
      kind: 'screenshot',
      mime: 'image/png',
      data: PNG_BYTES,
      runId: s1.run.id,
      attemptId: s1.attempt.id,
      projectId: s1.run.projectId,
      workspaceId: s1.run.workspaceId,
    });
    const art2 = runtime.artifacts.stage({
      kind: 'screenshot',
      mime: 'image/png',
      data: PNG_BYTES,
      runId: s2.run.id,
      attemptId: s2.attempt.id,
      projectId: s2.run.projectId,
      workspaceId: s2.run.workspaceId,
    });

    // 1. Real WS close puts attachment into suspended grace; GET /api/artifacts/:id returns 200 and slides grace window.
    await openRenewAndCloseWs(port, s1.launch.attachmentId, s1.launch.secret, 30_000);
    await waitForState(() => runtime.runs.attachments.getRecord(s1.launch.attachmentId)?.state, 'suspended');

    await sleep(100);
    const firstRead = await fetchArtifact(port, art1.id, s1.launch.secret);
    assert.equal(firstRead.statusCode, 200, 'artifact read inside suspended grace must return 200');
    assert.deepEqual(firstRead.body, PNG_BYTES);
    assert.equal(
      runtime.runs.attachments.getRecord(s1.launch.attachmentId)?.state,
      'suspended',
      'passive HTTP artifact read must preserve suspended state'
    );

    // Wait past initial grace since WS close, still inside refreshed grace from firstRead.
    await sleep(165);
    const refreshedRead = await fetchArtifact(port, art1.id, s1.launch.secret);
    assert.equal(refreshedRead.statusCode, 200, 'valid HTTP activity must refresh suspended grace window');

    // Cross-run isolation remains 403 even during suspended grace.
    const crossRun = await fetchArtifact(port, art2.id, s1.launch.secret);
    assert.equal(crossRun.statusCode, 403);

    // 2. Waiting past grace without activity transitions to revoked and returns 401.
    await waitForState(() => runtime.runs.attachments.getRecord(s1.launch.attachmentId)?.state, 'revoked', 1500);
    const afterGrace = await fetchArtifact(port, art1.id, s1.launch.secret);
    assert.equal(afterGrace.statusCode, 401);

    // 3. Explicit revocation (endCliSession / revokeAttachment) refuses immediately with 401 even inside grace.
    const s3 = await runtime.createCliSession({ ownerPid: process.pid, ttlMs: 30_000 });
    const art3 = runtime.artifacts.stage({
      kind: 'screenshot',
      mime: 'image/png',
      data: PNG_BYTES,
      runId: s3.run.id,
      attemptId: s3.attempt.id,
      projectId: s3.run.projectId,
      workspaceId: s3.run.workspaceId,
    });
    await runtime.runs.attachments.renewAttachment(s3.launch.attachmentId, s3.launch.secret, {
      extensionMs: 30_000,
      ownerPid: process.pid,
      connectionId: 'conn-s3',
    });
    await runtime.runs.attachments.revokeForConnection('conn-s3');
    assert.equal(runtime.runs.attachments.getRecord(s3.launch.attachmentId)?.state, 'suspended');
    await runtime.endCliSession(s3.run.id, s3.attempt.id, 'completed');
    const afterEnd = await fetchArtifact(port, art3.id, s3.launch.secret);
    assert.equal(afterEnd.statusCode, 401, 'explicit endCliSession must immediately fail closed with 401');

    // 4. Expired TTL fails closed immediately with 401.
    const s4 = await runtime.createCliSession({ ownerPid: process.pid, ttlMs: 90 });
    const art4 = runtime.artifacts.stage({
      kind: 'screenshot',
      mime: 'image/png',
      data: PNG_BYTES,
      runId: s4.run.id,
      attemptId: s4.attempt.id,
      projectId: s4.run.projectId,
      workspaceId: s4.run.workspaceId,
    });
    await sleep(140);
    const afterTtl = await fetchArtifact(port, art4.id, s4.launch.secret);
    assert.equal(afterTtl.statusCode, 401, 'expired TTL must fail closed with 401');

    // 5. Wrong secret returns 401 without refreshing or revoking a suspended attachment.
    const s5 = await runtime.createCliSession({ ownerPid: process.pid, ttlMs: 30_000 });
    const art5 = runtime.artifacts.stage({
      kind: 'screenshot',
      mime: 'image/png',
      data: PNG_BYTES,
      runId: s5.run.id,
      attemptId: s5.attempt.id,
      projectId: s5.run.projectId,
      workspaceId: s5.run.workspaceId,
    });
    await runtime.runs.attachments.renewAttachment(s5.launch.attachmentId, s5.launch.secret, {
      extensionMs: 30_000,
      ownerPid: process.pid,
      connectionId: 'conn-s5',
    });
    await runtime.runs.attachments.revokeForConnection('conn-s5');
    const badSecretRes = await fetchArtifact(port, art5.id, 'wrong-secret-value');
    assert.equal(badSecretRes.statusCode, 401);
    const validAfterBadSecret = await fetchArtifact(port, art5.id, s5.launch.secret);
    assert.equal(validAfterBadSecret.statusCode, 200);
  } finally {
    bridge.dispose();
    runtime.runs.attachments.dispose();
    await sleep(30);
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('beginActiveRpc holds suspended attachment alive past grace during heavy RPC and grants fresh grace on release', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-rpc-grace-'));
  const runtime = new ControlPlaneRuntime({
    projectId: makeControlPlaneId('project'),
    workspaceId: makeControlPlaneId('workspace'),
    dataRoot,
  });
  runtime.runs.attachments.suspendedGraceMs = 140;

  const bridge = new BridgeServer(
    createStubTabHost(),
    0,
    false,
    runtime.transport,
    undefined,
    runtime.runs.attachments,
    '127.0.0.1',
    runtime
  );

  try {
    const port = await bridge.start();
    const session = await runtime.createCliSession({ ownerPid: process.pid, ttlMs: 30_000 });
    const art = runtime.artifacts.stage({
      kind: 'screenshot',
      mime: 'image/png',
      data: PNG_BYTES,
      runId: session.run.id,
      attemptId: session.attempt.id,
      projectId: session.run.projectId,
      workspaceId: session.run.workspaceId,
    });

    await runtime.runs.attachments.renewAttachment(session.launch.attachmentId, session.launch.secret, {
      extensionMs: 30_000,
      ownerPid: process.pid,
      connectionId: 'conn-heavy',
    });

    const releaseRpc = runtime.runs.attachments.beginActiveRpc(session.launch.attachmentId);
    await runtime.runs.attachments.revokeForConnection('conn-heavy');
    assert.equal(runtime.runs.attachments.getRecord(session.launch.attachmentId)?.state, 'suspended');

    // Sleep well beyond suspendedGraceMs while heavy RPC is active.
    await sleep(240);
    assert.equal(runtime.runs.attachments.isWithinSuspendedGrace(session.launch.attachmentId), true);
    assert.equal(runtime.runs.attachments.getRecord(session.launch.attachmentId)?.state, 'suspended');

    releaseRpc();

    // Fresh grace window starts after RPC completion so the caller can still read /api/artifacts/:id.
    await sleep(60);
    const readRes = await fetchArtifact(port, art.id, session.launch.secret);
    assert.equal(readRes.statusCode, 200);

    // Without further requests, the refreshed grace expires cleanly.
    await waitForState(() => runtime.runs.attachments.getRecord(session.launch.attachmentId)?.state, 'revoked', 1000);
    const expiredRes = await fetchArtifact(port, art.id, session.launch.secret);
    assert.equal(expiredRes.statusCode, 401);
  } finally {
    bridge.dispose();
    runtime.runs.attachments.dispose();
    await sleep(30);
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('RunService.reapGoneOwnerRuns preserves streaming run during suspended grace and interrupts after revoke', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-reap-grace-'));
  const runtime = new ControlPlaneRuntime({
    projectId: makeControlPlaneId('project'),
    workspaceId: makeControlPlaneId('workspace'),
    dataRoot,
  });
  runtime.runs.attachments.suspendedGraceMs = 400;

  try {
    const session = await runtime.createCliSession({ ownerPid: process.pid, ttlMs: 30_000 });
    await runtime.runs.attachments.renewAttachment(session.launch.attachmentId, session.launch.secret, {
      extensionMs: 30_000,
      ownerPid: process.pid,
      connectionId: 'conn-reap',
    });
    await runtime.runs.attachments.revokeForConnection('conn-reap');
    assert.equal(runtime.runs.attachments.getRecord(session.launch.attachmentId)?.state, 'suspended');

    await runtime.runs.reapGoneOwnerRuns();
    assert.equal(
      runtime.runs.getRun(session.run.id).state,
      'streaming',
      'streaming run must stay alive while attachment is within suspended grace window'
    );

    await runtime.runs.attachments.revokeAttachment(session.launch.attachmentId);
    await runtime.runs.reapGoneOwnerRuns();
    assert.equal(
      runtime.runs.getRun(session.run.id).state,
      'interrupted',
      'streaming run must interrupt once suspended attachment is explicitly revoked'
    );
  } finally {
    runtime.runs.attachments.dispose();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('renewAttachment and authorizeHttpActivity persist revoked state durably past suspended grace and clean lastTtlWindowMs', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-durable-revoke-ttl-'));
  const runtime = new ControlPlaneRuntime({
    projectId: makeControlPlaneId('project'),
    workspaceId: makeControlPlaneId('workspace'),
    dataRoot,
  });
  const internals = runtime.runs.attachments as unknown as {
    lastTtlWindowMs: Map<string, number>;
    connectionIndex: Map<string, Set<string>>;
    inFlightRpcCounts: Map<string, number>;
  };
  runtime.runs.attachments.suspendedGraceMs = 40;

  try {
    // 1. renewAttachment past suspendedGraceMs must write durable 'revoked' frame and clear lastTtlWindowMs.
    const s1 = await runtime.createCliSession({ ownerPid: process.pid, ttlMs: 30_000 });
    await runtime.runs.attachments.renewAttachment(s1.launch.attachmentId, s1.launch.secret, {
      extensionMs: 25_000,
      ownerPid: process.pid,
      connectionId: 'conn-1',
    });
    assert.equal(internals.lastTtlWindowMs.get(s1.launch.attachmentId), 25_000);
    await runtime.runs.attachments.revokeForConnection('conn-1');
    assert.equal(runtime.runs.attachments.getRecord(s1.launch.attachmentId)?.state, 'suspended');

    await sleep(70);
    await assert.rejects(
      () =>
        runtime.runs.attachments.renewAttachment(s1.launch.attachmentId, s1.launch.secret, {
          extensionMs: 25_000,
          ownerPid: process.pid,
          connectionId: 'conn-1',
        }),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && (err as { code: string }).code === 'ATTACHMENT_STALE')
    );
    assert.equal(internals.lastTtlWindowMs.has(s1.launch.attachmentId), false);
    assert.equal(internals.connectionIndex.has(s1.launch.attachmentId), false);
    assert.equal(internals.inFlightRpcCounts.has(s1.launch.attachmentId), false);

    // 2. authorizeHttpActivity past suspendedGraceMs must return null, persist durable 'revoked' frame, and clean maps.
    const s2 = await runtime.createCliSession({ ownerPid: process.pid, ttlMs: 30_000 });
    await runtime.runs.attachments.renewAttachment(s2.launch.attachmentId, s2.launch.secret, {
      extensionMs: 20_000,
      ownerPid: process.pid,
      connectionId: 'conn-2',
    });
    assert.equal(internals.lastTtlWindowMs.get(s2.launch.attachmentId), 20_000);
    await runtime.runs.attachments.revokeForConnection('conn-2');
    assert.equal(runtime.runs.attachments.getRecord(s2.launch.attachmentId)?.state, 'suspended');

    await sleep(70);
    const authRes = runtime.runs.attachments.authorizeHttpActivity(s2.launch.attachmentId);
    assert.equal(authRes, null);
    assert.equal(internals.lastTtlWindowMs.has(s2.launch.attachmentId), false);
    assert.equal(internals.connectionIndex.has(s2.launch.attachmentId), false);
    assert.equal(internals.inFlightRpcCounts.has(s2.launch.attachmentId), false);
    await runtime.runs.attachments.flush();

    // Reload a fresh registry from disk and confirm both revocations survived durably.
    const reloaded = new AttachmentRegistry(undefined, dataRoot);
    await reloaded.initialize(runtime.getLease().runtimeId);
    assert.equal(reloaded.getRecord(s1.launch.attachmentId)?.state, 'revoked');
    assert.equal(reloaded.getRecord(s2.launch.attachmentId)?.state, 'revoked');
    reloaded.dispose();

    // 3. Active session tracked in lastTtlWindowMs is cleared on dispose().
    const s3 = await runtime.createCliSession({ ownerPid: process.pid, ttlMs: 30_000 });
    assert.equal(internals.lastTtlWindowMs.has(s3.launch.attachmentId), true);
    runtime.runs.attachments.dispose();
    assert.equal(internals.lastTtlWindowMs.size, 0);
  } finally {
    runtime.runs.attachments.dispose();
    await sleep(20);
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
