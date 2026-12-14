// leader-wake.test.mjs - unit tests for fleet mailbox (inbox.jsonl) and push-wake Leader coordinator (leader-wake.mjs).
// All tests run against temporary directories with fake run files and injected writers; no real terminal is touched.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  INBOX_SCHEMA,
  appendInboxEvents,
  createServe,
  inboxFileOf,
  inboxReader,
  jobsCache,
  readInbox,
  watchFleet,
} from "../../scripts/leader/fleet-watch.mjs";
import {
  CURSOR_SCHEMA,
  buildWakeFilterContext,
  classifyInboxEvent,
  cursorFileOf,
  formatWakeMessage,
  inspectLeaderPane,
  isWakeEvent,
  listOpenJobs,
  parseArgs,
  readCursor,
  readInboxBatch,
  runWakeOnce,
  wakeStateFileOf,
  watchLeaderWake,
} from "../../scripts/leader/leader-wake.mjs";
import { emitWorkerDone } from "../../scripts/leader/worker-protocol.mjs";

const WAKE_SCRIPT = fileURLToPath(new URL("../../scripts/leader/leader-wake.mjs", import.meta.url));
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "leader-wake-"));
after(() => fs.rmSync(TEMP, { recursive: true, force: true }));

const LEADER = "terminal-901";
const DEAD_PID = 999_991;
const SEC = 1_000;
const MIN = 60_000;

function makeWorld() {
  const root = fs.mkdtempSync(path.join(TEMP, "w-"));
  const w = {
    t0: Date.now(),
    root,
    configDir: path.join(root, "config"),
    runsDir: path.join(root, "runs"),
    sessionsDir: path.join(root, "sessions"),
    jobsRoot: path.join(root, "jobs"),
    eventsFile: path.join(root, "leader", `${LEADER}-events.jsonl`),
    workers: {},
  };
  w.inboxFile = inboxFileOf(w.eventsFile, LEADER);
  w.cursorFile = cursorFileOf(w.inboxFile);
  for (const d of [w.configDir, w.runsDir, w.sessionsDir, w.jobsRoot]) fs.mkdirSync(d, { recursive: true });

  w.writeRegistry = (workers = w.workers) => {
    w.workers = workers;
    fs.writeFileSync(
      path.join(w.configDir, "leader-terminals.json"),
      JSON.stringify({ schema: 1, leaders: [LEADER], workers }),
    );
  };
  w.writeRun = (terminal, run) => {
    fs.writeFileSync(
      path.join(w.runsDir, `${terminal}.json`),
      JSON.stringify({
        schema: 1,
        terminalSessionId: terminal,
        ompSessionId: `sess-${terminal}`,
        pid: process.pid,
        cwd: root,
        mode: "core",
        state: "idle",
        runSeq: 1,
        lastEventAt: w.t0 - 10_000,
        updatedAt: w.t0,
        ...run,
      }),
    );
  };
  w.writeJob = (id, { state = "dispatched", worker = "terminal-10", leader = LEADER, reportPath = null } = {}) => {
    const dir = path.join(w.jobsRoot, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "job.json"),
      JSON.stringify(
        {
          schema: "leader-job/1",
          job: id,
          state,
          leader: { terminal: leader },
          rounds: [{ n: 1, worker: { terminal: worker }, reportPath, dispatchedAt: w.t0 - 60_000 }],
        },
        null,
        2,
      ),
    );
    return dir;
  };
  w.appendInbox = (events, now = w.t0) => appendInboxEvents(w.inboxFile, events, { leader: LEADER, now });
  w.opts = (extra = {}) => ({
    leader: LEADER,
    inboxFile: w.inboxFile,
    cursorFile: w.cursorFile,
    eventsFile: w.eventsFile,
    configDir: w.configDir,
    runsDir: w.runsDir,
    sessionsDir: w.sessionsDir,
    jobsRoot: w.jobsRoot,
    throttleSec: 60,
    pollMs: 20,
    timeoutMin: null,
    dryRun: false,
    peek: false,
    inboxOnly: true,
    json: false,
    ...extra,
  });

  w.writeRegistry({});
  w.writeRun(LEADER, { state: "idle", runSeq: 3, updatedAt: w.t0 });
  return w;
}

