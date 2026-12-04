/**
 * Project-window tab authority: saved tabs, workspace provenance and search.
 *
 * These tests drive the REAL NativeTabHost and the REAL TerminalManager. Only the
 * OS/browser boundaries are stubbed: the Electron module (BrowserWindow, dialogs),
 * the two credential/session vaults, and the PTY spawn step when a route is being
 * checked for the arguments it passes. No logic under test is replaced.
 *
 * Coverage:
 *   1. Legacy saved-tabs migration: runs once, is a file-level transaction (an
 *      interrupted write retains the source), converges on retry without
 *      duplicating tabs, and puts unresolved records on Unassigned.
 *   2. Owner-keyed persistence: one window's save never overwrites another
 *      project's record, including when a project is reopened.
 *   3. Search inventory: stable strip order for an empty query, project/owner
 *      labels, automation surfaces excluded.
 *   4. Search activation: exact-id + owner revalidation, no index substitution, no
 *      fallback, no attachment change.
 *   5. Terminal provenance: a window's terminals resolve to its own verified workspace and
 *      owner key, a popout keeps its bound session, and the process-wide last directory is
 *      never inherited.
 *   6. Workspace scoping: the sidebar projection, session events and output are filtered to
 *      the window's own owner key, a record written before ownership keeps the capsule rule
 *      it was created under, an unattributable session is refused rather than passed through,
 *      and a seam that cannot scope yields an empty projection instead of the unscoped one.
 *   7. Persist no-op skip: an unchanged projection never re-reads or rewrites
 *      saved-tabs.json, while a changed projection or a missing file still does.
 *   8. Terminal activity envelopes: non-displaying surfaces receive a bounded
 *      data tail, never the full batch payload.
 */
import { describe, it, before, after, afterEach, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ownerKey, type WindowOwner } from '../../src/main/browser/project-window-shell';
import { SIDEBAR_CHANNELS, TOOLBAR_CHANNELS } from '../../src/shared/contracts';
import { CapabilityError } from '../../src/shared/control-plane-contracts';
import type { ShellDouble } from '../support/project-window-shell-double';
// Type-only: erased at compile time, so it loads nothing before the Electron fault is installed.
import type { TabHostCloseAdmission } from '../../src/main/browser/native-tab-host';
import type { ChromeRouteHarness } from '../support/chrome-route-harness';

// Every persistence path in this file points at a scratch directory, so a test can
// never touch the developer's real saved-tabs.json or terminal session file.
const SCRATCH_DIR = path.join(process.cwd(), 'node_modules', '.cache', 'tsc-wsg', 'tmp-project-window-persistence');
fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
fs.mkdirSync(SCRATCH_DIR, { recursive: true });
process.env.ANTIFAN_CONFIG_DIR = path.join(SCRATCH_DIR, 'config');
process.env.ANTIFAN_DATA_ROOT = SCRATCH_DIR;
// The saved-tabs path prefers ANTIFAN_USER_DATA(_DIR) over app.getPath; the test
// pipeline pins both to one lane-wide profile, which would route this suite's
// writes past its mocked userData into a file every parallel suite shares.
delete process.env.ANTIFAN_USER_DATA;
delete process.env.ANTIFAN_USER_DATA_DIR;

after(() => {
  try {
    fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
  } catch {}
});

const UNASSIGNED = ownerKey({ kind: 'unassigned' });
const PROJECT_A: WindowOwner = { kind: 'project', projectId: 'proj-a' };
const PROJECT_B: WindowOwner = { kind: 'project', projectId: 'proj-b' };

let userDataDir = path.join(SCRATCH_DIR, 'userdata-default');

/** A per-test userData directory, so each test owns exactly one saved-tabs.json. */
function freshUserData(name: string): string {
  const dir = path.join(SCRATCH_DIR, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  userDataDir = dir;
  return dir;
}

function freshWorkspace(name: string): string {
  const dir = path.join(SCRATCH_DIR, `ws-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------------------
// Electron / vault boundaries
// ---------------------------------------------------------------------------

interface FakeWebContents {
  sent: Array<{ channel: string; args: unknown[] }>;
  mainFrame: { url: string };
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
}

function makeWebContents(): FakeWebContents {
  const wc: FakeWebContents = {
    sent: [],
    // safeSendWebContents refuses a webContents without a main frame.
    mainFrame: { url: 'file:///E:/Work/apps/AntiFan/src/renderer/sidebar.html' },
    isDestroyed: () => false,
    send(channel: string, ...args: unknown[]) {
      wc.sent.push({ channel, args });
    },
  };
  return wc;
}

/** Which window a webContents belongs to, for BrowserWindow.fromWebContents. */
const webContentsWindowIds = new WeakMap<object, number>();

function makeWindowForWebContents(id: number): { webContents: FakeWebContents; window: { id: number } } {
  const webContents = makeWebContents();
  const window = { id };
  webContentsWindowIds.set(webContents as unknown as object, id);
  return { webContents, window };
}

const fakeElectron: Record<string, unknown> = {
  app: {
    getPath: () => userDataDir,
    getName: () => 'AntiFan',
    getVersion: () => '0.0.0-test',
    isPackaged: false,
    on: () => {},
    whenReady: () => Promise.resolve(),
    quit: () => {},
    commandLine: { appendSwitch: () => {} },
  },
  BrowserWindow: Object.assign(function BrowserWindow() {}, {
    fromWebContents: (sender: unknown) => {
      const id = sender && typeof sender === 'object' ? webContentsWindowIds.get(sender) : undefined;
      return id === undefined ? null : { id };
    },
    fromId: () => null,
    getFocusedWindow: () => null,
    getAllWindows: () => [],
  }),
  WebContentsView: function WebContentsView() {},
  Menu: { buildFromTemplate: () => ({ popup: () => {} }), setApplicationMenu: () => {} },
  MenuItem: function MenuItem() {},
  clipboard: { writeText: () => {}, readText: () => '' },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  shell: { openExternal: () => Promise.resolve(), showItemInFolder: () => {} },
  dialog: { showMessageBox: () => Promise.resolve({ response: 0 }), showOpenDialog: () => Promise.resolve({ canceled: true }) },
  net: {},
  session: { fromPartition: () => ({}) },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.from(''),
    decryptString: () => '',
  },
};

const fakeSessionVaultModule = {
  LocalSessionVault: { getInstance: () => ({ registerIpcHandlers: () => {} }) },
  isTrustedSessionVaultSender: () => true,
};

const fakeCredentialVaultModule = {
  LocalCredentialVault: {
    DEFAULT_VAULT_FILENAME: 'credentials.vault',
    getInstance: () => ({ registerIpcHandlers: () => {} }),
  },
  resolveSenderFrameOrigin: () => null,
};

type ModuleLoad = (this: unknown, request: string, parent: unknown, isMain: boolean) => unknown;
// Reason: node's module loader is untyped here; this is the boundary the harness
// owns, and the replacement keeps the original loader for every other request.
const NodeModule = require('node:module') as { _load: ModuleLoad };
const originalModuleLoad = NodeModule._load;
NodeModule._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  if (request.endsWith('local-session-vault')) return fakeSessionVaultModule;
  if (request.endsWith('local-credential-vault')) return fakeCredentialVaultModule;
  return originalModuleLoad.call(this, request, parent, isMain);
};

// The host module is required after this point on purpose. `import * as fs` compiles
// to an interop copy whose member descriptors are captured at load time, so a fault
// has to be installed on the real module BEFORE the host is loaded to be visible to
// it. The controller below is inert until a test arms `armedRenameFault`.
let armedRenameFault: Error | null = null;
const realFs = require('node:fs') as { renameSync: typeof fs.renameSync };
const untouchedRenameSync = realFs.renameSync;
realFs.renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
  if (armedRenameFault) throw armedRenameFault;
  return untouchedRenameSync(...args);
}) as typeof fs.renameSync;

const { NativeTabHost, SAVED_TABS_SCHEMA_VERSION, collectTabSearchInventory, activateTabSearchResult } =
  require('../../src/main/browser/native-tab-host') as typeof import('../../src/main/browser/native-tab-host');
const { createShellDouble } = require('../support/project-window-shell-double') as typeof import('../support/project-window-shell-double');
const { createChromeRouteHarness } = require('../support/chrome-route-harness') as typeof import('../support/chrome-route-harness');

type AnyRecord = Record<string, any>;

// ---------------------------------------------------------------------------
// Host harness
// ---------------------------------------------------------------------------

function addTab(host: AnyRecord, id: string, state: AnyRecord = {}): void {
  host.tabs.set(id, {
    state: {
      id,
      url: `https://example.test/${id}`,
      title: id,
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1,
      ...state,
    },
    view: { webContents: makeWebContents() },
  });
  host.tabOrder.push(id);
}

