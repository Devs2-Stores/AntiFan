import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ProjectDockStore } from '../../src/main/browser/project-dock-store';
import { normalizeDockRect } from '../../src/main/browser/project-window-shell';

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dock-store-')), 'nested', 'docked.json');
}

test('dock preference survives a restart and un-docking is remembered', () => {
  const file = tmpFile();
  const first = new ProjectDockStore(file);
  assert.equal(first.isDocked('p1'), false);
  assert.equal(first.set('p1', true), true);
  assert.equal(first.set('p1', true), false);
  assert.equal(first.set('p2', true), true);
  assert.equal(first.set('p2', false), true);
  const second = new ProjectDockStore(file);
  assert.deepEqual(second.list(), ['p1']);
});

test('a malformed file is an empty set', () => {
  const file = tmpFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{not json');
  assert.deepEqual(new ProjectDockStore(file).list(), []);
  fs.writeFileSync(file, JSON.stringify(['a', 3, '', null, 'b']));
  assert.deepEqual(new ProjectDockStore(file).list(), ['a', 'b']);
});

test('dock rect is rounded and rejects non-finite or negative sizes', () => {
  assert.deepEqual(normalizeDockRect({ x: 10.4, y: 20.6, width: 300.5, height: 200.2 }), { x: 10, y: 21, width: 301, height: 200 });
  assert.equal(normalizeDockRect({ x: 0, y: 0, width: Number.NaN, height: 5 }), null);
  assert.equal(normalizeDockRect({ x: 0, y: 0, width: -1, height: 5 }), null);
});
