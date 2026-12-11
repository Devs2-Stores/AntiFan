// mcp-autoheal-target-hint.test.mjs — regression for the caller target hint that
// scripts/antifan-omp-mcp.cjs `invoke()` must forward into `autohealSession()`.
//
// Defect being pinned: an unbound MCP client (no terminal / project / tab pin in env) that
// names `tabId` or `projectId` in a tool call used to have that target dropped when the call
// triggered pairing recovery, so the bridge answered TARGET_REQUIRED even though the caller
// had named the window. The hint now travels invoke -> autohealSession -> autohealSessionOnce
// -> autohealPass -> performPairingExchange / antifan.cli.startSession.
//
// Fail-closed contract under test:
//   * a terminal session id in env discards the caller hint entirely;
//   * ANTIFAN_BOUND_TAB_ID / ANTIFAN_PROJECT_ID in env always beat the caller hint;
//   * tabId "auto" (any case, any padding) is not a target and is dropped;
//   * a call with no hint sends no target, and the bridge's refusals are surfaced unchanged;
//   * a shared in-flight heal is reused only when it produced a secret or the joiner has no hint.
//
// The proxy child is the real scripts/antifan-omp-mcp.cjs. The only mock is the bridge it talks
// to: every ANTIFAN_* key is stripped from the child env and the data root is pinned to an empty
// tempdir, so no live instance can be discovered or reused.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROXY = path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs');

const BOUND_ATTACHMENT = 'att-session-bound';
const BOUND_TAB = 'tab-agent-provisioned-1';
const UNBOUND_ATTACHMENT = 'att-pairing-unbound';

const ISOLATED_DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-target-hint-'));
test.after(() => {
  fs.rmSync(ISOLATED_DATA_ROOT, { recursive: true, force: true });
});

const hasHint = (payload) => Boolean(payload.tabId || payload.declaredProjectId);

/**
 * Mock bridge. `exchange(payload)` decides the pairing answer: return `{ refuse: { code, status } }`
 * to refuse, or nothing to accept. Every pairing exchange payload and every WS frame is recorded.
 */
function startBridge(record, { exchange, exchangeDelayMs = 0, pairedProjectId = 'project-x', recoveredStaleAnchor = false, onStartSession } = {}) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/pairing/challenge') {
        res.end(JSON.stringify({ success: true, code: 'challenge-' + crypto.randomUUID() }));
        return;
      }
      if (req.url === '/api/pairing/exchange') {
        const payload = JSON.parse(body || '{}');
        record.push({ method: 'pairing.exchange', payload });
        if (exchangeDelayMs) await new Promise((r) => setTimeout(r, exchangeDelayMs));
        const verdict = (exchange && exchange(payload)) || {};
        if (verdict.refuse) {
          res.statusCode = verdict.refuse.status || 409;
          res.end(JSON.stringify({
            success: false,
            error: verdict.refuse.code,
            message: `${verdict.refuse.code}: ${verdict.refuse.message || 'fixture pairing refusal'}`,
          }));
          return;
        }
        res.end(JSON.stringify({
          success: true,
          secret: 'pairing-secret',
          attachmentId: UNBOUND_ATTACHMENT,
          authorityRevision: 1,
          recoveredStaleAnchor: typeof verdict.recoveredStaleAnchor === 'boolean' ? verdict.recoveredStaleAnchor : Boolean(recoveredStaleAnchor),
          runId: 'run-pair',
          attemptId: 'attempt-pair',
          ...(pairedProjectId ? { projectId: pairedProjectId } : {}),
          workspaceId: 'workspace-x',
          grant: payload.requestedGrant || 'write',
        }));
        return;
      }
      res.end(JSON.stringify({ success: false, error: 'unknown endpoint' }));
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer pairing-secret' && auth !== 'Bearer session-secret') {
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
      const send = (data) => ws.send(JSON.stringify({ id: msg.id, success: true, data }));
      if (msg.method === 'antifan.cli.startSession') {
        if (typeof onStartSession === 'function') {
          const custom = onStartSession(msg.params || {});
          if (custom && custom.error) {
            ws.send(JSON.stringify({
              id: msg.id,
              success: false,
              error: custom.error.message ? `${custom.error.code}: ${custom.error.message}` : custom.error.code,
              data: { code: custom.error.code, message: custom.error.message || custom.error.code },
            }));
            return;
          }
          if (custom) return send(custom);
        }
        return send({
          runId: 'run-session', attemptId: 'attempt-session', attachmentId: BOUND_ATTACHMENT,
          secret: 'session-secret', authorityRevision: 2,
          projectId: 'project-x', workspaceId: 'workspace-x',
          tabId: BOUND_TAB, expiresAt: Date.now() + 3_600_000,
        });
      }
      if (msg.method === 'antifan.capability.dispatch' && msg.params?.name === 'browser.list-tabs') return send([]);
      // rebind-target answers without an authority receipt, so autoheal falls through to startSession
      return send({ ok: true });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function proxyEnv(port, extra) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    // ANTIFAN_ACTOR_* would make the child look like an agent-launched session, which pairs eagerly at
    // startup with no caller hint and so never exercises invoke()'s own hinted heal.
    if (key.startsWith('ANTIFAN_') || key.startsWith('AGENT_')) delete env[key];
  }
  env.ANTIFAN_DATA_ROOT = ISOLATED_DATA_ROOT;
  env.ANTIFAN_CONFIG_DIR = path.join(ISOLATED_DATA_ROOT, 'config');
  // The pin is the only way the child can find the mock; there is deliberately no bootstrap secret,
  // so the first tool call goes through invoke()'s own autohealSession(hint).
  env.ANTIFAN_BRIDGE_PORT = String(port);
  env.ANTIFAN_BRIDGE_HOST = '127.0.0.1';
  return { ...env, ...extra };
}