interface HostOptions {
  owner?: WindowOwner;
  tabs?: Array<[string, AnyRecord?]>;
  activeTabId?: string;
  /** Installs the terminal event subscriptions the sidebar projections rely on. */
  withTerminalSubscriptions?: boolean;
}

/**
 * A host instance with its real methods. The constructor is bypassed because it
 * builds a real BrowserWindow; the fields the exercised members read are seeded
 * here, exactly as the other host harnesses in this lane do.
 */
function createHost(options: HostOptions = {}): AnyRecord {
  const host = Object.create(NativeTabHost.prototype) as AnyRecord;
  host.broadcastState = () => {};
  host.updateLayout = () => {};
  host.schedulePersist = () => {};
  host.isDisposed = false;
  host.isPersistingTabs = false;
  host.hasPendingPersist = false;
  host.persistTimer = null;
  host.tabs = new Map<string, AnyRecord>();
  host.tabOrder = [];
  host.activeTabId = '';
  host.automationTabId = null;
  host.terminalAgentAffinity = new Map<string, AnyRecord>();
  host.sessionTabPools = new Map<string, AnyRecord>();
  host.closedTabAnchors = new Map<string, AnyRecord>();
  host.tabByWebContents = new WeakMap<object, string>();
  host.terminalWindows = new Map<number, AnyRecord>();
  host.terminalWindowMeta = new Map<number, { sessionId?: string; isPopout?: boolean }>();
  host.windowSelectedSession = new Map<number, string>();
  host.terminalDataBatches = new Map<string, AnyRecord>();
  host.terminalDisplayedSessions = new Map<string, Set<string>>();
  host.hibernatingTabIds = new Set<string>();
  host.agentInputInFlight = 0;
  host.lastUserInputAtMs = 0;
  host.terminalDataFlushTimer = null;
  host.lastPersistedProjection = undefined;
  host.lastPersistedFileMtimeMs = undefined;
  host.lastPersistedFileSize = undefined;
  // Field initializers do not run on a prototype-built double; withTerminalSubscriptions
  // pushes each seam listener's release here, and afterEach resets the router + manager.
  host.terminalSubscriptionReleases = [];
  host.terminalFanoutMessages = 0;
  host.bookmarks = [];
  host.mutedSites = new Set<string>();
  host.terminalTabLayout = 'horizontal';
  host.terminalSidebarWidth = 220;
  host.terminalCollapsedCategories = [];
  host.terminalCategories = [];
  host.terminalCategoryColors = {};
  host.terminalStarredCategories = [];
  host.terminalProjectOrder = [];
  host.touchedSharedTerminalPrefs = new Set<string>();
  host.previewWatcherPool = { retain: () => () => {} };
  host.tabPreviewUnsubscribers = new Map<string, () => void>();
  host.capsuleManager = {
    list: () => [],
    getActive: () => null,
    create: () => ({ id: 'capsule-created', name: 'Created', workspacePath: process.cwd() }),
    switchTo: () => {},
  };

  const shell = createShellDouble({ isSidebarOpen: false, sidebarWidth: 380 });
  shell.sidebarView = null;
  if (options.owner) {
    // Reason: the shell double carries the presentation members the host reads; the
    // owner is the one identity field this suite has to supply per host.
    (shell as unknown as { owner: WindowOwner }).owner = options.owner;
  }
  host.shell = shell as unknown as ShellDouble;
  host.windowWorkspaceAffiliation = null;

  for (const [id, state] of options.tabs ?? []) addTab(host, id, state);
  if (options.activeTabId) host.activeTabId = options.activeTabId;
  if (options.withTerminalSubscriptions) host.setupTerminalSubscriptions();
  return host;
}

/**
 * Reason: the harness builds hosts without the constructor (recorded above), so a
 * host has to be re-asserted as NativeTabHost when it crosses the public API.
 */
function asHost(host: AnyRecord): InstanceType<typeof NativeTabHost> {
  return host as unknown as InstanceType<typeof NativeTabHost>;
}

/** One recorded frame's payload, asserted to exist. */
function framePayload(sent: Array<{ channel: string; args: unknown[] }>, channel: string): unknown {
  const frame = sent.find((message) => message.channel === channel);
  assert.ok(frame, `expected a ${channel} frame`);
  return frame.args[0];
}

/** A sidebar view double that records what the host sends it. */
function attachSidebar(host: AnyRecord): FakeWebContents {
  const webContents = makeWebContents();
  host.shell.isSidebarOpen = true;
  host.shell.sidebarView = { webContents, setBounds: () => {} };
  return webContents;
}

function savedTabsPath(): string {
  return path.join(userDataDir, 'saved-tabs.json');
}

function readSavedTabsFile(): AnyRecord {
  return JSON.parse(fs.readFileSync(savedTabsPath(), 'utf8')) as AnyRecord;
}

function writeLegacySavedTabs(document: AnyRecord): void {
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(savedTabsPath(), JSON.stringify(document, null, 2), 'utf8');
}

beforeEach(() => {
  userDataDir = path.join(SCRATCH_DIR, 'userdata-default');
});

// ---------------------------------------------------------------------------
// 1. Legacy migration
// ---------------------------------------------------------------------------

/** The flat-to-owner-keyed step stops at version 2; the project-window step that follows it runs at boot. */
const OWNER_KEYED_VERSION = 2;

