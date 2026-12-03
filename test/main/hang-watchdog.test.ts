import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  HangWatchdog,
  StallDetector,
  appendHangIncident,
  hangIncidentFilePath,
  type HangIncident,
} from '../../src/main/diagnostics/hang-watchdog';

describe('StallDetector', () => {
  it('stays quiet when every tick arrives on schedule', () => {
    const detector = new StallDetector({ thresholdMs: 3_000, startAt: 0 });
    for (let i = 1; i <= 5; i += 1) assert.equal(detector.note(1_000, i * 1_000), null);
  });

  it('reports only the blocked time above the scheduled interval', () => {
    const detector = new StallDetector({ thresholdMs: 3_000, startAt: 0 });
    const incident = detector.note(1_000, 5_000);
    assert.ok(incident);
    assert.equal(incident.gapMs, 5_000);
    assert.equal(incident.stalledMs, 4_000);
    assert.equal(incident.startedAt, 0);
    assert.equal(incident.detectedAt, 5_000);
    assert.equal(incident.thresholdMs, 3_000);
  });

  it('treats a stall exactly at the threshold as an incident', () => {
    const below = new StallDetector({ thresholdMs: 3_000, startAt: 0 });
    assert.equal(below.note(1_000, 3_999), null, '2.999 s stalled is still below the threshold');
    const atThreshold = new StallDetector({ thresholdMs: 3_000, startAt: 0 });
    assert.equal(atThreshold.note(1_000, 4_000)?.stalledMs, 3_000);
  });

  it('measures the next tick from the incident instead of reporting it twice', () => {
    const detector = new StallDetector({ thresholdMs: 3_000, startAt: 0 });
    assert.ok(detector.note(1_000, 9_000));
    // Every tick, incident or not, becomes the new measurement origin.
    assert.equal(detector.note(1_000, 10_000), null);
    assert.equal(detector.note(1_000, 14_000)?.stalledMs, 3_000);
  });
});

describe('HangWatchdog', () => {
  it('samples once per incident and stops at the incident cap', () => {
    let nowMs = 0;
    const incidents: HangIncident[] = [];
    const timer: { fire: (() => void) | null } = { fire: null };
    const watchdog = new HangWatchdog({
      intervalMs: 1_000,
      thresholdMs: 3_000,
      maxIncidents: 2,
      now: () => nowMs,
      sample: () => ({
        rssMb: 512,
        heapUsedMb: 128,
        activeResources: 12,
        activeResourceKinds: { TCPSocketWrap: 2 },
        rendererProcesses: 9,
        agentProcessCount: 4,
      }),
      onIncident: (incident) => incidents.push(incident),
      setIntervalFn: (callback) => {
        timer.fire = callback;
        return { unref: () => undefined } as unknown as NodeJS.Timeout;
      },
      clearIntervalFn: () => {
        timer.fire = null;
      },
    });

    watchdog.start();
    assert.ok(timer.fire, 'start schedules a timer');

    // Three on-time ticks, then a 6 s stall.
    for (let i = 1; i <= 3; i += 1) {
      nowMs = i * 1_000;
      timer.fire!();
    }
    assert.equal(incidents.length, 0);

    nowMs = 9_000;
    timer.fire!();
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]!.stalledMs, 5_000);
    assert.equal(incidents[0]!.sample?.agentProcessCount, 4);

    nowMs = 16_000;
    timer.fire!();
    assert.equal(incidents.length, 2);
    assert.equal(timer.fire, null, 'the cap stops the timer');
  });

  it('keeps the timer alive when sampling throws', () => {
    let nowMs = 0;
    const incidents: HangIncident[] = [];
    const timer: { fire: (() => void) | null } = { fire: null };
    const watchdog = new HangWatchdog({
      intervalMs: 1_000,
      thresholdMs: 1_000,
      now: () => nowMs,
      sample: () => {
        throw new Error('process metrics unavailable');
      },
      onIncident: (incident) => incidents.push(incident),
      setIntervalFn: (callback) => {
        timer.fire = callback;
        return { unref: () => undefined } as unknown as NodeJS.Timeout;
      },
    });
    watchdog.start();
    nowMs = 10_000;
    timer.fire!();
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]!.sample, null);
    watchdog.stop();
  });
});

describe('hang incident files', () => {
  it('appends one JSON line per incident under a dated file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-hang-'));
    const incident: HangIncident = {
      startedAt: 0,
      detectedAt: new Date(2026, 11, 3, 10, 0, 0).getTime(),
      gapMs: 5_000,
      stalledMs: 4_000,
      thresholdMs: 3_000,
      sample: null,
    };
    assert.equal(appendHangIncident(dir, incident), true);
    assert.equal(appendHangIncident(dir, incident), true);
    const file = hangIncidentFilePath(dir, incident.detectedAt);
    assert.match(path.basename(file), /^hangs-20261203\.jsonl$/);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]!).stalledMs, 4_000);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports a failed write instead of throwing', () => {
    const incident: HangIncident = {
      startedAt: 0,
      detectedAt: 0,
      gapMs: 0,
      stalledMs: 0,
      thresholdMs: 0,
      sample: null,
    };
    const filePath = path.join(os.tmpdir(), 'af-hang-not-a-dir');
    fs.writeFileSync(filePath, 'x');
    try {
      assert.equal(appendHangIncident(filePath, incident), false);
    } finally {
      fs.rmSync(filePath, { force: true });
    }
  });
});
