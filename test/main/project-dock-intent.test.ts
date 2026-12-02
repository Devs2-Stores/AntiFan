import assert from 'node:assert/strict';
import test from 'node:test';
import { dockWithIntent, ProjectDockIntent } from '../../src/main/browser/project-dock-intent';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

test('a hide that lands while the project window is still being created cancels the dock', async () => {
  const intent = new ProjectDockIntent();
  const gate = deferred();
  const applied: string[] = [];
  const pending = dockWithIntent(intent, 'A', () => gate.promise, () => applied.push('A'));
  intent.clear('A');
  gate.resolve();
  assert.equal(await pending, false);
  assert.deepEqual(applied, []);
});

test('a slow dock of A never undocks or overrides a later dock of B', async () => {
  const intent = new ProjectDockIntent();
  const gateA = deferred();
  const gateB = deferred();
  const applied: string[] = [];
  const a = dockWithIntent(intent, 'A', () => gateA.promise, () => applied.push('A'));
  const b = dockWithIntent(intent, 'B', () => gateB.promise, () => applied.push('B'));
  gateB.resolve();
  assert.equal(await b, true);
  gateA.resolve();
  assert.equal(await a, false);
  assert.deepEqual(applied, ['B']);
});

test('a late hide of A does not drop the wanted B', () => {
  const intent = new ProjectDockIntent();
  intent.want('A');
  intent.want('B');
  intent.clear('A');
  assert.equal(intent.isWanted('B'), true);
});
