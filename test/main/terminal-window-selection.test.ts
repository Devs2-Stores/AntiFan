/**
 * A terminal minted anywhere in the process never moves a window off the row it shows: not an
 * agent's, not a Leader worker's, not another window's. Only the window's own gesture selects.
 *
 * Runs against the real NativeTabHost prototype and route table; only Electron and the terminal
 * manager are doubled. By default the manager double makes every mint its active row, as a
 * terminal host older than that rule still does, so what is proven here is the host's own
 * guarantee and holds whichever terminal host generation is running.
 */
import { describe, it, after, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { installElectronStub } from '../support/electron-stub';
import { ownerKey, type WindowOwner } from '../../src/main/browser/window-owner';
import { TerminalManager } from '../../src/main/browser/terminal-manager';
import { LeaderRegistry } from '../../src/main/leader/leader-registry';
import type { NativeTabHost } from '../../src/main/browser/native-tab-host';
import type { ChromeRouteHarness } from '../support/chrome-route-harness';
import type { ShellDouble } from '../support/project-window-shell-double';

// The host module reaches for Electron while it is being loaded.
installElectronStub();

// Reason: the stub's BrowserWindow carries no statics, and the host asks it which window a
// sender is; a miss reads as "not a terminal popout", which every case here is.
const electronStub = require('electron') as { BrowserWindow: { fromWebContents?: (sender: unknown) => unknown } };
electronStub.BrowserWindow.fromWebContents = () => null;

const { NativeTabHost: NativeTabHostRuntime } =
  require('../../src/main/browser/native-tab-host') as typeof import('../../src/main/browser/native-tab-host');
const { PageCloseReservations: PageCloseReservationsRuntime } =
  require('../../src/main/browser/project-close-coordinator') as typeof import('../../src/main/browser/project-close-coordinator');
const { createShellDouble } = require('../support/project-window-shell-double') as typeof import('../support/project-window-shell-double');
const { createChromeRouteHarness } = require('../support/chrome-route-harness') as typeof import('../support/chrome-route-harness');

// The projection stamps Leader state, read from the config dir: keep it off the user's.
const SCRATCH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-window-selection-'));
const PREVIOUS_CONFIG_DIR = process.env.ANTIFAN_CONFIG_DIR;
process.env.ANTIFAN_CONFIG_DIR = SCRATCH_DIR;

const MANAGER: WindowOwner = { kind: 'unassigned' };
const PROJECT_A: WindowOwner = { kind: 'project', projectId: 'proj-a' };

interface Row {
  id: string;
  name: string;
  cwd: string;
  sessionGeneration: number;
  state: string;
  ownerKey?: string;
  capsuleId?: string;
  splitOf?: string;
}

const row = (id: string, extra: Partial<Row> = {}): Row => ({
  id,
  name: id,
  cwd: 'E:/Work/a',
  sessionGeneration: 1,
  state: 'running',
  ownerKey: ownerKey(PROJECT_A),
  capsuleId: 'capsule-a',
  ...extra,
});

interface Projection {
  activeSessionId: string;
  sessions: Array<{ id: string }>;
}

class RecordingTerminalManager {
  public readonly calls: string[] = [];
  public activeSessionId: string;
  private minted = 0;

  constructor(public readonly rows: Row[], private readonly mintSelects: boolean) {
    this.activeSessionId = rows[0]?.id ?? '';
  }

  public getSession(sessionId: string): Row | undefined { return this.rows.find((entry) => entry.id === sessionId); }
  public getActiveSessionId(): string { return this.activeSessionId; }
  public getSessionState(): Record<string, unknown> {
    return {
      activeSessionId: this.activeSessionId,
      sessions: this.rows.map((entry) => ({ ...entry, active: entry.id === this.activeSessionId })),
      snapshot: '',
      snapshotThroughSeq: 0,
    };
  }
  public listSessions(): Row[] { return [...this.rows]; }
  public sessionOwnerKey(sessionId: string): string | undefined { return this.getSession(sessionId)?.ownerKey; }
  public sessionCapsuleId(sessionId: string): string | undefined { return this.getSession(sessionId)?.capsuleId; }
  public async createSession(cwd: string, capsuleId: string, ownerKeyValue?: string): Promise<string> {
    this.minted += 1;
    const id = `terminal-minted-${this.minted}`;
    this.calls.push(`createSession:${id}`);
    this.rows.push(row(id, { cwd, capsuleId, ownerKey: ownerKeyValue }));
    if (this.mintSelects) this.activeSessionId = id;
    return id;
  }
  /** Mirrors the manager: a switch to the row already active answers true and changes nothing. */
  public switchSession(sessionId: string): boolean {
    this.calls.push(`switchSession:${sessionId}`);
    if (!this.getSession(sessionId)) return false;
    this.activeSessionId = sessionId;
    return true;
  }
}

interface HostUnderTest {
  shell: ShellDouble & { owner?: WindowOwner };
  sendTerminalProjections(state: unknown): void;
  windowActiveSessionId(sender?: unknown): string;
  rememberWindowSession(senderId: number | undefined, sessionId: string): void;
}

interface WindowUnderTest {
  host: HostUnderTest;
  manager: RecordingTerminalManager;
  harness: ChromeRouteHarness;
  senderId: number;
  /** Every projection the window's sidebar was sent, oldest first. */
  sent: Projection[];
  /** Fans the manager's current state out to the window, as every manager change does. */
  push(): Projection;
}

function windowUnderTest(options: { owner: WindowOwner; rows: Row[]; mintSelects?: boolean }): WindowUnderTest {
  const host: HostUnderTest & Record<string, unknown> = Object.create(NativeTabHostRuntime.prototype);
  host.broadcastState = () => {};
  host.updateLayout = () => {};
  host.schedulePersist = () => {};
  host.isDisposed = false;
  host.tabs = new Map<string, unknown>();
  host.tabOrder = [];
  host.activeTabId = '';
  host.automationTabId = null;
  host.tabByWebContents = new WeakMap<object, string>();
  host.terminalAgentAffinity = new Map<string, Record<string, unknown>>();
  host.terminalWindows = new Map<number, unknown>();
  host.terminalWindowMeta = new Map<number, { sessionId?: string; isPopout?: boolean }>();
  host.terminalDataBatches = new Map<string, Record<string, unknown>>();
  host.terminalDataFlushTimer = null;
  host.terminalDisplayedSessions = new Map<string, Set<string>>();
  host.windowSelectedSession = new Map<number, string>();
  host.closeAdmission = new PageCloseReservationsRuntime();
  host.capsuleManager = { list: () => [], getActive: () => null, switchTo: () => {} };
  host.popoutWindow = null;
  host.windowWorkspaceAffiliation = null;
  const shell = createShellDouble({ isSidebarOpen: false, sidebarWidth: 380 });
  Object.assign(shell, { owner: options.owner });
  host.shell = shell as ShellDouble & { owner?: WindowOwner };

  const manager = new RecordingTerminalManager(options.rows.map((entry) => ({ ...entry })), options.mintSelects ?? true);
  TerminalManager.setInstance(manager);
  const harness = createChromeRouteHarness({ host: host as unknown as NativeTabHost });
  const sender = harness.sender;
  if (!sender || typeof sender !== 'object' || !('id' in sender) || typeof sender.id !== 'number') {
    throw new Error('the chrome route harness must report a webContents sender');
  }
  const senderId = sender.id;
  const sent: Projection[] = [];
  // The guard every send goes through sends only to a page with a live main frame.
  const sidebarWebContents = {
    id: senderId,
    isDestroyed: () => false,
    mainFrame: {},
    send: (channel: string, payload: Projection) => {
      if (channel === 'antifan:terminal:session') sent.push(payload);
    },
  };
  host.shell.sidebarView = { webContents: sidebarWebContents, setBounds: () => {}, setBackgroundColor: () => {} };
  const push = (): Projection => {
    host.sendTerminalProjections(manager.getSessionState());
    const last = sent[sent.length - 1];
    assert.ok(last, 'the window was sent a projection');
    return last;
  };
  return { host, manager, harness, senderId, sent, push };
}

after(() => {
  LeaderRegistry.resetInstance();
  if (PREVIOUS_CONFIG_DIR === undefined) delete process.env.ANTIFAN_CONFIG_DIR;
  else process.env.ANTIFAN_CONFIG_DIR = PREVIOUS_CONFIG_DIR;
  fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

describe('a terminal minted elsewhere never takes the window the user is on', () => {
  afterEach(() => {
    TerminalManager.setInstance(undefined);
  });

  it("keeps the shared manager on the user's row when an agent's mint becomes the process-wide active row", async () => {
    const view = windowUnderTest({ owner: MANAGER, rows: [row('terminal-1'), row('terminal-2')] });
    assert.equal(view.push().activeSessionId, 'terminal-1');

    const agentRow = await view.manager.createSession('E:/Work/a', 'capsule-a', 'agent:tab-x');
    assert.equal(view.manager.getActiveSessionId(), agentRow, 'the terminal host moved its active row onto the mint');

    const projection = view.push();
    assert.ok(projection.sessions.some((session) => session.id === agentRow), "the agent's row is listed");
    assert.equal(projection.activeSessionId, 'terminal-1', "the agent's row is not shown in place of the user's");
    assert.equal(view.host.windowActiveSessionId(view.harness.sender), 'terminal-1', 'implicit input still goes to the row the user is on');
  });

  it("keeps a project window on the user's row when a worker is minted into the same project", async () => {
    const view = windowUnderTest({ owner: PROJECT_A, rows: [row('terminal-1'), row('terminal-2')] });
    assert.equal(view.manager.switchSession('terminal-2'), true);
    assert.equal(view.push().activeSessionId, 'terminal-2');

    const worker = await view.manager.createSession('E:/Work/a', 'capsule-a', ownerKey(PROJECT_A));
    const projection = view.push();
    assert.ok(projection.sessions.some((session) => session.id === worker), "the worker is the project's row and is listed");
    assert.equal(projection.activeSessionId, 'terminal-2');
  });

  it('holds the base of a split the user selected', async () => {
    const view = windowUnderTest({
      owner: MANAGER,
      rows: [row('terminal-1'), row('terminal-2'), row('split-1', { splitOf: 'terminal-1' })],
    });
    view.push();
    // The user is typing in the pane under terminal-1, then a mint moves the host's active row.
    view.host.rememberWindowSession(view.senderId, 'split-1');
    await view.manager.createSession('E:/Work/a', 'capsule-a', 'agent:tab-x');
    assert.equal(view.push().activeSessionId, 'terminal-1', 'the pane stands for the tab it sits under');
  });

  for (const mintSelects of [true, false]) {
    it(`shows the window its own new terminal (terminal host ${mintSelects ? 'activates' : 'does not activate'} a mint)`, async () => {
      const view = windowUnderTest({ owner: MANAGER, rows: [row('terminal-1')], mintSelects });
      assert.equal(view.push().activeSessionId, 'terminal-1');

      const minted = await view.harness.invoke('antifan:terminal:new-session');
      assert.equal(minted, 'terminal-minted-1');
      assert.ok(view.manager.calls.includes('switchSession:terminal-minted-1'), 'the row the window asked for is made active');
      assert.equal(view.sent[view.sent.length - 1]?.activeSessionId, 'terminal-minted-1', 'the window is shown the row it asked for');
      assert.equal(view.push().activeSessionId, 'terminal-minted-1', 'and stays on it');
    });
  }
});