describe("fleet-watch mailbox (inbox.jsonl)", () => {
  test("follows UTF-8 appends, a partial line, in-place rewrites and atomic replacement without replaying old rows", () => {
    const { inboxFile: file } = makeWorld();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const read = inboxReader();
    assert.deepEqual(read(file), []);
    const line = (seq, key) => JSON.stringify({ seq, key, kind: "settled" });
    const keys = () => read(file).map((event) => event.key);
    fs.writeFileSync(file, `${line(1, "first")}\r\nbroken\n`);
    const first = read(file)[0];
    const bytes = Buffer.from(line(2, "cần duyệt"));
    const split = bytes.indexOf("ệ") + 1;
    fs.appendFileSync(file, bytes.subarray(0, split));
    assert.deepEqual(keys(), ["first"]);
    fs.appendFileSync(file, bytes.subarray(split));
    assert.deepEqual(keys(), ["first", "cần duyệt"]);
    fs.appendFileSync(file, `\n${line(2, "race")}\n`);
    assert.deepEqual(keys(), ["first", "cần duyệt", "race"]);
    assert.equal(read(file)[0], first, "a complete row is not reparsed on append");

    fs.writeFileSync(file, `${line(3, "regrown".repeat(30))}\n`);
    assert.deepEqual(keys(), ["regrown".repeat(30)]);
    fs.writeFileSync(file, `${line(4, "short")}\n`);
    assert.deepEqual(keys(), ["short"]);
    const stamp = new Date("2025-05-01T12:00:00Z");
    fs.utimesSync(file, stamp, stamp);
    assert.deepEqual(keys(), ["short"]);
    fs.writeFileSync(`${file}.new`, `${line(5, "other")}\n`);
    fs.utimesSync(`${file}.new`, stamp, stamp);
    fs.renameSync(`${file}.new`, file);
    assert.deepEqual(keys(), ["other"]);
    fs.unlinkSync(file);
    assert.deepEqual(keys(), []);
    fs.writeFileSync(file, line(6, "back"));
    assert.deepEqual(keys(), ["back"]);
  });

  test("appendInboxEvents assigns monotonic seq, dedupes by key, and recovers from a partial trailing line", () => {
    const w = makeWorld();
    fs.mkdirSync(path.dirname(w.inboxFile), { recursive: true });
    fs.writeFileSync(w.inboxFile, '{"seq":1,"kind":"settled","key":"k1","wake":true'); // simulated crashed writer (no newline)

    const first = appendInboxEvents(
      w.inboxFile,
      [
        { key: "report:t10:STATUS: DONE", kind: "report", status: "DONE", terminal: "t10", job: "261202-a" },
        { key: "report:t10:STATUS: DONE", kind: "report", status: "DONE", terminal: "t10", job: "261202-a" },
        { key: "note:t10:1", kind: "note", terminal: "t10", job: "261202-a", detail: "progress 50%" },
      ],
      { leader: LEADER, now: w.t0 },
    );
    assert.equal(first.length, 2);
    assert.equal(first[0].seq, 1);
    assert.equal(first[0].schema, INBOX_SCHEMA);
    assert.equal(first[0].kind, "settled");
    assert.equal(first[0].wake, true);
    assert.equal(first[1].seq, 2);
    assert.equal(first[1].kind, "note");
    assert.equal(first[1].wake, false);

    // Second append skips already-seen key and continues seq monotonically.
    const second = appendInboxEvents(
      w.inboxFile,
      [
        { key: "report:t10:STATUS: DONE", kind: "report", status: "DONE", terminal: "t10", job: "261202-a" },
        { key: "question:261202-b:q-3", kind: "question", terminal: "t11", job: "261202-b", questionId: "q-3", detail: "Keep nav?" },
      ],
      { leader: LEADER, now: w.t0 + 5_000 },
    );
    assert.equal(second.length, 1);
    assert.equal(second[0].seq, 3);
    assert.equal(second[0].kind, "question");
    assert.equal(second[0].questionId, "q-3");

    const all = readInbox(w.inboxFile);
    assert.deepEqual(
      all.map((r) => [r.seq, r.kind, r.wake]),
      [
        [1, "settled", true],
        [2, "note", false],
        [3, "question", true],
      ],
    );
  });

  test("fleet-watch --serve writes wake batch events (including mid-round question) to <leaderDir>/inbox.jsonl", () => {
    const w = makeWorld();
    const jobDir = w.writeJob("261202-q-inbox", { worker: "terminal-11", state: "dispatched" });
    w.writeRegistry({ "terminal-11": { leaderId: LEADER, title: "q-worker", assignedAt: w.t0 - 10 * MIN } });
    w.writeRun("terminal-11", { state: "running", runSeq: 1, lastEventAt: w.t0 - 5 * SEC, updatedAt: w.t0 });
    fs.mkdirSync(path.join(jobDir, "questions"), { recursive: true });
    fs.writeFileSync(
      path.join(jobDir, "questions", "q-3.json"),
      JSON.stringify({ id: "q-3", round: 1, worker: "terminal-11", text: "Use strict mode?", askedAt: w.t0 }),
    );

    let clock = w.t0;
    const lines = [];
    const serve = createServe(
      {
        leader: LEADER,
        timeoutMin: null,
        staleMin: 90,
        graceSec: 180,
        pollMs: 50,
        configDir: w.configDir,
        runsDir: w.runsDir,
        sessionsDir: w.sessionsDir,
        eventsFile: w.eventsFile,
        inboxFile: w.inboxFile,
        reports: new Map(),
        once: false,
        peek: false,
        table: false,
        serve: true,
        watch: false,
        intervalSec: 5,
        coalesceSec: 60,
        realertMin: 15,
        aliveMin: 10,
        staleConfirmMin: 10,
        overlapSec: 60,
        jobsRoot: w.jobsRoot,
        pidOf: () => true,
      },
      { now: () => clock, out: (l) => lines.push(l), cpuOf: () => null, isAlive: () => true },
    );
    assert.equal(serve.start(), 0);
    serve.tick();
    clock += 65 * SEC;
    serve.tick();
    serve.stop();

    const inbox = readInbox(w.inboxFile);
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].seq, 1);
    assert.equal(inbox[0].kind, "question");
    assert.equal(inbox[0].job, "261202-q-inbox");
    assert.equal(inbox[0].questionId, "q-3");
    assert.equal(inbox[0].wake, true);
  });

  test("watchFleet appends wake events to inbox and --peek writes nothing", async () => {
    const w = makeWorld();
    const jobDir = w.writeJob("261202-done", { worker: "terminal-10", state: "dispatched" });
    const promptPath = path.join(jobDir, "task.prompt.md").replace(/\\/g, "/");
    const reportPath = path.join(jobDir, "task.report.md").replace(/\\/g, "/");
    fs.writeFileSync(promptPath, "do task\n");
    fs.writeFileSync(reportPath, "STATUS: DONE\nall good\n");
    w.writeRegistry({ "terminal-10": { leaderId: LEADER, title: "w10", assignedAt: w.t0 - 10 * MIN } });
    w.writeRun("terminal-10", { state: "idle", runSeq: 1, promptHead: `<file name="${promptPath}">`, updatedAt: w.t0 });

    const baseOpts = {
      leader: LEADER,
      timeoutMin: null,
      staleMin: 90,
      graceSec: 180,
      pollMs: 20,
      configDir: w.configDir,
      runsDir: w.runsDir,
      sessionsDir: w.sessionsDir,
      eventsFile: w.eventsFile,
      inboxFile: w.inboxFile,
      jobsRoot: w.jobsRoot,
      reports: new Map(),
      once: true,
      peek: true,
      table: false,
      serve: false,
      pidOf: () => true,
    };

    const peekRes = await watchFleet(baseOpts);
    assert.ok(peekRes.events.length > 0);
    assert.equal(fs.existsSync(w.inboxFile), false, "--peek must not write inbox.jsonl");

    const liveRes = await watchFleet({ ...baseOpts, peek: false });
    assert.ok(liveRes.events.length > 0);
    const inbox = readInbox(w.inboxFile);
    const wakeItems = inbox.filter((e) => isWakeEvent(e));
    // worker-idle is demoted because STATUS: DONE report arrived in the same scan -> exactly 1 wake event.
    assert.equal(wakeItems.length, 1);
    assert.equal(wakeItems[0].kind, "settled");
    assert.equal(wakeItems[0].job, "261202-done");
  });
});

