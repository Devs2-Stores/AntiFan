/**
 * A clean quit releases an MCP session that is provably idle, and only that.
 *
 * Real registry, real invocation ledger, real capability dispatch and the real close
 * coordinator over the real live-use evidence module; only the windows are fakes. What the
 * rows pin: an attachment with no call in flight and nothing newer than the window stops
 * holding the quit (`haltedBy=null`), while one with a call in flight, any recent call, or
 * activity nobody can read keeps refusing it (`haltedBy=busy`). The issue time alone is never
 * the answer, and the release is only AntiFan's own record: no session pool is freed and no
 * blank tab is reaped.
 */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { InvocationLedger } from '../../src/main/session/invocation-ledger';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { CapabilityTransportAdapter } from '../../src/main/tools/capability-transport';
import {
  collectCloseLiveUse,
  projectLiveUseAttachments,
  type CloseLiveUseAttachmentRecord,
  type CloseLiveUsePort,
} from '../../src/main/browser/close-live-use';
import {
  PageCloseReservations,
  ProjectCloseCoordinator,
  type CloseSurface,
  type QuitReport,
} from '../../src/main/browser/project-close-coordinator';
import { QUIT_IDLE_MINUTES_PREFIX, QUIT_REQUEST_ARGUMENT, FORCE_QUIT_REQUEST_ARGUMENT, quitIdleMinutes } from '../../src/main/browser/single-instance-lock';
import { idleThresholdMs } from '../../src/main/run/idle-attachment-release';
import {
  issueRuntimeLease,
  makeControlPlaneId,
  type ClientInvocationIntent,
} from '../../src/shared/control-plane-contracts';

const MIN = 60_000;
const THRESHOLD_MS = 10 * MIN;
const THREE_HOURS = 3 * 60 * MIN;
const TAB = 'tab-1';
const OWNER = 'project:A';

