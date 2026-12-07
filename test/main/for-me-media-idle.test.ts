/**
 * Item 346 (Leader #341): For Me (personal-owner host) must never have its media paused or
 * animations frozen by the idle-media sweep, regardless of window focus, visibility, or idle time.
 */
import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MEDIA_FREEZE_CSS,
  MEDIA_IDLE_MS,
  MEDIA_PAUSE_SCRIPT,
  shouldPauseIdleMedia,
  type MediaIdleFacts,
} from '../../src/main/browser/tab-media-idle';
import { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { getLifecycleLogPath, lifecycleLogDrained } from '../../src/main/diagnostics/main-lifecycle-log';
import { PERSONAL_OWNER_PARTITION, PERSONAL_OWNER_PROJECT_ID } from '../../src/shared/control-plane-contracts';

let isolatedDataRoot = '';
const prevDataEnv: Record<string, string | undefined> = {};

before(() => {
  for (const key of ['ANTIFAN_DATA_ROOT', 'ANTIFAN_RUNTIME_DIR', 'ANTIFAN_CONFIG_DIR']) {
    prevDataEnv[key] = process.env[key];
  }
  isolatedDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-for-me-media-idle-'));
  process.env.ANTIFAN_DATA_ROOT = isolatedDataRoot;
  process.env.ANTIFAN_RUNTIME_DIR = path.join(isolatedDataRoot, 'runtime');
  process.env.ANTIFAN_CONFIG_DIR = path.join(isolatedDataRoot, 'config');
  fs.mkdirSync(process.env.ANTIFAN_RUNTIME_DIR, { recursive: true });
  fs.mkdirSync(process.env.ANTIFAN_CONFIG_DIR, { recursive: true });
});

after(async () => {
  await lifecycleLogDrained();
  for (const [key, val] of Object.entries(prevDataEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  if (isolatedDataRoot) {
    fs.rmSync(isolatedDataRoot, { recursive: true, force: true });
  }
});

const idleFacts: MediaIdleFacts = {
  presented: false,
  windowVisibleAndFocused: false,
  idleMs: MEDIA_IDLE_MS,
  playing: true,
  agentPlane: false,
  unloadVetoed: false,
};

const NORMAL_PROJECT_ID = 'project-00000000-0000-4000-8000-000000000999';

function buildSweepHost(opts: {
  projectId: string;
  windowFocused: boolean;
  windowVisible: boolean;
  windowMinimized: boolean;
  activeTabId: string;
  tabs: Array<{
    id: string;
    audible: boolean;
    idleMs: number;
    partition?: string;
    tabProjectId?: string;
  }>;
}) {
  const winEmitter = new EventEmitter();
  const win = Object.assign(winEmitter, {
    isDestroyed: () => false,
    isVisible: () => opts.windowVisible,
    isMinimized: () => opts.windowMinimized,
    isFocused: () => opts.windowFocused,
  });
  const insertedByTab = new Map<string, string[]>();
  const scriptsByTab = new Map<string, string[]>();
  const tabRecords = new Map<string, unknown>();
  let nextWcId = 100;

  for (const spec of opts.tabs) {
    const inserted: string[] = [];
    const scripts: string[] = [];
    insertedByTab.set(spec.id, inserted);
    scriptsByTab.set(spec.id, scripts);
    const wcId = nextWcId++;
    tabRecords.set(spec.id, {
      ...(spec.tabProjectId ? { projectId: spec.tabProjectId } : {}),
      lastActiveAt: Date.now() - spec.idleMs,
      agentActivityAt: 0,
      state: {
        id: spec.id,
        url: `https://example.test/${spec.id}`,
        title: spec.id,
        hibernated: false,
        isLoading: false,
        isAudible: spec.audible,
        ...(spec.partition ? { partition: spec.partition } : {}),
      },
      view: {
        webContents: {
          id: wcId,
          isDestroyed: () => false,
          isCurrentlyAudible: () => spec.audible,
          isDevToolsOpened: () => false,
          insertCSS: async (css: string) => {
            inserted.push(css);
            return `css-${spec.id}`;
          },
          removeInsertedCSS: () => {},
          executeJavaScript: async (script: string) => {
            scripts.push(script);
            return spec.audible ? 1 : 0;
          },
        },
      },
      mobileView: null,
    });
  }

  const host = Object.create(NativeTabHost.prototype) as unknown as Record<string, unknown>;
  host.isDisposed = false;
  host.shell = {
    owner: { kind: 'project', projectId: opts.projectId },
    window: win,
    presentingWindow: win,
    lentForCapture: false,
  };
  host.tabs = tabRecords;
  host.tabOrder = opts.tabs.map((t) => t.id);
  host.activeTabId = opts.activeTabId;
  host.automationTabId = null;
  host.mediaFrozenTabs = new Map<string, string[]>();
  host.mediaFrozenMeta = new Map<string, { frozenAt: number; hadPlayingMedia: boolean }>();
  host.playingMediaPanes = new Set<string>();
  host.unloadVetoedTabIds = new Set<string>();
  host.hibernatingTabIds = new Set<string>();
  host.controlPlane = undefined;
  host.devToolsHost = undefined;

  return {
    host: host as unknown as {
      sweepIdleMedia: () => Promise<void>;
      pauseIdleMedia: (id: string) => Promise<void>;
      mediaFrozenTabs: Map<string, string[]>;
    },
    win,
    insertedByTab,
    scriptsByTab,
  };
}

describe('For Me personal-owner idle-media exemption', () => {
  it('shouldPauseIdleMedia refuses personal-owner tabs whether playing or silent presented', () => {
    assert.deepEqual(shouldPauseIdleMedia({ ...idleFacts, personalOwner: true }), {
      pause: false,
      reason: 'personal-owner',
    });
    assert.deepEqual(shouldPauseIdleMedia({ ...idleFacts, playing: false, presented: true, personalOwner: true }), {
      pause: false,
      reason: 'personal-owner',
    });
  });

  it('Ca 1: never pauses or freezes an audible For Me tab when unfocused and hidden past MEDIA_IDLE_MS', async () => {
    const tabId = 'forme-audible-hidden';
    const { host, win, insertedByTab, scriptsByTab } = buildSweepHost({
      projectId: PERSONAL_OWNER_PROJECT_ID,
      windowFocused: false,
      windowVisible: false,
      windowMinimized: false,
      activeTabId: 'forme-other',
      tabs: [
        { id: tabId, audible: true, idleMs: MEDIA_IDLE_MS + 60_000, partition: PERSONAL_OWNER_PARTITION },
      ],
    });

    await host.sweepIdleMedia();

    assert.deepEqual(insertedByTab.get(tabId), []);
    assert.deepEqual(scriptsByTab.get(tabId), []);
    assert.equal(host.mediaFrozenTabs.size, 0);
    assert.equal(win.listenerCount('focus'), 0);

    await lifecycleLogDrained();
    const logPath = getLifecycleLogPath();
    if (logPath && fs.existsSync(logPath)) {
      const lines = fs.readFileSync(logPath, 'utf8');
      assert.equal(lines.includes(tabId), false, 'For Me tabId must never be written into lifecycle mediaPaused logs');
    }
  });

  it('Ca 2: never freezes an active silent For Me tab when minimized/unfocused past MEDIA_IDLE_MS', async () => {
    const tabId = 'forme-active-silent';
    const { host, insertedByTab, scriptsByTab } = buildSweepHost({
      projectId: PERSONAL_OWNER_PROJECT_ID,
      windowFocused: false,
      windowVisible: true,
      windowMinimized: true,
      activeTabId: tabId,
      tabs: [
        { id: tabId, audible: false, idleMs: MEDIA_IDLE_MS + 60_000, partition: PERSONAL_OWNER_PARTITION },
      ],
    });

    await host.sweepIdleMedia();

    assert.deepEqual(insertedByTab.get(tabId), []);
    assert.deepEqual(scriptsByTab.get(tabId), []);
    assert.equal(host.mediaFrozenTabs.size, 0);
  });

  it('Ca 3: second-line guard in pauseIdleMedia blocks freezing on For Me host and personal-owner tab records', async () => {
    const hostLevel = buildSweepHost({
      projectId: PERSONAL_OWNER_PROJECT_ID,
      windowFocused: false,
      windowVisible: false,
      windowMinimized: false,
      activeTabId: 'other',
      tabs: [{ id: 'forme-direct', audible: true, idleMs: MEDIA_IDLE_MS + 60_000 }],
    });
    await hostLevel.host.pauseIdleMedia('forme-direct');
    assert.deepEqual(hostLevel.insertedByTab.get('forme-direct'), []);
    assert.deepEqual(hostLevel.scriptsByTab.get('forme-direct'), []);
    assert.equal(hostLevel.host.mediaFrozenTabs.size, 0);

    const recordLevel = buildSweepHost({
      projectId: NORMAL_PROJECT_ID,
      windowFocused: false,
      windowVisible: false,
      windowMinimized: false,
      activeTabId: 'other',
      tabs: [
        {
          id: 'tab-personal-partition',
          audible: true,
          idleMs: MEDIA_IDLE_MS + 60_000,
          partition: PERSONAL_OWNER_PARTITION,
        },
        {
          id: 'tab-personal-project',
          audible: true,
          idleMs: MEDIA_IDLE_MS + 60_000,
          tabProjectId: PERSONAL_OWNER_PROJECT_ID,
        },
      ],
    });
    await recordLevel.host.pauseIdleMedia('tab-personal-partition');
    await recordLevel.host.pauseIdleMedia('tab-personal-project');
    assert.deepEqual(recordLevel.insertedByTab.get('tab-personal-partition'), []);
    assert.deepEqual(recordLevel.scriptsByTab.get('tab-personal-partition'), []);
    assert.deepEqual(recordLevel.insertedByTab.get('tab-personal-project'), []);
    assert.deepEqual(recordLevel.scriptsByTab.get('tab-personal-project'), []);
    assert.equal(recordLevel.host.mediaFrozenTabs.size, 0);
  });

  it('Control 1: ordinary project window still freezes and pauses an audible tab when unfocused past MEDIA_IDLE_MS', async () => {
    const tabId = 'normal-audible';
    const { host, insertedByTab, scriptsByTab } = buildSweepHost({
      projectId: NORMAL_PROJECT_ID,
      windowFocused: false,
      windowVisible: true,
      windowMinimized: false,
      activeTabId: 'normal-other',
      tabs: [{ id: tabId, audible: true, idleMs: MEDIA_IDLE_MS + 60_000 }],
    });

    await host.sweepIdleMedia();

    assert.deepEqual(insertedByTab.get(tabId), [MEDIA_FREEZE_CSS]);
    assert.deepEqual(scriptsByTab.get(tabId), [MEDIA_PAUSE_SCRIPT]);
    assert.equal(host.mediaFrozenTabs.has(tabId), true);
  });

  it('Control 2: ordinary project window still freezes its active silent tab when minimized/unfocused past MEDIA_IDLE_MS', async () => {
    const tabId = 'normal-active-silent';
    const { host, insertedByTab, scriptsByTab } = buildSweepHost({
      projectId: NORMAL_PROJECT_ID,
      windowFocused: false,
      windowVisible: true,
      windowMinimized: true,
      activeTabId: tabId,
      tabs: [{ id: tabId, audible: false, idleMs: MEDIA_IDLE_MS + 60_000 }],
    });

    await host.sweepIdleMedia();

    assert.deepEqual(insertedByTab.get(tabId), [MEDIA_FREEZE_CSS]);
    assert.deepEqual(scriptsByTab.get(tabId), [MEDIA_PAUSE_SCRIPT]);
    assert.equal(host.mediaFrozenTabs.has(tabId), true);
  });
});
