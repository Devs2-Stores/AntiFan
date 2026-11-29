// fleet-watch-serve.test.mjs - `fleet-watch.mjs --serve`: the Leader's realtime push of worker events.
// Cases come from the 29/11/2026 misses: terminal-1437 sat at `STATUS: NEEDS_INPUT` for 25 min and terminal-1438 showed
// `running` through 33 min of silence, both unnoticed because the Leader only heard of a worker when a one-shot waiter
// exited. Each serve here runs on a fake clock (createServe io.now) over a fleet on disk (registry, run files, transcripts,
// reports, job files); the CLI cases spawn the real script against the same kind of fleet. No real terminal is touched.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createServe, parseArgs, serveFleet, serveLockFileOf, watchFleet, watchTable } from "../../scripts/leader/fleet-watch.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/leader/fleet-watch.mjs", import.meta.url));
const WAIT_WORKERS = fileURLToPath(new URL("../../scripts/leader/wait-workers.mjs", import.meta.url));
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-serve-"));
after(() => fs.rmSync(TEMP, { recursive: true, force: true }));

const LEADER = "terminal-1";
const SEC = 1000;
const MIN = 60_000;
/** The pid every fake liveness check (pidOf, isAlive) calls gone. */
const DEAD_PID = 999_991;
const CWD = "E:\\fleet-serve";
const SLUG = "--E--fleet-serve--";

const fwd = (p) => p.replace(/\\/g, "/");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const iso = (t) => new Date(t).toISOString();
const touch = (file, at) => fs.utimesSync(file, at / 1000, at / 1000);
const numOf = (id) => Number(/(\d+)$/.exec(id)[1]);

const askEntry = (id, question, at) => ({
  type: "message",
  timestamp: iso(at),
  message: { role: "assistant", content: [{ type: "toolCall", name: "ask", id, arguments: { questions: [{ question, options: [{ label: "A" }, { label: "B" }] }] } }] },
});
const askResult = (id, at) => ({ type: "message", timestamp: iso(at), message: { role: "toolResult", toolName: "ask", toolCallId: id, content: [] } });
const editEntry = (file, at) => ({ type: "custom", customType: "tool_execution_start", timestamp: iso(at), data: { toolName: "write", startedAt: at, args: { path: file } } });

function readLedger(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { records: [], bad: [], keys: [] };
  }
  const records = [];
  const bad = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      bad.push(line);
    }
  }
  return { records, bad, keys: records.map((r) => r.key) };
}

/**
 * A fleet on disk. Every time in a test is f.t0 + offset; f.t0 is the real time the fleet was made, so the lock beats a
 * fake-clock serve writes still look fresh to a one-shot waiter or a table that reads the real clock.
 */
function makeFleet() {
  const root = fs.mkdtempSync(path.join(TEMP, "f-"));
  const f = {
    t0: Date.now(),
    root,
    configDir: path.join(root, "config"),
    runsDir: path.join(root, "runs"),
    sessionsDir: path.join(root, "sessions"),
    jobsRoot: path.join(root, "jobs"),
    work: fwd(path.join(root, "work")),
    eventsFile: path.join(root, "leader", `${LEADER}-events.jsonl`),
    workers: {},
  };
  for (const d of [f.configDir, f.runsDir, f.sessionsDir, f.jobsRoot, f.work]) fs.mkdirSync(d, { recursive: true });
  f.at = (ms) => f.t0 + ms;
  f.writeRegistry = () => fs.writeFileSync(path.join(f.configDir, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders: [LEADER], workers: f.workers }));
  f.addWorker = (id, title = `w${numOf(id)}`, assignedAt = f.t0 - 10 * MIN) => {
    f.workers[id] = { leaderId: LEADER, title, assignedAt };
    f.writeRegistry();
  };
  f.removeWorker = (id) => {
    delete f.workers[id];
    f.writeRegistry();
  };
  f.incarnation = (id) => `${id}@${f.workers[id].assignedAt}`;
  f.promptOf = (id) => `${f.work}/${id}.prompt.md`;
  f.reportOf = (id) => `${f.work}/${id}.report.md`;
  f.runFile = (id) => path.join(f.runsDir, `${id}.json`);
  f.writeRun = (id, run) =>
    fs.writeFileSync(
      f.runFile(id),
      JSON.stringify({ schema: 1, terminalSessionId: id, pid: 40_000 + numOf(id), cwd: CWD, ompSessionId: `sess-${id}`, promptHead: `<file name="${f.promptOf(id)}">`, updatedAt: f.t0, ...run }),
    );
  f.writeReport = (id, text, at) => {
    fs.writeFileSync(f.reportOf(id), text);
    touch(f.reportOf(id), at);
  };
  f.transcriptOf = (id) => path.join(f.sessionsDir, SLUG, `2026-11-29T10-00-00-000Z_sess-${id}.jsonl`);
  f.writeTranscript = (id, entries, at = null) => {
    const file = f.transcriptOf(id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
    if (at !== null) touch(file, at);
  };
  /** A leader-job/1 job of this Leader whose only round is worked by `terminal`; returns the job dir as fleet-watch names it. */
  f.writeJob = (id, { terminal, state = "dispatched", files = [], reportPath = null, dispatchedAt = f.t0 - 10 * MIN }) => {
    const dir = path.join(f.jobsRoot, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "job.json"),
      JSON.stringify({ schema: "leader-job/1", job: id, state, leader: { terminal: LEADER }, rounds: [{ n: 1, worker: { terminal }, reportPath, files, dispatchedAt }] }, null, 2),
    );
    return fwd(dir);
  };
  f.seedLedger = (records) => {
    fs.mkdirSync(path.dirname(f.eventsFile), { recursive: true });
    fs.appendFileSync(f.eventsFile, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
  };
  /** What close-worker.mjs appends when it closes a terminal. */
  f.closeRecord = (id, at) => {
    const inc = f.incarnation(id);
    f.removeWorker(id);
    f.seedLedger([{ at, key: `gone:${inc}`, kind: "worker-gone", terminal: id, incarnation: inc, by: "close-worker" }]);
  };
  f.opts = (extra = {}) => ({
    leader: LEADER,
    timeoutMin: null,
    staleMin: 999,
    graceSec: 180,
    pollMs: 50,
    configDir: f.configDir,
    runsDir: f.runsDir,
    sessionsDir: f.sessionsDir,
    eventsFile: f.eventsFile,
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
    jobsRoot: f.jobsRoot,
    pidOf: (run) => run.pid !== DEAD_PID,
    ...extra,
  });
  f.ledger = () => readLedger(f.eventsFile);
  f.writeRegistry();
  return f;
}

const WAKE = /^FLEET! (?:unresolved \d+|\d+ events?) (\S+) :: /;
const wakeAt = (line) => Date.parse(WAKE.exec(line)?.[1] ?? "");
/** Every stdout line is one message with a known prefix; only `FLEET! ` lines match the service's notify regex. */
const LINE = /^(?:FLEET! |FLEET-(?:LOG|ALIVE|START|STOP|REFUSED) )[^\n]*$/;

/** A serve on a fake clock: h.t is "now"; until(to, step) ticks every step up to and including `to`. */
function serveOn(f, extra = {}, io = {}) {
  const h = { t: f.t0, lines: [] };
  h.opts = f.opts(extra);
  h.serve = createServe(h.opts, { now: () => h.t, out: (l) => h.lines.push(l), cpuOf: () => null, isAlive: (pid) => pid === process.pid, ...io });
  h.begin = () => {
    assert.equal(h.serve.start(), 0, h.lines.join("\n"));
    assert.equal(h.serve.tick().exit, undefined, h.lines.join("\n"));
  };
  h.until = (to, step = 5 * SEC) => {
    while (h.t < to) {
      h.t = Math.min(h.t + step, to);
      const r = h.serve.tick();
      if (r.exit != null) return r;
    }
    return {};
  };
  h.wakes = () => h.lines.filter((l) => l.startsWith("FLEET! "));
  h.logs = (re = null) => h.lines.filter((l) => l.startsWith("FLEET-LOG ") && (!re || re.test(l)));
  /** Stop, then check the output contract: one known prefix per line, no two FLEET! lines closer than --coalesce-sec. */
  h.end = () => {
    h.serve.stop();
    for (const l of h.lines) assert.match(l, LINE);
    const times = h.wakes().filter((l) => WAKE.test(l)).map(wakeAt);
    for (let i = 1; i < times.length; i++) {
      assert.ok(times[i] - times[i - 1] >= h.opts.coalesceSec * SEC, `two FLEET! lines ${times[i] - times[i - 1]} ms apart:\n${h.wakes().join("\n")}`);
    }
  };
  return h;
}

function assertOnce(f) {
  const count = new Map();
  for (const k of f.ledger().keys) count.set(k, (count.get(k) ?? 0) + 1);
  assert.deepEqual([...count].filter(([, n]) => n > 1), [], "every ledger key is written once");
}

const W = "terminal-11";
const TITLE = "Sửa giỏ hàng";
const running = (f, extra = {}) => ({ state: "running", runSeq: 1, lastEventAt: f.at(-5 * SEC), ...extra });

// ------------------------------------------------------------------------------------------------ kinds

