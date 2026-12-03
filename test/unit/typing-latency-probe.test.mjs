import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const typingLatency = require('../../src/renderer/typing-latency.js');
const { TypingLatencyProbe, summarizeLatencies, percentile, MAX_PENDING_KEYS } = typingLatency;

describe('percentile', () => {
  it('uses nearest-rank on a sorted list and answers null when empty', () => {
    assert.equal(percentile([], 0.5), null);
    assert.equal(percentile([7], 0.99), 7);
    assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
    assert.equal(percentile([1, 2, 3, 4], 0.9), 4);
    assert.equal(percentile([1, 2, 3, 4], 0), 1);
  });
});

describe('summarizeLatencies', () => {
  it('reports count/min/p50/p90/p99/max without mutating the input', () => {
    const input = [40, 10, 30, 20];
    const summary = summarizeLatencies(input);
    assert.deepEqual(input, [40, 10, 30, 20]);
    assert.equal(summary.count, 4);
    assert.equal(summary.min, 10);
    assert.equal(summary.p50, 20);
    assert.equal(summary.p90, 40);
    assert.equal(summary.max, 40);
  });

  it('answers nulls for an empty window', () => {
    assert.deepEqual(summarizeLatencies([]), {
      count: 0,
      min: null,
      p50: null,
      p90: null,
      p99: null,
      max: null,
    });
  });
});

describe('TypingLatencyProbe', () => {
  function makeProbe(startClock = 1_000) {
    const clock = { now: startClock };
    const probe = new TypingLatencyProbe({ now: () => clock.now, dispatcher: null });
    return { probe, clock };
  }

  it('measures echo latency from keydown to the next parsed output slice', () => {
    const { probe, clock } = makeProbe();
    probe.start();
    probe.noteKeyDown(1_000);
    clock.now = 1_040;
    probe.noteOutput();
    probe.noteKeyDown(1_100);
    clock.now = 1_400;
    probe.noteOutput();

    const report = probe.report();
    assert.equal(report.keys.count, 2);
    assert.equal(report.keys.matched, 2);
    assert.equal(report.keys.unmatched, 0);
    assert.equal(report.echo.count, 2);
    assert.equal(report.echo.min, 40);
    assert.equal(report.echo.max, 300);
    probe.stop();
  });

  it('keeps the pending queue bounded and counts what it dropped', () => {
    const { probe } = makeProbe();
    probe.start();
    for (let i = 0; i < MAX_PENDING_KEYS + 6; i += 1) probe.noteKeyDown(1_000 + i);
    const report = probe.report();
    assert.equal(report.keys.count, MAX_PENDING_KEYS + 6);
    assert.equal(report.keys.matched, 0);
    assert.equal(report.keys.unmatched, MAX_PENDING_KEYS + 6, 'dropped and still-waiting keys both count as unmatched');
    probe.stop();
  });

  it('ignores output when no keystroke is waiting', () => {
    const { probe } = makeProbe();
    probe.start();
    probe.noteOutput();
    probe.noteOutput();
    assert.equal(probe.report().echo.count, 0);
    probe.stop();
  });

  it('stops attributing keystrokes to output after stop', () => {
    const { probe, clock } = makeProbe();
    probe.start();
    probe.noteKeyDown(1_000);
    probe.stop();
    clock.now = 2_000;
    probe.noteOutput();
    assert.equal(probe.report().echo.count, 0);
    assert.equal(probe.report().running, false);
  });

  it('reports dispatcher health when a dispatcher is attached', () => {
    const clock = { now: 5_000 };
    const dispatcher = {
      setOutputArrivalObserver() {},
      readOutputHealth: () => ({ slices: 12, chars: 900, capHits: 0, peakQueueChars: 300 }),
    };
    const probe = new TypingLatencyProbe({ now: () => clock.now, dispatcher });
    probe.start();
    const report = probe.report();
    assert.deepEqual(report.output, { slices: 12, chars: 900, capHits: 0, peakQueueChars: 300 });
    assert.equal(report.census, null, 'no document in this runtime');
    probe.stop();
  });
});
