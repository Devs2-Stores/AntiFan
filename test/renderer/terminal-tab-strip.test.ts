/**
 * Web-Hub-only sidebar & strip (`#terminalTabs` + `#terminalTabStrip`).
 *
 * Projects come from `api.listProjects()` (never from terminal sessions), a zero-tab project
 * renders a "+ Web tab" action, and selecting a project docks its Web Hub via `api.projectWeb`.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type FakeElement, type StandaloneHarness } from './standalone-harness';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
};

const MANAGER_STATE = {
  projectWindow: { owner: { kind: 'unassigned' }, title: 'Unassigned' },
  terminalTabPrefs: { layout: 'sidebar', sidebarWidth: 240 },
};

async function loadManager(stored: Array<Record<string, unknown>>): Promise<StandaloneHarness> {
  const harness = loadStandalone({ initialState: MANAGER_STATE });
  harness.api.listProjects = async () => ({ candidates: [], stored });
  await flush();
  await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
  harness.renderTabs();
  return harness;
}

const header = (harness: StandaloneHarness, projectId: string): FakeElement => {
  const found = harness.tabsRoot.querySelector(`.terminal-tab-category-header[data-project-id="${projectId}"]`);
  assert.ok(found, `expected header for ${projectId}`);
  return found;
};

describe('Web Hub sidebar and strip', () => {
  it('renders project headers from listProjects with zero terminal wraps or terminal glyphs', async () => {
    const harness = await loadManager([
      { projectId: 'pa', name: 'Alpha', workspacePath: 'E:\\Work\\alpha', status: 'DEAD' },
      { projectId: 'pb', name: 'Beta', workspacePath: 'E:\\Work\\beta', status: 'LIVE' },
    ]);

    assert.strictEqual(harness.queryAll('.terminal-tab-wrap').length, 0, 'no terminal tab wraps');
    assert.strictEqual(harness.queryAll('.terminal-tab-category-toggle').length, 0, 'no terminal fold toggles');
    assert.strictEqual(harness.queryAll('.terminal-tab-category-run-counts').length, 0, 'no terminal run counts');
    assert.strictEqual(header(harness, 'pa').getAttribute('data-tab-count'), null);
    assert.ok(!/[⤷▶◔☾👑]/.test(harness.tabsRoot.textContent), 'no terminal/leader glyphs in sidebar');

    const newWebBtn = header(harness, 'pa').querySelector('[data-role="new-web-tab"]');
    assert.ok(newWebBtn, 'zero-tab project header renders "+ Web tab"');
    assert.strictEqual(newWebBtn.style.display, '');
    assert.strictEqual(newWebBtn.textContent, '+ Web tab');
  });

  it('opens a Web tab when "+ Web tab" is clicked and updates strip/header on PROJECT_WEB_EVENT', async () => {
    const docked: string[] = [];
    const harness = await loadManager([
      { projectId: 'pa', name: 'Alpha', workspacePath: 'E:\\Work\\alpha', status: 'DEAD' },
      { projectId: 'pb', name: 'Beta', workspacePath: 'E:\\Work\\beta', status: 'DEAD' },
    ]);
    harness.api.projectWeb = async (payload?: { op?: string; projectId?: string }) => {
      if (payload?.op === 'dock' && payload.projectId) docked.push(payload.projectId);
      return { projects: { pa: { docked: true, tabCount: 0, live: true } } };
    };

    const newWebBtn = header(harness, 'pa').querySelector('[data-role="new-web-tab"]')!;
    newWebBtn.dispatch('click');
    await flush();

    assert.deepStrictEqual(docked, ['pa']);
    assert.strictEqual(harness.read<boolean>("document.body.classList.contains('is-web-shown')"), true);
    assert.strictEqual(header(harness, 'pa').classList.contains('is-strip-selected'), true);
    assert.strictEqual(header(harness, 'pa').getAttribute('aria-current'), 'true');
    assert.strictEqual(harness.tabStrip.querySelector('.terminal-tab-strip-web')?.textContent, '🌐 Web');
    assert.ok(harness.tabStrip.querySelector('.terminal-tab-strip-add'), '0-tab strip offers "+ Web tab"');
    assert.ok(harness.tabStrip.querySelector('.terminal-tab-strip-detach'), 'docked strip offers detach');

    harness.emitProjectWebEvent({
      kind: 'state',
      projects: { pa: { docked: true, tabCount: 3, live: true } },
    });
    await flush();

    assert.strictEqual(harness.tabStrip.querySelector('.terminal-tab-strip-web')?.textContent, '🌐 Web 3');
    assert.strictEqual(harness.tabStrip.querySelector('.terminal-tab-strip-add'), null, 'strip "+ Web tab" hides once tabs > 0');
    assert.strictEqual(header(harness, 'pa').querySelector('[data-role="web-tab-count"]')?.textContent, '3');
    assert.strictEqual(header(harness, 'pa').querySelector('[data-role="new-web-tab"]')?.style.display, 'none');
    assert.strictEqual(header(harness, 'pa').classList.contains('is-awake-promoted'), true);
  });

  it('docks a zero-tab project with no Web state yet instead of leaving the previous hub shown', async () => {
    const docked: string[] = [];
    const harness = await loadManager([
      { projectId: 'pa', name: 'Alpha', workspacePath: 'E:\\Work\\alpha', status: 'DEAD' },
    ]);
    harness.api.projectWeb = async (payload?: { op?: string; projectId?: string }) => {
      if (payload?.op === 'dock' && payload.projectId) docked.push(payload.projectId);
      return { projects: {} };
    };
    header(harness, 'pa').dispatch('click');
    await flush();
    assert.deepStrictEqual(docked, ['pa']);
    assert.strictEqual(harness.read<boolean>("document.body.classList.contains('is-web-shown')"), true);
  });

  it('detaches Web Hub when detach button is clicked', async () => {
    const detached: string[] = [];
    const harness = await loadManager([
      { projectId: 'pa', name: 'Alpha', workspacePath: 'E:\\Work\\alpha', status: 'LIVE' },
    ]);
    harness.api.projectWeb = async (payload?: { op?: string; projectId?: string }) => {
      if (payload?.op === 'detach' && payload.projectId) detached.push(payload.projectId);
      return { projects: { pa: { docked: false, tabCount: 1, live: true } } };
    };

    header(harness, 'pa').dispatch('click');
    await flush();
    assert.strictEqual(harness.read<boolean>("document.body.classList.contains('is-web-shown')"), true);

    harness.tabStrip.querySelector('.terminal-tab-strip-detach')!.dispatch('click');
    await flush();
    assert.deepStrictEqual(detached, ['pa']);
    assert.strictEqual(harness.read<boolean>("document.body.classList.contains('is-web-shown')"), false);
  });

  it('filters project headers on search without creating terminal rows and opens first match on Enter', async () => {
    const docked: string[] = [];
    const harness = await loadManager([
      { projectId: 'pa', name: 'Alpha Shop', workspacePath: 'E:\\Work\\alpha', status: 'DEAD' },
      { projectId: 'pb', name: 'Beta Store', workspacePath: 'E:\\Work\\beta', status: 'DEAD' },
    ]);
    harness.api.projectWeb = async (payload?: { op?: string; projectId?: string }) => {
      if (payload?.op === 'dock' && payload.projectId) docked.push(payload.projectId);
      return { projects: {} };
    };

    harness.assign("setTabSearchQuery('beta')");
    const visible = harness.tabsRoot.querySelectorAll('.terminal-tab-category-header[data-project-id]')
      .map((el) => el.getAttribute('data-project-id'));
    assert.deepStrictEqual(visible, ['pb']);
    assert.strictEqual(harness.queryAll('.terminal-tab-wrap').length, 0);

    const searchInput = harness.tabsRoot.querySelector('.terminal-tab-search-input')!;
    searchInput.dispatch('keydown', { key: 'Enter' });
    await flush();
    assert.deepStrictEqual(docked, ['pb']);
  });

  it('clamps sidebar resizer keyboard adjustments and persists sidebarWidth', async () => {
    const harness = await loadManager([
      { projectId: 'pa', name: 'Alpha', workspacePath: 'E:\\Work\\alpha', status: 'DEAD' },
    ]);
    assert.strictEqual(harness.standaloneRoot.style.getPropertyValue('--term-sidebar-w'), '240px');

    harness.tabSidebarResizer.dispatch('keydown', { key: 'Home' });
    await flush();
    assert.strictEqual(harness.standaloneRoot.style.getPropertyValue('--term-sidebar-w'), '140px');

    harness.tabSidebarResizer.dispatch('keydown', { key: 'End' });
    await flush();
    assert.strictEqual(harness.standaloneRoot.style.getPropertyValue('--term-sidebar-w'), '400px');

    const lastPrefs = harness.apiCallArgs.filter((c) => c.name === 'setTerminalTabPrefs').at(-1)?.args[0] as { sidebarWidth?: number } | undefined;
    assert.strictEqual(lastPrefs?.sidebarWidth, 400);
  });
});
