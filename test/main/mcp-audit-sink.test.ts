import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  appendMcpAuditEvent,
  buildRedactedAuditTarget,
  getMcpAuditWriteFailures,
  mcpAuditDir,
  mcpAuditFilePath,
  paramDigest,
  pruneMcpAudit,
  redactAuditTarget,
} from '../../src/main/session/audit-sink';
import { InvocationLedger } from '../../src/main/session/invocation-ledger';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { CapabilityTransportAdapter } from '../../src/main/tools/capability-transport';
import {
  CapabilityError,
  issueRuntimeLease,
  makeControlPlaneId,
  type CapabilityEffectPolicyInput,
  type CapabilityRisk,
  type ExecutionAttachmentRecord,
  type McpAuditEvent,
} from '../../src/shared/control-plane-contracts';

function makeTestPolicy(
  risk: CapabilityRisk,
  effect: CapabilityEffectPolicyInput['effect'],
  requiresBrowserTarget = false
): CapabilityEffectPolicyInput {
  return {
    effect,
    risk,
    requiresBrowserTarget,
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

function readAuditLines(auditFile: string): McpAuditEvent[] {
  const raw = fs.readFileSync(auditFile, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as McpAuditEvent);
}

describe('MCP Durable Audit Sink (P0.2)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-mcp-audit-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it('1. resolves mcpAuditDir consistently for both dataRoot and control-plane-v2 root', () => {
    const expected = path.join(tmpDir, 'control-plane-v2', 'audit');
    assert.strictEqual(mcpAuditDir(tmpDir), expected);
    assert.strictEqual(mcpAuditDir(path.join(tmpDir, 'control-plane-v2')), expected);
    assert.strictEqual(mcpAuditDir(path.join(tmpDir, 'control-plane-v2') + path.sep), expected);
  });

  it('2. appends completed and denied events to the UTC day file', () => {
    const tsOffset = '2026-12-03T23:30:00-02:00'; // 2026-12-04T01:30:00Z in UTC
    const expectedFile = path.join(mcpAuditDir(tmpDir), 'mcp-audit-2026-12-04.jsonl');
    assert.strictEqual(mcpAuditFilePath(tmpDir, tsOffset), expectedFile);

    appendMcpAuditEvent(tmpDir, {
      ts: tsOffset,
      kind: 'invocation',
      invocationId: 'invocation-1',
      attachmentId: 'attachment-1',
      actor: {
        clientClass: 'mcp',
        actorId: 'antifan_session_id:worker-1',
        taskId: 'task_1',
        dispatchId: 'ctx_1',
        role: 'worker',
        ownerPid: 4242,
        originTerminalSessionId: null,
      },
      identity: {
        projectId: 'project-1',
        workspaceId: 'workspace-1',
        shopId: 'haravan:demo.myharavan.com',
        environment: 'staging',
      },
      action: {
        capability: 'anti.agent.cursor.click',
        risk: 'write',
        grant: 'write',
        tabId: 'tab-1',
        targetUrl: 'https://demo.myharavan.com/products/shirt?variant=123',
        paramDigest: paramDigest({ selector: '.btn-buy' }),
        redactedTarget: { selector: '.btn-buy' },
      },
      approvalId: null,
      outcome: 'completed',
      errorCode: null,
      durationMs: 35,
    });

    appendMcpAuditEvent(tmpDir, {
      ts: '2026-12-04T03:00:00.000Z',
      kind: 'invocation',
      invocationId: 'invocation-2',
      attachmentId: 'attachment-1',
      actor: { clientClass: 'mcp', actorId: 'antifan_session_id:worker-1' },
      identity: { projectId: 'project-1' },
      action: { capability: 'anti.browser.evaluate', risk: 'eval', grant: 'write' },
      approvalId: null,
      outcome: 'denied',
      errorCode: 'POLICY_DENIED',
      durationMs: 2,
    });

    assert.ok(fs.existsSync(expectedFile), 'UTC audit file must exist');
    const rows = readAuditLines(expectedFile);
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[0]!.outcome, 'completed');
    assert.strictEqual(rows[0]!.identity.shopId, 'haravan:demo.myharavan.com');
    assert.strictEqual(rows[0]!.action.targetDomain, 'demo.myharavan.com');
    assert.strictEqual(rows[1]!.outcome, 'denied');
    assert.strictEqual(rows[1]!.errorCode, 'POLICY_DENIED');
  });

  it('3. redacts URL tokens/secrets, strips text+secret params, and produces stable paramDigest', () => {
    const redacted = redactAuditTarget(
      'https://admin:toppass@shop.myharavan.com/admin/orders?token=tok123&access_token=shpat_secret999&apiKey=key_1&sig=sig1&page=2&keyword=ao#access_token=hash_tok'
    );
    assert.strictEqual(redacted, 'https://shop.myharavan.com/admin/orders?page=2&keyword=ao');

    const safeAnchorKept = redactAuditTarget('https://shop.myharavan.com/products/a?password=pw1#details');
    assert.strictEqual(safeAnchorKept, 'https://shop.myharavan.com/products/a#details');

    const fallbackRedacted = redactAuditTarget('/admin/auth?token=abc&tab=1#secret=xyz');
    assert.strictEqual(fallbackRedacted, '/admin/auth?tab=1');

    // Stable digest regardless of property order and resilient to cycles
    assert.strictEqual(
      paramDigest({ b: 2, a: { y: true, x: 'hello' } }),
      paramDigest({ a: { x: 'hello', y: true }, b: 2 })
    );
    assert.ok(paramDigest({ a: 1 }).startsWith('sha256:'));
    const cyclic: Record<string, unknown> = { selector: '#pw' };
    cyclic.self = cyclic;
    assert.ok(paramDigest(cyclic).startsWith('sha256:'));

    const sensitiveParams = {
      selector: 'input[name="password"]',
      text: 'SuperSecretValue_987654',
      secret: true,
      fromEnv: 'HARAVAN_PASS_ENV',
      attachmentSecret: 'att-secret-leak-check',
      cookie: 'session=cookie-secret-val',
      authorization: 'Bearer bearer-leak-val',
      url: 'https://shop.myharavan.com/admin?access_token=url_tok_leak&page=3',
    };
    const safeTarget = buildRedactedAuditTarget(sensitiveParams);
    assert.deepStrictEqual(safeTarget, {
      selector: 'input[name="password"]',
      url: 'https://shop.myharavan.com/admin?page=3',
    });

    const ts = '2026-12-03T10:00:00.000Z';
    appendMcpAuditEvent(tmpDir, {
      ts,
      kind: 'invocation',
      invocationId: 'invocation-redact',
      attachmentId: 'attachment-1',
      actor: { clientClass: 'mcp', actorId: 'antifan_session_id:worker-1' },
      identity: { projectId: 'project-1' },
      action: {
        capability: 'anti.agent.cursor.type',
        risk: 'write',
        targetUrl: 'https://shop.myharavan.com/login?token=query_tok_leak&access_token=acc_tok_leak&ok=1',
        paramDigest: paramDigest(sensitiveParams),
        // Pass an unsanitized object intentionally to verify defensive stripping in appendMcpAuditEvent
        redactedTarget: {
          ...sensitiveParams,
          nested: {
            secret: 'nested-secret-val',
            url: 'https://x.test/?sig=nested_sig_leak&keep=yes',
          },
        } as Record<string, unknown>,
      },
      outcome: 'completed',
      errorCode: null,
      durationMs: 12,
    });

    const filePath = mcpAuditFilePath(tmpDir, ts);
    const rawFile = fs.readFileSync(filePath, 'utf8');
    for (const forbidden of [
      'SuperSecretValue_987654',
      'HARAVAN_PASS_ENV',
      'att-secret-leak-check',
      'cookie-secret-val',
      'bearer-leak-val',
      'url_tok_leak',
      'query_tok_leak',
      'acc_tok_leak',
      'nested-secret-val',
      'nested_sig_leak',
    ]) {
      assert.strictEqual(rawFile.includes(forbidden), false, `audit log must not contain "${forbidden}"`);
    }
    const [row] = readAuditLines(filePath);
    assert.strictEqual(row!.action.targetUrl, 'https://shop.myharavan.com/login?ok=1');
    assert.strictEqual(row!.action.targetDomain, 'shop.myharavan.com');
    assert.strictEqual((row!.action.redactedTarget as Record<string, unknown>).selector, 'input[name="password"]');
    assert.strictEqual('text' in (row!.action.redactedTarget as Record<string, unknown>), false);
    assert.strictEqual('secret' in (row!.action.redactedTarget as Record<string, unknown>), false);
  });

  it('4. pruneMcpAudit deletes 31-day-old files, keeps 30-day and 29-day files, and ignores unrelated files', () => {
    const dir = mcpAuditDir(tmpDir);
    fs.mkdirSync(dir, { recursive: true });

    const now = new Date('2026-12-03T15:00:00.000Z');
    const day31 = path.join(dir, 'mcp-audit-2026-11-02.jsonl'); // 31 days old
    const day30 = path.join(dir, 'mcp-audit-2026-11-03.jsonl'); // 30 days old
    const day29 = path.join(dir, 'mcp-audit-2026-11-04.jsonl'); // 29 days old
    const unrelated = path.join(dir, 'other-notes.jsonl');
    const invalidDate = path.join(dir, 'mcp-audit-2026-02-30.jsonl');
    const matchingDir = path.join(dir, 'mcp-audit-2026-01-01.jsonl');

    fs.writeFileSync(day31, '{"old":true}\n', 'utf8');
    fs.writeFileSync(day30, '{"edge":true}\n', 'utf8');
    fs.writeFileSync(day29, '{"recent":true}\n', 'utf8');
    fs.writeFileSync(unrelated, '{"keep":true}\n', 'utf8');
    fs.writeFileSync(invalidDate, '{"invalid":true}\n', 'utf8');
    fs.mkdirSync(matchingDir);

    const removed = pruneMcpAudit(tmpDir, 30, now);
    assert.deepStrictEqual(removed, [day31]);
    assert.strictEqual(fs.existsSync(day31), false, '31-day file must be deleted');
    assert.strictEqual(fs.existsSync(day30), true, '30-day file must be kept');
    assert.strictEqual(fs.existsSync(day29), true, '29-day file must be kept');
    assert.strictEqual(fs.existsSync(unrelated), true, 'unrelated file must be untouched');
    assert.strictEqual(fs.existsSync(invalidDate), true, 'invalid calendar date file must be untouched');
    assert.strictEqual(fs.existsSync(matchingDir), true, 'directory matching pattern must be untouched');
  });

  it('5. InvocationLedger.initialize prunes expired audit logs and pruneDeadPartitions preserves audit directory', async () => {
    const controlPlaneRoot = path.join(tmpDir, 'control-plane-v2');
    const auditDir = mcpAuditDir(controlPlaneRoot);
    fs.mkdirSync(auditDir, { recursive: true });

    const todayStr = new Date().toISOString().slice(0, 10);
    const oldUtc = new Date(Date.now() - 35 * 86_400_000).toISOString().slice(0, 10);
    const oldAuditFile = path.join(auditDir, `mcp-audit-${oldUtc}.jsonl`);
    const todayAuditFile = path.join(auditDir, `mcp-audit-${todayStr}.jsonl`);

    fs.writeFileSync(oldAuditFile, '{"stale":true}\n', 'utf8');
    fs.writeFileSync(todayAuditFile, '{"fresh":true}\n', 'utf8');

    // Also test when invocations/ does not exist yet: initialize() must still prune old audit files
    const ledger = new InvocationLedger({ dataRoot: controlPlaneRoot });
    await ledger.initialize(new Set());
    assert.strictEqual(fs.existsSync(oldAuditFile), false, 'initialize must prune >30d audit file even before invocations dir exists');
    assert.strictEqual(fs.existsSync(todayAuditFile), true, 'today audit file must survive initialize');

    // Create a dead partition and verify pruneDeadPartitions removes the partition without touching audit files
    const deadPartition = path.join(controlPlaneRoot, 'invocations', 'attachment-dead-1.jsonl');
    fs.writeFileSync(deadPartition, '{"dead":true}\n', 'utf8');

    const prunedCount = await ledger.pruneDeadPartitions(new Set());
    assert.strictEqual(prunedCount, 1);
    assert.strictEqual(fs.existsSync(deadPartition), false);
    assert.strictEqual(fs.existsSync(todayAuditFile), true, 'pruneDeadPartitions must never remove audit files');
  });

  it('6. appendMcpAuditEvent never throws when target path is not writable', () => {
    const fileInsteadOfDir = path.join(tmpDir, 'not-a-directory');
    fs.writeFileSync(fileInsteadOfDir, 'occupy-path', 'utf8');

    const beforeFailures = getMcpAuditWriteFailures();
    assert.doesNotThrow(() => {
      appendMcpAuditEvent(fileInsteadOfDir, {
        ts: '2026-12-03T12:00:00.000Z',
        kind: 'invocation',
        actor: { clientClass: 'mcp' },
        identity: { projectId: 'project-1' },
        action: { capability: 'file.write', risk: 'write' },
        outcome: 'completed',
      });
    });
    assert.strictEqual(getMcpAuditWriteFailures(), beforeFailures + 1);
  });

  it('7. CapabilityTransportAdapter audits non-read invocations (completed/denied/failed) and skips read invocations', async () => {
    const controlPlaneRoot = path.join(tmpDir, 'control-plane-v2');
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const runId = makeControlPlaneId('run');
    const attemptId = makeControlPlaneId('attempt');
    const tabId = 'tab-audit-1';
    const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);

    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      allowEval: true,
      resolveTabId: (id: string) => (id === tabId ? tabId : undefined),
      getDocumentGeneration: () => 1,
      listUsableTabs: () => [
        { id: tabId, url: 'https://demo.myharavan.com/admin?token=tab_tok_secret&access_token=tab_acc_secret&view=1' },
      ],
    });

    catalogue.register({
      name: 'test.read.inspect',
      description: 'Read-only capability',
      risk: 'read',
      requiresBrowserTarget: false,
      inputSchema: { type: 'object', additionalProperties: true },
      policy: makeTestPolicy('read', 'read'),
      execute: () => ({ ok: true }),
    });

    catalogue.register({
      name: 'anti.agent.cursor.type',
      description: 'Write capability',
      risk: 'write',
      requiresBrowserTarget: true,
      inputSchema: { type: 'object', additionalProperties: true },
      policy: makeTestPolicy('write', 'interactive-effect', true),
      execute: () => ({ typed: true }),
    });

    catalogue.register({
      name: 'test.write.fail',
      description: 'Failing write capability',
      risk: 'write',
      requiresBrowserTarget: false,
      inputSchema: { type: 'object', additionalProperties: true },
      policy: makeTestPolicy('write', 'idempotent-write'),
      execute: () => {
        throw new CapabilityError('EXECUTION_ERROR', 'Simulated write failure');
      },
    });

    catalogue.register({
      name: 'anti.browser.evaluate',
      description: 'Eval capability',
      risk: 'eval',
      requiresBrowserTarget: true,
      inputSchema: { type: 'object', additionalProperties: true },
      policy: makeTestPolicy('eval', 'interactive-effect', true),
      execute: () => ({ evaluated: 1 }),
    });

    const registry = new AttachmentRegistry({ getDocumentGeneration: () => 1 }, controlPlaneRoot);
    const ledger = new InvocationLedger({ dataRoot: controlPlaneRoot });
    await ledger.initialize();
    const transport = new CapabilityTransportAdapter(catalogue, registry, ledger);

    const issued = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'omp-mcp',
      grant: 'write',
      lease,
      leaseToken: lease.token,
      tabId,
      browserEpoch: 1,
      documentGeneration: 1,
      browserTarget: {
        projectId,
        workspaceId,
        runtimeId: lease.runtimeId,
        tabId,
        browserEpoch: 1,
        documentGeneration: 1,
        url: 'https://demo.myharavan.com/admin?token=tab_tok_secret&access_token=tab_acc_secret&view=1',
      },
    });

    // Stamp P0 identity + actor fields onto the stored ExecutionAttachmentRecord (W5 pairing shape)
    const internalRecords = (registry as unknown as { records: Map<string, ExecutionAttachmentRecord> }).records;
    const storedRecord = internalRecords.get(issued.record.id);
    assert.ok(storedRecord);
    storedRecord.shopId = 'haravan:demo.myharavan.com';
    storedRecord.environment = 'staging';
    storedRecord.actor = {
      clientClass: 'mcp',
      actorId: 'antifan_session_id:worker-w6',
      taskId: 'task_1fa2309c1b79',
      dispatchId: 'ctx_11cba396fe65',
      role: 'worker',
      ownerPid: process.pid,
      originTerminalSessionId: null,
    };

    const todayFile = mcpAuditFilePath(controlPlaneRoot, new Date());

    // 1) Read capability must NOT write audit log
    const readResp = await transport.dispatchIntent({
      requestId: 'req-read-1',
      idempotencyKey: 'idem-read-1',
      attachmentId: issued.launch.attachmentId,
      attachmentSecret: issued.launch.secret,
      authorityRevision: issued.launch.authorityRevision,
      name: 'test.read.inspect',
      params: { selector: 'main' },
    });
    assert.strictEqual(readResp.ok, true);
    await ledger.flushAudit();
    assert.strictEqual(fs.existsSync(todayFile), false, 'read invocation must not emit an audit log');

    // 2) Write capability completed -> audited + redacted
    const writeResp = await transport.dispatchIntent({
      requestId: 'req-write-1',
      idempotencyKey: 'idem-write-1',
      attachmentId: issued.launch.attachmentId,
      attachmentSecret: issued.launch.secret,
      authorityRevision: issued.launch.authorityRevision,
      name: 'anti.agent.cursor.type',
      params: {
        selector: '#admin-secret-input',
        text: 'RawTypedPassword_ABC123',
        secret: true,
        fromEnv: 'ADMIN_SECRET_ENV',
      },
    });
    assert.strictEqual(writeResp.ok, true);

    // 3) Eval capability on write grant -> refused POLICY_DENIED -> audited as denied
    const deniedResp = await transport.dispatchIntent({
      requestId: 'req-eval-denied',
      idempotencyKey: 'idem-eval-denied',
      attachmentId: issued.launch.attachmentId,
      attachmentSecret: issued.launch.secret,
      authorityRevision: issued.launch.authorityRevision,
      name: 'anti.browser.evaluate',
      params: { expression: 'document.cookie' },
    });
    assert.strictEqual(deniedResp.ok, false);
    assert.strictEqual(deniedResp.error?.code, 'POLICY_DENIED');

    // 4) Write capability throwing EXECUTION_ERROR -> audited as failed
    const failedResp = await transport.dispatchIntent({
      requestId: 'req-write-fail',
      idempotencyKey: 'idem-write-fail',
      attachmentId: issued.launch.attachmentId,
      attachmentSecret: issued.launch.secret,
      authorityRevision: issued.launch.authorityRevision,
      name: 'test.write.fail',
      params: { path: 'assets/theme.css' },
    });
    assert.strictEqual(failedResp.ok, false);
    assert.strictEqual(failedResp.error?.code, 'EXECUTION_ERROR');

    // 5) Replay of completed write must not emit duplicate audit row
    const replayResp = await transport.dispatchIntent({
      requestId: 'req-write-1-replay',
      idempotencyKey: 'idem-write-1',
      attachmentId: issued.launch.attachmentId,
      attachmentSecret: issued.launch.secret,
      authorityRevision: issued.launch.authorityRevision,
      name: 'anti.agent.cursor.type',
      params: {
        selector: '#admin-secret-input',
        text: 'RawTypedPassword_ABC123',
        secret: true,
        fromEnv: 'ADMIN_SECRET_ENV',
      },
    });
    assert.strictEqual(replayResp.ok, true);

    // 6) Authentication failure on write capability -> denied audit row, no secret leaked
    const badAuthResp = await transport.dispatchIntent({
      requestId: 'req-write-bad-auth',
      idempotencyKey: 'idem-write-bad-auth',
      attachmentId: issued.launch.attachmentId,
      attachmentSecret: 'wrong-attachment-secret-leak-guard',
      authorityRevision: issued.launch.authorityRevision,
      name: 'anti.agent.cursor.type',
      params: { selector: '#x', text: 'RawPasswordBadAuth', secret: true },
    });
    assert.strictEqual(badAuthResp.ok, false);
    assert.strictEqual(badAuthResp.error?.code, 'AUTHENTICATION_DENIED');

    await ledger.flushAudit();
    const rawAuditText = fs.readFileSync(todayFile, 'utf8');
    for (const secretStr of [
      'RawTypedPassword_ABC123',
      'RawPasswordBadAuth',
      'ADMIN_SECRET_ENV',
      'tab_tok_secret',
      'tab_acc_secret',
      issued.launch.secret,
      'wrong-attachment-secret-leak-guard',
      'document.cookie',
    ]) {
      assert.strictEqual(rawAuditText.includes(secretStr), false, `audit log leaked sensitive string: ${secretStr}`);
    }

    const events = readAuditLines(todayFile);
    assert.strictEqual(events.length, 4);

    const [writeEvt, deniedEvt, failedEvt, authDeniedEvt] = events;
    assert.strictEqual(writeEvt!.outcome, 'completed');
    assert.strictEqual(writeEvt!.errorCode, null);
    assert.strictEqual(writeEvt!.identity.projectId, projectId);
    assert.strictEqual(writeEvt!.identity.workspaceId, workspaceId);
    assert.strictEqual(writeEvt!.identity.shopId, 'haravan:demo.myharavan.com');
    assert.strictEqual(writeEvt!.identity.environment, 'staging');
    assert.strictEqual(writeEvt!.actor.actorId, 'antifan_session_id:worker-w6');
    assert.strictEqual(writeEvt!.actor.taskId, 'task_1fa2309c1b79');
    assert.strictEqual(writeEvt!.actor.dispatchId, 'ctx_11cba396fe65');
    assert.strictEqual(writeEvt!.action.capability, 'anti.agent.cursor.type');
    assert.strictEqual(writeEvt!.action.risk, 'write');
    assert.strictEqual(writeEvt!.action.grant, 'write');
    assert.strictEqual(writeEvt!.action.tabId, tabId);
    assert.strictEqual(writeEvt!.action.targetUrl, 'https://demo.myharavan.com/admin?view=1');
    assert.strictEqual(writeEvt!.action.targetDomain, 'demo.myharavan.com');
    assert.deepStrictEqual(writeEvt!.action.redactedTarget, { selector: '#admin-secret-input' });
    assert.ok(typeof writeEvt!.durationMs === 'number' && writeEvt!.durationMs >= 0);

    assert.strictEqual(deniedEvt!.outcome, 'denied');
    assert.strictEqual(deniedEvt!.errorCode, 'POLICY_DENIED');
    assert.strictEqual(deniedEvt!.action.capability, 'anti.browser.evaluate');
    assert.strictEqual(deniedEvt!.action.risk, 'eval');
    assert.strictEqual(deniedEvt!.action.targetUrl, 'https://demo.myharavan.com/admin?view=1');

    assert.strictEqual(failedEvt!.outcome, 'failed');
    assert.strictEqual(failedEvt!.errorCode, 'EXECUTION_ERROR');
    assert.strictEqual(failedEvt!.action.capability, 'test.write.fail');
    assert.deepStrictEqual(failedEvt!.action.redactedTarget, { path: 'assets/theme.css' });

    assert.strictEqual(authDeniedEvt!.outcome, 'denied');
    assert.strictEqual(authDeniedEvt!.errorCode, 'AUTHENTICATION_DENIED');
    assert.strictEqual(authDeniedEvt!.action.capability, 'anti.agent.cursor.type');
    assert.deepStrictEqual(authDeniedEvt!.action.redactedTarget, { selector: '#x' });
  });
});