const KINDS = [
  {
    name: "an open ask dialog is a needs-input wake carrying its question",
    label: "needs-input",
    setup(f) {
      f.writeRun(W, { state: "waiting_user", runSeq: 1, lastEventAt: f.at(-20 * SEC) });
      f.writeTranscript(W, [askEntry("call-1", "Chọn shop nào để đăng nhập?", f.at(-20 * SEC))]);
    },
    has: (f) => [`report=${f.reportOf(W)}`, '(ask: "Chọn shop nào để đăng nhập?")', `-> node scripts/leader/worker-status.mjs --terminal ${W} shows the ask; answer it in that pane`],
  },
  {
    name: "an OMP whose pid is gone is a worker-dead wake",
    label: "worker-dead",
    setup(f) {
      f.writeRun(W, running(f, { runSeq: 2, pid: DEAD_PID }));
    },
    has: () => [`(omp pid ${DEAD_PID} no longer exists)`, `-> node scripts/leader/worker-status.mjs --terminal ${W}; if it is stuck, close it and dispatch the round to a fresh worker`],
  },
  {
    name: "an OMP that exited cleanly is a worker-ended wake",
    label: "worker-ended",
    setup(f) {
      f.writeRun(W, { state: "ended", runSeq: 1, lastEventAt: f.at(-MIN) });
    },
    has: () => ["(OMP session ended)", `-> node scripts/leader/close-worker.mjs ${W}`],
  },
  {
    name: "an idle OMP that never started a run is a worker-undelivered wake",
    label: "worker-undelivered",
    setup(f) {
      f.writeRun(W, { state: "idle", runSeq: 0, lastEventAt: f.at(-9 * MIN) });
    },
    has: () => [
      "(OMP is alive and idle but started no run 600 s after the worker was assigned: it never took a prompt)",
      `-> the prompt never started a run: send it again, or node scripts/leader/close-worker.mjs ${W} and use a fresh worker`,
    ],
  },
  {
    name: "a registered terminal with no run file is a worker-no-omp wake",
    label: "worker-no-omp",
    setup() {},
    has: () => ["(no run file: the terminal has no OMP (a shell or a split, or OMP never started))", `-> node scripts/leader/close-worker.mjs ${W}`],
  },
  {
    name: "a run that ended with no report is an idle-without-report wake",
    label: "idle-without-report",
    setup(f) {
      f.writeRun(W, { state: "idle", runSeq: 1, lastEventAt: f.at(-30 * SEC) });
    },
    has: (f) => [`(run 1 ended without writing its report)`, `-> node scripts/leader/worker-status.mjs --terminal ${W}; send a follow-up or close it`],
  },
  ...[
    ["DONE", "idle", null],
    ["FAILED", "running", "2/40 test hỏng: test/unit/cart.test.mjs"],
    ["PENDING", "running", null],
    ["NEEDS_INPUT", "running", "Cần quyền ghi Google Sheet: tab cũ hay tab mới?"],
  ].map(([status, state, gist]) => ({
    name: `a report whose first line is STATUS: ${status} (${state} worker) is a report:${status} wake`,
    label: `report:${status}`,
    job: true,
    setup(f) {
      f.writeRun(W, { state, runSeq: 1, lastEventAt: f.at(-MIN) });
      f.writeReport(W, `STATUS: ${status}\n\n${gist ?? "Tóm tắt."}\n`, f.at(-MIN));
    },
    has: (f, job) => [
      `job=${job} report=${f.reportOf(W)}`,
      `(STATUS: ${status}${gist ? ` :: ${gist}` : ""})`,
      status === "NEEDS_INPUT" ? `-> node scripts/leader/leader-job.mjs answer --job ${job} --text "<answer>"` : `-> node scripts/leader/leader-job.mjs validate-report --job ${job}`,
    ],
  })),
];

describe("wake lines: one self-contained FLEET! line per actionable kind", () => {
  for (const c of KINDS) {
    test(c.name, () => {
      const f = makeFleet();
      f.addWorker(W, TITLE);
      const job = c.job ? f.writeJob("job-11", { terminal: W, reportPath: f.reportOf(W) }) : null;
      c.setup(f);
      const h = serveOn(f);
      h.begin();
      h.until(f.at(MIN - 5 * SEC));
      assert.deepEqual(h.wakes(), [], "nothing goes out before the coalesce window closes");
      h.until(f.at(5 * MIN));
      const wakes = h.wakes();
      assert.equal(wakes.length, 1, wakes.join("\n"));
      assert.ok(wakes[0].startsWith(`FLEET! 1 event ${iso(f.at(MIN))} :: ${c.label} ${W} "${TITLE}" `), wakes[0]);
      for (const s of c.has(f, job)) assert.ok(wakes[0].includes(s), `missing ${s}\nin ${wakes[0]}`);
      assert.ok(!wakes[0].includes("|| unresolved"), "the worker's own unresolved item is covered by its wake");
      h.end();
      assertOnce(f);
    });
  }

  test("a worker that vanishes while running is a worker-gone wake once the close grace minute passed", () => {
    const f = makeFleet();
    f.addWorker(W, TITLE);
    f.writeRun(W, running(f));
    const h = serveOn(f);
    h.begin();
    h.until(f.at(2 * MIN));
    f.removeWorker(W);
    fs.rmSync(f.runFile(W));
    h.until(f.at(4 * MIN));
    assert.deepEqual(h.wakes(), [], "held for a minute: close-worker records the closes it makes");
    h.until(f.at(6 * MIN));
    assert.deepEqual(h.wakes(), [`FLEET! 1 event ${iso(f.at(4 * MIN + 5 * SEC))} :: worker-gone ${W} "${TITLE}" (vanished while running) -> if its round was unfinished, dispatch it to a fresh worker`]);
    h.end();
    assertOnce(f);
  });

  test("a follow-up run that rewrites its report with the same STATUS line is a worker-idle wake; one that leaves the old report is idle-without-report", () => {
    const f = makeFleet();
    f.addWorker(W, TITLE);
    const job = f.writeJob("job-11", { terminal: W, reportPath: f.reportOf(W) });
    f.writeRun(W, { state: "idle", runSeq: 1, lastEventAt: f.at(-MIN) });
    f.writeReport(W, "STATUS: DONE\nvòng 1\n", f.at(-MIN));
    const h = serveOn(f);
    h.begin();
    h.until(f.at(2 * MIN));
    f.writeRun(W, { state: "running", runSeq: 2, runStartedAt: f.at(2 * MIN), lastEventAt: f.at(2 * MIN) });
    h.until(f.at(5 * MIN));
    f.writeReport(W, "STATUS: DONE\nvòng 2\n", f.at(5 * MIN));
    f.writeRun(W, { state: "idle", runSeq: 2, runStartedAt: f.at(2 * MIN), lastEventAt: f.at(5 * MIN) });
    h.until(f.at(8 * MIN));
    f.writeRun(W, { state: "running", runSeq: 3, runStartedAt: f.at(8 * MIN), lastEventAt: f.at(8 * MIN) });
    h.until(f.at(9 * MIN));
    f.writeRun(W, { state: "idle", runSeq: 3, runStartedAt: f.at(8 * MIN), lastEventAt: f.at(9 * MIN) });
    h.until(f.at(11 * MIN));
    const wakes = h.wakes();
    assert.equal(wakes.length, 3, wakes.join("\n"));
    assert.ok(wakes[0].startsWith(`FLEET! 1 event ${iso(f.at(MIN))} :: report:DONE ${W} `), wakes[0]);
    assert.equal(
      wakes[1],
      `FLEET! 1 event ${iso(f.at(6 * MIN + 5 * SEC))} :: worker-idle ${W} "${TITLE}" job=${job} report=${f.reportOf(W)} (run 2 ended; its report was rewritten with the same first line "STATUS: DONE") -> node scripts/leader/leader-job.mjs validate-report --job ${job}`,
    );
    assert.equal(
      wakes[2],
      `FLEET! 1 event ${iso(f.at(10 * MIN + 5 * SEC))} :: idle-without-report ${W} "${TITLE}" job=${job} report=${f.reportOf(W)} (run 3 ended; the newest report ${W}.report.md ("STATUS: DONE") predates this run) -> node scripts/leader/worker-status.mjs --terminal ${W}; send a follow-up or close it`,
    );
    h.end();
    assertOnce(f);
  });
});

// ------------------------------------------------------------------------------------------------ log only

