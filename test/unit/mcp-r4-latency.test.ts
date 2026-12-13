import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { InvocationLedger, type InvocationRecord } from '../../src/main/session/invocation-ledger';
import { computeFrameChecksum } from '../../src/main/session/invocation-frame-checksum';
import {
  flushMcpAuditEvents,
  mcpAuditFilePath,
} from '../../src/main/session/audit-sink';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { CapabilityTransportAdapter } from '../../src/main/tools/capability-transport';
import { installActionGuards, type ActionEffects } from '../../src/main/tools/action-effects';
import type { BrowserControlPort } from '../../src/main/tools/browser-control-port';
import {
  issueRuntimeLease,
  makeControlPlaneId,
  type CapabilityEffectPolicyInput,
  type CapabilityRisk,
  type McpAuditEvent,
} from '../../src/shared/control-plane-contracts';

function makePolicy(
  risk: CapabilityRisk,
  effect: CapabilityEffectPolicyInput['effect']
): CapabilityEffectPolicyInput {
  return {
    effect,
    risk,
    requiresBrowserTarget: false,
    requiresDeviceTarget: false,
    schedulerLane: effect === 'read' ? 'short-passive' : 'unbounded',
    duplicateMode: 'in-process-join',
    recordedVisibility: 'public',
    receiptReadPermission: 'read',
    timeoutMs: 10_000,
    retentionPolicy: 'run-durable',
    ownerCancellationBehavior: 'abort-immediate',
    subscriberDisconnectBehavior: 'abort-when-unobserved',
    cancellationAckTimeoutMs: 100,
    policyVersion: 1,
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function summarizeMs(samples: readonly number[]): { mean: number; p50: number; p95: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    mean: sum / Math.max(1, sorted.length),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
  };
}

function readPartitionLines(dataRoot: string, attachmentId: string): string[] {
  const filePath = path.join(dataRoot, 'invocations', `${attachmentId}.jsonl`);
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

describe('R4 MCP Latency Optimization — Async Audit, Read-Fast-Path & Action-Effects Lightening', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-r4-latency-'));
  });

  afterEach(async () => {
    await flushMcpAuditEvents();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it('1. Read-fast-path writes 1 valid checksummed frame per call while write keeps 3 durable WAL frames', async () => {
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const runId = makeControlPlaneId('run');
    const attemptId = makeControlPlaneId('attempt');
    const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);

    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      allowEval: true,
    });

    let readCalls = 0;
    catalogue.register({
      name: 'test.fast.read',
      description: 'Pure read capability',
      risk: 'read',
      inputSchema: { type: 'object', additionalProperties: true },
      policy: makePolicy('read', 'read'),
      execute: async (params: Record<string, unknown>) => {
        readCalls++;
        return { ok: true, seq: params.seq ?? readCalls };
      },
    });

    catalogue.register({
      name: 'test.durable.write',
      description: 'Write capability requiring 3-frame WAL',
      risk: 'write',
      inputSchema: { type: 'object', additionalProperties: true },
      policy: makePolicy('write', 'idempotent-write'),
      execute: async (params: Record<string, unknown>) => ({ written: true, seq: params.seq }),
    });

    const registry = new AttachmentRegistry(undefined, tmpDir);
    const ledger = new InvocationLedger({ dataRoot: tmpDir });
    await ledger.initialize();
    const transport = new CapabilityTransportAdapter(catalogue, registry, ledger);

    const readAtt = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'mcp-bench-read',
      grant: 'write',
      lease,
      leaseToken: lease.token,
    });
    const writeAtt = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'mcp-bench-write',
      grant: 'write',
      lease,
      leaseToken: lease.token,
    });

    // Execute 1 read call and verify exactly 1 frame on disk with valid checksum
    const readRes = await transport.dispatchIntent({
      requestId: 'req-r-1',
      idempotencyKey: 'idem-r-1',
      attachmentId: readAtt.launch.attachmentId,
      attachmentSecret: readAtt.launch.secret,
      authorityRevision: readAtt.launch.authorityRevision!,
      name: 'test.fast.read',
      params: { seq: 1 },
    });
    assert.equal(readRes.ok, true);
    const readLines = readPartitionLines(tmpDir, readAtt.launch.attachmentId);
    assert.equal(readLines.length, 1, 'read-fast-path must persist exactly 1 settlement frame');
    const readFrame = JSON.parse(readLines[0]!) as InvocationRecord & { checksum: string };
    assert.equal(readFrame.state, 'completed');
    assert.equal(readFrame.dispatchStage, 'dispatch_started');
    const { checksum: readChecksum, ...readBody } = readFrame;
    assert.equal(computeFrameChecksum(readBody), readChecksum, 'persisted read frame checksum must verify');

    // Execute 1 write call and verify all 3 durable WAL frames on disk
    const writeRes = await transport.dispatchIntent({
      requestId: 'req-w-1',
      idempotencyKey: 'idem-w-1',
      attachmentId: writeAtt.launch.attachmentId,
      attachmentSecret: writeAtt.launch.secret,
      authorityRevision: writeAtt.launch.authorityRevision!,
      name: 'test.durable.write',
      params: { seq: 1 },
    });
    assert.equal(writeRes.ok, true);
    const writeLines = readPartitionLines(tmpDir, writeAtt.launch.attachmentId);
    assert.equal(writeLines.length, 3, 'write path must keep full 3-frame WAL durability');
    const parsedWrite = writeLines.map((l) => JSON.parse(l) as InvocationRecord);
    assert.equal(parsedWrite[0]!.state, 'in_progress');
    assert.equal(parsedWrite[0]!.dispatchStage, 'pre_dispatch');
    assert.equal(parsedWrite[1]!.state, 'in_progress');
    assert.equal(parsedWrite[1]!.dispatchStage, 'dispatch_started');
    assert.equal(parsedWrite[2]!.state, 'completed');

    // Verify restart replay works identically for the 1-frame read settlement
    const replayed = new InvocationLedger({ dataRoot: tmpDir });
    await replayed.initialize();
    const obs = await replayed.observe(
      {
        requestId: 'req-r-1-replay',
        idempotencyKey: 'idem-r-1',
        attachmentId: readAtt.launch.attachmentId,
        attachmentSecret: readAtt.launch.secret,
        authorityRevision: readAtt.launch.authorityRevision!,
        name: 'test.fast.read',
        params: { seq: 1 },
      },
      readFrame.authoritySnapshot
    );
    assert.equal(obs?.kind, 'replay');
    assert.equal(obs?.record?.state, 'completed');
    assert.deepEqual(obs?.record?.result, { ok: true, seq: 1 });

    await ledger.close('test cleanup');
  });

  it('2. Read-fast-path preserves concurrent in-flight JOIN and zero intermediate disk writes during execution', async () => {
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const runId = makeControlPlaneId('run');
    const attemptId = makeControlPlaneId('attempt');
    const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);

    let releaseHandler!: () => void;
    const handlerGate = new Promise<void>((r) => { releaseHandler = r; });
    let execCount = 0;

    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      allowEval: true,
    });
    catalogue.register({
      name: 'test.slow.read',
      description: 'Controlled in-flight read',
      risk: 'read',
      inputSchema: { type: 'object', additionalProperties: true },
      policy: makePolicy('read', 'read'),
      execute: async () => {
        execCount++;
        await handlerGate;
        return { joined: true };
      },
    });

    const registry = new AttachmentRegistry(undefined, tmpDir);
    const ledger = new InvocationLedger({ dataRoot: tmpDir });
    await ledger.initialize();
    const transport = new CapabilityTransportAdapter(catalogue, registry, ledger);
    const att = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'mcp-join',
      grant: 'read',
      lease,
      leaseToken: lease.token,
    });

    const intent = {
      requestId: 'req-join-1',
      idempotencyKey: 'idem-join-1',
      attachmentId: att.launch.attachmentId,
      attachmentSecret: att.launch.secret,
      authorityRevision: att.launch.authorityRevision!,
      name: 'test.slow.read',
      params: { x: 1 },
    };

    const p1 = transport.dispatchIntent(intent);
    // Let owner enter handler
    await new Promise((r) => setTimeout(r, 15));
    // While in-flight, 0 intermediate frames must have been written to disk
    assert.equal(readPartitionLines(tmpDir, att.launch.attachmentId).length, 0, 'in-flight read must write 0 intermediate frames');

    const p2 = transport.dispatchIntent({ ...intent, requestId: 'req-join-2' });
    releaseHandler();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.invocationId, r2.invocationId, 'concurrent duplicate read must JOIN the same invocation');
    assert.equal(execCount, 1, 'handler must execute exactly once');
    assert.equal(readPartitionLines(tmpDir, att.launch.attachmentId).length, 1, 'must persist exactly 1 settlement frame after join completes');

    await ledger.close('test cleanup');
  });

  it('3. Micro-benchmark (50 calls): read-fast-path reduces frames/call (3->1), bytes/call (~3x), and latency vs 3-frame WAL', async () => {
    const CALLS = 50;
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const runId = makeControlPlaneId('run');
    const attemptId = makeControlPlaneId('attempt');
    const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);

    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      allowEval: true,
    });
    catalogue.register({
      name: 'bench.read',
      description: 'Read bench',
      risk: 'read',
      inputSchema: { type: 'object', additionalProperties: true },
      policy: makePolicy('read', 'read'),
      execute: () => ({ ok: true }),
    });
    catalogue.register({
      name: 'bench.write',
      description: 'Write bench',
      risk: 'write',
      inputSchema: { type: 'object', additionalProperties: true },
      policy: makePolicy('write', 'idempotent-write'),
      execute: () => ({ ok: true }),
    });

    const registry = new AttachmentRegistry(undefined, tmpDir);
    const ledger = new InvocationLedger({ dataRoot: tmpDir, maxHotRecordsPerPartition: 500 });
    await ledger.initialize();
    const transport = new CapabilityTransportAdapter(catalogue, registry, ledger);

    const readAtt = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'bench-r',
      grant: 'write',
      lease,
      leaseToken: lease.token,
    });
    const writeAtt = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'bench-w',
      grant: 'write',
      lease,
      leaseToken: lease.token,
    });

    // Warmup 3 calls each
    for (let i = 0; i < 3; i++) {
      await transport.dispatchIntent({
        requestId: `warm-r-${i}`,
        idempotencyKey: `warm-r-${i}`,
        attachmentId: readAtt.launch.attachmentId,
        attachmentSecret: readAtt.launch.secret,
        authorityRevision: readAtt.launch.authorityRevision!,
        name: 'bench.read',
        params: { i },
      });
      await transport.dispatchIntent({
        requestId: `warm-w-${i}`,
        idempotencyKey: `warm-w-${i}`,
        attachmentId: writeAtt.launch.attachmentId,
        attachmentSecret: writeAtt.launch.secret,
        authorityRevision: writeAtt.launch.authorityRevision!,
        name: 'bench.write',
        params: { i },
      });
    }

    const readPath = path.join(tmpDir, 'invocations', `${readAtt.launch.attachmentId}.jsonl`);
    const writePath = path.join(tmpDir, 'invocations', `${writeAtt.launch.attachmentId}.jsonl`);
    const readBytesBefore = fs.statSync(readPath).size;
    const writeBytesBefore = fs.statSync(writePath).size;

    const readLatencies: number[] = [];
    for (let i = 0; i < CALLS; i++) {
      const t0 = performance.now();
      const res = await transport.dispatchIntent({
        requestId: `bench-r-${i}`,
        idempotencyKey: `bench-r-${i}`,
        attachmentId: readAtt.launch.attachmentId,
        attachmentSecret: readAtt.launch.secret,
        authorityRevision: readAtt.launch.authorityRevision!,
        name: 'bench.read',
        params: { i },
      });
      readLatencies.push(performance.now() - t0);
      assert.equal(res.ok, true);
    }

    const writeLatencies: number[] = [];
    for (let i = 0; i < CALLS; i++) {
      const t0 = performance.now();
      const res = await transport.dispatchIntent({
        requestId: `bench-w-${i}`,
        idempotencyKey: `bench-w-${i}`,
        attachmentId: writeAtt.launch.attachmentId,
        attachmentSecret: writeAtt.launch.secret,
        authorityRevision: writeAtt.launch.authorityRevision!,
        name: 'bench.write',
        params: { i },
      });
      writeLatencies.push(performance.now() - t0);
      assert.equal(res.ok, true);
    }

    await ledger.flushAudit();

    const readBytesPerCall = (fs.statSync(readPath).size - readBytesBefore) / CALLS;
    const writeBytesPerCall = (fs.statSync(writePath).size - writeBytesBefore) / CALLS;
    const readFramesTotal = readPartitionLines(tmpDir, readAtt.launch.attachmentId).length;
    const writeFramesTotal = readPartitionLines(tmpDir, writeAtt.launch.attachmentId).length;
    const readStats = summarizeMs(readLatencies);
    const writeStats = summarizeMs(writeLatencies);

    console.log(
      `[r4-bench ${CALLS} calls] read-fast-path: mean=${readStats.mean.toFixed(2)}ms p50=${readStats.p50.toFixed(2)}ms p95=${readStats.p95.toFixed(2)}ms bytes/call=${Math.round(readBytesPerCall)} | write-3frame: mean=${writeStats.mean.toFixed(2)}ms p50=${writeStats.p50.toFixed(2)}ms p95=${writeStats.p95.toFixed(2)}ms bytes/call=${Math.round(writeBytesPerCall)}`
    );

    assert.equal(readFramesTotal, CALLS + 3, 'read-fast-path must emit exactly 1 frame per call');
    assert.equal(writeFramesTotal, (CALLS + 3) * 3, 'write path must emit exactly 3 frames per call');
    assert.ok(
      readBytesPerCall < writeBytesPerCall * 0.45,
      `read bytes/call (${readBytesPerCall}) must be less than 45% of write bytes/call (${writeBytesPerCall})`
    );
    assert.ok(
      readStats.mean < writeStats.mean,
      `read mean latency (${readStats.mean.toFixed(2)}ms) must be lower than 3-frame write mean (${writeStats.mean.toFixed(2)}ms)`
    );

    await ledger.close('bench done');
  });

  it('4. InvocationLedger.recordAuditEvent is non-blocking async (0 fs.appendFileSync calls) and flushes cleanly on close()', async () => {
    const ledger = new InvocationLedger({ dataRoot: tmpDir });
    await ledger.initialize();

    let syncAppendCalls = 0;
    const origAppendFileSync = fs.appendFileSync;
    // Patching via descriptor check so we catch any accidental sync write on the hot path
    const patched = (...args: Parameters<typeof fs.appendFileSync>) => {
      syncAppendCalls++;
      return origAppendFileSync(...args);
    };
    const prevEnv = process.env.ANTIFAN_AUDIT_SYNC;
    delete process.env.ANTIFAN_AUDIT_SYNC;

    const ts = '2026-12-12T03:00:00.000Z';
    const auditFile = mcpAuditFilePath(tmpDir, ts);

    try {
      // Spy on appendFileSync if configurable in this runtime
      const desc = Object.getOwnPropertyDescriptor(fs, 'appendFileSync');
      if (!desc || desc.writable || desc.configurable) {
        (fs as { appendFileSync: typeof fs.appendFileSync }).appendFileSync = patched;
      }

      const t0 = performance.now();
      for (let i = 0; i < 20; i++) {
        ledger.recordAuditEvent({
          ts,
          kind: 'invocation',
          invocationId: `inv-async-${i}`,
          attachmentId: 'att-async',
          actor: { clientClass: 'mcp' },
          identity: { projectId: 'proj-1' },
          action: { capability: 'anti.agent.cursor.click', risk: 'write' },
          approvalId: null,
          outcome: 'completed',
          errorCode: null,
          durationMs: 1,
        });
      }
      const enqueueElapsedMs = performance.now() - t0;

      assert.equal(syncAppendCalls, 0, 'recordAuditEvent must never call fs.appendFileSync by default');
      // Immediately before microtask drain, the file has not yet been synchronously written
      assert.equal(fs.existsSync(auditFile), false, 'async audit enqueue must not block/write synchronously before microtask flush');
      assert.ok(enqueueElapsedMs < 50, `enqueueing 20 audit events must stay fast without sync I/O (got ${enqueueElapsedMs.toFixed(2)}ms)`);

      // close() must flush all queued async audit events to disk
      await ledger.close('audit flush test');
      assert.equal(fs.existsSync(auditFile), true, 'close() must flush queued async audit events to disk');
      const rows = fs
        .readFileSync(auditFile, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as McpAuditEvent);
      assert.equal(rows.length, 20, 'all 20 batched async audit events must survive flush/close in FIFO order');
      assert.equal(rows[0]!.invocationId, 'inv-async-0');
      assert.equal(rows[19]!.invocationId, 'inv-async-19');
    } finally {
      try {
        (fs as { appendFileSync: typeof fs.appendFileSync }).appendFileSync = origAppendFileSync;
      } catch {}
      if (prevEnv !== undefined) process.env.ANTIFAN_AUDIT_SYNC = prevEnv;
      else delete process.env.ANTIFAN_AUDIT_SYNC;
    }
  });

  it('5. action-effects skips listTabs(), diagnostics(), and async jsDialog() when counts/signatures are unchanged, and captures exact deltas when changed', async () => {
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);

    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      allowEval: true,
    });

    let currentUrl = 'https://shop.example/p/1';
    let currentTitle = 'Product 1';
    const rawTabs: Array<{ id: string }> = [{ id: 'tab-1' }];
    const consoleBucket: Array<{ level: number; message: string }> = [
      { level: 1, message: 'info log' },
      { level: 3, message: 'pre-existing error' },
    ];
    let openDialog: { type: string; message: string } | undefined;

    let getTabCalls = 0;
    let listTabsCalls = 0;
    let diagnosticsCalls = 0;
    let asyncJsDialogCalls = 0;

    const fakeBrowser = {
      host: {
        getTabList: () => rawTabs,
        getOpenJsDialog: () => openDialog,
        diagnosticsManager: {
          buckets: new Map([['tab-1', { console: consoleBucket }]]),
        },
      },
      getTab: () => {
        getTabCalls++;
        return { id: 'tab-1', url: currentUrl, title: currentTitle };
      },
      getTabRedirectChain: () => [],
      listTabs: () => {
        listTabsCalls++;
        return rawTabs.map((t) => ({ id: t.id }));
      },
      diagnostics: () => {
        diagnosticsCalls++;
        return {
          console: consoleBucket.filter((c) => c.level >= 3),
          failures: [],
        };
      },
      jsDialog: async () => {
        asyncJsDialogCalls++;
        return openDialog ? { tabId: 'tab-1', open: true, dialog: openDialog } : { tabId: 'tab-1', open: false };
      },
    } as unknown as BrowserControlPort;

    let nextMutation: (() => void) | undefined;
    catalogue.register({
      name: 'anti.agent.cursor.click',
      description: 'Test guarded click',
      risk: 'write',
      requiresBrowserTarget: false,
      inputSchema: { type: 'object', properties: { selector: { type: 'string' } } },
      policy: makePolicy('write', 'interactive-effect'),
      execute: async () => {
        nextMutation?.();
        return { clicked: true };
      },
    });

    installActionGuards(catalogue, fakeBrowser);
    const wrapped = catalogue.get('anti.agent.cursor.click')!;

    // Case A: no tabs opened, no console errors added, no dialog, expectUrl passed -> 0 listTabs, 0 diagnostics, 0 async jsDialog, only 2 getTab (1 before reused + 1 after)
    nextMutation = undefined;
    const unchangedRes = (await wrapped.execute(
      { selector: '#btn', expectUrl: 'https://shop.example/p/1' },
      { browserTarget: undefined } as never
    )) as { clicked: boolean; effects: ActionEffects };

    assert.equal(unchangedRes.clicked, true);
    assert.deepEqual(unchangedRes.effects, {
      urlChanged: false,
      titleChanged: false,
      newTabs: [],
      consoleErrors: [],
      settled: true,
    });
    assert.equal(getTabCalls, 2, 'must reuse prefetched getTab row between expectUrl guard and before-probe');
    assert.equal(listTabsCalls, 0, 'must skip listTabs() completely when raw tab signature is unchanged');
    assert.equal(diagnosticsCalls, 0, 'must skip diagnostics() completely when console error count is unchanged');
    assert.equal(asyncJsDialogCalls, 0, 'must skip async jsDialog() when sync host.getOpenJsDialog is available');

    // Case B: action navigates, opens a new tab, logs 2 new errors (plus 1 info ignored), and opens a confirm dialog
    nextMutation = () => {
      currentUrl = 'https://shop.example/cart';
      currentTitle = 'Cart';
      rawTabs.push({ id: 'tab-2' });
      consoleBucket.push({ level: 1, message: 'harmless log' });
      consoleBucket.push({ level: 3, message: 'TypeError: boom 1' });
      consoleBucket.push({ level: 3, message: 'ReferenceError: boom 2' });
      openDialog = { type: 'confirm', message: 'Proceed?' };
    };
    const changedRes = (await wrapped.execute(
      { selector: '#checkout' },
      { browserTarget: undefined } as never
    )) as { clicked: boolean; effects: ActionEffects };

    assert.equal(listTabsCalls, 1, 'must call listTabs() exactly once (after action) when tab signature changes');
    assert.equal(diagnosticsCalls, 0, 'bucket fast-path extracts only new errors without calling full diagnostics()');
    assert.equal(asyncJsDialogCalls, 0);
    assert.deepEqual(changedRes.effects, {
      urlChanged: true,
      committedUrl: 'https://shop.example/cart',
      titleChanged: true,
      title: 'Cart',
      newTabs: [{ id: 'tab-2' }],
      consoleErrors: ['TypeError: boom 1', 'ReferenceError: boom 2'],
      dialog: { type: 'confirm', message: 'Proceed?' },
      settled: true,
    });
  });

  it('6. action-effects supports integer count hooks (getTabCount/getConsoleErrorCount) and fetches diagnostics() only when count rises', async () => {
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);

    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      allowEval: true,
    });

    const tabs = ['t1'];
    const errors = ['old-err'];
    let listTabsCalls = 0;
    let diagnosticsCalls = 0;
    let jsDialogCalls = 0;

    const countProbeBrowser = {
      getTab: () => ({ id: 't1', url: 'https://a.test/', title: 'A' }),
      getTabRedirectChain: () => [],
      getTabCount: () => tabs.length,
      getTabIds: () => [...tabs],
      getConsoleErrorCount: () => errors.length,
      listTabs: () => {
        listTabsCalls++;
        return tabs.map((id) => ({ id }));
      },
      diagnostics: () => {
        diagnosticsCalls++;
        return { console: errors.map((message) => ({ message })), failures: [] };
      },
      jsDialog: async () => {
        jsDialogCalls++;
        return { tabId: 't1', open: false };
      },
    } as unknown as BrowserControlPort;

    let onExec: (() => void) | undefined;
    catalogue.register({
      name: 'anti.agent.cursor.type',
      description: 'Test guarded type',
      risk: 'write',
      requiresBrowserTarget: false,
      inputSchema: { type: 'object', properties: {} },
      policy: makePolicy('write', 'interactive-effect'),
      execute: async () => {
        onExec?.();
        return { typed: true };
      },
    });

    installActionGuards(catalogue, countProbeBrowser);
    const wrapped = catalogue.get('anti.agent.cursor.type')!;

    // No changes: 0 listTabs, 0 diagnostics, only 1 after-only jsDialog (not 2)
    await wrapped.execute({}, { browserTarget: undefined } as never);
    assert.equal(listTabsCalls, 0);
    assert.equal(diagnosticsCalls, 0);
    assert.equal(jsDialogCalls, 1, 'fallback jsDialog must run only after action, never before');

    // Both tab count and console error count increase -> fetches each exactly once
    onExec = () => {
      tabs.push('t2');
      errors.push('new-err');
    };
    const res = (await wrapped.execute({}, { browserTarget: undefined } as never)) as { effects: ActionEffects };
    assert.equal(listTabsCalls, 1);
    assert.equal(diagnosticsCalls, 1);
    assert.equal(jsDialogCalls, 2);
    assert.deepEqual(res.effects.newTabs, [{ id: 't2' }]);
    assert.deepEqual(res.effects.consoleErrors, ['new-err']);
  });
});
