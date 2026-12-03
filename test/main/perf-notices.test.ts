import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  PERF_NOTICE_COOLDOWN_MS,
  PerfNoticeGate,
  evaluatePerfNotices,
  type PerfSignals,
} from '../../src/main/diagnostics/perf-notices';

function healthy(): PerfSignals {
  return {
    freeRamMb: 6_000,
    totalRamMb: 16_000,
    commitUsedMb: 4_000,
    commitLimitMb: 24_000,
    diskFreeMb: 200_000,
    diskTotalMb: 500_000,
    agentTreePrivateMb: 1_000,
    rendererCount: 3,
  };
}

describe('evaluatePerfNotices', () => {
  it('stays silent on a healthy machine', () => {
    assert.deepEqual(evaluatePerfNotices(healthy()), []);
  });

  it('warns on low RAM only when both the absolute and the ratio floor are crossed', () => {
    const ratioOnly = { ...healthy(), freeRamMb: 1_500 };
    assert.deepEqual(evaluatePerfNotices(ratioOnly), []);
    // 700 MB on an 8 GB box is 8.75% free: under the absolute floor but above the ratio floor.
    const absoluteOnly = { ...healthy(), freeRamMb: 700, totalRamMb: 8_000 };
    assert.deepEqual(evaluatePerfNotices(absoluteOnly), []);

    const pressure = evaluatePerfNotices({ ...healthy(), freeRamMb: 500 });
    assert.equal(pressure[0]?.kind, 'memory-pressure');
    assert.equal(pressure[0]?.severity, 'warn');
    assert.match(pressure[0]?.body ?? '', /500 MB/);

    const critical = evaluatePerfNotices({ ...healthy(), freeRamMb: 200 });
    assert.equal(critical[0]?.severity, 'critical');
  });

  it('escalates commit pressure at 90% and 97%', () => {
    const warn = evaluatePerfNotices({ ...healthy(), commitUsedMb: 22_000 });
    assert.equal(warn[0]?.kind, 'commit-pressure');
    assert.equal(warn[0]?.severity, 'warn');
    const critical = evaluatePerfNotices({ ...healthy(), commitUsedMb: 23_500 });
    assert.equal(critical[0]?.severity, 'critical');
  });

  it('skips disk when the volume could not be read and flags near-full disks otherwise', () => {
    assert.deepEqual(evaluatePerfNotices({ ...healthy(), diskFreeMb: null, diskTotalMb: null }), []);
    const notice = evaluatePerfNotices({ ...healthy(), diskFreeMb: 2_000 });
    assert.equal(notice[0]?.kind, 'disk-pressure');
    assert.equal(notice[0]?.severity, 'warn');
    const critical = evaluatePerfNotices({ ...healthy(), diskFreeMb: 900 });
    assert.equal(critical[0]?.severity, 'critical');
  });

  it('flags a heavy agent tree and too many renderers', () => {
    const notices = evaluatePerfNotices({ ...healthy(), agentTreePrivateMb: 12_000, rendererCount: 12 });
    assert.deepEqual(notices.map((notice) => notice.kind), ['worker-tree-heavy', 'renderer-heavy']);
  });
});

describe('PerfNoticeGate', () => {
  it('emits one kind once per cooldown, then again after it expires', () => {
    const gate = new PerfNoticeGate(PERF_NOTICE_COOLDOWN_MS);
    const notices = evaluatePerfNotices({ ...healthy(), freeRamMb: 500 });
    assert.equal(gate.admit(notices, 1_000).length, 1);
    assert.equal(gate.admit(notices, 2_000).length, 0);
    assert.equal(gate.admit(notices, 1_000 + PERF_NOTICE_COOLDOWN_MS).length, 1);
  });

  it('clears the cooldown once the condition disappears', () => {
    const gate = new PerfNoticeGate(60_000);
    const pressure = evaluatePerfNotices({ ...healthy(), freeRamMb: 500 });
    assert.equal(gate.admit(pressure, 1_000).length, 1);
    assert.equal(gate.admit([], 2_000).length, 0);
    assert.equal(gate.admit(pressure, 3_000).length, 1, 'recovered machine warns again immediately');
  });

  it('admits several distinct kinds in one pass and keeps them independent', () => {
    const gate = new PerfNoticeGate(60_000);
    const both = evaluatePerfNotices({ ...healthy(), freeRamMb: 500, rendererCount: 12 });
    assert.equal(gate.admit(both, 1_000).length, 2);
    assert.equal(gate.admit(both, 1_500).length, 0);
    const memoryOnly = evaluatePerfNotices({ ...healthy(), freeRamMb: 500 });
    assert.equal(gate.admit(memoryOnly, 2_000).length, 0, 'memory is still cooling down');
    gate.reset();
    assert.equal(gate.admit(memoryOnly, 2_000).length, 1);
  });
});
