import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OutputBatcher,
  DAEMON_OUTPUT_FLUSH_MS,
  DAEMON_INTERACTIVE_MAX_CHARS,
  DAEMON_INTERACTIVE_WINDOW_MS,
  type OutputBatcherOptions,
} from '../../../src/main/terminal-daemon/output-batcher';
import type { TerminalDataPayload } from '../../../src/shared/contracts';

function harness(overrides: Partial<OutputBatcherOptions> = {}) {
  let clock = 0;
  let pendingTimer: (() => void) | null = null;
  let armedTimerMs: number | null = null;
  const out: TerminalDataPayload[] = [];
  const batcher = new OutputBatcher((p) => out.push(p), {
    flushMs: 8,
    maxChars: 10,
    now: () => clock,
    setTimer: (fn, ms) => { pendingTimer = fn; armedTimerMs = ms; return 1; },
    clearTimer: () => { pendingTimer = null; armedTimerMs = null; },
    ...overrides,
  });
  return {
    batcher,
    out,
    advance(ms: number) { clock += ms; },
    fire() { const fn = pendingTimer; pendingTimer = null; armedTimerMs = null; fn?.(); },
    timerArmed() { return pendingTimer !== null; },
    lastTimerMs() { return armedTimerMs; },
  };
}

const chunk = (seq: number, data = 'x', generation = 1): TerminalDataPayload => ({ sessionId: 's1', data, seq, generation });

test('a chunk after a quiet flush window is emitted immediately so echo never waits', () => {
  const h = harness();
  h.batcher.push(chunk(1, 'a'));
  assert.deepEqual(h.out.map((p) => p.data), ['a']);
  h.advance(8);
  h.batcher.push(chunk(2, 'b'));
  assert.deepEqual(h.out.map((p) => p.data), ['a', 'b']);
  assert.equal(h.timerArmed(), false);
});

test('steady-cadence output still emits immediately when a gap exceeds flushMs', () => {
  // Regression pin: the immediate-emit gate must compare against flushMs, not
  // the adaptive window. At a steady ~9 ms cadence the adaptive window grows
  // to ~14 ms; the old gate (`>= win`) batched every chunk even though each
  // arrived past flushMs, so echo always paid an extra coalesce delay.
  const h = harness();
  for (let i = 1; i <= 6; i++) {
    h.batcher.push(chunk(i, String(i)));
    h.advance(9);
  }
  assert.deepEqual(h.out.map((p) => p.data), ['1', '2', '3', '4', '5', '6']);
  assert.equal(h.timerArmed(), false);
});

test('chunks inside the flush window coalesce into one payload with a contiguous seq range', () => {
  const h = harness();
  h.batcher.push(chunk(1, 'a'));
  h.advance(1);
  h.batcher.push(chunk(2, 'b'));
  h.batcher.push(chunk(3, 'c'));
  assert.equal(h.out.length, 1);
  h.fire();
  assert.deepEqual(h.out[1], { sessionId: 's1', data: 'bc', seq: 3, fromSeq: 2, throughSeq: 3, generation: 1 });
});

test('a batch reaching maxChars flushes without waiting for the timer', () => {
  const h = harness();
  h.batcher.push(chunk(1, 'a'));
  h.batcher.push(chunk(2, '12345'));
  h.batcher.push(chunk(3, '67890'));
  assert.equal(h.out.length, 2);
  assert.equal(h.out[1]?.data, '1234567890');
  assert.equal(h.out[1]?.throughSeq, 3);
});

test('a generation change emits the old batch first and never merges generations', () => {
  const h = harness();
  h.batcher.push(chunk(1, 'a', 1));
  h.batcher.push(chunk(2, 'b', 1));
  h.batcher.push(chunk(1, 'z', 2));
  h.fire();
  assert.deepEqual(h.out.slice(1).map((p) => [p.generation, p.fromSeq, p.throughSeq, p.data]), [[1, 2, 2, 'b'], [2, 1, 1, 'z']]);
});

