/**
 * Header restart button (Renderer): the owner's own force restart sends one request to Main,
 * stays disabled while Main is answering so a double click cannot queue two restarts, and
 * comes back when the owner cancels the confirmation.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type StandaloneHarness } from './standalone-harness';

const MANAGER_STATE = {
  projectWindow: { owner: { kind: 'unassigned' }, title: 'Unassigned' },
  terminalTabPrefs: { layout: 'sidebar', sidebarWidth: 240 },
};

/** Lets the listener's awaited IPC reply settle and re-enable the button. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
};

function restartButton(harness: StandaloneHarness) {
  const button = harness.elements.get('btnRestartApp');
  assert.ok(button, 'the header declares the restart button');
  return button;
}

describe('header restart button', () => {
  it('sends one restart request per click and re-enables itself when the owner cancels', async () => {
    const harness = loadStandalone({ initialState: MANAGER_STATE, contextMenuActions: [] });
    let calls = 0;
    const answer = Promise.withResolvers<{ ok: boolean; cancelled?: boolean }>();
    harness.api.restartAntiFan = () => {
      calls += 1;
      return answer.promise;
    };
    const button = restartButton(harness);
    button.dispatch('click');
    button.dispatch('click');
    assert.equal(calls, 1, 'a second click while Main answers does not queue another restart');
    assert.equal(button.getAttribute('disabled'), 'disabled');
    answer.resolve({ ok: false, cancelled: true });
    await flush();
    assert.equal(button.getAttribute('disabled'), null, 'cancelling gives the button back');
    button.dispatch('click');
    assert.equal(calls, 2);
  });

  it('does nothing when the preload has no restart function', () => {
    const harness = loadStandalone({ initialState: MANAGER_STATE, contextMenuActions: [] });
    const button = restartButton(harness);
    assert.doesNotThrow(() => button.dispatch('click'));
  });
});