describe('idle MCP attachment release on a clean quit', () => {
  let tmpDir: string;
  let ledger: InvocationLedger;
  let registry: AttachmentRegistry;
  let catalogue: CapabilityCatalogue;
  let transport: CapabilityTransportAdapter;
  let disposeCalls: string[];
  let gate: { promise: Promise<void>; open: () => void };
  const ids = { projectId: '', workspaceId: '' };
  const reservations = new PageCloseReservations();

  let runtimeId = '';
  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-idle-release-'));
    ledger = new InvocationLedger({ dataRoot: tmpDir });
    await ledger.initialize();
    disposeCalls = [];
    registry = new AttachmentRegistry(
      {
        releaseSessionTabPool: (tabId: string) => disposeCalls.push(`pool:${tabId}`),
        reapIdleBlankTabIfOrphan: (tabId: string) => disposeCalls.push(`reap:${tabId}`),
      } as never,
      tmpDir
    );
    ids.projectId = makeControlPlaneId('project');
    ids.workspaceId = makeControlPlaneId('workspace');
    runtimeId = issueRuntimeLease(ids.projectId, ids.workspaceId, 1000, 1).runtimeId;
    let open!: () => void;
    gate = { promise: new Promise<void>((resolve) => (open = resolve)), open: () => open() };
    catalogue = new CapabilityCatalogue({
      projectId: ids.projectId,
      workspaceId: ids.workspaceId,
      runtimeId,
      hostEpoch: 1,
      allowEval: true,
      runtime: { mode: 'standalone', lifecycle: 'active' },
    });
    const policy = {
      effect: 'read' as const,
      risk: 'read' as const,
      requiresBrowserTarget: false,
      timeoutMs: 60_000,
      policyVersion: 1,
      schedulerLane: 'short-passive' as const,
      duplicateMode: 'in-process-join' as const,
      recordedVisibility: 'public' as const,
      receiptReadPermission: 'read' as const,
      retentionPolicy: 'run-durable' as const,
      ownerCancellationBehavior: 'abort-immediate' as const,
      subscriberDisconnectBehavior: 'abort-when-unobserved' as const,
      cancellationAckTimeoutMs: 1000,
    };
    const base = { description: 'test', risk: 'read' as const, inputSchema: { type: 'object' }, policy };
    catalogue.register({ ...base, name: 'test.quick', execute: async () => ({ ok: true }) });
    catalogue.register({ ...base, name: 'test.blocked', execute: async () => { await gate.promise; return { ok: true }; } });
    transport = new CapabilityTransportAdapter(catalogue, registry, ledger);
  });

  afterEach(() => {
    gate.open();
    registry.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Mint an attachment whose issue time (and first authority revision) is `ageMs` in the past. */
  async function mint(backendId: string = 'mcp', ageMs: number = THREE_HOURS) {
    const realNow = Date.now.bind(Date);
    const clock = mock.method(Date, 'now', () => realNow() - ageMs);
    try {
      const lease = { ...issueRuntimeLease(ids.projectId, ids.workspaceId, 4 * THREE_HOURS, 1), runtimeId };
      const { launch } = await registry.issueAttachment(makeControlPlaneId('run'), makeControlPlaneId('attempt'), ids.projectId, ids.workspaceId, {
        backendId,
        lease,
        leaseToken: lease.token,
        tabId: TAB,
        boundPid: process.pid,
        ttlMs: 4 * THREE_HOURS,
      });
      return launch;
    } finally {
      clock.mock.restore();
    }
  }

  function intent(launch: Awaited<ReturnType<typeof mint>>, name: string, key: string): ClientInvocationIntent {
    return {
      requestId: `req-${key}`,
      idempotencyKey: key,
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      authorityRevision: launch.authorityRevision!,
      name,
      params: {},
    };
  }

  const sweep = (now?: number, idleMs: number = THRESHOLD_MS) =>
    registry.revokeIdleMcpAttachments({ idleMs, now, activityOf: (id) => ledger.getAttachmentActivity(id) });

  /** The live-use port as the composition root wires it, over this registry and ledger. */
  function quit(): Promise<QuitReport> {
    const port: CloseLiveUsePort = {
      admission: () => reservations,
      operationCounters: () => ({}),
      ledgerInFlight: () => ledger.getStats().inFlightCount,
      runs: () => [],
      attachments: () => {
        const records: CloseLiveUseAttachmentRecord[] = [];
        for (const id of registry.getActiveRecordIds()) {
          const record = registry.getRecord(id);
          if (record) records.push({ id: record.id, state: record.state, expiresAt: record.expiresAt, runId: record.runId, tabId: record.tabId, backendId: record.backendId });
        }
        return projectLiveUseAttachments(records, Date.now(), () => OWNER);
      },
      affinities: () => [],
      terminalState: () => ({ available: true, sessions: [] }),
    };
    let closed = false;
    const surface = {
      key: OWNER,
      kind: 'browser',
      visibleMemberIds: () => (closed ? [] : [TAB]),
      closeSelf: async () => { closed = true; return 'closed'; },
      restoreSurvivingLayout: () => undefined,
    } as unknown as CloseSurface;
    const coordinator = new ProjectCloseCoordinator({
      reservations,
      listSurfaces: () => (closed ? [] : [surface]),
      surfaceForOwner: () => (closed ? undefined : surface),
      ownerOfPage: () => OWNER,
      closePage: async () => 'closed',
      queryLiveUse: (request) => collectCloseLiveUse(request, port),
      commitShutdown: () => undefined,
    });
    return coordinator.attemptQuit();
  }

  it('releases an idle MCP session so the quit commits, with the evidence the log row needs', async () => {
    const launch = await mint();

    const before = await quit();
    assert.equal(before.shutdown, 'not-committed');
    assert.equal(before.haltedBy, 'busy', 'without the release the idle session holds the quit');

    const result = await sweep();
    assert.equal(result.released.length, 1);
    const [release] = result.released;
    assert.equal(release!.attachmentId, launch.attachmentId);
    assert.equal(release!.thresholdMs, THRESHOLD_MS);
    assert.ok(release!.idleForMs >= THREE_HOURS, `idleForMs ${release!.idleForMs}`);
    assert.equal(release!.tabId, TAB);
    assert.equal(release!.ownerPid, process.pid);
    assert.equal(registry.getRecord(launch.attachmentId)!.state, 'revoked');

    const after = await quit();
    assert.equal(after.shutdown, 'committed');
    assert.equal(after.haltedBy, null);
    assert.deepEqual(disposeCalls, [], 'the release must not free the session pool or reap tabs');
  });

  it('keeps a session with a call in flight even though its issue time is hours old', async () => {
    const launch = await mint();
    const running = transport.dispatchIntent(intent(launch, 'test.blocked', 'k-blocked'));
    const deadline = Date.now() + 2000;
    while (ledger.getAttachmentActivity(launch.attachmentId).inFlight === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    assert.equal(ledger.getAttachmentActivity(launch.attachmentId).inFlight, 1);

    const result = await sweep(Date.now() + THREE_HOURS);
    assert.deepEqual(result.released, []);
    assert.equal(result.retained[0]!.reason, 'in-flight');
    assert.equal(registry.getRecord(launch.attachmentId)!.state, 'active');
    const blocked = await quit();
    assert.equal(blocked.haltedBy, 'busy');

    gate.open();
    await running;
  });

  it('keeps a session whose last call finished inside the window, however old its issue time', async () => {
    const launch = await mint();
    const response = await transport.dispatchIntent(intent(launch, 'test.quick', 'k-quick'));
    assert.equal(response.ok, true, JSON.stringify(response));
    assert.equal(ledger.getAttachmentActivity(launch.attachmentId).inFlight, 0);

    const result = await sweep(Date.now() + 2 * MIN);
    assert.deepEqual(result.released, []);
    assert.equal(result.retained[0]!.reason, 'recent-activity');
    assert.ok(result.retained[0]!.idleForMs < THRESHOLD_MS);
    const blocked = await quit();
    assert.equal(blocked.haltedBy, 'busy');

    // The same session, once the window has passed with nothing run, is released.
    const later = await sweep(Date.now() + THRESHOLD_MS + MIN);
    assert.equal(later.released.length, 1);
    assert.ok(later.released[0]!.idleForMs >= THRESHOLD_MS);
  });

  it('reads activity from the ledger alone and refuses to release what it cannot read', async () => {
    const launch = await mint();
    const recent = await registry.revokeIdleMcpAttachments({
      idleMs: THRESHOLD_MS,
      activityOf: () => ({ inFlight: 0, lastActivityAt: Date.now() - 2 * MIN }),
    });
    assert.deepEqual(recent.released, []);
    assert.equal(recent.retained[0]!.reason, 'recent-activity');

    const unreadable = await registry.revokeIdleMcpAttachments({
      idleMs: THRESHOLD_MS,
      activityOf: () => { throw new Error('ledger partition unreadable'); },
    });
    assert.deepEqual(unreadable.released, []);
    assert.equal(unreadable.retained[0]!.reason, 'activity-unreadable');
    assert.equal(registry.getRecord(launch.attachmentId)!.state, 'active');
  });

  it('refuses to release a session whose invocation partition is quarantined by a corrupt journal', async () => {
    const launch = await mint();
    fs.writeFileSync(path.join(tmpDir, 'invocations', `${launch.attachmentId}.jsonl`), '{"truncated":\n');
    const replayed = new InvocationLedger({ dataRoot: tmpDir });
    await replayed.initialize();
    assert.equal(replayed.isQuarantined(launch.attachmentId), true);
    assert.throws(() => replayed.getAttachmentActivity(launch.attachmentId), /quarantined or poisoned/);

    const result = await registry.revokeIdleMcpAttachments({ idleMs: THRESHOLD_MS, activityOf: (id) => replayed.getAttachmentActivity(id) });
    assert.deepEqual(result.released, []);
    assert.equal(result.retained.length, 1);
    assert.equal(result.retained[0]!.reason, 'activity-unreadable');
    assert.equal(registry.getRecord(launch.attachmentId)!.state, 'active');
  });

  it('refuses to release a session whose invocation partition is poisoned by an ambiguous append', async () => {
    const launch = await mint();
    // poisonPartition is private and only reachable through a failed append; the append failure is not reproducible here.
    const poison = Reflect.get(ledger, 'poisonPartition') as (id: string, reason: string) => void;
    poison.call(ledger, launch.attachmentId, 'test ambiguity');
    assert.equal(ledger.isPoisoned(launch.attachmentId), true);

    const result = await sweep();
    assert.deepEqual(result.released, []);
    assert.equal(result.retained[0]!.reason, 'activity-unreadable');
    assert.equal(registry.getRecord(launch.attachmentId)!.state, 'active');
  });

  it('refuses to release a session with no readable activity timestamp at all', async () => {
    const launch = await mint('mcp', Number.NaN);
    assert.equal(Number.isNaN(registry.getRecord(launch.attachmentId)!.issuedAt), true);

    const result = await registry.revokeIdleMcpAttachments({
      idleMs: THRESHOLD_MS,
      activityOf: () => ({ inFlight: 0, lastActivityAt: null }),
    });
    assert.deepEqual(result.released, []);
    assert.equal(result.retained[0]!.reason, 'activity-unreadable');
    assert.equal(registry.getRecord(launch.attachmentId)!.state, 'active');
  });

  it('never touches an attachment that is not an MCP transport', async () => {
    const hub = await mint('hub-mcp-invoke');
    const other = await mint('test-backend');
    const result = await sweep();
    assert.deepEqual(result.released, []);
    assert.deepEqual(result.retained, []);
  });

  it('parses the idle window a quit request carries and disables it for force or <= 0', () => {
    const graceful = [QUIT_REQUEST_ARGUMENT];
    assert.equal(quitIdleMinutes([...graceful, `${QUIT_IDLE_MINUTES_PREFIX}10`]), 10);
    assert.equal(quitIdleMinutes([...graceful, `${QUIT_IDLE_MINUTES_PREFIX}0.5`]), 0.5);
    assert.equal(quitIdleMinutes(graceful), null);
    assert.equal(quitIdleMinutes([...graceful, `${QUIT_IDLE_MINUTES_PREFIX}0`]), null);
    assert.equal(quitIdleMinutes([...graceful, `${QUIT_IDLE_MINUTES_PREFIX}-5`]), null);
    assert.equal(quitIdleMinutes([...graceful, `${QUIT_IDLE_MINUTES_PREFIX}abc`]), null);
    assert.equal(quitIdleMinutes([...graceful, `${QUIT_IDLE_MINUTES_PREFIX}1e3`]), null);
    assert.equal(quitIdleMinutes([FORCE_QUIT_REQUEST_ARGUMENT, `${QUIT_IDLE_MINUTES_PREFIX}10`]), null);
    assert.equal(quitIdleMinutes([`${QUIT_IDLE_MINUTES_PREFIX}10`]), null, 'the flag alone is not a quit request');
    assert.equal(idleThresholdMs(10), THRESHOLD_MS);
    assert.equal(idleThresholdMs(0), null);
    assert.equal(idleThresholdMs(Number.NaN), null);
  });
});