/**
 * Runs the real proxy against a mock bridge. `calls` is [{ id, name, args, afterMs }]; each is sent
 * `afterMs` after initialization and every response is awaited before teardown.
 */
async function runProxy({ env = {}, calls, bridge = {} }) {
  const record = [];
  const { server, port } = await startBridge(record, bridge);
  const child = spawn(process.execPath, [PROXY], { env: proxyEnv(port, env), stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const send = (value) => child.stdin.write(JSON.stringify(value) + '\n');
  const response = async (id) => {
    const deadline = Date.now() + 40_000;
    while (Date.now() < deadline) {
      const row = stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((v) => v.id === id);
      if (row) return row;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`No MCP response for ${id}: ${stderr}`);
  };
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'target-hint', version: '1' } } });
    await response(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const pending = calls.map(async (c) => {
      await new Promise((r) => setTimeout(r, c.afterMs || 0));
      send({ jsonrpc: '2.0', id: c.id, method: 'tools/call', params: { name: c.name, arguments: c.args || {} } });
      return [c.id, await response(c.id)];
    });
    const responses = Object.fromEntries(await Promise.all(pending));
    return {
      responses,
      stderr,
      exchanges: record.filter((m) => m.method === 'pairing.exchange').map((m) => m.payload),
      startSessions: record.filter((m) => m.method === 'antifan.cli.startSession').map((m) => m.params),
      rebinds: record.filter((m) => m.method === 'antifan.capability.dispatch' && m.params?.name === 'browser.rebind-target').map((m) => m.params),
    };
  } finally {
    child.kill();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

const ok = (response) => assert.notEqual(response.result?.isError, true, JSON.stringify(response));
const diagnosticOf = (response) => {
  assert.equal(response.result?.isError, true, JSON.stringify(response));
  return JSON.parse(response.result.content[0].text);
};

// ── 1. Positive: an unbound caller's tabId / projectId reach pairing and startSession ────────────

test('unbound caller tabId + projectId are forwarded to pairing exchange, rebind fallback and startSession', async () => {
  const run = await runProxy({
    calls: [{ id: 2, name: 'anti.browser.tabs.get', args: { tabId: 'tab-hint-1', projectId: 'project-hint-1' } }],
  });
  ok(run.responses[2]);
  assert.equal(run.exchanges.length, 1);
  const [exchange] = run.exchanges;
  assert.equal(exchange.tabId, 'tab-hint-1');
  assert.equal(exchange.projectId, 'project-hint-1');
  assert.equal(exchange.declaredProjectId, 'project-hint-1');
  assert.equal(exchange.terminalSessionId, undefined);

  assert.equal(run.rebinds.length, 1, 'with no listed tab the hinted tab is the rebind candidate (boundEnvTabId fallback)');
  assert.equal(run.rebinds[0].params.tabId, 'tab-hint-1');

  assert.equal(run.startSessions.length, 1);
  const [start] = run.startSessions;
  assert.equal(start.tabId, 'tab-hint-1');
  assert.equal(start.declaredProjectId, 'project-hint-1');
  assert.equal(start.projectId, 'project-x', 'the project the bridge assigned at pairing outranks the hint for startSession.projectId');
  assert.equal(start.terminalSessionId, undefined);
});

test('unbound caller projectId alone is forwarded and skips startSession on tabs.list', async () => {
  const run = await runProxy({
    calls: [{ id: 2, name: 'anti.browser.tabs.list', args: { projectId: 'project-hint-2' } }],
  });
  ok(run.responses[2]);
  const [exchange] = run.exchanges;
  assert.equal(exchange.tabId, undefined);
  assert.equal(exchange.projectId, 'project-hint-2');
  assert.equal(exchange.declaredProjectId, 'project-hint-2');
  assert.equal(run.rebinds.length, 0);
  assert.equal(run.startSessions.length, 0);
});

test('caller projectId becomes startSession.projectId when pairing assigned none', async () => {
  const run = await runProxy({
    bridge: { pairedProjectId: null },
    calls: [{ id: 2, name: 'anti.browser.tabs.get', args: { projectId: 'project-hint-2b' } }],
  });
  ok(run.responses[2]);
  assert.equal(run.startSessions[0].projectId, 'project-hint-2b');
  assert.equal(run.startSessions[0].declaredProjectId, 'project-hint-2b');
});

test('unbound caller tabId alone is forwarded and sends no project claim', async () => {
  const run = await runProxy({
    calls: [{ id: 2, name: 'anti.browser.tabs.get', args: { tabId: 'tab-hint-3' } }],
  });
  ok(run.responses[2]);
  const [exchange] = run.exchanges;
  assert.equal(exchange.tabId, 'tab-hint-3');
  assert.equal(exchange.projectId, undefined);
  assert.equal(exchange.declaredProjectId, undefined);
  const [start] = run.startSessions;
  assert.equal(start.tabId, 'tab-hint-3');
  assert.equal(start.declaredProjectId, undefined);
  // the project the bridge itself assigned at pairing is still what startSession claims
  assert.equal(start.projectId, 'project-x');
});

// ── 3. Negative: tabId "auto" is not a target ────────────────────────────────────────────────────

for (const autoValue of ['auto', 'AUTO', '  Auto  ']) {
  test(`caller tabId ${JSON.stringify(autoValue)} is dropped from the hint`, async () => {
    const run = await runProxy({
      calls: [{ id: 2, name: 'anti.browser.tabs.get', args: { tabId: autoValue } }],
    });
    ok(run.responses[2]);
    assert.equal(run.exchanges.length, 1);
    assert.equal(run.exchanges[0].tabId, undefined);
    assert.equal(run.rebinds.length, 0, 'an "auto" hint must never become a rebind target');
    assert.equal(run.startSessions[0].tabId, undefined);
  });
}

test('"auto" tabId does not discard a valid projectId hint', async () => {
  const run = await runProxy({
    calls: [{ id: 2, name: 'anti.browser.tabs.get', args: { tabId: 'auto', projectId: 'project-hint-4' } }],
  });
  ok(run.responses[2]);
  assert.equal(run.exchanges[0].tabId, undefined);
  assert.equal(run.exchanges[0].declaredProjectId, 'project-hint-4');
  assert.equal(run.startSessions[0].tabId, undefined);
  assert.equal(run.startSessions[0].declaredProjectId, 'project-hint-4');
});

// ── 4. Fail-closed env precedence ────────────────────────────────────────────────────────────────

test('a terminal session id in env ignores the caller tabId and projectId completely', async () => {
  const run = await runProxy({
    env: { ANTIFAN_TERMINAL_SESSION_ID: 'terminal-env-1' },
    calls: [{ id: 2, name: 'anti.browser.tabs.get', args: { tabId: 'tab-hint-5', projectId: 'project-hint-5' } }],
  });
  ok(run.responses[2]);
  const [exchange] = run.exchanges;
  assert.equal(exchange.terminalSessionId, 'terminal-env-1');
  assert.equal(exchange.tabId, undefined);
  assert.equal(exchange.projectId, undefined);
  assert.equal(exchange.declaredProjectId, undefined);
  assert.equal(run.rebinds.length, 0, 'the caller tab must not become a rebind candidate for a terminal-scoped client');
  const [start] = run.startSessions;
  assert.equal(start.terminalSessionId, 'terminal-env-1');
  assert.equal(start.tabId, undefined);
  assert.equal(start.declaredProjectId, undefined);
  assert.equal(start.projectId, 'project-x', 'only the bridge-assigned project is claimed, never the caller hint');
});

test('ANTIFAN_BOUND_TAB_ID and ANTIFAN_PROJECT_ID in env beat the caller hint', async () => {
  const run = await runProxy({
    env: { ANTIFAN_BOUND_TAB_ID: 'tab-env-1', ANTIFAN_PROJECT_ID: 'project-env-1' },
    calls: [{ id: 2, name: 'anti.browser.tabs.list', args: { projectId: 'project-hint-6' } }],
  });
  ok(run.responses[2]);
  const [exchange] = run.exchanges;
  assert.equal(exchange.tabId, 'tab-env-1');
  assert.equal(exchange.projectId, 'project-env-1');
  assert.equal(exchange.declaredProjectId, 'project-env-1');
  assert.equal(run.rebinds[0].params.tabId, 'tab-env-1');
  const [start] = run.startSessions;
  assert.equal(start.tabId, 'tab-env-1');
  assert.equal(start.projectId, 'project-env-1');
  assert.equal(start.declaredProjectId, 'project-env-1');
});

test('ANTIFAN_BOUND_TAB_ID beats a different caller tabId on the pairing exchange', async () => {
  const run = await runProxy({
    env: { ANTIFAN_BOUND_TAB_ID: 'tab-env-2' },
    calls: [{ id: 2, name: 'anti.browser.tabs.get', args: { tabId: 'tab-hint-7' } }],
  });
  ok(run.responses[2]);
  assert.equal(run.exchanges[0].tabId, 'tab-env-2');
  assert.equal(run.rebinds[0].params.tabId, 'tab-env-2');
  assert.equal(run.startSessions[0].tabId, 'tab-env-2');
});

// ── 5. Negative: no hint, and a project the bridge refuses ───────────────────────────────────────

const requireTarget = (payload) => (hasHint(payload)
  ? undefined
  : { refuse: { code: 'TARGET_REQUIRED', message: '6 project windows are live and this request names no window, tab or sender' } });

test('an unbound call with no hint sends no target and the bridge TARGET_REQUIRED stays visible', async () => {
  const run = await runProxy({
    bridge: { exchange: requireTarget },
    calls: [{ id: 2, name: 'anti.browser.tabs.list', args: {} }],
  });
  assert.ok(run.exchanges.length >= 1);
  for (const exchange of run.exchanges) {
    assert.equal(exchange.tabId, undefined);
    assert.equal(exchange.projectId, undefined);
    assert.equal(exchange.declaredProjectId, undefined);
  }
  assert.equal(run.startSessions.length, 0, 'a refused pairing never reaches startSession');
  assert.equal(run.responses[2].result?.isError, true);
  assert.match(JSON.stringify(run.responses[2]), /TARGET_REQUIRED/);
});

test('the same bridge accepts the same call once the caller names a tab', async () => {
  const run = await runProxy({
    bridge: { exchange: requireTarget },
    calls: [{ id: 2, name: 'anti.browser.tabs.get', args: { tabId: 'tab-hint-8' } }],
  });
  ok(run.responses[2]);
  assert.equal(run.exchanges.length, 1);
  assert.equal(run.exchanges[0].tabId, 'tab-hint-8');
});

test('a closed or unknown projectId is still refused by the bridge with PROJECT_IDENTITY_REQUIRED', async () => {
  const run = await runProxy({
    bridge: {
      exchange: (payload) => (payload.declaredProjectId === 'project-closed'
        ? { refuse: { code: 'PROJECT_IDENTITY_REQUIRED', message: 'project is closed or not registered' } }
        : undefined),
    },
    calls: [{ id: 2, name: 'anti.browser.tabs.list', args: { projectId: 'project-closed' } }],
  });
  assert.equal(run.exchanges.length, 1, 'a definitive refusal is not retried');
  assert.equal(run.exchanges[0].declaredProjectId, 'project-closed', 'the hint reached the bridge, which is what refused it');
  assert.equal(run.startSessions.length, 0);
  const diagnostic = diagnosticOf(run.responses[2]);
  // With no authoritative bootstrap the proxy reports MCP_CONTEXT_REQUIRED, and the bridge's own
  // refusal must stay readable inside it rather than being swallowed.
  assert.equal(diagnostic.code, 'MCP_CONTEXT_REQUIRED');
  assert.match(diagnostic.details.autohealCause, /PROJECT_IDENTITY_REQUIRED: .*project is closed or not registered/);
  assert.match(diagnostic.message, /PROJECT_IDENTITY_REQUIRED/);
  assert.equal(diagnostic.details.transmitted, false);
});

// ── 2. healInFlight: reuse only a heal that produced a secret, or when the joiner has no hint ────

test('a caller with a hint does not inherit a failed in-flight heal and runs its own hinted heal', async () => {
  const run = await runProxy({
    bridge: { exchange: requireTarget },
    calls: [
      { id: 2, name: 'anti.browser.tabs.list', args: {} },
      { id: 3, name: 'anti.browser.tabs.get', args: { tabId: 'tab-hint-9' }, afterMs: 150 },
    ],
  });
  assert.equal(run.responses[2].result?.isError, true, 'the unhinted caller keeps the bridge refusal');
  assert.match(JSON.stringify(run.responses[2]), /TARGET_REQUIRED/);
  ok(run.responses[3]);
  const hinted = run.exchanges.filter(hasHint);
  assert.equal(hinted.length, 1, 'exactly one fresh heal ran for the hinted joiner');
  assert.equal(hinted[0].tabId, 'tab-hint-9');
  assert.ok(run.exchanges.length > 1 && !hasHint(run.exchanges[0]), 'the earlier unhinted heal ran first and failed');
  assert.ok(run.exchanges.indexOf(hinted[0]) === run.exchanges.length - 1, 'the hinted heal came after the failed one');
});

test('a joiner without a hint reuses the failed in-flight heal instead of pairing again', async () => {
  const solo = await runProxy({
    bridge: { exchange: requireTarget },
    calls: [{ id: 2, name: 'anti.browser.tabs.list', args: {} }],
  });
  const joined = await runProxy({
    bridge: { exchange: requireTarget },
    calls: [
      { id: 2, name: 'anti.browser.tabs.list', args: {} },
      { id: 3, name: 'anti.browser.tabs.list', args: {}, afterMs: 150 },
    ],
  });
  assert.equal(joined.responses[2].result?.isError, true);
  assert.equal(joined.responses[3].result?.isError, true);
  assert.equal(joined.exchanges.length, solo.exchanges.length, 'the second unhinted caller shared the first heal');
  assert.ok(joined.exchanges.every((payload) => !hasHint(payload)));
});

test('a hinted joiner reuses an in-flight heal that already produced a secret', async () => {
  const run = await runProxy({
    bridge: { exchangeDelayMs: 400 },
    calls: [
      { id: 2, name: 'anti.browser.tabs.get', args: { tabId: 'tab-hint-10' } },
      { id: 3, name: 'anti.browser.tabs.get', args: { tabId: 'tab-hint-11' }, afterMs: 150 },
    ],
  });
  ok(run.responses[2]);
  ok(run.responses[3]);
  assert.equal(run.exchanges.length, 1, 'the joiner takes the existing session instead of pairing again');
  assert.equal(run.exchanges[0].tabId, 'tab-hint-10');
});

// ── 6. Stale bound-tab recovery across bridge restart ────────────────────────────────────────────

test('clearing stale ANTIFAN_BOUND_TAB_ID when pairing reports recoveredStaleAnchor avoids startSession TAB_NOT_FOUND deadlock', async () => {
  const deadTabId = 'tab-dead-before-restart';
  const run = await runProxy({
    env: {
      ANTIFAN_BOUND_TAB_ID: deadTabId,
      ANTIFAN_TERMINAL_SESSION_ID: 'terminal-dead-anchor',
    },
    bridge: {
      recoveredStaleAnchor: true,
      onStartSession(params) {
        if (params.tabId === deadTabId) {
          return {
            error: {
              code: 'TAB_NOT_FOUND',
              message: `The specified tabId '${deadTabId}' does not exist or was closed.`,
            },
          };
        }
        return null;
      },
    },
    calls: [
      { id: 2, name: 'anti.diagnostics.memory', args: {} },
      { id: 3, name: 'anti.browser.tabs.list', args: {}, afterMs: 50 },
    ],
  });
  assert.equal(run.exchanges.length, 1);
  assert.equal(run.exchanges[0].tabId, deadTabId, 'pairing still sends the prior bound tab so the bridge can flag recoveredStaleAnchor');
  assert.equal(run.startSessions.length, 1, 'startSession must succeed cleanly on first call after stale bound tab is cleared');
  assert.equal(run.startSessions[0].tabId, undefined, 'cleared dead bound tab must not be forwarded to startSession');
  ok(run.responses[2]);
  ok(run.responses[3]);
});

test('startSession retries once without dead tabId if bridge throws TAB_NOT_FOUND after non-stale pairing', async () => {
  const closedMidflightTab = 'tab-closed-midflight';
  const run = await runProxy({
    env: {
      ANTIFAN_BOUND_TAB_ID: closedMidflightTab,
      ANTIFAN_TERMINAL_SESSION_ID: 'terminal-midflight-close',
    },
    bridge: {
      recoveredStaleAnchor: false,
      onStartSession(params) {
        if (params.tabId === closedMidflightTab) {
          return {
            error: {
              code: 'TAB_NOT_FOUND',
              message: `The specified tabId '${closedMidflightTab}' does not exist or was closed.`,
            },
          };
        }
        return null;
      },
    },
    calls: [{ id: 2, name: 'anti.browser.tabs.list', args: {} }],
  });
  assert.equal(run.startSessions.length, 2, 'should retry startSession once after clearing the rejected tabId');
  assert.equal(run.startSessions[0].tabId, closedMidflightTab);
  assert.equal(run.startSessions[1].tabId, undefined);
  ok(run.responses[2]);
});

test('startSession does not retry non-tab-stale errors such as PROJECT_MISMATCH', async () => {
  const run = await runProxy({
    env: {
      ANTIFAN_BOUND_TAB_ID: 'tab-valid-mismatch',
      ANTIFAN_PROJECT_ID: 'project-wrong',
    },
    bridge: {
      recoveredStaleAnchor: false,
      onStartSession() {
        return {
          error: {
            code: 'PROJECT_MISMATCH',
            message: 'Requested project conflicts with bound attachment project',
          },
        };
      },
    },
    calls: [{ id: 2, name: 'anti.browser.tabs.get', args: {} }],
  });
  assert.equal(run.startSessions.length, 1, 'non-stale errors must fail closed without retrying startSession');
  const diagnostic = diagnosticOf(run.responses[2]);
  assert.match(diagnostic.details?.autohealCause || diagnostic.message, /PROJECT_MISMATCH/);
});
