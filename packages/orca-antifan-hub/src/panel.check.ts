import * as os from 'node:os';
import * as path from 'node:path';
import { defineCheck } from 'orca/testing';
import type { WebHubStateSnapshot } from './protocol';

const CHECK_ISOLATED_DATA_ROOT = path.join(os.tmpdir(), 'orca-antifan-hub-check-isolated');

function makeScenarioState(overrides?: Partial<WebHubStateSnapshot>): WebHubStateSnapshot {
  return {
    updatedAt: 1_733_100_000_000,
    workspace: {
      workspaceId: 'ws-demo',
      displayName: 'demo-theme',
      branch: 'main',
      path: 'C:/tmp/demo-theme',
    },
    settings: {
      enforceDefaultBrowser: true,
      autoInjectEnv: true,
      webHubDataRoot: CHECK_ISOLATED_DATA_ROOT,
      webHubAppRoot: 'C:/tmp/antifan-app',
    },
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
    tabsError: null,
    recentUrls: [],
    matchedProject: null,
    agents: [],
    unlockedSessionsCount: 0,
    ...overrides,
  };
}

export default defineCheck({
  offline: {
    settings: {
      enforceDefaultBrowser: true,
      autoInjectEnv: true,
      webHubDataRoot: CHECK_ISOLATED_DATA_ROOT,
      webHubAppRoot: 'C:/tmp/antifan-app',
    },
    requests: {
      'webhub.getState': () => makeScenarioState(),
    },
  },
  online: {
    settings: {
      enforceDefaultBrowser: true,
      autoInjectEnv: true,
      webHubDataRoot: CHECK_ISOLATED_DATA_ROOT,
      webHubAppRoot: 'C:/tmp/antifan-app',
    },
    requests: {
      'webhub.getState': () =>
        makeScenarioState({
          bridge: {
            alive: true,
            health: 'listening',
            port: 20130,
            host: '127.0.0.1',
            pid: process.pid,
            isDev: true,
            activeTabId: 'tab-1',
            tabCount: 2,
            inspecting: false,
            mode: 'pairing',
            error: null,
          },
          tabs: [
            {
              id: 'tab-1',
              title: 'Storefront Home',
              url: 'https://demo.myharavan.com/',
              active: true,
            },
            {
              id: 'tab-2',
              title: 'Collection Page',
              url: 'https://demo.myharavan.com/collections/all',
              active: false,
            },
          ],
          recentUrls: ['https://demo.myharavan.com/'],
          matchedProject: {
            projectId: 'project-00000000-0000-4000-8000-000000000011',
            workspaceId: 'ws-001',
            capsuleId: 'cap-1',
            capsuleName: 'Demo Storefront',
            workspacePath: 'C:/tmp/demo-theme',
            matchedVia: 'prefix',
            currentOrcaTarget: 'orca_session_id:11111111-1111-4111-8111-111111111111',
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
        }),
    },
  },
  unbound: {
    settings: {
      enforceDefaultBrowser: false,
      autoInjectEnv: true,
      webHubDataRoot: CHECK_ISOLATED_DATA_ROOT,
      webHubAppRoot: 'C:/tmp/antifan-app',
    },
    requests: {
      'webhub.getState': () =>
        makeScenarioState({
          workspace: {
            workspaceId: null,
            displayName: null,
            branch: null,
            path: null,
          },
          settings: {
            enforceDefaultBrowser: false,
            autoInjectEnv: true,
            webHubDataRoot: CHECK_ISOLATED_DATA_ROOT,
            webHubAppRoot: 'C:/tmp/antifan-app',
          },
          unlockedSessionsCount: 1,
        }),
    },
  },
});
