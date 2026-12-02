import { describe, it, afterEach } from 'node:test';
import * as assert from 'node:assert';
import { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { TerminalManager } from '../../src/main/browser/terminal-manager';

// The reported case: the Leader (terminal-1625) is the selected row, the user closes the
// non-selected worker sf-images-partners (terminal-1782). Another project's rows sit first.
const rows = [
  { id: 't-other-a' }, { id: 'terminal-1625' }, { id: 'terminal-1700' },
  { id: 'terminal-1782' }, { id: 'terminal-1800' },
];
const owners: Record<string, string> = {
  't-other-a': 'project:other', 'terminal-1625': 'project:leader', 'terminal-1700': 'project:leader',
  'terminal-1782': 'project:leader', 'terminal-1800': 'project:leader',
};

// Test seam over a private method and the singleton accessor.
const tmSeam = TerminalManager as unknown as { getInstance: unknown };
const realGet = tmSeam.getInstance;
afterEach(() => { tmSeam.getInstance = realGet; });

function setup(active: string, selected: Record<number, string>) {
  const switched: string[] = [];
  tmSeam.getInstance = () => ({
    listSessions: () => rows,
    getActiveSessionId: () => active,
    switchSession: async (id: string) => { switched.push(id); return true; },
  });
  const map = new Map<number, string>(Object.entries(selected).map(([k, v]) => [Number(k), v]));
  const fake = {
    windowSelectedSession: map,
    sessionOwnerKey: (id: string) => owners[id],
    rememberWindowSession: (s: number, id: string) => { map.set(s, id); },
  };
  const run = (id: string) => (NativeTabHost.prototype as unknown as { retargetSelectionBeforeClose(this: typeof fake, id: string): void }).retargetSelectionBeforeClose.call(fake, id);
  return { map, switched, run };
}

describe('retargetSelectionBeforeClose', () => {
  it('closing a non-selected worker leaves the Leader selection and the active row alone', () => {
    const { map, switched, run } = setup('terminal-1625', { 7: 'terminal-1625' });
    run('terminal-1782');
    assert.equal(map.get(7), 'terminal-1625');
    assert.deepEqual(switched, []);
  });

  it('closing the selected worker moves selection to its same-project neighbour, never another project', () => {
    const { map, switched, run } = setup('terminal-1782', { 7: 'terminal-1782', 8: 'terminal-1625' });
    run('terminal-1782');
    assert.equal(map.get(7), 'terminal-1800');
    assert.equal(map.get(8), 'terminal-1625');
    assert.deepEqual(switched, ['terminal-1800']);
  });
});
