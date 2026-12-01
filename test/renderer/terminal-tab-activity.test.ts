/**
 * Terminal tab activity: streaming indicators and AI pulse across background tabs.
 *
 * Drives the real shipped `src/renderer/standalone.js` inside the shared vm harness.
 * Exercises tab-strip activity updates when data arrives for active, background,
 * and sleeping sessions.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { loadStandalone, type FakeElement, type StandaloneHarness } from './standalone-harness';

const flush = async (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

/**
 * Session ids as a plain host-realm array.
 *
 * `sessions` lives inside the vm context, so anything derived from it carries the
 * vm's Array.prototype and `assert.deepStrictEqual` would reject it as
 * "same structure but not reference-equal". `Array.from` normalizes the realm.
 */
const sessionIds = (harness: StandaloneHarness): string[] =>
  Array.from(harness.getSessions(), (session) => String(session.id));

const wrapFor = (harness: StandaloneHarness, sessionId: string): FakeElement => {
  const wrap = harness.tabsRoot.querySelector('.terminal-tab-wrap[data-session-id="' + sessionId + '"]');
  assert.ok(wrap, 'expected a tab wrap for ' + sessionId);
  return wrap;
};

const hasAiPulse = (wrap: FakeElement): boolean => {
  const icon = wrap.querySelector('.terminal-tab-icon');
  return Boolean(icon && /terminal-tab-ai-pulse/.test(icon.innerHTML));
};

const hasSleepIcon = (wrap: FakeElement): boolean => {
  const icon = wrap.querySelector('.terminal-tab-icon');
  return Boolean(icon && /terminal-tab-sleep-icon/.test(icon.innerHTML));
};

const hasWaitingPulse = (wrap: FakeElement): boolean => {
  const icon = wrap.querySelector('.terminal-tab-icon');
  return Boolean(icon && /terminal-tab-waiting-pulse/.test(icon.innerHTML) && icon.innerHTML.includes('?'));
};

/** Replace the renderer's live session list the way a `session` broadcast does. */
function seed(harness: StandaloneHarness, list: unknown[], active: string): void {
  harness.setSessions(list);
  harness.setActiveId(active);
}