describe('saved tabs: legacy migration', () => {
  it('migrates the flat document once and leaves it versioned', () => {
    freshUserData('legacy-once');
    writeLegacySavedTabs({
      activeTabId: 't1',
      tabs: [
        { id: 't1', url: 'https://legacy.test/one', title: 'One' },
        { id: 't2', url: 'https://legacy.test/two', title: 'Two' },
      ],
      sidebarWidth: 420,
    });

    const host = createHost();
    const document = host.loadSavedTabsDocument();

    assert.equal(document.version, OWNER_KEYED_VERSION);
    // A flat file carries no verified affiliation, so its records are Unassigned.
    assert.deepEqual(Object.keys(document.owners), [UNASSIGNED]);
    assert.equal(document.owners[UNASSIGNED].tabs.length, 2);
    assert.equal(document.owners[UNASSIGNED].activeTabId, 't1');

    const onDisk = readSavedTabsFile();
    assert.equal(onDisk.version, OWNER_KEYED_VERSION);
    assert.equal('tabs' in onDisk, false, 'flat tab list must not survive the migration');
    assert.equal('activeTabId' in onDisk, false);
    assert.equal(onDisk.sidebarWidth, 420, 'shared preferences are preserved');

    // A second run is a no-op, so a boot that migrates twice cannot duplicate tabs.
    assert.deepEqual(host.migrateLegacySavedTabsFile(), { migrated: false, reason: 'already-versioned' });
    const again = host.loadSavedTabsDocument();
    assert.equal(again.owners[UNASSIGNED].tabs.length, 2);
    assert.equal(readSavedTabsFile().owners[UNASSIGNED].tabs.length, 2);
  });

  it('retains the legacy source when the write is interrupted and does not duplicate on retry', () => {
    freshUserData('legacy-interrupted');
    writeLegacySavedTabs({
      activeTabId: 't2',
      tabs: [
        { id: 't1', url: 'https://legacy.test/one', title: 'One' },
        { id: 't2', url: 'https://legacy.test/two', title: 'Two' },
        { id: 't3', url: 'https://legacy.test/three', title: 'Three' },
      ],
    });
    const sourceBytes = fs.readFileSync(savedTabsPath(), 'utf8');

    const host = createHost();
    // The interruption has to happen inside the real write, so that the temp-file
    // cleanup and the retained source are both exercised. Only the OS rename step
    // fails, exactly as it would on a full or interrupted volume.
    armedRenameFault = new Error('EIO: interrupted');
    try {
      const interrupted = host.migrateLegacySavedTabsFile();
      assert.equal(interrupted.migrated, false);
      assert.match(String(interrupted.reason), /^write-failed: EIO: interrupted$/);
      assert.equal(fs.readFileSync(savedTabsPath(), 'utf8'), sourceBytes, 'legacy source retained byte-for-byte');
      assert.deepEqual(
        fs.readdirSync(userDataDir).filter((name) => name.includes('.tmp.')),
        [],
        'an interrupted write leaves no temp file behind',
      );

      // The user still sees their tabs this launch, even though the rewrite failed —
      // and that read must not migrate the file behind the failure either.
      const inMemory = host.loadSavedTabsDocument();
      assert.equal(inMemory.owners[UNASSIGNED].tabs.length, 3);
      assert.equal(fs.readFileSync(savedTabsPath(), 'utf8'), sourceBytes);
      assert.deepEqual(
        fs.readdirSync(userDataDir).filter((name) => name.includes('.tmp.')),
        [],
        'a failed migration write leaves no temp file behind',
      );
    } finally {
      armedRenameFault = null;
    }

    // Retry converges: one migration, one record, no duplicated tabs.
    assert.deepEqual(host.migrateLegacySavedTabsFile(), { migrated: true });
    const migrated = readSavedTabsFile();
    assert.equal(migrated.version, OWNER_KEYED_VERSION);
    assert.deepEqual(Object.keys(migrated.owners), [UNASSIGNED]);
    assert.deepEqual(migrated.owners[UNASSIGNED].tabs.map((tab: AnyRecord) => tab.id), ['t1', 't2', 't3']);
    assert.deepEqual(host.migrateLegacySavedTabsFile(), { migrated: false, reason: 'already-versioned' });
  });

  it('keeps already-versioned owner records and only adds Unassigned for the flat leftovers', () => {
    freshUserData('legacy-with-owners');
    writeLegacySavedTabs({
      version: 2,
      owners: {
        [ownerKey(PROJECT_A)]: {
          tabs: [{ id: 'p1', url: 'https://project.test/one', title: 'Project one' }],
          activeTabId: 'p1',
          updatedAt: 1,
        },
      },
      tabs: [{ id: 'legacy1', url: 'https://legacy.test/one', title: 'Legacy one' }],
      activeTabId: 'legacy1',
    });

    const host = createHost();
    const document = host.loadSavedTabsDocument();

    assert.deepEqual(Object.keys(document.owners).sort(), [ownerKey(PROJECT_A), UNASSIGNED].sort());
    assert.deepEqual(document.owners[ownerKey(PROJECT_A)].tabs.map((tab: AnyRecord) => tab.id), ['p1']);
    assert.deepEqual(document.owners[UNASSIGNED].tabs.map((tab: AnyRecord) => tab.id), ['legacy1']);
    // The project record keeps its own active tab; the unresolved one gets its own.
    assert.equal(document.owners[ownerKey(PROJECT_A)].activeTabId, 'p1');
    assert.equal(document.owners[UNASSIGNED].activeTabId, 'legacy1');
  });
});

// ---------------------------------------------------------------------------
// 2. Per-owner persistence
// ---------------------------------------------------------------------------

