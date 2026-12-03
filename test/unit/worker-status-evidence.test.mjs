// Every worker-status answer carries an `evidence` table naming what was actually read, so a quiet worker is never
// reported as running on silence alone: `unknown`/`unverifiable` stay visible as such (AK observation discipline).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { agyEvidence, ompEvidence, status } from "../../scripts/leader/worker-status.mjs";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "worker-status-evidence-"));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const sourceNames = (rows) => rows.map((r) => r.source);

describe("omp evidence", () => {
  test("names run file, process, heartbeat and transcript, and marks a missing transcript missing", () => {
    const now = 1_000_000;
    const rows = ompEvidence("E:/runs", "terminal-7", { state: "running", pid: process.pid, lastEventAt: now - 30_000 }, { file: null, effective: { state: "running" }, live: { dead: false } }, now);
    assert.deepEqual(sourceNames(rows), ["run-file", "process", "heartbeat", "transcript", "effective-state"]);
    assert.equal(rows[0].value, "running");
    assert.equal(rows[0].detail, "E:/runs/terminal-7.json");
    assert.equal(rows[1].value, "alive");
    assert.equal(rows[2].value, 30);
    assert.equal(rows[2].unit, "secAgo");
    assert.equal(rows[3].value, "missing");
    assert.equal(rows.some((r) => r.source === "stale"), false);
  });

  test("a dead liveness adds the stale row with its reason", () => {
    const rows = ompEvidence("E:/runs", "terminal-7", { state: "running", pid: 0, lastEventAt: 5 }, { file: "x.jsonl", effective: { state: "running" }, live: { dead: true, why: "silent 4000 s" } }, 1_000_000);
    assert.equal(rows.find((r) => r.source === "process").value, "unknown");
    assert.equal(rows.find((r) => r.source === "stale").value, "silent 4000 s");
  });
});

describe("agy evidence", () => {
  test("names registry, pane, job, hook and activity age; an unreadable pane says so", () => {
    const now = 500_000;
    const rows = agyEvidence(
      { registryState: "alive", assignedAt: now - 120_000, jobMatch: { job: { job: "261203-x" }, round: { n: 2 } }, hookActivity: { lastEvent: "Stop" }, paneInfo: null },
      { lastActivityAt: now - 60_000, source: "worktree" },
      now,
    );
    assert.deepEqual(sourceNames(rows), ["registry", "assignedAt", "pane", "job", "hook", "worktree"]);
    assert.equal(rows[0].value, "alive");
    assert.equal(rows[2].value, "unreadable");
    assert.equal(rows[3].value, "261203-x round 2");
    assert.equal(rows[5].value, 60);
  });

  test("an unavailable pane carries the probe reason instead of a silent empty read", () => {
    const rows = agyEvidence({ registryState: "unknown", paneInfo: { available: false, reason: "no-bridge" } }, {}, 1);
    assert.equal(rows[0].value, "unknown");
    assert.equal(rows[1].value, "unavailable: no-bridge");
  });
});

describe("status output", () => {
  test("an OMP run file yields evidence rows in the status answer", () => {
    const runsDir = path.join(ROOT, "runs");
    const sessionsDir = path.join(ROOT, "sessions");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, "terminal-9.json"), JSON.stringify({ schema: 1, terminalSessionId: "terminal-9", ompSessionId: "omp-1", state: "running", runSeq: 2, pid: process.pid, lastEventAt: Date.now() - 5_000, updatedAt: Date.now() }));
    const { code, out } = status({ runsDir, sessionsDir, configDir: path.join(ROOT, "config"), terminal: "terminal-9", env: {} });
    assert.equal(code, 0);
    assert.ok(Array.isArray(out.evidence) && out.evidence.length >= 4, JSON.stringify(out));
    assert.equal(out.evidence.find((r) => r.source === "run-file").value, "running");
    assert.equal(out.evidence.find((r) => r.source === "process").value, "alive");
    assert.equal(out.evidence.find((r) => r.source === "transcript").value, "missing");
  });
});
