/**
 * R6 Terminal Daemon Stream Drop, Multi-Window Union, WS Backpressure & Compile Cache tests.
 *
 * Verifies:
 * 1. Portable V8 compile cache guard in daemon-entry (skips under unit test, portable opt-in when forced).
 * 2. Backward compatibility: legacy clients without `setDisplayedSessions` (or passing `null`) receive 100% chunks.
 * 3. Background stream drop: hidden sessions drop 100% raw `data` WS frames and skip JSON serialization,
 *    while preserving displayed session data, lifecycle/exit events, and lossless catch-up on unhide.
 * 4. Multi-window union & dedupe in DaemonClient / DaemonTerminalProxy (Window A + Window B union, close B,
 *    order-independent dedupe, automatic re-sync across real WebSocket reconnect).
 * 5. WebSocket backpressure hysteresis (2 MiB high-water / 512 KiB low-water), drain-timer auto-release,
 *    and immediate release on slow client disconnect.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type * as net from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import {
  DaemonStreamHub,
  enableDaemonCompileCache,
  WS_BACKPRESSURE_HIGH_WATER_BYTES,
  WS_BACKPRESSURE_LOW_WATER_BYTES,
  type DaemonClientSocketLike,
  type DaemonStreamManagerLike,
} from '../../src/main/terminal-daemon/daemon-entry';
import { DaemonClient, DaemonTerminalProxy } from '../../src/main/terminal-daemon/daemon-client';
import { HOST_EVENT, HOST_METHOD } from '../../src/main/terminal-daemon/protocol';
import type { BridgeEventPayload, BridgeRequestPayload, TerminalDataPayload, TerminalDeltaResult } from '../../src/shared/contracts';

interface MockSocket extends DaemonClientSocketLike {
  sent: string[];
  parsedEvents(): Array<BridgeEventPayload<Record<string, unknown>>>;
}

function createMockSocket(bufferedAmount = 0): MockSocket {
  const sent: string[] = [];
  return {
    readyState: WebSocket.OPEN,
    bufferedAmount,
    sent,
    send(data: string) {
      sent.push(data);
    },
    parsedEvents() {
      return sent.map((raw) => JSON.parse(raw) as BridgeEventPayload<Record<string, unknown>>);
    },
  };
}

class FakeStreamManager implements DaemonStreamManagerLike {
  private readonly chunksBySession = new Map<string, Array<{ seq: number; generation: number; data: string }>>();
  public readonly backpressureCalls: Array<{ sessionId: string; active: boolean }> = [];
  public expiredSessions = new Set<string>();

  pushChunk(sessionId: string, generation: number, data: string): TerminalDataPayload {
    let list = this.chunksBySession.get(sessionId);
    if (!list) {
      list = [];
      this.chunksBySession.set(sessionId, list);
    }
    const seq = list.length + 1;
    list.push({ seq, generation, data });
    return { sessionId, data, seq, fromSeq: seq, throughSeq: seq, generation };
  }

  getTerminalDelta(sessionId: string, generation: number, fromSeq: number): TerminalDeltaResult {
    const list = this.chunksBySession.get(sessionId) ?? [];
    if (this.expiredSessions.has(sessionId)) {
      const retainedThroughSeq = list[list.length - 1]?.seq ?? fromSeq;
      return {
        status: 'DELTA_EXPIRED',
        generation,
        retainedFromSeq: retainedThroughSeq,
        retainedThroughSeq,
      };
    }
    const matching = list.filter((entry) => entry.seq >= fromSeq);
    if (matching.length === 0) {
      return {
        status: 'OK',
        generation,
        fromSeq,
        throughSeq: fromSeq - 1,
        chunks: [],
      };
    }
    const latestGen = matching[matching.length - 1]!.generation;
    if (generation > 0 && latestGen !== generation) {
      return { status: 'GENERATION_MISMATCH', currentGeneration: latestGen };
    }
    return {
      status: 'OK',
      generation: latestGen,
      fromSeq: matching[0]!.seq,
      throughSeq: matching[matching.length - 1]!.seq,
      chunks: matching.map((entry) => ({ seq: entry.seq, data: entry.data, ts: 0 })),
    };
  }

  setStreamBackpressure(sessionId: string, active: boolean): void {
    this.backpressureCalls.push({ sessionId, active });
  }
}

describe('R6 Daemon Compile Cache Guard', () => {
  it('skips enabling compile cache automatically under unit tests', () => {
    let called = false;
    const enabled = enableDaemonCompileCache({
      moduleApi: {
        enableCompileCache: () => {
          called = true;
        },
      },
    });
    assert.strictEqual(enabled, false);
    assert.strictEqual(called, false);
  });

  it('enables portable compile cache when forced and falls back cleanly on older runtimes', () => {
    const calls: unknown[] = [];
    const enabled = enableDaemonCompileCache({
      force: true,
      directory: 'C:\\temp\\test-cache',
      moduleApi: {
        enableCompileCache: (arg) => {
          calls.push(arg);
          return { status: 1 };
        },
      },
    });
    assert.strictEqual(enabled, true);
    assert.deepStrictEqual(calls, [{ directory: 'C:\\temp\\test-cache', portable: true }]);

    // Older runtime fallback: throws on object argument, succeeds on string path.
    const fallbackCalls: unknown[] = [];
    const fallbackOk = enableDaemonCompileCache({
      force: true,
      directory: 'C:\\temp\\legacy-cache',
      moduleApi: {
        enableCompileCache: (arg) => {
          fallbackCalls.push(arg);
          if (typeof arg === 'object') throw new TypeError('string expected');
          return { status: 1 };
        },
      },
    });
    assert.strictEqual(fallbackOk, true);
    assert.deepStrictEqual(fallbackCalls, [
      { directory: 'C:\\temp\\legacy-cache', portable: true },
      'C:\\temp\\legacy-cache',
    ]);
  });
});

describe('R6 DaemonStreamHub — Background Stream Drop & Lossless Catch-Up', () => {
  it('preserves 100% backward compatibility for legacy clients without setDisplayedSessions', () => {
    const tm = new FakeStreamManager();
    const hub = new DaemonStreamHub(tm);
    const legacy = createMockSocket();
    hub.addClient(legacy);

    try {
      for (let i = 0; i < 5; i++) {
        hub.broadcast(HOST_EVENT.data, tm.pushChunk('s1', 1, `s1-${i}\n`));
        hub.broadcast(HOST_EVENT.data, tm.pushChunk('s2', 1, `s2-${i}\n`));
      }
      const events = legacy.parsedEvents();
      assert.strictEqual(events.length, 10);
      assert.strictEqual(events.filter((e) => e.data.sessionId === 's1').length, 5);
      assert.strictEqual(events.filter((e) => e.data.sessionId === 's2').length, 5);
    } finally {
      hub.dispose();
    }
  });

  it('drops 100% raw data frames and skips JSON serialization for hidden sessions while keeping lifecycle events and lossless unhide catch-up', () => {
    const tm = new FakeStreamManager();
    let serializeCount = 0;
    const hub = new DaemonStreamHub(tm, {
      serialize: (payload) => {
        serializeCount += 1;
        return JSON.stringify(payload);
      },
    });
    const guiClient = createMockSocket();
    hub.addClient(guiClient);

    try {
      // Seed s2 with one initial chunk while unfiltered, then hide s2 (only s1 displayed).
      hub.broadcast(HOST_EVENT.data, tm.pushChunk('s2', 1, 'initial-s2\n'));
      const setRes = hub.setDisplayedSessions(guiClient, ['s1']);
      assert.strictEqual(setRes.displayedCount, 1);
      assert.deepStrictEqual(setRes.resyncedSessionIds, []);

      guiClient.sent.length = 0;
      serializeCount = 0;

      // Emit 10 chunks on displayed s1 and 50 chunks on hidden s2.
      const expectedHiddenText: string[] = [];
      for (let i = 1; i <= 10; i++) {
        const res = hub.broadcast(HOST_EVENT.data, tm.pushChunk('s1', 1, `vis-${i}\n`));
        assert.strictEqual(res.sent, 1);
        assert.strictEqual(res.dropped, 0);
        assert.strictEqual(res.serialized, true);
      }
      for (let i = 1; i <= 50; i++) {
        const chunkText = `hidden-line-${i}\n`;
        expectedHiddenText.push(chunkText);
        const res = hub.broadcast(HOST_EVENT.data, tm.pushChunk('s2', 1, chunkText));
        assert.strictEqual(res.sent, 0, 'hidden session chunk must not be sent');
        assert.strictEqual(res.dropped, 1, 'hidden session chunk must be counted as dropped');
        assert.strictEqual(res.serialized, false, 'hidden session chunk must skip JSON.stringify');
      }

      // Zero serialization calls happened for the 50 hidden chunks (only the 10 visible chunks).
      assert.strictEqual(serializeCount, 10);
      assert.strictEqual(guiClient.sent.length, 10);

      // Lifecycle events for hidden s2 MUST still pass through unfiltered.
      hub.broadcast(HOST_EVENT.exit, { sessionId: 's2', exitCode: 0, lastSeq: 51 });
      hub.broadcast(HOST_EVENT.session, { activeSessionId: 's1', sessions: [{ id: 's1' }, { id: 's2' }] });
      const eventsBeforeUnhide = guiClient.parsedEvents();
      assert.strictEqual(eventsBeforeUnhide.filter((e) => e.event === HOST_EVENT.data && e.data.sessionId === 's2').length, 0);
      assert.strictEqual(eventsBeforeUnhide.filter((e) => e.event === HOST_EVENT.exit && e.data.sessionId === 's2').length, 1);
      assert.strictEqual(eventsBeforeUnhide.filter((e) => e.event === HOST_EVENT.session).length, 1);

      // Switch tab to s2: s2 returns to displayed set -> daemon immediately pushes contiguous catch-up.
      guiClient.sent.length = 0;
      let flushedBeforeSwitch = false;
      const unhideRes = hub.setDisplayedSessions(guiClient, ['s1', 's2'], () => {
        flushedBeforeSwitch = true;
      });
      assert.strictEqual(flushedBeforeSwitch, true);
      assert.strictEqual(unhideRes.displayedCount, 2);
      assert.deepStrictEqual(unhideRes.resyncedSessionIds, ['s2']);

      const catchupFrames = guiClient.parsedEvents().filter((e) => e.event === HOST_EVENT.data && e.data.sessionId === 's2');
      assert.ok(catchupFrames.length >= 1, 'must push at least one catch-up data frame on unhide');
      assert.strictEqual(catchupFrames[0]!.data.fromSeq, 2);
      assert.strictEqual(catchupFrames[catchupFrames.length - 1]!.data.throughSeq, 51);
      const recovered = catchupFrames.map((f) => String(f.data.data)).join('');
      assert.strictEqual(recovered, expectedHiddenText.join(''), 'recovered catch-up text must be 100% lossless');
    } finally {
      hub.dispose();
    }
  });

  it('signals gap recovery when hidden session delta expired in the journal', () => {
    const tm = new FakeStreamManager();
    const hub = new DaemonStreamHub(tm);
    const client = createMockSocket();
    hub.addClient(client);

    try {
      hub.setDisplayedSessions(client, ['s1']);
      for (let i = 0; i < 5; i++) {
        hub.broadcast(HOST_EVENT.data, tm.pushChunk('s2', 1, `expired-${i}\n`));
      }
      tm.expiredSessions.add('s2');
      client.sent.length = 0;

      const res = hub.setDisplayedSessions(client, ['s2']);
      assert.deepStrictEqual(res.resyncedSessionIds, ['s2']);
      const frames = client.parsedEvents();
      assert.strictEqual(frames.length, 1);
      assert.strictEqual(frames[0]!.event, HOST_EVENT.data);
      assert.strictEqual(frames[0]!.data.sessionId, 's2');
      assert.strictEqual(frames[0]!.data.seq, 5);
    } finally {
      hub.dispose();
    }
  });

  it('isolates per-client filters so legacy clients still receive all sessions alongside filtered GUI clients', () => {
    const tm = new FakeStreamManager();
    const hub = new DaemonStreamHub(tm);
    const legacy = createMockSocket();
    const gui = createMockSocket();
    hub.addClient(legacy);
    hub.addClient(gui);

    try {
      hub.setDisplayedSessions(gui, ['s1']);
      hub.broadcast(HOST_EVENT.data, tm.pushChunk('s1', 1, 'one'));
      hub.broadcast(HOST_EVENT.data, tm.pushChunk('s2', 1, 'two'));

      assert.strictEqual(legacy.parsedEvents().length, 2);
      assert.strictEqual(gui.parsedEvents().length, 1);
      assert.strictEqual(gui.parsedEvents()[0]!.data.sessionId, 's1');

      // Resetting GUI client with null restores full broadcast and catches up s2.
      gui.sent.length = 0;
      const resetRes = hub.setDisplayedSessions(gui, null);
      assert.strictEqual(resetRes.displayedCount, null);
      assert.deepStrictEqual(resetRes.resyncedSessionIds, ['s2']);
      assert.strictEqual(gui.parsedEvents().length, 1);
      assert.strictEqual(gui.parsedEvents()[0]!.data.data, 'two');
    } finally {
      hub.dispose();
    }
  });

  it('emits throttled lightweight activity frames for hidden sessions when emitHiddenActivity is enabled while still dropping raw data frames', () => {
    const tm = new FakeStreamManager();
    let now = 10_000;
    const hub = new DaemonStreamHub(tm, { clock: () => now });
    const gui = createMockSocket();
    hub.addClient(gui);

    try {
      hub.setDisplayedSessions(gui, ['s1'], undefined, { emitHiddenActivity: true });
      gui.sent.length = 0;

      // Hidden session s2 outputs a large burst -> raw data MUST stay dropped, but a <=512-char activity envelope fires on state start.
      const big = 'noise '.repeat(200) + '⣟ Running command... 13s\n';
      const r1 = hub.broadcast(HOST_EVENT.data, tm.pushChunk('s2', 1, big));
      assert.strictEqual(r1.sent, 0, 'raw data must remain dropped for hidden s2');
      assert.strictEqual(r1.dropped, 1);

      // Burst 100ms later stays throttled (steady-state streaming).
      now += 100;
      hub.broadcast(HOST_EVENT.data, tm.pushChunk('s2', 1, 'more output\n'));

      const events = gui.parsedEvents();
      const rawData = events.filter((e) => e.event === HOST_EVENT.data);
      const actEvents = events.filter((e) => e.event === HOST_EVENT.activity);
      assert.strictEqual(rawData.length, 0, 'zero raw DATA frames sent for hidden session');
      assert.strictEqual(actEvents.length, 1, 'leading activity frame sent immediately for background tab indicator');
      assert.strictEqual(actEvents[0]!.data.sessionId, 's2');
      assert.ok(String(actEvents[0]!.data.data).length <= 512, 'activity payload stays bounded <= 512 chars');
      assert.ok(String(actEvents[0]!.data.data).includes('Running command'));

      // After throttle window (750ms+), next chunk emits another throttled activity frame.
      now += 800;
      hub.broadcast(HOST_EVENT.data, tm.pushChunk('s2', 1, 'still running\n'));
      assert.strictEqual(gui.parsedEvents().filter((e) => e.event === HOST_EVENT.activity).length, 2);

      // Unhiding s2 still pushes 100% lossless catch-up raw data.
      gui.sent.length = 0;
      const unhide = hub.setDisplayedSessions(gui, ['s1', 's2'], undefined, { emitHiddenActivity: true });
      assert.deepStrictEqual(unhide.resyncedSessionIds, ['s2']);
      const catchup = gui.parsedEvents().filter((e) => e.event === HOST_EVENT.data && e.data.sessionId === 's2');
      assert.ok(catchup.length >= 1);
      assert.strictEqual(catchup.map((f) => String(f.data.data)).join(''), `${big}more output\nstill running\n`);
    } finally {
      hub.dispose();
    }
  });
});

describe('R6 DaemonStreamHub — WS Backpressure Wiring', () => {
  it('engages backpressure at high-water mark, holds in hysteresis band, and releases on drain timer', async () => {
    const tm = new FakeStreamManager();
    const hub = new DaemonStreamHub(tm, {
      highWaterBytes: WS_BACKPRESSURE_HIGH_WATER_BYTES,
      lowWaterBytes: WS_BACKPRESSURE_LOW_WATER_BYTES,
      drainPollMs: 10,
    });
    const slowClient = createMockSocket(0);
    hub.addClient(slowClient);

    try {
      // Below high-water -> no backpressure.
      slowClient.bufferedAmount = WS_BACKPRESSURE_HIGH_WATER_BYTES - 1;
      hub.broadcast(HOST_EVENT.data, tm.pushChunk('s1', 1, 'ok'));
      assert.strictEqual(hub.isBackpressured('s1'), false);
      assert.deepStrictEqual(tm.backpressureCalls, []);

      // Cross high-water (2 MiB) -> triggers setStreamBackpressure('s1', true).
      slowClient.bufferedAmount = WS_BACKPRESSURE_HIGH_WATER_BYTES + 1024;
      hub.broadcast(HOST_EVENT.data, tm.pushChunk('s1', 1, 'burst'));
      assert.strictEqual(hub.isBackpressured('s1'), true);
      assert.deepStrictEqual(tm.backpressureCalls, [{ sessionId: 's1', active: true }]);

      // Drop to middle band (between 512 KiB and 2 MiB) -> must remain paused (hysteresis).
      slowClient.bufferedAmount = WS_BACKPRESSURE_LOW_WATER_BYTES + 64 * 1024;
      await new Promise((r) => setTimeout(r, 35));
      assert.strictEqual(hub.isBackpressured('s1'), true);
      assert.strictEqual(tm.backpressureCalls.length, 1);

      // Drain below low-water (512 KiB) -> drain timer releases backpressure without any new PTY chunks.
      slowClient.bufferedAmount = WS_BACKPRESSURE_LOW_WATER_BYTES - 1;
      await new Promise((r) => setTimeout(r, 40));
      assert.strictEqual(hub.isBackpressured('s1'), false);
      assert.deepStrictEqual(tm.backpressureCalls, [
        { sessionId: 's1', active: true },
        { sessionId: 's1', active: false },
      ]);
    } finally {
      hub.dispose();
    }
  });

  it('does not backpressure hidden sessions and immediately releases backpressure on slow client disconnect', () => {
    const tm = new FakeStreamManager();
    const hub = new DaemonStreamHub(tm, { highWaterBytes: 1024, lowWaterBytes: 256, drainPollMs: 50 });
    const slowClient = createMockSocket(4096);
    hub.addClient(slowClient);

    try {
      hub.setDisplayedSessions(slowClient, ['s1']);

      // Hidden session s2 is dropped -> must NOT trigger backpressure even though socket is congested.
      hub.broadcast(HOST_EVENT.data, tm.pushChunk('s2', 1, 'hidden-burst'));
      assert.strictEqual(hub.isBackpressured('s2'), false);
      assert.deepStrictEqual(tm.backpressureCalls, []);

      // Displayed session s1 IS sent on congested socket -> triggers backpressure.
      hub.broadcast(HOST_EVENT.data, tm.pushChunk('s1', 1, 'visible-burst'));
      assert.strictEqual(hub.isBackpressured('s1'), true);

      // Slow client disconnects -> immediately releases backpressure so PTY never deadlocks.
      hub.removeClient(slowClient);
      assert.strictEqual(hub.isBackpressured('s1'), false);
      assert.deepStrictEqual(tm.backpressureCalls, [
        { sessionId: 's1', active: true },
        { sessionId: 's1', active: false },
      ]);
    } finally {
      hub.dispose();
    }
  });
});

describe('R6 DaemonClient & DaemonTerminalProxy — Multi-Window Union, Dedupe & Reconnect Re-Sync', () => {
  async function startMockDaemonServer(options?: { rejectUnknown?: boolean }) {
    const receivedSets: Array<string[] | null> = [];
    const sockets = new Set<WebSocket>();
    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });

    wss.on('connection', (ws) => {
      sockets.add(ws);
      ws.on('close', () => sockets.delete(ws));
      ws.on('message', (raw) => {
        const req = JSON.parse(String(raw)) as BridgeRequestPayload<Record<string, unknown>>;
        if (req.method === HOST_METHOD.setDisplayedSessions) {
          if (options?.rejectUnknown) {
            ws.send(JSON.stringify({ id: req.id, success: false, error: `UNKNOWN_METHOD: ${req.method}` }));
            return;
          }
          const rawIds = req.params?.sessionIds;
          receivedSets.push(Array.isArray(rawIds) ? (rawIds as string[]) : null);
          ws.send(JSON.stringify({ id: req.id, success: true, data: { displayedCount: Array.isArray(rawIds) ? rawIds.length : null, resyncedSessionIds: [] } }));
          return;
        }
        if (req.method === HOST_METHOD.getSessionState) {
          ws.send(JSON.stringify({ id: req.id, success: true, data: { activeSessionId: 's1', sessions: [] } }));
          return;
        }
        if (req.method === HOST_METHOD.getCurrentCwd) {
          ws.send(JSON.stringify({ id: req.id, success: true, data: { cwd: process.cwd() } }));
          return;
        }
        ws.send(JSON.stringify({ id: req.id, success: true, data: {} }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    return {
      port,
      receivedSets,
      dropAllConnections() {
        for (const ws of sockets) ws.close();
      },
      async close() {
        for (const ws of sockets) ws.terminate();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  it('merges multi-window unions without cross-window suppression, dedupes identical sets, and updates on window close', async () => {
    const srv = await startMockDaemonServer();
    const client = new DaemonClient({ port: srv.port, token: 'tok' });

    try {
      await client.connect();

      // Window A shows s1.
      await client.setWindowDisplayedSessions('winA', ['s1']);
      assert.deepStrictEqual(srv.receivedSets, [['s1']]);

      // Window B shows s2 -> union is ['s1', 's2'].
      await client.setWindowDisplayedSessions('winB', ['s2']);
      assert.deepStrictEqual(srv.receivedSets, [['s1'], ['s1', 's2']]);

      // Dedupe: repeating identical state or overlapping sets sends 0 extra frames.
      await client.setWindowDisplayedSessions('winA', ['s1']);
      await client.setWindowDisplayedSessions('winB', ['s2', 's1']);
      assert.strictEqual(srv.receivedSets.length, 2, 'identical union must not send redundant WS frames');

      // Closing Window B removes s2 -> union drops back to ['s1'].
      await client.clearWindowDisplayedSessions('winB');
      assert.deepStrictEqual(srv.receivedSets, [['s1'], ['s1', 's2'], ['s1']]);

      // Direct setDisplayedSessions order-independent dedupe.
      await client.setDisplayedSessions(['s3', 's1']);
      await client.setDisplayedSessions(['s1', 's3', 's1']);
      assert.deepStrictEqual(srv.receivedSets, [['s1'], ['s1', 's2'], ['s1'], ['s1', 's3']]);
    } finally {
      client.close();
      await srv.close();
    }
  });

  it('automatically re-syncs the current displayed-session union after a WebSocket reconnect', async () => {
    const srv = await startMockDaemonServer();
    const proxy = new DaemonTerminalProxy(
      { port: srv.port, token: 'tok' },
      { reconnectMinMs: 25, reconnectMaxMs: 50 },
    );

    try {
      await proxy.connect();
      await proxy.setWindowDisplayedSessions('winA', ['s1']);
      await proxy.setWindowDisplayedSessions('winB', ['s2']);
      assert.deepStrictEqual(srv.receivedSets, [['s1'], ['s1', 's2']]);

      const reconnected = new Promise<void>((resolve) => proxy.once('reconnected', resolve));
      srv.dropAllConnections();
      await reconnected;

      // Allow the open-time auto-resync frame to land on the server.
      const deadline = Date.now() + 2000;
      while (srv.receivedSets.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.deepStrictEqual(srv.receivedSets, [['s1'], ['s1', 's2'], ['s1', 's2']]);
    } finally {
      proxy.dispose();
      await srv.close();
    }
  });

  it('degrades silently when connected to an older daemon that answers UNKNOWN_METHOD', async () => {
    const srv = await startMockDaemonServer({ rejectUnknown: true });
    const client = new DaemonClient({ port: srv.port, token: 'tok' });

    try {
      await client.connect();
      await assert.doesNotReject(() => client.setDisplayedSessions(['s1']));
      // Subsequent updates on the same connection are skipped cleanly without throwing.
      await assert.doesNotReject(() => client.setDisplayedSessions(['s1', 's2']));
    } finally {
      client.close();
      await srv.close();
    }
  });
});
