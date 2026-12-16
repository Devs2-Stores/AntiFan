// leader-job-wait-any-realtime.test.mjs - Regression tests for Priority 1 (owner 23:17 directive + Hạng 5 + friction #1/#2):
//   1. Real-world repro: 4 settled jobs (23:02:45-23:13:45) + 1 stale job on a reused pane -> wait-any --validate wakes
//      immediately with all 4 ready jobs in 1 JSON (no false stall from reused pane, no empty alsoReady).
//   2. Realtime <1s wakeup on `worker done` (inbox.jsonl + atomic report publish) even with 10s fallback pollMs.
//   3. Realtime <1s wakeup for a job dispatched AFTER wait-any started when `worker done` writes to leader inbox.
//   4. Fresh `dispatch` reusing a pane auto-supersedes older open rounds on that pane (preserving settled ones with valid reports).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { CLI, cleanup, cli, dispatch, initJob, world, writeRun } from "./leader-job-cli-helpers.mjs";
import * as leaderJobMod from "../../scripts/leader/leader-job.mjs";

after(cleanup);

const fwd = (p) => String(p).replace(/\\/g, "/");

function adhocReport(jobObj, round = 1, summary = "Xong phan viec da giao") {
  return (
    "STATUS: DONE\n```json\n" +
    JSON.stringify(
      {
        schema: "leader-report/1",
        status: "DONE",
        job: jobObj.job,
        key: jobObj.slug,
        round,
        summary,
        files: [],
        evidence: ["node --version -> v22.0.0"],
        notChecked: ["khong co"],
      },
      null,
      2,
    ) +
    "\n```\n"
  );
}

function initAdhoc(w, slug, title = `Task ${slug}`) {
  const r = cli(w, ["init", "--kind", "adhoc", "--slug", slug, "--title", title]);
  assert.equal(r.code, 0, r.stderr);
  const dir = r.last.jobDir;
  const patch = (fn) => {
    const file = path.join(dir, "job.json");
    const job = JSON.parse(fs.readFileSync(file, "utf8"));
    fn(job);
    fs.writeFileSync(file, JSON.stringify(job, null, 2));
  };
  return { dir, job: () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")), patch };
}

function writeRegistry(w, workers) {
  fs.writeFileSync(
    path.join(w.config, "leader-terminals.json"),
    JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers }, null, 2),
  );
}

function makeSettledAgyJob(w, { slug, terminal, dispatchedAt, settledAt }) {
  const j = initAdhoc(w, slug);
  const reportPath = fwd(path.join(j.dir, `${slug}.report.md`));
  const promptPath = fwd(path.join(j.dir, `${slug}.prompt.md`));
  fs.writeFileSync(promptPath, `Task for ${slug}\nGhi report vao ${reportPath}\n`);
  j.patch((job) => {
    job.state = "settled";
    job.rounds = [
      {
        n: 1,
        kind: "work",
        mode: "fresh",
        worker: { terminal, cli: "agy", model: "gemini-4-neon-high" },
        preOmpSessionId: null,
        promptPath,
        reportPath,
        dispatchedAt,
        preRunSeq: 0,
        settledAt,
        report: null,
        verification: {},
        sent: true,
        settleRun: { state: "agy-report", cli: "agy", runSeq: null, lastEventAt: settledAt },
      },
    ];
  });
  fs.writeFileSync(reportPath, adhocReport(j.job(), 1, `Hoan tat ${slug}`));
  const stamp = new Date(settledAt);
  fs.utimesSync(reportPath, stamp, stamp);
  return j;
}

function spawnWaitAny(w, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "wait-any", ...args], { env: w.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      const lines = stdout
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l));
      resolve({ code, lines, last: lines.at(-1), stdout, stderr });
    });
  });
}

