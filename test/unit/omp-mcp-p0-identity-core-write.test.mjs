import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROXY = path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs');
const { openCore } = require(path.join(ROOT, 'packages', 'super-core', 'dist', 'index.js'));

function loadProxyInIsolatedChild(scriptBody, envOverrides) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('ANTIFAN_') || k.startsWith('ORCA_') || k === 'SUPER_CORE_DB') continue;
    env[k] = v;
  }
  Object.assign(env, envOverrides);

  const wrapper = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const Module = require('node:module');",
    'const target = process.argv[1];',
    "const source = fs.readFileSync(target, 'utf8') + '\\nmodule.exports.performPairingExchange = performPairingExchange;\\nmodule.exports.shutdown = shutdown;\\n';",
    'const mod = new Module(target, null);',
    'mod.filename = target;',
    'mod.paths = Module._nodeModulePaths(path.dirname(target));',
    'mod._compile(source, target);',
    'const proxy = mod.exports;',
    '(async () => {',
    scriptBody,
    "})().catch((err) => { process.stdout.write('TEST_ERR:' + JSON.stringify({ message: String(err && err.message || err), code: err && err.code }) + '\\n', () => process.exit(1)); });",
  ].join('\n');

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', wrapper, PROXY], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('child timeout')); }, 30_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function readCoreAuditLines(dataRoot) {
  const dir = path.join(dataRoot, 'control-plane-v2', 'audit');
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => /^mcp-audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  const rows = [];
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/).filter(Boolean)) {
      rows.push(JSON.parse(line));
    }
  }
  return rows;
}

test('resolveSessionGrant defaults to read in enforce mode, eval in warn mode, and honours explicit grants', () => {
  const proxy = require(PROXY);

  assert.equal(proxy.resolveP0IdentityMode({}), 'warn');
  assert.equal(proxy.resolveP0IdentityMode({ ANTIFAN_P0_IDENTITY_MODE: 'enforce' }), 'enforce');
  assert.equal(proxy.resolveP0IdentityMode({ ANTIFAN_P0_IDENTITY_MODE: 'bogus' }), 'warn');

  // Enforce mode without ANTIFAN_SESSION_GRANT -> 'read'
  assert.equal(proxy.resolveSessionGrant({ ANTIFAN_P0_IDENTITY_MODE: 'enforce' }, []), 'read');
  // Warn mode without ANTIFAN_SESSION_GRANT -> 'eval' + defaultImplicitGrantWarn=true when no terminal context
  const warnInfo = proxy.resolveSessionGrantInfo({ ANTIFAN_P0_IDENTITY_MODE: 'warn' }, []);
  assert.equal(warnInfo.grant, 'eval');
  assert.equal(warnInfo.explicit, false);
  assert.equal(warnInfo.defaultImplicitGrantWarn, true);

  // Warn mode with terminal context -> defaultImplicitGrantWarn=false
  const termInfo = proxy.resolveSessionGrantInfo({ ANTIFAN_P0_IDENTITY_MODE: 'warn', ANTIFAN_TERMINAL_SESSION_ID: 'term-1' }, []);
  assert.equal(termInfo.grant, 'eval');
  assert.equal(termInfo.defaultImplicitGrantWarn, false);

  // Explicit ANTIFAN_SESSION_GRANT or --grant= overrides mode default
  assert.equal(proxy.resolveSessionGrant({ ANTIFAN_P0_IDENTITY_MODE: 'enforce', ANTIFAN_SESSION_GRANT: 'write' }, []), 'write');
  assert.equal(proxy.resolveSessionGrant({ ANTIFAN_P0_IDENTITY_MODE: 'enforce' }, ['node', 'mcp', '--grant=write']), 'write');
});

