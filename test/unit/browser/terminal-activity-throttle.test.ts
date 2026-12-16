import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { NativeTabHost } from '../../../src/main/browser/native-tab-host';
import {
  TERMINAL_ACTIVITY_DATA_TAIL_CHARS,
  TERMINAL_ACTIVITY_STREAM_IDLE_MS,
  TERMINAL_ACTIVITY_THROTTLE_MS,
  buildTerminalActivityEnvelope,
  classifyTerminalActivityChunk,
  mergeTerminalActivityEnvelopes,
  sliceTerminalActivityTail,
} from '../../../src/main/browser/terminal-activity-throttle';
import { TERMINAL_CHANNELS, type TerminalDataPayload } from '../../../src/shared/contracts';
import { SessionActivityTracker, sessionActivityLevel } from '../../../src/shared/session-activity';

interface SentMessage {
  channel: string;
  args: unknown[];
}

function makeSurface(id: number) {
  const sent: SentMessage[] = [];
  const wc = {
    id,
    mainFrame: {},
    isDestroyed: () => false,
    isCrashed: () => false,
    send: (channel: string, ...args: unknown[]) => {
      sent.push({ channel, args });
    },
  };
  return { wc, sent };
}

function makeHost(initialNow = 10_000) {
  const sidebar = makeSurface(31);
  const host = Object.create(NativeTabHost.prototype);
  host.shell = { isSidebarOpen: true, sidebarView: { webContents: sidebar.wc } };
  host.terminalWindows = new Map();
  host.terminalWindowMeta = new Map();
  host.terminalDisplayedSessions = new Map();
  host.terminalFanoutMessages = 0;
  host.terminalActivitySlots = new Map();
  host.terminalActivityStats = { sent: 0, coalesced: 0, bytes: 0 };
  host.terminalStateForWindow = (state: unknown) => state;
  let now = initialNow;
  host.terminalActivityClock = () => now;
  return {
    host,
    sidebar,
    advance: (ms: number) => {
      now += ms;
    },
    setNow: (value: number) => {
      now = value;
    },
  };
}

const chunk = (seq: number, data: string, generation = 1, sessionId = 'sess-1'): TerminalDataPayload => ({
  sessionId,
  data,
  seq,
  fromSeq: seq,
  throughSeq: seq,
  generation,
});

const activityFrames = (sent: SentMessage[]): TerminalDataPayload[] =>
  sent.filter((m) => m.channel === TERMINAL_CHANNELS.ACTIVITY).map((m) => m.args[0] as TerminalDataPayload);

const dataFrames = (sent: SentMessage[]): TerminalDataPayload[] =>
  sent.filter((m) => m.channel === TERMINAL_CHANNELS.DATA).map((m) => m.args[0] as TerminalDataPayload);

