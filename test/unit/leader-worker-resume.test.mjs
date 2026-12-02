// leader-worker-resume.test.mjs - verifies `leader-job dispatch --kind followup --resume`
// across OMP and Agy workers: transcript/conversation lookup, launch lines, round.resumedFrom,
// lifecycle settlement, chained resumes, cross-CLI refusals, and open-pane guards.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { resolveResumeTarget } from "../../scripts/leader/worker-resume.mjs";
import { cleanup, cli, cliRaw, dispatch, initJob, settle, world, writeReport, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

let seq = 0;

function makeWorld(extra = {}) {
  const w = world();
  const base = path.join(w.root, `resume-env-${++seq}`);
  const sessions = path.join(base, "omp-sessions");
  const agyData = path.join(base, "agy-data");
  const agySettings = path.join(agyData, "settings.json");
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(path.join(agyData, "brain"), { recursive: true });
  fs.mkdirSync(path.join(agyData, "conversations"), { recursive: true });
  fs.writeFileSync(agySettings, JSON.stringify({ trustedWorkspaces: [] }, null, 2));
  Object.assign(w.env, {
    OMP_SESSIONS_DIR: sessions,
    AGY_DATA_DIR: agyData,
    AGY_SETTINGS_PATH: agySettings,
    ...extra,
  });
  return { ...w, sessions, agyData, agySettings };
}

function writeOmpTranscript(sessionsDir, id, cwd = "E:/Work/themes/devs2/S2 Solar Energy/Haravan") {
  const slug = `--${cwd.replace(/[\\/:]/g, "-")}--`;
  const dir = path.join(sessionsDir, slug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-12-01T01-02-03-000Z_${id}.jsonl`);
  fs.writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-01T01:02:03.000Z", cwd })}\n${JSON.stringify({ type: "model_change", timestamp: "2026-12-01T01:02:04.000Z", model: "anthropic/claude-sonnet-5-5" })}\n`,
  );
  return file.replace(/\\/g, "/");
}

function writeAgyConversation(agyData, id, promptPath, mtimeMs = Date.now()) {
  const logsDir = path.join(agyData, "brain", id, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const transcript = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(
    transcript,
    `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: `<USER_REQUEST>\nĐọc và thực hiện toàn bộ yêu cầu trong file ${promptPath}\n</USER_REQUEST>` })}\n`,
  );
  const t = new Date(mtimeMs);
  fs.utimesSync(transcript, t, t);
  const db = path.join(agyData, "conversations", `${id}.db`);
  fs.writeFileSync(db, "");
  return { transcript: transcript.replace(/\\/g, "/"), db: db.replace(/\\/g, "/") };
}

function writeRegistry(w, workers) {
  fs.writeFileSync(
    path.join(w.config, "leader-terminals.json"),
    JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers }),
  );
}

function makeShortFollowupPrompt(w, name = "followup.md") {
  const p = path.join(w.root, name);
  fs.writeFileSync(p, "Kiểm tra lại mobile 375px và sửa lỗi.\nGhi report vào {{REPORT_PATH}}\n");
  return p;
}

