// leader-agy-stopped.test.mjs - an Agy worker that stopped (API error, parked at its input box, pane restored after an
// app restart) must be seen by `leader-job wait` and worker-status instead of passing for "running" until --stall-min.
// The two fixtures are real pane tails (terminal.wait outputTail) with names and hosts replaced.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { detectAgyStopped } from "../../scripts/leader/agy-dialog.mjs";
import { status } from "../../scripts/leader/worker-status.mjs";
import { CLI, cleanup, initJob, world, writeReport } from "./leader-job-cli-helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, "..", "fixtures", "leader-agy");
const API_ERROR_TAIL = fs.readFileSync(path.join(FIXTURES, "api-error.tail.txt"), "utf8");
const RUNNING_TAIL = fs.readFileSync(path.join(FIXTURES, "running.tail.txt"), "utf8");
const SPINNER = "\r\x1b[3A⣯  \x1b[90mWorking\x1b[94m...\x1b[m\n\n\n";
const SEPARATOR = "\r\n── phiên trước ──\r\n";
// The real error tail with the error lines replaced by an ordinary answer: agy ended its turn at the input box.
const IDLE_TAIL = API_ERROR_TAIL.replace(/\x1b\[31m⚠[^\r]*\r\n\x1b\[90mError ID:[^\r]*/, "\x1b[32m●\x1b[m Xong phần sửa.");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stopped-test-"));

after(() => {
  cleanup();
  fs.rmSync(TEMP, { recursive: true, force: true });
});

describe("detectAgyStopped on real pane tails", () => {
  test("an INVALID_ARGUMENT (code 400) error after the last spinner is api_error, with the Error ID line", () => {
    const stop = detectAgyStopped(API_ERROR_TAIL);
    assert.equal(stop?.kind, "api_error");
    assert.match(stop.line, /^⚠ INVALID_ARGUMENT \(code 400\): Unable to process input/);
    assert.match(stop.line, /Error ID: [0-9a-f-]+/);
  });

  test("a working pane is not stopped, nor is an old error followed by a new spinner", () => {
    assert.equal(detectAgyStopped(RUNNING_TAIL), null);
    assert.equal(detectAgyStopped(API_ERROR_TAIL + SPINNER), null);
  });

  test("the input box after the last activity with no background task is idle; a background task keeps it working", () => {
    assert.notEqual(IDLE_TAIL, API_ERROR_TAIL);
    assert.equal(detectAgyStopped(IDLE_TAIL)?.kind, "idle");
    assert.equal(detectAgyStopped(IDLE_TAIL.replaceAll("· high", "· high · 2 task(s)")), null);
  });

  test("a pane restored after an app restart is restored unless agy printed again after the separator", () => {
    assert.equal(detectAgyStopped(`${RUNNING_TAIL}${SEPARATOR}PS E:\\Work> `)?.kind, "restored");
    assert.equal(detectAgyStopped(`${RUNNING_TAIL}${SEPARATOR}${RUNNING_TAIL}`), null);
  });

  test("ordinary shell or tool output is not read as stopped", () => {
    assert.equal(detectAgyStopped("PS E:\\Work\\apps\\AntiFan> "), null);
    assert.equal(detectAgyStopped(""), null);
  });
});

describe("worker-status of an Agy worker", () => {
  const configDir = fs.mkdtempSync(path.join(TEMP, "cfg-"));
  const runsDir = fs.mkdtempSync(path.join(TEMP, "runs-"));
  fs.writeFileSync(
    path.join(configDir, "leader-terminals.json"),
    JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers: { "terminal-agy-s": { leaderId: "terminal-1", cli: "agy", assignedAt: Date.now() - 600_000 } } }),
  );
  const of = (paneSnapshot) => status({ terminal: "terminal-agy-s", runsDir, sessionsDir: runsDir, configDir, tools: 5, paneSnapshot }).out;

  test("states follow the pane: api_error, idle, dead (restored), running, unknown without a pane", () => {
    assert.equal(of({ buffer: API_ERROR_TAIL, lastSeq: 7 }).state, "api_error");
    assert.equal(of({ buffer: API_ERROR_TAIL, lastSeq: 7 }).lastSeq, 7);
    assert.equal(of({ buffer: IDLE_TAIL }).state, "idle");
    const dead = of({ buffer: `${RUNNING_TAIL}${SEPARATOR}` });
    assert.equal(dead.state, "dead");
    assert.equal(dead.dead, true);
    assert.equal(of({ buffer: RUNNING_TAIL }).state, "running");
    assert.equal(of(null).state, "unknown");
  });
});

