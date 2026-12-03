/**
 * A Leader's workers open as tabs beside the Leader, wherever their own folder is. The manager
 * draws the projects they work in indented under the Leader's section, and names the worker's
 * project on its tab. Both are derived from the live `workerOf` stamp: nothing is stored.
 *
 * Drives the real shipped `src/renderer/standalone.js` inside the shared vm harness.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type FakeElement, type StandaloneHarness } from './standalone-harness';

const flush = async (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

const WORKSPACES: Record<string, string> = {
  p1: 'E:\\Work\\apps\\AntiFan',
  p2: 'E:\\Work\\apps\\Other',
  p3: 'E:\\Work\\apps\\Third',
};

async function loadManager(): Promise<StandaloneHarness> {
  const harness = loadStandalone({ initialState: { projectWindow: { owner: { kind: 'unassigned' }, title: 'Unassigned' } } });
  harness.api.listProjects = async () => ({
    candidates: [],
    stored: Object.entries(WORKSPACES).map(([projectId, workspacePath]) => ({
      projectId, name: projectId, workspacePath, status: 'LIVE', color: '', starred: false,
    })),
  });
  await flush();
  await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
  harness.assign("terminalTabLayout = 'sidebar';");
  return harness;
}

const row = (id: string, project: string, extra: Record<string, unknown> = {}) => ({
  id, name: id, state: 'running', ownerKey: `project:${project}`,
  folderKey: `${WORKSPACES[project]!.toLowerCase()}\\sub`, folderLabel: project,
  folderPath: `${WORKSPACES[project]}\\sub`,
  ...extra,
});

const seed = (harness: StandaloneHarness, list: unknown[], active: string): void => {
  harness.setSessions(list);
  harness.setActiveId(active);
  harness.renderTabs();
};

const header = (harness: StandaloneHarness, project: string): FakeElement => {
  const el = harness.tabsRoot.querySelector(`.terminal-tab-category-header[data-category="project:${project}"]`);
  assert.ok(el, `project header ${project}`);
  return el;
};

const drawn = (harness: StandaloneHarness): string[] =>
  harness.tabsRoot.children
    .filter((el) => el.classList.contains('terminal-tab-category-header'))
    .map((el) => el.getAttribute('data-category') || '');

const nested = (harness: StandaloneHarness, project: string): boolean =>
  header(harness, project).classList.contains('is-leader-nested');

describe('hub Leader nesting', () => {
  it('draws the worker project indented right under the Leader project', async () => {
    const harness = await loadManager();
    seed(harness, [
      row('lead', 'p1', { leader: true }),
      row('w1', 'p2', { workerOf: 'lead' }),
    ], 'lead');
    assert.equal(nested(harness, 'p2'), true);
    assert.equal(nested(harness, 'p1'), false);
    const order = drawn(harness);
    assert.equal(order.indexOf('project:p2'), order.indexOf('project:p1') + 1, order.join(','));
  });

  it('files the worker row under the Leader section and names its project on the tab', async () => {
    const harness = await loadManager();
    seed(harness, [
      row('lead', 'p1', { leader: true }),
      row('w1', 'p2', { workerOf: 'lead' }),
    ], 'lead');
    const chip = harness.tabStrip.querySelector('.terminal-tab-worker-project');
    assert.ok(chip, 'worker chip');
    assert.equal(chip.textContent, 'p2');
    assert.equal(harness.tabStrip.querySelectorAll('.terminal-tab-worker-project').length, 1);
  });

  it('draws no chip for a worker whose project is the Leader project', async () => {
    const harness = await loadManager();
    seed(harness, [
      row('lead', 'p1', { leader: true }),
      row('w1', 'p1', { workerOf: 'lead' }),
    ], 'lead');
    assert.equal(harness.tabStrip.querySelectorAll('.terminal-tab-worker-project').length, 0);
    assert.equal(nested(harness, 'p2'), false);
  });

  it('jumps to the worker tab in the Leader strip when the nested header is chosen', async () => {
    const harness = await loadManager();
    seed(harness, [
      row('lead', 'p1', { leader: true }),
      row('w1', 'p2', { workerOf: 'lead' }),
      row('w2', 'p3', { workerOf: 'lead' }),
    ], 'lead');
    harness.read<(key: string) => void>('selectStripGroup')('project:p3');
    assert.equal(harness.read<string>('activeId'), 'w2');
    assert.equal(harness.read<string>('stripShownGroupKey'), 'project:p1');
    harness.read<(key: string) => void>('selectStripGroup')('project:p2');
    assert.equal(harness.read<string>('activeId'), 'w1');
  });

  it('does not nest a project that also holds terminals of its own', async () => {
    const harness = await loadManager();
    seed(harness, [
      row('lead', 'p1', { leader: true }),
      row('w1', 'p2', { workerOf: 'lead' }),
      row('own', 'p2'),
    ], 'lead');
    assert.equal(nested(harness, 'p2'), false);
  });

  it('dissolves the nesting when the Leader mark is gone', async () => {
    const harness = await loadManager();
    seed(harness, [
      row('lead', 'p1', { leader: true }),
      row('w1', 'p2', { workerOf: 'lead' }),
    ], 'lead');
    assert.equal(nested(harness, 'p2'), true);
    seed(harness, [
      row('lead', 'p1'),
      row('w1', 'p2', { workerOf: 'lead' }),
    ], 'lead');
    assert.equal(nested(harness, 'p2'), false);
  });

  it('keeps several worker projects of one Leader together, in order', async () => {
    const harness = await loadManager();
    seed(harness, [
      row('lead', 'p1', { leader: true }),
      row('w1', 'p2', { workerOf: 'lead' }),
      row('w2', 'p3', { workerOf: 'lead' }),
    ], 'lead');
    assert.equal(nested(harness, 'p2'), true);
    assert.equal(nested(harness, 'p3'), true);
    const order = drawn(harness);
    const at = order.indexOf('project:p1');
    assert.deepEqual(order.slice(at + 1, at + 3).sort(), ['project:p2', 'project:p3']);
  });
});