describe("leader-wake: wake-once, non-wake filtering, pane readiness, coalescing, throttle, peek & inbox", () => {
  test("event wakes the idle Leader pane exactly once; Leader inbox still reads it FIFO once", async () => {
    const w = makeWorld();
    w.appendInbox([{ key: "k-settled-1", kind: "settled", job: "261202-a", terminal: "terminal-10", status: "DONE" }]);
    const sent = [];
    const deps = {
      now: () => w.t0,
      pidOf: () => true,
      writeMessage: async (payload) => {
        sent.push(payload);
        return { written: true, delivery: "started", writtenAt: w.t0 };
      },
    };

    const r1 = await runWakeOnce(w.opts(), deps);
    assert.equal(r1.ok, true);
    assert.equal(r1.action, "woke");
    assert.equal(r1.wokenCount, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].sessionId, LEADER);
    assert.match(sent[0].message, /^\[fleet\] 1 sự kiện: 261202-a settled; chạy: node .*leader-wake\.mjs inbox --leader terminal-901$/);
    assert.equal(r1.cursor.schema, CURSOR_SCHEMA);
    assert.equal(r1.cursor.wokenSeq, 1);
    assert.equal(r1.cursor.readSeq, 0, "waking must keep readSeq intact so Leader inbox still receives the event");

    // Second run must NOT wake again for the same event.
    const r2 = await runWakeOnce(w.opts(), { ...deps, now: () => w.t0 + 120 * SEC });
    assert.equal(r2.action, "noop");
    assert.equal(sent.length, 1);

    // Leader now reads inbox FIFO -> receives seq 1 and advances readSeq.
    const box1 = readInboxBatch(w.opts(), { now: () => w.t0 + 5 * SEC });
    assert.equal(box1.count, 1);
    assert.equal(box1.events[0].seq, 1);
    assert.equal(box1.cursor.readSeq, 1);

    // Second inbox read is empty.
    const box2 = readInboxBatch(w.opts(), { now: () => w.t0 + 6 * SEC });
    assert.equal(box2.count, 0);
  });

  test("note and progress events NEVER wake the Leader and do not consume throttle budget", async () => {
    const w = makeWorld();
    w.appendInbox([
      { key: "n-1", kind: "note", job: "261202-a", detail: "building bundle" },
      { key: "n-2", kind: "progress", job: "261202-a", detail: "step 2/5" },
      { key: "n-3", kind: "new-worker", terminal: "terminal-12" },
      { key: "n-4", kind: "settled", job: "261202-a", wake: false },
    ]);
    const sent = [];
    const deps = {
      now: () => w.t0,
      pidOf: () => true,
      writeMessage: async (payload) => {
        sent.push(payload);
        return { written: true };
      },
    };

    const r1 = await runWakeOnce(w.opts(), deps);
    assert.equal(r1.action, "noop");
    assert.equal(r1.reason, "notes-only");
    assert.equal(r1.skippedNotesCount, 4);
    assert.equal(sent.length, 0);
    assert.equal(readCursor(w.cursorFile).lastWakeAt, 0);

    // A real wake event 2 seconds later wakes immediately (not throttled by earlier notes).
    w.appendInbox([{ key: "w-1", kind: "needs_input", job: "261202-a", terminal: "terminal-10" }], w.t0 + 2 * SEC);
    const r2 = await runWakeOnce(w.opts(), { ...deps, now: () => w.t0 + 2 * SEC });
    assert.equal(r2.action, "woke");
    assert.equal(r2.wokenCount, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0].message, /261202-a needs_input/);
  });

  test("busy, waiting_user, dead, or user-typing Leader pane is NEVER interrupted; wakes once idle", async () => {
    const w = makeWorld();
    w.appendInbox([{ key: "k-1", kind: "settled", job: "261202-busy", terminal: "terminal-10" }]);
    const sent = [];
    const writeMessage = async (payload) => {
      sent.push(payload);
      return { written: true };
    };

    // 1. Leader running -> deferred, cursor untouched.
    w.writeRun(LEADER, { state: "running", runSeq: 4, updatedAt: w.t0 });
    const busyRes = await runWakeOnce(w.opts(), { now: () => w.t0, pidOf: () => true, writeMessage });
    assert.equal(busyRes.action, "deferred");
    assert.equal(busyRes.reason, "leader-busy");
    assert.equal(sent.length, 0);
    assert.equal(readCursor(w.cursorFile).wokenSeq, 0);

    // 2. Leader waiting_user -> deferred.
    w.writeRun(LEADER, { state: "waiting_user", runSeq: 4, updatedAt: w.t0 });
    const askRes = await runWakeOnce(w.opts(), { now: () => w.t0 + 5 * SEC, pidOf: () => true, writeMessage });
    assert.equal(askRes.action, "deferred");
    assert.equal(askRes.reason, "leader-waiting-user");
    assert.equal(sent.length, 0);

    // 3. Leader OMP dead -> deferred.
    w.writeRun(LEADER, { state: "idle", runSeq: 4, pid: DEAD_PID, updatedAt: w.t0 });
    const deadRes = await runWakeOnce(w.opts(), { now: () => w.t0 + 10 * SEC, pidOf: (r) => r.pid !== DEAD_PID, writeMessage });
    assert.equal(deadRes.action, "deferred");
    assert.equal(deadRes.reason, "leader-not-alive");
    assert.equal(sent.length, 0);

    // 4. Leader idle but user typing (via injected hook) -> deferred.
    w.writeRun(LEADER, { state: "idle", runSeq: 5, pid: process.pid, updatedAt: w.t0 + 15 * SEC });
    const typingRes = await runWakeOnce(w.opts(), {
      now: () => w.t0 + 15 * SEC,
      pidOf: () => true,
      hasPendingUserInput: () => true,
      writeMessage,
    });
    assert.equal(typingRes.action, "deferred");
    assert.equal(typingRes.reason, "user-typing");
    assert.equal(typingRes.pane.userInputCheck, "measured-pending");
    assert.equal(sent.length, 0);

    // 5. A second event arrives while deferred; once Leader is idle and not typing, BOTH coalesce into ONE wake.
    w.appendInbox([{ key: "k-2", kind: "question", job: "261202-q", questionId: "q-3", terminal: "terminal-11" }], w.t0 + 18 * SEC);
    const idleRes = await runWakeOnce(w.opts(), {
      now: () => w.t0 + 20 * SEC,
      pidOf: () => true,
      hasPendingUserInput: () => false,
      writeMessage,
    });
    assert.equal(idleRes.action, "woke");
    assert.equal(idleRes.wokenCount, 2);
    assert.equal(idleRes.pane.userInputCheck, "measured-empty");
    assert.equal(sent.length, 1);
    assert.match(sent[0].message, /\[fleet\] 2 sự kiện: 261202-busy settled; 261202-q question q-3/);
  });

  test("anti-storm throttle: at most 1 wake per 60 s, coalescing all events arrived during cooldown", async () => {
    const w = makeWorld();
    let clock = w.t0;
    const sent = [];
    const deps = {
      now: () => clock,
      pidOf: () => true,
      writeMessage: async (payload) => {
        sent.push({ at: clock, ...payload });
        return { written: true };
      },
    };

    // t = 0: first event wakes immediately.
    w.appendInbox([{ key: "e1", kind: "settled", job: "job-1" }], clock);
    const r1 = await runWakeOnce(w.opts(), deps);
    assert.equal(r1.action, "woke");
    assert.equal(sent.length, 1);

    // t = 15s: second event -> throttled (45s left).
    clock += 15 * SEC;
    w.writeRun(LEADER, { state: "idle", runSeq: 4, updatedAt: clock });
    w.appendInbox([{ key: "e2", kind: "dead", job: "job-2" }], clock);
    const r2 = await runWakeOnce(w.opts(), deps);
    assert.equal(r2.action, "throttled");
    assert.equal(r2.retryAfterMs, 45 * SEC);
    assert.equal(sent.length, 1);

    // t = 40s: third event -> still throttled (20s left).
    clock += 25 * SEC;
    w.writeRun(LEADER, { state: "idle", runSeq: 4, updatedAt: clock });
    w.appendInbox([{ key: "e3", kind: "stalled", job: "job-3" }], clock);
    const r3 = await runWakeOnce(w.opts(), deps);
    assert.equal(r3.action, "throttled");
    assert.equal(r3.retryAfterMs, 20 * SEC);
    assert.equal(sent.length, 1);

    // t = 60s: cooldown elapsed -> e2 + e3 coalesced into ONE wake message.
    clock += 20 * SEC;
    w.writeRun(LEADER, { state: "idle", runSeq: 4, updatedAt: clock });
    const r4 = await runWakeOnce(w.opts(), deps);
    assert.equal(r4.action, "woke");
    assert.equal(r4.wokenCount, 2);
    assert.equal(sent.length, 2);
    assert.match(sent[1].message, /\[fleet\] 2 sự kiện: job-2 dead; job-3 stalled/);
  });

  test("--peek and --dry-run never advance cursor or write to pane; inbox --peek preserves readSeq", async () => {
    const w = makeWorld();
    w.appendInbox([
      { key: "p1", kind: "settled", job: "job-p1" },
      { key: "p2", kind: "question", job: "job-p2", questionId: "q-2" },
    ]);
    const sent = [];
    const deps = {
      now: () => w.t0,
      pidOf: () => true,
      writeMessage: async (p) => {
        sent.push(p);
        return { written: true };
      },
    };

    const dry = await runWakeOnce(w.opts({ dryRun: true }), deps);
    assert.equal(dry.action, "dry-run");
    assert.equal(dry.pendingCount, 2);
    assert.equal(sent.length, 0);
    assert.equal(fs.existsSync(w.cursorFile), false);

    const wakePeek = await runWakeOnce(w.opts({ peek: true }), deps);
    assert.equal(wakePeek.action, "peek");
    assert.equal(wakePeek.pendingCount, 2);
    assert.equal(sent.length, 0);
    assert.equal(fs.existsSync(w.cursorFile), false);

    // inbox --peek returns FIFO events without advancing cursor.
    const boxPeek = readInboxBatch(w.opts({ peek: true }), deps);
    assert.equal(boxPeek.count, 2);
    assert.deepEqual(boxPeek.events.map((e) => e.seq), [1, 2]);
    assert.equal(fs.existsSync(w.cursorFile), false);

    // inbox without --peek consumes FIFO and advances both readSeq & wokenSeq (preventing stale wake).
    const boxConsume = readInboxBatch(w.opts({ peek: false }), deps);
    assert.equal(boxConsume.count, 2);
    assert.equal(boxConsume.cursor.readSeq, 2);
    assert.equal(boxConsume.cursor.wokenSeq, 2);

    const afterConsume = await runWakeOnce(w.opts(), deps);
    assert.equal(afterConsume.action, "noop");
    assert.equal(sent.length, 0);
  });

  test("terminal.write failure (TERMINAL_BUSY / TERMINAL_FORBIDDEN) never advances cursor", async () => {
    const w = makeWorld();
    w.appendInbox([{ key: "err-1", kind: "escalation", job: "job-err", status: "FAILED" }]);

    const busy = await runWakeOnce(w.opts(), {
      now: () => w.t0,
      pidOf: () => true,
      writeMessage: async () => {
        throw Object.assign(new Error("pane busy"), { code: "TERMINAL_BUSY" });
      },
    });
    assert.equal(busy.ok, false);
    assert.equal(busy.action, "deferred");
    assert.equal(readCursor(w.cursorFile).wokenSeq, 0);

    const forbidden = await runWakeOnce(w.opts(), {
      now: () => w.t0,
      pidOf: () => true,
      writeMessage: async () => {
        throw Object.assign(new Error("home terminal forbidden"), { code: "TERMINAL_FORBIDDEN" });
      },
    });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.action, "error");
    assert.equal(forbidden.error.code, "TERMINAL_FORBIDDEN");
    assert.equal(readCursor(w.cursorFile).wokenSeq, 0);
  });

  test("formatWakeMessage sanitizes control characters and caps overflow with +N khác", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      seq: i + 1,
      kind: "settled",
      job: `261202-long-job-name-${String(i + 1).padStart(2, "0")}\n\t`,
    }));
    const msg = formatWakeMessage(many, { leader: LEADER, scriptPath: "scripts/leader/leader-wake.mjs" });
    assert.match(msg, /^\[fleet\] 25 sự kiện: /);
    assert.match(msg, /\+\d+ khác/);
    assert.match(msg, /; chạy: node scripts\/leader\/leader-wake\.mjs inbox --leader terminal-901$/);
    assert.equal(/[\r\n\t]/.test(msg), false);
    assert.ok(msg.length < 500, `expected concise message, got ${msg.length} chars`);
  });

  test("inspectLeaderPane reports unmeasurable userInputCheck by default when idle", () => {
    const w = makeWorld();
    const pane = inspectLeaderPane(LEADER, { runsDir: w.runsDir, pidOf: () => true }, w.t0);
    assert.equal(pane.ready, true);
    assert.equal(pane.state, "idle");
    assert.equal(pane.userInputCheck, "unmeasurable");
  });

  test("end-to-end fleet scan (without --inbox-only) previews in --dry-run without writing disk, then syncs, wakes once, and drains FIFO", async () => {
    const w = makeWorld();
    const jobDir = w.writeJob("261202-scan-e2e", { worker: "terminal-20", state: "dispatched" });
    fs.mkdirSync(path.join(jobDir, "questions"), { recursive: true });
    fs.writeFileSync(
      path.join(jobDir, "questions", "q-3.json"),
      JSON.stringify({ id: "q-3", round: 1, worker: "terminal-20", text: "Deploy beta?", askedAt: w.t0 }),
    );
    w.writeRegistry({ "terminal-20": { leaderId: LEADER, title: "w20", assignedAt: w.t0 - 10 * MIN } });
    w.writeRun("terminal-20", { state: "running", runSeq: 1, lastEventAt: w.t0 - 5 * SEC, updatedAt: w.t0 });

    const sent = [];
    const deps = {
      now: () => w.t0,
      pidOf: () => true,
      writeMessage: async (payload) => {
        sent.push(payload);
        return { written: true, delivery: "started", writtenAt: w.t0 };
      },
    };

    // Dry-run previews the question wake without creating ledger, inbox, or cursor files.
    const dry = await runWakeOnce(w.opts({ inboxOnly: false, dryRun: true }), deps);
    assert.equal(dry.action, "dry-run");
    assert.equal(dry.pendingCount, 1);
    assert.match(dry.message, /261202-scan-e2e question q-3/);
    assert.equal(fs.existsSync(w.eventsFile), false);
    assert.equal(fs.existsSync(w.inboxFile), false);
    assert.equal(fs.existsSync(w.cursorFile), false);

    // Live pass scans fleet, appends to inbox, wakes idle Leader once (ignoring new-worker note).
    const live = await runWakeOnce(w.opts({ inboxOnly: false, dryRun: false }), deps);
    assert.equal(live.action, "woke");
    assert.equal(live.wokenCount, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0].message, /261202-scan-e2e question q-3/);

    // Subsequent pass sees nothing new to wake.
    const again = await runWakeOnce(w.opts({ inboxOnly: false, dryRun: false }), { ...deps, now: () => w.t0 + 120 * SEC });
    assert.equal(again.action, "noop");
    assert.equal(sent.length, 1);

    // Leader drains inbox with --wake-only and gets q-3 once.
    const drained = readInboxBatch(w.opts({ wakeOnly: true }), deps);
    assert.equal(drained.count, 1);
    assert.equal(drained.events[0].kind, "question");
    assert.equal(drained.events[0].questionId, "q-3");
  });
});

