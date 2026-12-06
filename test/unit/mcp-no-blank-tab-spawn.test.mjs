// mcp-no-blank-tab-spawn.test.mjs — regression suite for blank-tab spawn on new MCP sessions.
//
// Proves:
//   1. Orca eager startup + tabless calls (anti.browser.tabs.list) never call antifan.cli.startSession
//      and never mint an about:blank tab.
//   2. Consecutive read-only sessions accumulate zero blank tabs; consecutive tab-using sessions
//      reuse an existing affiliated tab without minting a second one.
//   3. Lazy tab upgrade (tabs.list -> tabs.get) reuses an affiliated tab or calls startSession once
//      using the same pairing attachment without spending a second pairing code.
//   4. Shutdown cleanly emits antifan.cli.endSession with full credentials when startSession ran,
//      and AttachmentRegistry connection-revocation disposes idle agent blank tabs while sparing
//      navigated tabs and user-created blank tabs.
//   5. Fail-closed isolation (ANTIFAN_* env precedence, TARGET_REQUIRED, PROJECT_MISMATCH,
//      PROJECT_IDENTITY_REQUIRED) remains strict across lazy upgrade.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROXY = path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs');
const require = createRequire(import.meta.url);

const UNBOUND_ATTACHMENT = 'att-pairing-unbound';
const BOUND_ATTACHMENT = 'att-session-bound';
const MINTED_BLANK_TAB = 'tab-minted-blank-1';

const ISOLATED_DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-no-blank-tab-'));
test.after(() => {
  fs.rmSync(ISOLATED_DATA_ROOT, { recursive: true, force: true });
});

function startMockBridge(record, options = {}) {
  const listTabs = options.listTabs || [];
  let rev = 1;
  let mintedCount = 0;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/pairing/challenge') {
        record.push({ method: 'pairing.challenge' });
        res.end(JSON.stringify({ success: true, code: `ch-${crypto.randomUUID()}` }));
        return;
      }
      if (req.url === '/api/pairing/exchange') {
        const payload = JSON.parse(body || '{}');
        record.push({ method: 'pairing.exchange', payload });
        res.end(JSON.stringify({
          success: true,
          secret: 'pairing-secret',
          attachmentId: UNBOUND_ATTACHMENT,
          authorityRevision: rev,
          recoveredStaleAnchor: Boolean(options.recoveredStaleAnchor),
          runId: 'run-pair-1',
          attemptId: 'attempt-pair-1',
          projectId: payload.declaredProjectId || 'project-devs2',
          workspaceId: payload.declaredWorkspaceId || 'workspace-devs2',
          grant: payload.requestedGrant || 'write',
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ success: false, error: 'unknown endpoint' }));
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const auth = req.headers.authorization || '';
    const ok = auth === 'Bearer pairing-secret' || auth === 'Bearer session-secret';
    if (!ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      record.push(msg);
      const sendOk = (data) => ws.send(JSON.stringify({ id: msg.id, success: true, data }));

      if (msg.method === 'antifan.cli.renewSession') {
        return sendOk({ authorityRevision: rev, expiresAt: Date.now() + 60_000 });
      }
      if (msg.method === 'antifan.cli.endSession') {
        return sendOk({ ended: true });
      }
      if (msg.method === 'antifan.cli.startSession') {
        if (options.startSessionError) {
          const errSpec = typeof options.startSessionError === 'function'
            ? options.startSessionError(msg.params)
            : options.startSessionError;
          if (errSpec) {
            ws.send(JSON.stringify({
              id: msg.id,
              success: false,
              error: `${errSpec.code}: ${errSpec.message}`,
              data: { code: errSpec.code, message: errSpec.message, ...(errSpec.details ? { details: errSpec.details } : {}) },
            }));
            return;
          }
        }
        const tabId = msg.params?.tabId || `${MINTED_BLANK_TAB}-${++mintedCount}`;
        record.push({ method: 'fixture.mintedBlankTab', tabId, params: msg.params });
        rev += 1;
        return sendOk({
          runId: 'run-session-1',
          attemptId: 'attempt-session-1',
          attachmentId: BOUND_ATTACHMENT,
          secret: 'session-secret',
          authorityRevision: rev,
          projectId: msg.params?.projectId || 'project-devs2',
          workspaceId: msg.params?.workspaceId || 'workspace-devs2',
          tabId,
          expiresAt: Date.now() + 3_600_000,
        });
      }
      if (msg.method === 'antifan.capability.dispatch') {
        const cap = msg.params?.name;
        if (cap === 'browser.list-tabs' || cap === 'anti.browser.tabs.list') {
          return sendOk(listTabs);
        }
        if (cap === 'browser.rebind-target') {
          const requestedTabId = msg.params?.params?.tabId;
          const found = listTabs.find((t) => t.id === requestedTabId && t.affiliated === true);
          if (found) {
            rev += 1;
            return sendOk({
              authorityRevision: rev,
              data: { success: true, tabId: requestedTabId, authorityRevision: rev },
            });
          }
          return sendOk({ ok: true });
        }
        if (cap === 'anti.browser.tabs.get') {
          return sendOk({ id: msg.params?.params?.tabId || null, url: 'about:blank' });
        }
        return sendOk({ ok: true });
      }
      return sendOk({ ok: true });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, wss, port: server.address().port }));
  });
}

