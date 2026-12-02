import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { TerminalWriteDispatcher } from '../../src/shared/terminal-write-dispatcher';

class RecordingTerm {
  public writes: string[] = [];
  public write(data: string, callback?: () => void): void {
    this.writes.push(data);
    callback?.();
  }
}

interface Harness {
  dispatcher: TerminalWriteDispatcher;
  advance: (ms: number) => void;
  runImmediates: () => void;
  pendingTimers: () => number;
}

function createHarness(): Harness {
  let clock = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; cb: () => void }>();
  const immediates = new Map<number, () => void>();
  const dispatcher = new TerminalWriteDispatcher({
    now: () => clock,
    requestFrame: (cb) => { const id = ++nextId; immediates.set(id, cb); return id; },
    cancelFrame: (id) => { immediates.delete(id); },
    scheduleImmediate: (cb) => { const id = ++nextId; immediates.set(id, cb); return id; },
    cancelImmediate: (id) => { immediates.delete(id); },
    scheduleTimeout: (cb, delayMs) => { const id = ++nextId; timers.set(id, { at: clock + delayMs, cb }); return id; },
    cancelTimeout: (id) => { timers.delete(id); },
  });
  const runImmediates = (): void => {
    while (immediates.size > 0) {
      const [id, cb] = immediates.entries().next().value as [number, () => void];
      immediates.delete(id);
      cb();
    }
  };
  const advance = (ms: number): void => {
    clock += ms;
    for (const [id, timer] of Array.from(timers.entries())) {
      if (timer.at <= clock) {
        timers.delete(id);
        timer.cb();
      }
    }
    runImmediates();
  };
  return { dispatcher, advance, runImmediates, pendingTimers: () => timers.size };
}

describe('TerminalWriteDispatcher paint coalescing', () => {
  it('paints the first chunk at once and holds later chunks until the window reopens', () => {
    const h = createHarness();
    const term = new RecordingTerm();
    const target = h.dispatcher.createTarget(term);
    h.dispatcher.setCoalesce(target, 250);

    h.dispatcher.queueWrite(target, 'a');
    h.runImmediates();
    assert.deepEqual(term.writes, ['a']);

    h.advance(10);
    h.dispatcher.queueWrite(target, 'b');
    h.dispatcher.queueWrite(target, 'c');
    h.runImmediates();
    assert.deepEqual(term.writes, ['a'], 'chunks inside the window must not paint');

    h.advance(239);
    assert.deepEqual(term.writes, ['a']);
    h.advance(1);
    assert.deepEqual(term.writes, ['a', 'bc'], 'held chunks drain together, in order, when the window reopens');
  });

  it('releases held output as soon as coalescing is turned off', () => {
    const h = createHarness();
    const term = new RecordingTerm();
    const target = h.dispatcher.createTarget(term);
    h.dispatcher.setCoalesce(target, 250);
    h.dispatcher.queueWrite(target, 'a');
    h.runImmediates();
    h.dispatcher.queueWrite(target, 'b');
    h.runImmediates();
    assert.deepEqual(term.writes, ['a']);

    h.dispatcher.setCoalesce(target, 0);
    h.runImmediates();
    assert.deepEqual(term.writes, ['a', 'b']);
    assert.equal(h.pendingTimers(), 0);

    h.dispatcher.queueWrite(target, 'c');
    h.runImmediates();
    assert.deepEqual(term.writes, ['a', 'b', 'c'], 'an uncoalesced target paints immediately again');
  });

  it('cancel drops held output and its pending window', () => {
    const h = createHarness();
    const term = new RecordingTerm();
    const target = h.dispatcher.createTarget(term);
    h.dispatcher.setCoalesce(target, 250);
    h.dispatcher.queueWrite(target, 'a');
    h.runImmediates();
    h.dispatcher.queueWrite(target, 'stale');
    h.runImmediates();

    h.dispatcher.cancel(target);
    assert.equal(h.pendingTimers(), 0);
    h.advance(500);
    assert.deepEqual(term.writes, ['a'], 'output cancelled by a resync must never paint');
  });
});
