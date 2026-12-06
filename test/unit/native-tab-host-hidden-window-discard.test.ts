/**
 * A window nobody can see does not present its active tab: the idle sweep and memory pressure
 * may free it once it has been out of sight long enough, a refusal sits out the rest of that
 * hidden stretch, and the worker-tab stamp survives a save and restore.
 *
 * The host is a partially constructed `Object.create(NativeTabHost.prototype)` (same convention
 * as the hibernation-bound suite).
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { evaluateIdleTabDiscard } from '../../src/main/browser/idle-tab-discard';
import { URGENT_HIDDEN_MS } from '../../src/main/browser/memory-pressure-discard';

process.env.ANTIFAN_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-hidden-window-discard-'));

function tab(id: string, lastActiveAt: number) {
  return {
    state: { id, url: 'https://example.com/' + id, title: id },
    view: { webContents: { isDestroyed: () => false, isCurrentlyAudible: () => false, isDevToolsOpened: () => false, id: 1 } },
    lastActiveAt,
    agentActivityAt: 0,
  };
}

function createHost(shown: boolean) {
  const host: any = Object.create(NativeTabHost.prototype);
  host.isDisposed = false;
  host.tabs = new Map([['active', tab('active', Date.now() - 60 * 60_000)]]);
  host.activeTabId = 'active';
  host.automationTabId = null;
  host.hibernationIdleMs = 60 * 60_000 * 24;
  host.hibernatingTabIds = new Set<string>();
  host.unloadVetoedTabIds = new Set<string>();
  host.mediaFrozenTabs = new Map<string, string[]>();
  host.urgentRefusedTabs = new Map<string, number>();
  host.hostHiddenSince = null;
  host.shell = { shownToUser: shown };
  host.controlPlane = { runs: { attachments: { getActiveRecordIds: () => [], getRecord: () => null } } };
  return host;
}

describe('hidden window discard', () => {
  it('keeps the active tab of a shown window out of memory-pressure discard', () => {
    const host = createHost(true);
    assert.equal(host.urgentDiscardCandidate(Date.now()), null);
  });

  it('offers the active tab of a window hidden past the urgent floor', () => {
    const host = createHost(false);
    host.hostHiddenSince = Date.now() - URGENT_HIDDEN_MS - 5_000;
    const candidate = host.urgentDiscardCandidate(Date.now());
    assert.equal(candidate?.tabId, 'active');
    assert.ok(candidate.hiddenForMs >= URGENT_HIDDEN_MS);
  });

  it('counts the hidden time from when the window went away, not from the last click', () => {
    const host = createHost(false);
    // Used an hour ago, but the window only went out of sight a minute ago.
    host.hostHiddenSince = Date.now() - 60_000;
    assert.equal(host.urgentDiscardCandidate(Date.now()), null);
  });

  it('a refused tab sits out its hidden stretch and returns after being shown again', async () => {
    const host = createHost(false);
    host.hostHiddenSince = Date.now() - URGENT_HIDDEN_MS - 5_000;
    host.hibernateTab = async () => false;
    const first = host.urgentDiscardCandidate(Date.now());
    assert.equal(await host.urgentDiscardTab(first.tabId, first.episodeKey), false);
    assert.equal(host.urgentDiscardCandidate(Date.now()), null, 'the same stretch is not retried');

    host.shell.shownToUser = true;
    assert.equal(host.urgentDiscardCandidate(Date.now()), null);
    host.shell.shownToUser = false;
    host.hostHiddenSince = Date.now() - URGENT_HIDDEN_MS - 1_000;
    assert.equal(host.urgentDiscardCandidate(Date.now())?.tabId, 'active', 'a new hidden stretch is offered again');
  });

  it('classifies a temporarily attached background view as agent-locked rather than visible', () => {
    const now = Date.now();
    const host = createHost(true);
    const bgTab: any = tab('bg', now - 10 * 60_000);
    host.tabs.set('bg', bgTab);
    host.temporaryViewAttachCounts = new WeakMap([[bgTab.view, { count: 1 }]]);
    host.hasActiveTargetOperation = () => false;
    host.isPageReservedForClose = () => false;

    const cand = host.buildIdleDiscardCandidate('bg', bgTab, new Set(), new Set(), { now });
    assert.equal(cand.isVisible, false);
    assert.equal(cand.isAgentLocked, true);

    const decision = evaluateIdleTabDiscard(cand, { now, idleMs: 120_000, enabled: true });
    assert.equal(decision.discard, false);
    assert.equal(decision.reason, 'agent-locked');
  });

  it('saves and restores the terminal that minted a tab', () => {
    const host = createHost(true);
    const record: any = tab('agent', Date.now());
    record.createdByTerminalId = 'terminal-42';
    host.tabs = new Map([['agent', record]]);
    host.tabOrder = ['agent'];
    host.activeTabId = 'agent';
    host.sharedDocumentPrefValues = () => ({});
    const saved = host.buildPersistData();
    const row = (saved.tabs as Array<Record<string, unknown>>)[0];
    assert.equal(row?.createdByTerminalId, 'terminal-42');

    const restored: any = Object.create(NativeTabHost.prototype);
    restored.tabs = new Map();
    restored.createTab = (url: string) => {
      restored.tabs.set('new-tab', { state: { id: 'new-tab', url } });
      return 'new-tab';
    };
    restored.ingestTabRow(row, { oldIdToNewId: new Map() });
    assert.equal(restored.tabs.get('new-tab').createdByTerminalId, 'terminal-42');
  });
});

describe('sleepProjectTabs', () => {
  function hostWithProjects() {
    const host: any = Object.create(NativeTabHost.prototype);
    host.isDisposed = false;
    const a: any = tab('a', Date.now());
    a.projectId = 'project-x';
    const b: any = tab('b', Date.now());
    b.projectId = 'project-x';
    const other: any = tab('other', Date.now());
    other.projectId = 'project-y';
    const shared: any = tab('shared', Date.now());
    host.tabs = new Map([['a', a], ['b', b], ['other', other], ['shared', shared]]);
    host.calls = [] as Array<[string, unknown]>;
    host.hibernateTab = async (id: string, options?: unknown) => {
      host.calls.push([id, options]);
      return id !== 'b';
    };
    return host;
  }

  it('sleeps only the closed project tabs, forcing past idleness but keeping guards', async () => {
    const host = hostWithProjects();
    assert.equal(await host.sleepProjectTabs('project-x'), 1);
    assert.deepEqual(host.calls.map(([id]: [string]) => id), ['a', 'b']);
    for (const [, options] of host.calls) {
      assert.deepEqual(options, { skipIdleCheck: true });
    }
  });

  it('refuses an empty id and a disposed host without touching tabs', async () => {
    const host = hostWithProjects();
    assert.equal(await host.sleepProjectTabs('  '), 0);
    host.isDisposed = true;
    assert.equal(await host.sleepProjectTabs('project-x'), 0);
    assert.equal(host.calls.length, 0);
  });
});