test('already-coalesced input keeps its full range when merged', () => {
  const h = harness();
  h.batcher.push({ sessionId: 's1', data: 'ab', seq: 2, fromSeq: 1, throughSeq: 2, generation: 1 });
  h.batcher.push({ sessionId: 's1', data: 'cd', seq: 4, fromSeq: 3, throughSeq: 4, generation: 1 });
  h.batcher.push({ sessionId: 's1', data: 'ef', seq: 6, fromSeq: 5, throughSeq: 6, generation: 1 });
  h.fire();
  assert.deepEqual(h.out.map((p) => [p.fromSeq, p.throughSeq, p.seq, p.data]), [[1, 2, 2, 'ab'], [3, 6, 6, 'cdef']]);
});

test('sessions batch independently: a quiet session is not held behind a busy one', () => {
  const h = harness();
  h.batcher.push(chunk(1, 'a'));
  h.batcher.push(chunk(2, 'b'));
  h.batcher.push({ sessionId: 's2', data: 'k', seq: 1, generation: 1 });
  assert.deepEqual(h.out.map((p) => [p.sessionId, p.data]), [['s1', 'a'], ['s2', 'k']]);
});

test('flushSession and forget drain pending output before a lifecycle event without loss', () => {
  const h = harness();
  const sent = ['a', 'b', 'c', 'd'];
  sent.forEach((d, i) => h.batcher.push(chunk(i + 1, d)));
  h.batcher.flushSession('s1');
  assert.equal(h.out.map((p) => p.data).join(''), sent.join(''));
  assert.equal(h.out.at(-1)?.throughSeq, 4);
  assert.equal(h.timerArmed(), false);
  h.batcher.push(chunk(5, 'e'));
  h.batcher.forget('s1');
  assert.equal(h.out.map((p) => p.data).join(''), 'abcde');
  h.batcher.push(chunk(6, 'f'));
  assert.equal(h.out.at(-1)?.data, 'f', 'a forgotten session starts idle again');
});

test('default flush cycle is 4 ms and interactive defaults are 1024 chars / 100 ms', () => {
  assert.equal(DAEMON_OUTPUT_FLUSH_MS, 4);
  assert.equal(DAEMON_INTERACTIVE_MAX_CHARS, 1024);
  assert.equal(DAEMON_INTERACTIVE_WINDOW_MS, 100);

  let clock = 0;
  let pendingTimer: (() => void) | null = null;
  let armedMs: number | null = null;
  const out: TerminalDataPayload[] = [];
  const batcher = new OutputBatcher((p) => out.push(p), {
    now: () => clock,
    setTimer: (fn, ms) => { pendingTimer = fn; armedMs = ms; return 1; },
    clearTimer: () => { pendingTimer = null; },
  });

  batcher.push(chunk(1, 'a'));
  clock += 3;
  batcher.push(chunk(2, 'b'));
  assert.equal(out.length, 1);
  assert.equal(armedMs, 4);
  const fn = pendingTimer!;
  pendingTimer = null;
  fn();
  assert.deepEqual(out.map((p) => p.data), ['a', 'b']);

  clock += 4;
  batcher.push(chunk(3, 'c'));
  assert.deepEqual(out.map((p) => p.data), ['a', 'b', 'c']);
  assert.equal(pendingTimer, null);
});

test('typing-lane output flushes immediately during an active stream when no batch is pending', () => {
  let lastInput: number | undefined;
  const h = harness({ getLastInputAt: () => lastInput });
  h.batcher.push(chunk(1, 'a'));
  h.advance(1);
  lastInput = 1;
  h.batcher.push(chunk(2, 'e'));
  assert.equal(h.timerArmed(), false);
  assert.deepEqual(h.out[1], { sessionId: 's1', data: 'e', seq: 2, fromSeq: 2, throughSeq: 2, generation: 1 });
});

test('typing-lane output flushes pending same-generation batch together to keep byte order and seq', () => {
  let lastInput: number | undefined;
  const h = harness({ maxChars: 100, getLastInputAt: () => lastInput });
  h.batcher.push(chunk(1, 'a'));
  h.advance(1);
  h.batcher.push(chunk(2, 'agent-'));
  assert.equal(h.out.length, 1);
  assert.equal(h.timerArmed(), true);

  h.advance(1);
  lastInput = 2;
  h.batcher.push(chunk(3, 'k'));
  assert.equal(h.timerArmed(), false);
  assert.deepEqual(h.out[1], { sessionId: 's1', data: 'agent-k', seq: 3, fromSeq: 2, throughSeq: 3, generation: 1 });
});

