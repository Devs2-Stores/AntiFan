import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  ACTION_EFFECTS_MAX_BYTES,
  assertExpectedUrlBeforeWrite,
  computeActionEffects,
  type ActionSnapshot,
} from '../../src/main/tools/action-effects';
import { CapabilityError } from '../../src/shared/control-plane-contracts';

const base: ActionSnapshot = { url: 'https://shop.example/a', title: 'A', tabIds: ['t1'], consoleErrors: ['old'] };

describe('computeActionEffects', () => {
  it('reports no change for an identical page', () => {
    const effects = computeActionEffects(base, { ...base }, true);
    assert.equal(effects.urlChanged, false);
    assert.equal(effects.titleChanged, false);
    assert.deepEqual(effects.newTabs, []);
    assert.deepEqual(effects.consoleErrors, []);
    assert.equal(effects.settled, true);
    assert.equal(effects.committedUrl, undefined);
  });

  it('reports url, title, new tabs, new console errors and an open dialog', () => {
    const effects = computeActionEffects(
      base,
      { url: 'https://shop.example/b', title: 'B', tabIds: ['t1', 't2'], consoleErrors: ['old', 'TypeError: x'], dialog: { type: 'confirm', message: 'Sure?' } },
      false,
    );
    assert.equal(effects.urlChanged, true);
    assert.equal(effects.committedUrl, 'https://shop.example/b');
    assert.equal(effects.titleChanged, true);
    assert.equal(effects.title, 'B');
    assert.deepEqual(effects.newTabs, [{ id: 't2' }]);
    assert.deepEqual(effects.consoleErrors, ['TypeError: x']);
    assert.deepEqual(effects.dialog, { type: 'confirm', message: 'Sure?' });
    assert.equal(effects.settled, false);
  });

  it('stays within 4 KB however much the page logged, keeping the booleans', () => {
    const noisy = Array.from({ length: 400 }, (_, i) => `Error ${i}: ${'x'.repeat(2000)}`);
    const tabs = Array.from({ length: 200 }, (_, i) => `tab-${i}-${'y'.repeat(300)}`);
    const effects = computeActionEffects(
      { url: 'https://a.example/', title: 'T', tabIds: [], consoleErrors: [] },
      { url: `https://b.example/${'p'.repeat(5000)}`, title: 'U'.repeat(5000), tabIds: tabs, consoleErrors: noisy, dialog: { type: 'alert', message: 'm'.repeat(9000) } },
      true,
    );
    assert.ok(Buffer.byteLength(JSON.stringify(effects), 'utf8') <= ACTION_EFFECTS_MAX_BYTES);
    assert.equal(effects.urlChanged, true);
    assert.equal(effects.titleChanged, true);
  });
});

describe('assertExpectedUrlBeforeWrite', () => {
  it('lets a matching route through (path-only expectation pins the path on any host)', () => {
    assert.doesNotThrow(() => assertExpectedUrlBeforeWrite('https://shop.example/a', 'https://shop.example/a?x=1', 't1'));
    assert.doesNotThrow(() => assertExpectedUrlBeforeWrite('/a', 'https://shop.example/a', 't1'));
  });

  it('refuses a different path with the route-gate code and says nothing started', () => {
    try {
      assertExpectedUrlBeforeWrite('https://shop.example/a', 'https://shop.example/cart', 'tab-9');
      assert.fail('must refuse');
    } catch (err) {
      assert.ok(err instanceof CapabilityError);
      assert.equal(err.code, 'URL_PATH_MISMATCH');
      assert.equal(err.details?.mayHaveStarted, false);
      assert.equal(err.details?.tabId, 'tab-9');
      assert.equal(err.details?.guard, 'expectUrl');
    }
  });

  it('refuses another host and a tab with no committed URL', () => {
    assert.throws(() => assertExpectedUrlBeforeWrite('https://a.example/', 'https://b.example/', 't'), (e: unknown) => e instanceof CapabilityError && e.code === 'URL_HOST_MISMATCH');
    assert.throws(() => assertExpectedUrlBeforeWrite('https://a.example/', 'about:blank', 't'), (e: unknown) => e instanceof CapabilityError && e.code === 'TAB_HAS_NO_COMMITTED_URL');
  });
});