describe("leader-wake --watch and CLI", () => {
  test("watch delivers a duplicate-seq race tail appended during MCP before exiting", async () => {
    const w = makeWorld();
    w.appendInbox([{ key: "first", kind: "settled" }]);
    const deliveries = [];
    const result = await watchLeaderWake(w.opts({ throttleSec: 0 }), {
      installSignals: false,
      out: () => {},
      pidOf: () => true,
      writeMessage: async (_payload, { events }) => {
        deliveries.push(events.map((e) => e.key));
        if (deliveries.length === 1) {
          fs.appendFileSync(w.inboxFile, '{"seq":1,"key":"late","kind":"settled","wake":true}\n');
        }
        return { written: true };
      },
      waitNext: async (_ms, { ticks }) => assert.equal(ticks, 1),
    });
    assert.deepEqual(deliveries, [["first"], ["late"]]);
    assert.equal(result.reason, "no-open-jobs");
    assert.equal(readCursor(w.cursorFile).wokenSeq, 1);
  });

  test("an atomic replacement can close a job without changing its size or modification time", () => {
    const w = makeWorld();
    const file = path.join(w.writeJob("swap", { state: "active" }), "job.json");
    const stamp = new Date("2025-05-01T12:00:00Z");
    fs.utimesSync(file, stamp, stamp);
    const cache = jobsCache(w.jobsRoot);
    cache.refresh();
    assert.equal(cache.of(LEADER)[0].job.state, "active");

    const replacement = fs.readFileSync(file, "utf8").replace('"active"', '"closed"');
    fs.writeFileSync(`${file}.new`, replacement);
    fs.utimesSync(`${file}.new`, stamp, stamp);
    fs.renameSync(`${file}.new`, file);
    cache.refresh();
    assert.equal(cache.of(LEADER)[0].job.state, "closed");
  });

  test("watch sees new questions on unchanged jobs and rechecks closures during delivery", async () => {
    const w = makeWorld();
    const dir = w.writeJob("active-job");
    w.writeJob("other-job", { leader: "terminal-other" });
    w.appendInbox([{ key: "foreign", kind: "settled", job: "other-job" }]);
    const delivered = [];
    const result = await watchLeaderWake(w.opts({ inboxOnly: false, throttleSec: 0 }), {
      installSignals: false,
      out: () => {},
      pidOf: () => true,
      waitNext: async (_delay, { ticks, res }) => {
        assert.equal(ticks, 1, "the watcher should exit as soon as the last owned job closes");
        assert.equal(res.action, "noop");
        fs.mkdirSync(path.join(dir, "questions"));
        fs.writeFileSync(path.join(dir, "questions", "q-1.json"), JSON.stringify({ round: 1, text: "Continue?", askedAt: w.t0 }));
      },
      writeMessage: async (_payload, { events }) => {
        delivered.push(...events.map((ev) => [ev.job, ev.questionId]));
        w.writeJob("active-job", { state: "closed" });
        w.appendInbox([{ key: "late", kind: "settled", job: "active-job" }]);
        return { written: true };
      },
    });
    assert.deepEqual(delivered, [["active-job", "q-1"]]);
    assert.equal(result.reason, "no-open-jobs");
    assert.equal(result.ticks, 2);
    const state = JSON.parse(fs.readFileSync(wakeStateFileOf(w.inboxFile), "utf8"));
    assert.equal(state.pendingWake, 0);
    assert.equal(state.openJobs, 0);
  });

  test("--watch stays alive while open jobs exist, delivers wake once idle, and exits cleanly when all jobs close", async () => {
    const w = makeWorld();
    const jobDir = w.writeJob("261202-watch-1", { state: "dispatched", worker: "terminal-10" });
    w.writeRun(LEADER, { state: "running", runSeq: 1, updatedAt: w.t0 });
    assert.equal(listOpenJobs(w.jobsRoot, LEADER).length, 1);

    let clock = w.t0;
    const sent = [];
    const lines = [];
    let step = 0;
    let stateWhileBusy = null;

    const result = await watchLeaderWake(w.opts({ watch: true, json: true }), {
      now: () => clock,
      pidOf: () => true,
      installSignals: false,
      out: (l) => lines.push(JSON.parse(l)),
      writeMessage: async (payload) => {
        sent.push(payload);
        return { written: true };
      },
      waitNext: async () => {
        step += 1;
        clock += 5 * SEC;
        if (step === 1) {
          // Event arrives while Leader is still running.
          w.appendInbox([{ key: "watch-ev-1", kind: "settled", job: "261202-watch-1", terminal: "terminal-10" }], clock);
          w.writeRun(LEADER, { state: "running", runSeq: 1, updatedAt: clock });
        } else if (step === 2) {
          // The deferral must be visible on disk while the pane is still busy, not only in the wake message.
          stateWhileBusy = JSON.parse(fs.readFileSync(wakeStateFileOf(w.inboxFile), "utf8"));
          // Leader finishes its turn -> becomes idle.
          w.writeRun(LEADER, { state: "idle", runSeq: 2, updatedAt: clock });
        } else if (step === 3) {
          // Leader closes the job -> watch must exit cleanly with code 0.
          const j = JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8"));
          j.state = "closed";
          fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify(j, null, 2));
        }
      },
    });

    assert.equal(result.code, 0);
    assert.equal(result.reason, "no-open-jobs");
    assert.equal(result.wakes, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0].message, /261202-watch-1 settled/);
    assert.equal(stateWhileBusy?.schema, "leader-wake-state/1");
    assert.equal(stateWhileBusy?.pendingWake, 1);
    assert.equal(stateWhileBusy?.openJobs, 1);
    assert.equal(lines.at(-1).type, "exit");
    assert.equal(lines.at(-1).reason, "no-open-jobs");
  });

  test("--watch backs off exponentially on TERMINAL_FORBIDDEN errors instead of spinning at pollMs", async () => {
    const w = makeWorld();
    w.writeJob("261202-watch-err", { state: "dispatched", worker: "terminal-10" });
    w.writeRun(LEADER, { state: "idle", runSeq: 1, updatedAt: w.t0 });
    w.appendInbox([{ key: "err-ev-1", kind: "settled", job: "261202-watch-err", terminal: "terminal-10" }], w.t0);

    let clock = w.t0;
    const waits = [];
    let stop = false;

    const result = await watchLeaderWake(w.opts({ watch: true, json: true, throttleSec: 60, pollMs: 2000 }), {
      now: () => clock,
      pidOf: () => true,
      installSignals: false,
      out: () => {},
      shouldStop: () => stop,
      writeMessage: async () => {
        throw Object.assign(new Error("Access forbidden"), { code: "TERMINAL_FORBIDDEN" });
      },
      waitNext: async (ms) => {
        waits.push(ms);
        clock += ms;
        if (waits.length >= 3) stop = true;
      },
    });

    assert.equal(result.code, 0);
    assert.deepEqual(waits, [60_000, 120_000, 240_000]);
  });

  test("CLI supports --once --dry-run, inbox [--peek] [--json], and usage errors", () => {
    const w = makeWorld();
    w.appendInbox([
      { key: "cli-1", kind: "settled", job: "261202-cli-a", terminal: "terminal-10" },
      { key: "cli-2", kind: "question", job: "261202-cli-b", questionId: "q-1", terminal: "terminal-11", detail: "Approve?" },
    ]);

    const dry = spawnSync(
      process.execPath,
      [
        WAKE_SCRIPT,
        "--leader",
        LEADER,
        "--once",
        "--dry-run",
        "--inbox-only",
        "--inbox-file",
        w.inboxFile,
        "--cursor-file",
        w.cursorFile,
        "--runs-dir",
        w.runsDir,
        "--config-dir",
        w.configDir,
      ],
      { encoding: "utf8" },
    );
    assert.equal(dry.status, 0, dry.stderr);
    const dryJson = JSON.parse(dry.stdout.trim());
    assert.equal(dryJson.action, "dry-run");
    assert.equal(dryJson.pendingCount, 2);
    assert.match(dryJson.message, /261202-cli-a settled; 261202-cli-b question q-1/);

    const peek = spawnSync(
      process.execPath,
      [WAKE_SCRIPT, "inbox", "--leader", LEADER, "--peek", "--json", "--inbox-file", w.inboxFile, "--cursor-file", w.cursorFile],
      { encoding: "utf8" },
    );
    assert.equal(peek.status, 0, peek.stderr);
    const peekJson = JSON.parse(peek.stdout.trim());
    assert.equal(peekJson.count, 2);
    assert.equal(peekJson.peek, true);
    assert.equal(peekJson.cursor.readSeq, 0);

    const drain = spawnSync(
      process.execPath,
      [WAKE_SCRIPT, "inbox", "--leader", LEADER, "--json", "--inbox-file", w.inboxFile, "--cursor-file", w.cursorFile],
      { encoding: "utf8" },
    );
    assert.equal(drain.status, 0, drain.stderr);
    const drainJson = JSON.parse(drain.stdout.trim());
    assert.equal(drainJson.count, 2);
    assert.equal(drainJson.cursor.readSeq, 2);

    const emptyText = spawnSync(
      process.execPath,
      [WAKE_SCRIPT, "inbox", "--leader", LEADER, "--inbox-file", w.inboxFile, "--cursor-file", w.cursorFile],
      { encoding: "utf8" },
    );
    assert.equal(emptyText.status, 0, emptyText.stderr);
    assert.match(emptyText.stdout, /0 sự kiện mới \(readSeq=2\)/);

    const bad = spawnSync(process.execPath, [WAKE_SCRIPT, "--once", "--watch", "--leader", LEADER], { encoding: "utf8" });
    assert.equal(bad.status, 2);
    assert.throws(() => parseArgs(["--unknown-flag"], {}));
  });
});

