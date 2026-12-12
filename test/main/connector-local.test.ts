import * as assert from 'node:assert/strict';
import childProcess, { type ExecFileOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { test, type TestContext } from 'node:test';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { callGithub, discoverGithub } from '../../src/main/connectors/github';
import { callMcp, discoverMcp } from '../../src/main/connectors/local-mcp';

async function loopback(t: TestContext) {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const state = { name: 'local-fixture', calls: 0, opened: 0, closed: 0, cycle: false, failDelete: false, slow: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'DELETE' && state.failDelete) {
      res.writeHead(500).end();
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(307, { location: '/mcp' }).end();
      return;
    }
    const id = req.headers['mcp-session-id'];
    let transport = typeof id === 'string' ? sessions.get(id) : undefined;
    if (!id && req.method === 'POST') {
      const server = new Server({ name: state.name, version: '1.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
        if (state.cycle) return { tools: [], nextCursor: 'cycle' };
        if (!params?.cursor) return { tools: [{ name: 'fail', inputSchema: { type: 'object' } }], nextCursor: 'second' };
        if (params.cursor !== 'second') throw new Error('unexpected cursor');
        return { tools: [
          {
            name: 'double', description: 'Double an integer', annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] },
          },
          { name: 'huge', description: 'Answer larger than the client cap', inputSchema: { type: 'object' } },
          { name: 'slow', description: 'Answer after the caller gave up', inputSchema: { type: 'object' } },
        ] };
      });
      server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        state.calls++;
        if (params.name === 'huge') return { content: [{ type: 'text', text: 'x'.repeat(3 * 1024 * 1024) }] };
        if (params.name === 'slow') {
          state.slow.resolve();
          await state.release.promise;
          return { content: [{ type: 'text', text: 'late' }] };
        }
        if (params.name !== 'double') return { isError: true, content: [{ type: 'text', text: 'private diagnostic' }] };
        return { content: [{ type: 'text', text: String(Number(params.arguments?.n) * 2) }] };
      });
      const session = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: key => { sessions.set(key, session); state.opened++; },
        onsessionclosed: key => { sessions.delete(key); state.closed++; },
      });
      await server.connect(session);
      transport = session;
    }
    if (transport) await transport.handleRequest(req, res);
    else res.writeHead(404).end();
  }
  const http = createServer((req, res) => { void handle(req, res).catch(error => res.destroy(error)); });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(async () => {
    http.closeAllConnections();
    await Promise.all([...sessions.values()].map(session => session.close()));
    const closed = once(http, 'close');
    http.close();
    await closed;
  });
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  return { endpoint: `http://127.0.0.1:${address.port}/mcp`, state };
}

test('MCP enumerates all pages, ignores read-only hints, and closes fresh sessions on success and rejection', async t => {
  const { endpoint, state } = await loopback(t);
  const { account, tools } = await discoverMcp(endpoint);
  assert.deepEqual(tools.map(tool => [tool.name, tool.write]), [['fail', true], ['double', true], ['huge', true], ['slow', true]]);
  assert.deepEqual(tools[1]?.inputSchema.required, ['n']);
  let revoked = false;
  const checkGrant = () => assert.equal(revoked, false);
  assert.deepEqual(await callMcp(endpoint, account, 'double', { n: 21 }, checkGrant), { content: [{ type: 'text', text: '42' }] });
  await assert.rejects(callMcp(endpoint, account, 'hidden', {}, checkGrant), { message: 'MCP_TOOL_NOT_FOUND' });
  await assert.rejects(callMcp(endpoint, account, 'fail', {}, checkGrant), { message: 'MCP_TOOL_FAILED' });
  const pending = callMcp(endpoint, account, 'double', { n: 3 }, checkGrant);
  revoked = true;
  await assert.rejects(pending, { message: 'CONNECTOR_REVOKED' });
  state.name = 'different-server';
  await assert.rejects(callMcp(endpoint, account, 'double', { n: 1 }, checkGrant), { message: 'MCP_ACCOUNT_CHANGED' });
  assert.equal(state.calls, 2, 'no retry, undiscovered tool, or invocation on a changed account');
  assert.equal(state.closed, 6);
  assert.equal(state.opened, state.closed);
});

test('a failed session close never turns a completed tool call into an error', async t => {
  const { endpoint, state } = await loopback(t);
  const { account } = await discoverMcp(endpoint);
  state.failDelete = true;
  assert.deepEqual(await callMcp(endpoint, account, 'double', { n: 20 }, () => {}), { content: [{ type: 'text', text: '40' }] });
  assert.equal(state.calls > 0, true, 'the tool really ran before the close failed');
});

test('an oversized answer and a cancelled call carry codes the settlement classifier can read', async t => {
  const { endpoint, state } = await loopback(t);
  t.after(() => state.release.resolve());
  const { account } = await discoverMcp(endpoint);
  // The server answered, so a dispatched write may have landed: `failed` would invite a retry.
  await assert.rejects(callMcp(endpoint, account, 'huge', {}, () => {}), (error: Error & { code?: string }) => error.code === 'EXECUTION_UNKNOWN');
  const controller = new AbortController();
  const pending = callMcp(endpoint, account, 'slow', {}, () => {}, controller.signal);
  await state.slow.promise; // the request is on the wire
  controller.abort();
  await assert.rejects(pending, (error: Error & { code?: string }) => error.code === 'ABORTED');
});

