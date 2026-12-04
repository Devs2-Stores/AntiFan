/**
 * Per-project appearance (colour + star) and Web Hub selection on the shared manager's headers.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, pickHeaderMenuItem, type StandaloneHarness } from './standalone-harness';

const flush = async (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

const lastArgs = (harness: StandaloneHarness, name: string): unknown[] | undefined =>
  harness.apiCallArgs.filter((entry) => entry.name === name).at(-1)?.args;

const MANAGER_STATE = {
  projectWindow: { owner: { kind: 'unassigned' }, title: 'Unassigned' },
};

const PROJECTS = [
  {
    projectId: 'p1',
    name: 'x',
    workspacePath: 'E:\\Work\\x',
    color: '#ff8800',
    starred: true,
    status: 'DEAD',
  },
  {
    projectId: 'p2',
    name: 'y',
    workspacePath: 'E:\\Work\\y',
    color: '',
    starred: false,
    status: 'DEAD',
  },
];

async function loadManagerWithProjects(stored: unknown[] = PROJECTS): Promise<StandaloneHarness> {
  const harness = loadStandalone({ initialState: MANAGER_STATE });
  harness.api.listProjects = async () => ({ candidates: [], stored });
  harness.api.setProjectAppearance = async (payload: unknown) => {
    const patch = payload as { projectId: string; starred?: boolean; color?: string | null };
    return {
      status: 'UPDATED',
      projectId: patch.projectId,
      color: typeof patch.color === 'string' ? patch.color : '#ff8800',
      starred: typeof patch.starred === 'boolean' ? patch.starred : true,
    };
  };
  await flush();
  await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
  harness.renderTabs();
  harness.apiCalls.length = 0;
  harness.apiCallArgs.length = 0;
  return harness;
}

describe('hub project appearance', () => {
  it('wears the project id, star state and colour on the project header', async () => {
    const harness = await loadManagerWithProjects();

    const header = harness.tabsRoot.querySelector('.terminal-tab-category-header[data-project-id="p1"]');
    assert.ok(header);
    assert.strictEqual(header.getAttribute('data-project-id'), 'p1');
    assert.strictEqual(header.classList.contains('is-project-starred'), true);

    const star = header.querySelector('[data-role="project-star"]');
    assert.ok(star);
    assert.strictEqual(star.getAttribute('aria-pressed'), 'true');
    assert.strictEqual(star.textContent, '★');

    const color = header.querySelector('[data-role="project-color"]');
    assert.ok(color);
    assert.strictEqual(color.value, '#ff8800');
    assert.strictEqual(header.querySelector('.terminal-tab-category-label')?.style.color, '#ff8800');
  });

  it('writes the star flip through Main when the header menu toggles it', async () => {
    const harness = await loadManagerWithProjects();
    const header = harness.tabsRoot.querySelector('.terminal-tab-category-header[data-project-id="p1"]');
    assert.ok(header);
    pickHeaderMenuItem(harness, header, 'Bỏ đánh dấu sao');
    await flush();

    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(lastArgs(harness, 'setProjectAppearance'))),
      [{ projectId: 'p1', starred: false }],
    );
    assert.strictEqual(header.classList.contains('is-project-starred'), false);
  });

  it('selects the project Web Hub on click and offers Web actions without terminal counts in right-click menu', async () => {
    const harness = await loadManagerWithProjects();
    const header = harness.tabsRoot.querySelector('.terminal-tab-category-header[data-project-id="p1"]');
    assert.ok(header);
    header.dispatch('click');
    await flush();

    assert.strictEqual(lastArgs(harness, 'openProject'), undefined);
    assert.strictEqual(harness.read<boolean>("document.body.classList.contains('is-web-shown')"), true);
    assert.strictEqual(header.classList.contains('is-strip-selected'), true);
    assert.strictEqual(header.getAttribute('aria-current'), 'true');

    const labels = pickHeaderMenuItem(harness, header, 'Mở dự án này');
    await flush();
    assert.ok(labels.includes('Mở Web tab'));
    assert.ok(!labels.some((label) => /terminal/i.test(label)), 'no terminal count or action in menu');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(lastArgs(harness, 'openProject'))), ['p1']);
  });

  it('reorders project sections with Alt+Arrow and persists the order through Main', async () => {
    const harness = await loadManagerWithProjects();
    const keys = () => JSON.parse(JSON.stringify(harness.read<() => string[]>('currentProjectKeys')()));
    assert.deepStrictEqual(keys(), ['project:p1', 'project:p2']);

    const first = harness.tabsRoot.querySelector('.terminal-tab-category-header[data-category="project:p1"]');
    assert.ok(first);
    assert.strictEqual(first.classList.contains('is-project-draggable'), true);
    first.dispatch('keydown', { key: 'ArrowDown', altKey: true, target: first } as never);
    await flush();

    assert.deepStrictEqual(keys(), ['project:p2', 'project:p1']);
    const prefs = JSON.parse(JSON.stringify(lastArgs(harness, 'setTerminalTabPrefs'))) as Array<{ projectOrder?: string[] }>;
    assert.deepStrictEqual(prefs[0]?.projectOrder, ['p2', 'p1']);
  });

  it('writes a picked colour through setProjectAppearance', async () => {
    const harness = await loadManagerWithProjects();
    const header = harness.tabsRoot.querySelector('.terminal-tab-category-header[data-project-id="p1"]');
    assert.ok(header);
    const color = header.querySelector('[data-role="project-color"]');
    assert.ok(color);
    color.value = '#22d3ee';
    color.dispatch('change');
    await flush();

    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(lastArgs(harness, 'setProjectAppearance'))),
      [{ projectId: 'p1', color: '#22d3ee' }],
    );
  });

  describe('live project promotion & pointer freeze', () => {
    const shownOrder = (harness: StandaloneHarness): string[] =>
      harness.tabsRoot.querySelectorAll('.terminal-tab-category-header[data-group-kind="project"]')
        .map((h) => h.getAttribute('data-category') || '');
    const storedOrder = (harness: StandaloneHarness): string[] =>
      JSON.parse(JSON.stringify(harness.read<() => string[]>('currentProjectKeys')()));

    it('holds promotion while pointer is over sidebar and applies on pointerleave', async () => {
      const harness = await loadManagerWithProjects([
        { projectId: 'p1', name: 'p1', workspacePath: 'E:\\Work\\p1', status: 'DEAD' },
        { projectId: 'p2', name: 'p2', workspacePath: 'E:\\Work\\p2', status: 'DEAD' },
      ]);
      assert.deepStrictEqual(shownOrder(harness), ['project:p1', 'project:p2']);

      harness.tabsRoot.dispatch('pointerenter');
      harness.emitProjectWebEvent({
        kind: 'state',
        projects: { p2: { docked: true, tabCount: 1, live: true } },
      });
      assert.deepStrictEqual(shownOrder(harness), ['project:p1', 'project:p2']);

      harness.tabsRoot.dispatch('pointerleave');
      assert.deepStrictEqual(shownOrder(harness), ['project:p2', 'project:p1']);
      assert.deepStrictEqual(storedOrder(harness), ['project:p1', 'project:p2']);
    });

    it('steps Alt+Arrow within the promoted block and never across its boundary', async () => {
      const harness = await loadManagerWithProjects([
        { projectId: 'p1', name: 'p1', workspacePath: 'E:\\Work\\p1', status: 'DEAD' },
        { projectId: 'p2', name: 'p2', workspacePath: 'E:\\Work\\p2', status: 'LIVE' },
        { projectId: 'p3', name: 'p3', workspacePath: 'E:\\Work\\p3', status: 'LIVE' },
      ]);
      assert.deepStrictEqual(shownOrder(harness), ['project:p2', 'project:p3', 'project:p1']);

      const p3 = harness.tabsRoot.querySelector('.terminal-tab-category-header[data-category="project:p3"]');
      assert.ok(p3);
      p3.dispatch('keydown', { key: 'ArrowDown', altKey: true, target: p3 } as never);
      await flush();
      assert.strictEqual(lastArgs(harness, 'setTerminalTabPrefs'), undefined);

      p3.dispatch('keydown', { key: 'ArrowUp', altKey: true, target: p3 } as never);
      await flush();
      assert.deepStrictEqual(shownOrder(harness), ['project:p3', 'project:p2', 'project:p1']);
      assert.deepStrictEqual(storedOrder(harness), ['project:p1', 'project:p3', 'project:p2']);
    });
  });
});