describe("leader-wake #542 regression & stale/processed event filtering", () => {
  function writeFullJob(w, name, body) {
    const dir = path.join(w.jobsRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    const full = {
      schema: "leader-job/1",
      job: name,
      slug: name,
      leader: { terminal: LEADER },
      subject: { kind: "feedback", issueId: "542", host: "Taiz", shop: "s.example", sheetId: "" },
      state: "open",
      rounds: [],
      ...body,
    };
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(full));
    return dir.replace(/\\/g, "/");
  }

  test("#542 regression: late closed-job notifications are filtered in wake, watch wake-state, and default inbox while --all preserves history", async () => {
    const w = makeWorld();
    w.writeRun(LEADER, { state: "idle", runSeq: 9, updatedAt: w.t0 });
    writeFullJob(w, "261213-1807-tapdedo-542-pixel", {
      state: "closed",
      closedAt: w.t0 + 20_000,
      rounds: [
        {
          n: 1,
          kind: "work",
          worker: { terminal: "terminal-2075" },
          dispatchedAt: w.t0,
          settledAt: w.t0 + 10_000,
          report: { valid: true, status: "DONE" },
        },
      ],
    });
    const openDir = writeFullJob(w, "261213-open-job", {
      state: "open",
      rounds: [
        {
          n: 1,
          kind: "work",
          worker: { terminal: "terminal-2090" },
          dispatchedAt: w.t0 + 5_000,
          settledAt: w.t0 + 25_000,
          report: { valid: true, status: "DONE" },
        },
      ],
    });

    w.appendInbox(
      [
        { key: "report:terminal-2075:STATUS: DONE", kind: "report", status: "DONE", terminal: "terminal-2075", job: "261213-1807-tapdedo-542-pixel" },
        { key: "idle:terminal-2075:1", kind: "worker-idle", terminal: "terminal-2075", job: "261213-1807-tapdedo-542-pixel" },
        { key: "worker_done:261213-1807-tapdedo-542-pixel:r1:succeeded", kind: "worker_done", terminal: "terminal-2075", job: "261213-1807-tapdedo-542-pixel", round: 1, status: "DONE" },
        { key: "gone:terminal-2075@1", kind: "worker-gone", terminal: "terminal-2075" },
        { key: "worker_done:261213-open-job:r1:succeeded", kind: "worker_done", terminal: "terminal-2090", job: "261213-open-job", jobDir: openDir, round: 1, status: "DONE" },
      ],
      w.t0 + 30_000,
    );

    const peek = readInboxBatch(w.opts({ peek: true }), { now: () => w.t0 + 31_000 });
    assert.equal(peek.count, 1);
    assert.equal(peek.filteredOutCount, 4);
    assert.equal(peek.events[0].job, "261213-open-job");

    const sent = [];
    const wake = await runWakeOnce(w.opts(), {
      now: () => w.t0 + 32_000,
      pidOf: () => true,
      writeMessage: async (payload) => {
        sent.push(payload);
        return { written: true };
      },
    });
    assert.equal(wake.action, "woke");
    assert.equal(wake.wokenCount, 1);
    assert.equal(wake.filteredStaleCount, 4);
    assert.doesNotMatch(sent[0].message, /tapdedo-542/);
    assert.match(sent[0].message, /261213-open-job/);

    // Drain via default inbox -> FIFO reads the 1 actionable open-job event (never closed #542), second read is 0; --all retains full audit log.
    const defRead = readInboxBatch(w.opts(), { now: () => w.t0 + 33_000 });
    assert.equal(defRead.count, 1);
    assert.equal(defRead.events[0].job, "261213-open-job");
    assert.equal(readInboxBatch(w.opts(), { now: () => w.t0 + 33_500 }).count, 0);
    const audit = readInboxBatch(w.opts({ all: true }), { now: () => w.t0 + 34_000 });
    assert.equal(audit.count, 5, "inbox --all preserves full audit history");
    assert.equal(audit.events.filter((e) => e.processedReason).length, 4);
  });

  test("stale-only closed backlog produces noop, clears wake-state pendingWake, and exits watch cleanly", async () => {
    const w = makeWorld();
    w.writeRun(LEADER, { state: "idle", runSeq: 2, updatedAt: w.t0 });
    writeFullJob(w, "261213-closed-only", {
      state: "closed",
      closedAt: w.t0 + 5_000,
      rounds: [{ n: 1, kind: "work", worker: { terminal: "terminal-31" }, dispatchedAt: w.t0 }],
    });
    w.appendInbox([{ key: "late-closed-r1", kind: "worker-ended", terminal: "terminal-31", job: "261213-closed-only", round: 1 }], w.t0 + 10_000);

    const sent = [];
    const watchRes = await watchLeaderWake(w.opts({ pollMs: 20, throttleSec: 0 }), {
      now: () => w.t0 + 11_000,
      pidOf: () => true,
      writeMessage: async (p) => {
        sent.push(p);
        return { written: true };
      },
    });
    assert.equal(watchRes.code, 0);
    assert.equal(sent.length, 0);
    const ws = JSON.parse(fs.readFileSync(wakeStateFileOf(w.inboxFile), "utf8"));
    assert.equal(ws.pendingWake, 0);
  });

  test("filters verified, superseded, answered questions and redundant worker-idle, while preserving reopened LJ answer, unanswered questions, and failed deliveries", async () => {
    const w = makeWorld();
    w.writeRun(LEADER, { state: "idle", runSeq: 4, updatedAt: w.t0 });

    const jVerified = writeFullJob(w, "job-verified", {
      rounds: [
        {
          n: 1,
          kind: "work",
          worker: { terminal: "t-v1" },
          dispatchedAt: w.t0,
          settledAt: w.t0 + 1_000,
          verification: { storefront: { status: "PASS", at: w.t0 + 2_000 } },
        },
        {
          n: 2,
          kind: "followup",
          worker: { terminal: "t-v2" },
          dispatchedAt: w.t0 + 3_000,
          settledAt: w.t0 + 4_000,
          report: { valid: true, status: "DONE" },
        },
      ],
    });
    fs.writeFileSync(path.join(jVerified, "q-1.json"), JSON.stringify({ id: "q-1", question: "old" }));
    fs.writeFileSync(path.join(jVerified, "q-1.answer.json"), JSON.stringify({ id: "q-1", answer: "yes" }));
    fs.writeFileSync(path.join(jVerified, "q-2.json"), JSON.stringify({ id: "q-2", question: "open" }));

    // Reopened round via LJ answer (`answer.at` set): emitWorkerDone produces a distinct non-colliding key.
    const jReopen = writeFullJob(w, "job-reopen", {
      rounds: [
        {
          n: 1,
          kind: "work",
          worker: { terminal: "t-ro" },
          dispatchedAt: w.t0,
          answer: { at: w.t0 + 5_000, text: "use red badge" },
          settledAt: w.t0 + 8_000,
          report: { valid: true, status: "DONE" },
          reportPath: path.join(w.jobsRoot, "job-reopen/r1.report.md"),
        },
      ],
    });
    const reopenReport = path.join(jReopen, "r1.report.md");
    fs.writeFileSync(
      reopenReport,
      `STATUS: DONE\n\n\`\`\`json\n${JSON.stringify({ schema: "leader-report/1", status: "DONE", job: "job-reopen", key: "job-reopen", round: 1, guard: { issueId: "542", host: "Taiz", shop: "s.example", sheetId: "" }, summary: "ok", dashboard: { commentsAdded: 0, stageBefore: "Feedback", stageAfter: "Feedback" }, notChecked: ["none"] })}\n\`\`\`\n`,
    );

    const jFailed = writeFullJob(w, "job-failed-delivery", {
      rounds: [{ n: 1, kind: "work", worker: { terminal: "t-fail" }, dispatchedAt: w.t0 }],
    });

    w.appendInbox(
      [
        // Stale / redundant events (must be dropped)
        { key: "v-r1", kind: "worker_done", job: "job-verified", jobDir: jVerified, round: 1, at: w.t0 + 1_000 },
        { key: "q-1-ans", kind: "question", job: "job-verified", jobDir: jVerified, round: 1, questionId: "q-1", at: w.t0 + 500 },
        { key: "ro-old-done", kind: "worker_done", job: "job-reopen", jobDir: jReopen, round: 1, at: w.t0 + 2_000 },
        { key: "idle-dup", kind: "worker-idle", terminal: "t-v2", job: "job-verified", jobDir: jVerified, round: 2, at: w.t0 + 4_000 },
        // Actionable fresh events (must all survive)
        { key: "v-r2", kind: "worker_done", terminal: "t-v2", job: "job-verified", jobDir: jVerified, round: 2, at: w.t0 + 4_100, status: "DONE" },
        { key: "q-2-open", kind: "question", job: "job-verified", jobDir: jVerified, round: 2, questionId: "q-2", at: w.t0 + 4_200 },
        { key: "fail-1", kind: "worker-undelivered", terminal: "t-fail", job: "job-failed-delivery", jobDir: jFailed, round: 1, at: w.t0 + 4_300 },
      ],
      w.t0 + 4_500,
    );
    appendInboxEvents(
      w.inboxFile,
      [{ key: "other-leader-ev", kind: "worker_done", job: "job-other", at: w.t0 + 4_400 }],
      { leader: "terminal-other", now: w.t0 + 4_400 },
    );

    // Emit initial NEEDS_INPUT then reopened DONE via emitWorkerDone: distinct key guarantees zero key collision.
    const reopenJobObj = JSON.parse(fs.readFileSync(path.join(jReopen, "job.json"), "utf8"));
    const lintStub = () => ({ ok: true, status: "DONE", errors: [], warnings: [] });
    const emitRes = emitWorkerDone({
      job: { ...reopenJobObj, rounds: [{ ...reopenJobObj.rounds[0], answer: undefined }] },
      jobDir: jReopen,
      round: { ...reopenJobObj.rounds[0], answer: undefined },
      outcome: "succeeded",
      reportPath: reopenReport,
      leader: LEADER,
      inboxFile: w.inboxFile,
      lintReportFn: lintStub,
      now: w.t0 + 2_500,
    });
    assert.equal(emitRes.ok, true);
    const emitReopened = emitWorkerDone({
      job: reopenJobObj,
      jobDir: jReopen,
      round: reopenJobObj.rounds[0],
      outcome: "succeeded",
      reportPath: reopenReport,
      leader: LEADER,
      inboxFile: w.inboxFile,
      lintReportFn: lintStub,
      now: w.t0 + 8_000,
    });
    assert.equal(emitReopened.ok, true);
    assert.equal(
      emitReopened.event.key,
      `worker_done:job-reopen:r1:succeeded:a${w.t0 + 5_000}`,
      "reopened round with answer.at must NOT collide with pre-answer key",
    );

    const sent = [];
    const wake = await runWakeOnce(w.opts(), {
      now: () => w.t0 + 9_000,
      pidOf: () => true,
      writeMessage: async (p) => {
        sent.push(p);
        return { written: true };
      },
    });
    assert.equal(wake.action, "woke");
    const wokenKeys = new Set(wake.events.map((e) => e.key));
    assert.ok(wokenKeys.has("v-r2"));
    assert.ok(wokenKeys.has("q-2-open"));
    assert.ok(wokenKeys.has("fail-1"));
    assert.ok(wokenKeys.has(`worker_done:job-reopen:r1:succeeded:a${w.t0 + 5_000}`));
    assert.equal(wokenKeys.has("v-r1"), false);
    assert.equal(wokenKeys.has("q-1-ans"), false);
    assert.equal(wokenKeys.has("ro-old-done"), false);
    assert.equal(wokenKeys.has("idle-dup"), false);
    assert.equal(wokenKeys.has("other-leader-ev"), false);
    assert.equal(wokenKeys.has("worker_done:job-reopen:r1:succeeded"), false);
  });

  test("concurrent readInboxBatch during async writeMessage does not have its higher readSeq clobbered by runWakeOnce", async () => {
    const w = makeWorld();
    w.writeRun(LEADER, { state: "idle", runSeq: 4, updatedAt: w.t0 });
    w.appendInbox([{ key: "c-1", kind: "settled", job: "job-conc-1" }], w.t0);

    const r1 = await runWakeOnce(w.opts(), {
      now: () => w.t0 + 1_000,
      pidOf: () => true,
      writeMessage: async () => {
        // Simulate Leader draining inbox (including a brand new seq 2) concurrently while writeMessage awaits.
        w.appendInbox([{ key: "c-2", kind: "settled", job: "job-conc-2" }], w.t0 + 500);
        const drained = readInboxBatch(w.opts(), { now: () => w.t0 + 600 });
        assert.equal(drained.cursor.readSeq, 2);
        return { written: true };
      },
    });
    assert.equal(r1.action, "woke");
    assert.equal(r1.cursor.readSeq, 2, "must preserve concurrent readSeq=2 instead of overwriting with stale pre-await readSeq=0");
  });

  test("regression: duplicate-seq race tail is never dropped, reused terminal keeps worker-gone actionable, and userApproved without timestamp does not eat later events", async () => {
    const w = makeWorld();
    w.writeRun(LEADER, { state: "idle", runSeq: 4, updatedAt: w.t0 });
    appendInboxEvents(w.inboxFile, [{ key: "race-a", kind: "worker_done", job: "job-a", round: 1, at: w.t0 }], { leader: LEADER, now: w.t0 });
    const w1 = await runWakeOnce(w.opts({ throttleSec: 0 }), { now: () => w.t0 + 100, pidOf: () => true, writeMessage: async () => ({ written: true }) });
    assert.equal(w1.action, "woke");

    // Simulate external writer producing duplicate seq=1 with a distinct key race-b
    fs.appendFileSync(w.inboxFile, `${JSON.stringify({ seq: 1, schema: "leader-inbox/1", at: w.t0 + 150, leader: LEADER, key: "race-b", kind: "worker_done", wake: true, job: "job-b", round: 1 })}\n`);
    const w2 = await runWakeOnce(w.opts({ throttleSec: 0 }), { now: () => w.t0 + 200, pidOf: () => true, writeMessage: async () => ({ written: true }) });
    assert.equal(w2.action, "woke");
    assert.equal(w2.events[0].key, "race-b");

    // Reused terminal from closed job into new open job keeps worker-gone actionable
    writeFullJob(w, "closed-542-reuse", {
      state: "closed",
      closedAt: w.t0 + 500,
      rounds: [{ n: 1, kind: "work", worker: { terminal: "terminal-reused" }, dispatchedAt: w.t0 }],
    });
    writeFullJob(w, "open-new-reuse", {
      state: "open",
      rounds: [{ n: 1, kind: "work", worker: { terminal: "terminal-reused" }, dispatchedAt: w.t0 + 1000 }],
    });
    const ctx = buildWakeFilterContext({ jobsRoot: w.jobsRoot, leader: LEADER, allEvents: [] });
    const goneVerdict = classifyInboxEvent({ kind: "escalation", rawKind: "worker-gone", wake: true, terminal: "terminal-reused", at: w.t0 + 2000 }, ctx);
    assert.equal(goneVerdict.actionable, true);

    // userApproved=true without any timestamp must NOT fabricate MAX_SAFE_INTEGER to drop a fresh event at later timestamp
    const jNoTs = writeFullJob(w, "open-approved-nots", {
      state: "open",
      rounds: [{ n: 1, kind: "work", worker: { terminal: "t-ap" }, dispatchedAt: w.t0, userApproved: true }],
    });
    const ctx2 = buildWakeFilterContext({ jobsRoot: w.jobsRoot, leader: LEADER, allEvents: [] });
    const vLater = classifyInboxEvent({ kind: "worker_done", job: "open-approved-nots", jobDir: jNoTs, round: 1, at: w.t0 + 5000 }, ctx2);
    assert.equal(vLater.actionable, true);
  });
});
