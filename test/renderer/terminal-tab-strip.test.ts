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

  it('keeps the project list still while worker transcripts grow and a same-project switch races its echo', async () => {
    const h = await loadManager();
    const push = (selected: string, seq: number, name = 'Worker') => h.emitSession({
      activeSessionId: selected,
      sessions: [
        { id: 'a1', name: 'One', active: selected === 'a1', state: 'running', ...project('pa', 'alpha') },
        { id: 'a2', name: 'Two', active: selected === 'a2', state: 'running', ...project('pa', 'alpha') },
        { id: 'b1', name, active: selected === 'b1', state: 'running', ...project('pb', 'beta'),
          buffer: `line ${seq}`, bufferLength: seq * 100, snapshotThroughSeq: seq },
      ],
    });
    push('a1', 1);
    const before = h.read<number>('renderTabsCallCount');
    push('a1', 2);
    assert.equal(h.read('renderTabsCallCount'), before, 'transcript byte counts are not tab metadata');
    h.queryWrap('a2')!.querySelector('.terminal-tab')!.click();
    push('a1', 3);
    push('a2', 4);
    assert.equal(h.read('renderTabsCallCount'), before, 'a local switch and echo need no project redraw');
    assert.ok(h.queryWrap('a2')!.classList.contains('active'));
    assert.ok(!h.queryWrap('a1')!.classList.contains('active'));
    assert.equal(h.mainPane.querySelector('.terminal-session-pane.active')?.getAttribute('data-session-id'), 'a2');

    push('a2', 5, 'Renamed');
    assert.equal(h.read('renderTabsCallCount'), before + 1, 'metadata must still invalidate the projection');
    header(h, 'project:pb').dispatch('click');
    assert.equal(h.queryWrap('b1')!.querySelector('.terminal-tab-title')?.textContent, 'Renamed');
    header(h, 'project:pa').dispatch('click');
    assert.equal(h.getActiveId(), 'a2', 'returning to the project restores the locally selected tab');
  });

  it('does not lose a pending project reassignment when clicking a still-visible tab', async () => {
    const h = await loadManager();
    const a = { id: 'a', name: 'A', state: 'running', ...project('pa', 'alpha') };
    const b = { ...a, id: 'b', name: 'B' };
    h.emitSession({ sessions: [a, b], activeSessionId: 'a' });
    h.assign("setRenderTabsCoalescingMode('raf'); requestAnimationFrame = () => 1");
    h.emitSession({ sessions: [a, { ...b, ...project('pb', 'beta') }], activeSessionId: 'a' });
    h.queryWrap('b')!.querySelector('.terminal-tab')!.click();
    assert.deepEqual(stripIds(h), ['b']);
    assert.ok(header(h, 'project:pb').classList.contains('is-strip-selected'));
  });

  it('switches to a project\'s terminal on a header click instead of opening its Web', async () => {
    const harness = await loadManager();
    seed(harness, [
      { id: 'a1', name: 'A1', state: 'running', ...project('pa', 'alpha') },
      { id: 'b1', name: 'B1', state: 'running', ...project('pb', 'beta') },
    ], 'a1');
    const docked: string[] = [];
    harness.api.projectWeb = async (payload: { op: string; projectId?: string }) => {
      if (payload.op === 'dock' && payload.projectId) docked.push(payload.projectId);
      return { projects: {} };
    };

    header(harness, 'project:pb').dispatch('click');
    await flush();
    assert.strictEqual(harness.getActiveId(), 'b1', 'the header click selects the project\'s terminal');
    assert.deepStrictEqual(stripIds(harness), ['b1'], 'the project\'s terminal is listed in the strip');
    assert.strictEqual(harness.read<boolean>("document.body.classList.contains('is-web-shown')"), false,
      'Web never takes the terminal area on a header click');
    assert.deepStrictEqual(docked, [], 'and no Web Hub is docked for a project that has a terminal');

    const wrap = harness.tabStrip.querySelectorAll('.terminal-tab-wrap')
      .find((el) => el.getAttribute('data-session-id') === 'b1');
    assert.ok(wrap);
    const tab = wrap.querySelector('.terminal-tab');
    assert.ok(tab);
    tab.dispatch('click');
    await flush();
    assert.strictEqual(harness.getActiveId(), 'b1', 'its tab stays the active terminal');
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

  it('opens the one Web Hub window from the toggle, and a Web click selects the project there', async () => {
    const harness = await loadManager();
    const ops: Array<{ op: string; projectId?: string }> = [];
    harness.api.webHub = async (payload: { op: string; projectId?: string }) => {
      ops.push(payload);
      return { open: payload.op === 'open', selectedProjectId: payload.projectId || '', projects: [] };
    };
    seed(harness, [{ id: 'c1', name: 'C1', state: 'running', ...project('pc', 'charlie') }], 'c1');

    const modeBtn = harness.elements.get('btnWebWindowMode');
    assert.ok(modeBtn, 'the header carries the Web Hub toggle');
    assert.strictEqual(modeBtn.getAttribute('aria-pressed'), 'false');
    modeBtn.dispatch('click');
    await flush();
    assert.deepStrictEqual(ops.map((op) => op.op), ['open'], 'the toggle opens the hub window');
    assert.strictEqual(modeBtn.getAttribute('aria-pressed'), 'false', 'Main has not confirmed it open yet');
    harness.emitWebHubState({ open: true, selectedProjectId: '', projects: [] });
    await flush();
    assert.strictEqual(modeBtn.getAttribute('aria-pressed'), 'true', 'the button mirrors Main instead of guessing');
    assert.strictEqual(harness.read<boolean>("document.body.classList.contains('web-window-mode')"), true,
      'the manager drops its own Web entry while the hub owns Web');
    assert.strictEqual(harness.read<boolean>("document.body.classList.contains('is-web-shown')"), false,
      'the manager window never shows a docked Web slot while the hub owns Web');

    header(harness, 'project:pc').dispatch('click');
    await flush();
    assert.deepStrictEqual(ops.map((op) => op.op), ['open'], 'a header click never opens a second Web surface');

    harness.emitWebHubState({ open: false, selectedProjectId: '', projects: [] });
    await flush();
    assert.strictEqual(modeBtn.getAttribute('aria-pressed'), 'false', 'closing the hub flips the button back');
    assert.strictEqual(harness.read<boolean>("document.body.classList.contains('web-window-mode')"), false,
      'the Web entry returns to this window once the hub is closed');
  });

  it('restores the Web entry without covering a terminal that acquired input while the hub was open', async () => {
    const h = await loadManager();
    h.emitSession({ sessions: [{ id: 'a', name: 'A', state: 'running', ...project('pa', 'alpha') }], activeSessionId: 'a' });
    await flush();
    h.renderTabs();
    h.tabStrip.querySelector('.terminal-tab-strip-web')!.click();
    assert.equal(h.read('webSelectedProjectId'), 'pa');
    h.emitWebHubState({open:true});
    const input = h.read<FakeElement>("document.createElement('textarea')");
    input.className = 'xterm-helper-textarea';
    h.mainPane.querySelector('.terminal-session-pane.active')!.appendChild(input);
    input.focus();
    h.emitWebHubState({open:false});
    await flush();
    assert.equal(h.read('webSelectedProjectId'), '');
    assert.equal(h.read('document.activeElement'), input);
    h.tabStrip.querySelector('.terminal-tab-strip-web')!.click();
    assert.equal(h.read('webSelectedProjectId'), 'pa', 'a deliberate Web selection still works');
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

  it('keeps a quiet OMP turn lit across restore, thinking and the output timeout until the run settles', async () => {
    const card = { terminalSessionId: 'a2', state: 'running', stale: false };
    const harness = loadStandalone({ initialState: { ...MANAGER_SIDEBAR_STATE, runCards: [card] } });
    await flush();
    seed(harness, [
      { id: 'a1', name: 'Shell', state: 'running', ...project('pa', 'alpha') },
      { id: 'a2', name: 'OMP', state: 'running', ...project('pa', 'alpha') },
    ], 'a1');
    const tab = harness.queryWrap('a2')!;
    const dot = tab.querySelector('.terminal-tab-status-beacon')!;
    const projectDot = header(harness, 'project:pa').querySelector('[data-role="project-beacon"]')!;
    const expectBusy = (busy: boolean, when: string) => {
      assert.equal(tab.classList.contains('is-streaming'), busy, `tab: ${when}`);
      assert.equal(dot.classList.contains('streaming'), busy, `dot: ${when}`);
      assert.equal(projectDot.classList.contains('streaming'), busy, `project: ${when}`);
      assert.equal(tab.classList.contains('is-completed'), false, `no false completion: ${when}`);
    };
    expectBusy(true, 'restored before any output');
    assert.equal(harness.queryWrap('a1')?.classList.contains('is-streaming'), false, 'a running PTY is not a turn');
    harness.assign('Date.now = () => 100000');
    harness.emitData({ sessionId: 'a2', data: 'Codex: Thinking...\n', seq: 1, generation: 1 });
    harness.assign('Date.now = () => 105001; sessionActivityTracker.tick()');
    expectBusy(true, 'quiet long enough to think');
    harness.assign('Date.now = () => 150002; sessionActivityTracker.tick()');
    expectBusy(true, 'output classifier alone would say completed');
    harness.assign('Date.now = () => 152003; sessionActivityTracker.tick()');
    expectBusy(true, 'silent tool still running');
    harness.emitRunCardState({ runs: [{ ...card, state: 'idle' }] });
    assert.equal(tab.classList.contains('is-streaming'), false);
    assert.equal(projectDot.classList.contains('streaming'), false);
    harness.emitRunCardState({ runs: [card] });
    expectBusy(true, 'a new turn without PTY output');
    harness.emitRunCardState({ runs: [{ ...card, state: 'ended', stale: true }] });
    assert.equal(dot.classList.contains('streaming'), false, 'a stale heartbeat cannot keep the tab lit');
    assert.equal(projectDot.classList.contains('streaming'), false);
  });

  it('uses the same live, waiting and stopped signals on the strip and project without waking a sleeping PTY', async () => {
    const harness = await loadManager();
    seed(harness, [
      { id: 'a1', name: 'OMP', state: 'running', ...project('pa', 'alpha') },
      { id: 'a2', name: 'Parked', state: 'sleeping', ...project('pa', 'alpha') },
      { id: 'a3', name: 'Exited', state: 'exited', ...project('pa', 'alpha') },
    ], 'a1');
    const tab = harness.queryWrap('a1')!;
    const push = (state: string) => harness.emitRunCardState({ runs: [
      { terminalSessionId: 'a1', state },
      { terminalSessionId: 'a2', state: 'running' },
      { terminalSessionId: 'a3', state: 'running' },
    ] });
    push('running');
    assert.ok(tab.classList.contains('is-streaming'));
    assert.ok(harness.queryWrap('a2')?.querySelector('.terminal-tab-status-beacon.sleeping'));
    assert.equal(harness.queryWrap('a3')?.classList.contains('is-streaming'), false);
    harness.assign('Date.now = () => 100000');
    harness.emitData({ sessionId: 'a1', data: 'Codex: working\n', seq: 1, generation: 1 });
    push('waiting_user');
    assert.ok(tab.classList.contains('is-waiting'));
    assert.equal(tab.classList.contains('is-streaming'), false);
    push('running');
    assert.ok(tab.classList.contains('is-streaming'));
    push('ended');
    assert.equal(tab.classList.contains('is-streaming'), false, 'the last chunk must not outlive the turn');
    assert.equal(header(harness, 'project:pa').querySelector('[data-role="project-beacon"]')?.classList.contains('streaming'), false);
    harness.assign('Date.now = () => 101000');
    harness.emitData({ sessionId: 'a1', data: 'shell command output\n', seq: 2, generation: 1 });
    assert.ok(tab.classList.contains('is-streaming'), 'a later shell command can still report activity');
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