describe("log-only events never wake the Leader", () => {
  test("new-worker, worker-idle after its STATUS report, a report without STATUS and the gone of an idle worker are logged and recorded once", () => {
    const f = makeFleet();
    for (const id of ["terminal-11", "terminal-12", "terminal-13", "terminal-14"]) f.addWorker(id);
    const inc = Object.fromEntries(["terminal-11", "terminal-12", "terminal-13", "terminal-14"].map((id) => [id, f.incarnation(id)]));
    // terminal-13 and terminal-14 finished before this serve started; a one-shot waiter recorded their STATUS reports.
    const rec = (key, kind, id) => ({ at: f.at(-5 * MIN), key, kind, terminal: id, incarnation: inc[id] });
    f.seedLedger([
      rec(`new:${inc["terminal-13"]}`, "new-worker", "terminal-13"),
      rec("report:terminal-13:STATUS: DONE", "report", "terminal-13"),
      rec(`new:${inc["terminal-14"]}`, "new-worker", "terminal-14"),
      rec("report:terminal-14:STATUS: DONE", "report", "terminal-14"),
      rec("idle:terminal-14:1", "worker-idle", "terminal-14"),
    ]);
    f.writeRun("terminal-11", running(f));
    f.writeRun("terminal-12", running(f));
    f.writeReport("terminal-12", "# Nháp báo cáo\nchưa xong\n", f.at(-MIN));
    for (const id of ["terminal-13", "terminal-14"]) {
      f.writeRun(id, { state: "idle", runSeq: 1, lastEventAt: f.at(-2 * MIN) });
      f.writeReport(id, "STATUS: DONE\nxong\n", f.at(-6 * MIN));
    }
    const h = serveOn(f);
    h.begin();
    h.until(f.at(MIN));
    f.removeWorker("terminal-14"); // closed by hand: no close-worker record
    h.until(f.at(5 * MIN));
    assert.deepEqual(h.wakes(), []);
    const logs = h.logs().join("\n");
    assert.match(logs, new RegExp(`:: new-worker terminal-11 "w11" prompt=${esc(f.promptOf("terminal-11"))}`));
    assert.match(logs, /:: new-worker terminal-12 "w12"/);
    assert.ok(logs.includes(`:: report terminal-12 ${f.reportOf("terminal-12")}: first line has no STATUS ("# Nháp báo cáo")`), logs);
    assert.match(logs, /:: worker-idle terminal-13 run 1 ended after its STATUS report/);
    assert.match(logs, /:: worker-gone terminal-14 "w14" \(last seen idle\)/);
    assert.doesNotMatch(logs, /new-worker terminal-1[34]/, "workers the ledger knows are not new");
    const keys = f.ledger().keys;
    for (const k of [`new:${inc["terminal-11"]}`, `new:${inc["terminal-12"]}`, "report:terminal-12:# Nháp báo cáo", "idle:terminal-13:1", `gone:${inc["terminal-14"]}`]) {
      assert.ok(keys.includes(k), `ledger lacks ${k}`);
    }
    h.end();
    assertOnce(f);
  });

  test("a close that close-worker records within the grace minute is neither logged nor woken again", () => {
    const f = makeFleet();
    f.addWorker(W, TITLE);
    f.writeRun(W, running(f));
    const inc = f.incarnation(W);
    const h = serveOn(f);
    h.begin();
    h.until(f.at(MIN));
    f.closeRecord(W, f.at(MIN + 30 * SEC));
    h.until(f.at(5 * MIN));
    assert.deepEqual(h.wakes(), []);
    assert.deepEqual(h.logs(/worker-gone/), []);
    assert.equal(f.ledger().keys.filter((k) => k === `gone:${inc}`).length, 1);
    h.end();
  });
});

// ------------------------------------------------------------------------------------------------ coalesce

describe("coalescing: at most one FLEET! line per --coalesce-sec", () => {
  test("three events inside one 60 s window go out as ONE line, 60 s after the first", () => {
    const f = makeFleet();
    for (const id of ["terminal-11", "terminal-12", "terminal-13"]) {
      f.addWorker(id);
      f.writeRun(id, running(f));
    }
    const h = serveOn(f);
    h.begin();
    h.until(f.at(5 * SEC));
    f.writeRun("terminal-11", { state: "waiting_user", runSeq: 1, lastEventAt: f.at(10 * SEC) });
    f.writeTranscript("terminal-11", [askEntry("c1", "Dùng org nào?", f.at(10 * SEC))]);
    h.until(f.at(20 * SEC));
    f.writeRun("terminal-12", running(f, { lastEventAt: f.at(20 * SEC), pid: DEAD_PID }));
    h.until(f.at(35 * SEC));
    f.writeReport("terminal-13", "STATUS: DONE\nxong\n", f.at(40 * SEC));
    f.writeRun("terminal-13", { state: "idle", runSeq: 1, lastEventAt: f.at(40 * SEC) });
    h.until(f.at(3 * MIN));
    const wakes = h.wakes();
    assert.equal(wakes.length, 1, wakes.join("\n"));
    assert.match(wakes[0], new RegExp(`^FLEET! 3 events ${esc(iso(f.at(70 * SEC)))} :: \\[needs-input terminal-11, worker-dead terminal-12, report:DONE terminal-13\\] :: needs-input terminal-11 .* \\| worker-dead terminal-12 .* \\| report:DONE terminal-13 `));
    h.end();
    assertOnce(f);
  });

  test("nine events, one every 20 s, go out as three lines a minute apart (4 + 4 + 1)", () => {
    const f = makeFleet();
    const ids = Array.from({ length: 9 }, (_, k) => `terminal-${11 + k}`);
    for (const id of ids) {
      f.addWorker(id);
      f.writeRun(id, running(f));
    }
    const h = serveOn(f);
    h.begin();
    for (let k = 0; k < 9; k++) {
      h.until(f.at((5 + 20 * k) * SEC));
      f.writeReport(ids[k], "STATUS: PENDING\nđang chạy test\n", f.at((10 + 20 * k) * SEC));
    }
    h.until(f.at(5 * MIN));
    const wakes = h.wakes();
    assert.deepEqual(
      wakes.map((l) => [wakeAt(l) - f.t0, /^FLEET! (\d+) event/.exec(l)[1]]),
      [
        [70 * SEC, "4"],
        [150 * SEC, "4"],
        [230 * SEC, "1"],
      ],
    );
    for (const id of ids) assert.equal(wakes.join("\n").split(`report:PENDING ${id} `).length - 1, 1, `${id} is in exactly one line`);
    for (const l of wakes) {
      for (const id of ids.filter((x) => l.includes(`report:PENDING ${x} `))) assert.ok(l.slice(0, 399).includes(`report:PENDING ${id}`), `${id} is named inside OMP's 400-char cut:\n${l}`);
    }
    h.end();
    assertOnce(f);
  });

  test("a digest that falls due just after a wake waits for the rate cap", () => {
    const f = makeFleet();
    f.addWorker("terminal-11");
    f.addWorker("terminal-12");
    f.writeRun("terminal-11", { state: "idle", runSeq: 1, lastEventAt: f.at(-MIN) });
    f.writeReport("terminal-11", "STATUS: DONE\nxong\n", f.at(-MIN));
    f.writeRun("terminal-12", running(f));
    const h = serveOn(f);
    h.begin();
    h.until(f.at(14 * MIN + 15 * SEC));
    f.writeRun("terminal-12", { state: "waiting_user", runSeq: 1, lastEventAt: f.at(14 * MIN + 20 * SEC) });
    f.writeTranscript("terminal-12", [askEntry("c1", "Xoá theme cũ?", f.at(14 * MIN + 20 * SEC))]);
    h.until(f.at(18 * MIN));
    const wakes = h.wakes();
    assert.deepEqual(
      wakes.map((l) => [wakeAt(l) - f.t0, l.split(" :: ")[0].replace(/ \S+$/, "")]),
      [
        [MIN, "FLEET! 1 event"],
        [15 * MIN + 20 * SEC, "FLEET! 1 event"],
        // terminal-11's open item fell due at 16:00 (15 min after its wake); the line waits until 16:20.
        [16 * MIN + 20 * SEC, "FLEET! unresolved 2"],
      ],
    );
    assert.match(wakes[2], /:: open:idle terminal-11 .* \| needs-input terminal-12 /);
    h.end();
  });

  test("a wake that goes out while other items are due carries them as its tail instead of a separate digest", () => {
    const f = makeFleet();
    f.addWorker("terminal-11");
    f.addWorker("terminal-12");
    f.writeRun("terminal-11", { state: "waiting_user", runSeq: 1, lastEventAt: f.at(-10 * SEC) });
    f.writeTranscript("terminal-11", [askEntry("c1", "Tạo nhánh mới?", f.at(-10 * SEC))]);
    f.writeRun("terminal-12", running(f));
    const h = serveOn(f);
    h.begin();
    h.until(f.at(15 * MIN + 25 * SEC));
    f.writeReport("terminal-12", "STATUS: PENDING\nđang build\n", f.at(15 * MIN + 30 * SEC));
    h.until(f.at(32 * MIN));
    const wakes = h.wakes();
    assert.deepEqual(
      wakes.map((l) => wakeAt(l) - f.t0),
      [MIN, 16 * MIN + 30 * SEC, 31 * MIN + 30 * SEC],
    );
    assert.match(wakes[1], /^FLEET! 1 event \S+ :: \[report:PENDING terminal-12 \|\| unresolved: needs-input terminal-11\] :: report:PENDING terminal-12 .* \|\| unresolved 1: needs-input terminal-11 "w11" .*ask: "Tạo nhánh mới\?"/);
    assert.match(wakes[2], /^FLEET! unresolved 1 \S+ :: needs-input terminal-11 /);
    h.end();
  });

  test("a line with several items names them all in a [kind terminal, ...] index within OMP's 400-char notify cut", () => {
    const f = makeFleet();
    const ids = Array.from({ length: 14 }, (_, k) => `terminal-${11 + k}`);
    for (const id of ids) {
      f.addWorker(id);
      f.writeRun(id, running(f));
    }
    const h = serveOn(f);
    h.begin();
    h.until(f.at(5 * SEC));
    for (const id of ids) f.writeReport(id, "STATUS: PENDING\nđang chạy test\n", f.at(10 * SEC));
    h.until(f.at(2 * MIN));
    const wakes = h.wakes();
    assert.equal(wakes.length, 1, wakes.join("\n"));
    const line = wakes[0];
    assert.ok(line.length > 1000, "the details alone run far past the cut");
    const m = /^FLEET! 14 events \S+ :: \[(.*?)\] :: report:PENDING terminal-11 /.exec(line);
    assert.ok(m, line.slice(0, 500));
    assert.ok(line.indexOf("] :: ") + 5 <= 399, `the whole index fits inside the cut:\n${line.slice(0, 500)}`);
    const named = m[1].split(", ");
    const more = /^\+(\d+) more$/.exec(named.at(-1));
    assert.ok(more, m[1]);
    const shown = named.slice(0, -1);
    assert.deepEqual(shown, ids.slice(0, shown.length).map((id) => `report:PENDING ${id}`));
    assert.equal(shown.length + Number(more[1]), ids.length);
    h.end();
    assertOnce(f);
  });
});