describe('saved tabs: one record per owner', () => {
  it('closing and reopening one project never overwrites another project record', () => {
    freshUserData('owner-isolation');
    const hostA = createHost({ owner: PROJECT_A, tabs: [['tab-a', {}]], activeTabId: 'tab-a' });
    hostA.persistSync();

    const afterA = readSavedTabsFile();
    assert.deepEqual(Object.keys(afterA.owners), [ownerKey(PROJECT_A)]);
    assert.deepEqual(afterA.owners[ownerKey(PROJECT_A)].tabs.map((tab: AnyRecord) => tab.id), ['tab-a']);
    assert.equal(afterA.owners[ownerKey(PROJECT_A)].activeTabId, 'tab-a');

    const hostB = createHost({ owner: PROJECT_B, tabs: [['tab-b', {}]], activeTabId: 'tab-b' });
    hostB.persistSync();

    const afterB = readSavedTabsFile();
    assert.deepEqual(Object.keys(afterB.owners).sort(), [ownerKey(PROJECT_A), ownerKey(PROJECT_B)].sort());
    assert.deepEqual(afterB.owners[ownerKey(PROJECT_A)].tabs.map((tab: AnyRecord) => tab.id), ['tab-a']);
    assert.deepEqual(afterB.owners[ownerKey(PROJECT_B)].tabs.map((tab: AnyRecord) => tab.id), ['tab-b']);

    // Project A closes and reopens with a different strip: B's record is untouched.
    const hostAReopened = createHost({ owner: PROJECT_A, tabs: [['tab-a2', {}]], activeTabId: 'tab-a2' });
    hostAReopened.persistSync();

    const afterReopen = readSavedTabsFile();
    assert.deepEqual(afterReopen.owners[ownerKey(PROJECT_A)].tabs.map((tab: AnyRecord) => tab.id), ['tab-a2']);
    assert.equal(afterReopen.owners[ownerKey(PROJECT_A)].activeTabId, 'tab-a2');
    assert.deepEqual(
      afterReopen.owners[ownerKey(PROJECT_B)],
      afterB.owners[ownerKey(PROJECT_B)],
      'another project record must survive verbatim',
    );
  });

  it('keeps the Unassigned window separate from project records', () => {
    freshUserData('owner-unassigned');
    const projectHost = createHost({ owner: PROJECT_A, tabs: [['tab-a', {}]], activeTabId: 'tab-a' });
    projectHost.persistSync();

    const unassignedHost = createHost({ tabs: [['tab-u', {}]], activeTabId: 'tab-u' });
    unassignedHost.persistSync();

    const document = readSavedTabsFile();
    assert.deepEqual(Object.keys(document.owners).sort(), [ownerKey(PROJECT_A), UNASSIGNED].sort());
    assert.deepEqual(document.owners[UNASSIGNED].tabs.map((tab: AnyRecord) => tab.id), ['tab-u']);
    assert.deepEqual(document.owners[ownerKey(PROJECT_A)].tabs.map((tab: AnyRecord) => tab.id), ['tab-a']);
  });

  it('keeps each window\'s terminal layout and width in its own record; the manager opens as the sidebar', () => {
    freshUserData('owner-terminal-layout');
    // A pre-per-window document: one top-level layout/width written by whichever window saved last.
    fs.writeFileSync(savedTabsPath(), JSON.stringify({
      version: 2,
      owners: {},
      terminalTabLayout: 'horizontal',
      terminalSidebarWidth: 317,
    }), 'utf8');
    const legacy = readSavedTabsFile();

    const manager = createHost({ owner: { kind: 'unassigned' } });
    manager.terminalTabLayout = 'sidebar';
    manager.restoreWindowTerminalLayout(legacy);
    assert.equal(manager.terminalTabLayout, 'sidebar', 'a legacy layout from another window must not close the manager\'s sidebar');
    assert.equal(manager.terminalSidebarWidth, 317, 'the legacy width is the one the user dragged');

    const projectWindow = createHost({ owner: PROJECT_A });
    projectWindow.restoreWindowTerminalLayout(legacy);
    assert.equal(projectWindow.terminalTabLayout, 'horizontal');
    assert.equal(projectWindow.terminalSidebarWidth, 317);

    // The user resizes the manager's column; the project window, untouched, saves after it.
    manager.applyTerminalTabPrefsFromUser({ layout: 'sidebar', sidebarWidth: 290 });
    manager.persistSync();
    projectWindow.persistSync();

    const saved = readSavedTabsFile();
    assert.equal(saved.terminalTabLayout, undefined, 'no window may impose its layout on the others');
    assert.equal(saved.terminalSidebarWidth, undefined);
    assert.equal(saved.owners[UNASSIGNED].terminalTabLayout, 'sidebar');
    assert.equal(saved.owners[UNASSIGNED].terminalSidebarWidth, 290);
    assert.equal(saved.owners[ownerKey(PROJECT_A)].terminalTabLayout, 'horizontal');

    const reopened = createHost({ owner: { kind: 'unassigned' } });
    reopened.restoreWindowTerminalLayout(saved);
    assert.equal(reopened.terminalTabLayout, 'sidebar');
    assert.equal(reopened.terminalSidebarWidth, 290, 'the manager reopens at the width the user left it');
  });

  it('a project window never writes the shared terminal prefs, even after changing them in its chrome', () => {
    freshUserData('owner-terminal-shared');
    const manager = createHost({ owner: { kind: 'unassigned' } });
    const projectWindow = createHost({ owner: PROJECT_A });

    // The project window's renderer echoes its whole (unchanged) set: nothing it holds is a change.
    projectWindow.applyTerminalTabPrefsFromUser({ projectOrder: [], collapsedCategories: [] });
    manager.applyTerminalTabPrefsFromUser({ projectOrder: ['proj-b', 'proj-a'], collapsedCategories: ['project:proj-b'] });
    manager.persistSync();
    projectWindow.persistSync();

    let saved = readSavedTabsFile();
    assert.deepEqual(saved.terminalProjectOrder, ['proj-b', 'proj-a'], 'the project window\'s boot-time copy clobbered the manager\'s order');
    assert.deepEqual(saved.terminalCollapsedCategories, ['project:proj-b']);

    // A change in the project window still leaves the document-level keys to the manager.
    projectWindow.applyTerminalTabPrefsFromUser({ projectOrder: ['proj-a'] });
    projectWindow.persistSync();
    saved = readSavedTabsFile();
    assert.deepEqual(saved.terminalProjectOrder, ['proj-b', 'proj-a']);
    assert.deepEqual(saved.terminalCollapsedCategories, ['project:proj-b']);
  });

  it('a project window persists the document-level preferences it changed and never clobbers a sibling\'s', () => {
    freshUserData('owner-shared-document-prefs');
    const windowA = createHost({ owner: PROJECT_A, tabs: [['tab-a', {}]], activeTabId: 'tab-a' });
    const windowB = createHost({ owner: PROJECT_B, tabs: [['tab-b', {}]], activeTabId: 'tab-b' });
    const manager = createHost({ owner: { kind: 'unassigned' } });
    // Every window starts from the same (empty) document, so each one's copy is a boot-time copy.
    for (const host of [windowA, windowB, manager]) host.restoreSharedDocumentPrefs(null);

    windowA.mutedSites.add('example.test');
    windowA.toggleBookmark('https://a.test/', 'A');
    windowA.shell.sidebarWidth = 420;
    windowA.persistSync();

    let saved = readSavedTabsFile();
    assert.deepEqual(saved.mutedSites, ['example.test'], 'a mute toggled in a project window must persist');
    assert.deepEqual(saved.bookmarks.map((b: AnyRecord) => b.url), ['https://a.test/']);
    assert.equal(saved.sidebarWidth, 420);

    // A sibling that changed none of those keys saves its own tabs: A's values survive.
    windowB.persistSync();
    manager.persistSync();
    saved = readSavedTabsFile();
    assert.deepEqual(saved.mutedSites, ['example.test'], 'a window that never touched the mute list overwrote it');
    assert.deepEqual(saved.bookmarks.map((b: AnyRecord) => b.url), ['https://a.test/']);
    assert.equal(saved.sidebarWidth, 420);
    assert.deepEqual(Object.keys(saved.owners).sort(), [ownerKey(PROJECT_A), ownerKey(PROJECT_B), UNASSIGNED].sort());

    // B changes only its bookmarks: that key becomes B's, the mute list stays A's.
    windowB.toggleBookmark('https://b.test/', 'B');
    windowB.persistSync();
    saved = readSavedTabsFile();
    assert.ok(saved.bookmarks.some((b: AnyRecord) => b.url === 'https://b.test/'));
    assert.deepEqual(saved.mutedSites, ['example.test']);

    // A saves again with nothing new: B's bookmarks are not rolled back to A's copy.
    windowA.persistSync();
    saved = readSavedTabsFile();
    assert.ok(saved.bookmarks.some((b: AnyRecord) => b.url === 'https://b.test/'), 'an unchanged key was written back over a sibling\'s newer value');

    // Unmuting in A is a change too: the key clears even though B still holds the old list.
    windowA.mutedSites.delete('example.test');
    windowA.persistSync();
    windowB.persistSync();
    assert.deepEqual(readSavedTabsFile().mutedSites, [], 'B\'s stale copy re-muted a site A cleared');
  });

  it('does not write an automation surface into the saved strip', () => {
    freshUserData('owner-agent-tabs');
    const host = createHost({
      owner: PROJECT_A,
      tabs: [['tab-a', {}], ['tab-agent', { ephemeral: true }]],
      activeTabId: 'tab-a',
    });
    host.persistSync();

    const record = readSavedTabsFile().owners[ownerKey(PROJECT_A)];
    assert.deepEqual(record.tabs.map((tab: AnyRecord) => tab.id), ['tab-a']);
  });

  it('skips all disk work when the projection is unchanged, still writes on change or missing file', () => {
    // The Terminal Manager host, not a project owner: it is the only window that writes
    // document-level prefs, which this test changes below.
    const host = createHost({ owner: { kind: 'unassigned' }, tabs: [['tab-a', {}]], activeTabId: 'tab-a' });

    let reads = 0;
    let writes = 0;
    const originalMergeRead = host.normalizeSavedTabsFileForMerge;
    const originalWrite = host.writeSavedTabsDocumentSync;
    host.normalizeSavedTabsFileForMerge = (...args: unknown[]) => {
      reads += 1;
      return originalMergeRead.apply(host, args as [string]);
    };
    host.writeSavedTabsDocumentSync = (...args: unknown[]) => {
      writes += 1;
      return originalWrite.apply(host, args as [string, AnyRecord]);
    };

    // First persist lands the projection.
    host.persistSync();
    assert.equal(writes, 1);
    const firstRecord = readSavedTabsFile().owners[UNASSIGNED];

    // Triggering persist again with identical projected state does no disk work:
    // no merge read, no document write, no rename — this is the broadcast-driven
    // path flushBroadcastState hits at up to ~2.5 Hz during tab activity.
    host.persistSync();
    host.persistSync();
    assert.equal(reads, 1, 'only the first persist reads; an unchanged projection must not re-read the file');
    assert.equal(writes, 1, 'an unchanged projection must not rewrite the file');
    assert.deepEqual(readSavedTabsFile().owners[UNASSIGNED], firstRecord);

    // A real state change still persists.
    host.mutedSites.add('example.test');
    host.persistSync();
    assert.equal(writes, 2, 'a changed projection must write');
    assert.ok((readSavedTabsFile().mutedSites || []).includes('example.test'));

    // Same projected state: quiet again.
    host.persistSync();
    assert.equal(writes, 2);

    // Crash-durability: the file vanished after our last write, so even an
    // identical projection has to be rewritten rather than left absent.
    fs.unlinkSync(savedTabsPath());
    host.persistSync();
    assert.equal(writes, 3, 'a missing saved-tabs.json must be rewritten');
    assert.ok(fs.existsSync(savedTabsPath()));

    // An external rewrite bumps mtime, so the window merges again instead of
    // trusting its cached projection stamp.
    const tampered = readSavedTabsFile();
    tampered.bookmarks = [{ url: 'https://other-window.test/', title: 'other window' }];
    fs.writeFileSync(savedTabsPath(), JSON.stringify(tampered, null, 2), 'utf8');
    host.persistSync();
    assert.equal(reads, 4, 'every landed persist merges exactly once');
    assert.equal(writes, 4);
  });

  it('an async persist never renames a stale merge over a record a synchronous writer landed meanwhile', async () => {
    // The byte write of persistTabsAsync runs off the main thread. A closing window's
    // disposal persistSync cannot enter the write chain, so it can land between the
    // async writer's merge read and its rename. Simulate exactly that gap: B's sync
    // write fires while A's fs.promises.writeFile is genuinely pending.
    freshUserData('async-vs-sync-race');
    const hostA = createHost({ owner: PROJECT_A, tabs: [['tab-a', {}]], activeTabId: 'tab-a' });
    const hostB = createHost({ owner: PROJECT_B, tabs: [['tab-b', {}]], activeTabId: 'tab-b' });

    let merges = 0;
    const originalMergeRead = hostA.normalizeSavedTabsFileForMerge;
    hostA.normalizeSavedTabsFileForMerge = (...args: unknown[]) => {
      merges += 1;
      return originalMergeRead.apply(hostA, args as [string]);
    };

    const originalWriteFile = fs.promises.writeFile;
    let interleaved = false;
    fs.promises.writeFile = (async (file: fs.PathLike | fs.promises.FileHandle, data: string | Uint8Array, options?: fs.WriteFileOptions) => {
      const isSavedTabsTemp = typeof file === 'string' && path.basename(file).startsWith('saved-tabs.json.tmp.');
      if (isSavedTabsTemp && !interleaved) {
        interleaved = true;
        // Hold the write pending on a deferred promise while hostB.persistSync() lands on disk
        const { promise, resolve } = Promise.withResolvers<void>();
        setImmediate(() => {
          hostB.persistSync();
          resolve();
        });
        await promise;
      }
      return originalWriteFile(file, data, options);
    }) as typeof fs.promises.writeFile;

    try {
      await hostA.persistTabsAsync();
    } finally {
      fs.promises.writeFile = originalWriteFile;
    }

    assert.equal(interleaved, true, 'fs.promises.writeFile was intercepted while genuinely pending (TA-03)');
    assert.equal(merges, 2, 'the stale projection is discarded and merged again against the newer document');
    const doc = readSavedTabsFile();
    assert.deepEqual(Object.keys(doc.owners).sort(), [ownerKey(PROJECT_A), ownerKey(PROJECT_B)].sort());
    assert.deepEqual(doc.owners[ownerKey(PROJECT_A)].tabs.map((tab: AnyRecord) => tab.id), ['tab-a']);
    assert.deepEqual(doc.owners[ownerKey(PROJECT_B)].tabs.map((tab: AnyRecord) => tab.id), ['tab-b'], "B's synchronous record survives A's in-flight async write");
    assert.deepEqual(
      fs.readdirSync(userDataDir).filter((name) => name !== 'saved-tabs.json'),
      [],
      'the discarded temp file is removed'
    );
  });

  it('retries renameSync on Windows EBUSY/EPERM with backoff before succeeding (TA-12a)', async () => {
    freshUserData('async-rename-ebusy');
    const hostA = createHost({ owner: PROJECT_A, tabs: [['tab-a', {}]], activeTabId: 'tab-a' });

    let renameAttempts = 0;
    const originalRenameSync = realFs.renameSync;
    realFs.renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
      const isSavedTabs = typeof newPath === 'string' && path.basename(newPath) === 'saved-tabs.json';
      if (isSavedTabs && renameAttempts < 2) {
        renameAttempts += 1;
        const err = Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
        throw err;
      }
      if (isSavedTabs) {
        renameAttempts += 1;
      }
      return originalRenameSync(oldPath, newPath);
    }) as typeof fs.renameSync;

    try {
      await hostA.persistTabsAsync();
    } finally {
      realFs.renameSync = originalRenameSync;
    }

    assert.equal(renameAttempts, 3, 'renameSync was retried twice upon EBUSY and succeeded on the 3rd attempt');
    const doc = readSavedTabsFile();
    assert.deepEqual(doc.owners[ownerKey(PROJECT_A)].tabs.map((tab: AnyRecord) => tab.id), ['tab-a']);
    assert.deepEqual(
      fs.readdirSync(userDataDir).filter((name) => name !== 'saved-tabs.json'),
      [],
      'the temp file was successfully renamed'
    );
  });

  it('survives fs.promises.rm rejection during version conflict and completes re-merge (TA-12b)', async () => {
    freshUserData('async-rm-reject');
    const hostA = createHost({ owner: PROJECT_A, tabs: [['tab-a', {}]], activeTabId: 'tab-a' });
    const hostB = createHost({ owner: PROJECT_B, tabs: [['tab-b', {}]], activeTabId: 'tab-b' });

    let merges = 0;
    const originalMergeRead = hostA.normalizeSavedTabsFileForMerge;
    hostA.normalizeSavedTabsFileForMerge = (...args: unknown[]) => {
      merges += 1;
      const existing = originalMergeRead.apply(hostA, args as [string]);
      if (merges === 1) hostB.persistSync();
      return existing;
    };

    const originalRm = fs.promises.rm;
    let rmAttempted = false;
    fs.promises.rm = (async (targetPath: fs.PathLike, options?: fs.RmOptions) => {
      const isSavedTabsTemp = typeof targetPath === 'string' && path.basename(targetPath).startsWith('saved-tabs.json.tmp.');
      if (isSavedTabsTemp && !rmAttempted) {
        rmAttempted = true;
        const err = Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' });
        throw err;
      }
      return originalRm(targetPath, options);
    }) as typeof fs.promises.rm;

    try {
      await hostA.persistTabsAsync();
    } finally {
      fs.promises.rm = originalRm;
    }

    assert.equal(rmAttempted, true, 'fs.promises.rm was called during version conflict');
    assert.equal(merges, 2, 'hostA re-merged despite fs.promises.rm rejection');
    const doc = readSavedTabsFile();
    assert.deepEqual(Object.keys(doc.owners).sort(), [ownerKey(PROJECT_A), ownerKey(PROJECT_B)].sort());
    assert.deepEqual(doc.owners[ownerKey(PROJECT_A)].tabs.map((tab: AnyRecord) => tab.id), ['tab-a']);
    assert.deepEqual(doc.owners[ownerKey(PROJECT_B)].tabs.map((tab: AnyRecord) => tab.id), ['tab-b']);
  });

  it('terminates persist loop within max iterations under perpetual version conflicts (TA-12c)', async () => {
    freshUserData('async-bounded-loop');
    const hostA = createHost({ owner: PROJECT_A, tabs: [['tab-a', {}]], activeTabId: 'tab-a' });
    const hostB = createHost({ owner: PROJECT_B, tabs: [['tab-b', {}]], activeTabId: 'tab-b' });

    let merges = 0;
    const originalMergeRead = hostA.normalizeSavedTabsFileForMerge;
    hostA.normalizeSavedTabsFileForMerge = (...args: unknown[]) => {
      merges += 1;
      // Land a genuinely new hostB record on every merge: persistSync skips an
      // unchanged projection, so the record must differ each time for the write
      // version to move and hostA's attempt to be discarded.
      addTab(hostB, `tab-b-${merges}`);
      hostB.persistSync();
      return originalMergeRead.apply(hostA, args as [string]);
    };

    await hostA.persistTabsAsync();

    assert.equal(merges, 5, 'the re-merge loop terminated after exactly 5 attempts');
    assert.equal(hostA.hasPendingPersist, true, 'hasPendingPersist remains true to allow a future trigger to retry');
    assert.equal(hostA.isPersistingTabs, false, 'isPersistingTabs flag is reset to allow next invocation');
  });
});