describe("wait-any realtime & settled-job coverage", () => {
  test("repro 23:02-23:17 incident: 4 settled unvalidated jobs + 1 old job on reused pane wakes immediately with all 4 in 1 JSON and no false stall", () => {
    const w = world();
    const now = Date.now();
    const tBase = now - 15 * 60_000;

    // 4 real-pattern jobs settled 23:02:45 - 23:13:45 (report on disk, valid, not yet validated)
    const jStatic = makeSettledAgyJob(w, {
      slug: "purity36-l12rg-static",
      terminal: "terminal-2322",
      dispatchedAt: tBase - 20 * 60_000,
      settledAt: tBase,
    });
    const jSetting = makeSettledAgyJob(w, {
      slug: "purity36-l12rg-setting",
      terminal: "terminal-2329",
      dispatchedAt: tBase - 19 * 60_000,
      settledAt: tBase + 3 * 60_000,
    });
    const jLayout = makeSettledAgyJob(w, {
      slug: "purity36-l12rg-layout",
      terminal: "terminal-2330",
      dispatchedAt: tBase - 18 * 60_000,
      settledAt: tBase + 6 * 60_000,
    });
    const jFeatvis = makeSettledAgyJob(w, {
      slug: "purity36-l12rg-featvis",
      terminal: "terminal-2327",
      dispatchedAt: tBase - 17 * 60_000,
      settledAt: tBase + 11 * 60_000,
    });

    // Old job still stuck in state=dispatched on terminal-2330 (reused later by jLayout!)
    const jOld = initAdhoc(w, "purity36-l12qa-c");
    const oldPrompt = fwd(path.join(jOld.dir, "purity36-l12qa-c.prompt.md"));
    const oldReport = fwd(path.join(jOld.dir, "purity36-l12qa-c.report.md"));
    fs.writeFileSync(oldPrompt, "Old task\n");
    jOld.patch((job) => {
      job.state = "dispatched";
      job.rounds = [
        {
          n: 1,
          kind: "work",
          mode: "fresh",
          worker: { terminal: "terminal-2330", cli: "agy", model: "gemini-4-neon-high" },
          preOmpSessionId: null,
          promptPath: oldPrompt,
          reportPath: oldReport,
          dispatchedAt: now - 120 * 60_000,
          preRunSeq: 0,
          settledAt: null,
          report: null,
          verification: {},
          sent: true,
        },
      ];
    });

    writeRegistry(w, {
      "terminal-2322": { leaderId: "terminal-1", assignedAt: now - 120 * 60_000 },
      "terminal-2327": { leaderId: "terminal-1", assignedAt: now - 120 * 60_000 },
      "terminal-2329": { leaderId: "terminal-1", assignedAt: now - 120 * 60_000 },
      "terminal-2330": { leaderId: "terminal-1", assignedAt: now - 120 * 60_000 },
    });

    const t0 = Date.now();
    const r = cli(w, [
      "wait-any",
      "--validate",
      "--stall-min",
      "15",
      "--poll-ms",
      "50",
      "--timeout-min",
      "0.05",
      "--agy-data-dir",
      path.join(w.root, "empty-agy"),
    ]);
    const elapsedMs = Date.now() - t0;

    assert.equal(r.code, 0, `expected immediate ready exit 0 (not false stall 9): code=${r.code} stdout=${r.stdout} stderr=${r.stderr}`);
    assert.ok(elapsedMs < 3_000, `expected immediate wake, took ${elapsedMs}ms`);

    const ev = r.lines.find((l) => l.cmd === "wait-any");
    assert.ok(ev, "wait-any summary JSON must be emitted");
    assert.equal(ev.event, "first");
    assert.equal(ev.job, jStatic.job().job, "earliest settled job should be winner");
    assert.equal(jStatic.job().state, "reported", "winner must be validated when --validate is set");

    assert.deepEqual(
      new Set(ev.alsoReady),
      new Set([jSetting.job().job, jLayout.job().job, jFeatvis.job().job]),
      `alsoReady must include all other 3 settled jobs, got ${JSON.stringify(ev.alsoReady)}`,
    );

    assert.ok(Array.isArray(ev.ready), "wait-any must return ready[] array with every ready job in 1 JSON");
    assert.equal(ev.ready.length, 4, `expected all 4 ready jobs in ready[], got ${JSON.stringify(ev.ready)}`);
    assert.deepEqual(
      new Set(ev.ready.map((x) => x.job)),
      new Set([jStatic.job().job, jSetting.job().job, jLayout.job().job, jFeatvis.job().job]),
    );
    const winnerEntry = ev.ready.find((x) => x.job === jStatic.job().job);
    assert.equal(winnerEntry?.validated, true);
    assert.ok(winnerEntry?.reportPath);

    // Old job on reused pane terminal-2330 must be auto-superseded, never left open to false-stall
    const oldAfter = jOld.job();
    assert.equal(oldAfter.state, "worker_dead");
    assert.ok(oldAfter.rounds[0].deadAt > 0);
    assert.match(oldAfter.rounds[0].deadWhy, /superseded.*terminal-2330/i);
    assert.equal(oldAfter.rounds[0].supersededByJob?.job, jLayout.job().job);
  });

  test("wakes wait-any in <1s when worker done publishes report & appends leader inbox (even with 10s fallback pollMs)", async () => {
    const w = world();
    const now = Date.now();
    const j = initAdhoc(w, "rt-worker-done");
    const reportPath = fwd(path.join(j.dir, "rt-worker-done.report.md"));
    const draftPath = fwd(path.join(j.dir, "rt-worker-done.report.md.draft.md"));
    const promptPath = fwd(path.join(j.dir, "rt-worker-done.prompt.md"));
    fs.writeFileSync(promptPath, `Work\nGhi report vao ${reportPath}\n`);
    j.patch((job) => {
      job.state = "dispatched";
      job.rounds = [
        {
          n: 1,
          kind: "work",
          mode: "fresh",
          worker: { terminal: "terminal-2334", cli: "agy", model: "gemini-4-neon-high" },
          preOmpSessionId: null,
          promptPath,
          reportPath,
          dispatchedAt: now - 5_000,
          preRunSeq: 0,
          settledAt: null,
          report: null,
          verification: {},
          sent: true,
        },
      ];
    });
    writeRegistry(w, { "terminal-2334": { leaderId: "terminal-1", assignedAt: now - 10_000 } });

    const waiter = spawnWaitAny(w, [
      "--validate",
      "--poll-ms",
      "10000",
      "--timeout-min",
      "0.5",
      "--agy-data-dir",
      path.join(w.root, "empty-agy"),
    ]);

    await new Promise((r) => setTimeout(r, 300));
    fs.writeFileSync(draftPath, adhocReport(j.job(), 1, "Xong realtime"));
    const tDone = Date.now();
    const doneRes = cli(w, [
      "worker",
      "done",
      "--job",
      j.dir,
      "--round",
      "1",
      "--outcome",
      "succeeded",
      "--report",
      reportPath,
      "--from",
      draftPath,
    ]);
    assert.equal(doneRes.code, 0, doneRes.stderr);

    const r = await waiter;
    const wakeLatencyMs = Date.now() - tDone;
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    assert.ok(wakeLatencyMs < 1_000, `expected <1000ms wake after worker done (pollMs=10000), got ${wakeLatencyMs}ms`);
    assert.equal(j.job().state, "reported");
    const ev = r.lines.find((l) => l.cmd === "wait-any");
    assert.equal(ev?.job, j.job().job);
    assert.ok(Array.isArray(ev?.ready) && ev.ready.some((x) => x.job === j.job().job));
  });

  test("wakes wait-any in <1s via leader inbox watch when a late-dispatched job finishes with worker done (pollMs=10000)", async () => {
    const w = world();
    const now = Date.now();
    // One slow running OMP job so wait-any enters the main watch loop
    const slow = initJob(w, "slow-bg");
    assert.equal(dispatch(w, slow, "terminal-7").code, 0);
    writeRun(w, "terminal-7", { ompSessionId: "omp-slow", state: "running", runSeq: 1, pid: process.pid, lastEventAt: now + 5_000 });

    // Pre-create `late` directory BEFORE wait-any starts so jobsRoot sees ZERO directory additions during the wait;
    // only the leader inbox.jsonl watch can wake wait-any in <1s (pollMs=10000 -> rescanMs=5000).
    const late = initAdhoc(w, "late-agy-done");
    const reportPath = fwd(path.join(late.dir, "late-agy-done.report.md"));
    const draftPath = fwd(path.join(late.dir, "late-agy-done.report.md.draft.md"));
    const promptPath = fwd(path.join(late.dir, "late-agy-done.prompt.md"));
    fs.writeFileSync(promptPath, `Work\nGhi report vao ${reportPath}\n`);
    writeRegistry(w, { "terminal-2338": { leaderId: "terminal-1", assignedAt: now - 10_000 } });

    const waiter = spawnWaitAny(w, [
      "--validate",
      "--poll-ms",
      "10000",
      "--timeout-min",
      "0.5",
      "--agy-data-dir",
      path.join(w.root, "empty-agy"),
    ]);

    await new Promise((r) => setTimeout(r, 350));

    // Late agy job transitions from open -> dispatched AFTER wait-any started, then finishes via worker done
    late.patch((job) => {
      job.state = "dispatched";
      job.rounds = [
        {
          n: 1,
          kind: "work",
          mode: "fresh",
          worker: { terminal: "terminal-2338", cli: "agy", model: "gemini-4-neon-high" },
          preOmpSessionId: null,
          promptPath,
          reportPath,
          dispatchedAt: Date.now() - 2_000,
          preRunSeq: 0,
          settledAt: null,
          report: null,
          verification: {},
          sent: true,
        },
      ];
    });
    fs.writeFileSync(draftPath, adhocReport(late.job(), 1, "Late job xong ngay"));

    const tDone = Date.now();
    const doneRes = cli(w, [
      "worker",
      "done",
      "--job",
      late.dir,
      "--round",
      "1",
      "--outcome",
      "succeeded",
      "--report",
      reportPath,
      "--from",
      draftPath,
    ]);
    assert.equal(doneRes.code, 0, doneRes.stderr);

    const r = await waiter;
    const wakeLatencyMs = Date.now() - tDone;
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    assert.ok(
      wakeLatencyMs < 1_000,
      `expected <1000ms wake via inbox watch for late job (pollMs=10000, rescanMs=5000), got ${wakeLatencyMs}ms`,
    );
    const ev = r.lines.find((l) => l.cmd === "wait-any");
    assert.equal(ev?.job, late.job().job);
    assert.equal(late.job().state, "reported");
  });

  test("fresh dispatch reusing a pane auto-supersedes older open round without report, while preserving an older job that already wrote a valid report", () => {
    const w = world();
    // Case A: jOld has open round on terminal-2330 with NO report -> fresh dispatch of jNew supersedes it
    const jOld = initJob(w, "old-open");
    assert.equal(dispatch(w, jOld, "terminal-2330", "work").code, 0);
    assert.equal(jOld.job().state, "dispatched");

    const jNew = initJob(w, "new-owner");
    const dNew = dispatch(w, jNew, "terminal-2330", "work");
    assert.equal(dNew.code, 0, dNew.stderr);
    assert.equal(jOld.job().state, "worker_dead");
    assert.match(jOld.job().rounds[0].deadWhy, /superseded.*terminal-2330/i);
    assert.equal(jOld.job().rounds[0].supersededByJob?.job, jNew.job().job);
    assert.ok(Array.isArray(dNew.last.supersededOnPane));
    assert.equal(dNew.last.supersededOnPane[0]?.job, jOld.job().job);

    // Case B: jDone already finished with a valid agy report before terminal-2331 is reused -> preserved as settled!
    const jDone = initAdhoc(w, "old-has-report");
    const rPath = fwd(path.join(jDone.dir, "old-has-report.report.md"));
    const pPath = fwd(path.join(jDone.dir, "old-has-report.prompt.md"));
    fs.writeFileSync(pPath, "Work\n");
    jDone.patch((job) => {
      job.state = "dispatched";
      job.rounds = [
        {
          n: 1,
          kind: "work",
          mode: "fresh",
          worker: { terminal: "terminal-2331", cli: "agy", model: "gemini-4-neon-high" },
          preOmpSessionId: null,
          promptPath: pPath,
          reportPath: rPath,
          dispatchedAt: Date.now() - 10_000,
          preRunSeq: 0,
          settledAt: null,
          report: null,
          verification: {},
          sent: true,
        },
      ];
    });
    fs.writeFileSync(rPath, adhocReport(jDone.job(), 1, "Da xong truoc khi tai dung pane"));

    const jNext = initJob(w, "reuse-2331");
    const dNext = dispatch(w, jNext, "terminal-2331", "work");
    assert.equal(dNext.code, 0, dNext.stderr);
    assert.equal(jDone.job().state, "settled", "completed job with valid report must be settled, never killed on pane reuse");
    assert.equal(jDone.job().rounds[0].deadAt, undefined);
  });

  test("repro 23:28 incident: settled/valid-report job beats 4 worker-dead jobs, dead jobs wake at most ONCE, and next wait-any waits on real running job", async () => {
    const w = world();
    const now = Date.now();

    const makeGoneAgyDispatched = (slug, terminal, roundN = 1) => {
      const j = initAdhoc(w, slug);
      const reportPath = fwd(path.join(j.dir, roundN === 1 ? `${slug}.report.md` : `${slug}.r${roundN}.report.md`));
      const promptPath = fwd(path.join(j.dir, roundN === 1 ? `${slug}.prompt.md` : `${slug}.r${roundN}.prompt.md`));
      fs.writeFileSync(promptPath, `Old task ${slug}\n`);
      j.patch((job) => {
        job.state = "dispatched";
        job.rounds = Array.from({ length: roundN }, (_, idx) => ({
          n: idx + 1,
          kind: idx === 0 ? "work" : "followup",
          mode: "fresh",
          worker: { terminal: idx + 1 === roundN ? terminal : `terminal-prev-${idx}`, cli: "agy", model: "gemini-4-neon-high" },
          preOmpSessionId: null,
          promptPath,
          reportPath,
          dispatchedAt: now - 90 * 60_000 + idx * 1000,
          preRunSeq: 0,
          settledAt: idx + 1 === roundN ? null : now - 80 * 60_000,
          report: idx + 1 === roundN ? null : { status: "DONE", valid: true, errors: [], checkedAt: now - 79 * 60_000, required: [] },
          verification: {},
          sent: true,
        }));
      });
      return j;
    };

    // 4 dead jobs whose panes are GONE from leader-terminals.json (named so they sort BEFORE z-winner)
    const d1 = makeGoneAgyDispatched("aaa-showcase-l10", "terminal-2331", 3);
    const d2 = makeGoneAgyDispatched("aab-l12qa-a", "terminal-2322", 1);
    const d3 = makeGoneAgyDispatched("aac-l12qa-c", "terminal-2330", 1);
    const d4 = makeGoneAgyDispatched("aad-l12qa-d", "terminal-2329", 2);

    // 1 job sorting AFTER them (`zzz-valid-winner`), still `dispatched` on disk, with a valid DONE report ready!
    const winner = initAdhoc(w, "zzz-valid-winner");
    const winReport = fwd(path.join(winner.dir, "zzz-valid-winner.report.md"));
    const winPrompt = fwd(path.join(winner.dir, "zzz-valid-winner.prompt.md"));
    fs.writeFileSync(winPrompt, `Winner\nGhi report vao ${winReport}\n`);
    winner.patch((job) => {
      job.state = "dispatched";
      job.rounds = [
        {
          n: 1,
          kind: "work",
          mode: "fresh",
          worker: { terminal: "terminal-2335", cli: "agy", model: "gemini-4-neon-high" },
          preOmpSessionId: null,
          promptPath: winPrompt,
          reportPath: winReport,
          dispatchedAt: now - 10 * 60_000,
          preRunSeq: 0,
          settledAt: null,
          report: null,
          verification: {},
          sent: true,
        },
      ];
    });
    fs.writeFileSync(winReport, adhocReport(winner.job(), 1, "Winner co report hop le"));

    // 1 real running job (`zzz-l12gate` on live terminal-2336)
    const liveJob = initAdhoc(w, "zzz-l12gate");
    const liveReport = fwd(path.join(liveJob.dir, "zzz-l12gate.report.md"));
    const liveDraft = fwd(path.join(liveJob.dir, "zzz-l12gate.report.md.draft.md"));
    const livePrompt = fwd(path.join(liveJob.dir, "zzz-l12gate.prompt.md"));
    fs.writeFileSync(livePrompt, `Real job\nGhi report vao ${liveReport}\n`);
    liveJob.patch((job) => {
      job.state = "dispatched";
      job.rounds = [
        {
          n: 1,
          kind: "work",
          mode: "fresh",
          worker: { terminal: "terminal-2336", cli: "agy", model: "gemini-4-neon-high" },
          preOmpSessionId: null,
          promptPath: livePrompt,
          reportPath: liveReport,
          dispatchedAt: now - 30_000,
          preRunSeq: 0,
          settledAt: null,
          report: null,
          verification: {},
          sent: true,
        },
      ];
    });

    // Only terminal-2335 and terminal-2336 are alive; 2322/2329/2330/2331 are gone.
    writeRegistry(w, {
      "terminal-2335": { leaderId: "terminal-1", assignedAt: now - 10 * 60_000 },
      "terminal-2336": { leaderId: "terminal-1", assignedAt: now - 60_000 },
    });

    // Call 1: valid-report job MUST beat all 4 worker-dead jobs (exit 0, not exit 7)!
    const r1 = cli(w, ["wait-any", "--validate", "--poll-ms", "50", "--timeout-min", "0.05", "--agy-data-dir", path.join(w.root, "empty-agy")]);
    assert.equal(r1.code, 0, `valid report must beat worker-dead: code=${r1.code} stdout=${r1.stdout} stderr=${r1.stderr}`);
    const ev1 = r1.lines.find((l) => l.cmd === "wait-any");
    assert.equal(ev1?.job, winner.job().job);
    assert.equal(winner.job().state, "reported");

    // Call 2: now the 4 dead jobs report worker-dead ONCE in a single batch (exit 6 = WORKER_DEAD, all 4 marked deadNoticedAt)
    const r2 = cli(w, ["wait-any", "--validate", "--poll-ms", "50", "--timeout-min", "0.05", "--agy-data-dir", path.join(w.root, "empty-agy")]);
    assert.equal(r2.code, 6, `expected single worker-dead wake for gone panes: ${r2.stdout}`);
    const ev2 = r2.lines.find((l) => l.cmd === "wait-any");
    assert.ok(Array.isArray(ev2?.dead) && ev2.dead.length === 4, `expected all 4 dead jobs batched in dead[], got ${JSON.stringify(ev2)}`);
    for (const dj of [d1, d2, d3, d4]) {
      const lastR = dj.job().rounds.at(-1);
      assert.equal(dj.job().state, "worker_dead");
      assert.ok(lastR.deadAt > 0);
      assert.ok(lastR.deadNoticedAt > 0, `${dj.job().job} must record deadNoticedAt so it never wakes again`);
    }

    // Call 3: re-running wait-any MUST NOT wake on those 4 dead jobs again; it waits for real running l12gate (terminal-2336)!
    const waiter3 = spawnWaitAny(w, ["--validate", "--poll-ms", "10000", "--timeout-min", "0.5", "--agy-data-dir", path.join(w.root, "empty-agy")]);
    await new Promise((r) => setTimeout(r, 300));
    fs.writeFileSync(liveDraft, adhocReport(liveJob.job(), 1, "l12gate da xong"));
    const doneLive = cli(w, ["worker", "done", "--job", liveJob.dir, "--round", "1", "--outcome", "succeeded", "--report", liveReport, "--from", liveDraft]);
    assert.equal(doneLive.code, 0, doneLive.stderr);
    const r3 = await waiter3;
    assert.equal(r3.code, 0, `wait-any must wait for l12gate instead of waking on already-noticed dead jobs: ${r3.stdout}`);
    const ev3 = r3.lines.find((l) => l.cmd === "wait-any");
    assert.equal(ev3?.job, liveJob.job().job);
    assert.equal(liveJob.job().state, "reported");
  });

  test("park command parks a dead/unreported job without owner approval and refuses jobs with a valid report", () => {
    const w = world();
    const deadJob = initAdhoc(w, "park-dead");
    deadJob.patch((job) => {
      job.state = "worker_dead";
      job.rounds = [
        {
          n: 1,
          kind: "work",
          mode: "fresh",
          worker: { terminal: "terminal-2330", cli: "agy" },
          promptPath: fwd(path.join(deadJob.dir, "park-dead.prompt.md")),
          reportPath: fwd(path.join(deadJob.dir, "park-dead.report.md")),
          dispatchedAt: Date.now() - 60_000,
          deadAt: Date.now() - 10_000,
          deadWhy: "pane closed",
          settledAt: null,
          report: null,
          verification: {},
        },
      ];
    });
    const parked = cli(w, ["park", "--job", deadJob.dir, "--reason", "thay bang job l12rg moi"]);
    assert.equal(parked.code, 0, parked.stderr);
    assert.equal(parked.last.cmd, "park");
    assert.equal(parked.last.state, "parked");
    assert.equal(deadJob.job().state, "parked");
    assert.equal(deadJob.job().parked?.reason, "thay bang job l12rg moi");

    // wait-any ignores parked jobs completely
    const wa = cli(w, ["wait-any", "--poll-ms", "20", "--timeout-min", "0.02"]);
    assert.equal(wa.code, 0);
    assert.equal(wa.last.event, "nothing-to-wait");

    // Refuses to park a job that already has an accepted valid report
    const reportedJob = initAdhoc(w, "park-has-report");
    reportedJob.patch((job) => {
      job.state = "reported";
      job.rounds = [
        {
          n: 1,
          kind: "work",
          worker: { terminal: "terminal-2335", cli: "agy" },
          settledAt: Date.now() - 5000,
          report: { status: "DONE", valid: true, errors: [], checkedAt: Date.now() - 1000, required: [] },
        },
      ];
    });
    const refused = cli(w, ["park", "--job", reportedJob.dir, "--reason", "try park valid"]);
    assert.equal(refused.code, 4);
  });

  test("repro 23:47 incident: Agy wait on complete NEEDS_INPUT transitions state to needs_input immediately; answer works even without prior validate-report and reports real delivered + input", async () => {
    const w = world();
    const now = Date.now();
    const makeNeedsInputAgyJob = (slug, terminal) => {
      const j = initAdhoc(w, slug);
      const reportPath = fwd(path.join(j.dir, `${slug}.report.md`));
      const promptPath = fwd(path.join(j.dir, `${slug}.prompt.md`));
      fs.writeFileSync(promptPath, `Work\nGhi report vao ${reportPath}\n`);
      j.patch((job) => {
        job.state = "dispatched";
        job.rounds = [
          {
            n: 1,
            kind: "work",
            mode: "fresh",
            worker: { terminal, cli: "agy", model: "gemini-4-neon-high" },
            preOmpSessionId: null,
            promptPath,
            reportPath,
            dispatchedAt: now - 60_000,
            preRunSeq: 0,
            settledAt: null,
            report: null,
            verification: {},
            sent: true,
          },
        ];
      });
      const opt1 = "Chấp nhận ngoại lệ hash L10->L12";
      const opt2 = "Chụp lại đủ 19 ảnh showcase + dựng lại PPTX trên L12";
      const reportText =
        "STATUS: NEEDS_INPUT\n```json\n" +
        JSON.stringify(
          {
            schema: "leader-report/1",
            status: "NEEDS_INPUT",
            job: j.job().job,
            key: j.job().slug,
            round: 1,
            summary: "Cần chọn phương án xử lý 19 ảnh showcase L10->L12",
            files: [],
            evidence: ["pre_showcase_gate -> 2 nhom FAIL"],
            notChecked: ["chờ quyết định"],
            needsInput: { question: "Chọn hướng xử lý:", options: [opt1, opt2] },
          },
          null,
          2,
        ) +
        "\n```\n";
      fs.writeFileSync(reportPath, reportText);
      return { j, opt1, opt2, reportPath };
    };

    writeRegistry(w, {
      "terminal-2336": { leaderId: "terminal-1", assignedAt: now - 120_000 },
      "terminal-2337": { leaderId: "terminal-1", assignedAt: now - 120_000 },
      "terminal-2338": { leaderId: "terminal-1", assignedAt: now - 120_000 },
    });

    // Part A: `wait` on complete Agy NEEDS_INPUT report transitions job.state -> "needs_input" immediately!
    const { j: jWait, opt2 } = makeNeedsInputAgyJob("l12gate-wait", "terminal-2336");
    const wr = cli(w, ["wait", "--job", jWait.dir, "--poll-ms", "20", "--timeout-min", "0.05", "--agy-data-dir", path.join(w.root, "empty-agy")]);
    assert.equal(wr.code, 5, `expected EXIT.NEEDS_INPUT (5), got ${wr.code}: ${wr.stdout} ${wr.stderr}`);
    assert.equal(wr.last.event, "needs-input");
    assert.equal(wr.last.early, false);
    assert.equal(jWait.job().state, "needs_input", "wait on complete NEEDS_INPUT report must transition state to needs_input immediately");
    assert.equal(jWait.job().rounds[0].report?.status, "NEEDS_INPUT");

    // Part B: `answer` directly on a `dispatched` job that already has a complete NEEDS_INPUT report on disk
    // must NOT fail with "state is dispatched"; it promotes and returns non-empty `input` + honest `sent`/`delivered`.
    const { j: jDirect } = makeNeedsInputAgyJob("l12gate-direct", "terminal-2337");
    const ansNoBridge = cli(w, ["answer", "--job", jDirect.dir, "--choice", opt2, "--text", "Leader chọn chụp lại"]);
    assert.equal(ansNoBridge.code, 0, `answer must accept complete NEEDS_INPUT report without prior validate-report: ${ansNoBridge.stderr}`);
    assert.equal(ansNoBridge.last.state, "dispatched");
    assert.equal(typeof ansNoBridge.last.input, "string", "answer must always return non-empty input for manual fallback");
    assert.ok(ansNoBridge.last.input.includes(opt2) && ansNoBridge.last.input.endsWith("\r"));
    assert.equal(ansNoBridge.last.sent, false, "without bridge, sent must honestly be false");
    assert.ok(Array.isArray(ansNoBridge.last.delivered));

    // Part C: `cmdAnswer` with live pane delivery delivers [{input}, {key:"enter"}] to Agy pane and reports sent:true/delivered truthfully
    assert.equal(typeof leaderJobMod.cmdAnswer, "function", "cmdAnswer must be exported for pane-delivery verification");
    const prevEnv = {};
    for (const k of ["ANTIFAN_CONFIG_DIR", "ANTIFAN_DATA_ROOT", "LEADER_JOBS_ROOT", "LEADER_RUNS_DIR", "ANTIFAN_TERMINAL_SESSION_ID"]) {
      prevEnv[k] = process.env[k];
      process.env[k] = w.env[k];
    }
    try {
      const sentCalls = [];
      let emittedOk = null;
      const flagsOk = new Map([
        ["job", [jWait.dir]],
        ["choice", [opt2]],
        ["text", ["Chụp lại 19 ảnh ngay"]],
      ]);
      const codeOk = await leaderJobMod.cmdAnswer(flagsOk, {
        deliver: async (terminal, steps) => {
          sentCalls.push({ terminal, steps });
          return steps.map(() => ({ ok: true }));
        },
        onEmit: (obj) => {
          emittedOk = obj;
        },
        suppressEmit: true,
      });
      assert.equal(codeOk, 0);
      assert.equal(sentCalls.length, 1);
      assert.equal(sentCalls[0].terminal, "terminal-2336");
      assert.equal(sentCalls[0].steps.length, 1, "Agy pane delivery sends single input ending with \\r");
      assert.ok(sentCalls[0].steps[0].input.includes(opt2) && sentCalls[0].steps[0].input.endsWith("\r"));
      assert.equal(emittedOk.sent, true);
      assert.deepEqual(emittedOk.delivered, [{ ok: true }]);
      assert.ok(emittedOk.input.endsWith("\r"));
      assert.equal(jWait.job().rounds[0].answer?.sent, true);

      // Delivery failure must honestly report sent:false, sendError, delivered:[{ok:false,...}], keep job.state=needs_input, and preserve non-empty input
      const { j: jFail } = makeNeedsInputAgyJob("l12gate-fail", "terminal-2338");
      let emittedFail = null;
      const flagsFail = new Map([
        ["job", [jFail.dir]],
        ["choice", [opt2]],
        ["text", ["Chụp lại 19 ảnh"]],
      ]);
      const codeFail = await leaderJobMod.cmdAnswer(flagsFail, {
        deliver: async () => [{ ok: false, error: "TERMINAL_BUSY: pane busy" }],
        onEmit: (obj) => {
          emittedFail = obj;
        },
        suppressEmit: true,
      });
      assert.equal(codeFail, 1, "failed answer delivery must return EXIT.CHECK_FAILED (1)");
      assert.equal(emittedFail.ok, false);
      assert.equal(emittedFail.state, "needs_input", "failed answer delivery must keep job.state=needs_input");
      assert.equal(jFail.job().state, "needs_input");
      assert.equal(jFail.job().rounds[0].report?.status, "NEEDS_INPUT");
      assert.equal(emittedFail.sent, false);
      assert.match(emittedFail.sendError ?? "", /TERMINAL_BUSY/);
      assert.deepEqual(emittedFail.delivered, [{ ok: false, error: "TERMINAL_BUSY: pane busy" }]);
      assert.ok(emittedFail.input.endsWith("\r"));
      assert.match(emittedFail.note, /sent:false|terminal\.write/i);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