// ------------------------------------------------------------------------------------------------ digest

describe("unresolved digest: every --realert-min while the Leader still owes something", () => {
  test("a needs-input worker is repeated every 15 min in one digest line until it is answered; a new question wakes again", () => {
    const f = makeFleet();
    f.addWorker(W, TITLE);
    f.writeRun(W, { state: "waiting_user", runSeq: 1, lastEventAt: f.at(-10 * SEC) });
    f.writeTranscript(W, [askEntry("c1", "Ghi đè file cũ?", f.at(-10 * SEC))]);
    const h = serveOn(f);
    h.begin();
    h.until(f.at(35 * MIN), 10 * SEC);
    f.writeRun(W, running(f, { lastEventAt: f.at(35 * MIN) }));
    h.until(f.at(50 * MIN), 10 * SEC);
    f.writeRun(W, { state: "waiting_user", runSeq: 1, lastEventAt: f.at(50 * MIN) });
    f.writeTranscript(W, [askEntry("c1", "Ghi đè file cũ?", f.at(-10 * SEC)), askResult("c1", f.at(35 * MIN)), askEntry("c2", "Xoá nhánh tạm?", f.at(50 * MIN))]);
    h.until(f.at(70 * MIN), 10 * SEC);
    const wakes = h.wakes();
    assert.deepEqual(
      wakes.map((l) => [wakeAt(l) - f.t0, l.split(" :: ")[0].replace(/ \S+$/, "")]),
      [
        [MIN, "FLEET! 1 event"],
        [16 * MIN, "FLEET! unresolved 1"],
        [31 * MIN, "FLEET! unresolved 1"],
        // The second ask, written at 50:00, is first seen by the 50:10 scan.
        [51 * MIN + 10 * SEC, "FLEET! 1 event"],
        [66 * MIN + 10 * SEC, "FLEET! unresolved 1"],
      ],
    );
    assert.equal(wakes[1], `FLEET! unresolved 1 ${iso(f.at(16 * MIN))} :: needs-input ${W} "${TITLE}" report=${f.reportOf(W)} (ask: "Ghi đè file cũ?") -> node scripts/leader/worker-status.mjs --terminal ${W} shows the ask; answer it in that pane`);
    assert.match(wakes[3], /:: needs-input terminal-11 .*ask: "Xoá nhánh tạm\?"/);
    h.end();
    assertOnce(f);
  });

  test("dead, needs-input and every open-unclosed phase share ONE digest line, which stops once all are answered or closed", () => {
    const f = makeFleet();
    const ids = ["terminal-11", "terminal-12", "terminal-13", "terminal-14", "terminal-15", "terminal-16"];
    for (const id of ids) f.addWorker(id);
    f.writeRun("terminal-11", { state: "waiting_user", runSeq: 1, lastEventAt: f.at(-10 * SEC) });
    f.writeTranscript("terminal-11", [askEntry("c1", "Theme nào?", f.at(-10 * SEC))]);
    f.writeRun("terminal-12", running(f, { pid: DEAD_PID }));
    f.writeRun("terminal-13", { state: "idle", runSeq: 1, lastEventAt: f.at(-2 * MIN) });
    f.writeReport("terminal-13", "STATUS: DONE\nxong\n", f.at(-2 * MIN));
    f.writeRun("terminal-14", { state: "ended", runSeq: 1, lastEventAt: f.at(-2 * MIN) });
    f.writeRun("terminal-15", { state: "idle", runSeq: 0, lastEventAt: f.at(-9 * MIN) });
    // terminal-16 has no run file.
    const h = serveOn(f);
    h.begin();
    h.until(f.at(17 * MIN), 10 * SEC);
    f.writeRun("terminal-11", running(f, { lastEventAt: f.at(17 * MIN) }));
    for (const id of ids.slice(1)) f.closeRecord(id, f.at(17 * MIN));
    h.until(f.at(45 * MIN), 10 * SEC);
    const wakes = h.wakes();
    assert.equal(wakes.length, 2, wakes.join("\n"));
    assert.match(wakes[0], new RegExp(`^FLEET! 6 events ${esc(iso(f.at(MIN)))} :: `));
    assert.match(
      wakes[1],
      new RegExp(
        `^FLEET! unresolved 6 ${esc(iso(f.at(16 * MIN)))} :: \\[needs-input terminal-11, worker-dead terminal-12, open:idle terminal-13, open:ended terminal-14, open:no-run-started terminal-15, open:no-omp terminal-16\\] :: needs-input terminal-11 .* \\| worker-dead terminal-12 .* \\| open:idle terminal-13 .* \\| open:ended terminal-14 .* \\| open:no-run-started terminal-15 .* \\| open:no-omp terminal-16 `,
      ),
    );
    assert.ok(wakes[1].includes("open:idle terminal-13 \"w13\""), wakes[1]);
    assert.ok(wakes[1].includes(`-> node scripts/leader/close-worker.mjs terminal-13 once no round needs it`), wakes[1]);
    h.end();
    assertOnce(f);
  });
});

// ------------------------------------------------------------------------------------------------ alive

describe("FLEET-ALIVE heartbeat", () => {
  test("one FLEET-ALIVE line at start and every 10 min after, never a FLEET! wake", () => {
    const f = makeFleet();
    for (const id of ["terminal-11", "terminal-12"]) {
      f.addWorker(id);
      f.writeRun(id, running(f));
    }
    const h = serveOn(f);
    h.begin();
    h.until(f.at(60 * MIN), 30 * SEC);
    const alive = h.lines.filter((l) => l.startsWith("FLEET-ALIVE "));
    assert.deepEqual(
      alive,
      [0, 10, 20, 30, 40, 50, 60].map((m) => `FLEET-ALIVE ${iso(f.at(m * MIN))} workers=2 unresolved=0 pending=0`),
    );
    assert.deepEqual(h.wakes(), []);
    assert.match(h.lines[0], new RegExp(`^FLEET-START ${esc(iso(f.t0))} leader=${LEADER} pid=${process.pid} workers=2 ledger=${esc(f.eventsFile)} coalesce=60s realert=15m alive=10m stale=999m\\+10m overlap=60s$`));
    h.end();
  });
});

// ------------------------------------------------------------------------------------------------ lock

describe("single instance: the serve lock beside the ledger", () => {
  test("a second serve is refused (exit 6) while the first beats; stop() frees the lock for the next one", () => {
    const f = makeFleet();
    f.addWorker(W);
    f.writeRun(W, running(f));
    const a = serveOn(f);
    a.begin();
    a.until(f.at(5 * MIN));
    const lock = serveLockFileOf(f.eventsFile);
    assert.equal(lock, path.join(path.dirname(f.eventsFile), `${LEADER}-serve.lock`));
    const held = JSON.parse(fs.readFileSync(lock, "utf8"));
    assert.equal(held.pid, process.pid);
    assert.equal(held.leader, LEADER);
    assert.equal(held.beatAt, f.at(5 * MIN), "the beat follows the loop");
    const b = serveOn(f);
    b.t = f.at(5 * MIN);
    assert.equal(b.serve.start(), 6);
    assert.deepEqual(b.lines, [
      `FLEET-REFUSED ${iso(f.at(5 * MIN))} :: another --serve owns ${f.eventsFile} (pid ${process.pid}, started ${iso(f.t0)}, last beat ${iso(f.at(5 * MIN))}): stop it first, or look with --peek / --table --watch`,
    ]);
    assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).token, held.token, "the refused serve leaves the lock alone");
    a.end();
    assert.equal(fs.existsSync(lock), false);
    const c = serveOn(f);
    c.t = f.at(5 * MIN);
    c.begin();
    assert.match(c.lines[0], /^FLEET-START /);
    c.end();
  });

  test("a lock whose pid is gone is taken over at start", () => {
    const f = makeFleet();
    f.addWorker(W);
    f.writeRun(W, running(f));
    const lock = serveLockFileOf(f.eventsFile);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, token: "old", startedAt: f.at(-60 * MIN), beatAt: f.at(-5 * SEC) }));
    const h = serveOn(f);
    h.begin();
    assert.equal(h.lines[0], `FLEET-LOG ${iso(f.t0)} :: took over the stale lock of pid ${DEAD_PID} (pid ${DEAD_PID} is gone)`);
    const now = JSON.parse(fs.readFileSync(lock, "utf8"));
    assert.equal(now.pid, process.pid);
    assert.notEqual(now.token, "old");
    h.end();
  });

  test("an unreadable lock is a lock being written for 10 s, then taken over", () => {
    const f = makeFleet();
    f.addWorker(W);
    f.writeRun(W, running(f));
    const lock = serveLockFileOf(f.eventsFile);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '{"pid":12');
    touch(lock, f.t0);
    const a = serveOn(f);
    a.t = f.at(5 * SEC);
    assert.equal(a.serve.start(), 6);
    assert.match(a.lines[0], /^FLEET-REFUSED \S+ :: another --serve owns .* \(lock being written; try again in 10 s\): /);
    const b = serveOn(f);
    b.t = f.at(11 * SEC);
    b.begin();
    assert.equal(b.lines[0], `FLEET-LOG ${iso(f.at(11 * SEC))} :: took over the stale lock of pid null (unreadable lock file)`);
    b.end();
  });

  test("a serve that stopped beating for 2 min loses its lock to a new serve, then stops itself (exit 6) without deleting the new lock", () => {
    const f = makeFleet();
    f.addWorker(W);
    f.writeRun(W, running(f));
    const lock = serveLockFileOf(f.eventsFile);
    const a = serveOn(f);
    a.begin();
    a.until(f.at(MIN)); // last beat at 1:00, then this loop hangs
    const b = serveOn(f);
    b.t = f.at(3 * MIN + 30 * SEC);
    b.begin();
    assert.equal(b.lines[0], `FLEET-LOG ${iso(f.at(3 * MIN + 30 * SEC))} :: took over the stale lock of pid ${process.pid} (no beat for 150 s)`);
    const token = JSON.parse(fs.readFileSync(lock, "utf8")).token;
    a.t = f.at(3 * MIN + 40 * SEC);
    assert.deepEqual(a.serve.tick(), { exit: 6 });
    assert.equal(a.logs().at(-1), `FLEET-LOG ${iso(f.at(3 * MIN + 40 * SEC))} :: lock lost: pid ${process.pid} owns ${lock} now; this serve stops`);
    a.serve.stop();
    assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).token, token, "the loser leaves the winner's lock");
    b.until(f.at(5 * MIN));
    b.end();
    assert.equal(fs.existsSync(lock), false);
  });

  test("a lock file deleted under a running serve is re-created at the next beat", () => {
    const f = makeFleet();
    f.addWorker(W);
    f.writeRun(W, running(f));
    const lock = serveLockFileOf(f.eventsFile);
    const h = serveOn(f);
    h.begin();
    const token = JSON.parse(fs.readFileSync(lock, "utf8")).token;
    fs.rmSync(lock);
    h.until(f.at(20 * SEC));
    assert.equal(h.logs(/re-created/).length, 1);
    assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).token, token);
    h.end();
  });
});

