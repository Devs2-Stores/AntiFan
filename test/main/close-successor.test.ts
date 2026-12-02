import test from 'node:test';
import assert from 'node:assert/strict';
import { pickCloseSuccessor } from '../../src/main/browser/close-successor';

// The reported case: the Leader's project holds the Leader (terminal-1625) and its workers; other
// projects sit first in the global list. Closing a worker used to select listSessions()[0].
const rows = [
  { id: 't-other-a' },
  { id: 't-other-b' },
  { id: 'terminal-1625' },
  { id: 'terminal-1700' },
  { id: 'terminal-1782' },
  { id: 'terminal-1800' },
];
const owners: Record<string, string> = {
  't-other-a': 'project:other', 't-other-b': 'project:other',
  'terminal-1625': 'project:leader', 'terminal-1700': 'project:leader',
  'terminal-1782': 'project:leader', 'terminal-1800': 'project:leader',
};
const ownerOf = (id: string) => owners[id];

test('closing a worker selects its neighbour in the same project, not the first global row', () => {
  assert.equal(pickCloseSuccessor(rows, 'terminal-1782', ownerOf), 'terminal-1800');
});

test('the last row of a project falls back to its previous neighbour', () => {
  assert.equal(pickCloseSuccessor(rows, 'terminal-1800', ownerOf), 'terminal-1782');
});

test('rows leaving with the closing leader are not chosen', () => {
  const leaves = (id: string) => id === 'terminal-1700' || id === 'terminal-1782' || id === 'terminal-1800';
  assert.equal(pickCloseSuccessor(rows, 'terminal-1625', ownerOf, leaves), 't-other-a');
});

test('splits are never chosen', () => {
  const withSplit = [{ id: 'a' }, { id: 'a-split', splitOf: 'a' }, { id: 'b' }];
  assert.equal(pickCloseSuccessor(withSplit, 'a', () => 'p'), 'b');
});
