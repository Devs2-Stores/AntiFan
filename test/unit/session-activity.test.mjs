/**
 * SessionActivityTracker — the shared main/renderer state machine behind the
 * terminal tab strip and the session pet. Pins the classifier transitions and
 * the daemon-liveness hydration (`noteSleeping`/`noteRunning`) that rows from
 * pre-boot sessions depend on.
 *
 * Runs against the compiled module (`npm run compile` emits `.compiled/`),
 * this repo's convention for `.mjs` unit tests.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SessionActivityTracker,
  sessionActivityLevel,
} from '../../.compiled/src/shared/session-activity.js';

const WAIT_ON = '\x1b]777;antifan;wait=1';
const WAIT_OFF = '\x1b]777;antifan;wait=0';

function makeTracker() {
  const changes = [];
  const tracker = new SessionActivityTracker((id) => changes.push(id));
  return { tracker, changes };
}

describe('SessionActivityTracker', () => {
  it('classifies plain output as streaming, then completed after idle', async () => {
    const { tracker } = makeTracker();
    tracker.ingest('s1', 'building project...\n');
    assert.equal(sessionActivityLevel(tracker.sessions.get('s1')), 'streaming');

    await new Promise((r) => setTimeout(r, 5200)); // IDLE_MS = 5000
    assert.equal(sessionActivityLevel(tracker.sessions.get('s1')), 'completed');

    await new Promise((r) => setTimeout(r, 2200)); // DONE_HOLD_MS = 2000
    assert.equal(sessionActivityLevel(tracker.sessions.get('s1')), 'idle');
    tracker.dispose();
  });

  it('wait-alert OSC beats heuristics; wait-off clears it', () => {
    const { tracker, changes } = makeTracker();
    tracker.ingest('s1', WAIT_ON);
    assert.equal(sessionActivityLevel(tracker.sessions.get('s1')), 'waiting');
    tracker.ingest('s1', 'more output ' + WAIT_OFF);
    assert.equal(sessionActivityLevel(tracker.sessions.get('s1')), 'idle');
    assert.ok(changes.length >= 2);
    tracker.dispose();
  });

  it('noteExited settles a quiet session as completed', () => {
    const { tracker } = makeTracker();
    tracker.noteRunning('s1');
    tracker.noteExited('s1');
    assert.equal(sessionActivityLevel(tracker.sessions.get('s1')), 'completed');
    tracker.dispose();
  });

  it('sleeping is a presence level: weaker than streaming, cleared by output', () => {
    const { tracker } = makeTracker();
    tracker.noteSleeping('s1');
    assert.equal(sessionActivityLevel(tracker.sessions.get('s1')), 'sleeping');

    // Output revokes the flag and the chunk classifies normally.
    tracker.ingest('s1', 'Claude is Thinking...\n');
    const act = tracker.sessions.get('s1');
    assert.equal(act.isSleeping, false);
    assert.equal(sessionActivityLevel(act), 'streaming');
    tracker.dispose();
  });

  it('noteRunning creates an idle presence row and wakes sleepers', () => {
    const { tracker } = makeTracker();
    tracker.noteRunning('s1');
    assert.equal(sessionActivityLevel(tracker.sessions.get('s1')), 'idle');

    tracker.noteSleeping('s1');
    tracker.noteRunning('s1');
    assert.equal(sessionActivityLevel(tracker.sessions.get('s1')), 'idle');
    tracker.dispose();
  });

  it('noteClosed removes the row and its timers', () => {
    const { tracker } = makeTracker();
    tracker.ingest('s1', 'x\n');
    tracker.noteClosed('s1');
    assert.equal(tracker.sessions.has('s1'), false);
    tracker.dispose();
  });

  it('waiting outranks sleeping and completed in level order', () => {
    const { tracker } = makeTracker();
    tracker.noteSleeping('s1');
    tracker.ingest('s1', WAIT_ON);
    assert.equal(sessionActivityLevel(tracker.sessions.get('s1')), 'waiting');
    tracker.dispose();
  });

  it('noteWaiting marks a silent session waiting (authoritative run-card path)', () => {
    const { tracker, changes } = makeTracker();
    // Zero PTY output: the session only exists because a run card said so —
    // the ask-TUI case that output heuristics structurally miss.
    tracker.noteWaiting('s2', true);
    assert.equal(sessionActivityLevel(tracker.sessions.get('s2')), 'waiting');
    assert.deepEqual(changes, ['s2']);

    // Card back to running: the flag clears without inventing a row transition.
    tracker.noteWaiting('s2', false);
    assert.equal(tracker.sessions.get('s2').isWaiting, false);
    tracker.dispose();
  });

  it('a run card still waiting overrules a quiet AI tail the timer would call thinking', async () => {
    const { tracker } = makeTracker();
    tracker.ingest('s3', 'Claude is Thinking...\nSelect an option · ↑↓ move');
    // Output went quiet — the classifier would soon settle thinking/completed.
    // The authoritative card says the agent is parked on a question instead.
    tracker.noteWaiting('s3', true);
    assert.equal(sessionActivityLevel(tracker.sessions.get('s3')), 'waiting');
    tracker.dispose();
  });

  it('transitions AI spinner stream through streaming -> thinking -> completed -> idle via deterministic deadlines', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const { tracker, changes } = makeTracker();

    tracker.ingest('ai-1', '\x1b[36m⠋\x1b[0m Reading src/shared/session-activity.ts...\r\n');
    const act = tracker.sessions.get('ai-1');
    assert.equal(act.isAi, true);
    assert.equal(sessionActivityLevel(act), 'streaming');

    t.mock.timers.tick(5000);
    assert.equal(sessionActivityLevel(act), 'thinking');

    t.mock.timers.tick(45000);
    assert.equal(sessionActivityLevel(act), 'completed');

    t.mock.timers.tick(2000);
    assert.equal(sessionActivityLevel(act), 'idle');
    assert.equal(act.isAi, false);
    assert.equal(changes.length, 4);
    tracker.dispose();
  });

  it('ignores real PowerShell/bash prompts, startup banners, and pure ANSI cursor redraws', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const { tracker, changes } = makeTracker();

    tracker.ingest('sh-1', 'Windows PowerShell\r\nCopyright (C) Microsoft Corporation. All rights reserved.');
    t.mock.timers.tick(100);
    tracker.ingest('sh-1', 'PS C:\\Users\\Admin\\work\\AntiFan> ');
    t.mock.timers.tick(100);
    tracker.ingest('sh-1', 'C:\\Work\\app> ');
    t.mock.timers.tick(100);
    tracker.ingest('sh-1', 'admin@prod-box:~/app$ ');
    t.mock.timers.tick(100);
    tracker.ingest('sh-1', '\x1b[2J\x1b[H\x1b[?25l\x1b[?25h');

    assert.equal(sessionActivityLevel(tracker.sessions.get('sh-1')), 'idle');
    assert.deepEqual(changes, []);
    tracker.dispose();
  });

  it('classifies real y/n, approval, Vietnamese prompt, and question tails accurately', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const { tracker } = makeTracker();

    // Non-AI y/n and [Y/n] prompts trigger waiting; subsequent output clears waiting after throttle.
    tracker.ingest('q-1', 'Overwrite build/app.js? (y/n) ');
    assert.equal(sessionActivityLevel(tracker.sessions.get('q-1')), 'waiting');
    tracker.ingest('q-1', 'writing files...\n');
    t.mock.timers.tick(100);
    assert.equal(sessionActivityLevel(tracker.sessions.get('q-1')), 'streaming');
    t.mock.timers.tick(100);
    tracker.ingest('q-1', 'Continue anyway? [Y/n] ');
    assert.equal(sessionActivityLevel(tracker.sessions.get('q-1')), 'waiting');

    // Non-AI plain question does not trigger waiting, whereas AI short question/approval does.
    tracker.ingest('q-2', 'What is the current git status?');
    assert.equal(sessionActivityLevel(tracker.sessions.get('q-2')), 'streaming');

    tracker.ingest('q-ai', 'Codex: inspecting patch\n');
    assert.equal(sessionActivityLevel(tracker.sessions.get('q-ai')), 'streaming');
    t.mock.timers.tick(100);
    tracker.ingest('q-ai', 'Apply this patch to session-activity.ts?');
    assert.equal(sessionActivityLevel(tracker.sessions.get('q-ai')), 'waiting');

    t.mock.timers.tick(100);
    tracker.ingest('q-ai', 'Tool permission: Allow once or Deny');
    assert.equal(sessionActivityLevel(tracker.sessions.get('q-ai')), 'waiting');

    t.mock.timers.tick(100);
    tracker.ingest('q-ai', 'Đang chờ bạn trả lời');
    assert.equal(sessionActivityLevel(tracker.sessions.get('q-ai')), 'waiting');

    // Long (>= 240 chars) AI line ending with '?' stays streaming rather than waiting.
    t.mock.timers.tick(100);
    tracker.ingest('q-ai', `${'explain '.repeat(35)}now?`);
    assert.equal(sessionActivityLevel(tracker.sessions.get('q-ai')), 'streaming');

    tracker.dispose();
  });

  it('handles OSC 1337 markers, same-chunk wait ordering, and 3-chunk split OSC inside 100ms throttle', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const { tracker } = makeTracker();

    // Start inside throttle window, then split OSC across 3 tiny chunks.
    tracker.ingest('osc-1', 'initial line\n');
    t.mock.timers.tick(10);
    tracker.ingest('osc-1', '\x1b]777;');
    t.mock.timers.tick(10);
    tracker.ingest('osc-1', 'antifan;');
    t.mock.timers.tick(10);
    tracker.ingest('osc-1', 'wait=1\x07');
    assert.equal(sessionActivityLevel(tracker.sessions.get('osc-1')), 'waiting');

    // Clear with 1337, then re-enable with 1337, then test same-chunk precedence.
    tracker.ingest('osc-1', '\x1b]1337;antifan_wait=0');
    assert.equal(sessionActivityLevel(tracker.sessions.get('osc-1')), 'idle');

    tracker.ingest('osc-1', '\x1b]1337;antifan_wait=1');
    assert.equal(sessionActivityLevel(tracker.sessions.get('osc-1')), 'waiting');

    tracker.ingest('osc-1', `${WAIT_ON} step ${WAIT_OFF}`);
    assert.equal(sessionActivityLevel(tracker.sessions.get('osc-1')), 'idle');

    tracker.ingest('osc-1', `${WAIT_OFF} step ${WAIT_ON}`);
    assert.equal(sessionActivityLevel(tracker.sessions.get('osc-1')), 'waiting');
    tracker.dispose();
  });

  it('uses fast path for ESC-free non-marker chunks without skipping pure whitespace guard', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const { tracker, changes } = makeTracker();

    tracker.ingest('fp-1', 'compiling 1/10\n');
    const act = tracker.sessions.get('fp-1');
    assert.equal(sessionActivityLevel(act), 'streaming');
    const firstActivityAt = act.lastActivityAt;

    // 3s later: numeric progress without ESC or marker characters extends idle deadline via fast path.
    t.mock.timers.tick(3000);
    tracker.ingest('fp-1', '100% 42/42 [====]\r\n');
    assert.equal(act.lastActivityAt, firstActivityAt + 3000);
    assert.equal(sessionActivityLevel(act), 'streaming');

    // 3s after fast-path chunk (6s since initial chunk): still streaming.
    t.mock.timers.tick(3000);
    assert.equal(sessionActivityLevel(act), 'streaming');

    // Pure whitespace 4s after fast-path chunk must NOT extend the idle deadline.
    t.mock.timers.tick(1000);
    tracker.ingest('fp-1', '   \r\n\t  ');
    assert.equal(act.lastActivityAt, firstActivityAt + 3000);
    t.mock.timers.tick(1000);
    assert.equal(sessionActivityLevel(act), 'completed');
    assert.deepEqual(changes, ['fp-1', 'fp-1']);
    tracker.dispose();
  });

  it('scans only the bounded 4 KiB tail for heuristics while honoring OSC wait markers anywhere', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const { tracker } = makeTracker();

    // AI marker placed before the final 4 KiB window is outside the bounded heuristic tail.
    const plainTail = '0123456789\n'.repeat(6000);
    tracker.ingest('tail-1', `Claude: early header\n${plainTail}`);
    const act1 = tracker.sessions.get('tail-1');
    assert.equal(act1.isAi, false);
    assert.equal(sessionActivityLevel(act1), 'streaming');

    // Heuristic prompt inside the final 4 KiB of a 64 KiB burst still triggers waiting.
    tracker.ingest('tail-2', `${plainTail}\x1b[32mProceed with deploy? (y/n)\x1b[0m`);
    assert.equal(sessionActivityLevel(tracker.sessions.get('tail-2')), 'waiting');

    // Explicit OSC wait marker still wins even when followed by >4 KiB of output.
    tracker.ingest('tail-3', `${WAIT_ON}\n${plainTail}`);
    assert.equal(sessionActivityLevel(tracker.sessions.get('tail-3')), 'waiting');
    tracker.dispose();
  });

  it('consolidates timers across many concurrent sessions and clears on noteClosed/dispose', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let setCalls = 0;
    const activeTimers = new Set();
    globalThis.setTimeout = (fn, delay, ...args) => {
      setCalls += 1;
      const handle = origSetTimeout(() => {
        activeTimers.delete(handle);
        fn();
      }, delay, ...args);
      activeTimers.add(handle);
      return handle;
    };
    globalThis.clearTimeout = (handle) => {
      if (handle !== undefined) activeTimers.delete(handle);
      return origClearTimeout(handle);
    };

    try {
      const { tracker } = makeTracker();
      // 5 concurrent sessions, 20 chunks each (100 chunks over 1s, starting at epoch 0).
      for (let round = 0; round < 20; round += 1) {
        for (let s = 0; s < 5; s += 1) {
          tracker.ingest(`s-${s}`, `step ${round}\n`);
        }
        t.mock.timers.tick(50);
      }

      // Single deadline timer avoids creating per-chunk or per-session timers: at most 1 live timer.
      assert.ok(activeTimers.size <= 1, `expected at most 1 live timer, got ${activeTimers.size}`);
      assert.ok(setCalls < 25, `expected consolidated timer allocations (<25 for 100 chunks), got ${setCalls}`);

      for (let s = 0; s < 5; s += 1) {
        assert.equal(sessionActivityLevel(tracker.sessions.get(`s-${s}`)), 'streaming');
      }

      // At t = 1000, s-1..s-4 last flushed at t = 900/950 (idle deadline <= 5950).
      // Advance 500ms to t = 1500, then push s-0 forward to deadline 6500.
      t.mock.timers.tick(500);
      tracker.ingest('s-0', '67890\n');
      t.mock.timers.tick(4500); // t = 6000: s-1..s-4 passed IDLE_MS, s-0 (6500) has not.
      assert.equal(sessionActivityLevel(tracker.sessions.get('s-0')), 'streaming');
      for (let s = 1; s < 5; s += 1) {
        assert.equal(sessionActivityLevel(tracker.sessions.get(`s-${s}`)), 'completed');
      }

      // Closing remaining active sessions leaves zero pending timers.
      for (let s = 0; s < 5; s += 1) tracker.noteClosed(`s-${s}`);
      assert.equal(activeTimers.size, 0);
      tracker.dispose();
      assert.equal(activeTimers.size, 0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it('recognizes agy 8-dot Braille spinners and ignores OSC 11 color replies echoed on bare restored PowerShell prompts', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5_000_000 });
    const { tracker } = makeTracker();
    try {
      // Bare restored PowerShell shell echoing xterm OSC 11 background color reply must remain idle (not spin).
      tracker.ingest('shell-2331', 'PS E:\\Work\\themes\\f1genz\\Purity\\Sapo-Demo-36rjicda> ]11;rgb:0707/0b0b/1111\\');
      assert.equal(sessionActivityLevel(tracker.sessions.get('shell-2331')), 'idle');
      tracker.ingest('shell-2331', '\x1b]11;rgb:0707/0b0b/1111\x1b\\');
      assert.equal(sessionActivityLevel(tracker.sessions.get('shell-2331')), 'idle');
      tracker.ingest('shell-2331', 'PS E:\\Work\\themes\\Sapo> ]11;rgb:0707/0]11;rgb:0707/0b]11;rgb:0707/0b0b/1111\\');
      assert.equal(sessionActivityLevel(tracker.sessions.get('shell-2331')), 'idle');

      // Agy 8-dot Braille spinner + Running command must classify as AI streaming (isAi=true).
      tracker.ingest('agy-2327', '\x1b[?2026h\r\x1b[2A⣟  \x1b[90mRunning command... 1\x1b[94m3s\x1b[m\n\n\x1b[23D\x1b[?2026l');
      const act = tracker.sessions.get('agy-2327');
      assert.equal(sessionActivityLevel(act), 'streaming');
      assert.equal(act.isAi, true, 'agy 8-dot Braille spinner must mark session as AI');
    } finally {
      tracker.dispose();
    }
  });
});