// ------------------------------------------------------------------------------------------------ one-shot

describe("one-shot calls while a serve owns the ledger", () => {
  test("a one-shot waiter, with or without --peek, only looks; the serve still sends the wake; with no serve it records again", async () => {
    const f = makeFleet();
    f.addWorker(W);
    f.writeRun(W, { state: "idle", runSeq: 1, lastEventAt: f.at(-MIN) });
    f.writeReport(W, "STATUS: DONE\nxong\n", f.at(-MIN));
    const h = serveOn(f);
    h.begin();
    const before = fs.readFileSync(f.eventsFile, "utf8");
    for (const peek of [false, true]) {
      const r = await watchFleet(f.opts({ serve: false, once: true, peek }));
      assert.equal(r.code, 0);
      assert.deepEqual(r.events.map((e) => e.key), [`report:${W}:STATUS: DONE`], `peek=${peek}`);
      if (peek) assert.equal(r.note, undefined);
      else assert.match(r.note, new RegExp(`^peek only: --serve pid ${process.pid} owns ${esc(f.eventsFile)}; it reports these events$`));
    }
    assert.equal(fs.readFileSync(f.eventsFile, "utf8"), before, "the one-shot calls wrote nothing");
    h.until(f.at(2 * MIN));
    assert.equal(h.wakes().length, 1);
    assert.match(h.wakes()[0], /:: report:DONE terminal-11 /);
    h.end();
    f.writeReport(W, "STATUS: FAILED\nlỗi build\n", f.at(3 * MIN));
    const r = await watchFleet(f.opts({ serve: false, once: true }));
    assert.equal(r.note, undefined);
    assert.ok(f.ledger().keys.includes(`report:${W}:STATUS: FAILED`), "with no serve running the one-shot records its events");
  });
});

// ------------------------------------------------------------------------------------------------ restart

describe("restart: the ledger keeps a wake from repeating", () => {
  test("a restarted serve repeats no wake and writes no key twice; an event still waiting in the old window goes out", () => {
    const f = makeFleet();
    f.addWorker("terminal-11");
    f.addWorker("terminal-12");
    f.writeRun("terminal-11", { state: "waiting_user", runSeq: 1, lastEventAt: f.at(-10 * SEC) });
    f.writeTranscript("terminal-11", [askEntry("c1", "Chọn A hay B?", f.at(-10 * SEC))]);
    f.writeRun("terminal-12", running(f));
    const a = serveOn(f);
    a.begin();
    a.until(f.at(90 * SEC));
    f.writeReport("terminal-12", "STATUS: DONE\nxong\n", f.at(90 * SEC));
    f.writeRun("terminal-12", { state: "idle", runSeq: 1, lastEventAt: f.at(90 * SEC) });
    a.until(f.at(2 * MIN)); // the report waits in its window until 2:35; this serve is stopped first
    a.end();
    assert.equal(a.wakes().length, 1);
    assert.match(a.wakes()[0], /:: needs-input terminal-11 /);

    const b = serveOn(f);
    b.t = f.at(2 * MIN + 10 * SEC);
    b.begin();
    b.until(f.at(15 * MIN), 10 * SEC);
    assert.deepEqual(b.logs(/new-worker/), [], "the ledger already knows both workers");
    assert.equal(b.wakes().length, 1, b.wakes().join("\n"));
    assert.ok(b.wakes()[0].startsWith(`FLEET! 1 event ${iso(f.at(3 * MIN + 10 * SEC))} :: report:DONE terminal-12 `), b.wakes()[0]);
    b.until(f.at(17 * MIN), 10 * SEC);
    // The ask was last told at 1:00 (the ledger says so), so the restarted serve repeats it at 16:00, not at once.
    assert.match(b.wakes()[1], new RegExp(`^FLEET! unresolved 2 ${esc(iso(f.at(16 * MIN)))} :: \\[needs-input terminal-11, open:idle terminal-12\\] :: needs-input terminal-11 .* \\| open:idle terminal-12 `));
    b.end();
    assertOnce(f);
  });
});

// ------------------------------------------------------------------------------------------------ damage

