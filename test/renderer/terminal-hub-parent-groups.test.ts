/**
 * The shared manager's parent-folder blocks: projects grouped under the direct parent
 * directory of their workspace folder from `api.listProjects()`.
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

const APPS = 'parent:e:\\work\\apps';
const THEMES = 'parent:e:\\work\\themes\\f1genz';
const OTHER = 'parent:*';

async function loadManager(
  workspaces: Record<string, string> = DEFAULT_WORKSPACES,
  initialState: Record<string, unknown> = {},
  statuses: Record<string, string> = {},
): Promise<StandaloneHarness> {
  const harness = loadStandalone({ initialState: { ...MANAGER_STATE, ...initialState } });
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

const parentHeaders = (harness: StandaloneHarness): FakeElement[] =>
  harness.tabsRoot.querySelectorAll('.terminal-tab-parent-header');

const projectHeader = (harness: StandaloneHarness, project: string): FakeElement => {
  const header = harness.tabsRoot.querySelector(`.terminal-tab-category-header[data-category="project:${project}"]`);
  assert.ok(header, `project header ${project}`);
  return header;
};

const drawnHeaders = (harness: StandaloneHarness): string[] =>
  harness.tabsRoot.children
    .filter((el) => el.classList.contains('terminal-tab-parent-header') || el.classList.contains('terminal-tab-category-header'))
    .map((el) => el.classList.contains('terminal-tab-parent-header')
      ? el.getAttribute('data-parent-key')!
      : el.getAttribute('data-category') || '');

describe('hub parent-folder blocks', () => {
  it('draws one labelled block per direct parent folder, in a stable order', async () => {
    const harness = await loadManager(WORKSPACES);

    const blocks = parentHeaders(harness);
    assert.deepStrictEqual(
      blocks.map((h) => h.getAttribute('data-parent-key')),
      ['parent:d:\\elsewhere', 'parent:e:\\work', APPS, THEMES],
    );
    assert.deepStrictEqual(
      blocks.map((h) => h.querySelector('.terminal-tab-parent-label')?.textContent),
      ['D:\\Elsewhere', 'WORK', 'APPS', 'THEMES › F1GENZ'],
    );
    assert.deepStrictEqual(
      blocks.map((h) => h.title),
      ['D:\\Elsewhere', 'E:\\Work', 'E:\\Work\\apps', 'E:\\Work\\themes\\f1genz'],
    );
    assert.deepStrictEqual(
      blocks.map((h) => h.querySelector('.terminal-tab-parent-count')?.textContent),
      ['1 dự án', '1 dự án', '2 dự án', '2 dự án'],
    );
    assert.deepStrictEqual(blocks.map((h) => h.getAttribute('data-project-count')), ['1', '1', '2', '2']);
    assert.strictEqual(blocks[2]!.querySelector('.terminal-tab-parent-names')?.textContent, 'p1 · p2');
    assert.deepStrictEqual(drawnHeaders(harness), [
      'parent:d:\\elsewhere', 'project:p6',
      'parent:e:\\work', 'project:p5',
      APPS, 'project:p1', 'project:p2',
      THEMES, 'project:p3', 'project:p4',
    ]);
  });

  it('places a project of unknown folder in the trailing KHÁC block', async () => {
    const harness = await loadManager({ ...DEFAULT_WORKSPACES, hub: '' }, {}, { p3: 'LIVE' });
    assert.deepStrictEqual(drawnHeaders(harness), [
      'project:p3',
      APPS, 'project:p1', 'project:p2',
      THEMES, 'project:p4',
      OTHER, 'project:hub',
    ]);
    const other = parentHeaders(harness).find((h) => h.getAttribute('data-parent-key') === OTHER)!;
    assert.strictEqual(other.querySelector('.terminal-tab-parent-label')?.textContent, 'KHÁC');
    assert.strictEqual(other.querySelector('.terminal-tab-parent-count')?.textContent, '1 mục');
    const apps = parentHeaders(harness).find((h) => h.getAttribute('data-parent-key') === APPS)!;
    assert.strictEqual(apps.classList.contains('is-promotion-boundary'), true);

    other.dispatch('click');
    await flush();
    assert.strictEqual(projectHeader(harness, 'hub').classList.contains('is-parent-collapsed'), true);
  });

  describe('collapse', () => {
    it('folds the block with its projects and persists the fold through collapsedCategories', async () => {
      const harness = await loadManager();
      const apps = parentHeaders(harness).find((h) => h.getAttribute('data-parent-key') === APPS)!;
      assert.strictEqual(apps.getAttribute('aria-expanded'), 'true');

      apps.dispatch('click');
      await flush();
      assert.strictEqual(apps.getAttribute('aria-expanded'), 'false');
      assert.strictEqual(projectHeader(harness, 'p1').classList.contains('is-parent-collapsed'), true);
      assert.strictEqual(projectHeader(harness, 'p2').classList.contains('is-parent-collapsed'), true);
      assert.strictEqual(projectHeader(harness, 'p3').classList.contains('is-parent-collapsed'), false);
      const prefs = lastArgs(harness, 'setTerminalTabPrefs')?.[0] as { collapsedCategories?: string[] } | undefined;
      assert.deepStrictEqual(plain(prefs?.collapsedCategories), [APPS]);

      apps.dispatch('click');
      await flush();
      assert.strictEqual(apps.getAttribute('aria-expanded'), 'true');
      const restored = lastArgs(harness, 'setTerminalTabPrefs')?.[0] as { collapsedCategories?: string[] } | undefined;
      assert.deepStrictEqual(plain(restored?.collapsedCategories), []);
    });

    it('opens collapsed when the persisted prefs carry the block key', async () => {
      const harness = await loadManager(DEFAULT_WORKSPACES, {
        terminalTabPrefs: { layout: 'sidebar', sidebarWidth: 240, collapsedCategories: [THEMES] },
      });
      const themes = parentHeaders(harness).find((h) => h.getAttribute('data-parent-key') === THEMES)!;
      assert.strictEqual(themes.getAttribute('aria-expanded'), 'false');
      assert.strictEqual(projectHeader(harness, 'p3').classList.contains('is-parent-collapsed'), true);
    });

    it('keeps the key out of the user group list', async () => {
      const harness = await loadManager();
      assert.strictEqual(harness.read<(key: string) => boolean>('isDerivedGroupKey')(APPS), true);
    });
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

    it('refuses a drop onto a project of another parent folder', async () => {
      const harness = await loadManager();
      const before = projectOrder(harness);

      press(harness, projectHeader(harness, 'p1'));
      release(harness, projectHeader(harness, 'p3'));
      await flush();
      assert.strictEqual(lastArgs(harness, 'setTerminalTabPrefs'), undefined);
      assert.deepStrictEqual(projectOrder(harness), before);

      harness.read<(a: string, b: string, after: boolean) => void>('moveProjectGroup')('project:p1', 'project:p3', true);
      assert.deepStrictEqual(projectOrder(harness), before);
      assert.strictEqual(lastArgs(harness, 'setTerminalTabPrefs'), undefined);
    });

    it('accepts a drop onto a project of the same parent folder and stores the order', async () => {
      const harness = await loadManager();

      press(harness, projectHeader(harness, 'p1'));
      release(harness, projectHeader(harness, 'p2'));
      await flush();
      const prefs = lastArgs(harness, 'setTerminalTabPrefs')?.[0] as { projectOrder?: string[] } | undefined;
      assert.ok(prefs?.projectOrder);
      assert.deepStrictEqual(
        drawnHeaders(harness).filter((k) => k.startsWith('project:')),
        ['project:p2', 'project:p1', 'project:p3', 'project:p4'],
      );
    });

    it('steps Alt+Arrow only among the projects of the same parent folder', async () => {
      const harness = await loadManager();
      const p2 = projectHeader(harness, 'p2');
      p2.dispatch('keydown', { key: 'ArrowDown', altKey: true, target: p2 } as never);
      await flush();
      assert.strictEqual(lastArgs(harness, 'setTerminalTabPrefs'), undefined);

      p2.dispatch('keydown', { key: 'ArrowUp', altKey: true, target: p2 } as never);
      await flush();
      assert.ok(lastArgs(harness, 'setTerminalTabPrefs'));
    });
  });

  describe('live promotion', () => {
    it('lifts a LIVE project above every block and drops it back when no longer LIVE', async () => {
      const harness = await loadManager(DEFAULT_WORKSPACES, {}, { p4: 'LIVE' });
      assert.deepStrictEqual(drawnHeaders(harness), [
        'project:p4',
        APPS, 'project:p1', 'project:p2',
        THEMES, 'project:p3',
      ]);
      assert.strictEqual(projectHeader(harness, 'p4').classList.contains('is-awake-promoted'), true);
      const header = (key: string): FakeElement => parentHeaders(harness).find((h) => h.getAttribute('data-parent-key') === key)!;
      assert.strictEqual(header(APPS).classList.contains('is-promotion-boundary'), true);
      assert.strictEqual(header(THEMES).getAttribute('data-project-count'), '1');

      header(THEMES).dispatch('click');
      await flush();
      assert.strictEqual(projectHeader(harness, 'p3').classList.contains('is-parent-collapsed'), true);
      assert.strictEqual(projectHeader(harness, 'p4').classList.contains('is-parent-collapsed'), false);

      harness.emitProjectWebEvent({
        kind: 'state',
        projects: { p2: { docked: true, tabCount: 2, live: true } },
      });
      await flush();
      assert.strictEqual(projectHeader(harness, 'p2').classList.contains('is-awake-promoted'), true);
    });
  });
});
