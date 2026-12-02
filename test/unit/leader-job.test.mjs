// leader-job.test.mjs - behavioural tests for the Leader job ledger CLI (scripts/leader/*).
//
// Real CSV fixtures (test/fixtures/leader-job/) come from two real feedback jobs:
//   whenever-*  : checkbox-style sheet (Xong / Công việc / Đầu mối / Ghi chú), round 1 of #282
//   seahorse-*  : stage-style sheet (Stage / Mô tả / Dev note kết quả), #289
// Every test runs in a temp dir; the real scratch/leader and .antifan-data are never touched.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseCsv, stringifyCsv } from "../../scripts/leader/csv.mjs";
import { finishedUnsettled, judgeRound, parseArgv, sheetExportUrl, unsettledRoundError } from "../../scripts/leader/leader-job.mjs";
import { parseReport, validateReportText } from "../../scripts/leader/report.mjs";
import { analyzeSheet, diffSheets, outstandingDevRows, parseSheet, verifySheet } from "../../scripts/leader/sheet-diff.mjs";
import { evidenceArgs } from "./leader-evidence-args.mjs";
import { tierArgs } from "./leader-tier-args.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(REPO, "scripts", "leader", "leader-job.mjs");
const FIX = path.join(REPO, "test", "fixtures", "leader-job");
const fixture = (name) => fs.readFileSync(path.join(FIX, name), "utf8");

const WHENEVER_COLS = { work: "Công việc", owner: "Đầu mối", note: "Ghi chú", done: "Xong" };
const SEAHORSE_COLS = { work: "Mô tả", owner: null, note: "Dev note kết quả", done: "Stage" };

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "leader-job-"));
after(() => fs.rmSync(TEMP, { recursive: true, force: true }));

let counter = 0;
/** Fresh isolated world: jobs root, runs dir, env for the CLI. */
function world() {
  const root = path.join(TEMP, `w${++counter}`);
  const jobs = path.join(root, "jobs");
  const runs = path.join(root, "runs");
  const config = path.join(root, "config");
  const data = path.join(root, "data");
  fs.mkdirSync(jobs, { recursive: true });
  fs.mkdirSync(runs, { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("ANTIFAN_") && k !== "ELECTRON_RUN_AS_NODE" && k !== "SUPER_CORE_DB") env[k] = v;
  delete env.OMP_AUTH_DB;
  delete env.LEADER_AGY_BIN;
  env.LEADER_JOBS_ROOT = jobs;
  env.LEADER_RUNS_DIR = runs;
  env.ANTIFAN_CONFIG_DIR = config;
  env.ANTIFAN_DATA_ROOT = data;
  env.ANTIFAN_TERMINAL_SESSION_ID = "terminal-1";
  env.ANTIFAN_LEADER_MIN_FREE_MB = "0";
  env.ANTIFAN_LEADER_MAX_CPU = "100";
  env.LEADER_LEARN = "off";
  env.WORK_ROOT = path.join(root, "work");
  env.OMP_CONFIG_FILE = path.join(root, "no-omp", "config.yml");
  env.AGY_SETTINGS_PATH = path.join(root, "agy", "settings.json");
  return { root, jobs, runs, config, env };
}

/**
 * Run the CLI; returns exit code, parsed stdout JSON lines, stderr. `init` marks the job `leaderQa` (worker hands over, Leader
 * QAs); this suite drives the ledger with the report shape of a job started before 23/11/2026, so the marker is dropped after
 * init unless the call passes envOverride `{ KEEP_LEADER_QA: "1" }`. leader-job-handover.test.mjs covers the new model.
 */
function cli(w, args, envOverride = {}) {
  const finalArgs = [...tierArgs(evidenceArgs(w, args))];
  const ci = finalArgs.indexOf("--cli");
  if (finalArgs[0] === "dispatch" && ci >= 0 && String(finalArgs[ci + 1]).toLowerCase() === "omp" && !finalArgs.includes("--reason")) {
    finalArgs.push("--reason", "test fixture picks omp");
  }
  const env = { ...w.env, ...envOverride };
  // This suite drives OMP run files (writeRun/settle) without passing --cli:
  // simulate agy unavailable when --cli is omitted so dispatch exercises OMP fallback without injecting --reason.
  if (finalArgs[0] === "dispatch" && !finalArgs.includes("--cli") && !Object.hasOwn(envOverride, "LEADER_AGY_BIN") && !Object.hasOwn(w.env, "LEADER_AGY_BIN")) {
    env.LEADER_AGY_BIN = "";
  }
  const r = spawnSync(process.execPath, [CLI, ...finalArgs], { encoding: "utf8", env });
  const lines = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  const last = lines.at(-1);
  if (args[0] === "init" && r.status === 0 && last?.jobDir && !envOverride.KEEP_LEADER_QA) {
    const file = path.join(last.jobDir, "job.json");
    const job = JSON.parse(fs.readFileSync(file, "utf8"));
    delete job.leaderQa;
    delete job.shipGates;
    fs.writeFileSync(file, JSON.stringify(job, null, 2));
  }
  return { code: r.status, lines, last, stderr: r.stderr, stdout: r.stdout };
}

const writeRun = (w, terminal, patch) =>
  fs.writeFileSync(
    path.join(w.runs, `${terminal}.json`),
    JSON.stringify({ schema: 1, terminalSessionId: terminal, ompSessionId: "omp-old", state: "idle", runSeq: 0, lastEventAt: 1, updatedAt: Date.now(), ...patch }),
  );

function initJob(w, which, extra = []) {
  const wh = which === "whenever";
  const snap = path.join(w.root, `${which}-snapshot.csv`);
  fs.writeFileSync(snap, fixture(`${which}-before.csv`));
  const r = cli(w, [
    "init", "--slug", `${which}-job`, "--issue-id", wh ? "9282" : "9289", "--shop", wh ? "whenever.myshopify.com" : "seahorse-2.myharavan.com",
    "--sheet", wh ? "SHEETWHEN" : "SHEETSEA", "--gid", wh ? "0" : "957883403", "--snapshot-file", snap, ...extra,
  ]);
  assert.equal(r.code, 0, r.stderr);
  const dir = r.last.jobDir;
  return { dir, init: r.last, job: () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")) };
}

/** Fill the {{TASK}} marker, dispatch to `worker`, return the dispatch result. */
function dispatch(w, j, worker, extra = []) {
  const job = j.job();
  const p = path.join(j.dir, `${job.slug}.prompt.md`);
  if (fs.existsSync(p)) {
    const t = fs.readFileSync(p, "utf8");
    if (t.includes("{{TASK}}")) fs.writeFileSync(p, t.replace("{{TASK}}", "Ghi note vào sheet cho các dòng được giao."));
  }
  const n = job.rounds.length + 1;
  const prompt = n === 1 ? ["--prompt", p] : [];
  return cli(w, ["dispatch", "--job", j.dir, "--worker", worker, ...prompt, ...extra]);
}

function settle(w, j, worker, patch = {}) {
  writeRun(w, worker, { ompSessionId: "omp-new", state: "idle", runSeq: 1, lastEventAt: Date.now() + 5000, ...patch });
  return cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]);
}

function reportText(job, round, over = {}, statusLine) {
  const json = {
    schema: "leader-report/1",
    status: "DONE",
    job: job.job,
    key: job.slug,
    round,
    guard: { issueId: job.subject.issueId, host: job.subject.host, shop: job.subject.shop, sheetId: job.subject.sheetId },
    summary: "ok",
    files: [],
    sheet: { cells: [] },
    dashboard: { commentsAdded: 1, stageBefore: "Feedback", stageAfter: "Feedback" },
    notChecked: ["viewport 375 not measured"],
    ...over,
  };
  return `${statusLine ?? `STATUS: ${json.status}`}\n\nsummary text\n\n\`\`\`json\n${JSON.stringify(json, null, 2)}\n\`\`\`\n`;
}

function claimsFromDiff(beforeText, afterText, cols) {
  return diffSheets(parseSheet(beforeText, cols), parseSheet(afterText, cols)).changed.map((c) => ({
    keyText: c.key,
    col: c.col,
    expect: c.after,
    ...(c.occ > 1 ? { occurrence: c.occ } : {}),
  }));
}

const syntheticJob = (over = {}) => ({
  job: "261030-0000-x",
  slug: "x",
  subject: { kind: "feedback", issueId: "42", host: "Taiz", shop: "shop.example", sheetId: "SHEET", gid: "0", cols: WHENEVER_COLS },
  scope: { keys: null },
  ...over,
});

// ---------------------------------------------------------------------------

describe("csv", () => {
  test("quoted fields, escaped quotes, embedded newlines and CRLF round-trip", () => {
    const rows = [["a", 'b "q" c', "line1\nline2", ""], ["", "x,y", "z", "\\literal\\"]];
    assert.deepEqual(parseCsv(stringifyCsv(rows)), rows);
    assert.deepEqual(parseCsv('a,"b\r\nc"\r\nd,e\r\n'), [["a", "b\r\nc"], ["d", "e"]]);
  });
  test("a truncated export (open quote) is an error, not silent data loss", () => {
    assert.throws(() => parseCsv('a,"never closed'), /quoted field/);
  });
  test("the real fixtures parse into 9-column rows", () => {
    const rows = parseCsv(fixture("whenever-before.csv"));
    assert.ok(rows.length > 55);
    assert.ok(rows.every((r) => r.length === 9));
  });
});

