import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  TERMINAL_PANE_HOT_RETAIN_MS,
  TERMINAL_PANE_PARK_DELAY_MS,
  selectParkedTerminalPanes,
  type TerminalPaneParkCandidate,
} from '../../src/shared/terminal-pane-parking';

const NOW = 10_000_000;
const sorted = (set: Set<string>) => [...set].sort();

describe('selectParkedTerminalPanes', () => {
  it('never parks a shown pane or one hidden less than the delay', () => {
    const panes: TerminalPaneParkCandidate[] = [
      { id: 'shown', hiddenSinceMs: null },
      { id: 'fresh', hiddenSinceMs: NOW - TERMINAL_PANE_PARK_DELAY_MS + 1 },
    ];
    assert.deepEqual(sorted(selectParkedTerminalPanes(panes, { nowMs: NOW })), []);
  });

  it('parks panes hidden past the hot-retain window but keeps the last-hidden one warm', () => {
    const old = NOW - TERMINAL_PANE_HOT_RETAIN_MS - 1;
    const panes: TerminalPaneParkCandidate[] = [
      { id: 'a', hiddenSinceMs: old - 2 },
      { id: 'b', hiddenSinceMs: old - 1 },
      { id: 'c', hiddenSinceMs: old },
    ];
    assert.deepEqual(sorted(selectParkedTerminalPanes(panes, { nowMs: NOW })), ['a', 'b']);
  });

  it('caps the warm set at the limit, most recently hidden first', () => {
    const panes: TerminalPaneParkCandidate[] = [];
    for (let i = 0; i < 9; i += 1) {
      panes.push({ id: `p${i}`, hiddenSinceMs: NOW - TERMINAL_PANE_PARK_DELAY_MS - i * 1000 });
    }
    // p0..p3 stay (four including the last-hidden p0); p4..p8 are the oldest.
    assert.deepEqual(sorted(selectParkedTerminalPanes(panes, { nowMs: NOW })), ['p4', 'p5', 'p6', 'p7', 'p8']);
  });

  it('breaks a hidden-time tie by activation order, so the pane used last stays', () => {
    const at = NOW - TERMINAL_PANE_PARK_DELAY_MS;
    const panes: TerminalPaneParkCandidate[] = [
      { id: 'used-first', hiddenSinceMs: at, lastActivatedSeq: 1 },
      { id: 'used-last', hiddenSinceMs: at, lastActivatedSeq: 2 },
    ];
    assert.deepEqual(sorted(selectParkedTerminalPanes(panes, { nowMs: NOW, hotRetainLimit: 1 })), ['used-first']);
  });

  it('an exempt pane is never parked and does not take the warm slot', () => {
    const old = NOW - TERMINAL_PANE_HOT_RETAIN_MS - 1;
    const panes: TerminalPaneParkCandidate[] = [
      { id: 'reading-scrollback', hiddenSinceMs: old + 10, exempt: true },
      { id: 'a', hiddenSinceMs: old },
      { id: 'b', hiddenSinceMs: old - 1 },
    ];
    assert.deepEqual(sorted(selectParkedTerminalPanes(panes, { nowMs: NOW })), ['b']);
  });
});
