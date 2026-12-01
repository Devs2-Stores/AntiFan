import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import activate, {
  BridgeRpcError,
  REFUSED_ORCA_BROWSER_ANTIFAN_FIRST,
  REFUSED_PLAYWRIGHT_ANTIFAN_FIRST,
  clearProjectOrcaTarget,
  deactivate,
  getProjectOrcaTarget,
  resolveAgentOrcaTarget,
  resolveWebHubLaunchCommand,
  setLaunchSpawnerForTest,
  setProjectAppearanceSyncForTest,
  setProjectOrcaTarget,
} from '../worker.mjs';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(PKG_ROOT, '..', '..');
const TEMP_DIRS = [];

function makeTempDir(prefix = 'orca-antifan-worker-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

after(() => {
  setLaunchSpawnerForTest(null);
  setProjectAppearanceSyncForTest(null);
  deactivate();
  for (const dir of TEMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMockWorkerHost(options = {}) {
  const settings = {
    enforceDefaultBrowser: true,
    autoInjectEnv: true,
    webHubDataRoot: options.dataRoot ?? makeTempDir('orca-wh-data-'),
    webHubAppRoot: options.appRoot ?? makeTempDir('orca-wh-app-'),
    ...(options.settings ?? {}),
  };
  const storage = new Map(Object.entries(options.storage ?? {}));
  const hooks = new Map();
  const events = new Map();
  const commands = new Map();
  const panelHandlers = new Map();
  const panelPosts = [];
  const statusBarUpdates = [];
  const notifications = [];
  const logs = [];
  const settingsListeners = [];

  const workspaces = options.workspaces ?? [];
  const focusedWorkspace = options.focusedWorkspace ?? null;
  const agents = options.agents ?? [];

  const allowedMethods = new Set([
    'workspace.list',
    'workspace.readContext',
    'agents.list',
    'statusBar.update',
    'notifications.show',
  ]);

  const orca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['workspace:read', 'agent:read', 'settings:own', 'notifications:show', 'storage:own'],
    hooks: {
      on(name, fn) {
        hooks.set(name, fn);
        return { dispose() { hooks.delete(name); } };
      },
    },
    events: {
      on(name, fn) {
        events.set(name, fn);
        return { dispose() { events.delete(name); } };
      },
    },
    commands: {
      register(id, fn) {
        commands.set(id, fn);
        return { dispose() { commands.delete(id); } };
      },
    },
    panels: {
      handle(name, fn) {
        panelHandlers.set(name, fn);
        return { dispose() { panelHandlers.delete(name); } };
      },
      post(event, payload) {
        panelPosts.push({ event, payload });
      },
    },
    settings: {
      async get(key) {
        if (typeof key === 'string') return settings[key];
        return { ...settings };
      },
      async set(key, value) {
        settings[key] = value;
        for (const fn of settingsListeners) fn({ key });
      },
      onDidChange(fn) {
        settingsListeners.push(fn);
        return { dispose() {} };
      },
    },
    storage: {
      async get(key) {
        return storage.has(key) ? storage.get(key) : null;
      },
      async set(key, value) {
        storage.set(key, value);
      },
      async delete(key) {
        storage.delete(key);
      },
      async keys() {
        return [...storage.keys()];
      },
      onDidChange() {
        return { dispose() {} };
      },
    },
    secrets: {
      async get() { return null; },
      async set() {},
      async delete() {},
    },
    host: {
      has(method) {
        return allowedMethods.has(method);
      },
      async call(method, params) {
        if (method === 'workspace.list') {
          return { workspaces, truncated: false };
        }
        if (method === 'workspace.readContext') {
          return focusedWorkspace;
        }
        if (method === 'agents.list') {
          return { agents };
        }
        if (method === 'statusBar.update') {
          statusBarUpdates.push(params);
          return { ok: true };
        }
        if (method === 'notifications.show') {
          notifications.push(params);
          return { delivered: true };
        }
        throw new Error(`unexpected host call: ${method}`);
      },
    },
    log(msg) {
      logs.push(msg);
    },
  };

  return {
    orca,
    settings,
    storage,
    agents,
    panelPosts,
    statusBarUpdates,
    notifications,
    logs,
    async fireHook(name, event) {
      const fn = hooks.get(name);
      if (!fn) throw new Error(`hook not registered: ${name}`);
      return fn(event, (nextEvent) => ({ __next: true, event: nextEvent ?? event }));
    },
    emitEvent(name, payload) {
      const fn = events.get(name);
      if (!fn) throw new Error(`event not registered: ${name}`);
      return fn(payload);
    },
    async callCommand(id, args) {
      const fn = commands.get(id);
      if (!fn) throw new Error(`command not registered: ${id}`);
      return fn(args, { signal: new AbortController().signal });
    },
    async requestPanel(name, input) {
      const fn = panelHandlers.get(name);
      if (!fn) throw new Error(`panel handler not registered: ${name}`);
      return fn(input, {
        panel: { id: 'p-1', surface: 'panel', contributionId: 'webhub-panel' },
        signal: new AbortController().signal,
      });
    },
  };
}

async function startLiveMockBridge(dataRoot, options = {}) {
  let inspecting = false;
  let activeTabId = 'tab-1';
  const appearanceCalls = [];
  let appearanceErrorMode = options.appearanceErrorMode ?? null;
  const skipDiskWrite = options.skipDiskWrite === true;
  const tabs = [{ id: 'tab-1', title: 'Storefront', url: 'https://shop.example.com/', active: true }];
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (reqUrl.pathname === '/api/pairing/challenge') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, code: 'c1', expiresAt: Date.now() + 60_000 }));
        return;
      }
      if (reqUrl.pathname === '/api/pairing/exchange') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            attachmentId: 'attachment-00000000-0000-4000-8000-000000000001',
            secret: 'sec_worker_test',
            authorityRevision: 'rev-1',
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ active: true, health: 'listening', activeTabId, tabCount: tabs.length, inspecting }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === 'antifan.project.setAppearance') {
        const p = msg.params || {};
        appearanceCalls.push(p);
        if (appearanceErrorMode === 'unknown_method') {
          ws.send(JSON.stringify({ id: msg.id, success: false, error: 'Unknown bridge method: antifan.project.setAppearance' }));
          return;
        }
        if (appearanceErrorMode === 'capability_not_found') {
          ws.send(JSON.stringify({ id: msg.id, success: false, data: { code: 'CAPABILITY_NOT_FOUND' }, error: 'CAPABILITY_NOT_FOUND' }));
          return;
        }
        if (appearanceErrorMode === 'invalid_target') {
          ws.send(JSON.stringify({ id: msg.id, success: false, data: { code: 'INVALID_ORCA_TARGET' }, error: 'INVALID_ORCA_TARGET: bad target' }));
          return;
        }
        const projectId = String(p.projectId || '');
        const orcaTarget = p.orcaTarget === null ? null : String(p.orcaTarget || '');
        if (!skipDiskWrite) {
          if (orcaTarget === null) {
            clearProjectOrcaTarget(dataRoot, projectId);
          } else {
            setProjectOrcaTarget(dataRoot, projectId, orcaTarget);
          }
        }
        ws.send(
          JSON.stringify({
            id: msg.id,
            success: true,
            data: {
              status: 'UPDATED',
              projectId,
              ...(orcaTarget ? { orcaTarget } : {}),
            },
          }),
        );
        return;
      }
      if (msg.method === 'antifan.capability.dispatch') {
        const cap = msg.params?.name;
        const p = msg.params?.params || {};
        if (cap === 'browser.list-tabs') {
          ws.send(JSON.stringify({ id: msg.id, success: true, data: { data: tabs, replacementAuthorityRevision: 'rev-2' } }));
          return;
        }
        if (cap === 'browser.open-tab') {
          const id = `tab-${tabs.length + 1}`;
          tabs.push({ id, title: 'Opened', url: p.url, active: true });
          activeTabId = id;
          ws.send(JSON.stringify({ id: msg.id, success: true, data: { data: { tabId: id }, replacementAuthorityRevision: 'rev-3' } }));
          return;
        }
        if (cap === 'browser.rebind-target') {
          ws.send(JSON.stringify({ id: msg.id, success: true, data: { data: { success: true, tabId: p.tabId }, replacementAuthorityRevision: 'rev-4' } }));
          return;
        }
        if (cap === 'browser.switch-tab') {
          activeTabId = p.tabId;
          ws.send(JSON.stringify({ id: msg.id, success: true, data: { data: { switched: true }, replacementAuthorityRevision: 'rev-5' } }));
          return;
        }
        if (cap === 'browser.reload') {
          ws.send(JSON.stringify({ id: msg.id, success: true, data: { data: { reloaded: true }, replacementAuthorityRevision: 'rev-6' } }));
          return;
        }
        if (cap === 'browser.toggle-inspect') {
          inspecting = !inspecting;
          ws.send(JSON.stringify({ id: msg.id, success: true, data: { data: { inspecting }, replacementAuthorityRevision: 'rev-7' } }));
          return;
        }
      }
      ws.send(JSON.stringify({ id: msg.id, success: false, error: 'UNHANDLED' }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  fs.mkdirSync(path.join(dataRoot, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(dataRoot, 'config', 'bridge-dev.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port,
      pid: process.pid,
      health: 'listening',
      startedAt: Date.now(),
      isDev: true,
    }),
    'utf8',
  );

  return {
    port,
    appearanceCalls,
    setAppearanceErrorMode(mode) {
      appearanceErrorMode = mode;
    },
    async close() {
      for (const c of wss.clients) {
        try {
          c.close();
        } catch {}
      }
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('worker.mjs passes --check, stays under 1 MiB, forbids electron, and launchers carry --allow-eval --no-terminal', () => {
  const buildCheck = spawnSync(process.execPath, [path.join(PKG_ROOT, 'scripts', 'build.mjs'), '--check'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(buildCheck.status, 0, buildCheck.stderr || buildCheck.stdout);

  const workerText = fs.readFileSync(path.join(PKG_ROOT, 'worker.mjs'), 'utf8');
  assert.ok(Buffer.byteLength(workerText, 'utf8') < 1024 * 1024);
  assert.equal(/\brequire\(["']electron["']\)/.test(workerText), false);

  const vbsText = fs.readFileSync(path.join(REPO_ROOT, 'run-antifan-webhub.vbs'), 'utf8');
  assert.match(vbsText, /--allow-eval --no-terminal/);
  assert.match(vbsText, /run-electron\.cjs/);
  assert.match(vbsText, /GetParentFolderName\(WScript\.ScriptFullName\)/);
  assert.match(vbsText, /ANTIFAN_NO_TERMINAL/);
  assert.equal(vbsText.includes('E:\\Work\\apps\\AntiFan'), false);

  const cmdText = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'antifan-webhub.cmd'), 'utf8');
  assert.match(cmdText, /--allow-eval --no-terminal/);
  assert.match(cmdText, /ANTIFAN_NO_TERMINAL=1/);
});

test('worker handles launch env injection, browser guard hooks, and per-session fallback unlock', async () => {
  const dataRoot = makeTempDir('orca-wh-guard-data-');
  const wsPath = makeTempDir('orca-wh-ws-');
  const mockBridge = await startLiveMockBridge(dataRoot);
  const host = createMockWorkerHost({
    dataRoot,
    workspaces: [{ id: 'ws-local', kind: 'worktree', name: 'theme', path: wsPath, branch: 'main', hostId: 'local' }],
  });

  await activate(host.orca);
  try {
    const launchRes = await host.fireHook('agent.launch.before', {
      agent: 'claude',
      workspaceId: 'ws-local',
      workspaceKind: 'worktree',
      command: 'claude',
      env: { ANTIFAN_DATA_ROOT: 'D:/kept' },
    });
    assert.equal(launchRes.__next, true);
    assert.equal(launchRes.event.env.ANTIFAN_DEFAULT_BROWSER, 'antifan-web-hub');
    assert.equal(launchRes.event.env.ANTIFAN_DATA_ROOT, 'D:/kept');
    assert.equal(launchRes.event.env.ANTIFAN_WORKSPACE_ROOT, wsPath);
    assert.equal(launchRes.event.env.ANTIFAN_ORCA_WORKSPACE_ID, 'ws-local');

    // Blocks Playwright and Orca browser CLI in session term-1
    const deniedPw = await host.fireHook('agent.tool.before', {
      agent: 'claude',
      workspaceId: 'ws-local',
      terminalId: 'term-1',
      tool: 'mcp__playwright_navigate',
      input: { url: 'https://example.com' },
    });
    assert.ok(deniedPw.deny.startsWith(`${REFUSED_PLAYWRIGHT_ANTIFAN_FIRST}:`));

    const deniedCli = await host.fireHook('agent.tool.before', {
      agent: 'claude',
      workspaceId: 'ws-local',
      terminalId: 'term-1',
      tool: 'Bash',
      input: { command: 'orca goto https://example.com' },
    });
    assert.ok(deniedCli.deny.startsWith(`${REFUSED_ORCA_BROWSER_ANTIFAN_FIRST}:`));

    // Allows non-browser Orca CLI command
    const allowedWorktree = await host.fireHook('agent.tool.before', {
      agent: 'claude',
      workspaceId: 'ws-local',
      terminalId: 'term-1',
      tool: 'Bash',
      input: { command: 'orca worktree list' },
    });
    assert.equal(allowedWorktree, undefined);

    // Fallback unlock on term-1 only
    await host.fireHook('agent.tool.after', {
      agent: 'claude',
      workspaceId: 'ws-local',
      terminalId: 'term-1',
      tool: 'mcp__antifan-web-hub__anti_browser_navigate',
      input: {},
      output: 'MCP_BRIDGE_OFFLINE: connection failed',
    });

    assert.equal(
      await host.fireHook('agent.tool.before', {
        agent: 'claude',
        workspaceId: 'ws-local',
        terminalId: 'term-1',
        tool: 'mcp__playwright_navigate',
        input: {},
      }),
      undefined,
    );

    // term-2 stays blocked
    const stillBlocked = await host.fireHook('agent.tool.before', {
      agent: 'claude',
      workspaceId: 'ws-local',
      terminalId: 'term-2',
      tool: 'mcp__playwright_navigate',
      input: {},
    });
    assert.ok(stillBlocked.deny.startsWith(`${REFUSED_PLAYWRIGHT_ANTIFAN_FIRST}:`));
  } finally {
    deactivate();
    await mockBridge.close();
  }
});

test('worker commands and panel handlers drive bridge, recent URLs, launcher, and orcaTarget sync', async () => {
  const dataRoot = makeTempDir('orca-wh-full-data-');
  const appRoot = makeTempDir('orca-wh-full-app-');
  const wsPath = makeTempDir('orca-wh-full-ws-');
  const projectId = 'project-00000000-0000-4000-8000-000000000042';

  // Fake electron binary in isolated temp appRoot
  const electronBin = path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
  fs.mkdirSync(path.dirname(electronBin), { recursive: true });
  fs.writeFileSync(electronBin, 'stub-binary', 'utf8');

  fs.mkdirSync(path.join(dataRoot, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(dataRoot, 'config', 'workspace-capsules.json'),
    JSON.stringify([
      {
        id: 'cap-42',
        name: 'WebHub Test Theme',
        workspacePath: wsPath,
        projectId,
        workspaceId: 'ws-42',
        updatedAt: 1000,
      },
    ]),
    'utf8',
  );

  const spawnedCalls = [];
  setLaunchSpawnerForTest((command, args, opts) => {
    spawnedCalls.push({ command, args, opts });
    return { pid: 99999, unref() {} };
  });

  const host = createMockWorkerHost({
    dataRoot,
    appRoot,
    workspaces: [{ id: 'ws-42', kind: 'worktree', name: 'theme', path: wsPath, branch: 'main', hostId: 'local' }],
    focusedWorkspace: { workspaceId: 'ws-42', branch: 'main', displayName: 'theme', terminals: [{ id: 'term-42' }] },
    agents: [
      {
        terminalId: 'term-42',
        title: 'Claude Code',
        agent: 'claude',
        state: 'working',
        stateStartedAt: Date.now(),
        sessionId: 'orca_session_id:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      },
    ],
  });

  await activate(host.orca);
  let mockBridge = null;

  try {
    // Offline launch invokes electron with --allow-eval --no-terminal
    const launchOffline = await host.requestPanel('webhub.launch');
    assert.equal(launchOffline.ok, true);
    assert.equal(launchOffline.launched, true);
    assert.equal(launchOffline.pid, 99999);
    assert.equal(spawnedCalls.length, 1);
    assert.equal(spawnedCalls[0].command, electronBin);
    assert.deepEqual(spawnedCalls[0].args, [appRoot, '--allow-eval', '--no-terminal']);
    assert.equal(spawnedCalls[0].opts.env.ANTIFAN_NO_TERMINAL, '1');

    // Now start live mock bridge -> launch reports alreadyRunning: true without spawning again
    mockBridge = await startLiveMockBridge(dataRoot);
    const launchOnline = await host.callCommand('antifan-hub.launch');
    assert.match(launchOnline, /đang chạy/);
    assert.equal(spawnedCalls.length, 1);

    const openRes = await host.requestPanel('webhub.openUrl', { url: 'example.org/test' });
    assert.equal(openRes.ok, true);
    assert.equal(openRes.url, 'https://example.org/test');
    assert.deepEqual(openRes.state.recentUrls, ['https://example.org/test']);
    assert.deepEqual(await host.storage.get('recentUrls'), ['https://example.org/test']);

    const switchRes = await host.requestPanel('webhub.switchTab', { tabId: 'tab-1' });
    assert.equal(switchRes.ok, true);
    assert.equal(switchRes.state.bridge.activeTabId, 'tab-1');

    const reloadRes = await host.requestPanel('webhub.reloadTab', { tabId: 'tab-1' });
    assert.equal(reloadRes.ok, true);

    const pickerCmd = await host.callCommand('antifan-hub.togglePicker');
    assert.match(pickerCmd, /BẬT Element Picker/);
    const pickerPanel = await host.requestPanel('webhub.togglePicker');
    assert.equal(pickerPanel.ok, true);
    assert.equal(pickerPanel.inspecting, false);

    // Bind via command + panel + clear
    const bindCmdMsg = await host.callCommand('antifan-hub.bindActiveAgent');
    assert.match(bindCmdMsg, /orca_session_id:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/);
    assert.equal(
      getProjectOrcaTarget(dataRoot, projectId),
      'orca_session_id:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );

    const bindCustom = await host.requestPanel('webhub.bindOrcaTarget', {
      projectId,
      target: 'term_custom_9',
    });
    assert.equal(bindCustom.ok, true);
    assert.equal(getProjectOrcaTarget(dataRoot, projectId), 'term_custom_9');

    const cleared = await host.requestPanel('webhub.clearOrcaTarget', { projectId });
    assert.equal(cleared.ok, true);
    assert.equal(getProjectOrcaTarget(dataRoot, projectId), null);

    // When agent.sessionId is a bare CLI resume UUID (without orca_session_id:), terminalId wins
    assert.equal(
      resolveAgentOrcaTarget({
        terminalId: 'term_42',
        sessionId: '9f8e7d6c-1234-4567-89ab-0123456789ab',
      }),
      'term_42',
    );
    assert.equal(
      resolveAgentOrcaTarget({
        terminalId: 'term_42',
        sessionId: 'orca_session_id:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }),
      'orca_session_id:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    host.agents[0] = {
      terminalId: 'term_42',
      title: 'Claude Code',
      agent: 'claude',
      state: 'working',
      stateStartedAt: Date.now(),
      sessionId: '9f8e7d6c-1234-4567-89ab-0123456789ab',
    };
    const bindRawUuidFallback = await host.callCommand('antifan-hub.bindActiveAgent');
    assert.match(bindRawUuidFallback, /'term_42'/);
    assert.equal(getProjectOrcaTarget(dataRoot, projectId), 'term_42');

    const openPanelSummary = await host.callCommand('antifan-hub.openPanel');
    assert.match(openPanelSummary, /Bridge Online/);
    assert.ok(host.statusBarUpdates.length >= 1);
  } finally {
    setLaunchSpawnerForTest(null);
    deactivate();
    if (mockBridge) await mockBridge.close();
  }
});

test('worker syncs orcaTarget via Bridge RPC when online and falls back on offline or unsupported Bridge', async () => {
  const dataRoot = makeTempDir('orca-wh-h1-data-');
  const wsPath = makeTempDir('orca-wh-h1-ws-');
  const projectId = 'project-00000000-0000-4000-8000-000000000077';

  fs.mkdirSync(path.join(dataRoot, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(dataRoot, 'config', 'workspace-capsules.json'),
    JSON.stringify([
      {
        id: 'cap-77',
        name: 'H1 Bridge Sync Theme',
        workspacePath: wsPath,
        projectId,
        workspaceId: 'ws-77',
        updatedAt: 1000,
      },
    ]),
    'utf8',
  );

  const mockBridge = await startLiveMockBridge(dataRoot, { skipDiskWrite: true });
  const host = createMockWorkerHost({
    dataRoot,
    workspaces: [{ id: 'ws-77', kind: 'worktree', name: 'h1-theme', path: wsPath, branch: 'main', hostId: 'local' }],
    focusedWorkspace: { workspaceId: 'ws-77', branch: 'main', displayName: 'h1-theme', terminals: [{ id: 'term-77' }] },
    agents: [
      {
        terminalId: 'term-77',
        title: 'Claude Code',
        agent: 'claude',
        state: 'working',
        stateStartedAt: Date.now(),
        sessionId: 'orca_session_id:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
    ],
  });

  await activate(host.orca);
  try {
    // 1. Online Bridge -> goes through RPC, does NOT write disk directly
    const panelBind = await host.requestPanel('webhub.bindOrcaTarget', {
      projectId,
      target: 'term_bridge_1',
    });
    assert.equal(panelBind.ok, true);
    assert.equal(panelBind.syncMode, 'bridge');
    assert.match(panelBind.message, /Đã đồng bộ qua Bridge/);
    assert.equal(mockBridge.appearanceCalls.length, 1);
    assert.deepEqual(mockBridge.appearanceCalls[0], { projectId, orcaTarget: 'term_bridge_1' });
    assert.equal(getProjectOrcaTarget(dataRoot, projectId), null);

    const cmdBindMsg = await host.callCommand('antifan-hub.bindActiveAgent');
    assert.match(cmdBindMsg, /Đã đồng bộ qua Bridge/);
    assert.equal(mockBridge.appearanceCalls.length, 2);
    assert.deepEqual(mockBridge.appearanceCalls[1], {
      projectId,
      orcaTarget: 'orca_session_id:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });

    const panelClear = await host.requestPanel('webhub.clearOrcaTarget', { projectId });
    assert.equal(panelClear.ok, true);
    assert.equal(panelClear.syncMode, 'bridge');
    assert.match(panelClear.message, /Đã đồng bộ qua Bridge/);
    assert.deepEqual(mockBridge.appearanceCalls[2], { projectId, orcaTarget: null });

    // 2. Old Bridge without RPC support (UNKNOWN_METHOD / CAPABILITY_NOT_FOUND) -> falls back to disk
    for (const errMode of ['unknown_method', 'capability_not_found']) {
      mockBridge.setAppearanceErrorMode(errMode);
      const fallbackBind = await host.requestPanel('webhub.bindOrcaTarget', {
        projectId,
        target: `term_${errMode}`,
      });
      assert.equal(fallbackBind.ok, true);
      assert.equal(fallbackBind.syncMode, 'file-fallback');
      assert.match(fallbackBind.message, /Bridge chưa hỗ trợ RPC/);
      assert.equal(getProjectOrcaTarget(dataRoot, projectId), `term_${errMode}`);
    }

    // 3. Live Bridge validation error -> fails clearly without silent disk overwrite
    mockBridge.setAppearanceErrorMode('invalid_target');
    const rejected = await host.requestPanel('webhub.bindOrcaTarget', {
      projectId,
      target: 'term_should_not_overwrite',
    });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /INVALID_ORCA_TARGET/);
    assert.equal(getProjectOrcaTarget(dataRoot, projectId), 'term_capability_not_found');

    // 4. Bridge offline -> falls back directly to disk with Bridge offline message
    fs.rmSync(path.join(dataRoot, 'config', 'bridge-dev.json'), { force: true });
    const offlineBind = await host.requestPanel('webhub.bindOrcaTarget', {
      projectId,
      target: 'term_offline_saved',
    });
    assert.equal(offlineBind.ok, true);
    assert.equal(offlineBind.syncMode, 'file-offline');
    assert.match(offlineBind.message, /Bridge offline/);
    assert.equal(getProjectOrcaTarget(dataRoot, projectId), 'term_offline_saved');

    const offlineClear = await host.requestPanel('webhub.clearOrcaTarget', { projectId });
    assert.equal(offlineClear.ok, true);
    assert.equal(offlineClear.syncMode, 'file-offline');
    assert.match(offlineClear.message, /Bridge offline/);
    assert.equal(getProjectOrcaTarget(dataRoot, projectId), null);
  } finally {
    setProjectAppearanceSyncForTest(null);
    deactivate();
    await mockBridge.close();
  }
});

test('launchers handle Windows paths with spaces, trailing backslash, and metachar rejection', async () => {
  const sandbox = makeTempDir('orca-wh-h4-');
  const unsafeRoot = path.join(sandbox, 'bad & dir');
  fs.mkdirSync(path.join(unsafeRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(unsafeRoot, 'scripts', 'antifan-webhub.cmd'), '@echo off\r\n', 'utf8');
  const unsafeRes = resolveWebHubLaunchCommand(unsafeRoot, sandbox);
  assert.ok('error' in unsafeRes);

  // 1. Spawn real cmd.exe via worker webhub.launch from a directory containing spaces + trailing backslash
  const spacedAppRoot = path.join(sandbox, 'dir with spaces');
  const spacedDataRoot = path.join(sandbox, 'data root');
  fs.mkdirSync(path.join(spacedAppRoot, 'scripts'), { recursive: true });
  fs.mkdirSync(spacedDataRoot, { recursive: true });
  const cmdMarker = path.join(sandbox, 'worker-cmd-marker.txt');
  fs.writeFileSync(
    path.join(spacedAppRoot, 'scripts', 'antifan-webhub.cmd'),
    `@echo off\r\n> "${cmdMarker}" echo %ANTIFAN_NO_TERMINAL%^|%ANTIFAN_APP_ROOT%\r\n`,
    'utf8',
  );

  setLaunchSpawnerForTest(null);
  const host = createMockWorkerHost({
    dataRoot: spacedDataRoot,
    appRoot: `${spacedAppRoot}\\`,
  });
  await activate(host.orca);
  try {
    const launchRes = await host.requestPanel('webhub.launch');
    assert.equal(launchRes.ok, true);
    assert.equal(launchRes.launched, true);

    for (let i = 0; i < 60 && !fs.existsSync(cmdMarker); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(fs.existsSync(cmdMarker), true, 'Expected worker cmd.exe spawn to execute .cmd inside spaced dir');
    const markerText = fs.readFileSync(cmdMarker, 'utf8').trim();
    assert.equal(markerText, `1|${spacedAppRoot}`);
  } finally {
    deactivate();
  }

  // 2. Real repo scripts/antifan-webhub.cmd with spaces + trailing backslash on ANTIFAN_APP_ROOT
  const realCmdRoot = path.join(sandbox, 'real cmd with spaces');
  const electronDistDir = path.join(realCmdRoot, 'node_modules', 'electron', 'dist');
  fs.mkdirSync(path.join(realCmdRoot, 'scripts'), { recursive: true });
  fs.mkdirSync(electronDistDir, { recursive: true });
  const realCmdMarker = path.join(sandbox, 'real-cmd-marker.json');
  fs.copyFileSync(process.execPath, path.join(electronDistDir, 'electron.exe'));
  fs.writeFileSync(
    path.join(realCmdRoot, 'index.js'),
    `require('node:fs').writeFileSync(${JSON.stringify(realCmdMarker)}, JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd(), noTerm: process.env.ANTIFAN_NO_TERMINAL }));`,
    'utf8',
  );
  const copiedCmdPath = path.join(realCmdRoot, 'scripts', 'antifan-webhub.cmd');
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'antifan-webhub.cmd'), copiedCmdPath);

  const cmdRun = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${copiedCmdPath}""`], {
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: true,
    env: { ...process.env, ANTIFAN_APP_ROOT: `${realCmdRoot}\\` },
  });
  assert.equal(cmdRun.status, 0, cmdRun.stderr || cmdRun.stdout);
  for (let i = 0; i < 60 && !fs.existsSync(realCmdMarker); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fs.existsSync(realCmdMarker), true, 'Expected copied scripts/antifan-webhub.cmd to launch stub electron.exe');
  const realCmdResult = JSON.parse(fs.readFileSync(realCmdMarker, 'utf8'));
  assert.equal(realCmdResult.noTerm, '1');
  assert.deepEqual(realCmdResult.argv, [realCmdRoot, '--allow-eval', '--no-terminal']);
  assert.equal(realCmdResult.cwd.toLowerCase(), realCmdRoot.toLowerCase());

  // 3. Real repo run-antifan-webhub.vbs copied into spaced folder resolves appRoot dynamically
  const vbsRoot = path.join(sandbox, 'vbs dir with spaces');
  fs.mkdirSync(path.join(vbsRoot, 'scripts'), { recursive: true });
  const vbsMarker = path.join(sandbox, 'vbs-marker.json');
  fs.writeFileSync(
    path.join(vbsRoot, 'scripts', 'run-electron.cjs'),
    `require('node:fs').writeFileSync(${JSON.stringify(vbsMarker)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), noTerm: process.env.ANTIFAN_NO_TERMINAL }));`,
    'utf8',
  );
  const copiedVbsPath = path.join(vbsRoot, 'run-antifan-webhub.vbs');
  fs.copyFileSync(path.join(REPO_ROOT, 'run-antifan-webhub.vbs'), copiedVbsPath);

  const vbsChild = spawn('wscript.exe', ['//nologo', copiedVbsPath], {
    cwd: sandbox,
    windowsHide: true,
    stdio: 'ignore',
  });
  await new Promise((resolve, reject) => {
    vbsChild.once('error', reject);
    vbsChild.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`wscript exited ${code}`))));
  });
  for (let i = 0; i < 80 && !fs.existsSync(vbsMarker); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fs.existsSync(vbsMarker), true, 'Expected run-antifan-webhub.vbs to launch scripts/run-electron.cjs dynamically');
  const vbsResult = JSON.parse(fs.readFileSync(vbsMarker, 'utf8'));
  assert.equal(vbsResult.noTerm, '1');
  assert.deepEqual(vbsResult.argv, ['.', '--allow-eval', '--no-terminal']);
  assert.equal(vbsResult.cwd.toLowerCase(), vbsRoot.toLowerCase());
});

test('worker bounds unlockedSessions to 256 LRU entries and clears entries on terminal exit', async () => {
  const dataRoot = makeTempDir('orca-wh-lru-data-');
  const wsPath = makeTempDir('orca-wh-lru-ws-');
  const mockBridge = await startLiveMockBridge(dataRoot);
  const host = createMockWorkerHost({
    dataRoot,
    workspaces: [{ id: 'ws-lru', kind: 'worktree', name: 'lru', path: wsPath, branch: 'main', hostId: 'local' }],
  });

  await activate(host.orca);
  try {
    for (let i = 0; i < 256; i += 1) {
      await host.fireHook('agent.tool.after', {
        agent: 'claude',
        workspaceId: 'ws-lru',
        terminalId: `term-${i}`,
        tool: 'mcp__antifan-web-hub__anti_browser_navigate',
        input: {},
        output: { isError: true, content: [{ type: 'text', text: 'MCP_BRIDGE_OFFLINE: down' }] },
      });
    }

    // Touch term-0 so term-1 becomes the least recently used entry
    assert.equal(
      await host.fireHook('agent.tool.before', {
        agent: 'claude',
        workspaceId: 'ws-lru',
        terminalId: 'term-0',
        tool: 'mcp__playwright_navigate',
        input: {},
      }),
      undefined,
    );

    // Unlock term-256 -> evicts term-1 while keeping term-0 and cap at 256
    await host.fireHook('agent.tool.after', {
      agent: 'claude',
      workspaceId: 'ws-lru',
      terminalId: 'term-256',
      tool: 'mcp__antifan-web-hub__anti_browser_navigate',
      input: {},
      output: { isError: true, content: [{ type: 'text', text: 'TARGET_STALE: stale' }] },
    });

    const stateAfterCap = await host.requestPanel('webhub.getState', { refreshTabs: false });
    assert.equal(stateAfterCap.unlockedSessionsCount, 256);

    assert.equal(
      await host.fireHook('agent.tool.before', {
        agent: 'claude',
        workspaceId: 'ws-lru',
        terminalId: 'term-0',
        tool: 'mcp__playwright_navigate',
        input: {},
      }),
      undefined,
    );
    const evictedDenial = await host.fireHook('agent.tool.before', {
      agent: 'claude',
      workspaceId: 'ws-lru',
      terminalId: 'term-1',
      tool: 'mcp__playwright_navigate',
      input: {},
    });
    assert.ok(evictedDenial?.deny?.startsWith(`${REFUSED_PLAYWRIGHT_ANTIFAN_FIRST}:`));

    // Terminal exit status event clears unlocked entry immediately
    await host.emitEvent('agent.status.changed', {
      workspaceId: 'ws-lru',
      paneKey: 'pane-256',
      terminalId: 'term-256',
      state: 'stopped',
      receivedAt: Date.now(),
    });
    const stateAfterExit = await host.requestPanel('webhub.getState', { refreshTabs: false });
    assert.equal(stateAfterExit.unlockedSessionsCount, 255);

    const relockedDenial = await host.fireHook('agent.tool.before', {
      agent: 'claude',
      workspaceId: 'ws-lru',
      terminalId: 'term-256',
      tool: 'mcp__playwright_navigate',
      input: {},
    });
    assert.ok(relockedDenial?.deny?.startsWith(`${REFUSED_PLAYWRIGHT_ANTIFAN_FIRST}:`));
  } finally {
    deactivate();
    await mockBridge.close();
  }
});