// ---------------------------------------------------------------------------
// 3. Search inventory
// ---------------------------------------------------------------------------

describe('tab capability: only project windows host browser tabs', () => {
  it('reports a project window as a tab host and the Terminal Manager as none', () => {
    assert.equal(createHost({ owner: PROJECT_A }).canHostTabs(), true);
    assert.equal(createHost({ owner: { kind: 'unassigned' } }).canHostTabs(), false);
  });

  it('createTab on the Terminal Manager refuses with a typed error and mints no tab', () => {
    const manager = createHost({ owner: { kind: 'unassigned' } });

    for (const url of ['https://example.test/', 'C:\\Work\\notes\\preview.html', undefined]) {
      assert.throws(
        () => manager.createTab(url),
        (err: unknown) => err instanceof CapabilityError
          && err.code === 'TARGET_REQUIRED'
          && err.details?.ownerKey === 'unassigned'
          && typeof err.details?.recovery === 'string',
        `a tab minted for ${String(url)} would be an invisible view in a window with no page area`,
      );
    }
    assert.equal(manager.tabs.size, 0);
    assert.deepEqual(manager.tabOrder, []);
  });
});

describe('search inventory', () => {
  it('lists user-visible tabs in strip order with owner and path labels', () => {
    freshUserData('inventory');
    const workspaceA = freshWorkspace('inventory-a');
    const hostA = createHost({ owner: PROJECT_A, tabs: [['a1'], ['a2']], activeTabId: 'a2' });
    assert.equal(hostA.setWindowWorkspaceAffiliation({ workspacePath: workspaceA, capsuleId: 'capsule-a' }), true);
    const hostB = createHost({ owner: PROJECT_B, tabs: [['b1']], activeTabId: 'b1' });
    const unassigned = createHost({ tabs: [['u1']], activeTabId: 'u1' });

    const rows = collectTabSearchInventory([asHost(hostA), asHost(hostB), asHost(unassigned)], '');

    assert.deepEqual(rows.map((row) => row.tabId), ['a1', 'a2', 'b1', 'u1']);
    assert.deepEqual(rows.map((row) => row.order), [0, 1, 0, 0]);
    assert.deepEqual(rows.map((row) => row.ownerKey), [
      ownerKey(PROJECT_A), ownerKey(PROJECT_A), ownerKey(PROJECT_B), UNASSIGNED,
    ]);
    assert.deepEqual(rows.map((row) => row.ownerLabel), ['proj-a', 'proj-a', 'proj-b', 'Unassigned']);
    assert.equal(rows[0]?.projectPath, path.normalize(workspaceA));
    assert.equal(rows[3]?.projectPath, undefined, 'an unaffiliated window carries no project path');
    assert.deepEqual(rows.map((row) => row.active), [false, true, true, true]);
  });

  it('answers an empty query identically on repeat and independently of the active tab', () => {
    freshUserData('inventory-stability');
    const host = createHost({ owner: PROJECT_A, tabs: [['a1'], ['a2'], ['a3']], activeTabId: 'a1' });

    const first = collectTabSearchInventory([asHost(host)], '');
    const second = collectTabSearchInventory([asHost(host)], '');

    assert.deepEqual(second, first, 'an empty query is a stable listing, not a search ranking');
    host.activeTabId = 'a3';
    const afterActivation = collectTabSearchInventory([asHost(host)], '');
    assert.deepEqual(afterActivation.map((row) => row.tabId), first.map((row) => row.tabId));
    assert.deepEqual(afterActivation.map((row) => row.active), [false, false, true]);
  });

  it('excludes ephemeral automation tabs from the listing', () => {
    freshUserData('inventory-exclusion');
    const host = createHost({
      owner: PROJECT_A,
      tabs: [['visible'], ['agent', { ephemeral: true }]],
      activeTabId: 'agent',
    });

    const rows = collectTabSearchInventory([asHost(host)], '');
    assert.deepEqual(rows.map((row) => row.tabId), ['visible']);
    assert.equal(rows[0]?.active, false, 'an automation tab can never be reported as the user-visible active tab');
  });

  it('filters a non-empty query by title or url, case-insensitively', () => {
    freshUserData('inventory-filter');
    const host = createHost({
      owner: PROJECT_A,
      tabs: [
        ['a1', { title: 'Haravan Theme', url: 'https://example.test/a1' }],
        ['a2', { title: 'Shopify', url: 'https://haravan.test/product' }],
        ['a3', { title: 'Other', url: 'https://example.test/other' }],
      ],
    });

    assert.deepEqual(collectTabSearchInventory([asHost(host)], 'HARAVAN').map((row) => row.tabId), ['a1', 'a2']);
    assert.deepEqual(collectTabSearchInventory([asHost(host)], 'haravan.test').map((row) => row.tabId), ['a2']);
    assert.deepEqual(collectTabSearchInventory([asHost(host)], 'nothing-matches').map((row) => row.tabId), []);
  });
});