test('typing-lane output across a generation boundary emits old batch before new chunk', () => {
  let lastInput: number | undefined;
  const h = harness({ getLastInputAt: () => lastInput });
  h.batcher.push(chunk(1, 'a', 1));
  h.advance(1);
  h.batcher.push(chunk(2, 'b', 1));
  assert.equal(h.timerArmed(), true);

  h.advance(1);
  lastInput = 2;
  h.batcher.push(chunk(1, 'z', 2));
  assert.equal(h.timerArmed(), false);
  assert.deepEqual(
    h.out.slice(1).map((p) => [p.generation, p.fromSeq, p.throughSeq, p.seq, p.data]),
    [[1, 2, 2, 2, 'b'], [2, 1, 1, 1, 'z']],
  );
});

test('typing-lane size boundary flushes < 1024 chars and batches >= 1024 chars', () => {
  const h = harness({ maxChars: 4096, getLastInputAt: () => 0 });
  h.batcher.push(chunk(1, 'init'));
  h.advance(1);
  h.batcher.push(chunk(2, 'x'.repeat(1023)));
  assert.equal(h.out.length, 2);
  assert.equal(h.out[1]?.data.length, 1023);
  assert.equal(h.timerArmed(), false);

  h.advance(1);
  h.batcher.push(chunk(3, 'y'.repeat(1024)));
  assert.equal(h.out.length, 2);
  assert.equal(h.timerArmed(), true);
  h.fire();
  assert.equal(h.out.length, 3);
  assert.equal(h.out[2]?.data.length, 1024);
});

test('typing-lane 100 ms window boundary and clock-rollback guard', () => {
  let lastInput: number | undefined;
  const h = harness({ getLastInputAt: () => lastInput });
  h.batcher.push(chunk(1, 'init'));

  h.advance(1);
  lastInput = 1;
  h.batcher.push(chunk(2, 'at0'));
  assert.equal(h.out.length, 2);
  assert.equal(h.timerArmed(), false);

  lastInput = 10;
  h.advance(108);
  h.batcher.push(chunk(3, 'stream'));
  assert.equal(h.out.length, 3);

  h.advance(1);
  h.batcher.push(chunk(4, 'at100'));
  assert.equal(h.out.length, 4);
  assert.equal(h.timerArmed(), false);

  h.advance(1);
  h.batcher.push(chunk(5, 'at101'));
  assert.equal(h.out.length, 4);
  assert.equal(h.timerArmed(), true);
  h.fire();
  assert.equal(h.out.length, 5);
  assert.equal(h.out[4]?.data, 'at101');

  h.advance(89);
  lastInput = 250;
  h.batcher.push(chunk(6, 's'));
  assert.equal(h.out.length, 6);

  h.advance(1);
  h.batcher.push(chunk(7, 'back'));
  assert.equal(h.out.length, 6);
  assert.equal(h.timerArmed(), true);
});

test('typing-lane flushes only the session with recent input without disturbing other pending sessions', () => {
  const lastInputs = new Map<string, number>();
  const h = harness({ maxChars: 100, getLastInputAt: (id) => lastInputs.get(id) });
  h.batcher.push({ sessionId: 's1', data: 'a1', seq: 1, generation: 1 });
  h.batcher.push({ sessionId: 's2', data: 'a2', seq: 1, generation: 1 });

  h.advance(1);
  h.batcher.push({ sessionId: 's1', data: 'p1', seq: 2, generation: 1 });
  h.batcher.push({ sessionId: 's2', data: 'p2', seq: 2, generation: 1 });
  assert.equal(h.out.length, 2);
  assert.equal(h.timerArmed(), true);

  h.advance(1);
  lastInputs.set('s1', 2);
  h.batcher.push({ sessionId: 's1', data: 'k', seq: 3, generation: 1 });
  assert.equal(h.out.length, 3);
  assert.deepEqual(h.out[2], { sessionId: 's1', data: 'p1k', seq: 3, fromSeq: 2, throughSeq: 3, generation: 1 });
  assert.equal(h.timerArmed(), true);

  h.fire();
  assert.equal(h.out.length, 4);
  assert.deepEqual(h.out[3], { sessionId: 's2', data: 'p2', seq: 2, fromSeq: 2, throughSeq: 2, generation: 1 });
});
