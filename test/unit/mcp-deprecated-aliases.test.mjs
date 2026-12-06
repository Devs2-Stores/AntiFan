import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROXY = path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs');

const DEPRECATED_CASES = [
  {
    alias: 'anti.theme.qa_validate',
    safeAlias: 'anti_theme_qa_validate',
    canonical: 'theme.qa_validate',
    wireCapability: 'theme.qa_validate',
    args: { expectedUrl: 'https://shop.example/' },
    expectedParams: { expectedUrl: 'https://shop.example/', tabId: 'tab-anchor' },
    readSafe: true,
    idempotentReplay: true,
  },
  {
    alias: 'anti.browser.wait',
    safeAlias: 'anti_browser_wait',
    canonical: 'browser.wait',
    wireCapability: 'browser.wait',
    args: { timeoutMs: 3000 },
    expectedParams: { timeoutMs: 3000, timeout: 3000, tabId: 'tab-anchor' },
    readSafe: true,
    idempotentReplay: true,
  },
  {
    alias: 'anti.theme.unlock_storefront',
    safeAlias: 'anti_theme_unlock_storefront',
    canonical: 'theme.unlock_storefront',
    wireCapability: 'theme.unlock_storefront',
    args: { platform: 'haravan' },
    expectedParams: { platform: 'haravan', tabId: 'tab-anchor' },
    readSafe: false,
    idempotentReplay: false,
  },
  {
    alias: 'browser.set-viewport',
    safeAlias: 'browser_set_viewport',
    dotSafeAlias: 'browser_set-viewport',
    canonical: 'anti.browser.set_viewport',
    wireCapability: 'browser.set-viewport',
    args: { width: 1280, height: 800 },
    expectedParams: { width: 1280, height: 800, tabId: 'tab-anchor' },
    readSafe: false,
    idempotentReplay: true,
  },
  {
    alias: 'anti.theme.style_override',
    safeAlias: 'anti_theme_style_override',
    canonical: 'theme.style_override',
    wireCapability: 'theme.style_override',
    args: { operation: 'revert', id: 'hero' },
    expectedParams: { operation: 'clear', id: 'hero', tabId: 'tab-anchor' },
    readSafe: false,
    idempotentReplay: false,
  },
  {
    alias: 'browser.promote-baseline',
    safeAlias: 'browser_promote_baseline',
    dotSafeAlias: 'browser_promote-baseline',
    canonical: 'anti.visual.promote_baseline',
    wireCapability: 'anti.visual.promote_baseline',
    args: { fullPage: true },
    expectedParams: { fullPage: true, tabId: 'tab-anchor' },
    readSafe: false,
    idempotentReplay: false,
  },
  {
    alias: 'storefront.resolve_product',
    safeAlias: 'storefront_resolve_product',
    canonical: 'theme.resolve_product',
    wireCapability: 'theme.resolve_product',
    args: { handle: 'winter-parka' },
    expectedParams: { handle: 'winter-parka', tabId: 'tab-anchor' },
    readSafe: true,
    idempotentReplay: true,
  },
  {
    alias: 'anti.theme.debug_bundle',
    safeAlias: 'anti_theme_debug_bundle',
    canonical: 'theme.debug_bundle',
    wireCapability: 'theme.debug_bundle',
    args: {},
    expectedParams: { tabId: 'tab-anchor' },
    readSafe: true,
    idempotentReplay: true,
  },
  {
    alias: 'browser.get-viewport',
    safeAlias: 'browser_get_viewport',
    dotSafeAlias: 'browser_get-viewport',
    canonical: 'anti.browser.get_viewport',
    wireCapability: 'browser.get-viewport',
    args: {},
    expectedParams: { tabId: 'tab-anchor' },
    readSafe: true,
    idempotentReplay: true,
  },
];

const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-dep-aliases-'));
test.after(() => {
  fs.rmSync(ISOLATED_ROOT, { recursive: true, force: true });
});