test('readDeclaredIdentityFromEnv reads project/shop/orca actor without ANTIFAN_ATTACHMENT_SECRET and sends them in pairing & startSession', async () => {
  const proxy = require(PROXY);
  const declared = proxy.readDeclaredIdentityFromEnv({
    ANTIFAN_PROJECT_ID: 'project-11111111-1111-4111-8111-111111111111',
    ANTIFAN_WORKSPACE_ID: 'workspace-11111111-1111-4111-8111-111111111111',
    ANTIFAN_SHOP_ID: 'sapo:lux-shoes.mysapo.net',
    ANTIFAN_ENVIRONMENT: 'staging',
    ORCA_AGENT_SESSION_ID: 'orca_session_id:abc',
    ORCA_TASK_ID: 'task_xyz',
    ORCA_DISPATCH_ID: 'ctx_999',
  });
  assert.equal(declared.declaredProjectId, 'project-11111111-1111-4111-8111-111111111111');
  assert.equal(declared.declaredWorkspaceId, 'workspace-11111111-1111-4111-8111-111111111111');
  assert.equal(declared.declaredShopId, 'sapo:lux-shoes.mysapo.net');
  assert.equal(declared.declaredEnvironment, 'staging');
  assert.equal(declared.actor.actorId, 'orca_session_id:abc');
  assert.equal(declared.actor.taskId, 'task_xyz');
  assert.equal(declared.actor.dispatchId, 'ctx_999');
  assert.equal(declared.actor.role, 'orca-agent');
  assert.equal(declared.actor.originTerminalSessionId, null);

  // Wire verification against a stub bridge (pairing + startSession without ANTIFAN_ATTACHMENT_SECRET)
  const captured = [];
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-mcp-wire-'));
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const payload = JSON.parse(raw || '{}');
      captured.push({ url: req.url, payload });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/pairing/challenge') {
        res.end(JSON.stringify({ success: true, code: 'ch-1' }));
        return;
      }
      if (req.url === '/api/pairing/exchange') {
        res.end(JSON.stringify({
          success: true,
          attachmentId: 'att-wire-1',
          secret: 'sec-wire-1',
          authorityRevision: 'rev-1',
          runId: 'run-1',
          attemptId: 'att-1',
          projectId: payload.declaredProjectId,
          workspaceId: payload.declaredWorkspaceId,
          shopId: payload.declaredShopId,
          environment: 'staging',
          grant: payload.requestedGrant,
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  srv.on('upgrade', (req, socket, head) => {
    const auth = req.headers.authorization || '';
    const secHeader = req.headers['x-antifan-attachment-secret'] || '';
    if (auth !== 'Bearer sec-wire-1' && auth !== 'Bearer sec-s1' && secHeader !== 'sec-wire-1' && secHeader !== 'sec-s1') {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      captured.push({ wsMethod: msg.method, params: msg.params });
      if (msg.method === 'antifan.capability.dispatch' && msg.params?.name === 'browser.list-tabs') {
        ws.send(JSON.stringify({ id: msg.id, success: true, data: [] }));
        return;
      }
      if (msg.method === 'antifan.cli.startSession') {
        ws.send(JSON.stringify({
          id: msg.id,
          success: true,
          data: {
            runId: 'run-s1',
            attemptId: 'attempt-s1',
            attachmentId: 'att-s1',
            secret: 'sec-s1',
            authorityRevision: 'rev-s1',
            projectId: msg.params.declaredProjectId,
            workspaceId: msg.params.declaredWorkspaceId,
            shopId: msg.params.declaredShopId,
            environment: 'staging',
            tabId: 'tab-s1',
            expiresAt: Date.now() + 60_000,
          },
        }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, success: true, data: { ok: true } }));
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const res = await loadProxyInIsolatedChild(
      `try {
         await proxy.invoke('anti.browser.tabs.list', {});
         await proxy.invoke('anti.browser.tabs.get', {});
         process.stdout.write('WIRE_OK\\n');
       } finally {
         if (typeof proxy.shutdown === 'function') proxy.shutdown();
       }
       process.exit(0);`,
      {
        ANTIFAN_DATA_ROOT: dataRoot,
        ANTIFAN_CONFIG_DIR: path.join(dataRoot, 'config'),
        ANTIFAN_MCP_BOOTSTRAP: JSON.stringify({ port, host: '127.0.0.1', token: 'stale', secret: 'stale' }),
        ANTIFAN_AUTOHEAL_RESTART_WAIT_MS: '100',
        ANTIFAN_P0_IDENTITY_MODE: 'enforce',
        ANTIFAN_PROJECT_ID: 'project-11111111-1111-4111-8111-111111111111',
        ANTIFAN_WORKSPACE_ID: 'workspace-11111111-1111-4111-8111-111111111111',
        ANTIFAN_SHOP_ID: 'sapo:lux-shoes.mysapo.net',
        ANTIFAN_ENVIRONMENT: 'staging',
        ORCA_AGENT_SESSION_ID: 'orca_session_id:wire',
        ORCA_TASK_ID: 'task_wire',
      },
    );
    assert.equal(res.code, 0, res.stderr + res.stdout);
    const exchangeReq = captured.find((c) => c.url === '/api/pairing/exchange');
    assert.ok(exchangeReq);
    assert.equal(exchangeReq.payload.requestedGrant, 'read');
    assert.equal(exchangeReq.payload.declaredProjectId, 'project-11111111-1111-4111-8111-111111111111');
    assert.equal(exchangeReq.payload.declaredShopId, 'sapo:lux-shoes.mysapo.net');
    assert.equal(exchangeReq.payload.actor?.actorId, 'orca_session_id:wire');
    assert.equal(exchangeReq.payload.actor?.taskId, 'task_wire');

    const startReq = captured.find((c) => c.wsMethod === 'antifan.cli.startSession');
    assert.ok(startReq);
    assert.equal(startReq.params.grant, 'read');
    assert.equal(startReq.params.declaredProjectId, 'project-11111111-1111-4111-8111-111111111111');
    assert.equal(startReq.params.declaredShopId, 'sapo:lux-shoes.mysapo.net');
    assert.equal(startReq.params.actor?.actorId, 'orca_session_id:wire');
  } finally {
    try { wss.close(); } catch {}
    try { srv.close(); } catch {}
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('core.* write runs in-process when AntiFan is offline, enforces grant >= write, and appends core-write audit JSONL', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-core-p05-'));
  const dataRoot = path.join(tmpDir, 'data');
  const dbPath = path.join(tmpDir, 'core.db');
  openCore(dbPath).close();

  try {
    // 1. enforce + default read grant -> DENIED with POLICY_DENIED before DB write, audit written
    const enforceDenied = await loadProxyInIsolatedChild(
      `try {
         await proxy.invoke('core.record_fix_pattern', {
           before: 'a', after: 'b', lesson: 'should-not-write', why: 'secret-test',
         });
         process.stdout.write('UNEXPECTED_OK\\n');
       } catch (err) {
         process.stdout.write('DENIED:' + err.message + '\\n');
       }`,
      {
        ANTIFAN_DATA_ROOT: dataRoot,
        ANTIFAN_CONFIG_DIR: path.join(dataRoot, 'config'),
        SUPER_CORE_DB: dbPath,
        ANTIFAN_CORE_INLINE: '1',
        ANTIFAN_P0_IDENTITY_MODE: 'enforce',
        ANTIFAN_PROJECT_ID: 'project-11111111-1111-4111-8111-111111111111',
        ANTIFAN_SHOP_ID: 'non-shop:antifan',
        ORCA_AGENT_SESSION_ID: 'orca_session_id:core-deny',
      },
    );
    assert.equal(enforceDenied.code, 0, enforceDenied.stderr);
    assert.match(enforceDenied.stdout, /POLICY_DENIED/);
    const coreAfterDeny = openCore(dbPath);
    assert.equal(coreAfterDeny.stats().fixPatterns ?? 0, 0, 'denied core write must not mutate core.db');
    coreAfterDeny.close();

    // 2. core.* read still succeeds under enforce + default read grant
    const enforceRead = await loadProxyInIsolatedChild(
      `const stats = await proxy.invoke('core.stats', {});
       process.stdout.write('STATS:' + JSON.stringify(stats) + '\\n');`,
      {
        ANTIFAN_DATA_ROOT: dataRoot,
        ANTIFAN_CONFIG_DIR: path.join(dataRoot, 'config'),
        SUPER_CORE_DB: dbPath,
        ANTIFAN_CORE_INLINE: '1',
        ANTIFAN_P0_IDENTITY_MODE: 'enforce',
      },
    );
    assert.equal(enforceRead.code, 0, enforceRead.stderr);
    assert.match(enforceRead.stdout, /STATS:/);

    // 3. warn mode + implicit external grant -> executes in-process AND logs wouldDeny: true
    const warnPass = await loadProxyInIsolatedChild(
      `const out = await proxy.invoke('core.record_fix_pattern', {
         before: 'old', after: 'new', lesson: 'warn-lesson', why: 'reason-1',
       });
       process.stdout.write('WARN_OK:' + JSON.stringify(out) + '\\n');`,
      {
        ANTIFAN_DATA_ROOT: dataRoot,
        ANTIFAN_CONFIG_DIR: path.join(dataRoot, 'config'),
        SUPER_CORE_DB: dbPath,
        ANTIFAN_CORE_INLINE: '1',
        ANTIFAN_P0_IDENTITY_MODE: 'warn',
        ANTIFAN_PROJECT_ID: 'project-11111111-1111-4111-8111-111111111111',
        ORCA_AGENT_SESSION_ID: 'orca_session_id:core-warn',
      },
    );
    assert.equal(warnPass.code, 0, warnPass.stderr);
    assert.match(warnPass.stdout, /WARN_OK:/);

    // 4. enforce mode + explicit ANTIFAN_SESSION_GRANT=write -> executes in-process AND logs outcome: completed
    const enforceWrite = await loadProxyInIsolatedChild(
      `const out = await proxy.invoke('core.record_fix_pattern', {
         before: 'old2', after: 'new2', lesson: 'enforce-write-lesson', why: 'reason-2',
       });
       process.stdout.write('WRITE_OK:' + JSON.stringify(out) + '\\n');`,
      {
        ANTIFAN_DATA_ROOT: dataRoot,
        ANTIFAN_CONFIG_DIR: path.join(dataRoot, 'config'),
        SUPER_CORE_DB: dbPath,
        ANTIFAN_CORE_INLINE: '1',
        ANTIFAN_P0_IDENTITY_MODE: 'enforce',
        ANTIFAN_SESSION_GRANT: 'write',
        ANTIFAN_PROJECT_ID: 'project-11111111-1111-4111-8111-111111111111',
        ANTIFAN_SHOP_ID: 'non-shop:antifan',
        ANTIFAN_ENVIRONMENT: 'dev',
        ORCA_AGENT_SESSION_ID: 'orca_session_id:core-write',
        ORCA_TASK_ID: 'task_core',
      },
    );
    assert.equal(enforceWrite.code, 0, enforceWrite.stderr);
    assert.match(enforceWrite.stdout, /WRITE_OK:/);

    const events = readCoreAuditLines(dataRoot).filter((e) => e.kind === 'core-write');
    assert.equal(events.length, 3);
    assert.equal(events[0].outcome, 'denied');
    assert.equal(events[0].errorCode, 'POLICY_DENIED');
    assert.equal(events[0].actor.actorId, 'orca_session_id:core-deny');

    assert.equal(events[1].outcome, 'would-deny');
    assert.equal(events[1].wouldDeny, true);
    assert.equal(events[1].errorCode, 'POLICY_DENIED');

    assert.equal(events[2].outcome, 'completed');
    assert.equal(events[2].errorCode, null);
    assert.equal(events[2].identity.projectId, 'project-11111111-1111-4111-8111-111111111111');
    assert.equal(events[2].identity.shopId, 'non-shop:antifan');
    assert.equal(events[2].identity.environment, 'dev');
    assert.equal(events[2].actor.taskId, 'task_core');
    assert.ok(String(events[2].action.paramDigest || '').startsWith('sha256:'));
    // Must not leak raw lesson/why content in audit line
    assert.equal(JSON.stringify(events[2]).includes('enforce-write-lesson'), false);

    // 5. Concurrent core writes preserve ordered async batched audit records without losing any line
    const concurrentWrites = await loadProxyInIsolatedChild(
      `await Promise.all([
         proxy.invoke('core.record_fix_pattern', { before: 'c1', after: 'd1', lesson: 'batch-1', why: 'r1' }),
         proxy.invoke('core.record_fix_pattern', { before: 'c2', after: 'd2', lesson: 'batch-2', why: 'r2' }),
         proxy.invoke('core.record_fix_pattern', { before: 'c3', after: 'd3', lesson: 'batch-3', why: 'r3' }),
       ]);
       process.stdout.write('BATCH_OK\\n');`,
      {
        ANTIFAN_DATA_ROOT: dataRoot,
        ANTIFAN_CONFIG_DIR: path.join(dataRoot, 'config'),
        SUPER_CORE_DB: dbPath,
        ANTIFAN_CORE_INLINE: '1',
        ANTIFAN_P0_IDENTITY_MODE: 'enforce',
        ANTIFAN_SESSION_GRANT: 'write',
        ANTIFAN_PROJECT_ID: 'project-11111111-1111-4111-8111-111111111111',
        ORCA_AGENT_SESSION_ID: 'orca_session_id:core-batch',
      },
    );
    assert.equal(concurrentWrites.code, 0, concurrentWrites.stderr);
    assert.match(concurrentWrites.stdout, /BATCH_OK/);
    const afterBatch = readCoreAuditLines(dataRoot).filter((e) => e.actor?.actorId === 'orca_session_id:core-batch');
    assert.equal(afterBatch.length, 3);
    assert.ok(afterBatch.every((e) => e.outcome === 'completed'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('peekBootstrapNonBlocking never blocks on open pipe stdin and rejects non-object bootstrap JSON', async () => {
  const proxy = require(PROXY);
  assert.equal(proxy.peekBootstrapNonBlocking({}), null);
  assert.equal(proxy.peekBootstrapNonBlocking({ ANTIFAN_MCP_BOOTSTRAP: '[1,2,3]' }), null);
  const parsed = proxy.peekBootstrapNonBlocking({
    ANTIFAN_MCP_BOOTSTRAP: JSON.stringify({ port: 20129, secret: 's', projectId: 'project-11111111-1111-4111-8111-111111111111' }),
  });
  assert.equal(parsed?.projectId, 'project-11111111-1111-4111-8111-111111111111');

  // Spawn child with open, silent pipe stdin (stdio[0] = 'pipe') and verify peek returns immediately
  const result = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['-e', `const p = require(${JSON.stringify(PROXY)}); process.stdout.write(JSON.stringify({ boot: p.peekBootstrapNonBlocking() }) + '\\n'); process.exit(0);`],
      { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH } },
    );
    let out = '';
    child.stdout.on('data', (c) => { out += c.toString(); });
    const t = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('peekBootstrapNonBlocking blocked on pipe stdin')); }, 5_000);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out }); });
  });
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out.trim()), { boot: null });
});