// ---------------------------------------------------------------------------
// 4. Search activation
// ---------------------------------------------------------------------------

describe('search activation', () => {
  function hostWithSwitchRecorder(tabs: Array<[string, AnyRecord?]>, owner?: WindowOwner): { host: AnyRecord; switched: string[] } {
    const host = createHost({ owner, tabs, activeTabId: tabs[0]?.[0] });
    const switched: string[] = [];
    host.switchTab = (tabId: string) => {
      switched.push(tabId);
      host.activeTabId = tabId;
    };
    return { host, switched };
  }

  it('activates the exact tab when the identity and owner still match', () => {
    freshUserData('activation-ok');
    const { host, switched } = hostWithSwitchRecorder([['tab-1'], ['tab-2']], PROJECT_A);

    const result = activateTabSearchResult([asHost(host)], { tabId: 'tab-2', expectedOwnerKey: ownerKey(PROJECT_A) });

    assert.deepEqual(result, { ok: true, tabId: 'tab-2', ownerKey: ownerKey(PROJECT_A), ownerLabel: 'proj-a' });
    assert.deepEqual(switched, ['tab-2'], 'selection happens inside the validated step, with no interleaved await');
    assert.equal(host.activeTabId, 'tab-2');
  });

  it('refuses a stale result without substituting another tab or touching attachments', () => {
    freshUserData('activation-stale');
    const { host, switched } = hostWithSwitchRecorder([['tab-1'], ['tab-2']], PROJECT_A);
    host.automationTabId = 'tab-2';
    const attachmentsBefore = host.automationTabId;

    const result = activateTabSearchResult([asHost(host)], { tabId: 'tab-closed', expectedOwnerKey: ownerKey(PROJECT_A) });

    assert.deepEqual(result, { ok: false, tabId: 'tab-closed', reason: 'TAB_UNAVAILABLE' });
    assert.deepEqual(switched, [], 'a refused activation never selects a neighbouring tab');
    assert.equal(host.activeTabId, 'tab-1', 'the window keeps its own selection');
    assert.equal(host.automationTabId, attachmentsBefore, 'activation never rotates agent authority');
  });

  it('refuses a result whose window now carries a different owner', () => {
    freshUserData('activation-owner-changed');
    const { host, switched } = hostWithSwitchRecorder([['tab-1']], PROJECT_A);

    const result = activateTabSearchResult([asHost(host)], { tabId: 'tab-1', expectedOwnerKey: ownerKey(PROJECT_B) });

    assert.deepEqual(result, { ok: false, tabId: 'tab-1', reason: 'OWNER_CHANGED' });
    assert.deepEqual(switched, []);
  });

  it('never resolves by index and refuses a tab that is now an automation surface', () => {
    freshUserData('activation-index');
    const { host, switched } = hostWithSwitchRecorder([['tab-1'], ['tab-2']], PROJECT_A);
    host.tabs.set('tab-2', { ...host.tabs.get('tab-2'), state: { ...host.tabs.get('tab-2').state, ephemeral: true } });

    const unavailable = activateTabSearchResult([asHost(host)], { tabId: 'tab-2', expectedOwnerKey: ownerKey(PROJECT_A) });
    assert.deepEqual(unavailable, { ok: false, tabId: 'tab-2', reason: 'TAB_UNAVAILABLE' });

    // An integer-like id must not be read as a position in the strip.
    const byIndex = activateTabSearchResult([asHost(host)], { tabId: '0', expectedOwnerKey: ownerKey(PROJECT_A) });
    assert.deepEqual(byIndex, { ok: false, tabId: '0', reason: 'TAB_UNAVAILABLE' });
    assert.deepEqual(switched, []);
  });

  it('finds the owner by exact id across live windows and refuses an unknown window', () => {
    freshUserData('activation-multi');
    const { host: hostA } = hostWithSwitchRecorder([['a1']], PROJECT_A);
    const { host: hostB, switched: switchedB } = hostWithSwitchRecorder([['b1']], PROJECT_B);

    const result = activateTabSearchResult([asHost(hostA), asHost(hostB)], { tabId: 'b1', expectedOwnerKey: ownerKey(PROJECT_B) });
    assert.equal(result.ok, true);
    assert.deepEqual(switchedB, ['b1']);

    const missing = activateTabSearchResult([asHost(hostA), asHost(hostB)], { tabId: '', expectedOwnerKey: ownerKey(PROJECT_B) });
    assert.deepEqual(missing, { ok: false, tabId: '', reason: 'TAB_UNAVAILABLE' });
  });
});

