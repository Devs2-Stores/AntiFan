import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing';
import * as panelModule from './panel';
import type { WebHubStateSnapshot } from './protocol';

let panel: TestPanel | undefined;

afterEach(async () => {
  if (panel) {
    await panel.unmount();
    panel = undefined;
  }
});

function createSnapshot(overrides?: Partial<WebHubStateSnapshot>): WebHubStateSnapshot {
  return {
    updatedAt: 1_733_100_000_000,
    workspace: {
      workspaceId: 'ws-1',
      displayName: 'demo-theme',
      branch: 'main',
      path: 'C:/tmp/demo-theme',
    },
    settings: {
      enforceDefaultBrowser: true,
      autoInjectEnv: true,
      webHubDataRoot: 'C:/tmp/antifan-data',
      webHubAppRoot: 'C:/tmp/antifan-app',
    },
    bridge: {
      alive: true,
      health: 'listening',
      port: 20130,
      host: '127.0.0.1',
      pid: 12345,
      isDev: true,
      activeTabId: 'tab-1',
      tabCount: 2,
      inspecting: false,
      mode: 'pairing',
      error: null,
    },
    tabs: [
      { id: 'tab-1', title: 'Storefront', url: 'https://demo.myharavan.com/', active: true },
      { id: 'tab-2', title: 'Cart', url: 'https://demo.myharavan.com/cart', active: false },
    ],
    tabsError: null,
    recentUrls: ['https://demo.myharavan.com/'],
    matchedProject: {
      projectId: 'project-00000000-0000-4000-8000-000000000011',
      workspaceId: 'ws-1',
      capsuleId: 'cap-1',
      capsuleName: 'Demo Storefront',
      workspacePath: 'C:/tmp/demo-theme',
      matchedVia: 'prefix',
      currentOrcaTarget: null,
    },
    agents: [
      {
        terminalId: 'term-1',
        title: 'Claude Code',
        agent: 'claude',
        state: 'working',
        stateStartedAt: 1_733_099_990_000,
        sessionId: 'orca_session_id:11111111-1111-4111-8111-111111111111',
      },
    ],
    unlockedSessionsCount: 0,
    ...overrides,
  };
}

test('renders offline state and launches Web Hub (--no-terminal)', async () => {
  let state = createSnapshot({
    bridge: {
      alive: false,
      health: 'down',
      port: null,
      host: null,
      pid: null,
      isDev: false,
      activeTabId: null,
      tabCount: 0,
      inspecting: false,
      mode: 'offline',
      error: null,
    },
    tabs: [],
  });

  const host = mockHost({
    requests: {
      'webhub.getState': () => state,
      'webhub.launch': () => {
        state = createSnapshot();
        return {
          ok: true,
          launched: true,
          pid: 54321,
          message: 'Đã khởi chạy AntiFan Web Hub ở chế độ --allow-eval --no-terminal.',
          state,
        };
      },
    },
  });

  panel = await mount(panelModule, { host });
  assert.ok(panel.find({ text: 'Ngoại tuyến' }));
  assert.ok(panel.find({ role: 'button', text: /Khởi chạy Web Hub/ }));

  await panel.press({ role: 'button', text: /Khởi chạy Web Hub/ });
  assert.ok(panel.find({ text: 'Trực tuyến' }));
  assert.ok(panel.find({ label: 'Storefront' }));
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.warnings, []);
  assert.deepEqual(panel.refusals, []);
});

test('opens URLs, switches tabs, toggles Element Picker, binds/clears orcaTarget, and updates default-browser switch', async () => {
  let state = createSnapshot();
  const recordedCalls: string[] = [];

  const host = mockHost({
    settings: {
      enforceDefaultBrowser: true,
    },
    requests: {
      'webhub.getState': () => state,
      'webhub.openUrl': (input) => {
        recordedCalls.push(`open:${input.url}`);
        state = createSnapshot({
          tabs: [
            ...state.tabs,
            { id: 'tab-3', title: 'New Page', url: `https://${input.url}`, active: true },
          ],
          recentUrls: [`https://${input.url}`, ...state.recentUrls],
        });
        return { ok: true, url: `https://${input.url}`, tabId: 'tab-3', state };
      },
      'webhub.switchTab': (input) => {
        recordedCalls.push(`switch:${input.tabId}`);
        state = createSnapshot({
          bridge: { ...state.bridge, activeTabId: input.tabId },
        });
        return { ok: true, tabId: input.tabId, state };
      },
      'webhub.reloadTab': (input) => {
        recordedCalls.push(`reload:${input?.tabId ?? 'active'}`);
        return { ok: true, tabId: input?.tabId ?? 'tab-1', state };
      },
      'webhub.togglePicker': () => {
        const nextInspect = !state.bridge.inspecting;
        recordedCalls.push(`picker:${nextInspect}`);
        state = createSnapshot({
          bridge: { ...state.bridge, inspecting: nextInspect },
        });
        return { ok: true, inspecting: nextInspect, state };
      },
      'webhub.bindOrcaTarget': (input) => {
        recordedCalls.push(`bind:${input.target}`);
        state = createSnapshot({
          matchedProject: {
            ...state.matchedProject!,
            currentOrcaTarget: input.target,
          },
        });
        return { ok: true, projectId: input.projectId, target: input.target, state };
      },
      'webhub.clearOrcaTarget': (input) => {
        recordedCalls.push(`clear:${input.projectId}`);
        state = createSnapshot({
          matchedProject: {
            ...state.matchedProject!,
            currentOrcaTarget: null,
          },
        });
        return { ok: true, projectId: input.projectId, state };
      },
    },
  });

  panel = await mount(panelModule, { host });

  await panel.type({ label: 'URL cần mở' }, 'shop.vn/ao', { replace: true });
  await panel.press({ role: 'button', text: 'Mở trên Web Hub' });
  assert.ok(panel.find({ label: 'New Page' }));

  await panel.press({ label: 'Cart' });
  await panel.press({ role: 'button', text: 'Tải lại tab hiện tại' });
  await panel.press({ role: 'button', text: 'Bật Element Picker' });
  assert.ok(panel.find({ role: 'button', text: 'Tắt Element Picker' }));

  await panel.select(
    { label: 'Chọn agent trong workspace' },
    'orca_session_id:11111111-1111-4111-8111-111111111111',
  );
  await panel.press({ role: 'button', text: 'Gắn đích Picker' });
  assert.ok(panel.find({ role: 'button', text: 'Gỡ đích' }));

  await panel.press({ role: 'button', text: 'Gỡ đích' });
  assert.equal(panel.find({ role: 'button', text: 'Gỡ đích' }), null);

  await panel.toggle({ label: 'Dùng AntiFan Web Hub làm trình duyệt mặc định' });
  assert.equal(host.data().settings.enforceDefaultBrowser, false);

  assert.deepEqual(recordedCalls, [
    'open:shop.vn/ao',
    'switch:tab-2',
    'reload:tab-2',
    'picker:true',
    'bind:orca_session_id:11111111-1111-4111-8111-111111111111',
    'clear:project-00000000-0000-4000-8000-000000000011',
  ]);
  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.warnings, []);
  assert.deepEqual(panel.refusals, []);
});