test('MCP does not follow same-host redirects or chase cyclic tool pages', async t => {
  const { endpoint, state } = await loopback(t);
  await assert.rejects(discoverMcp(endpoint.replace('/mcp', '/redirect')), { message: 'MCP_REDIRECT_REFUSED' });
  assert.equal(state.opened, 0);
  state.cycle = true;
  await assert.rejects(discoverMcp(endpoint), { message: 'MCP_CATALOG_LIMIT' });
  assert.equal(state.closed, 1);
});

test('MCP rejects URL normalization tricks, credentials, queries, fragments and non-loopback hosts before I/O', async () => {
  for (const endpoint of [
    'http://localhost/mcp', 'http://127.1/mcp', 'http://2130706433/mcp', 'http://0x7f000001/mcp',
    'http://127.0.0.2/mcp', 'http://127.0.0.1.example.invalid/mcp', 'http://[::1]/mcp',
    'http://127.0.0.1@host.invalid/mcp', 'http://@127.0.0.1/mcp', 'http://user:pass@127.0.0.1/mcp',
    'http://127.0.0.1/mcp?', 'http://127.0.0.1/mcp?q=1', 'http://127.0.0.1/mcp#',
    'http://127.0.0.1:65536/mcp', 'http://127.0.0.1:0/mcp', 'http://127.0.0.1:8080', 'file:///mcp',
  ]) await assert.rejects(discoverMcp(endpoint), { message: 'MCP_ENDPOINT_INVALID' });
});

test('GitHub rejects non-catalogue operations, unsafe repo components and extra fields without launching gh', async t => {
  const cli = t.mock.method(childProcess, 'execFile', () => { throw new Error('unexpected CLI invocation'); });
  for (const args of [
    { owner: 'a/b', repo: 'r' }, { owner: 'a', repo: '..' }, { owner: '--help', repo: 'r' },
    { owner: 'a', repo: 'r?x=1' }, { owner: 'a', repo: 'r', host: 'example.invalid' }, { repo: 'r' },
  ]) await assert.rejects(callGithub('other', 'get_repository', args), { message: 'GITHUB_ARGS_INVALID' });
  await assert.rejects(callGithub('other', 'get_authenticated_user', { host: 'x' }), { message: 'GITHUB_ARGS_INVALID' });
  await assert.rejects(callGithub('other', 'create_issue', {}), { message: 'GITHUB_TOOL_NOT_FOUND' });
  assert.equal(cli.mock.callCount(), 0);
});

test('GitHub pins the executable and host, filters private fields, and checks viewer identity on every query', async t => {
  const platform = process.platform;
  const env = process.env;
  t.after(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    process.env = env;
  });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.env = { APPDATA: 'C:\\Users\\Fixture\\AppData\\Roaming', SystemRoot: 'C:\\Windows',
    PATH: '.', GH_CONFIG_DIR: '.', GH_HOST: 'example.invalid', GH_TOKEN: 'fixture-only' };
  const gh = 'C:\\Program Files\\GitHub CLI\\gh.exe';
  const resolved = t.mock.method(fs, 'realpath', async (path: string) => path);
  const viewer = { login: 'octo', id: 'U_123', url: 'https://github.com/octo' };
  const repo = { nameWithOwner: 'octo/demo', url: 'https://github.com/octo/demo', description: 'Example',
    isPrivate: false, isArchived: false, defaultBranchRef: { name: 'main' }, updatedAt: '2026-01-01T00:00:00Z' };
  const issue = { number: 7, title: 'Example', url: `${repo.url}/issues/7`, state: 'OPEN', updatedAt: repo.updatedAt };
  const requests: Array<{ file: string; args: string[]; options: ExecFileOptions }> = [];
  const launch = t.mock.method(childProcess, 'execFile', (file: string, args: string[], options: ExecFileOptions,
    callback: (error: Error | null, stdout: string) => void) => {
    requests.push({ file, args, options });
    callback(null, JSON.stringify({ data: { viewer: { ...viewer, email: 'private' },
      repository: { ...repo, issues: { nodes: [issue] } } } }));
  });
  const { account, tools } = await discoverGithub();
  assert.ok(tools.every(tool => !tool.write));
  assert.deepEqual(await callGithub(account, 'get_authenticated_user', {}), viewer);
  const args = { owner: 'octo', repo: 'demo' };
  assert.deepEqual(await callGithub(account, 'get_repository', args), repo);
  assert.deepEqual(await callGithub(account, 'list_issues', args), [issue]);
  viewer.id = 'U_456';
  await assert.rejects(callGithub(account, 'list_issues', args), { message: 'GITHUB_ACCOUNT_CHANGED' });
  for (const request of requests) {
    assert.equal(request.file, gh);
    assert.equal(request.options.cwd, 'C:\\Program Files\\GitHub CLI');
    assert.equal(request.options.shell, false);
    assert.equal(request.options.env?.GH_TOKEN, undefined);
    assert.equal(request.options.env?.GH_CONFIG_DIR, undefined);
    assert.ok(request.args.includes('github.com'));
    assert.ok(request.args.some(arg => arg.startsWith('query=query') && arg.includes('viewer')));
    assert.ok(!request.args.some(arg => /mutation/i.test(arg)));
  }
  assert.ok(requests.some(({ args }) => args.includes('owner=octo') && args.includes('repo=demo')));
  launch.mock.mockImplementation(() => { throw new Error('private CLI diagnostic'); });
  await assert.rejects(discoverGithub(), { message: 'GITHUB_REQUEST_FAILED' });
  const before = requests.length;
  resolved.mock.mockImplementation(async () => 'C:\\Untrusted\\gh.exe');
  await assert.rejects(discoverGithub(), { message: 'GITHUB_CLI_UNAVAILABLE' });
  assert.equal(requests.length, before);
});