// ---------------------------------------------------------------------------
// 5. Terminal provenance
// ---------------------------------------------------------------------------


describe('project window identity', () => {
  it('paints the shell owner on initial state and on every state broadcast', async () => {
    const host = createHost({ owner: PROJECT_A, tabs: [['a1', { title: 'One' }]], activeTabId: 'a1' });
    const shell = host.shell as AnyRecord;
    shell.title = 'Project A';
    shell.pathLabel = 'E:/work/project-a';

    const harness: ChromeRouteHarness = createChromeRouteHarness({ host: asHost(host) });
    const initial = (await harness.invoke(TOOLBAR_CHANNELS.GET_INITIAL_STATE)) as AnyRecord;
    assert.deepEqual(initial.projectWindow, {
      owner: PROJECT_A,
      title: 'Project A',
      pathLabel: 'E:/work/project-a',
    });

    // A later broadcast carries the key as well: for the renderer the key's
    // presence is the signal, so identity must ride every state push, not only boot.
    const sent: Array<{ channel: string; args: unknown[] }> = [];
    const toolbarView = shell.toolbarView as AnyRecord;
    // safeSendWebContents refuses a webContents without a main frame.
    toolbarView.webContents = makeWebContents();
    (toolbarView.webContents as FakeWebContents).send = (channel: string, ...args: unknown[]) => { sent.push({ channel, args }); };
    host.flushBroadcastState();
    const payload = framePayload(sent, TOOLBAR_CHANNELS.STATE_UPDATED) as AnyRecord;
    assert.deepEqual(payload.projectWindow, initial.projectWindow);
  });

  describe('toolbar state frames', () => {
    function hostWithToolbar() {
      const host = createHost({ owner: PROJECT_A, tabs: [['a1', { title: 'One' }]], activeTabId: 'a1' });
      host.toolbarBroadcastsSkipped = 0;
      host.toolbarFrameSeq = 0;
      host.lastToolbarBroadcast = null;
      host.tabThemeQaStates = new Map<string, AnyRecord>();
      const toolbar = makeWebContents();
      (host.shell as AnyRecord).toolbarView = { webContents: toolbar };
      const frames = () => toolbar.sent.filter((message) => message.channel === TOOLBAR_CHANNELS.STATE_UPDATED).map((message) => message.args[0] as AnyRecord);
      return { host, toolbar, frames };
    }

    it('skips an identical frame for a tab that never ran QA', () => {
      const { host, frames } = hostWithToolbar();
      host.flushBroadcastState();
      host.flushBroadcastState();
      host.flushBroadcastState();
      assert.equal(frames().length, 1, 'the idle row has no clock of its own, so repeats are deduplicated');
      assert.equal(host.getToolbarBroadcastsSkipped(), 2);
    });

    it('delivers a frame again once the QA row changes', () => {
      const { host, frames } = hostWithToolbar();
      host.flushBroadcastState();
      host.tabThemeQaStates.set('a1', { status: 'running', issueCount: null, reasonCode: 'QA_RUNNING', updatedAt: 1 });
      host.flushBroadcastState();
      host.tabThemeQaStates.set('a1', { status: 'pass', issueCount: 0, report: { summary: { passed: true } }, updatedAt: 2 });
      host.flushBroadcastState();
      const themeQa = frames().map((frame) => (frame.themeQa as AnyRecord).status);
      assert.deepEqual(themeQa, ['idle', 'running', 'pass']);
      assert.deepEqual((frames()[2]!.themeQa as AnyRecord).report, { summary: { passed: true } }, 'the sent frame still carries the report');
    });

    it('does not remember a frame the toolbar never received', () => {
      const { host, toolbar, frames } = hostWithToolbar();
      const frame = toolbar.mainFrame;
      (toolbar as unknown as AnyRecord).mainFrame = null;
      host.flushBroadcastState();
      assert.equal(frames().length, 0, 'a webContents without a main frame accepts nothing');
      (toolbar as unknown as AnyRecord).mainFrame = frame;
      host.flushBroadcastState();
      assert.equal(frames().length, 1, 'the identical state is delivered once the toolbar can take it');
      assert.equal(host.getToolbarBroadcastsSkipped(), 0);
    });

    it('numbers delivered frames and names the latest one in the initial state', async () => {
      const { host, frames } = hostWithToolbar();
      host.flushBroadcastState();
      host.tabThemeQaStates.set('a1', { status: 'fail', issueCount: 2, updatedAt: 5 });
      host.flushBroadcastState();
      assert.deepEqual(frames().map((frame) => frame.stateSeq), [1, 2]);
      const harness: ChromeRouteHarness = createChromeRouteHarness({ host: asHost(host) });
      const initial = (await harness.invoke(TOOLBAR_CHANNELS.GET_INITIAL_STATE)) as AnyRecord;
      assert.equal(initial.stateSeq, 2);
      host.flushBroadcastState();
      assert.equal(frames().length, 3, 'a renderer that re-pulled its initial state is sent the next frame even when unchanged');
      assert.equal(frames()[2]!.stateSeq, 3);
    });
  });

  it('adds the workspace path only for a verified affiliation and never invents one', async () => {
    const host = createHost({ owner: PROJECT_A, tabs: [['a1']], activeTabId: 'a1' });
    (host.shell as AnyRecord).title = 'Project A';

    const harness: ChromeRouteHarness = createChromeRouteHarness({ host: asHost(host) });
    const before = (await harness.invoke(TOOLBAR_CHANNELS.GET_INITIAL_STATE)) as AnyRecord;
    assert.equal(Object.prototype.hasOwnProperty.call(before.projectWindow, 'workspacePath'), false);

    const workspaceA = freshWorkspace('identity-verified-root');
    host.setWindowWorkspaceAffiliation({ workspacePath: workspaceA, capsuleId: 'capsule-a' });
    const after = (await harness.invoke(TOOLBAR_CHANNELS.GET_INITIAL_STATE)) as AnyRecord;
    assert.equal(after.projectWindow.workspacePath, path.normalize(workspaceA));

    const unassigned = createHost({ tabs: [['u1']], activeTabId: 'u1' });
    (unassigned.shell as AnyRecord).title = '';
    const unassignedHarness: ChromeRouteHarness = createChromeRouteHarness({ host: asHost(unassigned) });
    const identity = ((await unassignedHarness.invoke(TOOLBAR_CHANNELS.GET_INITIAL_STATE)) as AnyRecord).projectWindow as AnyRecord;
    assert.deepEqual(identity.owner, { kind: 'unassigned' });
  });

  it('publishes the same shell identity on the sidebar boot payload, for both owner kinds', async () => {
    // The sidebar renderer scopes its shell off the same `projectWindow` identity
    // the toolbar publishes: a project shell is a project, the shared manager
    // shell is Unassigned. The boot payload must also retain the fields it has
    // always shipped.
    const host = createHost({ owner: PROJECT_A, tabs: [['a1', { title: 'One' }]], activeTabId: 'a1' });
    (host.shell as AnyRecord).title = 'Project A';
    const harness: ChromeRouteHarness = createChromeRouteHarness({ host: asHost(host) });
    const state = (await harness.invoke(SIDEBAR_CHANNELS.GET_INITIAL_STATE)) as AnyRecord;
    assert.deepEqual(state.projectWindow.owner, PROJECT_A);
    assert.equal(state.isOpen, false, 'the seeded sidebar state, not a dropped field');
    assert.equal(state.width, 380);
    for (const field of ['workspacePath', 'activeWorkspace', 'terminalTabPrefs', 'isOpen', 'width'] as const) {
      assert.ok(field in state, `the ${field} field must still ship on the boot payload`);
    }
    assert.deepEqual(state.terminalTabPrefs, {
      layout: 'horizontal',
      sidebarWidth: 220,
      collapsedCategories: [],
      categories: [],
      categoryColors: {},
      starredCategories: [],
      projectOrder: [],
    });

    const unassigned = createHost({ tabs: [['u1']], activeTabId: 'u1' });
    const unassignedHarness: ChromeRouteHarness = createChromeRouteHarness({ host: asHost(unassigned) });
    const unassignedState = (await unassignedHarness.invoke(SIDEBAR_CHANNELS.GET_INITIAL_STATE)) as AnyRecord;
    assert.deepEqual(unassignedState.projectWindow.owner, { kind: 'unassigned' });
  });
});