function buildChildEnv(port, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTIFAN_') || key.startsWith('ORCA_')) delete env[key];
  }
  const dataRoot = fs.mkdtempSync(path.join(ISOLATED_DATA_ROOT, 'run-'));
  env.ANTIFAN_DATA_ROOT = dataRoot;
  env.ANTIFAN_CONFIG_DIR = path.join(dataRoot, 'config');
  env.ANTIFAN_BRIDGE_PORT = String(port);
  env.ANTIFAN_BRIDGE_HOST = '127.0.0.1';
  env.ANTIFAN_DISABLE_CORE_PREWARM = '1';
  return { ...env, ...extra };
}

function openProxy(port, extraEnv = {}) {
  const child = spawn(process.execPath, [PROXY], {
    env: buildChildEnv(port, extraEnv),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  const response = async (id, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.id === id) return parsed;
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for response id=${id}. stderr=${stderr}`);
  };
  const initialize = async () => {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'no-blank-test', version: '1' } },
    });
    const initReply = await response(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    return initReply;
  };
  const call = async (id, name, args = {}) => {
    send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    return response(id);
  };

  return { child, send, initialize, call, getStdout: () => stdout, getStderr: () => stderr };
}

async function closeServer(server, wss) {
  for (const ws of wss.clients) {
    try { ws.terminate(); } catch {}
  }
  await new Promise((r) => wss.close(() => r()));
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}

test('Orca eager startup + tabs.list skips startSession and spawns zero blank tabs', async () => {
  const record = [];
  const { server, wss, port } = await startMockBridge(record, { listTabs: [] });
  const proxy = openProxy(port, {
    ORCA_AGENT_SESSION_ID: 'orca_session_id:test-eager-1',
    ORCA_WORKTREE_PATH: ROOT,
  });

  try {
    await proxy.initialize();
    const reply = await proxy.call(2, 'anti.browser.tabs.list', { all: true });
    assert.notEqual(reply.result?.isError, true, JSON.stringify(reply));

    assert.equal(record.filter((m) => m.method === 'pairing.exchange').length, 1);
    assert.equal(record.filter((m) => m.method === 'antifan.cli.startSession').length, 0);
    assert.equal(record.filter((m) => m.method === 'fixture.mintedBlankTab').length, 0);
    const listDispatch = record.find((m) => m.method === 'antifan.capability.dispatch' && m.params?.name === 'anti.browser.tabs.list');
    assert.ok(listDispatch);
    assert.equal(listDispatch.params?.attachmentId, UNBOUND_ATTACHMENT);
  } finally {
    proxy.child.kill();
    await closeServer(server, wss);
  }
});

test('two consecutive MCP sessions reading tabs.list accumulate zero blank tabs; two tab-using sessions reuse existing affiliated tab', async () => {
  // Part A: Two consecutive read-only Orca sessions produce 0 startSession calls.
  const recordRead = [];
  const bridgeA = await startMockBridge(recordRead, { listTabs: [] });
  try {
    for (let i = 1; i <= 2; i += 1) {
      const proxy = openProxy(bridgeA.port, {
        ORCA_AGENT_SESSION_ID: `orca_session_id:reader-${i}`,
        ORCA_WORKTREE_PATH: ROOT,
      });
      try {
        await proxy.initialize();
        const reply = await proxy.call(2, 'anti.browser.tabs.list', { all: true });
        assert.notEqual(reply.result?.isError, true, JSON.stringify(reply));
      } finally {
        proxy.child.kill();
      }
    }
    assert.equal(recordRead.filter((m) => m.method === 'antifan.cli.startSession').length, 0);
    assert.equal(recordRead.filter((m) => m.method === 'fixture.mintedBlankTab').length, 0);
  } finally {
    await closeServer(bridgeA.server, bridgeA.wss);
  }

  // Part B: Two consecutive tab-using sessions reuse the existing affiliated tab without minting blank tabs.
  const recordReuse = [];
  const affiliatedTabId = 'tab-devs2-storefront';
  const bridgeB = await startMockBridge(recordReuse, {
    listTabs: [{ id: affiliatedTabId, url: 'https://devs2.myharavan.com', affiliated: true, isPrimaryTab: true }],
  });
  try {
    for (let i = 1; i <= 2; i += 1) {
      const proxy = openProxy(bridgeB.port, {
        ORCA_AGENT_SESSION_ID: `orca_session_id:tab-user-${i}`,
        ORCA_WORKTREE_PATH: ROOT,
      });
      try {
        await proxy.initialize();
        const reply = await proxy.call(2, 'anti.browser.tabs.get', {});
        assert.notEqual(reply.result?.isError, true, JSON.stringify(reply));
      } finally {
        proxy.child.kill();
      }
    }
    assert.equal(recordReuse.filter((m) => m.method === 'antifan.cli.startSession').length, 0);
    assert.equal(recordReuse.filter((m) => m.method === 'fixture.mintedBlankTab').length, 0);
    const getDispatches = recordReuse.filter((m) => m.method === 'antifan.capability.dispatch' && m.params?.name === 'anti.browser.tabs.get');
    assert.equal(getDispatches.length, 2);
    assert.equal(getDispatches[0].params.params.tabId, affiliatedTabId);
    assert.equal(getDispatches[1].params.params.tabId, affiliatedTabId);
  } finally {
    await closeServer(bridgeB.server, bridgeB.wss);
  }
});

test('lazy upgrade from tabs.list to tabs.get reuses affiliated tab or mints at most once without re-pairing', async () => {
  // Branch 1: affiliated tab exists -> rebind-target without startSession.
  const recordRebind = [];
  const bridgeRebind = await startMockBridge(recordRebind, {
    listTabs: [{ id: 'tab-affiliated-1', affiliated: true, isPrimaryTab: true }],
  });
  try {
    const proxy = openProxy(bridgeRebind.port);
    try {
      await proxy.initialize();
      const listReply = await proxy.call(2, 'anti.browser.tabs.list', { all: true });
      assert.notEqual(listReply.result?.isError, true);
      assert.equal(recordRebind.filter((m) => m.method === 'antifan.cli.startSession').length, 0);

      const getReply = await proxy.call(3, 'anti.browser.tabs.get', {});
      assert.notEqual(getReply.result?.isError, true);
      assert.equal(recordRebind.filter((m) => m.method === 'pairing.exchange').length, 1);
      assert.equal(recordRebind.filter((m) => m.method === 'antifan.cli.startSession').length, 0);
      assert.equal(recordRebind.filter((m) => m.method === 'antifan.capability.dispatch' && m.params?.name === 'browser.rebind-target').length, 1);
      const getCall = recordRebind.find((m) => m.method === 'antifan.capability.dispatch' && m.params?.name === 'anti.browser.tabs.get');
      assert.equal(getCall?.params?.params?.tabId, 'tab-affiliated-1');
    } finally {
      proxy.child.kill();
    }
  } finally {
    await closeServer(bridgeRebind.server, bridgeRebind.wss);
  }

  // Branch 2: no affiliated tab -> lazy startSession runs ONCE on first tab-needing call and reuses tab thereafter.
  const recordMint = [];
  const bridgeMint = await startMockBridge(recordMint, { listTabs: [] });
  try {
    const proxy = openProxy(bridgeMint.port);
    try {
      await proxy.initialize();
      const listReply = await proxy.call(2, 'anti.browser.tabs.list', { all: true });
      assert.notEqual(listReply.result?.isError, true);
      assert.equal(recordMint.filter((m) => m.method === 'antifan.cli.startSession').length, 0);

      const getReply1 = await proxy.call(3, 'anti.browser.tabs.get', {});
      assert.notEqual(getReply1.result?.isError, true);
      const getReply2 = await proxy.call(4, 'anti.browser.tabs.get', {});
      assert.notEqual(getReply2.result?.isError, true);

      assert.equal(recordMint.filter((m) => m.method === 'pairing.exchange').length, 1, 'lazy upgrade must reuse pairing attachment without re-pairing');
      const startCalls = recordMint.filter((m) => m.method === 'antifan.cli.startSession');
      assert.equal(startCalls.length, 1, 'startSession must be called at most once for consecutive tab-scoped calls');
      assert.equal(startCalls[0].params?.attachmentId, UNBOUND_ATTACHMENT);
      const getCalls = recordMint.filter((m) => m.method === 'antifan.capability.dispatch' && m.params?.name === 'anti.browser.tabs.get');
      assert.equal(getCalls.length, 2);
      assert.equal(getCalls[0].params?.attachmentId, BOUND_ATTACHMENT);
      assert.equal(getCalls[1].params?.params?.tabId, getCalls[0].params?.params?.tabId);
    } finally {
      proxy.child.kill();
    }
  } finally {
    await closeServer(bridgeMint.server, bridgeMint.wss);
  }
});

test('shutdown sends antifan.cli.endSession with full credentials when session was started', async () => {
  const record = [];
  const { server, wss, port } = await startMockBridge(record, { listTabs: [] });
  const proxy = openProxy(port);
  try {
    await proxy.initialize();
    const reply = await proxy.call(2, 'anti.browser.tabs.get', {});
    assert.notEqual(reply.result?.isError, true);

    proxy.child.stdin.end();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (record.some((m) => m.method === 'antifan.cli.endSession')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const endCalls = record.filter((m) => m.method === 'antifan.cli.endSession');
    assert.equal(endCalls.length, 1, 'shutdown must emit antifan.cli.endSession for started session');
    assert.equal(endCalls[0].params?.runId, 'run-session-1');
    assert.equal(endCalls[0].params?.attemptId, 'attempt-session-1');
    assert.equal(endCalls[0].params?.attachmentId, BOUND_ATTACHMENT);
    assert.equal(endCalls[0].params?.secret, 'session-secret');
    assert.equal(endCalls[0].params?.outcome, 'completed');
  } finally {
    proxy.child.kill();
    await closeServer(server, wss);
  }
});

test('AttachmentRegistry.registerConnection + revokeForConnection reaps idle agent blank tabs and spares navigated or user tabs', async () => {
  const { AttachmentRegistry } = require(path.join(ROOT, '.compiled', 'src', 'main', 'run', 'attachment-registry.js'));
  const { makeControlPlaneId, issueRuntimeLease } = require(path.join(ROOT, '.compiled', 'src', 'shared', 'control-plane-contracts.js'));

  const dataRoot = fs.mkdtempSync(path.join(ISOLATED_DATA_ROOT, 'reg-'));
  const tabs = new Map([
    ['tab-agent-blank', { id: 'tab-agent-blank', url: 'about:blank', isAgentCreated: true }],
    ['tab-agent-shared', { id: 'tab-agent-shared', url: 'about:blank', isAgentCreated: true }],
    ['tab-agent-navigated', { id: 'tab-agent-navigated', url: 'https://devs2.myharavan.com/', isAgentCreated: true }],
    ['tab-user-blank', { id: 'tab-user-blank', url: 'about:blank', isAgentCreated: false }],
  ]);
  const poolReleased = [];
  const reapAttempts = [];

  const registry = new AttachmentRegistry(
    {
      getTabUrl: (tabId) => tabs.get(tabId)?.url,
      releaseSessionTabPool: (sessionId) => {
        poolReleased.push(sessionId);
        return true;
      },
      reapIdleBlankTabIfOrphan: (tabId) => {
        reapAttempts.push(tabId);
        const tab = tabs.get(tabId);
        if (!tab || !tab.isAgentCreated || tab.url !== 'about:blank') return false;
        tabs.delete(tabId);
        return true;
      },
    },
    dataRoot,
    20,
    0 // suspendedGraceMs = 0: close revokes immediately
  );

  try {
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');

    const issueForTab = async (tabId) => {
      const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
      const { launch } = await registry.issueAttachment(
        makeControlPlaneId('run'),
        makeControlPlaneId('attempt'),
        projectId,
        workspaceId,
        { backendId: 'cli', grant: 'write', tabId, lease, leaseToken: lease.leaseToken }
      );
      return launch;
    };

    // 1. Single connection closes -> agent blank tab is reaped immediately
    const l1 = await issueForTab('tab-agent-blank');
    registry.registerConnection(l1.attachmentId, 'conn-1');
    await registry.revokeForConnection('conn-1');
    assert.equal(tabs.has('tab-agent-blank'), false, 'orphan agent about:blank tab must be reaped');
    assert.ok(poolReleased.includes('tab-agent-blank'));

    // 2. Two live connections on same attachment -> first close keeps tab, last close reaps it
    const lShared = await issueForTab('tab-agent-shared');
    registry.registerConnection(lShared.attachmentId, 'conn-s1');
    registry.registerConnection(lShared.attachmentId, 'conn-s2');
    await registry.revokeForConnection('conn-s1');
    assert.equal(tabs.has('tab-agent-shared'), true, 'live second connection must keep blank tab alive');
    await registry.revokeForConnection('conn-s2');
    assert.equal(tabs.has('tab-agent-shared'), false, 'last closing connection must reap blank tab');

    // 3. Agent tab navigated to real URL must NOT be reaped
    const lNav = await issueForTab('tab-agent-navigated');
    registry.registerConnection(lNav.attachmentId, 'conn-nav');
    await registry.revokeForConnection('conn-nav');
    assert.equal(tabs.has('tab-agent-navigated'), true, 'navigated tab must remain intact');

    // 4. User-created blank tab must NOT be reaped
    const lUser = await issueForTab('tab-user-blank');
    registry.registerConnection(lUser.attachmentId, 'conn-user');
    await registry.revokeForConnection('conn-user');
    assert.equal(tabs.has('tab-user-blank'), true, 'user blank tab must remain intact');
    assert.ok(reapAttempts.includes('tab-agent-navigated'));
    assert.ok(reapAttempts.includes('tab-user-blank'));
  } finally {
    registry.dispose();
  }
});

test('fail-closed regressions: env precedence and bridge refusals propagate across lazy upgrade', async () => {
  // Part A: ANTIFAN_TERMINAL_SESSION_ID + ANTIFAN_BOUND_TAB_ID + ANTIFAN_PROJECT_ID always win
  const recordEnv = [];
  const bridgeEnv = await startMockBridge(recordEnv, {
    listTabs: [{ id: 'tab-env-1', affiliated: true }],
  });
  try {
    const proxy = openProxy(bridgeEnv.port, {
      ANTIFAN_TERMINAL_SESSION_ID: 'term-locked-1',
      ANTIFAN_BOUND_TAB_ID: 'tab-env-1',
      ANTIFAN_PROJECT_ID: 'project-env-1',
    });
    try {
      await proxy.initialize();
      const reply = await proxy.call(2, 'anti.browser.tabs.get', { projectId: 'project-caller-spoof' });
      assert.notEqual(reply.result?.isError, true, JSON.stringify(reply));
      const [exchange] = recordEnv.filter((m) => m.method === 'pairing.exchange');
      assert.equal(exchange.payload.terminalSessionId, 'term-locked-1');
      assert.equal(exchange.payload.tabId, 'tab-env-1');
      assert.equal(exchange.payload.projectId, 'project-env-1');
      assert.equal(exchange.payload.declaredProjectId, 'project-env-1');
      const getCall = recordEnv.find((m) => m.method === 'antifan.capability.dispatch' && m.params?.name === 'anti.browser.tabs.get');
      assert.equal(getCall?.params?.params?.tabId, 'tab-env-1');
    } finally {
      proxy.child.kill();
    }
  } finally {
    await closeServer(bridgeEnv.server, bridgeEnv.wss);
  }

  // Part B: TARGET_REQUIRED, PROJECT_MISMATCH, PROJECT_IDENTITY_REQUIRED propagate intact on lazy upgrade
  for (const [code, message] of [
    ['TARGET_REQUIRED', 'multiple project windows open'],
    ['PROJECT_MISMATCH', 'requested tab belongs to another project'],
    ['PROJECT_IDENTITY_REQUIRED', 'project identity not bound'],
  ]) {
    const recordRefusal = [];
    const bridgeRefusal = await startMockBridge(recordRefusal, {
      listTabs: [],
      startSessionError: { code, message },
    });
    try {
      const proxy = openProxy(bridgeRefusal.port);
      try {
        await proxy.initialize();
        const listReply = await proxy.call(2, 'anti.browser.tabs.list', { all: true });
        assert.notEqual(listReply.result?.isError, true);
        assert.equal(recordRefusal.filter((m) => m.method === 'antifan.cli.startSession').length, 0);

        const getReply = await proxy.call(3, 'anti.browser.tabs.get', {});
        assert.equal(getReply.result?.isError, true, `${code} must surface as MCP error`);
        const diag = JSON.parse(getReply.result.content[0].text);
        assert.equal(diag.code, code, `${code} must not be swallowed during lazy upgrade`);
        assert.match(diag.message, new RegExp(message));
      } finally {
        proxy.child.kill();
      }
    } finally {
      await closeServer(bridgeRefusal.server, bridgeRefusal.wss);
    }
  }
});