describe("init", () => {
  test("detects the Whenever layout, writes job.json and a guarded prompt skeleton", () => {
    const w = world();
    const j = initJob(w, "whenever", ["--keys", "Rà theme: xác định section và chức năng tận dụng được, phần cần bổ sung"]);
    const job = j.job();
    assert.equal(job.schema, "leader-job/1");
    assert.equal(job.state, "open");
    assert.equal(job.leader.terminal, "terminal-1");
    assert.equal(job.subject.host, "Taiz");
    assert.deepEqual(job.subject.cols, { work: "Công việc", owner: "Đầu mối", note: "Ghi chú", done: "Xong" });
    assert.deepEqual(job.scope.keys, ["Rà theme: xác định section và chức năng tận dụng được, phần cần bổ sung"]);
    assert.equal(job.snapshotBefore, "snapshot-before.csv");
    assert.equal(fs.readFileSync(path.join(j.dir, "snapshot-before.csv"), "utf8"), fixture("whenever-before.csv"));
    assert.match(job.job, /^\d{6}-\d{4}-whenever-job$/);
    const prompt = fs.readFileSync(path.join(j.dir, "whenever-job.prompt.md"), "utf8");
    assert.ok(prompt.includes("String(r.id)==='9282'"), "guard resolves by stable id");
    assert.ok(prompt.includes("x.host==='Taiz'") && prompt.includes("SHEETWHEN") && prompt.includes("whenever.myshopify.com"));
    assert.ok(prompt.includes(path.join(j.dir, "whenever-job.report.md").replace(/\\/g, "/")));
    assert.match(prompt, /không chạy quickUpdate\(\.\.\.,'Done'\)/i, "first pass never sets Done");
    assert.ok(prompt.includes("{{TASK}}"), "task marker left for the Leader");
    assert.ok(prompt.includes("hrv theme"), "haravan profile keeps the theme steps");
    assert.deepEqual([...new Set(prompt.match(/\{\{[A-Z_]+\}\}/g))], ["{{TASK}}"]);
    assert.ok(!/rowNumber===\d/.test(prompt), "no bare row number guard");
  });

  test("detects the Seahorse stage layout without an owner column; sheet-only profile drops theme steps", () => {
    const w = world();
    const j = initJob(w, "seahorse", ["--profile", "sheet-only"]);
    assert.deepEqual(j.job().subject.cols, { work: "Mô tả", owner: null, note: "Dev note kết quả", done: "Stage" });
    const prompt = fs.readFileSync(path.join(j.dir, "seahorse-job.prompt.md"), "utf8");
    assert.ok(!prompt.includes("hrv theme"));
  });

  test("refuses wrong headers, a missing Leader terminal and a duplicate job dir", () => {
    const w = world();
    const snap = path.join(w.root, "s.csv");
    fs.writeFileSync(snap, fixture("whenever-before.csv"));
    const base = ["init", "--slug", "a", "--issue-id", "1", "--shop", "s", "--sheet", "X", "--gid", "0", "--snapshot-file", snap];
    const bad = cli(w, [...base, "--cols-work", "Không có cột này", "--cols-note", "Ghi chú"]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /header row not found/);
    const noLeader = cli(w, base, { ANTIFAN_TERMINAL_SESSION_ID: "" });
    assert.equal(noLeader.code, 2);
    assert.match(noLeader.stderr, /Leader terminal/);
    // The job dir name carries the minute, so a pair of inits that straddles a minute boundary legitimately yields two jobs.
    // Retry with a fresh slug until a pair lands inside one minute; a second init in the SAME minute must always be refused.
    let refusedInSameMinute = 0;
    for (let attempt = 0; attempt < 4 && refusedInSameMinute === 0; attempt += 1) {
      const args = base.map((v, i) => (base[i - 1] === "--slug" ? `dup-${attempt}` : v));
      const first = cli(w, args);
      assert.equal(first.code, 0, first.stderr);
      const second = cli(w, args);
      const stampOf = (r) => path.basename(r.last.jobDir ?? "").slice(0, 11);
      if (second.code === 0) {
        assert.notEqual(stampOf(second), stampOf(first), "a second init in the same minute must not overwrite a job");
      } else {
        assert.equal(second.code, 2);
        refusedInSameMinute += 1;
      }
    }
    assert.equal(refusedInSameMinute, 1, "same minute + slug must not overwrite a job");
  });
});

describe("sheet verification keyed by text", () => {
  test("Whenever round 1: claimed cells PASS-match exactly 17 changed cells", () => {
    const before = fixture("whenever-before.csv");
    const after = fixture("whenever-after.csv");
    const claimed = claimsFromDiff(before, after, WHENEVER_COLS).map((c) => ({ key: c.keyText, col: c.col, expect: c.expect, occurrence: c.occurrence }));
    assert.equal(claimed.length, 17);
    const v = verifySheet({ beforeText: before, afterText: after, cols: WHENEVER_COLS, claimed });
    assert.equal(v.status, "PASS", v.notes.join("\n"));
    assert.equal(v.changedCells.length, 17);
    assert.deepEqual(v.foreign, []);
    assert.ok(v.changedCells.every((c) => c.col === "Ghi chú"), "only the note column changed");
    assert.equal(v.doneKind, "checkbox");
    // Computed from the fixture itself: Dev rows (owner contains Dev) not ticked and with an empty note.
    assert.deepEqual(v.outstandingDevRows.map((r) => r.row), [6, 7, 46, 54]);
    assert.equal(outstandingDevRows(parseSheet(before, WHENEVER_COLS)).length, 20, "snapshot-before had 20 Dev rows still owed");
  });

  test("Seahorse: the prompt said rows 70/71/72, the sheet truth is 69/70/71, matching is by text", () => {
    const before = fixture("seahorse-before.csv");
    const after = fixture("seahorse-after.csv");
    const claimed = claimsFromDiff(before, after, SEAHORSE_COLS).map((c) => ({ key: c.keyText, col: c.col, expect: c.expect }));
    assert.equal(claimed.length, 6, "Stage + Dev note for three rows");
    const v = verifySheet({ beforeText: before, afterText: after, cols: SEAHORSE_COLS, claimed });
    assert.equal(v.status, "PASS", v.notes.join("\n"));
    assert.deepEqual([...new Set(v.changedCells.map((c) => c.rowAfter))], [69, 70, 71]);
    assert.ok(v.changedCells.every((c) => ![72].includes(c.rowAfter)));
    assert.ok(claimed.some((c) => c.key.startsWith("Chỗ đối tác thêm 20 logo")));
    // Rows keep the same text even if a human inserts rows above: shift everything down by two.
    const shiftedRows = parseCsv(after);
    shiftedRows.splice(1, 0, ["", "", "", "a human row", "", "", "", ""], ["", "", "", "another human row", "", "", "", ""]);
    const shifted = verifySheet({ beforeText: before, afterText: stringifyCsv(shiftedRows), cols: SEAHORSE_COLS, claimed });
    assert.deepEqual([...new Set(shifted.changedCells.map((c) => c.rowAfter))], [71, 72, 73]);
    assert.equal(shifted.added.length, 2);
    assert.equal(shifted.status, "WARN", "appended human rows only warn");
    assert.equal(shifted.notes.filter((n) => n.startsWith("FAIL")).length, 0);
    assert.deepEqual(v.outstandingDevRows.map((r) => r.row), [33, 36, 39, 50], "stage-based: rows whose Stage is not Fixed/Done");
  });

  test("a foreign edit and an appended row are WARN, not FAIL", () => {
    const before = fixture("whenever-before.csv");
    const rows = parseCsv(before);
    const tickIdx = rows.findIndex((r) => r[4]?.startsWith("Rà theme"));
    rows[tickIdx][0] = "TRUE"; // a human ticks Xong mid-job
    rows.push(["FALSE", "99", "Vòng 9", "Mới", "Một dòng khách thêm", "WA", "", "", ""]);
    const v = verifySheet({ beforeText: before, afterText: stringifyCsv(rows), cols: WHENEVER_COLS, claimed: [] });
    assert.equal(v.status, "WARN");
    assert.equal(v.foreign.length, 1);
    assert.equal(v.foreign[0].col, "Xong");
    assert.equal(v.added.length, 1);
    assert.ok(v.notes.some((n) => n.startsWith("WARN foreign edit")));
    assert.ok(v.notes.some((n) => n.startsWith("WARN row appended")));
  });

  test("a claimed cell that did not change is FAIL; a wrong expect and a missing row are FAIL", () => {
    const before = fixture("whenever-before.csv");
    const task = "Rà theme: xác định section và chức năng tận dụng được, phần cần bổ sung";
    const unchanged = verifySheet({ beforeText: before, afterText: before, cols: WHENEVER_COLS, claimed: [{ key: task, col: "Ghi chú", expect: "Em đã làm ạ" }] });
    assert.equal(unchanged.status, "FAIL");
    assert.match(unchanged.notes.join("\n"), /claimed but unchanged/);

    const rows = parseCsv(before);
    rows[rows.findIndex((r) => r[4]?.startsWith("Rà theme"))][7] = "Em đã làm";
    const after = stringifyCsv(rows);
    const wrong = verifySheet({ beforeText: before, afterText: after, cols: WHENEVER_COLS, claimed: [{ key: task, col: "Ghi chú", expect: "Em đã làm xong" }] });
    assert.equal(wrong.status, "FAIL");
    assert.match(wrong.notes.join("\n"), /differs from expect/);
    const missing = verifySheet({ beforeText: before, afterText: after, cols: WHENEVER_COLS, claimed: [{ key: "dòng không tồn tại", col: "Ghi chú", expect: "x" }] });
    assert.equal(missing.status, "FAIL");
    assert.match(missing.notes.join("\n"), /row not found by text/);
    const ok = verifySheet({ beforeText: before, afterText: after, cols: WHENEVER_COLS, claimed: [{ key: `  ${task}  `, col: "Ghi chú", expect: "Em đã làm" }] });
    assert.equal(ok.status, "PASS");
  });

  test("duplicate task text is told apart by occurrence index", () => {
    const head = ["Xong", "Công việc", "Đầu mối", "Ghi chú"];
    const before = stringifyCsv([head, ["FALSE", "Sửa logo", "Dev", ""], ["FALSE", "Sửa logo", "Dev", ""]]);
    const after = stringifyCsv([head, ["FALSE", "Sửa logo", "Dev", ""], ["FALSE", "Sửa logo", "Dev", "đã sửa"]]);
    const base = { beforeText: before, afterText: after, cols: WHENEVER_COLS };
    const ambiguous = verifySheet({ ...base, claimed: [{ key: "Sửa logo", col: "Ghi chú", expect: "đã sửa" }] });
    assert.equal(ambiguous.status, "FAIL");
    assert.match(ambiguous.notes.join("\n"), /ambiguous/);
    const second = verifySheet({ ...base, claimed: [{ key: "Sửa logo", col: "Ghi chú", expect: "đã sửa", occurrence: 2 }] });
    assert.equal(second.status, "PASS", second.notes.join("\n"));
    const first = verifySheet({ ...base, claimed: [{ key: "Sửa logo", col: "Ghi chú", expect: "đã sửa", occurrence: 1 }] });
    assert.equal(first.status, "FAIL");
  });

  test("an unreadable, HTML or headerless sheet is UNREADABLE, never PASS", () => {
    const before = fixture("whenever-before.csv");
    const base = { beforeText: before, cols: WHENEVER_COLS, claimed: [] };
    const none = verifySheet({ ...base, afterText: null, readError: "HTTP 403" });
    assert.equal(none.status, "UNREADABLE");
    assert.match(none.notes[0], /HTTP 403/);
    const html = verifySheet({ ...base, afterText: "<!DOCTYPE html><html><body>Sign in</body></html>" });
    assert.equal(html.status, "UNREADABLE");
    assert.match(html.notes[0], /HTML\/login page/);
    const wrongLayout = verifySheet({ ...base, afterText: "a,b\n1,2\n" });
    assert.equal(wrongLayout.status, "UNREADABLE");
    assert.match(wrongLayout.notes[0], /header row not found/);
    const empty = verifySheet({ ...base, afterText: "" });
    assert.equal(empty.status, "UNREADABLE");
  });

  test("layout: header row, key fallback for the Zalo section, structural rows", () => {
    const a = analyzeSheet(parseCsv(fixture("whenever-before.csv")), WHENEVER_COLS);
    assert.ok(a.ok);
    assert.equal(a.headerRow, 4);
    assert.ok(a.rows.find((r) => r.key === "Bỏ nút quay lại đầu trang ạ" && r.data), "Zalo rows keyed by the text that sits in the Vòng column");
    assert.ok(a.rows.find((r) => r.key === "~Tiến độ" && !r.data), "progress row is structural");
  });
});

