import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  URGENT_HIDDEN_MS,
  WIN32_SOFT_HEADROOM_MIN_TOTAL_KB,
  WIN32_SOFT_HEADROOM_ALARM_FREE_KB,
  WIN32_SOFT_HEADROOM_CLEAR_FREE_KB,
  createSoftPhysicalHeadroomAlarm,
  createUrgentDiscard,
  readSystemMemoryLevel,
  type UrgentDiscardCandidate,
  type UrgentDiscardHost,
} from '../../../src/main/browser/memory-pressure-discard';

const MIB = 1024;

describe('readSystemMemoryLevel', () => {
  it('maps Windows available physical memory onto Chromium\'s 1000/400 MiB thresholds', () => {
    assert.equal(readSystemMemoryLevel('win32', () => ({ free: 4000 * MIB })), 'none');
    assert.equal(readSystemMemoryLevel('win32', () => ({ free: 1000 * MIB })), 'moderate');
    assert.equal(readSystemMemoryLevel('win32', () => ({ free: 401 * MIB })), 'moderate');
    assert.equal(readSystemMemoryLevel('win32', () => ({ free: 400 * MIB })), 'critical');
  });

  it('counts file-backed pages as available on macOS', () => {
    assert.equal(readSystemMemoryLevel('darwin', () => ({ free: 300 * MIB, fileBacked: 1000 * MIB })), 'none');
    assert.equal(readSystemMemoryLevel('darwin', () => ({ free: 300 * MIB, fileBacked: 800 * MIB })), 'moderate');
    assert.equal(readSystemMemoryLevel('darwin', () => ({ free: 300 * MIB, fileBacked: 400 * MIB })), 'critical');
  });

  it('never reports pressure from a failed or unusable reading', () => {
    assert.equal(readSystemMemoryLevel('win32', () => { throw new Error('no reading'); }), 'none');
    assert.equal(readSystemMemoryLevel('win32', () => ({})), 'none');
    assert.equal(readSystemMemoryLevel('aix', () => ({ free: 0 })), 'none');
  });
});

function fakeHost(candidate: UrgentDiscardCandidate | null, result = true) {
  const discarded: Array<[string, number]> = [];
  const host: UrgentDiscardHost = {
    urgentDiscardCandidate: () => candidate,
    urgentDiscardTab: async (tabId, episodeKey) => {
      discarded.push([tabId, episodeKey]);
      return result;
    },
  };
  return { host, discarded };
}

describe('createUrgentDiscard', () => {
  const hidden = (tabId: string, hiddenForMs: number): UrgentDiscardCandidate => ({ tabId, hiddenForMs, episodeKey: 1000 - hiddenForMs });

  it('frees nothing while memory is healthy', async () => {
    const a = fakeHost(hidden('a', URGENT_HIDDEN_MS * 3));
    const discard = createUrgentDiscard({ now: () => 1000, memoryLevel: () => 'moderate', commitAlarmed: () => false, hosts: () => [a.host] });
    await discard.sample();
    assert.deepEqual(a.discarded, []);
  });

  it('frees only the page hidden the longest across every window, one per sample', async () => {
    const a = fakeHost(hidden('a', URGENT_HIDDEN_MS + 1));
    const b = fakeHost(hidden('b', URGENT_HIDDEN_MS * 2));
    const records: Array<Record<string, unknown>> = [];
    const discard = createUrgentDiscard({
      now: () => 1000,
      memoryLevel: () => 'critical',
      commitAlarmed: () => false,
      hosts: () => [a.host, b.host],
      record: (_event, fields) => records.push(fields),
    });
    await discard.sample();
    assert.deepEqual(a.discarded, []);
    assert.deepEqual(b.discarded, [['b', 1000 - URGENT_HIDDEN_MS * 2]]);
    assert.equal(records.length, 1);
    assert.equal(records[0]?.freed, true);
  });

  it('a commit-charge alarm is pressure even when physical memory looks fine', async () => {
    const a = fakeHost(hidden('a', URGENT_HIDDEN_MS));
    const discard = createUrgentDiscard({ now: () => 1000, memoryLevel: () => 'none', commitAlarmed: () => true, hosts: () => [a.host] });
    await discard.sample();
    assert.equal(a.discarded.length, 1);
  });

  it('never frees a page hidden less than the urgent floor, whatever a host offers', async () => {
    const a = fakeHost(hidden('a', URGENT_HIDDEN_MS - 1));
    const discard = createUrgentDiscard({ now: () => 1000, memoryLevel: () => 'critical', commitAlarmed: () => false, hosts: () => [a.host] });
    await discard.sample();
    assert.deepEqual(a.discarded, []);
  });

  it('starts no second discard while one is still running, and a throwing host is skipped', async () => {
    const pending = Promise.withResolvers<boolean>();
    const calls: string[] = [];
    const slow: UrgentDiscardHost = {
      urgentDiscardCandidate: () => hidden('slow', URGENT_HIDDEN_MS),
      urgentDiscardTab: (tabId) => {
        calls.push(tabId);
        return calls.length === 1 ? pending.promise : Promise.resolve(true);
      },
    };
    const broken: UrgentDiscardHost = {
      urgentDiscardCandidate: () => { throw new Error('host gone'); },
      urgentDiscardTab: async () => true,
    };
    const discard = createUrgentDiscard({ now: () => 1000, memoryLevel: () => 'critical', commitAlarmed: () => false, hosts: () => [broken, slow] });
    const first = discard.sample();
    await discard.sample();
    assert.deepEqual(calls, ['slow']);
    pending.resolve(false);
    await first;
    await discard.sample();
    assert.deepEqual(calls, ['slow', 'slow'], 'the next sample runs once the first settled');
  });
});

describe('createSoftPhysicalHeadroomAlarm', () => {
  it('uses 2-minute urgent hidden floor and 1536/2048 MiB hysteresis on >=12 GiB Windows hosts', () => {
    assert.equal(URGENT_HIDDEN_MS, 2 * 60_000);
    let free = WIN32_SOFT_HEADROOM_ALARM_FREE_KB;
    const total = WIN32_SOFT_HEADROOM_MIN_TOTAL_KB;
    const alarm = createSoftPhysicalHeadroomAlarm('win32', () => ({ total, free }));

    assert.equal(alarm(), false, 'first low sample arms streak without triggering yet');
    assert.equal(alarm(), true, 'second consecutive low sample triggers alarm');
    free = WIN32_SOFT_HEADROOM_CLEAR_FREE_KB;
    assert.equal(alarm(), true, 'stays armed until free exceeds hysteresis ceiling');
    free = WIN32_SOFT_HEADROOM_CLEAR_FREE_KB + 1024;
    assert.equal(alarm(), false, 'clears once free exceeds ceiling');
  });

  it('ignores non-win32 platforms, <12 GiB machines, and throwing readers', () => {
    assert.equal(createSoftPhysicalHeadroomAlarm('darwin', () => ({ total: 16 * 1024 * MIB, free: 512 * MIB }))(), false);
    assert.equal(createSoftPhysicalHeadroomAlarm('win32', () => ({ total: 8 * 1024 * MIB, free: 512 * MIB }))(), false);
    assert.equal(createSoftPhysicalHeadroomAlarm('win32', () => { throw new Error('boom'); })(), false);
  });
});
