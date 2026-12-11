/**
 * Closing a terminal tab must never move the project on screen. Main re-picks the active
 * session when the active one closes, and picks the first session of the whole list; the
 * renderer therefore chooses the successor inside the closed tab's own project group and
 * selects it before the close is sent.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type StandaloneHarness } from './standalone-harness';

const flush = async (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

const project = (id: string, folder: string) => ({
  ownerKey: `project:${id}`,
  folderKey: `e:\\work\\${folder}`,
  folderLabel: folder,
  folderPath: `E:\\Work\\${folder}`,
});

interface Row { id: string; [k: string]: unknown }

/** A fake main: records switches, and on close re-picks like TerminalManager.closeSession. */
async function setup(list: Row[], active: string): Promise<{ harness: StandaloneHarness; switched: string[]; closed: string[] }> {
  const harness = loadStandalone({
    initialState: {
      projectWindow: { owner: { kind: 'unassigned' }, title: 'Unassigned' },
      terminalTabPrefs: { layout: 'sidebar', sidebarWidth: 240 },
    },
  });
  await flush();
  harness.api.listProjects = async () => ({ candidates: [], stored: [
    { projectId: 'pa', name: 'ALPHA', workspacePath: 'E:\Work\alpha', status: 'LIVE' },
    { projectId: 'pb', name: 'BETA', workspacePath: 'E:\Work\beta', status: 'LIVE' },
  ] });
  await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
  const switched: string[] = [];
  const closed: string[] = [];
  let rows = [...list];
  let mainActive = active;
  harness.api.switchTerminal = async (id: string) => { switched.push(id); mainActive = id; return true; };
  harness.api.closeTerminal = async (id: string) => {
    closed.push(id);
    rows = rows.filter((r) => r.id !== id);
    if (mainActive === id) mainActive = rows[0]?.id ?? '';
    harness.emitSession({ sessions: rows, activeSessionId: mainActive });
    return true;
  };
  harness.setSessions(rows);
  harness.setActiveId(active);
  harness.renderTabs();
  return { harness, switched, closed };
}

const stripIds = (h: StandaloneHarness): string[] =>
  h.tabStrip.querySelectorAll('.terminal-tab-wrap').map((el) => el.getAttribute('data-session-id') ?? '');

const closeTab = async (h: StandaloneHarness, id: string): Promise<void> => {
  const wrap = h.tabStrip.querySelectorAll('.terminal-tab-wrap').find((el) => el.getAttribute('data-session-id') === id);
  assert.ok(wrap, `tab ${id} in the strip`);
  const button = wrap.querySelector('.terminal-tab-close');
  assert.ok(button, 'close button');
  button.dispatch('click');
  await flush();
};

const shownGroup = (h: StandaloneHarness): string => h.read<string>('stripShownGroupKey');

// Another project sits FIRST in the global list: that is where main's pick would land.
const base = (): Row[] => [
  { id: 'z1', name: 'Z1', state: 'running', ...project('pz', 'zeta') },
  { id: 'L1', name: 'Leader', state: 'running', leader: true, ...project('pd', 'devs2') },
  { id: 'L2', name: 'Other', state: 'running', ...project('pd', 'devs2') },
  { id: 'W1', name: 'sf-images', state: 'running', workerOf: 'L1', ...project('pb', 'beta') },
];

describe('Closing a terminal tab keeps the project', () => {
  it('closing an inactive tab changes neither project nor active tab', async () => {
    const { harness, closed } = await setup(base(), 'L1');
    await closeTab(harness, 'L2');
    assert.deepStrictEqual(closed, ['L2']);
    assert.strictEqual(harness.getActiveId(), 'L1');
    assert.strictEqual(shownGroup(harness), 'project:pd');
    assert.deepStrictEqual(stripIds(harness), ['L1']);
  });

  it('closing the active tab selects a neighbour of the same project, not the first session overall', async () => {
    const { harness, switched } = await setup(base(), 'L1');
    await closeTab(harness, 'L1');
    assert.deepStrictEqual(switched, ['L2'], 'successor is chosen inside the group');
    assert.strictEqual(harness.getActiveId(), 'L2');
    assert.strictEqual(shownGroup(harness), 'project:pd');
    assert.deepStrictEqual(stripIds(harness), ['L2']);
  });

  it('a worker lives in its own project: closing it stays there, not in the Leader\'s', async () => {
    const { harness, closed } = await setup(base(), 'W1');
    assert.strictEqual(shownGroup(harness), 'project:pb');
    assert.deepStrictEqual(stripIds(harness), ['W1']);
    await closeTab(harness, 'W1');
    assert.deepStrictEqual(closed, ['W1']);
    assert.strictEqual(shownGroup(harness), 'project:pb', 'the worker project is not abandoned for the Leader\'s');
    assert.deepStrictEqual(stripIds(harness), []);
  });

  it('closing the last tab of a project keeps that project shown, empty', async () => {
    const rows: Row[] = [
      { id: 'z1', name: 'Z1', state: 'running', ...project('pz', 'zeta') },
      { id: 'a1', name: 'A1', state: 'running', ...project('pa', 'alpha') },
    ];
    const { harness } = await setup(rows, 'a1');
    await closeTab(harness, 'a1');
    assert.strictEqual(shownGroup(harness), 'project:pa', 'the project is not abandoned for zeta');
    assert.deepStrictEqual(stripIds(harness), []);
  });
});
