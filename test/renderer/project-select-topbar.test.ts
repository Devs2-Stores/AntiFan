/**
 * Top-bar Project Select trigger, dropdown overlay IPC, search/keyboard/context-menu flows,
 * and CSS outline rule enforcement on standalone.css.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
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
  terminalTabPrefs: { layout: 'sidebar', sidebarWidth: 380 },
};

const PROJECTS = [
  { projectId: 'devs2', name: 'devs2', workspacePath: 'E:\\Work\\themes\\devs2', color: '#34d399', status: 'LIVE' },
  { projectId: 'antifan', name: 'AntiFan', workspacePath: 'E:\\Work\\apps\\AntiFan', color: '#38bdf8', status: 'LIVE' },
  { projectId: 'apps', name: 'apps', workspacePath: 'E:\\Work\\apps', color: '#94a3b8', status: 'DEAD' },
];

async function loadManager(): Promise<{ harness: StandaloneHarness; projectWebRequests: Array<Record<string, unknown>> }> {
  const projectWebRequests: Array<Record<string, unknown>> = [];
  const harness = loadStandalone({ initialState: MANAGER_STATE });
  harness.api.listProjects = async () => ({ candidates: [], stored: PROJECTS });
  harness.api.projectWeb = async (payload?: Record<string, unknown>) => {
    if (payload) projectWebRequests.push(payload);
    if (payload?.op === 'state') {
      return {
        projects: {
          devs2: { docked: false, tabCount: 2, live: true, awakeCount: 2 },
          antifan: { docked: true, tabCount: 1, live: true, awakeCount: 1 },
          apps: { docked: false, tabCount: 0, live: false, awakeCount: 0 },
        },
        select: 'antifan',
      };
    }
    return {
      projects: {
        devs2: { docked: payload?.projectId === 'devs2', tabCount: 2, live: true, awakeCount: 2 },
        antifan: { docked: payload?.projectId === 'antifan', tabCount: 1, live: true, awakeCount: 1 },
        apps: { docked: payload?.projectId === 'apps', tabCount: 0, live: false, awakeCount: 0 },
      },
    };
  };
  await flush();
  await harness.read<() => Promise<boolean>>('ensureProjectAppearance')();
  harness.renderTabs();
  return { harness, projectWebRequests };
}

function trigger(harness: StandaloneHarness): FakeElement {
  return harness.elements.get('projectSelectTrigger')!;
}

function popover(harness: StandaloneHarness): FakeElement {
  return harness.elements.get('projectSelectPopover')!;
}

describe('Project Select top bar & dropdown overlay', () => {
  it('syncs active project name, color, live dot, tab count, and path hint onto the top-bar Select trigger', async () => {
    const { harness } = await loadManager();
    const label = harness.elements.get('projectSelectLabel')!;
    const dot = harness.elements.get('projectSelectDot')!;
    const count = harness.elements.get('projectSelectCount')!;
    const hint = harness.elements.get('projectSelectPathHint')!;

    assert.strictEqual(label.textContent, 'AntiFan');
    assert.strictEqual(label.style.color, '#38bdf8');
    assert.strictEqual(dot.classList.contains('is-live'), true);
    assert.strictEqual(count.textContent, '1');
    assert.strictEqual(count.hidden, false);
    assert.strictEqual(hint.textContent, 'E:\\Work\\apps\\AntiFan');
    assert.strictEqual(hint.hidden, false);
    assert.strictEqual(trigger(harness).getAttribute('data-project-id'), 'antifan');

    // Selecting an idle 0-tab project updates dot & hides count pill cleanly.
    harness.tabsRoot.querySelector('.terminal-tab-category-header[data-project-id="apps"]')!.dispatch('click');
    await flush();
    assert.strictEqual(label.textContent, 'apps');
    assert.strictEqual(dot.classList.contains('is-live'), false);
    assert.strictEqual(count.hidden, true);
  });

  it('toggles overlay via op:overlay without hiding/undocking Web Hub, and closes on selection or Escape', async () => {
    const { harness, projectWebRequests } = await loadManager();
    projectWebRequests.length = 0;

    // Open dropdown
    trigger(harness).dispatch('click');
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), true);
    assert.strictEqual(trigger(harness).getAttribute('aria-expanded'), 'true');
    assert.strictEqual(harness.elements.get('projectSelectBackdrop')!.hidden, false);
    assert.strictEqual(harness.read<boolean>("document.documentElement.classList.contains('is-web-overlay')"), true);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(projectWebRequests)), [{ op: 'overlay', active: true }]);

    // Selecting another project docks it and closes the dropdown without sending op:hide.
    projectWebRequests.length = 0;
    harness.tabsRoot.querySelector('.terminal-tab-category-header[data-project-id="devs2"]')!.dispatch('click');
    await flush();
    const afterSelectReqs: Array<Record<string, unknown>> = projectWebRequests;
    assert.strictEqual(popover(harness).classList.contains('is-open'), false);
    assert.strictEqual(trigger(harness).getAttribute('aria-expanded'), 'false');
    assert.strictEqual(harness.read<boolean>("document.documentElement.classList.contains('is-web-overlay')"), false);
    assert.strictEqual(afterSelectReqs.some((r) => r.op === 'hide'), false);
    assert.strictEqual(afterSelectReqs.some((r) => r.op === 'dock' && r.projectId === 'devs2'), true);
    assert.strictEqual(afterSelectReqs.some((r) => r.op === 'overlay' && r.active === false), true);
    assert.strictEqual(harness.elements.get('projectSelectLabel')!.textContent, 'devs2');
    assert.strictEqual(harness.elements.get('projectSelectCount')!.textContent, '2');
  });

  it('keeps active trigger label steady while searching inside dropdown, clears query first on Escape, then closes dropdown', async () => {
    const { harness } = await loadManager();
    trigger(harness).dispatch('click');
    await flush();

    const searchInput = harness.tabsRoot.querySelector('.terminal-tab-search-input')!;
    searchInput.value = 'devs';
    searchInput.dispatch('input');
    await flush();

    // Trigger still displays active project ('AntiFan'), not empty!
    assert.strictEqual(harness.elements.get('projectSelectLabel')!.textContent, 'AntiFan');

    // First Escape clears search while keeping dropdown open.
    searchInput.dispatch('keydown', { key: 'Escape' });
    await flush();
    assert.strictEqual(searchInput.value, '');
    assert.strictEqual(popover(harness).classList.contains('is-open'), true);

    // Second Escape closes dropdown and returns focus to trigger.
    searchInput.dispatch('keydown', { key: 'Escape' });
    await flush();
    assert.strictEqual(popover(harness).classList.contains('is-open'), false);
    assert.strictEqual(trigger(harness).getAttribute('aria-expanded'), 'false');
  });

  it('opens the project context menu on right-click of the top-bar Select trigger', async () => {
    const { harness, projectWebRequests } = await loadManager();
    projectWebRequests.length = 0;

    trigger(harness).dispatch('contextmenu', { clientX: 220, clientY: 20 });
    await flush();

    const menuItems = harness.queryAll('.context-item[role="menuitem"]').map((el) => el.textContent);
    assert.ok(menuItems.includes('Mở Web tab'));
    assert.ok(menuItems.includes('Đổi màu dự án…'));
    assert.ok(menuItems.includes('Mở dự án này'));
    assert.ok(menuItems.includes('Xóa dự án khỏi danh sách'));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(projectWebRequests)), [{ op: 'overlay', active: true }]);
  });

  it('keeps standalone.css free of non-none CSS outline declarations and preserves global outline reset', () => {
    const cssPath = path.resolve(__dirname, '../../../src/renderer/standalone.css');
    const raw = fs.readFileSync(cssPath, 'utf8');
    const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(clean, /\*,\s*\*::before,\s*\*::after,\s*:focus,\s*:focus-visible,\s*:focus-within\s*\{\s*outline:\s*none;/);
    const nonNoneOutlines = [...clean.matchAll(/(?:^|[;\s{])outline\s*:\s*([^;]+);/gi)]
      .map((m) => (m[1] || '').trim().toLowerCase())
      .filter((val) => val !== 'none' && val !== '0' && val !== '0px');
    assert.deepStrictEqual(nonNoneOutlines, [], `standalone.css must not declare non-none outline: ${nonNoneOutlines.join(', ')}`);
  });
});
