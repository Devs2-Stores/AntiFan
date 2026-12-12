import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type FakeTerminal, type StandaloneHarness } from './standalone-harness';
import { TerminalWriteDispatcher } from '../../src/shared/terminal-write-dispatcher';

const flush = async (times = 6): Promise<void> => {
  for (let i = 0; i < times; i++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const ackCallsFor = (harness: StandaloneHarness, sessionId: string) =>
  harness.apiCallArgs
    .filter((call) => call.name === 'ackTerminalChunk' && (call.args[0] as { sessionId?: string })?.sessionId === sessionId)
    .map((call) => call.args[0] as { seq: number; generation: number });

function installResetSpy(term: FakeTerminal): { getCount: () => number } {
  let count = 0;
  const origReset = term.reset.bind(term);
  term.reset = () => {
    count += 1;
    origReset();
  };
  return { getCount: () => count };
}

function setupTwoLivePanes(harness: StandaloneHarness, initialBuffer = 'initial-s2\n', initialSeq = 10) {
  const fullBufferCalls: string[] = [];
  let nextBufferResponse = { buffer: initialBuffer, snapshotThroughSeq: initialSeq };

  (harness.api as unknown as { getFullBuffer: unknown }).getFullBuffer = async (sessionId: string) => {
    fullBufferCalls.push(sessionId);
    if (sessionId === 's-2') return nextBufferResponse;
    return { buffer: 'initial-s1\n', snapshotThroughSeq: 1 };
  };

  const sessions = [
    { id: 's-1', name: 'Tab 1', state: 'running', buffer: 'initial-s1\n', snapshotThroughSeq: 1, sessionGeneration: 1 },
    { id: 's-2', name: 'Tab 2', state: 'running', buffer: initialBuffer, snapshotThroughSeq: initialSeq, sessionGeneration: 1 },
  ];
  harness.setSessions(sessions);
  harness.setActiveId('s-2');
  harness.emitSession({ sessions, activeSessionId: 's-2' });

  return {
    sessions,
    fullBufferCalls,
    setNextBufferResponse(buffer: string, snapshotThroughSeq: number) {
      nextBufferResponse = { buffer, snapshotThroughSeq };
    },
  };
}

describe('Hidden pane delta hydration & [terminal-switch] telemetry', () => {
  it('keeps the final output unacknowledged until the last xterm slice is consumed', async () => {
    const h = loadStandalone();
    await flush();
    setupTwoLivePanes(h);
    await flush();
    const dispatcher = new TerminalWriteDispatcher({ maxSliceChars: 16, requestFrame: () => 1, cancelFrame: () => {},
      scheduleImmediate: () => 2, cancelImmediate: () => {} });
    h.read<{ globalTerminalWriteDispatcher: TerminalWriteDispatcher }>('window').globalTerminalWriteDispatcher = dispatcher;
    const pane = h.read<{ writeTarget: ReturnType<TerminalWriteDispatcher['createTarget']>; lastAckedSeq: number }>("rawTerminalPool.get('s-2')");
    const term = h.terminals.at(-1)!;
    const start = term.writes.length;
    const text = '123456789012345\r\nDòng cuối: ế\x1b[0m';
    h.emitData({ sessionId: 's-2', data: text, seq: 11, generation: 1 });
    assert.ok(pane.lastAckedSeq < 11);
    for (let i = 0; i < 4 && pane.writeTarget.writeQueue.length; i++) dispatcher.flushWrite(pane.writeTarget);
    assert.equal(term.writes.slice(start).join(''), text);
    assert.equal(pane.lastAckedSeq, 11);
  });

  it('replays contiguous hidden chunks without getFullBuffer or term.reset while preserving hidden acks', async () => {
    const harness = loadStandalone();
    await flush();

    const { sessions, fullBufferCalls } = setupTwoLivePanes(harness, 'boot-line\n', 10);
    await flush();

    const s2Term = harness.terminals[harness.terminals.length - 1]!;
    const resetSpy = installResetSpy(s2Term);

    // Hide s-2 by switching to s-1; s-2 keeps its materialized xterm in the pool.
    harness.emitSession({ sessions, activeSessionId: 's-1' });
    await flush();

    const baselineFullCalls = fullBufferCalls.filter((id) => id === 's-2').length;
    const baselineWrites = s2Term.writes.length;
    harness.apiCallArgs.length = 0;

    // Stream 65 contiguous chunks (mix of data, coalesced batch, and small activity envelope).
    for (let seq = 11; seq <= 72; seq++) {
      harness.emitData({ sessionId: 's-2', data: `line-${seq}\n`, seq, generation: 1 });
    }
    harness.emitData({ sessionId: 's-2', fromSeq: 73, throughSeq: 74, seq: 74, data: 'line-73\nline-74\n', generation: 1 });
    harness.emitActivity({ sessionId: 's-2', data: 'line-75\n', seq: 75, generation: 1 });
    await flush();

    assert.strictEqual(s2Term.writes.length, baselineWrites, 'hidden pane must not parse/write to xterm while inactive');
    assert.strictEqual(
      harness.read<number>('rawTerminalPool.get("s-2").lastRenderedSeq'),
      10,
      'lastRenderedSeq stays at the last rendered cursor while hidden',
    );
    const hiddenAcks = ackCallsFor(harness, 's-2');
    assert.ok(hiddenAcks.length > 0, 'hidden chunks still ack immediately to keep daemon backpressure unchanged');
    assert.ok(hiddenAcks[hiddenAcks.length - 1]!.seq >= 74, 'hidden ack advances through received seqs');

    harness.apiCallArgs.length = 0;

    // Activate s-2 again: delta path must write only the missing chunks without getFullBuffer or reset.
    harness.emitSession({ sessions, activeSessionId: 's-2' });
    await sleep(75);
    await flush();

    assert.strictEqual(
      fullBufferCalls.filter((id) => id === 's-2').length,
      baselineFullCalls,
      'contiguous hidden queue must not call getFullBuffer on activation',
    );
    assert.strictEqual(resetSpy.getCount(), 0, 'delta activation must not call term.reset()');
    assert.strictEqual(harness.read<number>('rawTerminalPool.get("s-2").lastRenderedSeq'), 75);

    const renderedAfterSwitch = s2Term.writes.join('');
    assert.ok(renderedAfterSwitch.startsWith('boot-line\n'));
    assert.ok(renderedAfterSwitch.includes('line-11\n'));
    assert.ok(renderedAfterSwitch.includes('line-73\nline-74\n'));
    assert.ok(renderedAfterSwitch.endsWith('line-75\n'));

    const postSwitchAcks = ackCallsFor(harness, 's-2');
    assert.ok(postSwitchAcks.some((a) => a.seq === 75), 'activation delta write must ack throughSeq');

    // Subsequent live chunks continue seamlessly by seq.
    harness.emitData({ sessionId: 's-2', data: 'live-76\n', seq: 76, generation: 1 });
    await flush();
    assert.strictEqual(harness.read<number>('rawTerminalPool.get("s-2").lastRenderedSeq'), 76);
    assert.ok(s2Term.writes.join('').endsWith('live-76\n'));
  });

  it('falls back to atomicHydratePane when hidden chunks have a seq gap', async () => {
    const harness = loadStandalone();
    await flush();

    const { sessions, fullBufferCalls, setNextBufferResponse } = setupTwoLivePanes(harness, 'boot\n', 10);
    await flush();

    const s2Term = harness.terminals[harness.terminals.length - 1]!;
    const resetSpy = installResetSpy(s2Term);

    harness.emitSession({ sessions, activeSessionId: 's-1' });
    await flush();
    const baselineFullCalls = fullBufferCalls.filter((id) => id === 's-2').length;

    harness.emitData({ sessionId: 's-2', data: 'ok-11\n', seq: 11, generation: 1 });
    harness.emitData({ sessionId: 's-2', data: 'gap-13\n', seq: 13, generation: 1 });
    setNextBufferResponse('boot\nok-11\nrecovered-12\ngap-13\n', 13);

    harness.emitSession({ sessions, activeSessionId: 's-2' });
    await flush(8);

    assert.strictEqual(fullBufferCalls.filter((id) => id === 's-2').length, baselineFullCalls + 1);
    assert.strictEqual(resetSpy.getCount(), 1, 'gap fallback runs atomicHydratePane with term.reset()');
    assert.strictEqual(harness.read<number>('rawTerminalPool.get("s-2").lastRenderedSeq'), 13);
    assert.ok(s2Term.writes.join('').includes('recovered-12\n'));
  });

  it('falls back to atomicHydratePane when hidden queue overflows 1 MiB chars', async () => {
    const harness = loadStandalone();
    await flush();

    const { sessions, fullBufferCalls, setNextBufferResponse } = setupTwoLivePanes(harness, 'boot\n', 10);
    await flush();

    const s2Term = harness.terminals[harness.terminals.length - 1]!;
    const resetSpy = installResetSpy(s2Term);

    harness.emitSession({ sessions, activeSessionId: 's-1' });
    await flush();
    const baselineFullCalls = fullBufferCalls.filter((id) => id === 's-2').length;

    const halfPlus = 'z'.repeat(600 * 1024);
    harness.emitData({ sessionId: 's-2', data: halfPlus, seq: 11, generation: 1 });
    harness.emitData({ sessionId: 's-2', data: halfPlus, seq: 12, generation: 1 });

    assert.strictEqual(harness.read<boolean>('rawTerminalPool.get("s-2").pendingQueue.overflowed'), true);
    assert.strictEqual(harness.read<number>('rawTerminalPool.get("s-2").pendingQueue.size'), 0);

    setNextBufferResponse('authoritative-tail-after-overflow\n', 12);
    harness.emitSession({ sessions, activeSessionId: 's-2' });
    await flush(8);

    assert.strictEqual(fullBufferCalls.filter((id) => id === 's-2').length, baselineFullCalls + 1);
    assert.strictEqual(resetSpy.getCount(), 1);
    assert.ok(s2Term.writes.join('').includes('authoritative-tail-after-overflow\n'));
  });

  it('falls back to atomicHydratePane when a throttled activity envelope may be head-truncated', async () => {
    const harness = loadStandalone();
    await flush();

    const { sessions, fullBufferCalls, setNextBufferResponse } = setupTwoLivePanes(harness, 'boot\n', 10);
    await flush();

    const s2Term = harness.terminals[harness.terminals.length - 1]!;
    const resetSpy = installResetSpy(s2Term);

    harness.emitSession({ sessions, activeSessionId: 's-1' });
    await flush();
    const baselineFullCalls = fullBufferCalls.filter((id) => id === 's-2').length;

    harness.emitActivity({ sessionId: 's-2', data: 'a'.repeat(507), headDropped: true, seq: 11, generation: 1 });
    setNextBufferResponse('authoritative-after-truncated-activity\n', 11);

    harness.emitSession({ sessions, activeSessionId: 's-2' });
    await flush(8);

    assert.strictEqual(fullBufferCalls.filter((id) => id === 's-2').length, baselineFullCalls + 1);
    assert.strictEqual(resetSpy.getCount(), 1);
    assert.ok(s2Term.writes.join('').includes('authoritative-after-truncated-activity\n'));
  });

  it('recovers the exact suffix of a batch that overlaps an already rendered frame', async () => {
    const harness = loadStandalone();
    await flush();
    setupTwoLivePanes(harness, 'first\n', 10);
    await flush();
    const term = harness.terminals.at(-1)!;
    const before = term.writes.length;
    harness.api.getTerminalDelta = async () => ({ status: 'OK', chunks: [{ seq: 11, data: 'second\n' }] });
    harness.emitData({ sessionId: 's-2', data: 'first\nsecond\n', seq: 11, fromSeq: 10, throughSeq: 11, generation: 1 });
    await flush();
    assert.equal(term.writes.slice(before).join(''), 'second\n');
  });

  it('falls back to atomicHydratePane when PTY generation changes while hidden', async () => {
    const harness = loadStandalone();
    await flush();

    const { sessions, fullBufferCalls, setNextBufferResponse } = setupTwoLivePanes(harness, 'gen1\n', 10);
    await flush();

    const s2Term = harness.terminals[harness.terminals.length - 1]!;
    const resetSpy = installResetSpy(s2Term);

    harness.emitSession({ sessions, activeSessionId: 's-1' });
    await flush();
    const baselineFullCalls = fullBufferCalls.filter((id) => id === 's-2').length;

    harness.emitData({ sessionId: 's-2', data: 'gen2-banner\n', seq: 1, generation: 2 });
    setNextBufferResponse('gen2-banner\n', 1);

    harness.emitSession({ sessions, activeSessionId: 's-2' });
    await flush(8);

    assert.strictEqual(fullBufferCalls.filter((id) => id === 's-2').length, baselineFullCalls + 1);
    assert.strictEqual(resetSpy.getCount(), 1);
    assert.strictEqual(harness.read<number>('rawTerminalPool.get("s-2").sessionGeneration'), 2);
  });

  it('logs [terminal-switch] only under ?__bench=1 or when switch duration exceeds 100 ms', async () => {
    // 1. Default mode, fast switch (<= 100 ms): must stay silent.
    const silentHarness = loadStandalone();
    await flush();
    silentHarness.assign(`
      globalThis.__switchLogs = [];
      console = Object.assign({}, console, {
        debug: (...args) => { globalThis.__switchLogs.push(args.map(String).join(' ')); },
      });
    `);
    const silentSetup = setupTwoLivePanes(silentHarness, 'boot\n', 1);
    await flush();
    silentHarness.emitSession({ sessions: silentSetup.sessions, activeSessionId: 's-1' });
    await flush();
    silentHarness.emitData({ sessionId: 's-2', data: 'fast-delta\n', seq: 2, generation: 1 });
    silentHarness.emitSession({ sessions: silentSetup.sessions, activeSessionId: 's-2' });
    await flush();
    assert.strictEqual(
      silentHarness.read<string[]>('globalThis.__switchLogs').filter((l) => l.includes('[terminal-switch]')).length,
      0,
      'fast switches without ?__bench=1 must not emit [terminal-switch] debug logs',
    );

    // 2. ?__bench=1: always logs [terminal-switch] with ms and path=delta|full.
    const benchHarness = loadStandalone({ search: '?__bench=1' });
    await flush();
    benchHarness.assign(`
      globalThis.__switchLogs = [];
      console = Object.assign({}, console, {
        debug: (...args) => { globalThis.__switchLogs.push(args.map(String).join(' ')); },
      });
    `);
    const benchSetup = setupTwoLivePanes(benchHarness, 'boot\n', 1);
    await flush();

    // Delta switch
    benchHarness.emitSession({ sessions: benchSetup.sessions, activeSessionId: 's-1' });
    await flush();
    benchHarness.emitData({ sessionId: 's-2', data: 'bench-delta\n', seq: 2, generation: 1 });
    benchHarness.emitSession({ sessions: benchSetup.sessions, activeSessionId: 's-2' });
    await flush();

    // Full fallback switch (gap)
    benchHarness.emitSession({ sessions: benchSetup.sessions, activeSessionId: 's-1' });
    await flush();
    benchHarness.emitData({ sessionId: 's-2', data: 'gap-4\n', seq: 4, generation: 1 });
    benchSetup.setNextBufferResponse('full-after-gap\n', 4);
    benchHarness.emitSession({ sessions: benchSetup.sessions, activeSessionId: 's-2' });
    await flush(8);

    const benchLogs = benchHarness.read<string[]>('globalThis.__switchLogs').filter((l) => l.startsWith('[terminal-switch]'));
    assert.strictEqual(benchLogs.length, 2);
    assert.match(benchLogs[0]!, /\[terminal-switch\].*path=delta.*ms=\d+/);
    assert.match(benchLogs[1]!, /\[terminal-switch\].*path=full.*ms=\d+/);

    // 3. No ?__bench=1, slow switch (> 100 ms): logs [terminal-switch].
    const slowHarness = loadStandalone();
    await flush();
    slowHarness.assign(`
      globalThis.__fakeNow = 10;
      globalThis.__switchLogs = [];
      performance = { now: () => globalThis.__fakeNow };
      console = Object.assign({}, console, {
        debug: (...args) => { globalThis.__switchLogs.push(args.map(String).join(' ')); },
      });
    `);
    const slowSetup = setupTwoLivePanes(slowHarness, 'boot\n', 1);
    await flush();

    // Slow delta switch
    const s2Term = slowHarness.read<FakeTerminal>('rawTerminalPool.get("s-2").term');
    slowHarness.emitSession({ sessions: slowSetup.sessions, activeSessionId: 's-1' });
    await flush();
    const origWrite = s2Term.write.bind(s2Term);
    s2Term.write = (data: string, cb?: () => void) => {
      slowHarness.assign('globalThis.__fakeNow = 160;');
      origWrite(data, cb);
    };
    slowHarness.emitData({ sessionId: 's-2', data: 'slow-delta\n', seq: 2, generation: 1 });
    slowHarness.emitSession({ sessions: slowSetup.sessions, activeSessionId: 's-2' });
    await flush();
    s2Term.write = origWrite;

    // Slow full switch
    slowHarness.emitSession({ sessions: slowSetup.sessions, activeSessionId: 's-1' });
    await flush();
    slowHarness.assign('globalThis.__fakeNow = 200;');
    const origGetFull = slowHarness.api.getFullBuffer;
    slowHarness.api.getFullBuffer = async (sessionId: string) => {
      slowHarness.assign('globalThis.__fakeNow = 350;');
      return origGetFull(sessionId);
    };
    slowHarness.emitData({ sessionId: 's-2', data: 'gap-5\n', seq: 5, generation: 1 });
    slowSetup.setNextBufferResponse('slow-full\n', 5);
    slowHarness.emitSession({ sessions: slowSetup.sessions, activeSessionId: 's-2' });
    await flush(8);

    const slowLogs = slowHarness.read<string[]>('globalThis.__switchLogs').filter((l) => l.startsWith('[terminal-switch]'));
    assert.strictEqual(slowLogs.length, 2);
    assert.match(slowLogs[0]!, /\[terminal-switch\].*path=delta.*ms=150/);
    assert.match(slowLogs[1]!, /\[terminal-switch\].*path=full.*ms=150/);
  });
});
