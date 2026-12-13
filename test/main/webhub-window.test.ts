import assert from 'node:assert/strict';
import test from 'node:test';

import { WebHubWindow } from '../../src/main/browser/webhub-window';
import type { DockHost, ProjectWindowShell } from '../../src/main/browser/project-window-shell';
import type { WebHubState } from '../../src/shared/contracts';

/**
 * The hub's rules are about which project's pages it holds and who gets told, not about pixels:
 * a fake window and fake shells prove them without an Electron app.
 */
function fakeWindow(id = 7) {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  let onClosed: (() => void) | undefined;
  const win = {
    id,
    webContents: {
      id,
      send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
    },
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 860 }),
    once: () => undefined,
    on: (event: string, listener: () => void) => {
      if (event === 'closed') onClosed = listener;
    },
    show: () => undefined,
    close: () => onClosed?.(),
    loadFile: async () => undefined,
  };
  return { win, sent };
}

function fakeShell(options: { dock?: boolean } = {}) {
  const calls: string[] = [];
  const shell = {
    docked: options.dock ?? true,
    dockInto: (host: DockHost, rect: { width: number; height: number }) => {
      calls.push(`dock ${host.guests.size >= 0 ? 'host' : 'none'} ${rect.width}x${rect.height}`);
      host.guests.add(shell as unknown as ProjectWindowShell);
      return true;
    },
    undock: () => {
      calls.push('undock');
    },
  };
  return { shell: shell as unknown as ProjectWindowShell, calls };
}

const PROJECTS = [
  { projectId: 'p-b', name: 'Beta', tabCount: 2 },
  { projectId: 'p-a', name: 'Alpha', tabCount: 0 },
];

function makeHub(overrides: { shellFails?: boolean; waitForShell?: (id: string) => Promise<void> | undefined } = {}) {
  const states: WebHubState[] = [];
  const { win } = fakeWindow();
  const shells = new Map<string, { shell: ProjectWindowShell; calls: string[] }>();
  const hub = new WebHubWindow({
    listProjects: () => PROJECTS,
    liveShell: (projectId) => shells.get(projectId)?.shell,
    ensureShell: async (projectId) => {
      if (overrides.shellFails) return undefined;
      const pending = overrides.waitForShell?.(projectId);
      if (pending) await pending;
      const made = fakeShell();
      shells.set(projectId, made);
      return made.shell;
    },
    manage: () => undefined,
    onStateChanged: (state) => states.push(state),
    createWindow: () => win as never,
  });
  return { hub, shells, states, win };
}

test('opening the hub reports it open with every project listed', async () => {
  const { hub, states } = makeHub();
  const state = await hub.open();
  assert.equal(state.open, true);
  assert.deepEqual(state.projects.map((p) => p.projectId), ['p-b', 'p-a']);
  assert.equal(states.at(-1)?.open, true);
  assert.equal(hub.isOpen, true);
});

test('selecting a project docks that project pages into the hub window', async () => {
  const { hub } = makeHub();
  await hub.open();
  await hub.select('p-a');
  hub.placeSlot({ x: 236, y: 0, width: 1044, height: 860 });
  const state = hub.state();
  assert.equal(state.selectedProjectId, 'p-a');
});

test('a project with no live shell is created on demand, once', async () => {
  const { hub, shells } = makeHub();
  await hub.open();
  await hub.select('p-a');
  await hub.select('p-a');
  assert.equal(shells.size, 1);
});

test('switching projects hands the first project\'s pages back before the second is taken', async () => {
  const { hub, shells } = makeHub();
  await hub.open();
  await hub.select('p-a');
  const first = shells.get('p-a');
  await hub.select('p-b');
  assert.ok(first && first.calls.includes('undock'));
});

test('closing the hub releases the docked project so its pages return to their own window', async () => {
  const { hub, shells, states } = makeHub();
  await hub.open();
  await hub.select('p-a');
  hub.close();
  assert.equal(hub.isOpen, false);
  assert.equal(hub.state().selectedProjectId, '');
  assert.ok(shells.get('p-a')?.calls.includes('undock'));
  assert.equal(states.at(-1)?.open, false);
});

test('a project whose shell cannot be created docks nothing and still closes cleanly', async () => {
  const { hub } = makeHub({ shellFails: true });
  await hub.open();
  await hub.select('p-a');
  assert.equal(hub.state().selectedProjectId, 'p-a');
  hub.close();
  assert.equal(hub.isOpen, false);
});

test('keeps the newest Web project visible when an older selection finishes loading', async () => {
  const slow = Promise.withResolvers<void>();
  const { hub, shells } = makeHub({ waitForShell: id => id === 'p-a' ? slow.promise : undefined });
  await hub.open();
  hub.placeSlot({ x: 0, y: 34, width: 1280, height: 826 });
  const older = hub.select('p-a');
  await hub.select('p-b');
  slow.resolve();
  await older;

  assert.equal(hub.state().selectedProjectId, 'p-b');
  assert.deepEqual(shells.get('p-a')?.calls, []);
  assert.deepEqual(shells.get('p-b')?.calls, ['dock host 1280x826']);
  hub.close();
  assert.ok(shells.get('p-b')?.calls.includes('undock'));
});

test('does not dock a pending selection into a Web Hub that was closed and reopened', async () => {
  const slow = Promise.withResolvers<void>();
  const { hub, shells } = makeHub({ waitForShell: id => id === 'p-a' ? slow.promise : undefined });
  await hub.open();
  const older = hub.select('p-a');
  hub.close();
  await hub.open();
  hub.placeSlot({ x: 0, y: 34, width: 1280, height: 826 });
  slow.resolve();
  await older;

  assert.equal(hub.state().selectedProjectId, '');
  assert.deepEqual(shells.get('p-a')?.calls, []);
});

test('closing from the title bar notifies the Terminal Manager to restore Web', async () => {
  const { hub, shells, states, win } = makeHub();
  await hub.open('p-a');
  win.close();
  assert.equal(states.at(-1)?.open, false);
  assert.equal(states.at(-1)?.selectedProjectId, '');
  assert.ok(shells.get('p-a')?.calls.includes('undock'));
});
