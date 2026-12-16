// spawn-queue.test.mjs - unit tests for scripts/lib/spawn-queue.cjs
// Covers strict FIFO order, restart durability & dead-PID spawning recovery, cancel, TTL expiry,
// idle zero-timer invariant, in-flight ramp-up RAM reservation, and Leader inbox/events delivery.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";

const require = createRequire(import.meta.url);
const {
  SpawnQueue,
  eventsFileOf,
  leaderInboxFileOf,
  queueFileOf,
  readQueueEvents,
  readSpawnQueueSnapshot,
} = require("../../scripts/lib/spawn-queue.cjs");

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-queue-test-"));
after(() => {
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function makeRoot(name) {
  const dir = fs.mkdtempSync(path.join(TEMP, `${name}-`));
  return dir;
}

function makeProbe(state) {
  return async (opts = {}) => {
    const est = opts.workerKind === "shell" ? 128 : opts.workerKind === "automation" ? 256 : 600;
    const inFlight = opts.inFlightReservedMb ?? 0;
    const reserve = 2048;
    const projected = state.freeMb - est - inFlight;
    const ok = projected >= reserve && (state.cpuPct ?? 10) <= 90;
    return {
      ok,
      freeMb: state.freeMb,
      totalMb: 16384,
      reserveMb: reserve,
      estimatedMb: est,
      inFlightReservedMb: inFlight,
      requiredFreeMb: reserve + est + inFlight,
      projectedFreeAfterMb: projected,
      cpuPct: state.cpuPct ?? 10,
      lagMs: 2,
      commitFreeMb: 8192,
      reasons: ok ? [] : [`free RAM ${state.freeMb} MB - est(${est}) - inFlight(${inFlight}) = ${projected} MB < 2048 MB reserve floor`],
    };
  };
}

describe("SpawnQueue", () => {
  test("a pilot cannot enqueue or consume a legacy ticket; rejection cannot mutate the job", async () => {
    const dataRoot = makeRoot("pilot");
    const dir = path.join(dataRoot, "request");
    fs.mkdirSync(dir);
    const file = path.join(dir, "job.json");
    const ticket = { source: "leader-dispatch", jobDir: dir, payload: { jobDir: dir, autoCreateWorker: true } };
    const queue = new SpawnQueue({ dataRoot, probe: makeProbe({ freeMb: 8192 }) });
    let calls = 0;
    try {
      fs.writeFileSync(file, JSON.stringify({ schema: "leader-job/1" }));
      queue.enqueue(ticket);
      const pilot = JSON.stringify({ schema: "leader-job/1", autonomy: { mode: "pilot" } });
      fs.writeFileSync(file, pilot);
      queue.registerExecutor("leader-dispatch", async () => { calls++; });
      assert.throws(() => queue.enqueue(ticket), /pilot/i);
      assert.throws(() => queue.enqueue({ ...ticket, jobDir: undefined }), /pilot/i);
      const result = await queue.drainOnce();
      assert.equal(result.failed.length, 1);
      assert.equal(calls, 0);
      assert.equal(fs.readFileSync(file, "utf8"), pilot);
      fs.writeFileSync(path.join(dir, ".pilot"), "");
      fs.writeFileSync(file, JSON.stringify({ schema: "leader-job/1" }));
      assert.throws(() => queue.enqueue(ticket), /pilot/i);
    } finally {
      queue.stop();
    }
  });

  test("idle zero-timer invariant: timer is inactive when empty, arms on enqueue, stops when drained/cancelled", async () => {
    const dataRoot = makeRoot("idle-timer");
    const host = { freeMb: 1200 };
    const spawned = [];
    const q = new SpawnQueue({
      dataRoot,
      pollMs: 5000,
      rampUpReserveMs: 0,
      probe: makeProbe(host),
    });

    try {
      assert.equal(q.hasActiveTimer, false, "fresh empty queue must not arm a timer");
      q.registerExecutor("terminal.create", async (ticket) => {
        spawned.push(ticket.ticketId);
        return { sessionId: `term-${spawned.length}` };
      });
      assert.equal(q.hasActiveTimer, false, "registering executor on empty queue must not arm a timer");

      const t1 = q.enqueue({ source: "terminal.create", kind: "agy", payload: { name: "w1" }, leaderId: "leader-1" });
      assert.equal(t1.queued, true);
      assert.equal(t1.position, 1);
      assert.equal(q.hasActiveTimer, true, "enqueue with registered executor must arm poll timer");

      // Cancelling the only ticket immediately clears the timer.
      const cancelRes = q.cancel(t1.ticketId, "test cancel");
      assert.equal(cancelRes.cancelled, true);
      assert.equal(q.hasActiveTimer, false, "cancelling last ticket must clear poll timer");

      // Re-enqueue and drain once RAM recovers -> timer clears immediately on empty.
      const t2 = q.enqueue({ source: "terminal.create", kind: "agy", payload: { name: "w2" }, leaderId: "leader-1" });
      assert.equal(q.hasActiveTimer, true);
      host.freeMb = 6000;
      const drain = await q.drainOnce();
      assert.equal(drain.spawned.length, 1);
      assert.equal(drain.spawned[0].ticketId, t2.ticketId);
      assert.equal(drain.empty, true);
      assert.equal(q.hasActiveTimer, false, "draining last ticket must clear poll timer");
    } finally {
      await q.dispose();
    }
  });

  test("strict FIFO order and Leader inbox/events delivery on spawn and failure", async () => {
    const dataRoot = makeRoot("fifo");
    const jobDir = path.join(dataRoot, "job-a");
    fs.mkdirSync(jobDir, { recursive: true });
    const host = { freeMb: 1000 };
    const order = [];
    const q = new SpawnQueue({
      dataRoot,
      pollMs: 60_000,
      rampUpReserveMs: 0,
      probe: makeProbe(host),
    });

    try {
      q.registerExecutor("terminal.create", async (ticket) => {
        order.push(ticket.payload.name);
        if (ticket.payload.fail) throw new Error("boom-placement");
        return { sessionId: `terminal-${ticket.payload.name}` };
      });

      const a = q.enqueue({ source: "terminal.create", kind: "agy", payload: { name: "first" }, leaderId: "leader-42", jobDir, jobName: "job-a" });
      const b = q.enqueue({ source: "terminal.create", kind: "agy", payload: { name: "second", fail: true }, leaderId: "leader-42", jobDir, jobName: "job-a" });
      const c = q.enqueue({ source: "terminal.create", kind: "agy", payload: { name: "third" }, leaderId: "leader-42", jobDir, jobName: "job-a" });

      assert.equal(a.position, 1);
      assert.equal(b.position, 2);
      assert.equal(c.position, 3);

      // Low RAM blocks at head of queue; nothing spawns.
      const blocked = await q.drainOnce();
      assert.equal(blocked.blocked, true);
      assert.equal(blocked.spawned.length, 0);
      assert.deepEqual(order, []);

      // Raise RAM -> drains strictly first, second (fails), third in FIFO order.
      host.freeMb = 8000;
      const drained = await q.drainOnce();
      assert.deepEqual(order, ["first", "second", "third"]);
      assert.equal(drained.spawned.length, 2);
      assert.equal(drained.failed.length, 1);
      assert.equal(drained.failed[0].ticketId, b.ticketId);
      assert.equal(q.hasActiveTimer, false);

      // Verify events.jsonl
      const evs = readQueueEvents({ dataRoot, leaderId: "leader-42" });
      const spawnedEvs = evs.filter((e) => e.event === "spawned");
      const failedEvs = evs.filter((e) => e.event === "failed");
      assert.equal(spawnedEvs.length, 2);
      assert.equal(spawnedEvs[0].ticketId, a.ticketId);
      assert.equal(spawnedEvs[1].ticketId, c.ticketId);
      assert.equal(failedEvs.length, 1);
      assert.equal(failedEvs[0].ticketId, b.ticketId);

      // Verify Leader inbox.jsonl received wake entries for spawned + spawn_failed.
      const inboxFile = leaderInboxFileOf(dataRoot, "leader-42");
      const inboxLines = fs.readFileSync(inboxFile, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.deepEqual(
        inboxLines.map((x) => [x.kind, x.ticketId]),
        [
          ["spawned", a.ticketId],
          ["spawn_failed", b.ticketId],
          ["spawned", c.ticketId],
        ],
      );
      assert.equal(inboxLines[0].terminal, "terminal-first");

      // Verify per-job queue-events.jsonl mirror.
      const jobEvLines = fs.readFileSync(path.join(jobDir, "queue-events.jsonl"), "utf8").trim().split(/\r?\n/);
      assert.ok(jobEvLines.length >= 3);
    } finally {
      await q.dispose();
    }
  });

  test("durability across restart recovers queued tickets AND dead-PID spawning tickets", async () => {
    const dataRoot = makeRoot("restart");
    const host = { freeMb: 1200 };
    const q1 = new SpawnQueue({ dataRoot, pollMs: 60_000, rampUpReserveMs: 0, probe: makeProbe(host) });
    const t1 = q1.enqueue({ source: "terminal.create", kind: "agy", payload: { tag: "t1" }, leaderId: "leader-9" });
    const t2 = q1.enqueue({ source: "terminal.create", kind: "agy", payload: { tag: "t2" }, leaderId: "leader-9" });
    await q1.dispose();

    // Simulate a crash mid-spawn: t1 left in status='spawning' owned by a dead PID.
    const qFile = queueFileOf({ dataRoot });
    const raw = JSON.parse(fs.readFileSync(qFile, "utf8"));
    raw.tickets[0].status = "spawning";
    raw.tickets[0].ownerPid = 99999999;
    raw.tickets[0].spawningAt = Date.now() - 10_000;
    fs.writeFileSync(qFile, JSON.stringify(raw, null, 2), "utf8");

    // New SpawnQueue instance simulating app restart.
    const executed = [];
    const q2 = new SpawnQueue({
      dataRoot,
      pollMs: 60_000,
      rampUpReserveMs: 0,
      probe: makeProbe(host),
      pidAlive: (pid) => pid !== 99999999,
    });
    try {
      q2.registerExecutor("terminal.create", async (ticket) => {
        executed.push(ticket.payload.tag);
        return { sessionId: `restored-${ticket.payload.tag}` };
      });
      assert.equal(q2.hasActiveTimer, true, "restart with persisted pending tickets arms drainer");

      host.freeMb = 6000;
      const res = await q2.drainOnce();
      assert.equal(res.spawned.length, 2);
      assert.deepEqual(executed, ["t1", "t2"], "recovered spawning ticket preserves FIFO ahead of t2");
      assert.equal(res.spawned[0].ticketId, t1.ticketId);
      assert.equal(res.spawned[1].ticketId, t2.ticketId);
      assert.equal(q2.hasActiveTimer, false);
    } finally {
      await q2.dispose();
    }
  });

  test("TTL expiry marks old tickets expired, wakes Leader, and clears timer", async () => {
    const dataRoot = makeRoot("ttl");
    let clock = 1_700_000_000_000;
    const host = { freeMb: 1000 };
    const q = new SpawnQueue({
      dataRoot,
      pollMs: 60_000,
      defaultTtlMs: 5_000,
      now: () => clock,
      probe: makeProbe(host),
    });
    try {
      q.registerExecutor("terminal.create", async () => ({ sessionId: "never" }));
      const t = q.enqueue({ source: "terminal.create", kind: "agy", payload: { x: 1 }, leaderId: "leader-ttl", ttlMs: 5_000 });
      assert.equal(q.hasActiveTimer, true);

      clock += 6_000;
      const drain = await q.drainOnce();
      assert.equal(drain.expired.length, 1);
      assert.equal(drain.expired[0], t.ticketId);
      assert.equal(drain.empty, true);
      assert.equal(q.hasActiveTimer, false);
      assert.equal(q.get(t.ticketId).status, "expired");

      const inboxLines = fs.readFileSync(leaderInboxFileOf(dataRoot, "leader-ttl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.equal(inboxLines[0].kind, "spawn_expired");
      assert.equal(inboxLines[0].ticketId, t.ticketId);
    } finally {
      await q.dispose();
    }
  });

  test("in-flight ramp-up RAM reservation prevents double-spawn overshooting 2048 MB floor", async () => {
    const dataRoot = makeRoot("ramp-up");
    let clock = 1_700_000_000_000;
    // 2800 MB free: enough for ONE agy (2800 - 600 = 2200 >= 2048), NOT two (2800 - 1200 = 1600 < 2048).
    const host = { freeMb: 2800 };
    const spawned = [];
    const q = new SpawnQueue({
      dataRoot,
      pollMs: 60_000,
      rampUpReserveMs: 15_000,
      now: () => clock,
      probe: makeProbe(host),
    });
    try {
      q.registerExecutor("terminal.create", async (ticket) => {
        spawned.push(ticket.payload.n);
        return { sessionId: `t-${ticket.payload.n}` };
      });
      q.enqueue({ source: "terminal.create", kind: "agy", payload: { n: 1 } });
      q.enqueue({ source: "terminal.create", kind: "agy", payload: { n: 2 } });

      // First drain spawns ONLY ticket 1; ticket 2 stays queued because of 600 MB ramp-up reservation.
      const pass1 = await q.drainOnce();
      assert.deepEqual(spawned, [1]);
      assert.equal(pass1.blocked, true);
      assert.equal(pass1.remaining, 1);
      assert.equal(q.getInFlightReservedMb(), 600);
      assert.equal(q.hasActiveTimer, true);

      // After ramp-up window expires (assuming host still shows 2800 MB free), ticket 2 drains.
      clock += 16_000;
      assert.equal(q.getInFlightReservedMb(), 0);
      const pass2 = await q.drainOnce();
      assert.deepEqual(spawned, [1, 2]);
      assert.equal(pass2.empty, true);
      assert.equal(q.hasActiveTimer, false);
    } finally {
      await q.dispose();
    }
  });

  test("dedupeKey reuses existing queued ticket without duplicating", async () => {
    const dataRoot = makeRoot("dedupe");
    const q = new SpawnQueue({ dataRoot, pollMs: 60_000, probe: makeProbe({ freeMb: 1000 }) });
    try {
      const first = q.enqueue({ source: "automation", kind: "automation", dedupeKey: "automation:job-1", payload: { id: "job-1" } });
      const second = q.enqueue({ source: "automation", kind: "automation", dedupeKey: "automation:job-1", payload: { id: "job-1" } });
      assert.equal(Boolean(first.deduped), false);
      assert.equal(second.deduped, true);
      assert.equal(second.ticketId, first.ticketId);
      const snap = readSpawnQueueSnapshot({ dataRoot });
      assert.equal(snap.totalPending, 1);
      assert.equal(fs.existsSync(eventsFileOf({ dataRoot })), true);
    } finally {
      await q.dispose();
    }
  });

  test("refuses new headless tickets while keeping legacy headless tickets readable", async () => {
    const dataRoot = makeRoot("no-headless-kind");
    const q = new SpawnQueue({ dataRoot, pollMs: 60_000, probe: makeProbe({ freeMb: 1000 }) });
    try {
      assert.throws(
        () => q.enqueue({ source: "leader-dispatch", kind: "headless", payload: { jobDir: "E:/x" } }),
        /headless workers were removed; dispatch without --headless/,
      );

      // Legacy queue.json containing an old headless ticket must remain readable.
      const qFile = queueFileOf({ dataRoot });
      fs.mkdirSync(path.dirname(qFile), { recursive: true });
      const now = Date.now();
      fs.writeFileSync(
        qFile,
        JSON.stringify({
          schema: "spawn-queue/1",
          nextSeq: 2,
          updatedAt: now,
          tickets: [
            {
              ticketId: "sq-old-1-beef",
              seq: 1,
              source: "leader-dispatch",
              kind: "headless",
              status: "spawned",
              createdAt: now - 5000,
              updatedAt: now - 1000,
              expiresAt: now + 600_000,
              estimatedMb: 450,
              leaderId: "terminal-1",
              jobDir: "E:/Work/scratch/leader/old",
              jobName: "old",
              label: "old r1 (work/headless)",
              reasons: ["CPU"],
              payload: {},
            },
          ],
          recentSpawns: [],
        }),
      );
      const snap = readSpawnQueueSnapshot({ dataRoot });
      assert.equal(snap.recent.length, 1);
      assert.equal(snap.recent[0].ticketId, "sq-old-1-beef");
      assert.equal(snap.recent[0].kind, "headless");
    } finally {
      await q.dispose();
    }
  });

  test("external CLI enqueue wakes watching SpawnQueue, re-probes while blocked (lastProbeAt advances), and auto-drains on recovery", async () => {
    const dataRoot = makeRoot("external-watch");
    let cpuPct = 97.5;
    let probeCalls = 0;
    const spawned = [];
    const daemonQueue = new SpawnQueue({
      dataRoot,
      pollMs: 40,
      probe: async (opts) => {
        probeCalls += 1;
        return {
          ok: cpuPct <= 90,
          freeMb: 3600,
          reserveMb: 2048,
          commitFreeMb: 8000,
          cpuPct,
          lagMs: 5,
          liveWorkers: 1,
          estimatedMb: opts.estimatedMb ?? 600,
          requiredFreeMb: 2648,
          sampledAt: Date.now(),
          reasons: cpuPct > 90 ? [`CPU ${cpuPct.toFixed(1)}% > 90% ceiling`] : [],
        };
      },
    });
    daemonQueue.registerExecutor("leader-dispatch", async (ticket) => {
      spawned.push(ticket.ticketId);
      return { ok: true, worker: ticket.payload?.worker };
    });
    assert.equal(typeof daemonQueue.startWatching, "function", "SpawnQueue must expose startWatching()");
    daemonQueue.startWatching();
    assert.equal(daemonQueue.hasActiveTimer, false, "idle watching queue must keep zero poll timers");

    try {
      // Simulate external short-lived CLI (`leader-job.mjs dispatch`) writing a ticket to disk and exiting.
      const cliQueue = new SpawnQueue({ dataRoot, pollMs: 60_000 });
      const enq = cliQueue.enqueue({
        source: "leader-dispatch",
        kind: "agy",
        leaderId: "terminal-2047",
        reasons: ["CPU 97.5% > 90% ceiling"],
        probe: { ok: false, freeMb: 3600, reserveMb: 2048, cpuPct: 97.5, sampledAt: Date.now() },
        payload: { jobDir: "E:/Work/scratch/leader/test", worker: "terminal-2334" },
      });
      cliQueue.stop();
      const initialLastProbeAt = daemonQueue.get(enq.ticketId).lastProbeAt;

      // Wait for external-write watcher + at least one blocked re-probe tick.
      const deadlineBlocked = Date.now() + 2500;
      while (Date.now() < deadlineBlocked && probeCalls < 2) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(probeCalls >= 1, `expected watcher to arm timer and re-probe while blocked, got probeCalls=${probeCalls}`);
      const blockedTicket = daemonQueue.get(enq.ticketId);
      assert.equal(blockedTicket.status, "queued");
      assert.ok(
        blockedTicket.lastProbeAt > initialLastProbeAt,
        `lastProbeAt must advance on blocked re-probe (${blockedTicket.lastProbeAt} <= ${initialLastProbeAt})`,
      );

      // Host CPU drops below 90% ceiling -> ticket drains automatically without manual kick.
      cpuPct = 55.0;
      const deadlineSpawn = Date.now() + 2500;
      while (Date.now() < deadlineSpawn && spawned.length === 0) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.deepEqual(spawned, [enq.ticketId]);
      assert.equal(daemonQueue.get(enq.ticketId).status, "spawned");
      assert.equal(daemonQueue.hasActiveTimer, false, "poll timer must disarm once queue drains empty");
    } finally {
      await daemonQueue.dispose();
    }
  });

  test("R3-1: atomic O_EXCL claim lock prevents duplicate execution when two SpawnQueue drainers race on the same ticket", async () => {
    const dataRoot = makeRoot("race-claim");
    const okProbe = async (opts) => ({
      ok: true,
      freeMb: 5000,
      reserveMb: 2048,
      commitFreeMb: 9000,
      cpuPct: 20,
      lagMs: 3,
      liveWorkers: 0,
      estimatedMb: opts.estimatedMb ?? 600,
      requiredFreeMb: 2648,
      sampledAt: Date.now(),
      reasons: [],
    });

    const executions = [];
    let probeGateResolve;
    let probeArrivals = 0;
    const probeGate = new Promise((r) => {
      probeGateResolve = r;
    });
    const synchronizedProbe = async (opts) => {
      probeArrivals += 1;
      if (probeArrivals >= 2) probeGateResolve();
      await probeGate;
      return okProbe(opts);
    };

    const qWatcher = new SpawnQueue({ dataRoot, pollMs: 60_000, probe: synchronizedProbe });
    const qWaitAny = new SpawnQueue({ dataRoot, pollMs: 60_000, probe: synchronizedProbe });

    const enq = qWatcher.enqueue({
      source: "leader-dispatch",
      kind: "agy",
      leaderId: "terminal-2047",
      reasons: ["initial queue"],
      payload: { jobDir: "E:/Work/scratch/leader/race", worker: "terminal-2399" },
    });

    qWatcher.registerExecutor("leader-dispatch", async (ticket) => {
      executions.push({ drainer: "watcher", ticketId: ticket.ticketId });
      await new Promise((r) => setTimeout(r, 40));
      return { ok: true, by: "watcher" };
    });
    qWaitAny.registerExecutor("leader-dispatch", async (ticket) => {
      executions.push({ drainer: "wait-any", ticketId: ticket.ticketId });
      await new Promise((r) => setTimeout(r, 40));
      return { ok: true, by: "wait-any" };
    });

    try {
      const [r1, r2] = await Promise.all([qWatcher.drainOnce(), qWaitAny.drainOnce()]);
      assert.equal(executions.length, 1, `ticket must execute strictly once across concurrent drainers, got ${JSON.stringify(executions)}`);
      assert.equal(r1.spawned.length + r2.spawned.length, 1);
      assert.equal(qWatcher.get(enq.ticketId).status, "spawned");
    } finally {
      await qWatcher.dispose();
      await qWaitAny.dispose();
    }
  });

  test("R3-1: stale claim lock from dead PID is recovered automatically without stalling drain", async () => {
    const dataRoot = makeRoot("stale-lock");
    const q = new SpawnQueue({
      dataRoot,
      pollMs: 60_000,
      probe: async () => ({
        ok: true,
        freeMb: 5000,
        reserveMb: 2048,
        commitFreeMb: 9000,
        cpuPct: 15,
        lagMs: 2,
        liveWorkers: 0,
        estimatedMb: 600,
        requiredFreeMb: 2648,
        sampledAt: Date.now(),
        reasons: [],
      }),
    });
    const enq = q.enqueue({
      source: "leader-dispatch",
      kind: "agy",
      leaderId: "terminal-2047",
      reasons: ["test"],
      payload: { jobDir: "E:/Work/scratch/leader/stale", worker: "terminal-2398" },
    });
    // Plant a stale lockfile owned by a dead PID.
    const lockFile = path.join(q.queueDir, "queue.lock");
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, at: Date.now() - 60_000 }), "utf8");
    const ran = [];
    q.registerExecutor("leader-dispatch", async (ticket) => {
      ran.push(ticket.ticketId);
      return { ok: true };
    });
    try {
      const res = await q.drainOnce();
      assert.deepEqual(ran, [enq.ticketId]);
      assert.equal(res.spawned.length, 1);
      assert.equal(fs.existsSync(lockFile), false, "lockfile must be cleaned up after claim");
    } finally {
      await q.dispose();
    }
  });

  test("R3-1: two independent child processes racing drainOnce on the same queueDir execute the ticket strictly once", async () => {
    const { spawn } = await import("node:child_process");
    const dataRoot = makeRoot("cross-proc-race");
    const q = new SpawnQueue({ dataRoot, pollMs: 60_000 });
    const enq = q.enqueue({
      source: "leader-dispatch",
      kind: "agy",
      leaderId: "terminal-2047",
      reasons: ["cross-proc race"],
      payload: { jobDir: "E:/Work/scratch/leader/xproc", worker: "terminal-2401" },
    });
    q.stop();

    const runLog = path.join(dataRoot, "runs.jsonl");
    const workerScript = `
      const fs = require("node:fs");
      const { SpawnQueue } = require(${JSON.stringify(path.resolve("scripts/lib/spawn-queue.cjs"))});
      const q = new SpawnQueue({
        dataRoot: ${JSON.stringify(dataRoot)},
        pollMs: 60000,
        probe: async () => ({ ok: true, freeMb: 5000, reserveMb: 2048, commitFreeMb: 9000, cpuPct: 10, lagMs: 2, liveWorkers: 0, estimatedMb: 600, requiredFreeMb: 2648, sampledAt: Date.now(), reasons: [] }),
      });
      q.registerExecutor("leader-dispatch", async (ticket) => {
        fs.appendFileSync(${JSON.stringify(runLog)}, JSON.stringify({ pid: process.pid, ticketId: ticket.ticketId }) + "\\n");
        await new Promise((r) => setTimeout(r, 80));
        return { ok: true, pid: process.pid };
      });
      q.drainOnce().then(() => { q.stop(); process.exit(0); }).catch((e) => { console.error(e); process.exit(1); });
    `;
    const runChild = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", workerScript], { stdio: "pipe", windowsHide: true });
        let stderr = "";
        child.stderr.on("data", (d) => { stderr += String(d); });
        child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`child exit ${code}: ${stderr}`))));
      });

    await Promise.all([runChild(), runChild(), runChild()]);
    const lines = fs.readFileSync(runLog, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lines.length, 1, `expected strictly 1 execution across 3 racing processes, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].ticketId, enq.ticketId);
    const snap = q.get(enq.ticketId);
    assert.equal(snap.status, "spawned");
  });
});
