/**
 * Shared manager: reconciled project health (`LIVE`/`DEAD`/`STALE`) and project search
 * driven solely by `api.listProjects()` without terminal sessions.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type StandaloneHarness } from './standalone-harness';

const flush = async (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

const MANAGER_STATE = {
  projectWindow: { owner: { kind: 'unassigned' }, title: 'Unassigned' },
};

async function loadManager(stored: unknown[]): Promise<StandaloneHarness> {
  const harness = loadStandalone({ initialState: MANAGER_STATE });
  harness.api.listProjects = async () => ({ candidates: [], stored });
  await flush();
  await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
  harness.renderTabs();
  return harness;
}

const header = (harness: StandaloneHarness, projectId: string) =>
  harness.tabsRoot.querySelector(`.terminal-tab-category-header[data-project-id="${projectId}"]`);

describe('hub project status', () => {
  it('marks a section STALE from Main stored inventory and never a LIVE one', async () => {
    const stale = await loadManager([
      { projectId: 'p1', name: 'x', workspacePath: 'E:\\gone', status: 'STALE', statusReason: 'workspace-path-missing' },
    ]);
    const staleHeader = header(stale, 'p1');
    assert.ok(staleHeader);
    assert.strictEqual(staleHeader.getAttribute('data-project-status'), 'STALE');
    assert.strictEqual(staleHeader.classList.contains('is-project-stale'), true);

    const live = await loadManager([
      { projectId: 'p1', name: 'x', workspacePath: 'E:\\gone', status: 'LIVE', statusReason: 'live-window' },
    ]);
    const liveHeader = header(live, 'p1');
    assert.ok(liveHeader);
    assert.strictEqual(liveHeader.getAttribute('data-project-status'), 'LIVE');
    assert.strictEqual(liveHeader.classList.contains('is-project-stale'), false);
  });

  it('drops STALE status when Main stops reporting it', async () => {
    const harness = await loadManager([
      { projectId: 'p1', name: 'x', workspacePath: '', status: 'STALE', statusReason: 'workspace-path-missing' },
    ]);
    harness.api.listProjects = async () => ({ candidates: [{ projectId: 'p1', name: 'x', workspacePath: '' }], stored: [] });
    await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
    harness.renderTabs();
    assert.strictEqual(header(harness, 'p1')?.getAttribute('data-project-status'), null);
  });

  it('shows a newly created project as soon as Main says the list moved', async () => {
    const harness = await loadManager([
      { projectId: 'p1', name: 'x', workspacePath: 'E:\\Work\\x', status: 'LIVE', statusReason: 'live-window' },
    ]);
    const ids = () => harness.tabsRoot.querySelectorAll('.terminal-tab-category-header[data-group-kind="project"]')
      .map((h) => h.getAttribute('data-project-id'));
    assert.deepStrictEqual(ids(), ['p1']);

    harness.api.listProjects = async () => ({
      candidates: [],
      stored: [
        { projectId: 'p1', name: 'x', workspacePath: 'E:\\Work\\x', status: 'LIVE', statusReason: 'live-window' },
        { projectId: 'hapas', name: 'Hapas', workspacePath: 'E:\\Work\\hapas', status: 'LIVE', statusReason: 'live-window' },
      ],
    });
    harness.emitProjectInventoryChanged();
    await flush();
    await flush();
    assert.deepStrictEqual(ids().sort(), ['hapas', 'p1']);
  });

  it('lists every stored project (LIVE, STALE, DEAD) with zero terminal wraps', async () => {
    const harness = await loadManager([
      { projectId: 'p1', name: 'x', workspacePath: 'E:\\Work\\x', status: 'LIVE', statusReason: 'live-window' },
      { projectId: 'gone', name: 'Old shop', workspacePath: 'E:\\gone', status: 'STALE', statusReason: 'workspace-path-missing' },
      { projectId: 'kept', name: 'Parked', workspacePath: 'E:\\parked', status: 'DEAD', statusReason: 'closed-resumable' },
    ]);
    const gone = header(harness, 'gone');
    assert.ok(gone);
    assert.strictEqual(gone.getAttribute('data-project-status'), 'STALE');
    assert.strictEqual(gone.classList.contains('is-project-stale'), true);
    assert.match(gone.title, /E:\\gone/);
    assert.match(gone.title, /không còn tồn tại/);
    assert.ok(header(harness, 'p1'));
    assert.strictEqual(header(harness, 'kept')?.getAttribute('data-project-status'), 'DEAD');
    assert.strictEqual(harness.queryAll('.terminal-tab-wrap').length, 0);
  });
});

describe('hub search by project name and path', () => {
  const MNB = {
    projectId: 'mnb',
    name: 'Mnbakery',
    workspacePath: 'E:\\Work\\customizes\\Mnbakery',
    status: 'DEAD',
    statusReason: 'closed-resumable',
  };
  const P1 = {
    projectId: 'p1',
    name: 'Shop',
    workspacePath: 'E:\\Work\\shop',
    status: 'DEAD',
  };
  const projectIds = (harness: StandaloneHarness): Array<string | null> =>
    harness.tabsRoot.querySelectorAll('.terminal-tab-category-header[data-group-kind="project"]')
      .map((h) => h.getAttribute('data-project-id'));
  const emptyNotice = (harness: StandaloneHarness) => harness.tabsRoot.querySelector('.terminal-tab-search-empty');
  const search = (harness: StandaloneHarness, query: string): void => {
    harness.assign(`setTabSearchQuery(${JSON.stringify(query)})`);
  };

  it('finds a stored project by its name in any case and reports an empty notice on miss', async () => {
    const harness = await loadManager([MNB, P1]);
    for (const query of ['mn', 'MN', 'bakery']) {
      search(harness, query);
      assert.deepStrictEqual(projectIds(harness), ['mnb']);
      assert.strictEqual(emptyNotice(harness), null);
    }

    search(harness, 'mnbakery zzz');
    assert.deepStrictEqual(projectIds(harness), []);
    assert.ok(emptyNotice(harness));

    search(harness, '');
    assert.deepStrictEqual(projectIds(harness).sort(), ['mnb', 'p1']);
    assert.strictEqual(emptyNotice(harness), null);
  });

  it('matches folder path tokens literally and restores all projects on clear', async () => {
    const harness = await loadManager([MNB, P1]);
    search(harness, 'customizes mnbakery');
    assert.deepStrictEqual(projectIds(harness), ['mnb']);

    search(harness, 'E:\\Work\\customizes');
    assert.deepStrictEqual(projectIds(harness), ['mnb']);

    search(harness, '');
    assert.deepStrictEqual(projectIds(harness).sort(), ['mnb', 'p1']);
  });
});
