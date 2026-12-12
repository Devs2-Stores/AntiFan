import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';

const run = promisify(execFile);
const repo = fileURLToPath(new URL('../../', import.meta.url));
const launcher = path.join(repo, 'scripts', 'antifan-agent.cjs');

// Pin discovery to fixture files even when the test runs in an attached terminal.
function isolated(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-agent-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^ANTIFAN_/i.test(key)));
  env.ANTIFAN_CONFIG_DIR = dir;
  env.NODE_PATH = path.join(repo, 'node_modules');
  return { dir, env, timeout: 8000, windowsHide: true };
}

async function bridge(t, refusal) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => {
    for (const client of server.clients) client.terminate();
    return new Promise(resolve => server.close(resolve));
  });
  const port = server.address().port;
  const calls = [];
  server.on('connection', socket => socket.on('message', raw => {
    const { id, method, params } = JSON.parse(raw.toString());
    calls.push({ method, params });
    if (method === 'antifan.cli.startSession' && refusal) {
      socket.send(JSON.stringify({ id, success: false, data: { code: refusal }, error: 'not admitted' }));
      return;
    }
    const data = method === 'antifan.cli.startSession' ? {
      runId: 'run-test', attemptId: 'attempt-test', attachmentId: 'att-test', secret: 'test-only',
      authorityRevision: 1, projectId: 'project-A', workspaceId: 'workspace-A', tabId: 'tab-A', port,
    } : {};
    socket.send(JSON.stringify({ id, success: true, data }));
  }));
  return { port, calls, pin: { ANTIFAN_BRIDGE_PORT: String(port), ANTIFAN_BRIDGE_TOKEN: 'fixture-authority' } };
}

test('dead pins and mirrors are discarded before deduplication; an unknown PID remains eligible', async t => {
  const opts = isolated(t);
  const dead = 2147483646;
  Object.assign(opts.env, { ANTIFAN_BRIDGE_PORT: '21001', ANTIFAN_BRIDGE_PID: String(dead) });
  for (const [file, port, pid] of [
    ['bridge-dev.json', 21001, dead], ['bridge.json', 21001, process.pid],
    ['antifan_bridge_dev.json', 21002, undefined], ['antifan_bridge.json', 21003, dead],
  ]) fs.writeFileSync(path.join(opts.dir, file), JSON.stringify({ port, pid }));
  const { stdout } = await run(process.execPath, ['-e', `const agent = require(process.argv[1]);
    console.log(JSON.stringify(agent.resolveBridgeCandidates().map(c => [c.port, c.pidAlive])));`, launcher], opts);
  assert.deepEqual(JSON.parse(stdout), [[21001, true], [21002, null]]);
});

test('missing executables and malformed call arguments fail before starting a session', async t => {
  const opts = isolated(t);
  const endpoint = await bridge(t);
  Object.assign(opts.env, endpoint.pin);
  for (const [args, code] of [
    [['antifan-fixture-missing-command-8d079'], /COMMAND_NOT_FOUND/],
    [['call'], /call <tool>/], [['call', 'anti.browser.tabs.list', '{bad'], /JSON/],
    [['call', 'anti.browser.tabs.list', '[]'], /JSON object/],
    [['call', 'anti.browser.tabs.list', 'null'], /JSON object/],
  ]) {
    await assert.rejects(run(process.execPath, [launcher, ...args], opts), err => {
      assert.match(err.stderr, code);
      return true;
    });
  }
  assert.deepEqual(endpoint.calls, []);
});

test('an answering bridge refusing a session is authoritative, even with another live candidate', async t => {
  const opts = isolated(t);
  const pinned = await bridge(t, 'POLICY_DENIED');
  const other = await bridge(t);
  Object.assign(opts.env, pinned.pin);
  fs.writeFileSync(path.join(opts.dir, 'bridge.json'), JSON.stringify({ port: other.port, pid: process.pid, token: 'other' }));
  await assert.rejects(run(process.execPath, [launcher, process.execPath, '-v'], opts), err => {
    assert.match(err.stderr, /BRIDGE_SESSION_REFUSED.*POLICY_DENIED/);
    return true;
  });
  assert.deepEqual(other.calls, []);
});

test('project refusal during HTTP pairing neither retries nor falls through to another bridge', async t => {
  const opts = isolated(t);
  let attempts = 0;
  const server = http.createServer((_req, res) => {
    attempts++;
    res.writeHead(409).end(JSON.stringify({ error: 'PROJECT_MISMATCH', message: 'wrong workspace' }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  opts.env.ANTIFAN_BRIDGE_PORT = String(server.address().port);
  const other = await bridge(t);
  fs.writeFileSync(path.join(opts.dir, 'bridge.json'), JSON.stringify({ port: other.port, pid: process.pid, token: 'other' }));
  await assert.rejects(run(process.execPath, [launcher, process.execPath, '-v'], opts), err => {
    assert.match(err.stderr, /BRIDGE_SESSION_REFUSED.*PROJECT_MISMATCH/);
    return true;
  });
  assert.equal(attempts, 1);
  assert.deepEqual(other.calls, []);
});

test('call awaits initialize and initialized, uses the scoped attachment and revokes it on success or tool error', async t => {
  const opts = isolated(t);
  const endpoint = await bridge(t);
  Object.assign(opts.env, endpoint.pin);
  // A private sibling server enforces the protocol sequence, without loading a live proxy or desktop.
  const cli = path.join(opts.dir, 'antifan-agent.cjs');
  fs.copyFileSync(launcher, cli);
  fs.writeFileSync(path.join(opts.dir, 'antifan-omp-mcp.cjs'), `
    const bootstrap = JSON.parse(process.env.ANTIFAN_MCP_BOOTSTRAP);
    if (process.env.ANTIFAN_BRIDGE_TOKEN || bootstrap.secret !== 'test-only' || bootstrap.grant !== 'read') process.exit(2);
    let phase = 0;
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      if (phase === 0 && method === 'initialize') {
        phase = 1;
        setImmediate(() => {
          phase = 2;
          reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
        });
      } else if (phase === 2 && method === 'notifications/initialized') phase = 3;
      else if (phase === 3 && method === 'tools/call') {
        phase = 4;
        if (params.name === 'anti.browser.fail') reply({ isError: true, content: [{ type: 'text', text: 'TARGET_REQUIRED: missing' }] });
        else if (params.name === 'anti.browser.tabs.list' && params.arguments.all === true)
          reply({ content: [{ type: 'text', text: JSON.stringify([{ id: bootstrap.tabId }]) }] });
        else process.exit(3);
      } else process.exit(4);
    });`);
  const args = [cli, '--tab=tab-A', '--grant=read', 'call'];
  const { stdout } = await run(process.execPath, [...args, 'anti.browser.tabs.list', '{"all":true}'], opts);
  assert.deepEqual(JSON.parse(stdout), [{ id: 'tab-A' }]);
  await assert.rejects(run(process.execPath, [...args, 'anti.browser.fail', '{}'], opts), err => {
    assert.equal(err.code, 1);
    assert.equal(err.stdout, '');
    assert.match(err.stderr, /TARGET_REQUIRED/);
    return true;
  });
  assert.deepEqual(endpoint.calls.map(({ method, params }) => [method, params.outcome || params.tabId]), [
    ['antifan.cli.startSession', 'tab-A'], ['antifan.cli.endSession', 'completed'],
    ['antifan.cli.startSession', 'tab-A'], ['antifan.cli.endSession', 'failed'],
  ]);
});
