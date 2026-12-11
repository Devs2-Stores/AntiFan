/**
 * The sidebar layout's terminal tab strip (`#terminalTabStrip`).
 *
 * With the sidebar layout the sidebar lists one header per project and the strip above the
 * terminal holds the tabs of ONE project. These tests drive the real shipped
 * `src/renderer/standalone.js` in the shared vm harness and pin:
 *   1. the strip holds only the shown project's non-split tabs;
 *   2. a header click switches the project and reopens the tab last used there;
 *   3. "+" in a folder section mints the terminal through the folder path;
 *   4. an active search puts the rows back in the sidebar;
 *   5. a worker tab files under its Leader's project.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type FakeElement, type StandaloneHarness } from './standalone-harness';

const flush = async (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

const MANAGER_SIDEBAR_STATE = {
  projectWindow: { owner: { kind: 'unassigned' }, title: 'Unassigned' },
  terminalTabPrefs: { layout: 'sidebar', sidebarWidth: 240 },
};

async function loadManager(): Promise<StandaloneHarness> {
  const harness = loadStandalone({ initialState: MANAGER_SIDEBAR_STATE });
  await flush();
  return harness;
}

const project = (id: string, folder: string) => ({
  ownerKey: `project:${id}`,
  folderKey: `e:\\work\\${folder}`,
  folderLabel: folder,
  folderPath: `E:\\Work\\${folder}`,
});

function seed(harness: StandaloneHarness, list: unknown[], active: string): void {
  harness.setSessions(list);
  harness.setActiveId(active);
  harness.renderTabs();
}

const stripIds = (harness: StandaloneHarness): string[] =>
  harness.tabStrip.querySelectorAll('.terminal-tab-wrap').map((el) => el.getAttribute('data-session-id') ?? '');

const rowIds = (harness: StandaloneHarness): string[] =>
  harness.tabsRoot.querySelectorAll('.terminal-tab-wrap').map((el) => el.getAttribute('data-session-id') ?? '');

const header = (harness: StandaloneHarness, key: string): FakeElement => {
  const found = harness.tabsRoot.querySelector(`.terminal-tab-category-header[data-category="${key}"]`);
  assert.ok(found, `expected a header for ${key}`);
  return found;
};

describe('Renderer terminal tab strip', () => {
  it('holds only the shown project\'s non-split tabs, and the sidebar holds no rows', async () => {
    const harness = await loadManager();
    seed(harness, [
      { id: 'a1', name: 'A1', state: 'running', ...project('pa', 'alpha') },
      { id: 'a2', name: 'A2', state: 'running', ...project('pa', 'alpha') },
      { id: 'a3', name: 'A2 split', splitOf: 'a2', state: 'running', ...project('pa', 'alpha') },
      { id: 'b1', name: 'B1', state: 'running', ...project('pb', 'beta') },
    ], 'a2');

    assert.deepStrictEqual(stripIds(harness), ['a1', 'a2'], 'the active tab\'s project, without its split pane');
    assert.deepStrictEqual(rowIds(harness), [], 'strip mode leaves no tab row in the sidebar');
    assert.ok(harness.tabsRoot.classList.contains('is-strip-mode'));
    assert.strictEqual(harness.tabStrip.querySelector('.terminal-tab-strip-project'), null, 'the sidebar header names the project, not the strip');
    assert.ok(harness.tabStrip.querySelector('.terminal-tab-strip-add'), 'and ends in the "+" button');
    assert.strictEqual(header(harness, 'project:pa').getAttribute('data-tab-count'), '2', 'the split pane is not counted');
    assert.strictEqual(header(harness, 'project:pb').getAttribute('data-tab-count'), '1');
    assert.strictEqual(header(harness, 'project:pa').classList.contains('is-strip-selected'), true);
    assert.strictEqual(header(harness, 'project:pb').classList.contains('is-strip-selected'), false);
  });

  it('opens the project\'s Web Hub on a header click; its tab click returns to the terminal', async () => {
    const harness = await loadManager();
    seed(harness, [
      { id: 'a1', name: 'A1', state: 'running', ...project('pa', 'alpha') },
      { id: 'b1', name: 'B1', state: 'running', ...project('pb', 'beta') },
    ], 'a1');

<<<<<<< HEAD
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
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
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
=======
    header(harness, 'project:pb').dispatch('click');
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    await flush();
    assert.strictEqual(harness.read<boolean>("document.body.classList.contains('is-web-shown')"), true);
    assert.deepStrictEqual(stripIds(harness), ['b1'], 'the project\'s terminal is listed in the strip');

    const wrap = harness.tabStrip.querySelectorAll('.terminal-tab-wrap')
      .find((el) => el.getAttribute('data-session-id') === 'b1');
    assert.ok(wrap);
    const tab = wrap.querySelector('.terminal-tab');
    assert.ok(tab);
    tab.dispatch('click');
    await flush();
    assert.strictEqual(harness.read<boolean>("document.body.classList.contains('is-web-shown')"), false, 'the terminal is back');
    assert.strictEqual(harness.getActiveId(), 'b1');
  });

  it('opens the Web Hub for a project with no terminal and hides the choice-less strip', async () => {
    const harness = await loadManager();
    const docked: string[] = [];
    harness.api.projectWeb = async (payload: { op: string; projectId?: string }) => {
      if (payload.op === 'dock' && payload.projectId) docked.push(payload.projectId);
      return { projects: {} };
    };
    harness.api.listProjects = async () => ({ candidates: [], stored: [
      { projectId: 'pe', name: 'EMPTY', workspacePath: 'E:\\Work\\empty', status: 'LIVE' },
    ] });
    await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
    seed(harness, [{ id: 'a1', name: 'A1', state: 'running', ...project('pa', 'alpha') }], 'a1');
    const bodyHasEmpty = () => harness.read<boolean>("document.body.classList.contains('is-strip-empty')");
    const bodyShowsWeb = () => harness.read<boolean>("document.body.classList.contains('is-web-shown')");
    assert.strictEqual(bodyHasEmpty(), false, 'a project with terminals shows its terminal');

    header(harness, 'project:pe').dispatch('click');
    await flush();
    assert.deepStrictEqual(docked, ['pe'], 'the terminal-less project opens its Web Hub on the click');
    assert.strictEqual(bodyShowsWeb(), true, 'the Web Hub takes the terminal area');
    assert.strictEqual(harness.tabStrip.classList.contains('is-web-only'), true, 'the bar with only a Web tab is hidden');

    header(harness, 'project:pa').dispatch('click');
    await flush();
    assert.strictEqual(bodyShowsWeb(), false, 'back to a project with terminals');
    assert.strictEqual(harness.tabStrip.classList.contains('is-web-only'), false, 'its strip is back');
  });

  it('opens a terminal through the folder path when "+" is pressed in a folder section', async () => {
    const harness = await loadManager();
    const calls: unknown[][] = [];
    harness.api.newTerminalInFolder = async (...args: unknown[]) => {
      calls.push(args);
      return { ok: true };
    };
    const folder = { folderKey: 'e:\\work\\loose', folderLabel: 'loose', folderPath: 'E:\\Work\\loose' };
    seed(harness, [{ id: 'l1', name: 'Loose', state: 'running', ownerKey: 'agent:tab-9', ...folder }], 'l1');

    const add = harness.tabStrip.querySelector('.terminal-tab-strip-add');
    assert.ok(add);
    add.dispatch('click');
    await flush();
    assert.deepStrictEqual(calls, [['E:\\Work\\loose']], 'the folder section mints the terminal in its own folder');
  });

  it('puts the rows back in the sidebar while a search runs, and the strip only points at them', async () => {
    const harness = await loadManager();
    seed(harness, [
      { id: 'a1', name: 'Alpha one', state: 'running', ...project('pa', 'alpha') },
      { id: 'b1', name: 'Beta one', state: 'running', ...project('pb', 'beta') },
    ], 'a1');
    assert.deepStrictEqual(rowIds(harness), []);

    harness.assign("setTabSearchQuery('one')");
    assert.deepStrictEqual(rowIds(harness).sort(), ['a1', 'b1'], 'matching rows are listed under their headers');
    assert.deepStrictEqual(stripIds(harness), [], 'no tab is duplicated in the strip');
    assert.strictEqual(harness.tabsRoot.classList.contains('is-strip-mode'), false);
    assert.match(harness.tabStrip.querySelector('.terminal-tab-strip-hint')?.textContent ?? '', /Đang lọc/);
    assert.strictEqual(harness.tabStrip.querySelector('.terminal-tab-strip-add'), null);

    harness.assign("setTabSearchQuery('')");
    assert.deepStrictEqual(rowIds(harness), [], 'clearing the query returns to the strip');
    assert.deepStrictEqual(stripIds(harness), ['a1']);
  });

  it('files a worker tab under its own project, not its Leader\'s', async () => {
    const harness = await loadManager();
    seed(harness, [
      { id: 'L1', name: 'Leader', state: 'running', leader: true, ...project('pa', 'alpha') },
      { id: 'b1', name: 'B1', state: 'running', ...project('pb', 'beta') },
      { id: 'W1', name: 'Worker', state: 'running', workerOf: 'L1', ...project('pb', 'beta') },
    ], 'L1');

    assert.deepStrictEqual(stripIds(harness), ['L1'], 'the Leader\'s strip holds only its own tabs');
    assert.strictEqual(header(harness, 'project:pa').getAttribute('data-tab-count'), '1');
    assert.strictEqual(header(harness, 'project:pb').getAttribute('data-tab-count'), '2');
  });

  it('keeps the project on screen while the active id belongs to no drawn tab', async () => {
    const harness = await loadManager();
    seed(harness, [
      { id: 'a1', name: 'A1', state: 'running', ...project('pa', 'alpha') },
      { id: 'b1', name: 'B1', state: 'running', ...project('pb', 'beta') },
      { id: 'b2', name: 'B2', state: 'running', ...project('pb', 'beta') },
    ], 'b2');
    assert.deepStrictEqual(stripIds(harness), ['b1', 'b2']);

    // The active tab closed and Main has not named a successor yet.
    harness.setSessions([
      { id: 'a1', name: 'A1', state: 'running', ...project('pa', 'alpha') },
      { id: 'b1', name: 'B1', state: 'running', ...project('pb', 'beta') },
    ]);
    harness.renderTabs();
    assert.deepStrictEqual(stripIds(harness), ['b1'], 'the strip does not jump to the first project');
    assert.strictEqual(header(harness, 'project:pb').classList.contains('is-strip-selected'), true);
  });

  it('marks the shown project as current instead of reporting a fold state it cannot change', async () => {
    const harness = await loadManager();
    seed(harness, [
      { id: 'a1', name: 'Alpha one', state: 'running', ...project('pa', 'alpha') },
      { id: 'b1', name: 'Beta one', state: 'running', ...project('pb', 'beta') },
    ], 'a1');
    assert.strictEqual(header(harness, 'project:pa').getAttribute('aria-current'), 'true');
    assert.strictEqual(header(harness, 'project:pb').getAttribute('aria-current'), null);
    assert.strictEqual(header(harness, 'project:pa').getAttribute('aria-expanded'), null);

    // A search lists rows under foldable headers again.
    harness.assign("setTabSearchQuery('one')");
    assert.strictEqual(header(harness, 'project:pa').getAttribute('aria-expanded'), 'true');
    assert.strictEqual(header(harness, 'project:pa').getAttribute('aria-current'), null);
  });

  it('lights the header of a project whose terminals are off screen when one of them runs', async () => {
    const harness = await loadManager();
    seed(harness, [
      { id: 'a1', name: 'A1', state: 'running', ...project('pa', 'alpha') },
      { id: 'b1', name: 'B1', state: 'running', ...project('pb', 'beta') },
    ], 'a1');
    const beacon = (key: string) => header(harness, key).querySelector('[data-role="project-beacon"]');
    assert.ok(beacon('project:pb'), 'every project header carries a status slot');
    assert.strictEqual(beacon('project:pb')?.classList.contains('streaming'), false);

    harness.emitData({ sessionId: 'b1', data: 'Claude: Analyzing the code and streaming token response...\n', seq: 1, generation: 1 });
    await flush();

    assert.strictEqual(beacon('project:pb')?.classList.contains('streaming'), true, 'the hidden project reports its running terminal');
    assert.strictEqual(beacon('project:pa')?.classList.contains('streaming'), false, 'and only its own header lights');
  });

  it('marks a project as waiting when its agent asks the user, though its output shows no prompt', async () => {
    const harness = await loadManager();
    seed(harness, [
      { id: 'a1', name: 'A1', state: 'running', ...project('pa', 'alpha') },
      { id: 'b1', name: 'B1', state: 'running', ...project('pb', 'beta') },
    ], 'a1');
    const beacon = (key: string) => header(harness, key).querySelector('[data-role="project-beacon"]');

    harness.assign("applyRunCardStates({ runs: [{ terminalSessionId: 'a1', state: 'waiting_user' }] })");
    assert.strictEqual(beacon('project:pa')?.classList.contains('waiting'), true, 'the run card\'s wait reaches the header');
    assert.strictEqual(beacon('project:pb')?.classList.contains('waiting'), false);

    harness.assign("applyRunCardStates({ runs: [{ terminalSessionId: 'a1', state: 'running' }] })");
    assert.strictEqual(beacon('project:pa')?.classList.contains('waiting'), false, 'an answered ask clears it');
  });
});