describe("damaged input never stops the loop", () => {
  test("a corrupt run file is logged once while another worker's wake goes out; still unparseable after 2 min it is a dead OMP", () => {
    const f = makeFleet();
    f.addWorker("terminal-11");
    f.addWorker("terminal-12");
    fs.writeFileSync(f.runFile("terminal-11"), '{"schema":1,"state":"runn');
    touch(f.runFile("terminal-11"), f.t0);
    f.writeRun("terminal-12", { state: "waiting_user", runSeq: 1, lastEventAt: f.at(-10 * SEC) });
    f.writeTranscript("terminal-12", [askEntry("c1", "Tiếp tục?", f.at(-10 * SEC))]);
    const h = serveOn(f);
    h.begin();
    h.until(f.at(4 * MIN), 10 * SEC);
    const unreadable = h.logs(/run file unreadable/);
    assert.equal(unreadable.length, 1, unreadable.join("\n"));
    assert.match(unreadable[0], /:: terminal-11 "w11": run file unreadable \(.+\): judged again on the next scan$/);
    const wakes = h.wakes();
    assert.equal(wakes.length, 2, wakes.join("\n"));
    assert.match(wakes[0], new RegExp(`^FLEET! 1 event ${esc(iso(f.at(MIN)))} :: needs-input terminal-12 `));
    assert.match(wakes[1], new RegExp(`^FLEET! 1 event ${esc(iso(f.at(190 * SEC)))} :: worker-dead terminal-11 "w11" \\(run file unreadable \\(.+\\) and not rewritten for 2 min: the OMP stopped heartbeating\\)`));
    h.end();
    assertOnce(f);
  });

  test("a transcript whose last line was cut mid-write still yields the open question; no transcript at all still wakes", () => {
    const f = makeFleet();
    f.addWorker("terminal-11");
    f.addWorker("terminal-12");
    for (const id of ["terminal-11", "terminal-12"]) f.writeRun(id, { state: "waiting_user", runSeq: 1, lastEventAt: f.at(-10 * SEC) });
    const file = f.transcriptOf("terminal-11");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const cut = JSON.stringify(askEntry("c2", "Câu hỏi bị cắt", f.at(-5 * SEC))).slice(0, 120);
    fs.writeFileSync(file, `${JSON.stringify(askEntry("c1", "Câu hỏi đầy đủ?", f.at(-10 * SEC)))}\n${cut}`);
    const h = serveOn(f);
    h.begin();
    h.until(f.at(2 * MIN));
    const wakes = h.wakes();
    assert.equal(wakes.length, 1, wakes.join("\n"));
    assert.match(wakes[0], /:: needs-input terminal-11 "w11" .*\(ask: "Câu hỏi đầy đủ\?"\)/);
    assert.match(wakes[0], /\| needs-input terminal-12 "w12" .*\(an ask dialog is open \(its question is not readable from the transcript\)\)/);
    h.end();
  });

  test("an unreadable registry at the first scan is one FLEET! watcher-error line and exit 2; so is a terminal that is no Leader", () => {
    const f = makeFleet();
    fs.writeFileSync(path.join(f.configDir, "leader-terminals.json"), "{broken");
    const h = serveOn(f);
    assert.equal(h.serve.start(), 0);
    assert.deepEqual(h.serve.tick(), { exit: 2 });
    assert.deepEqual(h.lines, [`FLEET! watcher-error ${iso(f.t0)} :: cannot read the Leader registry ${path.join(f.configDir, "leader-terminals.json")} -> fix it and start the service again`]);
    h.serve.stop();
    assert.equal(fs.existsSync(serveLockFileOf(f.eventsFile)), false);

    const g = makeFleet();
    const n = serveOn(g, { leader: "terminal-9" });
    assert.equal(n.serve.start(), 0);
    assert.deepEqual(n.serve.tick(), { exit: 2 });
    assert.match(n.lines[0], /^FLEET! watcher-error \S+ :: terminal-9 is not a marked Leader terminal and drives no worker /);
    n.serve.stop();
  });

  test("a registry that breaks mid-serve is logged once, shown on FLEET-ALIVE, repeated as watcher-error in the digest, and recovers", () => {
    const f = makeFleet();
    f.addWorker(W);
    f.writeRun(W, running(f));
    const h = serveOn(f);
    h.begin();
    h.until(f.at(30 * SEC), 30 * SEC);
    fs.writeFileSync(path.join(f.configDir, "leader-terminals.json"), '{"schema":1,"leaders":[');
    h.until(f.at(16 * MIN + 30 * SEC), 30 * SEC);
    f.writeRegistry();
    h.until(f.at(35 * MIN), 30 * SEC);
    assert.equal(h.logs(/scan failed: cannot read the Leader registry .* \(keeps looping\)$/).length, 1);
    const alive = h.lines.find((l) => l.startsWith(`FLEET-ALIVE ${iso(f.at(10 * MIN))} workers=1 unresolved=0 pending=0 scan-error="cannot read the Leader registry `));
    assert.ok(alive, h.lines.join("\n"));
    assert.ok(JSON.parse(alive.slice(alive.indexOf("scan-error=") + "scan-error=".length)).length <= 120, "the error is clipped to keep the heartbeat one short line");
    assert.deepEqual(h.wakes(), [
      `FLEET! unresolved 1 ${iso(f.at(16 * MIN))} :: watcher-error (scan failing for 15 min: cannot read the Leader registry ${path.join(f.configDir, "leader-terminals.json")}) -> check the fleet service output and the Leader registry`,
    ]);
    assert.deepEqual(h.logs(/scan works again/), [`FLEET-LOG ${iso(f.at(17 * MIN))} :: scan works again after 960 s`]);
    h.end();
  });

  test("a ledger whose last line a crashed writer cut: the cut line is skipped and new records start on their own line", () => {
    const f = makeFleet();
    f.addWorker(W);
    const inc = f.incarnation(W);
    f.writeRun(W, { state: "idle", runSeq: 1, lastEventAt: f.at(-MIN) });
    f.writeReport(W, "STATUS: DONE\nxong\n", f.at(-MIN));
    fs.mkdirSync(path.dirname(f.eventsFile), { recursive: true });
    fs.writeFileSync(f.eventsFile, `${JSON.stringify({ at: f.at(-5 * MIN), key: `new:${inc}`, kind: "new-worker", terminal: W, incarnation: inc })}\n{"at":${f.at(-MIN)},"key":"report:${W}:STATUS: DO`);
    const h = serveOn(f);
    h.begin();
    h.until(f.at(2 * MIN));
    assert.deepEqual(h.logs(/new-worker/), [], "the complete first line was read");
    assert.equal(h.wakes().length, 1);
    assert.match(h.wakes()[0], /:: report:DONE terminal-11 /);
    const { records, bad } = f.ledger();
    assert.equal(bad.length, 1);
    assert.ok(bad[0].startsWith('{"at":'), bad[0]);
    assert.deepEqual(
      records.map((r) => r.key),
      [`new:${inc}`, `idle:${W}:1`, `report:${W}:STATUS: DONE`],
    );
    assert.ok(records.slice(1).every((r) => r.by === "serve"));
    h.end();
  });
});

// ------------------------------------------------------------------------------------------------ stall

describe("stall rule: a logged suspect first, a worker-stale wake only after a second look", () => {
  const S = "terminal-1438";
  const STALL = { staleMin: 15, staleConfirmMin: 10 };
  function silentFleet() {
    const f = makeFleet();
    f.addWorker(S, "Chạy e2e checkout");
    f.writeRun(S, running(f, { lastEventAt: f.t0, lastTool: "bash" }));
    return f;
  }

  test("a 30-min run that keeps writing its transcript, then only a subagent transcript, is never suspect", () => {
    const f = silentFleet();
    f.writeTranscript(S, [{ type: "message" }], f.t0);
    const sub = path.join(f.transcriptOf(S).slice(0, -".jsonl".length), "agent-1", "task.jsonl");
    const h = serveOn(f, STALL);
    h.begin();
    for (let m = 5; m <= 30; m += 5) {
      h.until(f.at(m * MIN), 30 * SEC);
      if (m < 15) touch(f.transcriptOf(S), h.t);
      else {
        fs.mkdirSync(path.dirname(sub), { recursive: true });
        fs.writeFileSync(sub, "{}\n");
        touch(sub, h.t);
      }
    }
    h.until(f.at(34 * MIN), 30 * SEC);
    assert.deepEqual(h.logs(/suspect|:: alive /), []);
    assert.deepEqual(h.wakes(), []);
    h.end();
  });

  test("15 min of silence is only a logged suspect; the same signature 10 min later is ONE worker-stale wake", () => {
    const f = silentFleet();
    const h = serveOn(f, STALL, { cpuOf: () => new Map([[777, 4.2]]) });
    h.begin();
    h.until(f.at(15 * MIN), 30 * SEC);
    assert.deepEqual(h.logs(/suspect/), [], "exactly --stale-min is not past it");
    h.until(f.at(25 * MIN), 30 * SEC);
    assert.deepEqual(h.logs(/suspect/), [`FLEET-LOG ${iso(f.at(15 * MIN + 30 * SEC))} :: suspect ${S} "Chạy e2e checkout": no run-file event and no transcript write for 16 min; second look in 10 min`]);
    assert.deepEqual(h.wakes(), [], "a suspect is never a wake");
    h.until(f.at(41 * MIN), 30 * SEC);
    assert.deepEqual(h.wakes(), [
      `FLEET! 1 event ${iso(f.at(26 * MIN + 30 * SEC))} :: worker-stale ${S} "Chạy e2e checkout" report=${f.reportOf(S)} (no run-file event and no transcript write for 26 min; a second look 10 min later saw the same signature, 0.0 s child CPU, no declared file or report changed) -> node scripts/leader/worker-status.mjs --terminal ${S}; if it is stuck, close it and dispatch the round to a fresh worker`,
    ]);
    h.until(f.at(42 * MIN), 30 * SEC);
    assert.equal(h.wakes().length, 2);
    assert.match(h.wakes()[1], new RegExp(`^FLEET! unresolved 1 ${esc(iso(f.at(41 * MIN + 30 * SEC)))} :: worker-stale ${S} `));
    const keys = f.ledger().keys;
    assert.ok(keys.includes(`stale:${S}:1:${f.t0}:`), keys.join("\n"));
    assert.ok(keys.includes(`stale:${S}:1`), "the one-shot key is recorded too, so a peek does not report the same silence");
    h.end();
    assertOnce(f);
  });

  test("child processes still burning CPU keep a silent worker alive: logged at each look, never a wake", () => {
    const f = silentFleet();
    let h = null;
    h = serveOn(f, STALL, { cpuOf: () => new Map([[777, (h.t - f.t0) / 10_000]]) });
    h.begin();
    h.until(f.at(40 * MIN), 30 * SEC);
    assert.equal(h.logs(/suspect/).length, 1);
    assert.deepEqual(h.logs(/:: alive /), [
      `FLEET-LOG ${iso(f.at(25 * MIN + 30 * SEC))} :: alive ${S} "Chạy e2e checkout": silent 26 min but its child processes used 60.0 s CPU; next look in 10 min`,
      `FLEET-LOG ${iso(f.at(35 * MIN + 30 * SEC))} :: alive ${S} "Chạy e2e checkout": silent 36 min but its child processes used 60.0 s CPU; next look in 10 min`,
    ]);
    assert.deepEqual(h.wakes(), []);
    h.end();
  });

  test("a declared file of the job that grows keeps the worker alive; once it stops growing the next look wakes", () => {
    const f = silentFleet();
    const log = `${f.work}/e2e-run.log`;
    fs.writeFileSync(log, "start\n");
    const job = f.writeJob("job-1438", { terminal: S, files: [log, `${f.work}/src/**/*.ts`] });
    const h = serveOn(f, STALL);
    h.begin();
    h.until(f.at(20 * MIN), 30 * SEC);
    fs.appendFileSync(log, "suite 2 passed\n");
    h.until(f.at(37 * MIN), 30 * SEC);
    assert.deepEqual(h.logs(/:: alive /), [`FLEET-LOG ${iso(f.at(25 * MIN + 30 * SEC))} :: alive ${S} "Chạy e2e checkout": silent 26 min but ${log} changed; next look in 10 min`]);
    assert.equal(h.logs(/child-process CPU cannot be read here: the stall rule relies on declared-file changes only$/).length, 1);
    assert.deepEqual(h.wakes(), [
      `FLEET! 1 event ${iso(f.at(36 * MIN + 30 * SEC))} :: worker-stale ${S} "Chạy e2e checkout" job=${job} report=${f.reportOf(S)} (no run-file event and no transcript write for 36 min; a second look 10 min later saw the same signature, child CPU unknown, no declared file or report changed) -> node scripts/leader/worker-status.mjs --terminal ${S}; if it is stuck, close it and dispatch the round to a fresh worker`,
    ]);
    h.end();
  });

  test("a run-file event after the suspect clears it (logged), with no wake", () => {
    const f = silentFleet();
    const h = serveOn(f, STALL);
    h.begin();
    h.until(f.at(16 * MIN), 30 * SEC);
    assert.equal(h.logs(/suspect/).length, 1);
    f.writeRun(S, running(f, { lastEventAt: f.at(16 * MIN) }));
    h.until(f.at(30 * MIN), 30 * SEC);
    assert.deepEqual(h.logs(/moved again/), [`FLEET-LOG ${iso(f.at(16 * MIN + 30 * SEC))} :: ${S} moved again: suspect cleared`]);
    assert.deepEqual(h.wakes(), []);
    h.end();
  });
});