describe("leader-job dispatch --kind followup --resume", () => {
  test("OMP happy path: resumes closed worker transcript with spaces, keeps prefill, records resumedFrom, and settles", () => {
    const w = makeWorld();
    const j = initJob(w);
    const sid = "01a23034-78b6-7072-9f17-571a64ad1369";
    const transcript = writeOmpTranscript(w.sessions, sid);

    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    writeRun(w, "terminal-7", { ompSessionId: sid, state: "idle", runSeq: 1, lastEventAt: Date.now() + 5000 });
    assert.equal(cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]).code, 0);
    writeReport(j, 1, { notChecked: ["mobile 375px"] });
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);

    // Worker pane closed (run file gone).
    fs.rmSync(path.join(w.runs, "terminal-7.json"), { force: true });

    const r2Prompt = makeShortFollowupPrompt(w, "omp-r2.md");
    const d2 = cliRaw(w, [
      "dispatch",
      "--job", j.dir,
      "--worker", "terminal-9",
      "--prompt", r2Prompt,
      "--kind", "followup",
      "--resume",
      "--tier", "standard",
    ]);
    assert.equal(d2.code, 0, d2.stderr);
    assert.equal(d2.last.mode, "fresh");
    assert.deepEqual(d2.last.resumedFrom, { round: 1, session: sid });
    assert.equal(d2.last.resumeTranscript, transcript);
    assert.equal(d2.last.message, undefined);
    assert.equal(
      d2.last.input,
      `omp --resume "${transcript}" --model anthropic/claude-sonnet-5-5 --thinking medium "@${d2.last.promptPath}"\r`,
    );

    const saved = j.job();
    assert.deepEqual(saved.rounds[1].resumedFrom, { round: 1, session: sid });
    assert.ok(fs.readFileSync(d2.last.promptPath, "utf8").includes("notChecked: mobile 375px"));

    // New pane starts OMP with the resumed session id and completes round 2.
    writeRun(w, "terminal-9", { ompSessionId: sid, state: "idle", runSeq: 1, lastEventAt: Date.now() + 10_000 });
    const wait2 = cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(wait2.code, 0, wait2.stderr);
    writeReport(j, 2);
    const val2 = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(val2.code, 0, val2.stderr);
    assert.equal(j.job().state, "reported");
  });

  test("OMP skips review rounds and session-less dead rounds, and supports chained resume", () => {
    const w = makeWorld();
    const j = initJob(w);
    const sid1 = "01a23034-1111-7072-9f17-571a64ad1111";
    const sidRev = "01a23034-2222-7072-9f17-571a64ad2222";
    const t1 = writeOmpTranscript(w.sessions, sid1);
    writeOmpTranscript(w.sessions, sidRev);

    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    writeRun(w, "terminal-7", { ompSessionId: sid1, state: "idle", runSeq: 1, lastEventAt: Date.now() + 5000 });
    assert.equal(cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]).code, 0);
    writeReport(j, 1);
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);

    // Round 2: review round on another worker.
    assert.equal(cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-rev", "--kind", "review"]).code, 0);
    writeRun(w, "terminal-rev", { ompSessionId: sidRev, state: "idle", runSeq: 1, lastEventAt: Date.now() + 6000 });
    assert.equal(cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]).code, 0);

    // Round 3: dead followup without ompSessionId.
    fs.rmSync(path.join(w.runs, "terminal-7.json"), { force: true });
    assert.equal(dispatch(w, j, "terminal-8", "followup").code, 0);
    j.patch((job) => {
      job.rounds[2].dispatchedAt = Date.now() - 10 * 60_000;
    });
    assert.equal(cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]).code, 6);

    // Round 4: --resume skips dead round 3 and review round 2, resuming round 1 (sid1).
    const r4Prompt = makeShortFollowupPrompt(w, "omp-r4.md");
    const d4 = cliRaw(w, [
      "dispatch",
      "--job", j.dir,
      "--worker", "terminal-9",
      "--prompt", r4Prompt,
      "--kind", "followup",
      "--resume",
      "--tier", "deep",
    ]);
    assert.equal(d4.code, 0, d4.stderr);
    assert.deepEqual(d4.last.resumedFrom, { round: 1, session: sid1 });
    assert.equal(d4.last.resumeTranscript, t1);

    // Settle round 4 (even if worker.ompSessionId comes from resumedFrom fallback), then chain round 5 from round 4.
    writeRun(w, "terminal-9", { ompSessionId: sid1, state: "idle", runSeq: 1, lastEventAt: Date.now() + 8000 });
    assert.equal(cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]).code, 0);
    fs.rmSync(path.join(w.runs, "terminal-9.json"), { force: true });

    const r5Prompt = makeShortFollowupPrompt(w, "omp-r5.md");
    const d5 = cliRaw(w, [
      "dispatch",
      "--job", j.dir,
      "--worker", "terminal-10",
      "--prompt", r5Prompt,
      "--kind", "followup",
      "--resume",
      "--tier", "standard",
    ]);
    assert.equal(d5.code, 0, d5.stderr);
    assert.deepEqual(d5.last.resumedFrom, { round: 4, session: sid1 });
    assert.deepEqual(j.job().rounds[4].resumedFrom, { round: 4, session: sid1 });
  });

  test("OMP falls back to ended run file on dead round and allows resuming on a reused ended terminal", () => {
    const w = makeWorld();
    const j = initJob(w);
    const sid = "01a23034-3333-7072-9f17-571a64ad3333";
    const transcript = writeOmpTranscript(w.sessions, sid);

    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    // Worker started OMP (writing ompSessionId) then exited before taking the turn (runSeq: 0),
    // so `wait` marks the round dead without recording worker.ompSessionId on the round.
    writeRun(w, "terminal-7", {
      ompSessionId: sid,
      state: "ended",
      runSeq: 0,
      lastEventAt: Date.now() + 2000,
    });
    assert.equal(cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]).code, 6);
    assert.equal(j.job().rounds[0].worker.ompSessionId, null);

    // Reusing ended terminal-7 (say at runSeq: 2 from an earlier run) with --resume succeeds and settles on runSeq: 3.
    writeRun(w, "terminal-7", {
      ompSessionId: sid,
      state: "ended",
      runSeq: 2,
      lastEventAt: Date.now() + 2000,
    });
    const r2Prompt = makeShortFollowupPrompt(w, "reused-ended.md");
    const d2 = cliRaw(w, [
      "dispatch",
      "--job", j.dir,
      "--worker", "terminal-7",
      "--prompt", r2Prompt,
      "--kind", "followup",
      "--resume",
      "--tier", "standard",
    ]);
    assert.equal(d2.code, 0, d2.stderr);
    assert.equal(d2.last.mode, "fresh");
    assert.deepEqual(d2.last.resumedFrom, { round: 1, session: sid });
    assert.equal(d2.last.preRunSeq, 2);
    assert.equal(
      d2.last.input,
      `omp --resume "${transcript}" --model anthropic/claude-sonnet-5-5 --thinking medium "@${d2.last.promptPath}"\r`,
    );

    writeRun(w, "terminal-7", {
      ompSessionId: sid,
      state: "idle",
      runSeq: 3,
      lastEventAt: Date.now() + 10_000,
    });
    assert.equal(cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]).code, 0);
    assert.equal(j.job().state, "settled");
  });

  test("Agy happy path: resolves conversation via opener walkback, generates --resume ps1, and chains resumes", () => {
    const w = makeWorld();
    const j = initJob(w);
    writeRegistry(w, { "terminal-agy-1": { leaderId: "terminal-1", title: "agy" } });

    const d1 = dispatch(w, j, "terminal-agy-1", "work", "", ["--cli", "agy", "--model", "gemini-4-carbon-high"]);
    assert.equal(d1.code, 0, d1.stderr);
    const convId = "65caefd0-3e46-43e4-9a65-eae365cc6496";
    writeAgyConversation(w.agyData, convId, d1.last.promptPath);
    writeReport(j, 1);
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);

    // Round 2: normal in-pane followup on terminal-agy-1 (writes no new brain transcript of its own).
    const d2 = dispatch(w, j, "terminal-agy-1", "followup", "", ["--cli", "agy"]);
    assert.equal(d2.code, 0, d2.stderr);
    assert.equal(d2.last.mode, "followup");
    writeReport(j, 2);
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);

    // Close terminal-agy-1 in registry, open fresh pane terminal-agy-2.
    writeRegistry(w, { "terminal-agy-2": { leaderId: "terminal-1", title: "agy-2" } });
    const r3Prompt = makeShortFollowupPrompt(w, "agy-r3.md");
    const d3 = cliRaw(w, [
      "dispatch",
      "--job", j.dir,
      "--worker", "terminal-agy-2",
      "--prompt", r3Prompt,
      "--kind", "followup",
      "--cli", "agy",
      "--resume",
      "--tier", "deep",
    ]);
    assert.equal(d3.code, 0, d3.stderr);
    assert.equal(d3.last.cli, "agy");
    assert.equal(d3.last.mode, "fresh");
    assert.deepEqual(d3.last.resumedFrom, { round: 2, session: convId });
    const psBuf = fs.readFileSync(d3.last.launcherPath);
    assert.deepEqual([...psBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const psText = psBuf.subarray(3).toString("utf8");
    assert.ok(psText.includes(`& agy --resume '${convId}' --model 'gemini-4-neon-high' --dangerously-skip-permissions -i `));
    assert.deepEqual(j.job().rounds[2].resumedFrom, { round: 2, session: convId });

    // Settle round 3 and close terminal-agy-2, then chain round 4 on terminal-agy-3 via round 3's resumedFrom.session.
    writeReport(j, 3);
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);
    writeRegistry(w, { "terminal-agy-3": { leaderId: "terminal-1", title: "agy-3" } });
    const r4Prompt = makeShortFollowupPrompt(w, "agy-r4.md");
    const d4 = cliRaw(w, [
      "dispatch",
      "--job", j.dir,
      "--worker", "terminal-agy-3",
      "--prompt", r4Prompt,
      "--kind", "followup",
      "--cli", "agy",
      "--resume",
      "--tier", "standard",
    ]);
    assert.equal(d4.code, 0, d4.stderr);
    assert.deepEqual(d4.last.resumedFrom, { round: 3, session: convId });
    assert.deepEqual(j.job().rounds[3].resumedFrom, { round: 3, session: convId });
  });

  test("usage errors, open-pane guards, missing session/transcript, and cross-CLI mismatches are refused cleanly", () => {
    const w = makeWorld();
    const j = initJob(w);

    // 1. No prior work/followup round -> exit 4.
    const noPrior = cliRaw(w, [
      "dispatch", "--job", j.dir, "--worker", "terminal-9", "--prompt", makeShortFollowupPrompt(w, "noprior.md"),
      "--kind", "followup", "--resume", "--tier", "standard",
    ]);
    assert.equal(noPrior.code, 4, noPrior.stderr);
    assert.match(noPrior.stderr, /no previous work or followup round/);
    assert.match(noPrior.stderr, /next:/);
    assert.equal(j.job().rounds.length, 0);

    // 2. --kind work --resume -> exit 2.
    const badWork = cliRaw(w, [
      "dispatch", "--job", j.dir, "--worker", "terminal-7", "--kind", "work", "--resume", "--tier", "standard",
    ]);
    assert.equal(badWork.code, 2);
    assert.match(badWork.stderr, /--resume only applies to --kind followup/);

    // 3. --kind review --resume -> exit 2 (after round 1 exists).
    const sid = "01a23034-4444-7072-9f17-571a64ad4444";
    const t1 = writeOmpTranscript(w.sessions, sid);
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    writeRun(w, "terminal-7", { ompSessionId: sid, state: "idle", runSeq: 1, lastEventAt: Date.now() + 5000 });
    assert.equal(cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]).code, 0);

    const badReview = cliRaw(w, [
      "dispatch", "--job", j.dir, "--worker", "terminal-8", "--kind", "review", "--resume",
    ]);
    assert.equal(badReview.code, 2);
    assert.match(badReview.stderr, /--resume only applies to --kind followup/);

    // 4. --mode followup --resume -> exit 2.
    const badMode = cliRaw(w, [
      "dispatch", "--job", j.dir, "--worker", "terminal-9", "--prompt", makeShortFollowupPrompt(w, "badmode.md"),
      "--kind", "followup", "--mode", "followup", "--resume", "--tier", "standard",
    ]);
    assert.equal(badMode.code, 2);
    assert.match(badMode.stderr, /cannot be combined with --mode followup/);

    // 5. Open live OMP pane with --resume -> exit 4.
    const openOmp = cliRaw(w, [
      "dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", makeShortFollowupPrompt(w, "openomp.md"),
      "--kind", "followup", "--resume", "--tier", "standard",
    ]);
    assert.equal(openOmp.code, 4, openOmp.stderr);
    assert.match(openOmp.stderr, /already runs OMP/);
    assert.match(openOmp.stderr, /next:/);

    // 6. Cross-CLI mismatch: round 1 ran on OMP, dispatch asks --cli agy --resume -> exit 4.
    fs.rmSync(path.join(w.runs, "terminal-7.json"), { force: true });
    const crossAgy = cliRaw(w, [
      "dispatch", "--job", j.dir, "--worker", "terminal-agy-x", "--prompt", makeShortFollowupPrompt(w, "cross1.md"),
      "--kind", "followup", "--cli", "agy", "--resume", "--tier", "standard",
    ]);
    assert.equal(crossAgy.code, 4);
    assert.match(crossAgy.stderr, /round 1 ran on omp/);

    // 7. Missing transcript on latest non-dead round -> exit 4 (must NOT silently skip back to round 1!).
    writeReport(j, 1);
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);
    const sid2 = "01a23034-5555-7072-9f17-571a64ad5555";
    const t2 = writeOmpTranscript(w.sessions, sid2);
    assert.equal(dispatch(w, j, "terminal-8", "followup").code, 0);
    writeRun(w, "terminal-8", { ompSessionId: sid2, state: "idle", runSeq: 1, lastEventAt: Date.now() + 8000 });
    assert.equal(cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]).code, 0);
    fs.rmSync(path.join(w.runs, "terminal-8.json"), { force: true });
    fs.rmSync(t2, { force: true });
    assert.ok(fs.existsSync(t1), "round 1 transcript still exists on disk");

    const missingT2 = cliRaw(w, [
      "dispatch", "--job", j.dir, "--worker", "terminal-9", "--prompt", makeShortFollowupPrompt(w, "miss2.md"),
      "--kind", "followup", "--resume", "--tier", "standard",
    ]);
    assert.equal(missingT2.code, 4);
    assert.match(missingT2.stderr, /cannot --resume round 2: OMP session transcript for 01a23034-5555-7072-9f17-571a64ad5555 was not found/);
    assert.equal(j.job().rounds.length, 2, "refusal must leave job.json untouched");

    // 8. --kind close --resume -> exit 2 (after approval).
    writeReport(j, 2);
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);
    assert.equal(cli(w, ["record", "--job", j.dir, "--round", "2", "--kind", "dashboard", "--status", "PASS"]).code, 0);
    assert.equal(cli(w, ["approve", "--job", j.dir]).code, 0);
    const badClose = cliRaw(w, [
      "dispatch", "--job", j.dir, "--worker", "terminal-9", "--kind", "close", "--resume",
    ]);
    assert.equal(badClose.code, 2);
    assert.match(badClose.stderr, /--resume only applies to --kind followup/);
  });

  test("Agy refusals (open pane, cross-CLI, missing transcript or .db) and backwards compatibility", () => {
    const w = makeWorld();
    const j = initJob(w);
    writeRegistry(w, { "terminal-agy-1": { leaderId: "terminal-1", title: "agy" } });

    const d1 = dispatch(w, j, "terminal-agy-1", "work", "", ["--cli", "agy", "--model", "gemini-4-carbon-high"]);
    assert.equal(d1.code, 0);
    const convId = "bf3efaab-9322-4676-9d2a-670592107c7e";
    const files = writeAgyConversation(w.agyData, convId, d1.last.promptPath);

    // Open Agy pane with --resume -> exit 4.
    const openAgy = cliRaw(w, [
      "dispatch", "--job", j.dir, "--worker", "terminal-agy-1", "--prompt", makeShortFollowupPrompt(w, "openagy.md"),
      "--kind", "followup", "--cli", "agy", "--resume", "--tier", "standard",
    ]);
    assert.equal(openAgy.code, 4, openAgy.stderr);
    assert.match(openAgy.stderr, /Agy terminal terminal-agy-1 is still open/);

    // Close pane in registry; cross-CLI omp --resume on agy round -> exit 4.
    writeRegistry(w, {});
    const crossOmp = cliRaw(w, [
      "dispatch", "--job", j.dir, "--worker", "terminal-9", "--prompt", makeShortFollowupPrompt(w, "cross2.md"),
      "--kind", "followup", "--cli", "omp", "--reason", "test cross-cli refusal", "--resume", "--tier", "standard",
    ]);
    assert.equal(crossOmp.code, 4);
    assert.match(crossOmp.stderr, /round 1 ran on agy/);

    // Missing conversations/<id>.db -> exit 4.
    fs.rmSync(files.db, { force: true });
    const missingDb = cliRaw(w, [
      "dispatch", "--job", j.dir, "--worker", "terminal-agy-2", "--prompt", makeShortFollowupPrompt(w, "nodb.md"),
      "--kind", "followup", "--cli", "agy", "--resume", "--tier", "standard",
    ]);
    assert.equal(missingDb.code, 4);
    assert.match(missingDb.stderr, /no saved Agy conversation/);

    // Backwards compatibility: old job without resumedFrom still works with status, next, and plain dispatch.
    const st = cliRaw(w, ["status", "--job", j.dir]);
    assert.equal(st.code, 0, st.stderr);
    const nxt = cliRaw(w, ["next", "--job", j.dir]);
    assert.equal(nxt.code, 0, nxt.stderr);
    const plain = dispatch(w, j, "terminal-9", "followup");
    assert.equal(plain.code, 0, plain.stderr);
    assert.equal(j.job().rounds[1].resumedFrom, undefined);
  });

  test("resolveResumeTarget unit edge cases: dead-only job refused and agy missing chained db refused", () => {
    const w = makeWorld();
    const deadOnly = {
      rounds: [{ n: 1, kind: "work", mode: "fresh", worker: { terminal: "terminal-7", ompSessionId: null }, deadAt: Date.now() }],
    };
    const resDead = resolveResumeTarget({
      job: deadOnly,
      cli: "omp",
      worker: "terminal-9",
      kind: "followup",
      sessionsDir: w.sessions,
      agyDataDir: w.agyData,
    });
    assert.equal(resDead.ok, false);
    assert.equal(resDead.code, "REFUSED");
    assert.match(resDead.message, /every earlier work\/followup round died before starting a session/);

    const missingChain = {
      rounds: [{ n: 1, kind: "followup", mode: "fresh", worker: { terminal: "terminal-agy-1", cli: "agy" }, resumedFrom: { round: 0, session: "00000000-0000-0000-0000-000000000000" } }],
    };
    const resChain = resolveResumeTarget({
      job: missingChain,
      cli: "agy",
      worker: "terminal-agy-2",
      kind: "followup",
      sessionsDir: w.sessions,
      agyDataDir: w.agyData,
    });
    assert.equal(resChain.ok, false);
    assert.equal(resChain.code, "REFUSED");
    assert.match(resChain.message, /is no longer present/);
  });
});