describe('terminal activity throttle (750 ms / 512 chars / immediate state transitions)', () => {
  describe('750 ms steady-state throttle and per-surface isolation', () => {
    it('leads at t=0 (including zero clock), throttles across 100/500/749 ms, and delivers trailing after 750 ms', async () => {
      const { host, sidebar, advance } = makeHost(0);
      host.dispatchTerminalData(chunk(1, 'line 1\n'));
      assert.equal(activityFrames(sidebar.sent).length, 1, 'leading frame sends at t=0');

      advance(100);
      host.dispatchTerminalData(chunk(2, 'line 2\n'));
      advance(400); // t=500
      host.dispatchTerminalData(chunk(3, 'line 3\n'));
      advance(249); // t=749
      host.dispatchTerminalData(chunk(4, 'line 4\n'));
      assert.equal(activityFrames(sidebar.sent).length, 1, 'must stay throttled at 100, 500, and 749 ms');
      assert.equal(host.getTerminalActivityStats().coalesced, 3);

      // Wait past the real 750 ms timer and verify the trailing envelope arrives automatically.
      advance(2);
      await new Promise((r) => setTimeout(r, 820));
      const frames = activityFrames(sidebar.sent);
      assert.equal(frames.length, 2, 'trailing timer must fire after 750 ms');
      assert.equal(frames[1]!.seq, 4);
      assert.equal(frames[1]!.throughSeq, 4);
      assert.match(frames[1]!.data, /line 4\n$/);
      assert.equal(host.getTerminalActivityStats().sent, 2);
    });

    it('throttles each non-displaying surface independently while displaying surfaces get full unthrottled DATA', () => {
      const { host, sidebar, advance } = makeHost();
      const popoutHidden = makeSurface(32);
      const popoutDisplayed = makeSurface(33);
      host.terminalWindows.set(1, { isDestroyed: () => false, webContents: popoutHidden.wc });
      host.terminalWindows.set(2, { isDestroyed: () => false, webContents: popoutDisplayed.wc });
      host.terminalDisplayedSessions.set('w2', new Set(['sess-1']));

      const huge = 'X'.repeat(1200);
      host.dispatchTerminalData(chunk(1, huge));
      advance(100);
      host.dispatchTerminalData(chunk(2, 'more\n'));

      assert.equal(dataFrames(popoutDisplayed.sent).length, 2, 'displaying surface gets every DATA frame immediately');
      assert.equal(dataFrames(popoutDisplayed.sent)[0]!.data.length, 1200, 'DATA is never truncated');

      assert.equal(activityFrames(sidebar.sent).length, 1, 'sidebar is throttled');
      assert.equal(activityFrames(popoutHidden.sent).length, 1, 'hidden popout is throttled independently');
      assert.equal(activityFrames(sidebar.sent)[0]!.data.length, 512);
      assert.equal(activityFrames(popoutHidden.sent)[0]!.data.length, 512);

      host.flushTerminalActivity();
      assert.equal(activityFrames(sidebar.sent).length, 2);
      assert.equal(activityFrames(popoutHidden.sent).length, 2);
    });
  });

  describe('512-char tail boundary and SessionActivityTracker parity', () => {
    it('preserves payloads <= 512 chars and narrows fromSeq once head-truncated', () => {
      assert.equal(TERMINAL_ACTIVITY_DATA_TAIL_CHARS, 512);
      assert.equal(TERMINAL_ACTIVITY_THROTTLE_MS, 750);

      const exact = chunk(10, 'a'.repeat(512));
      assert.equal(buildTerminalActivityEnvelope(exact), exact);

      const big: TerminalDataPayload = { sessionId: 's', data: 'b'.repeat(700), seq: 15, fromSeq: 12, throughSeq: 15, generation: 1 };
      const built = buildTerminalActivityEnvelope(big);
      assert.equal(built.data.length, 512);
      assert.equal(built.fromSeq, 15);
      assert.equal(built.throughSeq, 15);
      assert.equal(built.headDropped, true);
      const carried = mergeTerminalActivityEnvelopes({ ...built, data: 'tail' }, chunk(16, 'end'));
      assert.equal(carried.headDropped, true, 'merging a short suffix cannot recover missing bytes');

      const mergedSmall = mergeTerminalActivityEnvelopes(chunk(1, 'hello '), chunk(2, 'world'));
      assert.equal(mergedSmall.data, 'hello world');
      assert.equal(mergedSmall.fromSeq, 1);
      assert.equal(mergedSmall.throughSeq, 2);

      const mergedBig = mergeTerminalActivityEnvelopes(chunk(1, 'a'.repeat(300)), chunk(2, 'b'.repeat(300)));
      assert.equal(mergedBig.data.length, 512);
      assert.equal(mergedBig.fromSeq, 2);
      assert.equal(mergedBig.throughSeq, 2);
    });

    it('drops a lone low UTF-16 surrogate at the 512-char slice boundary', () => {
      const emoji = '\uD83D\uDE00'; // 2 UTF-16 code units
      // Position the emoji across index [length - 513, length - 512] so a raw -512 slice starts on \uDE00.
      const data = 'p'.repeat(100) + emoji + 'q'.repeat(511);
      const sliced = sliceTerminalActivityTail(data);
      assert.equal(sliced.headDropped, true);
      assert.equal(sliced.data.length, 511);
      const first = sliced.data.charCodeAt(0);
      assert.ok(first < 0xdc00 || first > 0xdfff, 'head must never be a lone low surrogate');
    });

    it('strips severed ANSI CSI fragments at the 512-char cut so pure ANSI redraws do not look like text', () => {
      const sgr = '\x1b[38;2;255;255;255m'; // length 19
      // Case 1: cut lands inside parameters (`38;2;...m`)
      const padUnit = '\x1b[0m';
      const fill = padUnit.repeat(130); // 520 chars of pure ANSI
      const betweenParams = 'prefix' + sgr + 'x'.repeat(500); // sgr ends at tail.length - 500 -> cut lands inside sgr!
      const res1 = sliceTerminalActivityTail(betweenParams);
      assert.equal(res1.headDropped, true);
      assert.equal(res1.data, 'x'.repeat(500), 'fragmented CSI params must be stripped cleanly');

      // Case 2: cut lands between ESC (\x1b) and '['
      const escBeforeBracket = 'prefix' + '\x1b[31m' + 'y'.repeat(508); // 4 chars ('[31m') + 508 = 512
      const res2 = sliceTerminalActivityTail(escBeforeBracket);
      assert.equal(res2.headDropped, true);
      assert.equal(res2.data, 'y'.repeat(508), 'orphan [31m after ESC must be stripped cleanly');

      // Case 3: pure ANSI redraw > 512 chars fed into SessionActivityTracker must stay idle
      const pureRedraw = fill + sgr + '\x1b[2K\x1b[1A'.repeat(65);
      const env = buildTerminalActivityEnvelope(chunk(1, pureRedraw));
      const tracker = new SessionActivityTracker(() => {});
      try {
        tracker.ingest('s-ansi', env.data);
        assert.equal(sessionActivityLevel(tracker.sessions.get('s-ansi')), 'idle');
      } finally {
        tracker.dispose();
      }
    });

    it('keeps SessionActivityTracker classification accurate across AI, question, wait prompt, OSC, and shell idle on 512-char tails', () => {
      const tracker = new SessionActivityTracker(() => {});
      try {
        // 1. AI streaming marker inside tail
        const aiChunk = buildTerminalActivityEnvelope(chunk(1, 'noise '.repeat(120) + '\nClaude is Thinking... ⠋ working\n'));
        tracker.ingest('s-ai', aiChunk.data);
        assert.equal(sessionActivityLevel(tracker.sessions.get('s-ai')), 'streaming');
        assert.equal(tracker.sessions.get('s-ai')?.isAi, true);

        // 2. Long AI paragraph ending with '?' (>240 clean chars) must remain streaming, not waiting
        const trackerLong = new SessionActivityTracker(() => {});
        try {
          const longPara = 'Word '.repeat(60) + 'Claude explains: ' + 'detail '.repeat(60) + 'does this handle long answers properly?';
          const longEnv = buildTerminalActivityEnvelope(chunk(2, longPara));
          assert.equal(longEnv.data.length, 512);
          trackerLong.ingest('s-ai-long', longEnv.data);
          assert.equal(sessionActivityLevel(trackerLong.sessions.get('s-ai-long')), 'streaming');
        } finally {
          trackerLong.dispose();
        }

        // 3. Short AI question (<240 clean chars) ending with '?' moves to waiting even with ANSI overhead
        const trackerQ = new SessionActivityTracker(() => {});
        try {
          const shortQuestion = 'prefix '.repeat(100) + '\x1b[0m'.repeat(90) + 'Claude: Proceed with step 2?';
          const shortEnv = buildTerminalActivityEnvelope(chunk(3, shortQuestion));
          assert.equal(shortEnv.data.length, 512);
          trackerQ.ingest('sq', shortEnv.data);
          assert.equal(sessionActivityLevel(trackerQ.sessions.get('sq')), 'waiting');
        } finally {
          trackerQ.dispose();
        }

        // 4. (y/n) and AI Allow once after long prefix (>512 chars)
        const trackerYn = new SessionActivityTracker(() => {});
        try {
          const ynEnv = buildTerminalActivityEnvelope(chunk(1, 'build log '.repeat(80) + '\nApply patch? (y/n)'));
          assert.equal(ynEnv.data.length, 512);
          trackerYn.ingest('s-yn', ynEnv.data);
          assert.equal(sessionActivityLevel(trackerYn.sessions.get('s-yn')), 'waiting');

          const allowWithAi = buildTerminalActivityEnvelope(chunk(1, 'x'.repeat(600) + 'Claude asks: Allow once'));
          assert.equal(allowWithAi.data.length, 512);
          trackerYn.ingest('s-allow', allowWithAi.data);
          assert.equal(sessionActivityLevel(trackerYn.sessions.get('s-allow')), 'waiting');
        } finally {
          trackerYn.dispose();
        }

        // 5. OSC wait=1 and wait=0 after long prefix (>512 chars)
        const trackerOsc = new SessionActivityTracker(() => {});
        try {
          const waitOnEnv = buildTerminalActivityEnvelope(chunk(1, 'log '.repeat(200) + '\x1b]777;antifan;wait=1'));
          trackerOsc.ingest('s-osc', waitOnEnv.data);
          assert.equal(sessionActivityLevel(trackerOsc.sessions.get('s-osc')), 'waiting');

          const waitOffEnv = buildTerminalActivityEnvelope(chunk(2, 'log '.repeat(200) + '\x1b]777;antifan;wait=0'));
          trackerOsc.ingest('s-osc', waitOffEnv.data);
          assert.equal(sessionActivityLevel(trackerOsc.sessions.get('s-osc')), 'idle');
        } finally {
          trackerOsc.dispose();
        }

        // 6. Shell banner and idle prompt stay idle
        const trackerShell = new SessionActivityTracker(() => {});
        try {
          const banner = buildTerminalActivityEnvelope(chunk(1, 'Windows PowerShell\r\n'));
          trackerShell.ingest('s-sh', banner.data);
          assert.equal(sessionActivityLevel(trackerShell.sessions.get('s-sh')), 'idle');

          const prompt = buildTerminalActivityEnvelope(chunk(2, 'PS C:\\Work> '));
          trackerShell.ingest('s-sh', prompt.data);
          assert.equal(sessionActivityLevel(trackerShell.sessions.get('s-sh')), 'idle');
        } finally {
          trackerShell.dispose();
        }
      } finally {
        tracker.dispose();
      }
    });
  });

  describe('immediate state transitions bypass 750 ms throttle', () => {
    it('sends immediately on stream start after pure ANSI redraw and after >=5000 ms quiet + ANSI', () => {
      const { host, sidebar, advance } = makeHost(1_000);
      // t=1000: pure ANSI cursor hide (stays idle, sent immediately as leading envelope)
      host.dispatchTerminalData(chunk(1, '\x1b[?25l'));
      assert.equal(activityFrames(sidebar.sent).length, 1);

      // t=1020: first real output transitions idle -> streaming -> must NOT wait 750 ms
      advance(20);
      host.dispatchTerminalData(chunk(2, 'Claude starting...\n'));
      assert.equal(activityFrames(sidebar.sent).length, 2, 'idle -> streaming must send immediately at +20 ms');

      // Quiet >= 5000 ms resets slot back to idle
      advance(TERMINAL_ACTIVITY_STREAM_IDLE_MS);
      host.dispatchTerminalData(chunk(3, '\x1b[?25h'));
      assert.equal(activityFrames(sidebar.sent).length, 3);

      // 20 ms later, new real output transitions idle -> streaming again and must send immediately
      advance(20);
      host.dispatchTerminalData(chunk(4, 'next turn output\n'));
      assert.equal(activityFrames(sidebar.sent).length, 4, 'post-idle ANSI followed by output must send immediately');
      host.flushTerminalActivity();
    });

    it('sends immediately on OSC wait=1 (including split across chunks) and OSC wait=0', () => {
      const { host, sidebar, advance } = makeHost();
      host.dispatchTerminalData(chunk(1, 'step 1\n'));
      advance(50);
      host.dispatchTerminalData(chunk(2, 'step 2\n')); // buffered in pending
      assert.equal(activityFrames(sidebar.sent).length, 1);

      // Split OSC wait=1 across two chunks inside the throttle window
      advance(50);
      host.dispatchTerminalData(chunk(3, 'preparing \x1b]777;anti'));
      assert.equal(activityFrames(sidebar.sent).length, 1, 'incomplete OSC stays throttled');

      advance(10);
      host.dispatchTerminalData(chunk(4, 'fan;wait=1;Prompt\x07'));
      const afterWait = activityFrames(sidebar.sent);
      assert.equal(afterWait.length, 2, 'completed split OSC wait=1 must flush immediately');
      assert.equal(afterWait[1]!.seq, 4);
      assert.ok(afterWait[1]!.data.includes('step 2\n'));

      // wait=0 shortly after (waiting -> idle) also dispatches immediately
      advance(30);
      host.dispatchTerminalData(chunk(5, '\x1b]777;antifan;wait=0\x07'));
      assert.equal(activityFrames(sidebar.sent).length, 3, 'waiting -> idle via wait=0 must send immediately');
      host.flushTerminalActivity();
    });

    it('flushes immediately on (y/n), AI Allow once, and resume from waiting, while throttling repeated waiting redraws and guarding non-AI deny', () => {
      const { host, sidebar, advance } = makeHost();
      host.dispatchTerminalData(chunk(1, 'Claude analyzing...\n'));
      advance(40);
      host.dispatchTerminalData(chunk(2, 'thinking line\n'));
      assert.equal(activityFrames(sidebar.sent).length, 1);

      // AI Allow once transitions streaming -> waiting immediately
      advance(20);
      host.dispatchTerminalData(chunk(3, 'Allow once'));
      assert.equal(activityFrames(sidebar.sent).length, 2, 'AI wait prompt must flush immediately');

      // Repeated waiting redraw within 750 ms (waiting -> waiting) MUST still throttle
      advance(20);
      host.dispatchTerminalData(chunk(4, 'Allow once'));
      assert.equal(activityFrames(sidebar.sent).length, 2, 'repeated waiting -> waiting redraw must stay throttled');

      // Resuming stream within 750 ms (waiting -> streaming) sends immediately
      advance(20);
      host.dispatchTerminalData(chunk(5, 'running tool...\n'));
      const afterResume = activityFrames(sidebar.sent);
      assert.equal(afterResume.length, 3, 'waiting -> streaming must send immediately');
      assert.equal(afterResume[2]!.seq, 5);

      // (y/n) prompt stops stream immediately
      advance(20);
      host.dispatchTerminalData(chunk(6, 'Overwrite file? (y/n)'));
      assert.equal(activityFrames(sidebar.sent).length, 4, '(y/n) must flush immediately');

      // Non-AI session mentioning "deny" must NOT transition to waiting inside throttle window
      const nonAi = makeHost();
      nonAi.host.dispatchTerminalData(chunk(1, 'cat permissions.txt\n'));
      nonAi.advance(20);
      nonAi.host.dispatchTerminalData(chunk(2, 'rule: deny all\n'));
      assert.equal(activityFrames(nonAi.sidebar.sent).length, 1, 'non-AI "deny" stays streaming and throttled');
      const cls = classifyTerminalActivityChunk('rule: deny all\n', 'streaming', '', false);
      assert.equal(cls.nextState, 'streaming');

      host.flushTerminalActivity();
      nonAi.host.flushTerminalActivity();
    });

    it('flushes immediately on idle shell prompt and on next command < 750 ms later', () => {
      const { host, sidebar, advance } = makeHost();
      host.dispatchTerminalData(chunk(1, 'npm run build\n'));
      advance(50);
      host.dispatchTerminalData(chunk(2, 'done\n')); // pending
      assert.equal(activityFrames(sidebar.sent).length, 1);

      advance(50);
      host.dispatchTerminalData(chunk(3, 'PS C:\\Work> '));
      assert.equal(activityFrames(sidebar.sent).length, 2, 'idle shell prompt stops stream and flushes immediately');

      advance(100);
      host.dispatchTerminalData(chunk(4, 'git status\n'));
      assert.equal(activityFrames(sidebar.sent).length, 3, 'next command after idle prompt sends immediately');
      host.flushTerminalActivity();
    });

    it('flushes pending activity before session projection on exited, sleeping, and closed, and lets subsequent output lead', () => {
      const { host, sidebar, advance } = makeHost();
      host.dispatchTerminalData(chunk(1, 'running...\n', 1, 's-exit'));
      host.dispatchTerminalData(chunk(1, 'running...\n', 1, 's-sleep'));
      host.dispatchTerminalData(chunk(1, 'running...\n', 1, 's-close'));
      advance(50);
      host.dispatchTerminalData(chunk(2, 'tail-exit\n', 1, 's-exit'));
      host.dispatchTerminalData(chunk(2, 'tail-sleep\n', 1, 's-sleep'));
      host.dispatchTerminalData(chunk(2, 'tail-close\n', 1, 's-close'));

      const beforeCount = sidebar.sent.length;
      host.sendTerminalProjections({
        activeSessionId: 'other',
        sessions: [
          { id: 's-exit', state: 'exited', sessionGeneration: 1 },
          { id: 's-sleep', state: 'sleeping', sessionGeneration: 1 },
        ],
      });

      const emittedAfter = sidebar.sent.slice(beforeCount);
      const sessionIdx = emittedAfter.findIndex((m: SentMessage) => m.channel === 'antifan:terminal:session');
      assert.ok(sessionIdx >= 3, 'all 3 pending activity frames must flush before the session projection');
      const flushedBeforeProjection = emittedAfter
        .slice(0, sessionIdx)
        .filter((m: SentMessage) => m.channel === TERMINAL_CHANNELS.ACTIVITY)
        .map((m: SentMessage) => (m.args[0] as TerminalDataPayload).sessionId);
      assert.deepEqual(new Set(flushedBeforeProjection), new Set(['s-exit', 's-sleep', 's-close']));

      // Closed session's slot was removed
      assert.equal(host.terminalActivitySlots.has('c31|s-close'), false);
      assert.equal(host.terminalActivitySlots.has('c31|s-sleep'), true);

      // Output after waking/restarting within < 750 ms must send immediately
      advance(50);
      host.dispatchTerminalData(chunk(3, 'woken output\n', 1, 's-sleep'));
      const sleepFrames = activityFrames(sidebar.sent).filter((f) => f.sessionId === 's-sleep');
      assert.equal(sleepFrames.length, 3, 'output after lifecycle stop resets to idle and leads immediately');
      host.flushTerminalActivity();
    });

    it('sends immediately on generation change even when no pending envelope exists', () => {
      const { host, sidebar, advance } = makeHost();
      host.dispatchTerminalData(chunk(1, 'gen-1 line\n', 1));
      assert.equal(activityFrames(sidebar.sent).length, 1);

      // Generation jumps within 50 ms with nothing pending
      advance(50);
      host.dispatchTerminalData(chunk(1, 'gen-2 start\n', 2));
      const frames = activityFrames(sidebar.sent);
      assert.equal(frames.length, 2, 'first chunk of a new generation must bypass the 750 ms throttle');
      assert.equal(frames[1]!.generation, 2);
      host.flushTerminalActivity();
    });

    it('routes daemon-synthesized hidden activity chunks to non-displaying surfaces and ignores OSC 11 prompt echoes', () => {
      const { host, sidebar } = makeHost();
      const popoutDisplayed = makeSurface(34);
      host.terminalWindows.set(4, { isDestroyed: () => false, webContents: popoutDisplayed.wc });
      host.terminalDisplayedSessions.set('w4', new Set(['sess-1']));

      host.handleTerminalActivityChunk(chunk(1, '⣟ Running command... 13s\n', 1, 'sess-1'));
      assert.equal(activityFrames(sidebar.sent).length, 1, 'non-displaying sidebar receives hidden activity');
      assert.equal(activityFrames(popoutDisplayed.sent).length, 0, 'displaying popout skips redundant activity');

      const oscCls = classifyTerminalActivityChunk(
        'PS E:\\Work\\themes\\Sapo> ]11;rgb:0707/0b0b/1111\\',
        'idle',
        '',
        false,
      );
      assert.equal(oscCls.nextState, 'idle', 'OSC 11 color reply echoed on PS prompt must classify as idle');
      host.flushTerminalActivity();
    });
  });
});
