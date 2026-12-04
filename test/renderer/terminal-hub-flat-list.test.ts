/**
 * The shared manager's project list is flat: one row per project from `api.listProjects()`,
 * in the stored order, with LIVE projects lifted to the top. Folder clustering lives in Orca,
 * so the sidebar draws no parent-folder headers and ordering is never scoped to a folder.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type FakeElement, type StandaloneHarness } from './standalone-harness';

const flush = async (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

const lastArgs = (harness: StandaloneHarness, name: string): unknown[] | undefined =>
  harness.apiCallArgs.filter((entry) => entry.name === name).at(-1)?.args;

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const MANAGER_STATE = {
  projectWindow: { owner: { kind: 'unassigned' }, title: 'Unassigned' },
};

const WORKSPACES: Record<string, string> = {
  p1: 'E:\\Work\\apps\\AntiFan',
  p2: 'E:\\Work\\apps\\Other',
  p3: 'E:\\Work\\themes\\f1genz\\Lux Shoes',
  p4: 'E:\\Work\\themes\\f1genz\\Garden',
  p5: 'E:\\Work\\FigForYou',
  p6: 'D:\\Elsewhere\\site',
};

const DEFAULT_WORKSPACES: Record<string, string> = {
  p1: WORKSPACES.p1!,
  p2: WORKSPACES.p2!,
  p3: WORKSPACES.p3!,
  p4: WORKSPACES.p4!,
};

async function loadManager(
  workspaces: Record<string, string> = DEFAULT_WORKSPACES,
  initialState: Record<string, unknown> = {},
  statuses: Record<string, string> = {},
  localStorage: Record<string, string> = {},
): Promise<StandaloneHarness> {
  const harness = loadStandalone({ initialState: { ...MANAGER_STATE, ...initialState }, localStorage });
  harness.api.listProjects = async () => ({
    candidates: [],
    stored: Object.entries(workspaces).map(([projectId, workspacePath]) => ({
      projectId,
      name: projectId,
      workspacePath,
      status: statuses[projectId] || 'DEAD',
      color: '',
      starred: false,
    })),
  });
  await flush();
  await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
  harness.renderTabs();
  harness.apiCalls.length = 0;
  harness.apiCallArgs.length = 0;
  return harness;
}

const projectHeader = (harness: StandaloneHarness, project: string): FakeElement => {
  const header = harness.tabsRoot.querySelector(`.terminal-tab-category-header[data-category="project:${project}"]`);
  assert.ok(header, `project header ${project}`);
  return header;
};

const drawnHeaders = (harness: StandaloneHarness): string[] =>
  harness.tabsRoot.children
    .filter((el) => el.classList.contains('terminal-tab-category-header'))
    .map((el) => el.getAttribute('data-category') || '');

describe('hub flat project list', () => {
  it('draws one row per project in stored order and no folder headers at all', async () => {
    const harness = await loadManager(WORKSPACES);

    assert.deepStrictEqual(drawnHeaders(harness), [
      'project:p1', 'project:p2', 'project:p3', 'project:p4', 'project:p5', 'project:p6',
    ]);
    assert.deepStrictEqual(harness.tabsRoot.querySelectorAll('.terminal-tab-parent-header'), []);
    assert.strictEqual(harness.tabsRoot.querySelector('[data-parent-key]'), null);
    assert.strictEqual(harness.read<(key: string) => boolean>('isDerivedGroupKey')('parent:e:\\work\\apps'), false);
  });

  it('lifts a LIVE project above the rest and promotes a second one when it wakes', async () => {
    const harness = await loadManager(DEFAULT_WORKSPACES, {}, { p4: 'LIVE' });
    assert.deepStrictEqual(drawnHeaders(harness), [
      'project:p4', 'project:p1', 'project:p2', 'project:p3',
    ]);
    assert.strictEqual(projectHeader(harness, 'p4').classList.contains('is-awake-promoted'), true);

    harness.emitProjectWebEvent({
      kind: 'state',
      projects: { p2: { docked: true, tabCount: 2, live: true } },
    });
    await flush();
    assert.strictEqual(projectHeader(harness, 'p2').classList.contains('is-awake-promoted'), true);
    assert.deepStrictEqual(drawnHeaders(harness).slice(0, 2), ['project:p4', 'project:p2']);
  });

  it('drops an idle mirror of a promoted project folder', async () => {
    const harness = await loadManager(
      {
        liveTop: 'E:\\Work\\apps\\AntiFan',
        mirrorDup: 'E:\\Work\\apps\\AntiFan',
        idleTheme: 'E:\\Work\\themes\\f1genz\\Garden',
      },
      {},
      { liveTop: 'LIVE', mirrorDup: 'DEAD', idleTheme: 'DEAD' },
    );

    assert.deepStrictEqual(drawnHeaders(harness), ['project:liveTop', 'project:idleTheme']);
    assert.strictEqual(
      harness.tabsRoot.querySelector('.terminal-tab-category-header[data-project-id="mirrorDup"]'),
      null,
    );
  });

  describe('ordering', () => {
    const press = (harness: StandaloneHarness, header: FakeElement): void => {
      header.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 10, clientY: 10, target: header } as never);
      harness.dispatchWindowPointer('pointermove', { pointerId: 1, clientX: 40, clientY: 40 });
    };
    const release = (harness: StandaloneHarness, over: FakeElement | null): void => {
      harness.setElementFromPoint(over);
      harness.dispatchWindowPointer('pointerup', { pointerId: 1, clientX: 40, clientY: 200 });
    };
    const projectOrder = (harness: StandaloneHarness): string[] =>
      plain(harness.read<() => string[]>('currentProjectKeys')());

    it('accepts a drop across folders and stores the order', async () => {
      const harness = await loadManager();

      press(harness, projectHeader(harness, 'p1'));
      release(harness, projectHeader(harness, 'p3'));
      await flush();
      const prefs = lastArgs(harness, 'setTerminalTabPrefs')?.[0] as { projectOrder?: string[] } | undefined;
      assert.ok(prefs?.projectOrder, 'a cross-folder drag must persist an order');

      harness.read<(a: string, b: string, after: boolean) => void>('moveProjectGroup')('project:p1', 'project:p3', true);
      assert.deepStrictEqual(projectOrder(harness), ['project:p2', 'project:p3', 'project:p1', 'project:p4']);
    });

    it('steps Alt+Arrow across the whole list, not just one folder', async () => {
      const harness = await loadManager();
      const p2 = projectHeader(harness, 'p2');
      p2.dispatch('keydown', { key: 'ArrowDown', altKey: true, target: p2 } as never);
      await flush();
      assert.ok(lastArgs(harness, 'setTerminalTabPrefs'), 'stepping past a folder boundary must reorder');
      assert.deepStrictEqual(projectOrder(harness), ['project:p1', 'project:p3', 'project:p2', 'project:p4']);
    });
  });
});