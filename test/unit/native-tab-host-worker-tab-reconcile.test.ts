/**
 * A terminal closed through the daemon while the app was down emits `session-closed` to no
 * GUI listener, so after a restart the reaper never runs for it and the agent's restored
 * tabs would linger forever. `reconcileWorkerTabsAfterRestore` closes that gap: a minting
 * terminal absent from the daemon's authoritative session list is reaped by the same
 * planner the live close path uses, while a cold or unauthoritative list refuses to run —
 * an empty list there means "not yet known", not "no terminals exist".
 *
 * The host is a partially constructed `Object.create(NativeTabHost.prototype)` (same
 * convention as the hidden-window discard suite).
 */
import { describe, it, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { TerminalManager } from '../../src/main/browser/terminal-manager';
import { DaemonTerminalProxy } from '../../src/main/terminal-daemon/daemon-client';

process.env.ANTIFAN_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-worker-tab-reconcile-'));

function tab(id: string, createdByTerminalId?: string) {
  return {
    state: { id, url: 'https://example.com/' + id, title: id },
    createdByTerminalId,
  };
}

function createHost(rows: Array<{ id: string; createdByTerminalId?: string }>) {
  const host: any = Object.create(NativeTabHost.prototype);
  host.isDisposed = false;
  host.tabs = new Map(rows.map((row) => [row.id, tab(row.id, row.createdByTerminalId)]));
  host.activeTabId = '';
  host.terminalAgentAffinity = undefined;
  host.sessionTabPools = undefined;
  host.shell = { shownToUser: true };
  host.closedTabs = [] as string[];
  host.closeTab = (id: string) => {
    if (!host.tabs.has(id)) return false;
    host.closedTabs.push(id);
    host.tabs.delete(id);
    return true;
  };
  return host;
}

function fakeTerminalManager(liveIds: readonly string[], opts: { ready?: boolean; throwing?: boolean } = {}) {
  const live = new Set(liveIds);
  const fake: any = {
    getSession: (id: string) => {
      if (opts.throwing) throw new Error('lookup failed');
      return live.has(id) ? { id } : undefined;
    },
    on: () => fake,
    removeListener: () => fake,
  };
  if (opts.ready !== false) fake.sessionStateReady = true;
  return fake;
}

let savedInstance: any;
function installManager(fake: any) {
  savedInstance = (TerminalManager as any).instance;
  TerminalManager.setInstance(fake);
}
afterEach(() => {
  TerminalManager.setInstance(savedInstance);
});

describe('reconcileWorkerTabsAfterRestore', () => {
  it('closes tabs whose minting terminal is absent from the authoritative list', () => {
    installManager(fakeTerminalManager(['terminal-live']));
    const host = createHost([
      { id: 'orphan', createdByTerminalId: 'terminal-gone' },
      { id: 'survivor', createdByTerminalId: 'terminal-live' },
      { id: 'mine' },
    ]);
    const result = host.reconcileWorkerTabsAfterRestore();
    assert.deepEqual(host.closedTabs, ['orphan']);
    assert.equal(host.tabs.has('survivor'), true);
    assert.equal(host.tabs.has('mine'), true);
    assert.deepEqual(result.reapedTerminalIds, ['terminal-gone']);
  });

  it('reaps nothing when every minting terminal is still listed', () => {
    installManager(fakeTerminalManager(['terminal-live']));
    const host = createHost([{ id: 'survivor', createdByTerminalId: 'terminal-live' }]);
    const result = host.reconcileWorkerTabsAfterRestore();
    assert.deepEqual(host.closedTabs, []);
    assert.deepEqual(result.reapedTerminalIds, []);
  });

  it('refuses to run against a manager with no authoritative-list marker', () => {
    // The in-process fallback manager restores rows lazily: an absent id proves nothing there.
    installManager(fakeTerminalManager([], { ready: false }));
    const host = createHost([{ id: 'orphan', createdByTerminalId: 'terminal-gone' }]);
    const result = host.reconcileWorkerTabsAfterRestore();
    assert.deepEqual(host.closedTabs, []);
    assert.deepEqual(result.reapedTerminalIds, []);
    assert.equal(host.tabs.has('orphan'), true);
  });

  it('treats a failing lookup as alive rather than closing on uncertainty', () => {
    installManager(fakeTerminalManager([], { throwing: true }));
    const host = createHost([{ id: 'orphan', createdByTerminalId: 'terminal-gone' }]);
    const result = host.reconcileWorkerTabsAfterRestore();
    assert.deepEqual(host.closedTabs, []);
    assert.deepEqual(result.reapedTerminalIds, []);
  });

  it('does nothing without stamped tabs', () => {
    installManager(fakeTerminalManager([]));
    const host = createHost([{ id: 'mine' }]);
    assert.deepEqual(host.reconcileWorkerTabsAfterRestore().reapedTerminalIds, []);
  });

  it('keeps a user-pinned orphan tab but drops its dead stamp', () => {
    installManager(fakeTerminalManager([]));
    const host = createHost([{ id: 'orphan', createdByTerminalId: 'terminal-gone' }]);
    host.tabs.get('orphan').state.pinned = true;
    const result = host.reconcileWorkerTabsAfterRestore();
    assert.deepEqual(host.closedTabs, []);
    assert.equal(host.tabs.get('orphan').createdByTerminalId, undefined, 'the dead stamp is cleared so later passes skip it');
    assert.deepEqual(result.reapedTerminalIds, ['terminal-gone']);
  });

  it('journals a gate refusal so a cold session list is never silent', () => {
    installManager(fakeTerminalManager([], { ready: false }));
    const host = createHost([{ id: 'orphan', createdByTerminalId: 'terminal-gone' }]);
    host.reconcileWorkerTabsAfterRestore();
    const log = fs.readFileSync(path.join(process.env.ANTIFAN_RUNTIME_DIR!, 'logs', 'main.log'), 'utf8');
    const line = log.split('\n').filter((row) => row.includes('tabhost.workerTabsReconcileChecked')).pop();
    const parsed = JSON.parse(line!) as Record<string, unknown>;
    assert.equal(parsed.skipped, 'session-state-not-ready');
    assert.equal(parsed.checkedCount, 1);
  });

  it('writes one summary line per pass so "nothing to reap" is visible in main.log', () => {
    installManager(fakeTerminalManager(['terminal-live']));
    const host = createHost([{ id: 'survivor', createdByTerminalId: 'terminal-live' }]);
    host.reconcileWorkerTabsAfterRestore();
    const log = fs.readFileSync(path.join(process.env.ANTIFAN_RUNTIME_DIR!, 'logs', 'main.log'), 'utf8');
    const line = log.split('\n').filter((row) => row.includes('tabhost.workerTabsReconcileChecked')).pop();
    assert.ok(line, 'a reconcile pass with stamped tabs is recorded');
    const parsed = JSON.parse(line!) as Record<string, unknown>;
    assert.equal(parsed.checkedCount, 1);
    assert.equal(parsed.closedCount, 0);
    assert.deepEqual(parsed.reapedTerminalIds, []);
  });
});

describe('DaemonTerminalProxy.sessionStateReady', () => {
  function coldProxy(): any {
    const fakeClient = {
      onClose: () => {},
      onEvent: () => {},
      close: () => {},
      call: async () => ({}),
    };
    return new DaemonTerminalProxy({ port: 1, token: 't' }, { client: fakeClient as never });
  }

  it('is false before the first session state arrives', () => {
    const proxy = coldProxy();
    assert.equal(proxy.sessionStateReady, false);
  });

  it('becomes true once the connect-time warm lands', () => {
    const proxy = coldProxy();
    proxy._updateLocalCache({ sessions: [], activeSessionId: '', cwd: '/x' });
    assert.equal(proxy.sessionStateReady, true);
  });
});
