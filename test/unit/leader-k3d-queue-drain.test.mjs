// leader-k3d-queue-drain.test.mjs - K3d regression tests for durable spawnError persistence,
// needs-me/board surfacing (including queue-events.jsonl fallback), and transient requeue on drain.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const require = createRequire(import.meta.url);
const { SpawnQueue } = require(path.join(ROOT, "scripts", "lib", "spawn-queue.cjs"));
const { buildBoard } = await import(new URL("../../scripts/leader/board.mjs", import.meta.url));
const { enrichNeedsMeBoard } = await import(new URL("../../scripts/leader/job-ready.mjs", import.meta.url));
const lj = await import(new URL("../../scripts/leader/leader-job.mjs", import.meta.url));

const TMP_DIRS = [];
function makeTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

after(() => {
  for (const dir of TMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function writeJob(jobsRoot, name, overrides = {}) {
  const dir = path.join(jobsRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const job = {
    schema: "leader-job/1",
    job: name,
    slug: name,
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
    leader: { terminal: "terminal-lead-1" },
    subject: { kind: "adhoc", title: name },
    scope: { keys: null },
    snapshotBefore: null,
    profile: "adhoc",
    state: "open",
    rounds: [],
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, "job.json"), `${JSON.stringify(job, null, 2)}\n`, "utf8");
  return { dir, job };
}

describe("K3d: durable spawnError on job.json + board/needs-me surfacing", () => {
  test("SpawnQueue mirrors failed/expired ticket errors onto job.json and clears them on spawned", async () => {
    const root = makeTmp("antifan-k3d-q-");
    const jobsRoot = path.join(root, "jobs");
    const { dir: jobDir } = writeJob(jobsRoot, "261216-1909-k3d-mirror");

    let nowMs = 1_797_423_000_000;
    const q = new SpawnQueue({
      dataRoot: root,
      pollMs: 60_000,
      now: () => nowMs,
      probe: async () => ({ ok: true, reasons: [], sampledAt: nowMs }),
    });
    q.registerExecutor("leader-dispatch", async () => {
      throw new Error("queued leader-dispatch failed: simulated crash");
    });

    try {
      const enq = q.enqueue({
        source: "leader-dispatch",
        kind: "agy",
        leaderId: "terminal-lead-1",
        jobDir,
        jobName: "261216-1909-k3d-mirror",
        reasons: ["TERMINAL_LIMIT: RAM"],
        payload: { jobDir, worker: null, autoCreateWorker: true },
      });
      nowMs += 5_000;
      const drain = await q.drainOnce();
      assert.equal(drain.failed.length, 1);

      const jobAfterFail = JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8"));
      assert.equal(jobAfterFail.spawnError?.event, "failed");
      assert.equal(jobAfterFail.spawnError?.ticketId, enq.ticketId);
      assert.match(jobAfterFail.spawnError?.error ?? "", /simulated crash/);

      // Board + enrichNeedsMeBoard surface it in needsMe at high priority
      const board = buildBoard({ jobsRoot, leader: "terminal-lead-1", now: nowMs });
      assert.ok(board.needsMe.includes("261216-1909-k3d-mirror"));
      assert.match(board.rows[0].blocking, /spawn queue failed/);
      assert.equal(board.rows[0].spawnError?.ticketId, enq.ticketId);

      // Re-enqueue with active ticket temporarily hides stale spawnError under queued group
      const enrichedQueued = enrichNeedsMeBoard(board, {
        jobsRoot,
        leader: "terminal-lead-1",
        queuedTickets: [{ ticketId: "sq-retry-1", status: "queued", leaderId: "terminal-lead-1", jobDir, position: 1, reasons: ["CPU 95%"] }],
      });
      assert.equal(enrichedQueued.rows[0].depGroup, "queued");
      assert.equal(enrichedQueued.rows[0].spawnError, undefined);
      assert.equal(enrichedQueued.needsMe.includes("261216-1909-k3d-mirror"), false);

      // Subsequent successful spawn clears job.spawnError
      q.registerExecutor("leader-dispatch", async () => ({ ok: true, worker: "terminal-new-1" }));
      q.enqueue({
        source: "leader-dispatch",
        kind: "agy",
        leaderId: "terminal-lead-1",
        jobDir,
        jobName: "261216-1909-k3d-mirror",
        reasons: ["retry"],
        payload: { jobDir, worker: "terminal-new-1" },
      });
      nowMs += 5_000;
      const drain2 = await q.drainOnce();
      assert.equal(drain2.spawned.length, 1);

      const jobAfterSpawn = JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8"));
      assert.equal(jobAfterSpawn.spawnError, undefined);
    } finally {
      await q.dispose();
    }
  });

  test("buildBoard detects historical failed queue-events.jsonl even when job.json has no spawnError field", () => {
    const root = makeTmp("antifan-k3d-legacy-");
    const jobsRoot = path.join(root, "jobs");
    const { dir: jobDir } = writeJob(jobsRoot, "261216-1930-legacy-failed");
    fs.writeFileSync(
      path.join(jobDir, "queue-events.jsonl"),
      `${JSON.stringify({ schema: "spawn-queue-event/1", at: 1797424232914, event: "queued", ticketId: "sq-legacy-1" })}\n` +
        `${JSON.stringify({ schema: "spawn-queue-event/1", at: 1797424253451, event: "failed", ticketId: "sq-legacy-1", source: "leader-dispatch", kind: "agy", error: "queued leader-dispatch failed: missing required --worker", waitedMs: 20537 })}\n`,
      "utf8",
    );

    const board = buildBoard({ jobsRoot, leader: "terminal-lead-1" });
    assert.ok(board.needsMe.includes("261216-1930-legacy-failed"));
    assert.equal(board.rows[0].spawnError?.ticketId, "sq-legacy-1");
    assert.match(board.rows[0].blocking, /missing required --worker/);
  });

  test("drainLeaderDispatchQueue requeues instead of failing permanently when auto-create hits transient TERMINAL_LIMIT", async () => {
    const root = makeTmp("antifan-k3d-requeue-");
    const jobsRoot = path.join(root, "jobs");
    const runsDir = path.join(root, "runtime", "runs");
    const configDir = path.join(root, "config");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    const { dir: jobDir } = writeJob(jobsRoot, "261216-1936-transient-limit");

    const prev = new Map();
    const overrides = {
      ANTIFAN_DATA_ROOT: root,
      ANTIFAN_CONFIG_DIR: configDir,
      LEADER_JOBS_ROOT: jobsRoot,
      LEADER_RUNS_DIR: runsDir,
      ANTIFAN_TERMINAL_SESSION_ID: "terminal-lead-1",
      ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE: JSON.stringify({ freeMb: 7000, totalMb: 16384, cpuPct: 10, lagMs: 1 }),
    };
    for (const [k, v] of Object.entries(overrides)) {
      prev.set(k, process.env[k]);
      process.env[k] = v;
    }

    try {
      const q = new SpawnQueue({ dataRoot: root, pollMs: 60_000 });
      const enq = q.enqueue({
        source: "leader-dispatch",
        kind: "agy",
        leaderId: "terminal-lead-1",
        jobDir,
        jobName: "261216-1936-transient-limit",
        reasons: ["CPU 98%"],
        payload: { jobDir, worker: null, autoCreateWorker: true, workerTitle: "Retry Pane", cwd: root, cli: "agy", noSend: true },
      });
      q.stop();

      const res = await lj.drainLeaderDispatchQueue(new Map(), {
        silent: true,
        createWorker: async () => {
          throw Object.assign(
            new Error(
              JSON.stringify({
                error: {
                  code: "TERMINAL_LIMIT",
                  message: "TERMINAL_LIMIT: burst cap reached",
                  details: { reason: "MINT_BURST", reasons: ["burst cap reached"], canQueue: true },
                },
              }),
            ),
            { code: "TERMINAL_LIMIT" },
          );
        },
      });
      assert.equal(res.failed.length, 0, "transient TERMINAL_LIMIT must requeue, not fail permanently");
      assert.equal(res.blocked, true);

      const qCheck = new SpawnQueue({ dataRoot: root, pollMs: 60_000 });
      const ticket = qCheck.get(enq.ticketId);
      qCheck.stop();
      assert.equal(ticket?.status, "queued", "ticket must stay queued in FIFO slot after transient burst limit");
      const jobAfter = JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8"));
      assert.equal(jobAfter.spawnError, undefined);
    } finally {
      for (const [k, v] of prev.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("K3f: cancelling a follow-up ticket reconciles stale spawnError on job.json and buildBoard, while older cancel never clears a newer failure", async () => {
    const root = makeTmp("antifan-k3f-cancel-");
    const jobsRoot = path.join(root, "jobs");
    const { dir: jobDir } = writeJob(jobsRoot, "261216-2130-k3f-cancel");

    let nowMs = 1_797_430_000_000;
    const q = new SpawnQueue({
      dataRoot: root,
      pollMs: 60_000,
      now: () => nowMs,
      probe: async () => ({ ok: true, reasons: [], sampledAt: nowMs }),
    });
    q.registerExecutor("leader-dispatch", async () => {
      throw new Error("queued leader-dispatch failed: initial crash");
    });

    try {
      // 1. Ticket #1 fails -> durable spawnError written onto job.json
      const t1 = q.enqueue({
        source: "leader-dispatch",
        kind: "agy",
        leaderId: "terminal-lead-1",
        jobDir,
        jobName: "261216-2130-k3f-cancel",
        reasons: ["CPU 95%"],
        payload: { jobDir, worker: null, autoCreateWorker: true },
      });
      nowMs += 2_000;
      await q.drainOnce();
      const afterFail = JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8"));
      assert.equal(afterFail.spawnError?.ticketId, t1.ticketId);

      // 2. Ticket #2 is enqueued then cancelled -> job.json.spawnError MUST be cleared and board shows no stale error.
      nowMs += 2_000;
      const t2 = q.enqueue({
        source: "leader-dispatch",
        kind: "agy",
        leaderId: "terminal-lead-1",
        jobDir,
        jobName: "261216-2130-k3f-cancel",
        reasons: ["retry"],
        payload: { jobDir, worker: null, autoCreateWorker: true },
      });
      nowMs += 1_000;
      const cancelRes = q.cancel(t2.ticketId, "operator aborted retry");
      assert.equal(cancelRes.cancelled, true);

      const afterCancel = JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8"));
      assert.equal(afterCancel.spawnError, undefined, "cancelled ticket must clear stale spawnError on job.json");
      const boardAfterCancel = buildBoard({ jobsRoot, leader: "terminal-lead-1", now: nowMs });
      assert.equal(boardAfterCancel.rows[0].spawnError, undefined);
      assert.equal(boardAfterCancel.needsMe.includes("261216-2130-k3f-cancel"), false);

      // 3. Legacy job.json that still carries a stale spawnError older than a cancelled event in queue-events.jsonl
      //    must also be reconciled by buildBoard.
      const { dir: legacyDir } = writeJob(jobsRoot, "261216-2131-k3f-legacy-cancel", {
        spawnError: { event: "failed", at: nowMs - 5_000, ticketId: "sq-old-fail", error: "old error" },
      });
      fs.writeFileSync(
        path.join(legacyDir, "queue-events.jsonl"),
        `${JSON.stringify({ schema: "spawn-queue-event/1", at: nowMs - 5_000, event: "failed", ticketId: "sq-old-fail", error: "old error" })}\n` +
          `${JSON.stringify({ schema: "spawn-queue-event/1", at: nowMs - 1_000, event: "cancelled", ticketId: "sq-later-cancel", reason: "cancelled" })}\n`,
        "utf8",
      );
      const boardLegacy = buildBoard({ jobsRoot, leader: "terminal-lead-1", now: nowMs });
      const legacyRow = boardLegacy.rows.find((r) => r.job === "261216-2131-k3f-legacy-cancel");
      assert.equal(legacyRow?.spawnError, undefined, "buildBoard must reconcile stale job.spawnError against newer cancelled event");

      // 4. Negative: a cancellation OLDER than a newer failed spawnError must NOT suppress the newer error.
      const { dir: newerFailDir } = writeJob(jobsRoot, "261216-2132-k3f-newer-fail", {
        spawnError: { event: "failed", at: nowMs, ticketId: "sq-newer-fail", error: "fresh failure" },
      });
      fs.writeFileSync(
        path.join(newerFailDir, "queue-events.jsonl"),
        `${JSON.stringify({ schema: "spawn-queue-event/1", at: nowMs - 4_000, event: "cancelled", ticketId: "sq-earlier-cancel", reason: "cancelled" })}\n`,
        "utf8",
      );
      const boardNewer = buildBoard({ jobsRoot, leader: "terminal-lead-1", now: nowMs });
      const newerRow = boardNewer.rows.find((r) => r.job === "261216-2132-k3f-newer-fail");
      assert.equal(newerRow?.spawnError?.ticketId, "sq-newer-fail", "older cancel event must not hide a newer spawnError");
      assert.ok(boardNewer.needsMe.includes("261216-2132-k3f-newer-fail"));
    } finally {
      await q.dispose();
    }
  });
});