// ------------------------------------------------------------------------------------------------ 1437

describe("terminal-1437 replay: a report that says NEEDS_INPUT", () => {
  const R = "terminal-1437";
  const ASKED = "Cần owner duyệt: ghi đè sheet cũ hay tạo tab mới?";

  test("written while the serve runs: one wake within one coalesce window, a reminder every 15 min, then DONE replaces it", () => {
    const f = makeFleet();
    f.addWorker(R, "Sửa form liên hệ", f.t0 - 30 * MIN);
    const job = f.writeJob("261129-1437-contact", { terminal: R, reportPath: f.reportOf(R) });
    f.writeRun(R, running(f));
    const h = serveOn(f);
    h.begin();
    h.until(f.at(5 * MIN), 2 * SEC);
    assert.deepEqual(h.wakes(), []);
    f.writeReport(R, `STATUS: NEEDS_INPUT\n${ASKED}\n`, f.at(5 * MIN));
    f.writeRun(R, { state: "idle", runSeq: 1, lastEventAt: f.at(5 * MIN) });
    h.until(f.at(6 * MIN + 2 * SEC), 2 * SEC);
    assert.deepEqual(h.wakes(), [
      `FLEET! 1 event ${iso(f.at(6 * MIN + 2 * SEC))} :: report:NEEDS_INPUT ${R} "Sửa form liên hệ" job=${job} report=${f.reportOf(R)} (STATUS: NEEDS_INPUT :: ${ASKED}) -> node scripts/leader/leader-job.mjs answer --job ${job} --text "<answer>"`,
    ]);
    assert.ok(wakeAt(h.wakes()[0]) - f.at(5 * MIN) <= 62 * SEC, "inside one coalesce window (+ one tick)");
    assert.match(h.logs(/worker-idle/)[0], new RegExp(`:: worker-idle ${R} run 1 ended after its STATUS report$`));
    h.until(f.at(31 * MIN), 10 * SEC);
    assert.equal(h.wakes().length, 2, "reminded at 21:02 instead of sitting unnoticed");
    assert.match(h.wakes()[1], new RegExp(`^FLEET! unresolved 1 ${esc(iso(f.at(21 * MIN + 2 * SEC)))} :: report:NEEDS_INPUT ${R} .*\\(STATUS: NEEDS_INPUT\\) -> node scripts/leader/leader-job.mjs answer`));
    f.writeRun(R, { state: "running", runSeq: 2, runStartedAt: f.at(31 * MIN), lastEventAt: f.at(31 * MIN) });
    h.until(f.at(33 * MIN), 10 * SEC);
    f.writeReport(R, "STATUS: DONE\nĐã tạo tab mới.\n", f.at(33 * MIN));
    f.writeRun(R, { state: "idle", runSeq: 2, runStartedAt: f.at(31 * MIN), lastEventAt: f.at(33 * MIN) });
    h.until(f.at(50 * MIN), 10 * SEC);
    const wakes = h.wakes();
    assert.equal(wakes.length, 4, wakes.join("\n"));
    assert.match(wakes[2], new RegExp(`^FLEET! 1 event ${esc(iso(f.at(34 * MIN + 10 * SEC)))} :: report:DONE ${R} `));
    assert.match(wakes[3], new RegExp(`^FLEET! unresolved 1 ${esc(iso(f.at(49 * MIN + 10 * SEC)))} :: open:idle ${R} `));
    assert.ok(!wakes[3].includes("NEEDS_INPUT"), "the answered question is not repeated");
    h.end();
    assertOnce(f);
  });

  test("already sitting there when the serve starts (the 25-min miss): the wake goes out one window after start", () => {
    const f = makeFleet();
    f.addWorker(R, "Sửa form liên hệ", f.t0 - 60 * MIN);
    f.writeRun(R, { state: "idle", runSeq: 1, lastEventAt: f.at(-25 * MIN) });
    f.writeReport(R, `STATUS: NEEDS_INPUT\n${ASKED}\n`, f.at(-25 * MIN));
    const h = serveOn(f);
    h.begin();
    h.until(f.at(2 * MIN), 2 * SEC);
    assert.equal(h.wakes().length, 1);
    assert.ok(h.wakes()[0].startsWith(`FLEET! 1 event ${iso(f.at(MIN))} :: report:NEEDS_INPUT ${R} "Sửa form liên hệ" report=${f.reportOf(R)} (STATUS: NEEDS_INPUT :: ${ASKED}) -> read the report and answer the worker`), h.wakes()[0]);
    h.end();
  });
});

// ------------------------------------------------------------------------------------------------ overlap