describe("report validation", () => {
  const job = syntheticJob({ scope: { keys: ["Task A"] } });
  const good = (over = {}, line) => reportText(job, 1, over, line);

  test("a well-formed DONE report passes", () => {
    const r = validateReportText(good({ sheet: { cells: [{ keyText: "Task A", col: "Ghi chú", expect: "x" }] } }), job, 1);
    assert.deepEqual(r.errors, []);
    assert.equal(r.status, "DONE");
  });

  test("first line must be a STATUS line", () => {
    const r = validateReportText(good({}, "Done, mọi thứ ổn"), job, 1);
    assert.match(r.errors[0], /first line must be "STATUS: /);
    assert.match(r.errors[0], /Done, mọi thứ ổn/);
    assert.ok(validateReportText(good({}, "STATUS: MAYBE"), job, 1).errors.length > 0);
  });

  test("malformed JSON reports the exact parse error; missing block and two blocks are rejected", () => {
    const broken = "STATUS: DONE\n\n```json\n{ \"schema\": \"leader-report/1\", \n```\n";
    const r = validateReportText(broken, job, 1);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /^fenced json block does not parse: .*JSON/);
    assert.match(validateReportText("STATUS: DONE\nno block\n", job, 1).errors[0], /no fenced ```json block/);
    const two = good() + "\n```json\n{}\n```\n";
    assert.match(parseReport(two).errors[0], /found 2 fenced json blocks/);
  });

  test("schema, job, round and key mismatches", () => {
    const e = validateReportText(good({ schema: "leader-report/2", job: "other", round: 3, key: "nope" }), job, 1).errors;
    assert.ok(e.some((x) => x.startsWith('schema must be "leader-report/1"')));
    assert.ok(e.some((x) => x.startsWith("job mismatch")));
    assert.ok(e.some((x) => x.startsWith("round mismatch")));
    assert.ok(e.some((x) => x.startsWith("key mismatch")));
  });

  test("guard mismatch names the field, the report value and the job value", () => {
    const e = validateReportText(good({ guard: { issueId: "43", host: "Lâm", shop: "shop.example", sheetId: "SHEET" } }), job, 1).errors;
    assert.deepEqual(e, ['guard.issueId mismatch: report "43" vs job "42"', 'guard.host mismatch: report "Lâm" vs job "Taiz"']);
    assert.match(validateReportText(good({ guard: undefined }), job, 1).errors[0], /guard object missing/);
  });

  test("a sheet claim outside scope.keys is rejected, in cells and in skipped", () => {
    const e = validateReportText(
      good({ sheet: { cells: [{ keyText: "Task B", col: "Ghi chú", expect: "x" }], skipped: [{ keyText: "Task C", reason: "đã có note" }] } }),
      job,
      1,
    ).errors;
    assert.deepEqual(e, ['sheet.cells[0].keyText "Task B" is outside scope.keys', 'sheet.skipped[0].keyText "Task C" is outside scope.keys']);
    const noScope = syntheticJob();
    assert.deepEqual(validateReportText(reportText(noScope, 1, { sheet: { cells: [{ keyText: "Anything", col: "Ghi chú", expect: "x" }] } }), noScope, 1).errors, []);
  });

  test("DONE without notChecked and NEEDS_INPUT without a proper needsInput are rejected", () => {
    const noNot = validateReportText(good({ notChecked: undefined }), job, 1).errors;
    assert.deepEqual(noNot, ["DONE report must carry a notChecked array (what was NOT verified)"]);
    const ni = (needsInput) => validateReportText(good({ status: "NEEDS_INPUT", notChecked: undefined, needsInput }), job, 1).errors;
    assert.match(ni(undefined)[0], /must carry needsInput/);
    assert.match(ni({ question: "?", options: ["một"] })[0], /2 or 3 non-empty strings/);
    assert.match(ni({ question: "", options: ["a", "b"] })[0], /question must be/);
    assert.deepEqual(ni({ question: "Dùng menu nào?", options: ["footer", "header"] }), []);
  });
});

describe("dispatch / wait / validate-report through the CLI", () => {
  test("dispatch refuses an unfilled skeleton, a prompt without the report path and a busy worker", () => {
    const w = world();
    const j = initJob(w, "whenever");
    const prompt = path.join(j.dir, "whenever-job.prompt.md");
    const marker = cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt]);
    assert.equal(marker.code, 4);
    assert.match(marker.stderr, /\{\{TASK\}\}/);

    const noPath = path.join(w.root, "bare.md");
    fs.writeFileSync(noPath, "Làm gì đó cho issue 9282 Taiz whenever.myshopify.com SHEETWHEN");
    const missingPath = cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", noPath]);
    assert.equal(missingPath.code, 4);
    assert.match(missingPath.stderr, /where to write the report/);

    fs.writeFileSync(prompt, fs.readFileSync(prompt, "utf8").replace("{{TASK}}", "việc"));
    writeRun(w, "terminal-7", { state: "running", runSeq: 3, lastEventAt: Date.now() });
    const busy = cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt]);
    assert.equal(busy.code, 4);
    assert.match(busy.stderr, /terminal-7 is running/);
    assert.equal(j.job().rounds.length, 0, "a refused dispatch leaves no round");
    assert.equal(j.job().state, "open");
    writeRun(w, "terminal-7", { state: "waiting_user", runSeq: 3, lastEventAt: Date.now() });
    assert.equal(cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt]).code, 4);
    const forced = cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt, "--allow-busy"]);
    assert.equal(forced.code, 0, forced.stderr);
  });

  test("a fresh dispatch stamps the round and prints the exact terminal.write input", () => {
    const w = world();
    const j = initJob(w, "whenever");
    writeRun(w, "terminal-7", { state: "ended", runSeq: 6, ompSessionId: "omp-old" });
    const before = Date.now();
    const d = dispatch(w, j, "terminal-7");
    assert.equal(d.code, 0, d.stderr);
    const job = j.job();
    const round = job.rounds[0];
    assert.equal(job.state, "dispatched");
    assert.equal(round.n, 1);
    assert.equal(round.mode, "fresh");
    assert.equal(round.preRunSeq, 6);
    assert.equal(round.preOmpSessionId, "omp-old");
    assert.ok(round.dispatchedAt >= before && round.dispatchedAt <= Date.now());
    assert.equal(round.settledAt, null);
    assert.equal(round.worker.tier, "standard");
    assert.equal(d.last.input, `omp --model ${round.worker.model} --thinking ${round.worker.effort} "@${round.promptPath}"\r`);
    assert.equal(round.reportPath, path.join(j.dir, "whenever-job.report.md").replace(/\\/g, "/"));
    assert.ok(!fs.readFileSync(round.promptPath, "utf8").includes("{{REPORT_PATH}}"));
  });

  test("an idle OMP session gets a one-line follow-up; refused for a closed job", () => {
    const w = world();
    const j = initJob(w, "whenever");
    writeRun(w, "terminal-7", { state: "idle", runSeq: 2 });
    const d = dispatch(w, j, "terminal-7");
    assert.equal(d.last.mode, "followup");
    assert.ok(d.last.input.endsWith("\r") && !d.last.input.slice(0, -1).includes("\n"));
    assert.ok(d.last.input.includes(d.last.reportPath));
    const bad = cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--kind", "close"]);
    assert.equal(bad.code, 4, "a close round needs approval first");
  });

  test("wait settles only when lastEventAt > dispatchedAt AND runSeq advanced", () => {
    const w = world();
    const j = initJob(w, "whenever");
    writeRun(w, "terminal-7", { state: "idle", runSeq: 6, ompSessionId: "omp-old" });
    assert.equal(dispatch(w, j, "terminal-7", ["--mode", "followup"]).code, 0);
    const waitArgs = ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.02"];

    // idle, same session, runSeq unchanged, events older than dispatch: not settled
    assert.equal(cli(w, waitArgs).code, 3);
    // newer event but runSeq did not advance (a non-turn event): still not settled
    writeRun(w, "terminal-7", { state: "idle", runSeq: 6, ompSessionId: "omp-old", lastEventAt: Date.now() + 5000 });
    assert.equal(cli(w, waitArgs).code, 3);
    // runSeq advanced but lastEventAt is older than the dispatch: not settled
    writeRun(w, "terminal-7", { state: "idle", runSeq: 7, ompSessionId: "omp-old", lastEventAt: j.job().rounds[0].dispatchedAt - 1000 });
    assert.equal(cli(w, waitArgs).code, 3);
    // still running: not settled
    writeRun(w, "terminal-7", { state: "running", runSeq: 7, ompSessionId: "omp-old", lastEventAt: Date.now() + 5000 });
    assert.equal(cli(w, waitArgs).code, 3);
    assert.equal(j.job().state, "dispatched");
    assert.equal(j.job().rounds[0].settledAt, null);

    writeRun(w, "terminal-7", { state: "idle", runSeq: 7, ompSessionId: "omp-old", lastEventAt: Date.now() + 5000 });
    const ok = cli(w, waitArgs);
    assert.equal(ok.code, 0);
    assert.ok(ok.lines.some((l) => l.event === "round-settled" && l.round === 1));
    assert.equal(ok.last.event, "all-settled");
    assert.equal(j.job().state, "settled");
    assert.ok(j.job().rounds[0].settledAt > 0);
  });

  test("a fresh OMP session restarts runSeq: settles at runSeq 1 even when the old file had runSeq 6", () => {
    const round = { dispatchedAt: 1000, preRunSeq: 6, preOmpSessionId: "omp-old" };
    const run = (o) => ({ state: "idle", runSeq: 1, ompSessionId: "omp-new", lastEventAt: 2000, ...o });
    const soon = round.dispatchedAt + 1000;
    const judge = (r, live = null) => judgeRound(round, r, live, soon);
    assert.equal(judge(run()).kind, "settled");
    assert.equal(judge(run({ runSeq: 0 })).kind, "pending", "new session that has not started a turn");
    assert.equal(judge(run({ ompSessionId: "omp-old", runSeq: 6 })).kind, "pending", "same session needs preRunSeq + 1");
    assert.equal(judge(run({ ompSessionId: "omp-old", runSeq: 7 })).kind, "settled");
    assert.equal(judge(run({ state: "ended" })).kind, "settled");
    assert.equal(judge(run({ state: "waiting_user" })).kind, "waiting_user");
    assert.equal(judge(run({ lastEventAt: 1000 })).kind, "pending", "event must be strictly after dispatch");
    assert.equal(judge(null).kind, "pending");
  });

  test("an idle OMP that started no run 90 s after the dispatch is undelivered, whatever lastEventAt did", () => {
    // lastEventAt moved after the dispatch (the previous turn closing) but runSeq did not grow: no run began.
    const round = { dispatchedAt: 1793727333305, preRunSeq: 1, preOmpSessionId: "omp-a" };
    const run = { state: "idle", runSeq: 1, ompSessionId: "omp-a", lastEventAt: 1793727335820, updatedAt: 1793727333305 + 60_000 };
    assert.equal(judgeRound(round, run, null, round.dispatchedAt + 89_000).kind, "pending", "not before 90 s");
    const late = judgeRound(round, run, null, round.dispatchedAt + 91_000);
    assert.equal(late.kind, "undelivered");
    assert.match(late.why, /never took the prompt/);
    assert.equal(judgeRound(round, run, null, round.dispatchedAt + 30_000, 20_000).kind, "undelivered", "the window is configurable");
    assert.equal(judgeRound(round, { ...run, state: "running" }, null, round.dispatchedAt + 200_000).kind, "pending", "a running OMP is not undelivered");
    assert.equal(judgeRound(round, run, { dead: true, why: "gone" }, round.dispatchedAt + 200_000).kind, "dead", "a dead worker stays dead, not undelivered");
    assert.equal(judgeRound(round, { ...run, runSeq: 2, lastEventAt: round.dispatchedAt + 5000 }, null, round.dispatchedAt + 200_000).kind, "settled", "a run that started and finished is settled");
  });

  test("wait exits 7 when the worker is alive and idle but never took the follow-up, and marks the round", () => {
    const w = world();
    const j = initJob(w, "whenever");
    writeRun(w, "terminal-7", { state: "idle", runSeq: 2, pid: process.pid });
    assert.equal(dispatch(w, j, "terminal-7", ["--mode", "followup"]).code, 0);
    // The previous turn closing 2.5 s after the write moves lastEventAt but starts no run (runSeq stays 2).
    writeRun(w, "terminal-7", { state: "idle", runSeq: 2, pid: process.pid, lastEventAt: Date.now() + 2500 });
    const waited = cli(w, ["wait", "--job", j.dir, "--poll-ms", "30", "--timeout-min", "0.5", "--undelivered-sec", "0.3"]);
    assert.equal(waited.code, 7, waited.stderr);
    assert.equal(waited.last.event, "worker-undelivered");
    assert.match(waited.last.why, /never took the prompt/);
    assert.equal(j.job().state, "worker_dead");
    assert.match(j.job().rounds[0].deadWhy, /^undelivered:/);
    assert.equal(cli(w, ["wait", "--job", j.dir]).code, 7, "a later wait reports the same verdict");
  });

  test("status and validate-report settle a finished round without any waiter running", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    writeRun(w, "terminal-7", { ompSessionId: "omp-new", state: "idle", runSeq: 1, lastEventAt: Date.now() + 5000 });
    assert.equal(j.job().state, "dispatched", "nothing has settled it yet: no wait ran");
    const status = cli(w, ["status", "--job", j.dir]);
    assert.equal(status.code, 0, status.stderr);
    assert.equal(j.job().state, "settled");
    assert.match(status.lines[0].blocking, /validate-report/);
    const w2 = world();
    const j2 = initJob(w2, "whenever");
    assert.equal(dispatch(w2, j2, "terminal-7").code, 0);
    writeRun(w2, "terminal-7", { ompSessionId: "omp-new", state: "idle", runSeq: 1, lastEventAt: Date.now() + 5000 });
    const validated = cli(w2, ["validate-report", "--job", j2.dir, "--round", "1"]);
    assert.doesNotMatch(JSON.stringify(validated.lines) + validated.stderr, /not settled yet/);
    assert.equal(j2.job().state, "settled");
  });

  test("a worker that is still running keeps its round dispatched under status", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    writeRun(w, "terminal-7", { ompSessionId: "omp-new", state: "running", runSeq: 1, lastEventAt: Date.now() + 5000 });
    const status = cli(w, ["status", "--job", j.dir]);
    assert.equal(j.job().state, "dispatched");
    assert.match(status.lines[0].blocking, /running round 1/);
  });

  test("finishedUnsettled warns for an idle finished worker and returns null while it runs", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    writeRun(w, "terminal-7", { ompSessionId: "omp-new", state: "idle", runSeq: 1, lastEventAt: Date.now() + 5000 });
    assert.match(finishedUnsettled(j.job(), w.runs), /FINISHED round 1.*wait-any/);
    writeRun(w, "terminal-7", { ompSessionId: "omp-new", state: "running", runSeq: 1, lastEventAt: Date.now() + 5000 });
    assert.equal(finishedUnsettled(j.job(), w.runs), null);
  });

  test("wait-any returns the job that finished first and leaves the running one watched", () => {
    const w = world();
    const a = initJob(w, "whenever");
    const b = initJob(w, "seahorse");
    assert.equal(dispatch(w, a, "terminal-7").code, 0);
    assert.equal(dispatch(w, b, "terminal-8").code, 0);
    writeRun(w, "terminal-7", { ompSessionId: "omp-new", state: "idle", runSeq: 1, lastEventAt: Date.now() + 5000 });
    writeRun(w, "terminal-8", { ompSessionId: "omp-new", state: "running", runSeq: 1, lastEventAt: Date.now() + 5000 });
    const r = cli(w, ["wait-any", "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(r.code, 0, r.stderr);
    const first = r.lines.find((l) => l.cmd === "wait-any");
    assert.equal(first.event, "first");
    assert.equal(first.job, path.basename(a.dir));
    assert.equal(first.stillWatching, 1);
    assert.deepEqual(first.alsoReady, []);
    assert.equal(b.job().state, "dispatched", "the slower job is untouched");
  });

  test("wait-any with nothing dispatched says so and exits 0", () => {
    const w = world();
    const r = cli(w, ["wait-any"]);
    assert.equal(r.code, 0);
    assert.equal(r.last.event, "nothing-to-wait");
  });

  test("wait calls a follow-up dead at once when the OMP pid is gone though the run file still says idle", () => {
    const w = world();
    const j = initJob(w, "whenever");
    const gone = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(gone.status, 0);
    writeRun(w, "terminal-7", { state: "idle", runSeq: 2, pid: gone.pid });
    assert.equal(dispatch(w, j, "terminal-7", ["--mode", "followup"]).code, 0);
    const waited = cli(w, ["wait", "--job", j.dir, "--poll-ms", "30", "--timeout-min", "0.5"]);
    assert.equal(waited.code, 6, waited.stderr);
    assert.equal(waited.last.event, "worker-dead");
    assert.match(waited.last.why, /no longer exists/);
  });

  test("wait exits 5 and marks needs_input when the worker waits for the user", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    const r = settle(w, j, "terminal-7", { state: "waiting_user", lastTool: "ask" });
    assert.equal(r.code, 5);
    assert.equal(r.last.event, "needs-input");
    assert.equal(r.last.lastTool, "ask");
    assert.equal(j.job().state, "needs_input");
  });

  test("wait exits 6 and marks worker_dead when the worker's run file is gone long after dispatch", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    const aged = j.job();
    aged.rounds[0].dispatchedAt = Date.now() - 10 * 60000;
    fs.writeFileSync(path.join(j.dir, "job.json"), JSON.stringify(aged));
    const r = cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(r.code, 6);
    assert.equal(r.last.event, "worker-dead");
    assert.match(r.last.why, /run file gone/);
    assert.equal(j.job().state, "worker_dead");
    assert.equal(cli(w, ["wait", "--job", j.dir, "--timeout-min", "0.05"]).code, 6, "a second wait does not pretend the round settled");
    const verdict = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(verdict.code, 1);
    assert.match(verdict.stderr, /worker died/);
  });

  test("wait does not call a fresh dispatch dead while its run file is still being written", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    const r = cli(w, ["wait", "--job", j.dir, "--poll-ms", "20", "--timeout-min", "0.005"]);
    assert.equal(r.code, 3);
    assert.equal(r.last.event, "timeout");
  });

  test("a dead round can be followed by a new round to a fresh worker, which settles normally", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    const aged = j.job();
    aged.rounds[0].dispatchedAt = Date.now() - 10 * 60000;
    fs.writeFileSync(path.join(j.dir, "job.json"), JSON.stringify(aged));
    assert.equal(cli(w, ["wait", "--job", j.dir, "--timeout-min", "0.05"]).code, 6);
    const retryPrompt = path.join(j.dir, "retry.prompt.md");
    fs.writeFileSync(retryPrompt, "Tiep tuc viec cua vong 1 (issue 9282 Taiz whenever.myshopify.com SHEETWHEN), ghi report vao {{REPORT_PATH}}");
    assert.equal(dispatch(w, j, "terminal-8", ["--prompt", retryPrompt]).code, 0);
    const r = settle(w, j, "terminal-8");
    assert.equal(r.code, 0);
    assert.equal(j.job().state, "settled");
  });

  /**
   * The 29/11 incident shape: the worker's OMP is alive and `running` (its turn ended on a background job) but nothing
   * moved for `silentMs`. Returns the run file's lastEventAt.
   */
  function parkRound(w, j, worker, silentMs) {
    const job = j.job();
    job.rounds.at(-1).dispatchedAt = Date.now() - silentMs - 10 * 60000;
    fs.writeFileSync(path.join(j.dir, "job.json"), JSON.stringify(job));
    const lastEventAt = Date.now() - silentMs;
    writeRun(w, worker, { ompSessionId: "omp-new", state: "running", runSeq: 1, lastEventAt, lastTool: "bash", pid: process.pid });
    return lastEventAt;
  }
  /** An OMP sessions dir holding the transcript of run "omp-new", last written `agoMs` ago. */
  function transcript(w, lines, agoMs) {
    const sessions = fs.mkdtempSync(path.join(w.root, "sessions-"));
    fs.mkdirSync(path.join(sessions, "--E--Work-x--"));
    const file = path.join(sessions, "--E--Work-x--", "2026-11-29T16-00-00-000Z_omp-new.jsonl");
    fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    const at = (Date.now() - agoMs) / 1000;
    fs.utimesSync(file, at, at);
    return sessions;
  }
  const message = (role, stopReason) => ({ type: "message", message: { role, content: [], ...(stopReason ? { stopReason } : {}) } });

  test("wait exits 9 with a stalled event when the open round's worker goes silent, and repeats it only after another --stall-min", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    const lastEventAt = parkRound(w, j, "terminal-7", 20 * 60000);
    const sessions = fs.mkdtempSync(path.join(w.root, "sessions-"));
    const waitArgs = ["wait", "--job", j.dir, "--sessions-dir", sessions, "--poll-ms", "20"];
    const r = cli(w, [...waitArgs, "--timeout-min", "0.05"]);
    assert.equal(r.code, 9, r.stdout + r.stderr);
    assert.deepEqual(
      { ...r.last, note: undefined },
      { cmd: "wait", event: "stalled", job: j.job().job, round: 1, worker: "terminal-7", silentMin: 20, lastTool: "bash", lastEventAt, runState: "running", stallMin: 15, note: undefined },
      "no transcript: no turnEnded field",
    );
    assert.match(r.last.note, /worker-status\.mjs --terminal terminal-7/);
    const job = j.job();
    assert.equal(job.state, "dispatched", "the round stays open");
    assert.ok(job.rounds[0].stallNoticeAt > 0 && !job.rounds[0].settledAt && !job.rounds[0].deadAt);

    const rearmed = cli(w, [...waitArgs, "--timeout-min", "0.005"]);
    assert.equal(rearmed.code, 3, "a wait re-armed right after the notice does not repeat it");
    assert.equal(rearmed.last.event, "timeout");

    const later = j.job();
    later.rounds[0].stallNoticeAt = Date.now() - 16 * 60000;
    fs.writeFileSync(path.join(j.dir, "job.json"), JSON.stringify(later));
    const again = cli(w, [...waitArgs, "--timeout-min", "0.05"]);
    assert.equal(again.code, 9, "still silent another --stall-min after the notice");
    assert.equal(again.last.event, "stalled");

    const done = settle(w, j, "terminal-7");
    assert.equal(done.code, 0, "the stalled round still settles normally");
    assert.equal(done.last.event, "all-settled");
  });

  test("wait's stalled event says the worker ended its turn when its last assistant message stopped", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    parkRound(w, j, "terminal-7", 40 * 60000);
    const lines = [message("user"), message("assistant", "toolUse"), message("toolResult"), message("assistant", "stop"), { type: "custom_message", customType: "async-result" }];
    const sessions = transcript(w, lines, 36 * 60000);
    const r = cli(w, ["wait", "--job", j.dir, "--sessions-dir", sessions, "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(r.code, 9, r.stdout + r.stderr);
    assert.equal(r.last.silentMin, 36, "the transcript write is the last sign of life");
    assert.equal(r.last.turnEnded, true);
    assert.equal(r.last.stopReason, "stop");
  });

  test("--stall-min 0 turns the stall event off, a fresh transcript write is a sign of life, a bad value is a usage error", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    parkRound(w, j, "terminal-7", 20 * 60000);
    const quiet = fs.mkdtempSync(path.join(w.root, "sessions-"));
    const off = cli(w, ["wait", "--job", j.dir, "--sessions-dir", quiet, "--stall-min", "0", "--poll-ms", "20", "--timeout-min", "0.005"]);
    assert.equal(off.code, 3);
    assert.equal(off.last.event, "timeout");
    const busy = transcript(w, [message("assistant", "toolUse")], 0);
    const writing = cli(w, ["wait", "--job", j.dir, "--sessions-dir", busy, "--poll-ms", "20", "--timeout-min", "0.005"]);
    assert.equal(writing.code, 3, "the run file is 20 min old but the transcript was just written");
    const bad = cli(w, ["wait", "--job", j.dir, "--stall-min", "-1"]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /--stall-min/);
    assert.equal(j.job().rounds[0].stallNoticeAt, undefined);
  });

  test("wait-any passes --stall-min to every job's wait and exits 9 with the stalled job first", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    parkRound(w, j, "terminal-7", 6 * 60000);
    const sessions = fs.mkdtempSync(path.join(w.root, "sessions-"));
    const r = cli(w, ["wait-any", "--stall-min", "5", "--sessions-dir", sessions, "--poll-ms", "20", "--timeout-min", "0.05"]);
    assert.equal(r.code, 9, r.stdout + r.stderr);
    assert.equal(r.lines.find((l) => l.cmd === "wait")?.event, "stalled");
    assert.equal(r.lines.find((l) => l.cmd === "wait")?.stallMin, 5);
    const first = r.lines.find((l) => l.cmd === "wait-any");
    assert.equal(first.event, "first");
    assert.equal(first.exit, 9);
  });

  test("validate-report rejects a report older than dispatchedAt, then accepts a fresh one", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7").code, 0);
    const job = j.job();
    const rp = job.rounds[0].reportPath;

    fs.writeFileSync(rp, reportText(job, 1));
    const old = (job.rounds[0].dispatchedAt - 60000) / 1000;
    fs.utimesSync(rp, old, old);
    const stale = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(stale.code, 1);
    assert.equal(stale.last.valid, false);
    assert.match(stale.last.errors[0], /report mtime .* is older than dispatchedAt/);
    assert.equal(j.job().rounds[0].report.valid, false);
    assert.equal(j.job().state, "settled", "an invalid report does not advance the state");

    const fresh = Date.now() / 1000 + 1;
    fs.utimesSync(rp, fresh, fresh);
    const ok = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(ok.last.state, "reported");
    assert.deepEqual(j.job().rounds[0].report.required, ["sheet", "dashboard"]);
  });

  test("validate-report: missing file, malformed JSON, guard mismatch and unsettled round each give a precise error", () => {
    const w = world();
    const j = initJob(w, "whenever", ["--keys", "Rà theme: xác định section và chức năng tận dụng được, phần cần bổ sung"]);
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    const job = j.job();
    const rp = job.rounds[0].reportPath;
    const unsettled = cli(w, ["validate-report", "--job", j.dir]);
    assert.match(unsettled.last.errors.join("|"), /report file missing/);
    assert.match(unsettled.last.errors.join("|"), /not settled yet \(.+\); run: node scripts\/leader\/leader-job\.mjs wait --job /);

    assert.equal(settle(w, j, "terminal-7").code, 0);
    fs.writeFileSync(rp, "STATUS: DONE\n\n```json\n{ nope }\n```\n");
    const broken = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(broken.code, 1);
    assert.match(broken.last.errors[0], /fenced json block does not parse: /);

    fs.writeFileSync(rp, reportText(job, 1, { guard: { issueId: "1", host: "Taiz", shop: "x", sheetId: "SHEETWHEN" } }));
    const guard = cli(w, ["validate-report", "--job", j.dir]);
    assert.deepEqual(guard.last.errors, ['guard.issueId mismatch: report "1" vs job "9282"', 'guard.shop mismatch: report "x" vs job "whenever.myshopify.com"']);

    fs.writeFileSync(rp, reportText(job, 1, { sheet: { cells: [{ keyText: "Việc ngoài phạm vi", col: "Ghi chú", expect: "x" }] } }));
    const scope = cli(w, ["validate-report", "--job", j.dir]);
    assert.match(scope.last.errors[0], /outside scope\.keys/);
  });

  test("unsettledRoundError tells a running worker from a finished one the ledger missed", () => {
    const round = { n: 2 };
    assert.match(unsettledRoundError(round, "D:/j", { state: "running" }), /^round 2 is not settled yet \(the worker is still running\); run: node scripts\/leader\/leader-job\.mjs wait --job D:\/j$/);
    assert.match(unsettledRoundError(round, "D:/j", { state: "idle" }), /the worker is idle but the ledger has not seen it/);
    assert.match(unsettledRoundError(round, "D:/j", null), /its run file is missing/);
  });

  test("the report example in the rendered worker prompt is accepted by validate-report (template cannot drift from the validator)", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7").code, 0);
    const job = j.job();
    const rendered = fs.readFileSync(job.rounds[0].promptPath, "utf8");
    const m = /^([ \t]*)```json[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/m.exec(rendered);
    assert.ok(m, "prompt carries one json example block");
    const indent = m[1];
    const body = m[2].split("\n").map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l)).join("\n");
    const example = JSON.parse(body);
    // dispatch filled the per-round values, so the worker copies them verbatim
    assert.equal(example.job, job.job);
    assert.equal(example.key, job.slug);
    assert.equal(example.round, 1);
    const { checkedAt, ...guardValues } = example.guard;
    assert.deepEqual(guardValues, { issueId: "9282", host: "Taiz", shop: "whenever.myshopify.com", sheetId: "SHEETWHEN" });
    // the worker swaps the ISO placeholders for the times it really ran the guard and wrote the sheet
    example.guard.checkedAt = "2026-11-24T10:00:00Z";
    example.sheet.writtenAt = "2026-11-24T10:05:00Z";
    assert.ok(checkedAt, "the template asks for guard.checkedAt");
    // a worker only swaps the "..." / "<...>" placeholders for real content
    const task = "Rà theme: xác định section và chức năng tận dụng được, phần cần bổ sung";
    example.sheet.cells[0].keyText = task;
    example.sheet.cells[0].expect = "Em đã làm";
    example.sheet.skipped[0].keyText = "Bảo toàn dữ liệu sản phẩm, biến thể, tồn kho, giá, luồng thanh toán và các URL đang dùng";
    assert.equal(example.sheet.cells[0].col, "Ghi chú");
    fs.writeFileSync(job.rounds[0].reportPath, `STATUS: ${example.status}\n\ntóm tắt\n\n\`\`\`json\n${JSON.stringify(example, null, 2)}\n\`\`\`\n`);
    const r = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(r.code, 0, `${r.stderr}\n${JSON.stringify(r.last?.errors)}`);
    assert.equal(r.last.valid, true);
    assert.deepEqual(r.last.errors, []);
    // a stale name from the old example would be rejected as a missing claim field
    const stale = JSON.parse(JSON.stringify(example));
    stale.sheet.cells[0].key = stale.sheet.cells[0].keyText;
    delete stale.sheet.cells[0].keyText;
    fs.writeFileSync(job.rounds[0].reportPath, `STATUS: DONE\n\n\`\`\`json\n${JSON.stringify(stale, null, 2)}\n\`\`\`\n`);
    assert.match(cli(w, ["validate-report", "--job", j.dir]).last.errors.join("|"), /keyText must be the task text/);
  });

  test("the minimal NEEDS_INPUT example in the worker prompt is accepted, and an unsettled round names the wait command", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    const job = j.job();
    const unsettled = cli(w, ["validate-report", "--job", j.dir]);
    assert.ok(unsettled.last.errors.join("|").includes(`leader-job.mjs wait --job ${j.dir}`), unsettled.last.errors.join("|"));
    assert.equal(settle(w, j, "terminal-7").code, 0);
    const rendered = fs.readFileSync(job.rounds[0].promptPath, "utf8");
    const blocks = [...rendered.matchAll(/^[ \t]*```json[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/gm)];
    const example = JSON.parse(blocks[1][1]);
    assert.equal(example.status, "NEEDS_INPUT");
    example.needsInput = { question: "Cần quyết định?", options: ["a", "b"] };
    fs.writeFileSync(job.rounds[0].reportPath, `STATUS: NEEDS_INPUT\n\nvướng\n\n\`\`\`json\n${JSON.stringify(example, null, 2)}\n\`\`\`\n`);
    const r = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(r.code, 0, `${r.stderr}\n${JSON.stringify(r.last?.errors)}`);
  });

  test("validate-report accepts a json fence indented by up to 3 spaces (the template example is indented) and rejects 4", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7").code, 0);
    const job = j.job();
    const indentBy = (text, pad) => text.replace(/```json\r?\n([\s\S]*?)\r?\n```/, (_, body) => `${pad}\`\`\`json\n${body.split("\n").map((l) => pad + l).join("\n")}\n${pad}\`\`\``);
    const plain = reportText(job, 1);
    const three = indentBy(plain, "   ");
    assert.notEqual(three, plain);
    fs.writeFileSync(job.rounds[0].reportPath, three);
    const ok = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(ok.code, 0, `${ok.stderr}\n${JSON.stringify(ok.last?.errors)}`);
    assert.equal(ok.last.valid, true);
    fs.writeFileSync(job.rounds[0].reportPath, indentBy(plain, "    "));
    const four = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(four.code, 1);
    assert.match(four.last.errors.join("|"), /no fenced ```json block found/);
  });

  test("no template mentions the retired report field names", () => {
    for (const f of ["worker-header.md", "close-followup.md"]) {
      const t = fs.readFileSync(path.join(REPO, "scripts", "leader", "templates", f), "utf8");
      for (const stale of ["filesChanged", "commentPosted", "stageSet", '"key": "<']) assert.ok(!t.includes(stale), `${f} still contains ${stale}`);
    }
  });

  test("a NEEDS_INPUT report moves the job to needs_input", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7").code, 0);
    const job = j.job();
    fs.writeFileSync(job.rounds[0].reportPath, reportText(job, 1, { status: "NEEDS_INPUT", notChecked: undefined, needsInput: { question: "Theme live, push?", options: ["Có", "Không"] } }));
    const r = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.state, "needs_input");
  });
});

describe("full lifecycle: verify, approve, close round, close", () => {
  test("Whenever round 1 end to end through the CLI", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7").code, 0);
    let job = j.job();

    const claimed = claimsFromDiff(fixture("whenever-before.csv"), fixture("whenever-after.csv"), WHENEVER_COLS);
    fs.writeFileSync(job.rounds[0].reportPath, reportText(job, 1, { sheet: { cells: claimed } }));
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);

    const current = path.join(w.root, "current.csv");
    fs.writeFileSync(current, fixture("whenever-after.csv"));
    const vs = cli(w, ["verify-sheet", "--job", j.dir, "--round", "1", "--current-file", current]);
    assert.equal(vs.code, 0, vs.stderr);
    assert.equal(vs.last.status, "PASS");
    assert.equal(vs.last.changedCells, 17);
    assert.equal(vs.last.claimed, 17);
    assert.equal(vs.last.outstandingDevRows.length, 4);
    assert.deepEqual(vs.last.missing, ["dashboard"]);
    assert.equal(j.job().state, "reported", "dashboard still unverified");

    // approve and close are refused before verification completes
    assert.equal(cli(w, ["approve", "--job", j.dir]).code, 4);
    assert.equal(cli(w, ["close", "--job", j.dir]).code, 4, "close refuses without approval");

    const rec = cli(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS", "--note", "1 comment, Stage Feedback"]);
    assert.equal(rec.code, 0);
    assert.equal(rec.last.state, "verified");
    assert.equal(j.job().rounds[0].verification.dashboard.notes[0], "1 comment, Stage Feedback");

    // outstanding Dev rows block approval unless the user accepts them
    const refused = cli(w, ["approve", "--job", j.dir]);
    assert.equal(refused.code, 4);
    assert.match(refused.stderr, /4 Dev rows are still outstanding/);
    assert.equal(j.job().state, "verified");
    assert.equal(cli(w, ["approve", "--job", j.dir, "--allow-outstanding"]).code, 0);
    assert.equal(j.job().state, "user-approved");
    assert.equal(cli(w, ["close", "--job", j.dir]).code, 4, "approved but no verified close round");

    // close round: prompt is generated, worker marks Done, Leader verifies the dashboard
    const d = cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--kind", "close"]);
    assert.equal(d.code, 0, d.stderr);
    assert.equal(d.last.round, 2);
    assert.equal(d.last.mode, "followup");
    assert.equal(j.job().state, "dispatched");
    const closePrompt = fs.readFileSync(d.last.promptPath, "utf8");
    assert.ok(closePrompt.includes(`APPROVAL_TOKEN: ${j.job().approval.closeToken}`) && closePrompt.includes("quickUpdate(<rowNumber>,'Done')"));
    assert.ok(closePrompt.includes(d.last.reportPath));
    assert.equal(settle(w, j, "terminal-7", { runSeq: 2, ompSessionId: "omp-new", lastEventAt: Date.now() + 6000 }).code, 0);
    job = j.job();
    fs.writeFileSync(job.rounds[1].reportPath, reportText(job, 2, { sheet: undefined, closeToken: job.approval.closeToken, dashboard: { commentsAdded: 0, stageBefore: "Feedback", stageAfter: "Done" } }));
    const vr = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(vr.code, 0, vr.stderr);
    assert.deepEqual(j.job().rounds[1].report.required, ["dashboard"]);
    const rec2 = cli(w, ["record", "--job", j.dir, "--round", "2", "--kind", "dashboard", "--status", "PASS", "--note", "Stage Done by id"]);
    assert.equal(rec2.last.state, "user-approved");
    assert.ok(j.job().closeVerifiedAt > 0);
    const stuck = cli(w, ["close", "--job", j.dir]);
    assert.equal(stuck.code, 4, "the worker terminal is still open");
    assert.match(stuck.stderr, /terminal-7/);
    assert.equal(j.job().state, "user-approved");
    fs.rmSync(path.join(w.runs, "terminal-7.json"));
    const closed = cli(w, ["close", "--job", j.dir]);
    assert.equal(closed.code, 0, closed.stderr);
    assert.equal(j.job().state, "closed");
    assert.equal(cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--kind", "followup", "--prompt", "x"]).code, 4, "closed jobs take no more rounds");
  });

  test("a later round that edits no cell is not charged with the cells an earlier verified round claimed", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7").code, 0);
    let job = j.job();
    const claimed = claimsFromDiff(fixture("whenever-before.csv"), fixture("whenever-after.csv"), WHENEVER_COLS);
    fs.writeFileSync(job.rounds[0].reportPath, reportText(job, 1, { sheet: { cells: claimed } }));
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);
    const current = path.join(w.root, "current.csv");
    fs.writeFileSync(current, fixture("whenever-after.csv"));
    assert.equal(cli(w, ["verify-sheet", "--job", j.dir, "--round", "1", "--current-file", current]).last.status, "PASS");

    const prompt = path.join(w.root, "round2.md");
    fs.writeFileSync(prompt, "Vòng kiểm, không ghi sheet. issue 9282 host Taiz.\nGhi report vào {{REPORT_PATH}}\n");
    const d = dispatch(w, j, "terminal-7", ["--kind", "followup", "--prompt", prompt]);
    assert.equal(d.code, 0, d.stderr);
    assert.equal(settle(w, j, "terminal-7", { runSeq: 2 }).code, 0);
    job = j.job();
    fs.writeFileSync(job.rounds[1].reportPath, reportText(job, 2, { dashboard: { commentsAdded: 0, stageBefore: "Feedback", stageAfter: "Feedback" } }));
    assert.equal(cli(w, ["validate-report", "--job", j.dir, "--round", "2"]).code, 0);
    const vs = cli(w, ["verify-sheet", "--job", j.dir, "--round", "2", "--current-file", current]);
    assert.equal(vs.code, 0, vs.stderr);
    assert.equal(vs.last.status, "PASS");
    assert.equal(vs.last.foreign, 0);
    assert.equal(vs.last.changedCells, 0);
  });

  test("a FAIL sheet verification keeps the job in reported; UNREADABLE via a missing file", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7").code, 0);
    const job = j.job();
    const task = "Rà theme: xác định section và chức năng tận dụng được, phần cần bổ sung";
    fs.writeFileSync(job.rounds[0].reportPath, reportText(job, 1, { sheet: { cells: [{ keyText: task, col: "Ghi chú", expect: "Em đã làm" }] } }));
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);

    const same = path.join(w.root, "same.csv");
    fs.writeFileSync(same, fixture("whenever-before.csv"));
    const fail = cli(w, ["verify-sheet", "--job", j.dir, "--current-file", same]);
    assert.equal(fail.code, 1);
    assert.equal(fail.last.status, "FAIL");
    assert.match(fail.last.notes[0], /claimed but unchanged/);

    const unreadable = cli(w, ["verify-sheet", "--job", j.dir, "--current-file", path.join(w.root, "nope.csv")]);
    assert.equal(unreadable.code, 1);
    assert.equal(unreadable.last.status, "UNREADABLE");
    assert.notEqual(j.job().state, "verified");
    assert.equal(cli(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS"]).last.state, "reported");
  });

  test("status lists only this Leader's open jobs and says what blocks them", () => {
    const w = world();
    const a = initJob(w, "whenever");
    initJob(w, "seahorse", ["--leader", "terminal-2"]);
    assert.equal(dispatch(w, a, "terminal-7").code, 0);
    const s = cli(w, ["status"]);
    assert.equal(s.code, 0);
    const rows = s.lines.filter((l) => l.job);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, "dispatched");
    assert.equal(rows[0].rounds, 1);
    assert.match(rows[0].blocking, /worker terminal-7 running round 1/);
    assert.equal(s.last.jobs, 1);
    const other = cli(w, ["status", "--leader", "terminal-2"]).lines.filter((l) => l.job);
    assert.equal(other.length, 1);
    assert.equal(other[0].state, "open");
    assert.equal(cli(w, ["close", "--job", a.dir, "--force"]).code, 0);
    assert.equal(cli(w, ["status"]).lines.filter((l) => l.job).length, 0, "closed jobs are hidden");
    assert.equal(cli(w, ["status", "--all"]).lines.filter((l) => l.job).length, 1);
  });
});

describe("worker terminals are not left behind", () => {
  const runFile = (w, terminal) => path.join(w.runs, `${terminal}.json`);

  /** Round n to `worker` with a throwaway followup prompt; mode followup so the guard values are not demanded. */
  function dispatchTo(w, j, worker) {
    const prompt = path.join(j.dir, `r${j.job().rounds.length + 1}.test.md`);
    fs.writeFileSync(prompt, "Làm tiếp. Report: {{REPORT_PATH}}\n");
    return cli(w, ["dispatch", "--job", j.dir, "--worker", worker, "--kind", "followup", "--mode", "followup", "--prompt", prompt]);
  }

  /** Round 1 settled on terminal-7, whose OMP stays open and idle. */
  function settledOnSeven(w) {
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7").code, 0);
    return j;
  }

  test("a round sent to a new terminal names the replaced worker that is still open", () => {
    const w = world();
    const j = settledOnSeven(w);
    const d = dispatchTo(w, j, "terminal-8");
    assert.equal(d.code, 0, d.stderr);
    assert.deepEqual(d.last.closeNow, ["terminal-7"]);
    assert.deepEqual(d.last.replacedStillRunning, []);
    assert.match(d.last.note, /terminal\.close/);
  });

  test("a replaced worker that is still running is not offered for closing yet", () => {
    const w = world();
    const j = settledOnSeven(w);
    writeRun(w, "terminal-7", { state: "running", runSeq: 2, ompSessionId: "omp-new", lastEventAt: Date.now() + 6000 });
    const d = dispatchTo(w, j, "terminal-8");
    assert.equal(d.code, 0, d.stderr);
    assert.deepEqual(d.last.closeNow, []);
    assert.deepEqual(d.last.replacedStillRunning, ["terminal-7"]);
  });

  test("a round sent to the same terminal replaces nobody", () => {
    const w = world();
    const j = settledOnSeven(w);
    const d = dispatchTo(w, j, "terminal-7");
    assert.equal(d.code, 0, d.stderr);
    assert.equal("closeNow" in d.last, false);
  });

  test("status flags a replaced worker as leaked and never the worker the job still talks to", () => {
    const w = world();
    const j = settledOnSeven(w);
    assert.equal(dispatchTo(w, j, "terminal-8").code, 0);
    writeRun(w, "terminal-8", { state: "running", runSeq: 1, ompSessionId: "omp-8", lastEventAt: Date.now() + 7000 });
    const s = cli(w, ["status"]);
    const row = s.lines.find((l) => l.job);
    assert.deepEqual(row.leakedWorkers, ["terminal-7"]);
    assert.deepEqual(row.liveWorkers.map((x) => [x.terminal, x.current]), [["terminal-7", false], ["terminal-8", true]]);
    assert.equal(s.last.leakedWorkers, 1);
    assert.match(s.last.note, /terminal\.close/);
  });

  test("a closed job whose worker terminal is still open stays in status until that terminal closes", () => {
    const w = world();
    const j = initJob(w, "whenever");
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(cli(w, ["close", "--job", j.dir, "--force"]).code, 0, "no run file yet, so no live worker");
    writeRun(w, "terminal-7", { state: "idle", runSeq: 1 });
    const row = cli(w, ["status"]).lines.find((l) => l.job);
    assert.equal(row.state, "closed");
    assert.deepEqual(row.leakedWorkers, ["terminal-7"]);
    assert.match(row.blocking, /terminal-7/);
    fs.rmSync(runFile(w, "terminal-7"));
    assert.equal(cli(w, ["status"]).lines.filter((l) => l.job).length, 0);
  });

  test("close refuses while any earlier worker of the job is open, and --keep-workers records the choice", () => {
    const w = world();
    const j = settledOnSeven(w);
    assert.equal(dispatchTo(w, j, "terminal-8").code, 0);
    const refused = cli(w, ["close", "--job", j.dir, "--force"]);
    assert.equal(refused.code, 4);
    assert.match(refused.stderr, /terminal-7/);
    assert.equal(j.job().state, "dispatched");
    const kept = cli(w, ["close", "--job", j.dir, "--force", "--keep-workers"]);
    assert.equal(kept.code, 0, kept.stderr);
    assert.deepEqual(kept.last.leftOpen, ["terminal-7"]);
    assert.equal(j.job().workersKept, true);
    assert.equal(cli(w, ["status"]).lines.filter((l) => l.job).length, 0, "a worker kept on purpose is not a leak");
  });

  test("a terminal that another unfinished job of the same Leader still uses is neither a leak nor a close blocker", () => {
    const w = world();
    const a = settledOnSeven(w);
    const b = initJob(w, "seahorse");
    assert.equal(dispatch(w, b, "terminal-7").code, 0, "the idle worker is reused for the second job");
    const d = dispatchTo(w, a, "terminal-8");
    assert.equal(d.code, 0, d.stderr);
    assert.equal("closeNow" in d.last, false, "terminal-7 still serves job b");
    assert.deepEqual(cli(w, ["status", "--job", a.dir]).lines.find((l) => l.job).leakedWorkers, []);
    assert.equal(cli(w, ["close", "--job", a.dir, "--force"]).code, 0);
  });
});

describe("sheet-less and gid-less jobs", () => {
  test("sheetExportUrl exports the first tab without a gid and a named tab with one", () => {
    assert.equal(sheetExportUrl("ABC", undefined, 7), "https://docs.google.com/spreadsheets/d/ABC/export?format=csv&t=7");
    assert.equal(sheetExportUrl("ABC", null, 7), "https://docs.google.com/spreadsheets/d/ABC/export?format=csv&t=7");
    assert.equal(sheetExportUrl("ABC", "957883403", 7), "https://docs.google.com/spreadsheets/d/ABC/export?format=csv&gid=957883403&t=7");
    assert.equal(sheetExportUrl("ABC", "0", 7), "https://docs.google.com/spreadsheets/d/ABC/export?format=csv&gid=0&t=7", "gid 0 is a real tab id");
  });

  test("init without --gid records gid null and tells the worker the first tab is meant", () => {
    const w = world();
    const snap = path.join(w.root, "s.csv");
    fs.writeFileSync(snap, fixture("seahorse-before.csv"));
    const r = cli(w, ["init", "--slug", "nogid", "--issue-id", "5", "--shop", "s.example", "--sheet", "SHEETX", "--snapshot-file", snap]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.gid, null);
    const job = JSON.parse(fs.readFileSync(path.join(r.last.jobDir, "job.json"), "utf8"));
    assert.equal(job.subject.gid, null);
    const prompt = fs.readFileSync(path.join(r.last.jobDir, "nogid.prompt.md"), "utf8");
    assert.ok(prompt.includes("SHEETX") && prompt.includes("tab đầu tiên"));
    assert.deepEqual([...new Set(prompt.match(/\{\{[A-Z_]+\}\}/g))], ["{{TASK}}"]);
  });

  test("--no-sheet writes a header-only stub, a sheet-free prompt, and refuses sheet flags", () => {
    const w = world();
    const r = cli(w, ["init", "--slug", "nosheet", "--issue-id", "296", "--shop", "seahorse-2.myharavan.com", "--no-sheet", "--profile", "sheet-only"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.noSheet, true);
    assert.equal(r.last.dataRows, 0);
    const dir = r.last.jobDir;
    const job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
    assert.equal(job.subject.noSheet, true);
    assert.equal(job.subject.sheetId, "");
    assert.equal(job.subject.gid, null);
    assert.equal(fs.readFileSync(path.join(dir, "snapshot-before.csv"), "utf8"), "Stage,Mô tả,Dev note kết quả\n");
    const prompt = fs.readFileSync(path.join(dir, "nosheet.prompt.md"), "utf8");
    assert.ok(prompt.includes("KHÔNG có Google Sheet"));
    assert.ok(!prompt.includes('"sheet": {') && !prompt.includes("Ghi sheet (nếu"));
    assert.deepEqual([...new Set(prompt.match(/\{\{[A-Z_]+\}\}/g))], ["{{TASK}}"]);

    const mixed = cli(w, ["init", "--slug", "mix", "--issue-id", "1", "--shop", "s", "--no-sheet", "--sheet", "X"]);
    assert.equal(mixed.code, 2);
    assert.match(mixed.stderr, /--no-sheet cannot be combined/);
  });

  test("verify-sheet reports N/A (never PASS), the sheet is not required, and claimed cells are refused", () => {
    const w = world();
    const init = cli(w, ["init", "--slug", "nosheet", "--issue-id", "296", "--shop", "s.example", "--no-sheet", "--profile", "sheet-only"]);
    assert.equal(init.code, 0, init.stderr);
    const j = { dir: init.last.jobDir, job: () => JSON.parse(fs.readFileSync(path.join(init.last.jobDir, "job.json"), "utf8")) };
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7").code, 0);
    let job = j.job();

    fs.writeFileSync(job.rounds[0].reportPath, reportText(job, 1, { sheet: { cells: [{ keyText: "x", col: "Dev note kết quả", expect: "y" }] } }));
    const refused = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /no sheet/);

    fs.writeFileSync(job.rounds[0].reportPath, reportText(job, 1, { sheet: undefined }));
    const vr = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(vr.code, 0, vr.stderr);
    job = j.job();
    assert.ok(!job.rounds[0].report.required.includes("sheet"));

    const vs = cli(w, ["verify-sheet", "--job", j.dir]);
    assert.equal(vs.code, 0, vs.stderr);
    assert.equal(vs.last.status, "N/A");
    assert.equal(vs.last.applicable, false);
    assert.notEqual(vs.last.status, "PASS");
    assert.deepEqual(vs.last.missing, ["dashboard"]);
    assert.equal(j.job().state, "reported");

    const rec = cli(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS"]);
    assert.equal(rec.last.state, "verified");
  });

  test("a sheet-less job whose report carries no dashboard block still needs the dashboard check before it is verified", () => {
    const w = world();
    const init = cli(w, ["init", "--slug", "nosheet", "--issue-id", "296", "--shop", "s.example", "--no-sheet", "--profile", "sheet-only"]);
    assert.equal(init.code, 0, init.stderr);
    const j = { dir: init.last.jobDir, job: () => JSON.parse(fs.readFileSync(path.join(init.last.jobDir, "job.json"), "utf8")) };
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7").code, 0);
    const job = j.job();

    fs.writeFileSync(job.rounds[0].reportPath, reportText(job, 1, { sheet: undefined, dashboard: undefined }));
    const vr = cli(w, ["validate-report", "--job", j.dir]);
    assert.equal(vr.code, 0, vr.stderr);
    assert.deepEqual(j.job().rounds[0].report.required, ["dashboard"]);

    const vs = cli(w, ["verify-sheet", "--job", j.dir]);
    assert.equal(vs.code, 0, vs.stderr);
    assert.equal(vs.last.state, "reported", "the N/A sheet verdict alone must not verify the job");
    assert.deepEqual(vs.last.missing, ["dashboard"]);
    assert.equal(j.job().rounds[0].verification.sheet.outstandingDevRows, undefined, "N/A is not 'no rows outstanding'");

    const rec = cli(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS"]);
    assert.equal(rec.last.state, "verified");
  });

  test("a report that requires no independent check is never verified", () => {
    const w = world();
    const init = cli(w, ["init", "--slug", "nosheet", "--issue-id", "296", "--shop", "s.example", "--no-sheet", "--profile", "sheet-only"]);
    assert.equal(init.code, 0, init.stderr);
    const j = { dir: init.last.jobDir, job: () => JSON.parse(fs.readFileSync(path.join(init.last.jobDir, "job.json"), "utf8")) };
    assert.equal(dispatch(w, j, "terminal-7").code, 0);
    assert.equal(settle(w, j, "terminal-7").code, 0);
    const job = j.job();
    fs.writeFileSync(job.rounds[0].reportPath, reportText(job, 1, { sheet: undefined }));
    assert.equal(cli(w, ["validate-report", "--job", j.dir]).code, 0);
    const stored = j.job();
    stored.rounds[0].report.required = [];
    fs.writeFileSync(path.join(j.dir, "job.json"), JSON.stringify(stored, null, 2));

    const rec = cli(w, ["record", "--job", j.dir, "--round", "1", "--kind", "dashboard", "--status", "PASS"]);
    assert.equal(rec.last.state, "reported");
    assert.deepEqual(rec.last.missing, ["at least one independent check"]);
  });
});

describe("probes and cli surface", () => {
  test("every probe compiles as one expression, with injected globals and no leading comments", () => {
    const w = world();
    for (const [name, extra] of [
      ["themeId", []],
      ["overflow", []],
      ["element-rect", ["--selector", ".card img", "--limit", "3"]],
      ["dashboard-issue", ["--id", "42"]],
    ]) {
      const r = cli(w, ["probe", "--name", name, ...extra]);
      assert.equal(r.code, 0, `${name}: ${r.stderr}`);
      const expr = r.last.expression;
      assert.ok(!expr.includes("// "), `${name} comment stripped`);
      assert.doesNotThrow(() => new vm.Script(expr), name);
    }
    assert.equal(cli(w, ["probe", "--name", "element-rect"]).code, 2);
    assert.equal(cli(w, ["probe", "--name", "dashboard-issue"]).code, 2);
    assert.equal(cli(w, ["probe", "--name", "nope"]).code, 2);
  });

  test("dashboard-issue finds by stable id, not by row number", async () => {
    const w = world();
    const expr = cli(w, ["probe", "--name", "dashboard-issue", "--id", "77"]).last.expression;
    const originalFeedback = [
      { id: 12, rowNumber: 77, host: "Quốc", shop: "other.shop", stage: "Feedback" },
      { id: 77, rowNumber: 289, host: "Taiz", shop: "seahorse-2.myharavan.com", stage: "Done", deadline: "2026-10-31", tags: "haravan", comments: [{ text: "Em đã fix ạ" }, { text: "Cập nhật lần hai: đã gỡ nút" }] },
    ];
    const ctx = vm.createContext({ window: {}, originalFeedback, setTimeout });
    const out = await vm.runInContext(expr, ctx);
    assert.equal(out.found, true);
    assert.equal(out.host, "Taiz");
    assert.equal(out.rowNumber, 289);
    assert.equal(out.stage, "Done");
    assert.equal(out.commentCount, 2);
    assert.equal(out.lastCommentHead, "Cập nhật lần hai: đã gỡ nút");
    const miss = await vm.runInContext(cli(w, ["probe", "--name", "dashboard-issue", "--id", "5"]).last.expression, ctx);
    assert.deepEqual({ found: miss.found, total: miss.total }, { found: false, total: 2 });
  });

  test("overflow and themeId probes run against a minimal DOM stub", () => {
    const w = world();
    const doc = {
      documentElement: { clientWidth: 375, scrollWidth: 420 },
      body: { scrollWidth: 420 },
      querySelectorAll: () => [{ getBoundingClientRect: () => ({ width: 500, height: 10, right: 520 }), tagName: "DIV", id: "wide", className: "x" }],
    };
    const ctx = vm.createContext({ document: doc, innerWidth: 375, getComputedStyle: () => ({ position: "static", visibility: "visible", display: "block" }) });
    const o = vm.runInContext(cli(w, ["probe", "--name", "overflow"]).last.expression, ctx);
    return Promise.resolve(o).then((r) => {
      assert.equal(r.hasHorizontalOverflow, true);
      assert.equal(r.overflowPx, 45);
      assert.equal(r.offenders[0].id, "wide");
      const tctx = vm.createContext({ location: { href: "https://x.test/?themeid=5", search: "?themeid=5" }, Shopify: { theme: { id: 5, name: "Dev", role: "unpublished" } }, URLSearchParams });
      return Promise.resolve(vm.runInContext(cli(w, ["probe", "--name", "themeId"]).last.expression, tctx)).then((t) => {
        assert.equal(t.platform, "shopify");
        assert.equal(t.theme.id, 5);
        assert.equal(t.requested, "5");
      });
    });
  });

  test("--help documents exit codes; unknown commands and missing flags exit 2", () => {
    const w = world();
    const h = cli(w, ["--help"]);
    assert.equal(h.code, 0);
    assert.match(h.stdout, /Exit codes: 0 ok \| 1 check failed/);
    assert.match(h.stdout, /5 worker is waiting for the user/);
    const unk = cli(w, ["frobnicate"]);
    assert.equal(unk.code, 2);
    assert.match(unk.stderr, /unknown command/);
    assert.equal(cli(w, ["wait"]).code, 2);
    assert.equal(cli(w, ["wait", "--job", path.join(w.root, "missing")]).code, 2);
    assert.deepEqual([...parseArgv(["dispatch", "--job=a", "--allow-busy", "--note", "x", "--note", "y"]).flags.entries()], [["job", ["a"]], ["allow-busy", [true]], ["note", ["x", "y"]]]);
  });
});