describe('Renderer terminal tab activity', () => {
  it('updates streaming indicator and AI pulse on background tab when terminal data arrives', async () => {
    const harness = loadStandalone();
    await flush();

    const list = [
      { id: 's1', name: 'Active', state: 'running' },
      { id: 's2', name: 'Background', state: 'running' },
    ];
    seed(harness, list, 's1');
    harness.renderTabs();

    const wrapS2Before = wrapFor(harness, 's2');
    assert.strictEqual(wrapS2Before.classList.contains('is-streaming'), false);
    assert.strictEqual(hasAiPulse(wrapS2Before), false);

    harness.emitData({
      sessionId: 's2',
      data: 'Claude: Analyzing the code and streaming token response...\n',
      seq: 1,
      generation: 1,
    });
    await flush();

    const wrapS2After = wrapFor(harness, 's2');
    assert.strictEqual(
      wrapS2After.classList.contains('is-streaming'),
      true,
      'background tab wrap must have is-streaming class',
    );
    assert.strictEqual(
      hasAiPulse(wrapS2After),
      true,
      'background tab wrap must contain a .terminal-tab-ai-pulse element',
    );
  });

  it('updates streaming indicator and AI pulse on active tab when terminal data arrives', async () => {
    const harness = loadStandalone();
    await flush();

    const list = [
      { id: 's1', name: 'Active', state: 'running' },
      { id: 's2', name: 'Background', state: 'running' },
    ];
    seed(harness, list, 's1');
    harness.renderTabs();

    const wrapS1Before = wrapFor(harness, 's1');
    assert.strictEqual(wrapS1Before.classList.contains('is-streaming'), false);
    assert.strictEqual(hasAiPulse(wrapS1Before), false);

    harness.emitData({
      sessionId: 's1',
      data: 'Claude: Thinking through the implementation...\n',
      seq: 1,
      generation: 1,
    });
    await flush();

    const wrapS1After = wrapFor(harness, 's1');
    assert.strictEqual(
      wrapS1After.classList.contains('is-streaming'),
      true,
      'active tab wrap must have is-streaming class',
    );
    assert.strictEqual(
      hasAiPulse(wrapS1After),
      true,
      'active tab wrap must contain a .terminal-tab-ai-pulse element',
    );
  });

  it('preserves sleeping presentation and does not mark streaming when data arrives for a sleeping session', async () => {
    const harness = loadStandalone();
    await flush();

    const list = [
      { id: 's1', name: 'Active', state: 'running' },
      { id: 's3', name: 'Sleeping Session', state: 'sleeping' },
    ];
    seed(harness, list, 's1');
    harness.renderTabs();

    const wrapS3Before = wrapFor(harness, 's3');
    assert.strictEqual(wrapS3Before.classList.contains('is-streaming'), false);
    assert.strictEqual(hasSleepIcon(wrapS3Before), true, 'sleeping tab must show sleep icon');

    harness.emitData({
      sessionId: 's3',
      data: 'Claude: Output sent while asleep...\n',
      seq: 1,
      generation: 1,
    });
    await flush();

    const wrapS3After = wrapFor(harness, 's3');
    assert.strictEqual(
      wrapS3After.classList.contains('is-streaming'),
      false,
      'sleeping tab must not have is-streaming class',
    );
    assert.strictEqual(
      hasAiPulse(wrapS3After),
      false,
      'sleeping tab must not contain an ai pulse element',
    );
    assert.strictEqual(
      hasSleepIcon(wrapS3After),
      true,
      'sleeping tab must retain sleep icon',
    );
  });

  it('shows question mark waiting pulse when terminal requests user answer and clears on resolve', async () => {
    const harness = loadStandalone();
    await flush();

    const list = [
      { id: 's1', name: 'Active', state: 'running' },
      { id: 's2', name: 'Agent Tab', state: 'running' },
    ];
    seed(harness, list, 's1');
    harness.renderTabs();

    const wrapS2 = wrapFor(harness, 's2');
    assert.strictEqual(wrapS2.classList.contains('is-waiting'), false);
    assert.strictEqual(hasWaitingPulse(wrapS2), false);

    // 1. Emit OSC wait sequence
    harness.emitData({
      sessionId: 's2',
      data: '\x1b]777;antifan;wait=1;Do%20you%20want%20to%20proceed%3F\x07',
      seq: 1,
      generation: 1,
    });
    await flush();

    assert.strictEqual(wrapS2.classList.contains('is-waiting'), true, 'tab must have is-waiting class');
    assert.strictEqual(hasWaitingPulse(wrapS2), true, 'tab icon must show pulsing question mark ?');
    assert.strictEqual(
      wrapS2.querySelector('.terminal-tab-status-beacon')?.className,
      'terminal-tab-status-beacon waiting',
    );

    // 2. Emit clear wait sequence
    harness.emitData({
      sessionId: 's2',
      data: '\x1b]777;antifan;wait=0\x07',
      seq: 2,
      generation: 1,
    });
    await flush();

    assert.strictEqual(wrapS2.classList.contains('is-waiting'), false, 'is-waiting must be cleared');
    assert.strictEqual(hasWaitingPulse(wrapS2), false, 'waiting pulse must be removed');

    // 3. Emit OSC split across two chunk boundaries
    harness.emitData({
      sessionId: 's2',
      data: 'Some preamble...\x1b]777;anti',
      seq: 3,
      generation: 1,
    });
    await flush();
    harness.emitData({
      sessionId: 's2',
      data: 'fan;wait=1;Split%20chunk\x07',
      seq: 4,
      generation: 1,
    });
    await flush();
    assert.strictEqual(wrapS2.classList.contains('is-waiting'), true, 'split OSC must still trigger waiting');
  });

  it('skips DOM innerHTML rewrites when tab state is unchanged and updates beacon via classList/title', async () => {
    const harness = loadStandalone();
    await flush();

    const list = [
      { id: 's1', name: 'Active', state: 'running' },
      { id: 's2', name: 'Background', state: 'running' },
    ];
    seed(harness, list, 's1');
    harness.renderTabs();

    const wrapS2 = wrapFor(harness, 's2');
    const iconEl = wrapS2.querySelector('.terminal-tab-icon');
    const beaconEl = wrapS2.querySelector('.terminal-tab-status-beacon');
    assert.ok(iconEl && beaconEl);

    let iconHtmlWrites = 0;
    let iconHtmlValue = iconEl.innerHTML;
    Object.defineProperty(iconEl, 'innerHTML', {
      configurable: true,
      get: () => iconHtmlValue,
      set: (value: string) => {
        iconHtmlWrites += 1;
        iconHtmlValue = value;
      },
    });

    let beaconHtmlWrites = 0;
    let beaconHtmlValue = beaconEl.innerHTML;
    Object.defineProperty(beaconEl, 'innerHTML', {
      configurable: true,
      get: () => beaconHtmlValue,
      set: (value: string) => {
        beaconHtmlWrites += 1;
        beaconHtmlValue = value;
      },
    });

    // Repeated renderTabs while idle must not rewrite icon or beacon DOM.
    harness.renderTabs();
    harness.renderTabs();
    assert.strictEqual(iconHtmlWrites, 0);
    assert.strictEqual(beaconHtmlWrites, 0);

    // First streaming AI chunk transitions idle -> streaming-ai (1 icon write, 0 beacon innerHTML writes).
    harness.emitData({ sessionId: 's2', data: 'Claude: analyzing\n', seq: 1, generation: 1 });
    await flush();
    assert.strictEqual(iconHtmlWrites, 1);
    assert.strictEqual(beaconHtmlWrites, 0);
    assert.strictEqual(beaconEl.className, 'terminal-tab-status-beacon streaming');
    assert.strictEqual(beaconEl.title, '⚡ AI đang phản hồi...');

    // Repeated streaming chunks and renderTabs keep the same visual state -> zero DOM rewrites.
    harness.emitData({ sessionId: 's2', data: '123456\n', seq: 2, generation: 1 });
    harness.emitData({ sessionId: 's2', data: '789012\n', seq: 3, generation: 1 });
    harness.renderTabs();
    await flush();
    assert.strictEqual(iconHtmlWrites, 1);
    assert.strictEqual(beaconHtmlWrites, 0);

    // Transition streaming-ai -> waiting -> idle: 1 icon write per real transition, still 0 beacon innerHTML writes.
    harness.emitData({ sessionId: 's2', data: '\x1b]777;antifan;wait=1\x07', seq: 4, generation: 1 });
    await flush();
    assert.strictEqual(iconHtmlWrites, 2);
    assert.strictEqual(beaconHtmlWrites, 0);
    assert.strictEqual(beaconEl.className, 'terminal-tab-status-beacon waiting');

    harness.emitData({ sessionId: 's2', data: '\x1b]777;antifan;wait=0\x07', seq: 5, generation: 1 });
    await flush();
    assert.strictEqual(iconHtmlWrites, 3);
    assert.strictEqual(beaconHtmlWrites, 0);
    assert.strictEqual(beaconEl.className, 'terminal-tab-status-beacon');
    assert.strictEqual(beaconEl.title, '');
  });

  it('repaints active state onto a recreated tab wrap when a tab disappears and returns', async () => {
    const harness = loadStandalone();
    await flush();

    const fullList = [
      { id: 's1', name: 'Active', state: 'running' },
      { id: 's2', name: 'Background', state: 'running' },
    ];
    seed(harness, fullList, 's1');
    harness.renderTabs();

    harness.emitData({ sessionId: 's2', data: 'Claude: building bundle...\n', seq: 1, generation: 1 });
    await flush();
    assert.strictEqual(wrapFor(harness, 's2').classList.contains('is-streaming'), true);

    // Remove s2 wrap from DOM (e.g., filtered out), then restore s2 so a fresh wrap is built.
    seed(harness, [{ id: 's1', name: 'Active', state: 'running' }], 's1');
    harness.renderTabs();
    assert.strictEqual(
      harness.tabsRoot.querySelector('.terminal-tab-wrap[data-session-id="s2"]'),
      null,
    );

    seed(harness, fullList, 's1');
    harness.renderTabs();
    const recreatedWrap = wrapFor(harness, 's2');
    assert.strictEqual(recreatedWrap.classList.contains('is-streaming'), true);
    assert.strictEqual(hasAiPulse(recreatedWrap), true);
    assert.strictEqual(
      recreatedWrap.querySelector('.terminal-tab-status-beacon')?.className,
      'terminal-tab-status-beacon streaming',
    );
  });
});