async function startMockBridge() {
  const dispatches = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/pairing/challenge') {
        res.end(JSON.stringify({ success: true, code: `ch-${crypto.randomUUID()}` }));
        return;
      }
      if (req.url === '/api/pairing/exchange') {
        res.end(JSON.stringify({
          success: true,
          secret: 'pairing-secret',
          attachmentId: 'att-pair',
          authorityRevision: 'rev-1',
          runId: 'run-pair',
          attemptId: 'att-pair',
          projectId: 'proj-pair',
          workspaceId: 'ws-pair',
          grant: 'eval',
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id === 'hb') {
        ws.send(JSON.stringify({ id: 'hb', success: true, data: { expiresAt: Date.now() + 60_000 } }));
        return;
      }
      if (msg.method === 'antifan.capability.dispatch') {
        const name = msg.params?.name || '';
        const params = msg.params?.params || {};
        dispatches.push({ name, params });
        const payload = name === 'browser.wait' ? { satisfied: true } : { ok: true, capability: name };
        ws.send(JSON.stringify({ id: msg.id, success: true, data: payload }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, success: true, data: {} }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    dispatches,
    close: async () => {
      for (const client of wss.clients) { try { client.terminate(); } catch {} }
      await new Promise((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function childEnv(port, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTIFAN_') || key.startsWith('ORCA_')) delete env[key];
  }
  env.SUPER_CORE_DB = ':memory:';
  env.ANTIFAN_DATA_ROOT = ISOLATED_ROOT;
  env.ANTIFAN_RUNTIME_DIR = path.join(ISOLATED_ROOT, 'runtime');
  env.ANTIFAN_CONFIG_DIR = path.join(ISOLATED_ROOT, 'config');
  env.ANTIFAN_DISABLE_CORE_PREWARM = '1';
  env.ANTIFAN_HEARTBEAT_MS = '60000';
  env.ANTIFAN_MCP_BOOTSTRAP = JSON.stringify({
    port,
    secret: 'secret-alias-test',
    attachmentId: 'att-alias-test',
    authorityRevision: 'rev-1',
    runId: 'run-alias',
    attemptId: 'att-alias',
    projectId: 'proj-alias',
    workspaceId: 'ws-alias',
    tabId: 'tab-anchor',
  });
  return { ...env, ...extra };
}

function openProxy(env, extraArgs = []) {
  const child = spawn(process.execPath, [PROXY, ...extraArgs], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const rawStdoutLines = [];
  let stdoutBuf = '';
  let stderr = '';
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      rawStdoutLines.push(trimmed);
      const parsed = JSON.parse(trimmed);
      if (parsed.id !== undefined && pending.has(parsed.id)) {
        const resolve = pending.get(parsed.id);
        pending.delete(parsed.id);
        resolve(parsed);
      }
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  const request = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for id=${id}; stderr=${stderr}`)), 15_000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const initialize = async () => {
    await request(0, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'deprecated-alias-suite', version: '1.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
  };

  return {
    initialize,
    request,
    callTool: (id, name, args) => request(id, 'tools/call', { name, arguments: args }),
    stderrText: () => stderr,
    rawStdoutLines: () => [...rawStdoutLines],
    close: async () => {
      try { child.stdin.end(); } catch {}
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 2000);
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

test('tools/list across full/qa and dot/safe-tool-names hides all 9 deprecated aliases while keeping all 9 canonical tools', async () => {
  const configs = [
    { label: 'full-dot', args: [], profile: '', expectedCount: 177, safe: false },
    { label: 'full-safe', args: ['--safe-tool-names'], profile: '', expectedCount: 177, safe: true },
    { label: 'qa-dot', args: [], profile: 'qa', expectedCount: 100, safe: false },
    { label: 'qa-safe', args: ['--safe-tool-names'], profile: 'qa', expectedCount: 100, safe: true },
  ];
  for (const cfg of configs) {
    const proxy = openProxy(childEnv(1, cfg.profile ? { ANTIFAN_TOOL_PROFILE: cfg.profile } : {}), cfg.args);
    try {
      await proxy.initialize();
      const res = await proxy.request(1, 'tools/list', {});
      const names = new Set((res.result?.tools || []).map((t) => t.name));
      assert.equal(names.size, cfg.expectedCount, `${cfg.label} toolCount must be ${cfg.expectedCount}`);
      for (const item of DEPRECATED_CASES) {
        const expectedCanonical = cfg.safe ? item.canonical.replace(/\./g, '_') : item.canonical;
        assert.equal(names.has(item.alias), false, `${cfg.label}: hidden dot alias ${item.alias}`);
        assert.equal(names.has(item.safeAlias), false, `${cfg.label}: hidden safe alias ${item.safeAlias}`);
        if (item.dotSafeAlias) {
          assert.equal(names.has(item.dotSafeAlias), false, `${cfg.label}: hidden dotSafe alias ${item.dotSafeAlias}`);
        }
        assert.equal(names.has(expectedCanonical), true, `${cfg.label}: canonical ${expectedCanonical} must exist`);
      }
    } finally {
      await proxy.close();
    }
  }
});

test('tools/call routes all 9 deprecated aliases (dot, safe underscore, and internal variants) with exactly one stderr deprecation warning and zero stdout pollution', async () => {
  const bridge = await startMockBridge();
  const proxy = openProxy(childEnv(bridge.port));
  let reqId = 10;
  try {
    await proxy.initialize();

    for (const item of DEPRECATED_CASES) {
      const variants = [item.alias, item.safeAlias, ...(item.dotSafeAlias ? [item.dotSafeAlias] : [])];
      for (const variant of variants) {
        const beforeStderrLines = proxy.stderrText().split('\n').filter((l) => l.includes('DEPRECATED tool alias'));
        const beforeCount = bridge.dispatches.length;
        const reply = await proxy.callTool(++reqId, variant, { ...item.args });
        assert.notEqual(reply.result?.isError, true, `${variant} failed: ${JSON.stringify(reply)}`);
        assert.equal(bridge.dispatches.length, beforeCount + 1, `${variant} must dispatch once`);
        const dispatch = bridge.dispatches.at(-1);
        assert.equal(dispatch.name, item.wireCapability, `${variant} routed wire capability`);
        assert.deepEqual(dispatch.params, item.expectedParams, `${variant} params & ambient tabId`);

        const afterStderrLines = proxy.stderrText().split('\n').filter((l) => l.includes('DEPRECATED tool alias'));
        assert.equal(afterStderrLines.length, beforeStderrLines.length + 1, `${variant} must emit exactly 1 deprecation warning`);
        const line = afterStderrLines.at(-1);
        assert.match(line, new RegExp(variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        assert.match(line, new RegExp(item.canonical.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      }
    }

    for (const [internalAlias, canonical] of [
      ['anti.theme.qa.validate', 'theme.qa_validate'],
      ['anti.theme.debug.bundle', 'theme.debug_bundle'],
    ]) {
      const beforeWarn = proxy.stderrText().split('\n').filter((l) => l.includes('DEPRECATED tool alias')).length;
      const reply = await proxy.callTool(++reqId, internalAlias, {});
      assert.notEqual(reply.result?.isError, true, `${internalAlias} failed`);
      assert.equal(bridge.dispatches.at(-1).name, canonical);
      const afterWarn = proxy.stderrText().split('\n').filter((l) => l.includes('DEPRECATED tool alias'));
      assert.equal(afterWarn.length, beforeWarn + 1);
      assert.match(afterWarn.at(-1), new RegExp(canonical.replace(/\./g, '\\.')));
    }

    const warnBeforeCanonical = proxy.stderrText().split('\n').filter((l) => l.includes('DEPRECATED tool alias')).length;
    for (const item of DEPRECATED_CASES) {
      const reply = await proxy.callTool(++reqId, item.canonical, { ...item.args });
      assert.notEqual(reply.result?.isError, true, `canonical ${item.canonical} failed`);
    }
    const warnAfterCanonical = proxy.stderrText().split('\n').filter((l) => l.includes('DEPRECATED tool alias')).length;
    assert.equal(warnAfterCanonical, warnBeforeCanonical, 'canonical calls must emit zero deprecation warnings');

    for (const stdoutLine of proxy.rawStdoutLines()) {
      assert.doesNotThrow(() => JSON.parse(stdoutLine), `stdout must remain pure JSON-RPC: ${stdoutLine}`);
      assert.doesNotMatch(stdoutLine, /DEPRECATED tool alias/);
    }
  } finally {
    await proxy.close();
    await bridge.close();
  }
});

test('capability forbid/allow policy and replay safety continue to enforce on deprecated aliases without blocking unrelated canonicals', () => {
  const saved = {
    forbidden: process.env.ANTIFAN_FORBIDDEN_CAPABILITIES,
    allowed: process.env.ANTIFAN_ALLOWED_CAPABILITIES,
    profile: process.env.ANTIFAN_TOOL_PROFILE,
    dataRoot: process.env.ANTIFAN_DATA_ROOT,
  };
  try {
    delete process.env.ANTIFAN_FORBIDDEN_CAPABILITIES;
    delete process.env.ANTIFAN_ALLOWED_CAPABILITIES;
    delete process.env.ANTIFAN_TOOL_PROFILE;
    process.env.SUPER_CORE_DB = ':memory:';
    process.env.ANTIFAN_DATA_ROOT = ISOLATED_ROOT;
    const proxy = require(PROXY);

    for (const item of DEPRECATED_CASES) {
      assert.equal(
        proxy.isReplaySafeAcrossAttachment(item.alias),
        item.idempotentReplay,
        `replay safety for ${item.alias}`
      );
      assert.equal(
        proxy.isReplaySafeAcrossAttachment(item.safeAlias),
        item.idempotentReplay,
        `replay safety for ${item.safeAlias}`
      );
      assert.equal(proxy.ambientTargetFieldFor(item.alias), 'tabId', `ambient tabId for ${item.alias}`);
    }

    process.env.ANTIFAN_FORBIDDEN_CAPABILITIES = 'anti.theme.style_override';
    return Promise.all([
      assert.rejects(() => proxy.invoke('anti.theme.style_override', { operation: 'clear' }), /REFUSED_TOOL_SURFACE/),
      assert.rejects(() => proxy.invoke('theme.style_override', { operation: 'clear' }), /REFUSED_TOOL_SURFACE/),
      (async () => {
        process.env.ANTIFAN_FORBIDDEN_CAPABILITIES = 'theme.style_override';
        await assert.rejects(() => proxy.invoke('anti.theme.style_override', { operation: 'clear' }), /REFUSED_TOOL_SURFACE/);
      })(),
      (async () => {
        process.env.ANTIFAN_FORBIDDEN_CAPABILITIES = 'anti.*';
        const { tools } = await proxy.listTools();
        assert.equal(tools.some((t) => t.name === 'theme.qa_validate'), true, 'anti.* must not hide theme.qa_validate');
      })(),
    ]);
  } finally {
    if (saved.forbidden === undefined) delete process.env.ANTIFAN_FORBIDDEN_CAPABILITIES;
    else process.env.ANTIFAN_FORBIDDEN_CAPABILITIES = saved.forbidden;
    if (saved.allowed === undefined) delete process.env.ANTIFAN_ALLOWED_CAPABILITIES;
    else process.env.ANTIFAN_ALLOWED_CAPABILITIES = saved.allowed;
    if (saved.profile === undefined) delete process.env.ANTIFAN_TOOL_PROFILE;
    else process.env.ANTIFAN_TOOL_PROFILE = saved.profile;
    if (saved.dataRoot === undefined) delete process.env.ANTIFAN_DATA_ROOT;
    else process.env.ANTIFAN_DATA_ROOT = saved.dataRoot;
  }
});