describe("leader-job wait on a stopped Agy worker", () => {
  async function runWait(w, j, { paneProbe, nudgeText }) {
    const saved = {};
    for (const [k, v] of Object.entries(w.env)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    const mod = await import("../../scripts/leader/leader-job.mjs");
    mod.setPaneProbeImpl(paneProbe);
    mod.setNudgeTextImpl(nudgeText);
    mod.setNudgeImpl(async () => assert.fail("no Enter nudge expected"));
    const out = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = (s, ...rest) => (String(s).startsWith('{"cmd"') ? (out.push(String(s)), true) : orig(s, ...rest));
    let code;
    try {
      code = await mod.main(["wait", "--job", j.dir, "--poll-ms", "10", "--dialog-check-sec", "0.03", "--timeout-min", "0.1", "--stall-min", "0"]);
    } finally {
      process.stdout.write = orig;
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return { code, lines: out.join("").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)) };
  }

  function setupAgyJob(slug, workerId) {
    const w = world({ AGY_SETTINGS_PATH: path.join(TEMP, `agy-settings-${slug}.json`) });
    const j = initJob(w, slug);
    fs.writeFileSync(
      path.join(w.config, "leader-terminals.json"),
      JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers: { [workerId]: { leaderId: "terminal-1", title: slug, cli: "agy", assignedAt: Date.now() - 120_000 } } }),
    );
    const promptFile = path.join(w.root, `${slug}-prompt.md`);
    fs.writeFileSync(promptFile, `issue ${j.job().subject.issueId} host Taiz shop s.example\nGhi report vào {{REPORT_PATH}}\n`);
    const d = spawnSync(process.execPath, [CLI, "dispatch", "--job", j.dir, "--worker", workerId, "--prompt", promptFile, "--cli", "agy", "--tier", "deep"], { encoding: "utf8", env: w.env });
    assert.equal(d.status, 0, d.stdout + d.stderr);
    j.patch((job) => {
      job.rounds[0].dispatchedAt = Date.now() - 90_000;
    });
    return { w, j };
  }

  test("an API error is nudged twice with the round's prompt and report paths, then worker-error exits 9", async () => {
    const { w, j } = setupAgyJob("agy-api-error", "terminal-agy-e1");
    const sent = [];
    const res = await runWait(w, j, {
      paneProbe: async () => ({ terminal: "terminal-agy-e1", cwd: null, buffer: API_ERROR_TAIL, lastSeq: 100 }),
      nudgeText: async (terminal, text) => {
        sent.push({ terminal, text });
        return { sent: true };
      },
    });
    const round = j.job().rounds[0];
    assert.equal(res.code, 9);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].terminal, "terminal-agy-e1");
    assert.ok(sent[0].text.startsWith("Lỗi API vừa rồi là tạm thời."));
    assert.ok(sent[0].text.includes(round.promptPath) && sent[0].text.includes(round.reportPath));
    assert.deepEqual(res.lines.filter((l) => l.event === "agy-nudged").map((l) => [l.kind, l.n]), [["api_error", 1], ["api_error", 2]]);
    const err = res.lines.at(-1);
    assert.equal(err.event, "worker-error");
    assert.equal(err.kind, "api_error");
    assert.match(err.line, /INVALID_ARGUMENT \(code 400\)/);
    assert.equal(round.agyNudges, 2);
    assert.equal(round.deadAt, undefined, "the round stays open");
  });

  test("a spinner after the old error means agy took the nudge: no further nudge, and the report settles the round", async () => {
    const { w, j } = setupAgyJob("agy-resumed", "terminal-agy-e2");
    let buffer = API_ERROR_TAIL;
    let probes = 0;
    let nudges = 0;
    const res = await runWait(w, j, {
      paneProbe: async () => {
        if (++probes === 3) writeReport(j, 1);
        return { terminal: "terminal-agy-e2", cwd: null, buffer, lastSeq: 100 + probes };
      },
      nudgeText: async () => {
        nudges++;
        buffer = API_ERROR_TAIL + SPINNER;
        return { sent: true };
      },
    });
    assert.equal(res.code, 0);
    assert.equal(nudges, 1);
    assert.ok(res.lines.some((l) => l.event === "round-settled"));
  });

  test("idle is nudged only after two reads with the same lastSeq; a moving lastSeq is never nudged", async () => {
    const still = setupAgyJob("agy-idle", "terminal-agy-i1");
    const sent = [];
    const resStill = await runWait(still.w, still.j, {
      paneProbe: async () => ({ terminal: "terminal-agy-i1", cwd: null, buffer: IDLE_TAIL, lastSeq: 55 }),
      nudgeText: async (_t, text) => {
        sent.push(text);
        return { sent: true };
      },
    });
    assert.equal(resStill.code, 9);
    assert.ok(sent.length === 2 && sent[0].startsWith("Bạn đã dừng nhưng chưa có report hoàn chỉnh"));
    assert.equal(resStill.lines.at(-1).event, "worker-error");
    assert.equal(resStill.lines.at(-1).kind, "idle");

    const moving = setupAgyJob("agy-idle-moving", "terminal-agy-i2");
    let seq = 0;
    let nudged = 0;
    const resMoving = await runWait(moving.w, moving.j, {
      paneProbe: async () => ({ terminal: "terminal-agy-i2", cwd: null, buffer: IDLE_TAIL, lastSeq: ++seq }),
      nudgeText: async () => {
        nudged++;
        return { sent: true };
      },
    });
    assert.equal(nudged, 0);
    assert.equal(resMoving.code, 3, "only the wait timeout ends it");
  });

  test("a restored pane is worker-dead at once (exit 6) with the reason on the round", async () => {
    const { w, j } = setupAgyJob("agy-restored", "terminal-agy-r1");
    const res = await runWait(w, j, {
      paneProbe: async () => ({ terminal: "terminal-agy-r1", cwd: null, buffer: `${RUNNING_TAIL}${SEPARATOR}PS E:\\Work> `, lastSeq: 9 }),
      nudgeText: async () => assert.fail("a dead pane is not nudged"),
    });
    assert.equal(res.code, 6);
    const ev = res.lines.at(-1);
    assert.equal(ev.event, "worker-dead");
    assert.match(ev.why, /restored after an AntiFan restart/);
    assert.ok(j.job().rounds[0].deadAt);
  });

  test("a nudge that cannot be sent is worker-error at once", async () => {
    const { w, j } = setupAgyJob("agy-unsent", "terminal-agy-u1");
    const res = await runWait(w, j, {
      paneProbe: async () => ({ terminal: "terminal-agy-u1", cwd: null, buffer: API_ERROR_TAIL, lastSeq: 1 }),
      nudgeText: async () => ({ sent: false, skipped: "not run from a marked Leader terminal" }),
    });
    assert.equal(res.code, 9);
    assert.equal(res.lines.at(-1).event, "worker-error");
    assert.equal(res.lines.at(-1).nudge.skipped, "not run from a marked Leader terminal");
  });
});
