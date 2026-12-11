/**
 * Hidden terminal panes give up their xterm once hidden long enough (policy in
 * src/shared/terminal-pane-parking.ts): the shown pane, the last-hidden pane and a pane whose
 * reader scrolled back stay built, and a parked session gets its pane back on activation.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type StandaloneHarness } from './standalone-harness';

const flush = async (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

const LIST = ['p1', 'p2', 'p3'].map((id) => ({ id, name: id, state: 'running', buffer: `out ${id}` }));
const HOUR = 60 * 60_000;

async function showEach(harness: StandaloneHarness, ids: string[]): Promise<void> {
  for (const id of ids) {
    harness.setSessions(LIST);
    harness.setActiveId(id);
    harness.syncTerminalPool(LIST, id);
    await flush();
  }
}

// Arrays built inside the vm context fail deepStrictEqual against this realm's arrays.
const pooledIds = (harness: StandaloneHarness): string[] => Array.from(harness.read<string[]>('[...rawTerminalPool.keys()].sort()'));
const sweep = (harness: StandaloneHarness, nowMs: number): string[] =>
  Array.from(harness.read<(now: number) => string[]>('sweepParkedTerminalPanes')(nowMs));

describe('Renderer hidden terminal pane parking', () => {
  it('parks long-hidden panes but keeps the shown and the last-hidden ones', async () => {
    const harness = loadStandalone();
    await flush();
    await showEach(harness, ['p1', 'p2', 'p3']);
    assert.deepEqual(pooledIds(harness), ['p1', 'p2', 'p3']);

    const parked = sweep(harness, Date.now() + HOUR);
    assert.deepEqual(parked, ['p1']);
    assert.deepEqual(pooledIds(harness), ['p2', 'p3']);
    assert.equal(harness.mainPane.querySelectorAll('.terminal-session-pane').length, 2);
  });

  it('leaves a pane whose reader scrolled back alone', async () => {
    const harness = loadStandalone();
    await flush();
    await showEach(harness, ['p1', 'p2', 'p3']);
    harness.assign("rawTerminalPool.get('p1').isUserScrolledUp = true;");
    assert.deepEqual(sweep(harness, Date.now() + HOUR), []);
  });

  it('rebuilds a parked session\'s pane when it is shown again, keeping its split layout', async () => {
    const harness = loadStandalone();
    await flush();
    await showEach(harness, ['p1', 'p2', 'p3']);
    harness.assign("sessionSplitRatios.set('p1', 0.3);");
    sweep(harness, Date.now() + HOUR);
    assert.ok(!pooledIds(harness).includes('p1'));
    assert.equal(harness.read<number>("sessionSplitRatios.get('p1')"), 0.3);

    await showEach(harness, ['p1']);
    assert.ok(pooledIds(harness).includes('p1'), 'activation builds the pane again');
    assert.equal(harness.read<boolean>("rawTerminalPool.get('p1').paneEl.classList.contains('active')"), true);
  });
});