describe("overlap: two open jobs touching one file", () => {
  test("ONE wake per new pair, repeated in the digest while both jobs are open, gone once one closes", () => {
    const f = makeFleet();
    for (const id of ["terminal-11", "terminal-12", "terminal-13"]) {
      f.addWorker(id);
      f.writeRun(id, running(f));
    }
    const shared = `${f.work}/src/shared.ts`;
    const aOnly = `${f.work}/src/a.ts`;
    f.writeJob("job-a", { terminal: "terminal-11", files: [shared, aOnly] });
    f.writeJob("job-b", { terminal: "terminal-12", files: [shared] });
    const h = serveOn(f);
    h.begin();
    h.until(f.at(16 * MIN), 10 * SEC);
    f.writeJob("job-c", { terminal: "terminal-13", files: [aOnly] });
    h.until(f.at(20 * MIN), 10 * SEC);
    f.writeJob("job-b", { terminal: "terminal-12", files: [shared], state: "closed" });
    h.until(f.at(35 * MIN), 10 * SEC);
    f.writeJob("job-c", { terminal: "terminal-13", files: [aOnly], state: "verified" });
    h.until(f.at(60 * MIN), 10 * SEC);
    const wakes = h.wakes();
    assert.equal(wakes.length, 4, wakes.join("\n"));
    const ab = `overlap (jobs job-a + job-b (workers terminal-11, terminal-12) share ${shared.toLowerCase()}) -> node scripts/leader/leader-job.mjs overlap --leader ${LEADER}; let one job finish the shared file first`;
    assert.equal(wakes[0], `FLEET! 1 event ${iso(f.at(MIN))} :: ${ab}`);
    assert.equal(wakes[1], `FLEET! unresolved 1 ${iso(f.at(16 * MIN))} :: ${ab}`);
    assert.match(wakes[2], new RegExp(`^FLEET! 1 event \\S+ :: overlap \\(jobs job-a \\+ job-c \\(workers terminal-11, terminal-13\\) share ${esc(aOnly.toLowerCase())}\\) -> `));
    assert.match(wakes[3], /^FLEET! unresolved 1 \S+ :: overlap \(jobs job-a \+ job-c /);
    assert.ok(!wakes[3].includes("job-b"), "the closed job's pair is resolved");
    assert.equal(wakeAt(wakes[3]) - wakeAt(wakes[2]), 15 * MIN);
    const keys = f.ledger().keys;
    assert.ok(keys.includes("overlap:job-a+job-b") && keys.includes("overlap:job-a+job-c"), keys.join("\n"));
    h.end();
    assertOnce(f);
  });

  test("an overlap only the transcripts show (two workers wrote one file, nothing declared) wakes too", () => {
    const f = makeFleet();
    const shared = `${f.work}/sections/cart.liquid`;
    for (const id of ["terminal-11", "terminal-12"]) {
      f.addWorker(id);
      f.writeRun(id, running(f));
      f.writeTranscript(id, [editEntry(shared, f.at(-MIN))]);
    }
    f.writeJob("job-a", { terminal: "terminal-11", dispatchedAt: f.at(-5 * MIN) });
    f.writeJob("job-b", { terminal: "terminal-12", dispatchedAt: f.at(-5 * MIN) });
    const h = serveOn(f);
    h.begin();
    h.until(f.at(3 * MIN));
    assert.deepEqual(h.wakes(), [
      `FLEET! 1 event ${iso(f.at(MIN))} :: overlap (jobs job-a + job-b (workers terminal-11, terminal-12) share ${shared.toLowerCase()}) -> node scripts/leader/leader-job.mjs overlap --leader ${LEADER}; let one job finish the shared file first`,
    ]);
    h.end();
  });
});

// ------------------------------------------------------------------------------------------------ loop + CLI

describe("serveFleet and the CLI", () => {
  test("serveFleet loops on the real clock, sends the wake, stops at --timeout-min and frees the lock", async () => {
    const f = makeFleet();
    f.addWorker(W);
    f.writeRun(W, { state: "waiting_user", runSeq: 1, lastEventAt: Date.now() - 10 * SEC });
    f.writeTranscript(W, [askEntry("c1", "Đăng bài lúc mấy giờ?", Date.now() - 10 * SEC)]);
    const lines = [];
    const code = await serveFleet(f.opts({ timeoutMin: 0.05, coalesceSec: 1 }), { out: (l) => lines.push(l), isAlive: (pid) => pid === process.pid });
    assert.equal(code, 0, lines.join("\n"));
    assert.match(lines[0], /^FLEET-START /);
    assert.ok(lines.some((l) => /^FLEET! 1 event \S+ :: needs-input terminal-11 "w11" .*Đăng bài lúc mấy giờ\?/.test(l)), lines.join("\n"));
    assert.match(lines.at(-1), /^FLEET-STOP \S+ :: --timeout-min 0\.05 reached$/);
    for (const l of lines) assert.match(l, LINE);
    assert.equal(fs.existsSync(serveLockFileOf(f.eventsFile)), false);
  });

  test("an error thrown inside the loop prints ONE FLEET! watcher-error line, exits 1 and frees the lock", async () => {
    const f = makeFleet();
    f.addWorker(W);
    f.writeRun(W, running(f));
    let calls = 0;
    const lines = [];
    const now = () => {
      if (++calls >= 3) throw new Error("clock broke");
      return Date.now();
    };
    const code = await serveFleet(f.opts({ pollMs: 20 }), { out: (l) => lines.push(l), now, isAlive: (pid) => pid === process.pid });
    assert.equal(code, 1);
    assert.match(lines[0], /^FLEET-START /);
    assert.equal(lines.filter((l) => l.startsWith("FLEET! ")).length, 1);
    assert.match(lines.at(-1), /^FLEET! watcher-error \S+ :: Error: clock broke .*-> the fleet service stopped: start it again$/);
    assert.equal(fs.existsSync(serveLockFileOf(f.eventsFile)), false);
  });

  const cli = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 60_000 });
  const dirArgs = (f) => ["--leader", LEADER, "--config-dir", f.configDir, "--runs-dir", f.runsDir, "--sessions-dir", f.sessionsDir, "--events-file", f.eventsFile, "--jobs-root", f.jobsRoot];
  function doneFleet() {
    const f = makeFleet();
    f.addWorker(W);
    f.writeRun(W, { state: "idle", runSeq: 1, lastEventAt: f.at(-MIN), pid: process.pid });
    f.writeReport(W, "STATUS: DONE\nxong\n", f.at(-MIN));
    return f;
  }

  test("the CLI runs as the service would: FLEET-START first, the wake, FLEET-STOP last, exit 0, lock freed", () => {
    const f = doneFleet();
    const r = cli(SCRIPT, ["--serve", ...dirArgs(f), "--timeout-min", "0.05", "--coalesce-sec", "1", "--poll-ms", "100"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const lines = r.stdout.trimEnd().split(/\r?\n/);
    assert.match(lines[0], /^FLEET-START \S+ leader=terminal-1 pid=\d+ workers=1 /);
    assert.ok(lines.some((l) => /^FLEET! 1 event \S+ :: report:DONE terminal-11 "w11" /.test(l)), r.stdout);
    assert.match(lines.at(-1), /^FLEET-STOP \S+ :: --timeout-min 0\.05 reached$/);
    for (const l of lines) assert.match(l, LINE);
    assert.equal(r.stderr, "");
    assert.equal(fs.existsSync(serveLockFileOf(f.eventsFile)), false);
    assert.ok(f.ledger().keys.includes(`report:${W}:STATUS: DONE`));
  });

  test("a second --serve on the same ledger exits 6 with FLEET-REFUSED; --serve --peek is a usage error (exit 2)", () => {
    const f = doneFleet();
    const lock = serveLockFileOf(f.eventsFile);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "parent", startedAt: Date.now(), beatAt: Date.now() }));
    const r = cli(SCRIPT, ["--serve", ...dirArgs(f), "--timeout-min", "0.05"]);
    assert.equal(r.status, 6, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`^FLEET-REFUSED \\S+ :: another --serve owns ${esc(f.eventsFile)} \\(pid ${process.pid}, `));
    assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).token, "parent");
    assert.equal(fs.existsSync(f.eventsFile), false, "a refused serve writes no ledger");
    const u = cli(SCRIPT, ["--serve", "--peek", ...dirArgs(f)]);
    assert.equal(u.status, 2);
    assert.match(u.stderr, /--serve runs alone: drop --peek/);
  });

  test("wait-workers.mjs --mine --serve (the command the Leader types) is the same service", () => {
    const f = doneFleet();
    const r = cli(WAIT_WORKERS, ["--mine", "--serve", ...dirArgs(f), "--timeout-min", "0.03", "--coalesce-sec", "1"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^FLEET-START /);
    assert.match(r.stdout.trimEnd().split(/\r?\n/).at(-1), /^FLEET-STOP /);
  });
});

// ------------------------------------------------------------------------------------------------ table

describe("--table --watch", () => {
  test("redraws the read-only table every --interval-sec and names the serve that owns the ledger", async () => {
    const f = makeFleet();
    f.addWorker(W);
    f.writeRun(W, { state: "idle", runSeq: 1, lastEventAt: f.at(-MIN) });
    f.writeReport(W, "STATUS: DONE\nxong\n", f.at(-MIN));
    const tableOpts = f.opts({ serve: false, table: true, watch: true, intervalSec: 0.05, timeoutMin: 0.004 });
    const frames = [];
    assert.equal(await watchTable(tableOpts, { write: (s) => frames.push(s), clear: true }), 0);
    assert.ok(frames.length >= 2, `${frames.length} frame(s)`);
    for (const fr of frames) {
      assert.ok(fr.startsWith("\x1b[2J\x1b[H"), "each frame clears the screen first");
      assert.match(fr, /Leader terminal-1: 1 worker đang mở, 3 sự kiện mới/);
      assert.match(fr, /terminal-11 +idle +1 /);
      assert.match(fr, /refresh 0\.05s {2}no --serve running {2}\(read-only; Ctrl\+C stops\)\n$/);
    }
    assert.equal(fs.existsSync(f.eventsFile), false, "the table writes no ledger");
    const h = serveOn(f);
    h.begin();
    const more = [];
    await watchTable(tableOpts, { write: (s) => more.push(s), clear: false });
    assert.match(more[0], new RegExp(`--serve pid ${process.pid} owns the ledger`));
    h.end();
  });
});

// ------------------------------------------------------------------------------------------------ args

describe("parseArgs for --serve and --watch", () => {
  test("--serve defaults: coalesce 60 s, digest 15 min, alive 10 min, stale 15 + 10 min, overlap 60 s; a one-shot keeps 90 min", () => {
    const o = parseArgs(["--serve", "--leader", "terminal-1400"], { ANTIFAN_DATA_ROOT: "D:/data" });
    assert.equal(o.serve, true);
    assert.deepEqual([o.coalesceSec, o.realertMin, o.aliveMin, o.staleMin, o.staleConfirmMin, o.overlapSec], [60, 15, 10, 15, 10, 60]);
    assert.equal(o.eventsFile, path.join("D:/data", "leader", "terminal-1400-events.jsonl"));
    assert.equal(o.jobsRoot, "E:/Work/scratch/leader");
    assert.equal(parseArgs(["--serve", "--leader", "terminal-1400"], { LEADER_JOBS_ROOT: "D:/jobs" }).jobsRoot, "D:/jobs");
    assert.equal(parseArgs(["--leader", "terminal-1400"], {}).staleMin, 90);
    const m = parseArgs(["--mine", "--serve", "--leader", "terminal-1400", "--stale-min", "20", "--coalesce-sec", "10", "--realert-min", "5", "--alive-min", "1", "--stale-confirm-min", "3", "--overlap-sec", "30", "--jobs-root", "D:/j"], {});
    assert.deepEqual([m.staleMin, m.coalesceSec, m.realertMin, m.aliveMin, m.staleConfirmMin, m.overlapSec, m.jobsRoot], [20, 10, 5, 1, 3, 30, "D:/j"]);
  });

  test("--serve runs alone; --watch is a table and refuses --once; every interval must be > 0", () => {
    for (const flag of ["--peek", "--once", "--table", "--watch"]) {
      assert.throws(() => parseArgs(["--serve", flag, "--leader", "terminal-1"], {}), new RegExp(`--serve runs alone: drop ${flag}`));
    }
    const w = parseArgs(["--watch", "--leader", "terminal-1", "--interval-sec", "2"], {});
    assert.equal(w.table, true);
    assert.equal(w.intervalSec, 2);
    assert.throws(() => parseArgs(["--watch", "--once", "--leader", "terminal-1"], {}), /--watch redraws until stopped: drop --once/);
    for (const flag of ["--coalesce-sec", "--realert-min", "--alive-min", "--stale-confirm-min", "--overlap-sec", "--interval-sec"]) {
      assert.throws(() => parseArgs(["--serve", "--leader", "terminal-1", flag, "0"], {}), new RegExp(`${flag} must be > 0`));
    }
  });
});
