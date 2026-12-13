// leader-job-compact-report.test.mjs - verifies that rendered worker prompts (work feedback/adhoc, brief,
// hand-written followup, review, close) instruct compact non-repetitive leader-report/1 output while preserving
// every required contract field, and that real lint-report / validate-report / worker done accept both compact
// and legacy reports while rejecting missing required fields.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { cleanup, cli, dispatch, initJob, reportText, settle, verifiedJob, world, writeRun } from "./leader-job-cli-helpers.mjs";
import { isAdhocInlineShortcutEligible, isNoThemeIdTokenProbe, writeReportNoClobber } from "../../scripts/leader/worker-protocol.mjs";

after(cleanup);

function compactReport(obj, prose = "") {
  const head = prose ? `STATUS: ${obj.status}\n${prose}\n` : `STATUS: ${obj.status}\n`;
  return `${head}\`\`\`json\n${JSON.stringify(obj, null, 2)}\n\`\`\`\n`;
}

function assertCompactBudget(rendered, { includeWordBudget = true } = {}) {
  assert.match(rendered, /không prose/i);
  assert.match(rendered, /tối đa 1 câu ngoài JSON chỉ khi thực sự cần/i);
  assert.match(rendered, /summary.*≤160 ký tự/i);
  assert.match(rendered, /không tạo báo cáo thứ hai trong JSON/i);
  assert.match(rendered, /lệnh→số đo \+ vị trí/i);
  assert.match(rendered, /1–3 dòng/i);
  assert.match(rendered, /không nhắc việc không được giao/i);
  assert.match(rendered, /kết thúc chat 1 dòng/i);
  if (includeWordBudget) {
    assert.match(rendered, /80–120 từ/i);
    assert.match(rendered, /không cắt bằng chứng/i);
    assert.match(rendered, /không điều tra lại để kể lại/i);
  }
}

describe("rendered worker prompts carry compact report guidance without dropping required contracts", () => {
  test("feedback work prompt (standard brief & --brief none) keeps GUARD/handover/notChecked/lint, avoids brief duplication, and sets tight JSON budget", () => {
    const w = world();
    const r = cli(w, ["init", "--slug", "fb-compact", "--issue-id", "77", "--shop", "shop.example", "--no-sheet"]);
    assert.equal(r.code, 0, r.stderr);
    const dir = r.last.jobDir;
    const promptPath = r.last.promptPath;
    fs.writeFileSync(promptPath, fs.readFileSync(promptPath, "utf8").replace("{{TASK}}", "Sửa lỗi padding nút mua trên mobile."));

    writeRun(w, "terminal-7", { runSeq: 0, state: "idle" });
    const d = cli(w, ["dispatch", "--job", dir, "--worker", "terminal-7", "--prompt", promptPath, "--tier", "standard"]);
    assert.equal(d.code, 0, d.stderr);

    const rendered = fs.readFileSync(promptPath, "utf8");
    assert.match(rendered, /# GUARD/);
    assert.match(rendered, /handover/);
    assert.match(rendered, /notChecked/);
    assert.match(rendered, /lint-report/);
    assertCompactBudget(rendered);

    // round-brief stays concise and does not duplicate the full format rules from # Report
    const briefMatch = rendered.match(/<!-- leader-brief:start -->([\s\S]*?)<!-- leader-brief:end -->/);
    assert.ok(briefMatch, "standard dispatch should inject round-brief");
    assert.match(briefMatch[1], /không điều tra lại để kể lại/i);
    assert.doesNotMatch(briefMatch[1], /lệnh→số đo/);
    assert.doesNotMatch(briefMatch[1], /≤160 ký tự/);

    // --brief none removes round-brief while rendered prompt still carries the full report budget
    const r2 = cli(w, ["init", "--slug", "fb-nobrief", "--issue-id", "78", "--shop", "shop.example", "--no-sheet"]);
    assert.equal(r2.code, 0, r2.stderr);
    fs.writeFileSync(r2.last.promptPath, fs.readFileSync(r2.last.promptPath, "utf8").replace("{{TASK}}", "Kiểm tra layout header."));
    writeRun(w, "terminal-8", { runSeq: 0, state: "idle" });
    const d2 = cli(w, ["dispatch", "--job", r2.last.jobDir, "--worker", "terminal-8", "--prompt", r2.last.promptPath, "--tier", "standard", "--brief", "none"]);
    assert.equal(d2.code, 0, d2.stderr);
    const renderedNoBrief = fs.readFileSync(r2.last.promptPath, "utf8");
    assert.doesNotMatch(renderedNoBrief, /leader-brief:start/);
    assertCompactBudget(renderedNoBrief);
  });

  test("adhoc work prompt + agy launcher carry tight report budget without 'ghi báo cáo đầy đủ' contradiction", () => {
    const w = world();
    const r = cli(w, ["init", "--kind", "adhoc", "--slug", "ad-compact", "--title", "Compact adhoc"]);
    assert.equal(r.code, 0, r.stderr);
    const dir = r.last.jobDir;
    const promptPath = r.last.promptPath;
    fs.writeFileSync(promptPath, fs.readFileSync(promptPath, "utf8").replace("{{TASK}}", "Chạy lại gate qa_validate."));

    writeRun(w, "terminal-7", { runSeq: 0, state: "idle" });
    const d = cli(w, ["dispatch", "--job", dir, "--worker", "terminal-7", "--cli", "agy", "--prompt", promptPath, "--tier", "mechanical"]);
    assert.equal(d.code, 0, d.stderr);

    const rendered = fs.readFileSync(promptPath, "utf8");
    assert.ok(!rendered.includes("# GUARD"), "adhoc prompt must still omit feedback GUARD");
    assert.match(rendered, /notChecked/);
    assert.match(rendered, /lint-report/);
    assert.match(rendered, /worker done/);
    assert.match(rendered, /`setup`, `scout`, `implement`, `test`, `commit`/);
    assertCompactBudget(rendered);
    assert.doesNotMatch(rendered, /tóm tắt ngắn \(≤600 ký tự\), file đã sửa, bằng chứng, rồi ĐÚNG MỘT khối/);

    const launcher = fs.readFileSync(d.last.launcherPath, "utf8");
    assert.ok(launcher.includes(promptPath), "launcher should reference promptPath");
    assert.ok(launcher.includes(d.last.reportPath), "launcher should reference reportPath");
    assert.doesNotMatch(launcher, /ghi báo cáo đầy đủ/i);
    assert.match(launcher, /mẫu gọn đủ chứng cứ/i);
    assert.match(launcher, /1 lệnh worker done/i);
    assert.match(launcher, /không write_file trước/i);

    // AGY adhoc read-only shortcut appears ONCE with pre-filled PowerShell single-quoted paths and rules
    const shortcutCmds = rendered.match(/leader-job\.mjs worker done --job /g) ?? [];
    assert.equal(shortcutCmds.length, 1, "AGY adhoc prompt must contain exactly one pre-filled worker done command");
    assert.ok(rendered.includes(`--job '${dir.replace(/\\/g, "/")}' --round 1 --outcome succeeded --report '${d.last.reportPath.replace(/\\/g, "/")}' --no-files --summary '`), "shortcut must pre-fill job, round, report with PowerShell single quotes");
    assert.match(rendered, /KHÔNG gọi `write_file` tạo report trước/);
    assert.match(rendered, /KHÔNG chạy `lint-report`/);
    assert.match(rendered, /KHÔNG gọi `worker done` lần hai/);
    assert.match(rendered, /escape nháy đơn bên trong thành `''`/);
    assert.match(rendered, /không đưa bí mật\/dữ liệu khách vào CLI/);
    assert.match(rendered, /mặc định 1–3 `--evidence` câu ngắn/);
    assert.match(rendered, /không cắt bằng chứng/);
    assert.match(rendered, /--evidence '.*' --not-checked '/);
  });

  test("does NOT inject inline shortcut for OMP adhoc, AGY feedback, or AGY adhoc with caps guard", () => {
    const w = world();

    // 1. OMP adhoc: no agy-progress and no inline shortcut
    const ompAd = cli(w, ["init", "--kind", "adhoc", "--slug", "omp-ad", "--title", "OMP adhoc"]);
    assert.equal(ompAd.code, 0, ompAd.stderr);
    fs.writeFileSync(ompAd.last.promptPath, fs.readFileSync(ompAd.last.promptPath, "utf8").replace("{{TASK}}", "Check OMP."));
    writeRun(w, "terminal-7", { runSeq: 0, state: "idle" });
    const dOmp = cli(w, ["dispatch", "--job", ompAd.last.jobDir, "--worker", "terminal-7", "--cli", "omp", "--reason", "test omp", "--prompt", ompAd.last.promptPath, "--tier", "mechanical"]);
    assert.equal(dOmp.code, 0, dOmp.stderr);
    const ompText = fs.readFileSync(ompAd.last.promptPath, "utf8");
    assert.doesNotMatch(ompText, /--no-files/);
    assert.doesNotMatch(ompText, /--not-checked/);
    assert.doesNotMatch(ompText, /Đường tắt 1 lệnh/);

    // 2. AGY feedback: gets standard agy-progress without inline shortcut
    const fb = cli(w, ["init", "--slug", "agy-fb", "--issue-id", "79", "--shop", "shop.example", "--no-sheet"]);
    assert.equal(fb.code, 0, fb.stderr);
    fs.writeFileSync(fb.last.promptPath, fs.readFileSync(fb.last.promptPath, "utf8").replace("{{TASK}}", "Check feedback."));
    writeRun(w, "terminal-8", { runSeq: 0, state: "idle" });
    const dFb = cli(w, ["dispatch", "--job", fb.last.jobDir, "--worker", "terminal-8", "--cli", "agy", "--prompt", fb.last.promptPath, "--tier", "standard"]);
    assert.equal(dFb.code, 0, dFb.stderr);
    const fbText = fs.readFileSync(fb.last.promptPath, "utf8");
    assert.match(fbText, /leader-job\.mjs worker done --job "/);
    assert.doesNotMatch(fbText, /--no-files/);
    assert.doesNotMatch(fbText, /Đường tắt 1 lệnh/);
    const fbLauncher = fs.readFileSync(dFb.last.launcherPath, "utf8");
    assert.doesNotMatch(fbLauncher, /1 lệnh worker done/);

    // 3. AGY adhoc with --cap guard: no inline shortcut
    const capAd = cli(w, ["init", "--kind", "adhoc", "--slug", "cap-ad", "--title", "Capped adhoc"]);
    assert.equal(capAd.code, 0, capAd.stderr);
    fs.writeFileSync(capAd.last.promptPath, fs.readFileSync(capAd.last.promptPath, "utf8").replace("{{TASK}}", "Capped task."));
    writeRun(w, "terminal-9", { runSeq: 0, state: "idle" });
    const dCap = cli(w, ["dispatch", "--job", capAd.last.jobDir, "--worker", "terminal-9", "--cli", "agy", "--prompt", capAd.last.promptPath, "--tier", "mechanical", "--cap", "posts=2"]);
    assert.equal(dCap.code, 0, dCap.stderr);
    const capText = fs.readFileSync(capAd.last.promptPath, "utf8");
    assert.match(capText, /leader-job\.mjs worker done --job "/);
    assert.doesNotMatch(capText, /--no-files/);
    assert.doesNotMatch(capText, /Đường tắt 1 lệnh/);
  });

  test("hand-written followup without leader-report/1 gets tight report-contract for both standard brief and --brief none", () => {
    const w = world();
    const j = initJob(w, "fu-compact", "88");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    assert.equal(settle(w, j, "terminal-7", 1).code, 0);

    const fuPrompt = path.join(w.root, "handwritten-fu.md");
    fs.writeFileSync(fuPrompt, "Làm tiếp bước 2 cho issue 88.\nGhi report vào {{REPORT_PATH}}\n", "utf8");
    const d = cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--kind", "followup", "--prompt", fuPrompt, "--tier", "standard", "--brief", "none"]);
    assert.equal(d.code, 0, d.stderr);

    const rendered = fs.readFileSync(fuPrompt, "utf8");
    assert.doesNotMatch(rendered, /leader-brief:start/);
    assert.match(rendered, /# Report \(bắt buộc\)/);
    assert.match(rendered, /leader-report\/1/);
    assert.match(rendered, /notChecked/);
    assertCompactBudget(rendered);
  });

  test("review and close prompts generated by dispatch carry tight report budget and preserve verdict/comment/closeToken rules", () => {
    const w = world();
    const j = initJob(w, "rc-compact", "91");
    verifiedJob(w, j);

    const rev = cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-8", "--kind", "review"]);
    assert.equal(rev.code, 0, rev.stderr);
    const revText = fs.readFileSync(rev.last.promptPath, "utf8");
    assert.match(revText, /review\.verdict/);
    assert.match(revText, /review\.findings/);
    assert.match(revText, /không cắt bằng chứng/i);
    assert.match(revText, /không điều tra lại để kể lại/i);
    assert.doesNotMatch(revText, /đưa nội dung đã đọc\/đo vào `summary`/);
    assertCompactBudget(revText, { includeWordBudget: false });

    assert.equal(settle(w, j, "terminal-8", 1).code, 0);
    assert.equal(cli(w, ["approve", "--job", j.dir]).code, 0);
    const cls = cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-9", "--kind", "close"]);
    assert.equal(cls.code, 0, cls.stderr);
    const clsText = fs.readFileSync(cls.last.promptPath, "utf8");
    assert.match(clsText, /APPROVAL_TOKEN:/);
    assert.match(clsText, /closeToken/);
    assert.match(clsText, /Em đã fix ạ:/);
    assert.match(clsText, /dashboard\.commentText/);
    assert.match(clsText, /quickUpdate\(<rowNumber>,'Done'\)/);
    assertCompactBudget(clsText, { includeWordBudget: false });
  });
});

describe("lint-report, validate-report and worker done accept compact & legacy reports and reject missing required fields", () => {
  test("accepts zero-prose and one-sentence compact reports as well as verbose legacy reports", () => {
    const w = world();
    const init = cli(w, ["init", "--kind", "adhoc", "--slug", "val-ok", "--title", "Validate compact"]);
    assert.equal(init.code, 0, init.stderr);
    const dir = init.last.jobDir;
    const promptPath = init.last.promptPath;
    fs.writeFileSync(promptPath, fs.readFileSync(promptPath, "utf8").replace("{{TASK}}", "Test compact."));
    writeRun(w, "terminal-7", { runSeq: 0, state: "idle" });
    const d = cli(w, ["dispatch", "--job", dir, "--worker", "terminal-7", "--prompt", promptPath, "--tier", "mechanical"]);
    assert.equal(d.code, 0, d.stderr);
    const job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
    const reportPath = job.rounds[0].reportPath;

    const payload = {
      schema: "leader-report/1",
      status: "DONE",
      job: job.job,
      key: job.slug,
      round: 1,
      summary: "Đã hoàn tất",
      files: ["scripts/leader/round-assess.mjs"],
      evidence: ["node --test test/unit/leader-round-assess.test.mjs -> 18/18 pass"],
      notChecked: ["chưa chạy toàn repo"],
    };

    // 1. Compact: zero prose outside JSON
    fs.writeFileSync(reportPath, compactReport(payload, ""), "utf8");
    assert.equal(cli(w, ["lint-report", "--file", reportPath, "--job", dir, "--round", "1"]).code, 0);

    // 2. Compact: one short sentence outside JSON
    fs.writeFileSync(reportPath, compactReport(payload, "Đã xong, chi tiết trong JSON."), "utf8");
    assert.equal(cli(w, ["lint-report", "--file", reportPath, "--job", dir, "--round", "1"]).code, 0);

    // 3. Legacy verbose report with markdown headings/table outside JSON remains valid
    const legacy = `STATUS: DONE\n\n## Tóm tắt\n| File | Kết quả |\n|---|---|\n| a.mjs | ok |\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`;
    fs.writeFileSync(reportPath, legacy, "utf8");
    assert.equal(cli(w, ["lint-report", "--file", reportPath, "--job", dir, "--round", "1"]).code, 0);

    // 4. Compact report passes real worker done and validate-report
    fs.writeFileSync(reportPath, compactReport(payload, "Xong."), "utf8");
    const wd = cli(w, ["worker", "done", "--job", dir, "--round", "1", "--outcome", "succeeded", "--report", reportPath]);
    assert.equal(wd.code, 0, wd.stderr);
    assert.equal(settle(w, { dir }, "terminal-7", 1).code, 0);
    const vr = cli(w, ["validate-report", "--job", dir]);
    assert.equal(vr.code, 0, vr.stderr);
    assert.equal(vr.last.valid, true);
  });

  test("rejects compact reports missing required fields (notChecked, guard, handover, review, closeToken, needsInput)", () => {
    const w = world();

    // 1. Adhoc DONE missing notChecked
    const ad = cli(w, ["init", "--kind", "adhoc", "--slug", "rej-ad", "--title", "Reject adhoc"]);
    fs.writeFileSync(ad.last.promptPath, fs.readFileSync(ad.last.promptPath, "utf8").replace("{{TASK}}", "Test reject."));
    writeRun(w, "terminal-7", { runSeq: 0, state: "idle" });
    assert.equal(cli(w, ["dispatch", "--job", ad.last.jobDir, "--worker", "terminal-7", "--prompt", ad.last.promptPath, "--tier", "mechanical"]).code, 0);
    const adJob = JSON.parse(fs.readFileSync(path.join(ad.last.jobDir, "job.json"), "utf8"));
    const adFile = path.join(w.root, "missing-notchecked.md");
    fs.writeFileSync(adFile, compactReport({ schema: "leader-report/1", status: "DONE", job: adJob.job, key: adJob.slug, round: 1, summary: "xong" }), "utf8");
    const r1 = cli(w, ["lint-report", "--file", adFile, "--job", ad.last.jobDir, "--round", "1"]);
    assert.equal(r1.code, 1);
    assert.match(r1.last.errors.join("\n"), /notChecked/);

    // 2. Feedback Leader-QA DONE missing handover & guard
    const fb = initJob(w, "rej-fb", "55", { leaderQa: true });
    assert.equal(dispatch(w, fb, "terminal-7", "work").code, 0);
    const fbJob = fb.job();
    const fbFile = path.join(w.root, "missing-guard-handover.md");
    fs.writeFileSync(fbFile, compactReport({ schema: "leader-report/1", status: "DONE", job: fbJob.job, key: fbJob.slug, round: 1, notChecked: [] }), "utf8");
    const r2 = cli(w, ["lint-report", "--file", fbFile, "--job", fb.dir, "--round", "1"]);
    assert.equal(r2.code, 1);
    assert.match(r2.last.errors.join("\n"), /guard/);
    assert.match(r2.last.errors.join("\n"), /handover/);

    // 3. Review DONE missing review block
    const revFile = path.join(w.root, "missing-review.md");
    fs.writeFileSync(revFile, reportText(fbJob, 1), "utf8");
    const r3 = cli(w, ["lint-report", "--file", revFile, "--kind", "review"]);
    assert.equal(r3.code, 1);
    assert.match(r3.last.errors.join("\n"), /review/);

    // 4. Close DONE missing closeToken
    const jc = initJob(w, "rej-close", "56");
    verifiedJob(w, jc);
    assert.equal(cli(w, ["approve", "--job", jc.dir]).code, 0);
    const dc = cli(w, ["dispatch", "--job", jc.dir, "--worker", "terminal-9", "--kind", "close"]);
    assert.equal(dc.code, 0, dc.stderr);
    const closeJob = jc.job();
    const closeReport = closeJob.rounds[1].reportPath;
    fs.writeFileSync(
      closeReport,
      compactReport({
        schema: "leader-report/1",
        status: "DONE",
        job: closeJob.job,
        key: closeJob.slug,
        round: 2,
        guard: { issueId: "56", host: closeJob.subject.host, shop: closeJob.subject.shop, sheetId: "" },
        dashboard: { commentsAdded: 1, stageBefore: "Feedback", stageAfter: "Done" },
        notChecked: [],
      }),
      "utf8",
    );
    const r4 = cli(w, ["lint-report", "--file", closeReport, "--job", jc.dir, "--round", "2", "--kind", "close"]);
    assert.equal(r4.code, 1);
    assert.match(r4.last.errors.join("\n"), /closeToken/);

    // 5. NEEDS_INPUT missing needsInput
    const niFile = path.join(w.root, "missing-needs.md");
    fs.writeFileSync(niFile, compactReport({ schema: "leader-report/1", status: "NEEDS_INPUT", job: adJob.job, key: adJob.slug, round: 1, summary: "cần chọn" }), "utf8");
    const r5 = cli(w, ["lint-report", "--file", niFile, "--job", ad.last.jobDir, "--round", "1"]);
    assert.equal(r5.code, 1);
    assert.match(r5.last.errors.join("\n"), /needsInput/);
  });
});

function setupAdhocRound(w, slug, { cliKind = "agy", terminal = "terminal-7", extraDispatch = [] } = {}) {
  const init = cli(w, ["init", "--kind", "adhoc", "--slug", slug, "--title", `Title ${slug}`]);
  assert.equal(init.code, 0, init.stderr);
  const dir = init.last.jobDir;
  const promptPath = init.last.promptPath;
  fs.writeFileSync(promptPath, fs.readFileSync(promptPath, "utf8").replace("{{TASK}}", `Read-only check for ${slug}.`));
  writeRun(w, terminal, { runSeq: 0, state: "idle" });
  const dispatchArgs = [
    "dispatch", "--job", dir, "--worker", terminal, "--cli", cliKind, "--prompt", promptPath, "--tier", "mechanical",
    ...(cliKind === "omp" ? ["--reason", "test omp"] : []),
    ...extraDispatch,
  ];
  const d = cli(w, dispatchArgs);
  assert.equal(d.code, 0, d.stderr);
  const readJob = () => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
  const patchJob = (fn) => {
    const file = path.join(dir, "job.json");
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    fn(j);
    fs.writeFileSync(file, JSON.stringify(j, null, 2));
  };
  return { dir, promptPath, reportPath: d.last.reportPath, dispatch: d, readJob, patchJob };
}

function readInboxLines(inboxFile) {
  if (!fs.existsSync(inboxFile)) return [];
  return fs.readFileSync(inboxFile, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

describe("one-call inline worker done shortcut for read-only AGY adhoc rounds", () => {
  test("succeeds end-to-end on work and followup rounds with Unicode/special chars, exactly one wake, untouched job.json, and passes lint/validate/record", () => {
    const w = world();
    const s = setupAdhocRound(w, "inline-ok");
    const inboxFile = path.join(w.root, "leader", "terminal-1", "inbox.jsonl");
    const jobJsonBefore = fs.readFileSync(path.join(s.dir, "job.json"), "utf8");

    const summary = `Kiểm tra xong: 'nháy đơn', "nháy kép", 40s→43s, đường dẫn E:\\Work\\a & $env:NO_EVAL; $(echo no)`;
    const ev1 = `rg -n -e "foo|bar" scripts/leader/leader-job.mjs → 2 khớp (line 10, 20); \`\`\` fence literal`;
    const ev2 = `node --check scripts/leader/worker-protocol.mjs → exit 0`;
    const nc1 = `chưa đo worker thật trên cùng model (Leader tự đo)`;
    const nc2 = `không kiểm phần ngoài phạm vi`;

    const res = cli(w, [
      "worker", "done",
      "--job", s.dir,
      "--round", "1",
      "--outcome", "succeeded",
      "--report", s.reportPath,
      "--no-files",
      "--summary", summary,
      "--evidence", ev1,
      "--evidence", ev2,
      "--not-checked", nc1,
      "--not-checked", nc2,
      "--inbox-file", inboxFile,
    ]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.last.ok, true);
    assert.equal(res.last.inlineReport, true);
    assert.equal(res.last.status, "DONE");
    assert.equal(res.last.wake, true);

    // Must never mutate job.json
    assert.equal(fs.readFileSync(path.join(s.dir, "job.json"), "utf8"), jobJsonBefore);

    // No temp files left behind
    const leftovers = fs.readdirSync(s.dir).filter((f) => f.includes(".tmp-"));
    assert.deepEqual(leftovers, []);

    // Report file matches leader-report/1 with exact Unicode/special characters and files: []
    const rawReport = fs.readFileSync(s.reportPath, "utf8");
    assert.match(rawReport, /^STATUS: DONE\r?\n```json\r?\n/);
    const jsonMatch = rawReport.match(/```json\r?\n([\s\S]*?)\r?\n```/);
    assert.ok(jsonMatch);
    const parsed = JSON.parse(jsonMatch[1]);
    assert.equal(parsed.schema, "leader-report/1");
    assert.equal(parsed.status, "DONE");
    assert.equal(parsed.job, s.readJob().job);
    assert.equal(parsed.key, s.readJob().slug);
    assert.equal(parsed.round, 1);
    assert.equal(parsed.summary, summary);
    assert.deepEqual(parsed.files, []);
    assert.deepEqual(parsed.evidence, [ev1, ev2]);
    assert.deepEqual(parsed.notChecked, [nc1, nc2]);

    // Exactly one wake event in inbox.jsonl
    const events = readInboxLines(inboxFile);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "worker_done");
    assert.equal(events[0].round, 1);
    assert.equal(events[0].outcome, "succeeded");
    assert.equal(events[0].wake, true);

    // Calling inline worker done a second time is refused (no overwrite, no duplicate wake)
    const dup = cli(w, [
      "worker", "done",
      "--job", s.dir,
      "--round", "1",
      "--outcome", "succeeded",
      "--report", s.reportPath,
      "--no-files",
      "--summary", "Attempt overwrite",
      "--evidence", "fake",
      "--not-checked", "none",
      "--inbox-file", inboxFile,
    ]);
    assert.equal(dup.code, 4, dup.stderr);
    assert.equal(fs.readFileSync(s.reportPath, "utf8"), rawReport, "existing report must never be overwritten");
    assert.equal(readInboxLines(inboxFile).length, 1, "refused duplicate call must not append a second wake event");

    // Passes real lint-report, settle + validate-report, and record
    const lint = cli(w, ["lint-report", "--file", s.reportPath, "--job", s.dir, "--round", "1"]);
    assert.equal(lint.code, 0, lint.stderr);
    assert.equal(lint.last.valid, true);

    const vr = cli(w, ["validate-report", "--job", s.dir, "--round", "1"]);
    assert.equal(vr.code, 0, vr.stderr);
    assert.equal(vr.last.valid, true);
    assert.equal(s.readJob().state, "reported");

    const rec = cli(w, ["record", "--job", s.dir, "--round", "1", "--kind", "adhoc", "--status", "PASS", "--note", "verified inline"]);
    assert.equal(rec.code, 0, rec.stderr);
    assert.equal(s.readJob().state, "verified");

    // Round 2 followup AGY adhoc also gets inline shortcut in prompt and succeeds end-to-end
    const fuPrompt = path.join(w.root, "fu-adhoc.md");
    fs.writeFileSync(fuPrompt, "# Việc\nKiểm tra nhanh vòng 2.\nGhi report vào {{REPORT_PATH}}\n", "utf8");
    writeRun(w, "terminal-8", { runSeq: 0, state: "idle" });
    const d2 = cli(w, ["dispatch", "--job", s.dir, "--worker", "terminal-8", "--cli", "agy", "--kind", "followup", "--prompt", fuPrompt, "--tier", "mechanical"]);
    assert.equal(d2.code, 0, d2.stderr);
    const fuRendered = fs.readFileSync(fuPrompt, "utf8");
    assert.ok(fuRendered.includes(`--round 2 --outcome succeeded --report '${d2.last.reportPath.replace(/\\/g, "/")}' --no-files`));

    const r2Done = cli(w, [
      "worker", "done",
      "--job", s.dir,
      "--round", "2",
      "--outcome", "succeeded",
      "--report", d2.last.reportPath,
      "--no-files",
      "--summary", "Vòng 2 chỉ đọc đã xong.",
      "--evidence", "rg -c foo a.js → 0",
      "--not-checked", "không có",
      "--inbox-file", inboxFile,
    ]);
    assert.equal(r2Done.code, 0, r2Done.stderr);
    assert.equal(r2Done.last.inlineReport, true);
    assert.equal(readInboxLines(inboxFile).length, 2);
    assert.equal(cli(w, ["validate-report", "--job", s.dir, "--round", "2"]).code, 0);
  });

  test("rejects missing or empty inline fields and bad flags without creating report or waking Leader", () => {
    const w = world();
    const s = setupAdhocRound(w, "inline-missing");
    const inboxFile = path.join(w.root, "leader", "terminal-1", "inbox.jsonl");
    const base = ["worker", "done", "--job", s.dir, "--round", "1", "--outcome", "succeeded", "--report", s.reportPath, "--inbox-file", inboxFile];

    const badCases = [
      // Missing --no-files
      [[...base, "--summary", "ok", "--evidence", "ev", "--not-checked", "none"], 2, /--no-files/],
      // --no-files=false
      [[...base, "--no-files=false", "--summary", "ok", "--evidence", "ev", "--not-checked", "none"], 2, /--no-files/],
      // Missing --summary
      [[...base, "--no-files", "--evidence", "ev", "--not-checked", "none"], 2, /--summary/],
      // Empty / whitespace --summary
      [[...base, "--no-files", "--summary", "   ", "--evidence", "ev", "--not-checked", "none"], 2, /--summary/],
      // Duplicate --summary
      [[...base, "--no-files", "--summary", "a", "--summary", "b", "--evidence", "ev", "--not-checked", "none"], 2, /--summary/],
      // Missing --evidence
      [[...base, "--no-files", "--summary", "ok", "--not-checked", "none"], 2, /--evidence/],
      // Empty element in --evidence
      [[...base, "--no-files", "--summary", "ok", "--evidence", "ok", "--evidence", "   ", "--not-checked", "none"], 2, /--evidence/],
      // Missing --not-checked
      [[...base, "--no-files", "--summary", "ok", "--evidence", "ev"], 2, /--not-checked/],
      // Empty element in --not-checked
      [[...base, "--no-files", "--summary", "ok", "--evidence", "ev", "--not-checked", ""], 2, /--not-checked/],
      // Missing --round
      [["worker", "done", "--job", s.dir, "--outcome", "succeeded", "--report", s.reportPath, "--no-files", "--summary", "ok", "--evidence", "ev", "--not-checked", "none", "--inbox-file", inboxFile], 2, /--round/],
      // --outcome failed refused for inline shortcut
      [["worker", "done", "--job", s.dir, "--round", "1", "--outcome", "failed", "--report", s.reportPath, "--no-files", "--summary", "fail", "--evidence", "ev", "--not-checked", "none", "--inbox-file", inboxFile], 4, /--outcome succeeded/],
    ];

    for (const [args, expectCode, re] of badCases) {
      const r = cli(w, args);
      assert.equal(r.code, expectCode, `expected ${expectCode} for ${args.join(" ")}, got ${r.code}: ${r.stderr}`);
      assert.match(r.stderr, re);
      assert.equal(fs.existsSync(s.reportPath), false, "failed call must not create report");
      assert.equal(fs.existsSync(inboxFile), false, "failed call must not wake Leader");
    }
  });

  test("rejects ineligible jobs/rounds (feedback, OMP, caps, login, liveTheme, settled/closed, wrong round/path, existing file or dangling symlink) with zero writes or wakes", () => {
    const w = world();
    const inboxFile = path.join(w.root, "leader", "terminal-1", "inbox.jsonl");
    const inlineTail = ["--no-files", "--summary", "done", "--evidence", "cmd->ok", "--not-checked", "none", "--inbox-file", inboxFile];

    // 1. Feedback job (AGY) refused
    const fb = cli(w, ["init", "--slug", "rej-fb-in", "--issue-id", "81", "--shop", "s.example", "--no-sheet"]);
    fs.writeFileSync(fb.last.promptPath, fs.readFileSync(fb.last.promptPath, "utf8").replace("{{TASK}}", "Work."));
    writeRun(w, "terminal-7", { runSeq: 0, state: "idle" });
    const dFb = cli(w, ["dispatch", "--job", fb.last.jobDir, "--worker", "terminal-7", "--cli", "agy", "--prompt", fb.last.promptPath, "--tier", "mechanical"]);
    assert.equal(dFb.code, 0, dFb.stderr);
    const rFb = cli(w, ["worker", "done", "--job", fb.last.jobDir, "--round", "1", "--outcome", "succeeded", "--report", dFb.last.reportPath, ...inlineTail]);
    assert.equal(rFb.code, 4, rFb.stderr);
    assert.equal(fs.existsSync(dFb.last.reportPath), false);

    // 2. OMP adhoc refused
    const omp = setupAdhocRound(w, "rej-omp-in", { cliKind: "omp", terminal: "terminal-8" });
    const rOmp = cli(w, ["worker", "done", "--job", omp.dir, "--round", "1", "--outcome", "succeeded", "--report", omp.reportPath, ...inlineTail]);
    assert.equal(rOmp.code, 4, rOmp.stderr);
    assert.equal(fs.existsSync(omp.reportPath), false);

    // 3. Adhoc AGY with --cap guard refused
    const capped = setupAdhocRound(w, "rej-cap-in", { terminal: "terminal-9", extraDispatch: ["--cap", "posts=1"] });
    const rCap = cli(w, ["worker", "done", "--job", capped.dir, "--round", "1", "--outcome", "succeeded", "--report", capped.reportPath, ...inlineTail]);
    assert.equal(rCap.code, 4, rCap.stderr);
    assert.equal(fs.existsSync(capped.reportPath), false);

    // 4. Adhoc AGY with login / liveTheme / settled / wrong kind / wrong path / future dispatchedAt
    const guarded = setupAdhocRound(w, "rej-guard-in", { terminal: "terminal-10" });
    const jobSnap = fs.readFileSync(path.join(guarded.dir, "job.json"), "utf8");
    const resetJob = () => fs.writeFileSync(path.join(guarded.dir, "job.json"), jobSnap);

    // Wrong --report path (both inside jobDir and outside jobDir)
    const wrongInside = path.join(guarded.dir, "other.report.md");
    const wrongOutside = path.join(w.root, "escape.report.md");
    for (const badPath of [wrongInside, wrongOutside]) {
      const rp = cli(w, ["worker", "done", "--job", guarded.dir, "--round", "1", "--outcome", "succeeded", "--report", badPath, ...inlineTail]);
      assert.equal(rp.code, 4, rp.stderr);
      assert.equal(fs.existsSync(badPath), false);
      assert.equal(fs.existsSync(guarded.reportPath), false);
    }

    // Wrong round number (non-existent)
    const rBadRound = cli(w, ["worker", "done", "--job", guarded.dir, "--round", "2", "--outcome", "succeeded", "--report", guarded.reportPath, ...inlineTail]);
    assert.equal(rBadRound.code, 2, rBadRound.stderr);

    // login round
    guarded.patchJob((j) => { j.rounds[0].login = { orgId: "123" }; });
    assert.equal(cli(w, ["worker", "done", "--job", guarded.dir, "--round", "1", "--outcome", "succeeded", "--report", guarded.reportPath, ...inlineTail]).code, 4);
    resetJob();

    // liveTheme round
    guarded.patchJob((j) => { j.rounds[0].liveTheme = true; });
    assert.equal(cli(w, ["worker", "done", "--job", guarded.dir, "--round", "1", "--outcome", "succeeded", "--report", guarded.reportPath, ...inlineTail]).code, 4);
    resetJob();

    // review / close kind
    for (const k of ["review", "close"]) {
      guarded.patchJob((j) => { j.rounds[0].kind = k; });
      assert.equal(cli(w, ["worker", "done", "--job", guarded.dir, "--round", "1", "--outcome", "succeeded", "--report", guarded.reportPath, ...inlineTail]).code, 4);
      resetJob();
    }

    // Non-dispatched state or already settled
    for (const st of ["settled", "reported", "verified", "needs_input", "worker_dead", "closed"]) {
      guarded.patchJob((j) => { j.state = st; });
      assert.equal(cli(w, ["worker", "done", "--job", guarded.dir, "--round", "1", "--outcome", "succeeded", "--report", guarded.reportPath, ...inlineTail]).code, 4);
      resetJob();
    }
    guarded.patchJob((j) => { j.rounds[0].settledAt = Date.now(); });
    assert.equal(cli(w, ["worker", "done", "--job", guarded.dir, "--round", "1", "--outcome", "succeeded", "--report", guarded.reportPath, ...inlineTail]).code, 4);
    resetJob();

    // Pre-publish lint failure (dispatchedAt in future -> mtime predates dispatch): no partial file published, no temp left
    guarded.patchJob((j) => { j.rounds[0].dispatchedAt = Date.now() + 600_000; });
    const rFuture = cli(w, ["worker", "done", "--job", guarded.dir, "--round", "1", "--outcome", "succeeded", "--report", guarded.reportPath, ...inlineTail]);
    assert.equal(rFuture.code, 1, rFuture.stderr);
    assert.equal(fs.existsSync(guarded.reportPath), false, "failed pre-publish lint must leave no report file");
    assert.deepEqual(fs.readdirSync(guarded.dir).filter((f) => f.includes(".tmp-")), []);
    resetJob();

    // Existing file at reportPath: refused without overwriting
    fs.writeFileSync(guarded.reportPath, "PREEXISTING CONTENT", "utf8");
    const rExist = cli(w, ["worker", "done", "--job", guarded.dir, "--round", "1", "--outcome", "succeeded", "--report", guarded.reportPath, ...inlineTail]);
    assert.equal(rExist.code, 4, rExist.stderr);
    assert.equal(fs.readFileSync(guarded.reportPath, "utf8"), "PREEXISTING CONTENT");
    fs.unlinkSync(guarded.reportPath);

    // Dangling symlink (junction on Windows, symlink elsewhere): existsSync === false, lstatSync detects it and refuses
    const symTarget = path.join(w.root, "dangling-target-dir");
    fs.mkdirSync(symTarget);
    fs.symlinkSync(symTarget, guarded.reportPath, process.platform === "win32" ? "junction" : "dir");
    fs.rmdirSync(symTarget);
    assert.equal(fs.existsSync(guarded.reportPath), false, "fixture must be a dangling symlink");
    assert.equal(fs.lstatSync(guarded.reportPath).isSymbolicLink(), true);
    const rSym = cli(w, ["worker", "done", "--job", guarded.dir, "--round", "1", "--outcome", "succeeded", "--report", guarded.reportPath, ...inlineTail]);
    assert.equal(rSym.code, 4, rSym.stderr);
    assert.equal(fs.lstatSync(guarded.reportPath).isSymbolicLink(), true, "dangling symlink must not be clobbered");
    fs.rmSync(guarded.reportPath, { recursive: true, force: true });

    // No wake event was emitted by any refused call
    assert.equal(fs.existsSync(inboxFile), false, "refused calls must never wake Leader");
  });

  test("writeReportNoClobber handles linkSync race EEXIST, unsupported filesystem codes, and jobDir escape without leaving temp files", () => {
    const w = world();
    const dir = path.join(w.root, "atomic-job");
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, "a.report.md");

    // 1. Race condition at linkSync (EEXIST): no overwrite, temp cleaned
    const race = writeReportNoClobber(target, "STATUS: DONE\n", {
      jobDir: dir,
      linkFn: () => {
        fs.writeFileSync(target, "RACER", "utf8");
        const err = new Error("file exists");
        err.code = "EEXIST";
        throw err;
      },
    });
    assert.equal(race.ok, false);
    assert.equal(race.code, "REFUSED");
    assert.equal(fs.readFileSync(target, "utf8"), "RACER");
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")), []);
    fs.unlinkSync(target);

    // 2. Unsupported filesystem (ENOTSUP / EXDEV): tells caller to use standard file flow, temp cleaned
    for (const code of ["ENOTSUP", "EXDEV"]) {
      const unsup = writeReportNoClobber(target, "STATUS: DONE\n", {
        jobDir: dir,
        linkFn: () => {
          const err = new Error(`unsupported ${code}`);
          err.code = code;
          throw err;
        },
      });
      assert.equal(unsup.ok, false);
      assert.equal(unsup.code, "REFUSED");
      assert.match(unsup.message, /without inline flags/);
      assert.equal(fs.existsSync(target), false);
      assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")), []);
    }

    // 3. Target escaping jobDir refused
    const escaped = writeReportNoClobber(path.join(w.root, "outside.report.md"), "STATUS: DONE\n", { jobDir: dir });
    assert.equal(escaped.ok, false);
    assert.equal(escaped.code, "REFUSED");
    assert.equal(fs.existsSync(path.join(w.root, "outside.report.md")), false);
  });

  test("--help documents the inline worker done shortcut flags and legacy file-based worker done still works for DONE and FAILED", () => {
    const w = world();
    const help = cli(w, ["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /--no-files/);
    assert.match(help.stdout, /--summary/);
    assert.match(help.stdout, /--evidence/);
    assert.match(help.stdout, /--not-checked/);

    // Legacy file-based worker done (FAILED) still works unchanged
    const s = setupAdhocRound(w, "legacy-fail", { terminal: "terminal-11" });
    const inboxFile = path.join(w.root, "leader", "terminal-1", "inbox.jsonl");
    const j = s.readJob();
    fs.writeFileSync(
      s.reportPath,
      compactReport({
        schema: "leader-report/1",
        status: "FAILED",
        job: j.job,
        key: j.slug,
        round: 1,
        summary: "Không thể hoàn tất",
        files: [],
        evidence: ["cmd -> exit 1"],
      }),
      "utf8",
    );
    const done = cli(w, ["worker", "done", "--job", s.dir, "--round", "1", "--outcome", "failed", "--report", s.reportPath, "--inbox-file", inboxFile]);
    assert.equal(done.code, 0, done.stderr);
    assert.equal(done.last.outcome, "failed");
    assert.equal(done.last.inlineReport, undefined);
    assert.equal(readInboxLines(inboxFile).length, 1);
  });

  test("real dispatch CLI + real hrv-token-probe on org-only binding (no numeric theme_id, exit 2 without API) enables shortcut and writes report once", () => {
    const w = world();
    const orgOnlyCwd = path.join(w.root, "org-only-workspace");
    fs.mkdirSync(orgOnlyCwd, { recursive: true });
    fs.writeFileSync(path.join(orgOnlyCwd, ".haravan-cli_local.json"), JSON.stringify({ org_id: "200000000001" }), "utf8");

    const init = cli(w, ["init", "--kind", "adhoc", "--slug", "org-only-ok", "--title", "Org-only workspace"]);
    assert.equal(init.code, 0, init.stderr);
    const dir = init.last.jobDir;
    const promptPath = init.last.promptPath;
    fs.writeFileSync(promptPath, fs.readFileSync(promptPath, "utf8").replace("{{TASK}}", "Read-only check in org-only workspace."));
    writeRun(w, "terminal-7", { runSeq: 0, state: "idle" });

    // Point HRV_CLI_HELPER to a missing path to prove real hrv-token-probe.mjs exits 2 on no numeric theme_id before loading helper/API.
    const d = cli(
      w,
      ["dispatch", "--job", dir, "--worker", "terminal-7", "--cli", "agy", "--cwd", orgOnlyCwd, "--prompt", promptPath, "--tier", "mechanical"],
      { HRV_CLI_HELPER: path.join(w.root, "must-not-be-loaded-helper.mjs") },
    );
    assert.equal(d.code, 0, d.stderr);
    assert.match(d.stderr, /warning: hrv token probe in .*binding has no numeric theme_id/);
    assert.deepEqual(d.last.tokenProbe, {
      ok: false,
      fatal: false,
      themeId: null,
      orgId: "200000000001",
      noThemeId: true,
      error: "binding has no numeric theme_id",
    });

    const job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
    const round = job.rounds[0];
    assert.deepEqual(round.tokenProbe, d.last.tokenProbe);
    assert.equal(round.liveTheme, undefined);
    assert.equal(round.themeRole, undefined);
    assert.equal(round.loginBlock, false);
    assert.equal(
      isAdhocInlineShortcutEligible({
        isAgy: round.worker?.cli === "agy",
        job,
        kind: round.kind,
        caps: round.caps,
        login: round.login,
        loginBlock: round.loginBlock === true,
        liveTheme: round.liveTheme === true,
        themeRole: round.themeRole ?? null,
        tokenProbe: round.tokenProbe ?? null,
        skipTokenProbe: round.skipTokenProbe ?? null,
      }),
      true,
    );

    const rendered = fs.readFileSync(promptPath, "utf8");
    assert.match(rendered, /Đường tắt 1 lệnh/);
    assert.ok(rendered.includes(`--job '${dir.replace(/\\/g, "/")}' --round 1 --outcome succeeded --report '${d.last.reportPath.replace(/\\/g, "/")}' --no-files --summary '`));
    const launcher = fs.readFileSync(d.last.launcherPath, "utf8");
    assert.match(launcher, /1 lệnh worker done/);

    const inboxFile = path.join(w.root, "leader", "terminal-1", "inbox.jsonl");
    const jobJsonBefore = fs.readFileSync(path.join(dir, "job.json"), "utf8");
    const done = cli(w, [
      "worker", "done",
      "--job", dir,
      "--round", "1",
      "--outcome", "succeeded",
      "--report", d.last.reportPath,
      "--no-files",
      "--summary", "Kiểm tra chỉ đọc ở workspace chỉ có org_id hoàn tất.",
      "--evidence", "rg -n token scripts/leader/hrv-token-probe.mjs → exit 0",
      "--not-checked", "không có",
      "--inbox-file", inboxFile,
    ]);
    assert.equal(done.code, 0, done.stderr);
    assert.equal(done.last.inlineReport, true);
    assert.equal(done.last.status, "DONE");
    assert.equal(done.last.wake, true);
    assert.equal(fs.readFileSync(path.join(dir, "job.json"), "utf8"), jobJsonBefore);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")), []);
    assert.equal(readInboxLines(inboxFile).length, 1);

    const written = fs.readFileSync(d.last.reportPath, "utf8");
    const dup = cli(w, [
      "worker", "done",
      "--job", dir,
      "--round", "1",
      "--outcome", "succeeded",
      "--report", d.last.reportPath,
      "--no-files",
      "--summary", "Attempt second write",
      "--evidence", "dup",
      "--not-checked", "none",
      "--inbox-file", inboxFile,
    ]);
    assert.equal(dup.code, 4, dup.stderr);
    assert.equal(fs.readFileSync(d.last.reportPath, "utf8"), written);
    assert.equal(readInboxLines(inboxFile).length, 1);

    const vr = cli(w, ["validate-report", "--job", dir, "--round", "1"]);
    assert.equal(vr.code, 0, vr.stderr);
    assert.equal(vr.last.valid, true);
  });

  test("negative: keeps shortcut disabled for probe errors, unreadable/helper failures, scoped themeId/role, spoofed flags, and legacy probes without noThemeId", () => {
    const w = world();
    const inboxFile = path.join(w.root, "leader", "terminal-1", "inbox.jsonl");
    const inlineTail = ["--no-files", "--summary", "done", "--evidence", "cmd->ok", "--not-checked", "none", "--inbox-file", inboxFile];
    let probeIdx = 0;
    const makeFakeProbe = (code, bodyOrRaw, raw = false) => {
      const f = path.join(w.root, `fake-probe-${++probeIdx}.mjs`);
      const out = raw ? bodyOrRaw : JSON.stringify(bodyOrRaw);
      fs.writeFileSync(f, `process.stdout.write(${JSON.stringify(out)} + "\\n");\nprocess.exit(${code});\n`, "utf8");
      return f;
    };
    const makeDir = (name, rawContent) => {
      const d = path.join(w.root, name);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, ".haravan-cli_local.json"), rawContent, "utf8");
      return d;
    };

    const cases = [
      {
        slug: "neg-unreadable-binding",
        cwd: makeDir("bad-json-cwd", "{not-json"),
        env: {},
      },
      {
        slug: "neg-missing-helper",
        cwd: makeDir("helper-miss-cwd", JSON.stringify({ org_id: "9", theme_id: "5" })),
        env: { HRV_CLI_HELPER: path.join(w.root, "missing-helper.mjs") },
      },
      {
        slug: "neg-unreadable-probe-out",
        cwd: makeDir("bad-probe-out-cwd", JSON.stringify({ org_id: "9" })),
        env: { LEADER_TOKEN_PROBE: makeFakeProbe(2, "not-json-at-all", true) },
      },
      {
        slug: "neg-spoof-themeid",
        cwd: makeDir("spoof-tid-cwd", JSON.stringify({ org_id: "9" })),
        env: { LEADER_TOKEN_PROBE: makeFakeProbe(2, { ok: false, themeId: "5", orgId: "9", noThemeId: true, error: "spoof" }) },
      },
      {
        slug: "neg-spoof-role",
        cwd: makeDir("spoof-role-cwd", JSON.stringify({ org_id: "9" })),
        env: { LEADER_TOKEN_PROBE: makeFakeProbe(2, { ok: false, orgId: "9", role: "main", noThemeId: true, error: "spoof" }) },
      },
      {
        slug: "neg-scoped-ok-norole",
        cwd: makeDir("ok-norole-cwd", JSON.stringify({ org_id: "9", theme_id: "5" })),
        env: { LEADER_TOKEN_PROBE: makeFakeProbe(0, { ok: true, themeId: "5", orgId: "9" }) },
      },
      {
        slug: "neg-scoped-unpublished",
        cwd: makeDir("ok-unpub-cwd", JSON.stringify({ org_id: "9", theme_id: "5" })),
        env: { LEADER_TOKEN_PROBE: makeFakeProbe(0, { ok: true, themeId: "5", orgId: "9", role: "unpublished" }) },
      },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const term = `terminal-${20 + i}`;
      const init = cli(w, ["init", "--kind", "adhoc", "--slug", c.slug, "--title", c.slug]);
      assert.equal(init.code, 0, init.stderr);
      const dir = init.last.jobDir;
      const promptPath = init.last.promptPath;
      fs.writeFileSync(promptPath, fs.readFileSync(promptPath, "utf8").replace("{{TASK}}", `Check ${c.slug}.`));
      writeRun(w, term, { runSeq: 0, state: "idle" });
      const d = cli(w, ["dispatch", "--job", dir, "--worker", term, "--cli", "agy", "--cwd", c.cwd, "--prompt", promptPath, "--tier", "mechanical"], c.env);
      assert.equal(d.code, 0, `${c.slug}: ${d.stderr}`);
      assert.equal(d.last.tokenProbe?.noThemeId, undefined, `${c.slug} must not carry noThemeId:true`);

      const prompt = fs.readFileSync(promptPath, "utf8");
      assert.doesNotMatch(prompt, /--no-files/, `${c.slug} prompt must not offer inline shortcut`);
      assert.doesNotMatch(prompt, /Đường tắt 1 lệnh/, `${c.slug} prompt must not offer inline shortcut`);
      const launcher = fs.readFileSync(d.last.launcherPath, "utf8");
      assert.doesNotMatch(launcher, /1 lệnh worker done/, `${c.slug} launcher must not offer inline shortcut`);

      const wd = cli(w, ["worker", "done", "--job", dir, "--round", "1", "--outcome", "succeeded", "--report", d.last.reportPath, ...inlineTail]);
      assert.equal(wd.code, 4, `${c.slug} worker done --no-files must be refused`);
      assert.equal(fs.existsSync(d.last.reportPath), false, `${c.slug} must not write report`);
    }
    assert.equal(fs.existsSync(inboxFile), false, "no refused case may wake Leader");

    // Unit checks: timeout, legacy error-string-only probe (no structured flag), and malformed objects are rejected.
    const baseJob = { subject: { kind: "adhoc" }, rounds: [] };
    for (const badProbe of [
      { ok: false, fatal: false, themeId: null, orgId: null, error: "probe timeout after 8000 ms" },
      { ok: false, fatal: false, themeId: null, orgId: "9", error: "binding has no numeric theme_id" },
      { ok: false, fatal: true, themeId: null, orgId: "9", noThemeId: true, error: "fatal" },
      { ok: true, fatal: false, themeId: null, orgId: "9", noThemeId: true },
      { ok: false, fatal: false, themeId: "5", orgId: "9", noThemeId: true },
      { ok: false, fatal: false, themeId: null, orgId: "9", role: "unpublished", noThemeId: true },
      "noThemeId",
      [],
    ]) {
      assert.equal(isNoThemeIdTokenProbe(badProbe), false);
      assert.equal(isAdhocInlineShortcutEligible({ isAgy: true, job: baseJob, kind: "work", tokenProbe: badProbe }), false);
    }
  });

  test("negative: keeps dispatch prompt and worker done aligned for inherited liveTheme/themeRole, loginBlock, job.tokenProbeFatal, and skipTokenProbe.afterFatalProbe", () => {
    const w = world();
    const inboxFile = path.join(w.root, "leader", "terminal-1", "inbox.jsonl");
    const inlineTail = ["--no-files", "--summary", "done", "--evidence", "cmd->ok", "--not-checked", "none", "--inbox-file", inboxFile];
    const makeFakeProbe = (name, code, body) => {
      const f = path.join(w.root, `${name}.mjs`);
      fs.writeFileSync(f, `process.stdout.write(${JSON.stringify(JSON.stringify(body))} + "\\n");\nprocess.exit(${code});\n`, "utf8");
      return f;
    };
    const boundDir = path.join(w.root, "bound-theme");
    fs.mkdirSync(boundDir, { recursive: true });
    fs.writeFileSync(path.join(boundDir, ".haravan-cli_local.json"), JSON.stringify({ org_id: "9", theme_id: "5" }), "utf8");
    const plainDir = path.join(w.root, "plain-cwd");
    fs.mkdirSync(plainDir, { recursive: true });
    const orgOnlyDir = path.join(w.root, "org-only-r2");
    fs.mkdirSync(orgOnlyDir, { recursive: true });
    fs.writeFileSync(path.join(orgOnlyDir, ".haravan-cli_local.json"), JSON.stringify({ org_id: "9" }), "utf8");

    const finishRoundWithFile = (dir, roundN, workerId, reportPath) => {
      const j = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
      fs.writeFileSync(
        reportPath,
        compactReport({
          schema: "leader-report/1",
          status: "DONE",
          job: j.job,
          key: j.slug,
          round: roundN,
          summary: `Xong r${roundN}`,
          files: [],
          evidence: ["check -> ok"],
          notChecked: ["none"],
        }),
        "utf8",
      );
      assert.equal(settle(w, { dir }, workerId, roundN).code, 0);
    };

    // 1. Prior liveTheme (role main) -> round 2 followup in plain folder (no probe): dispatch & worker done BOTH refuse shortcut
    {
      const init = cli(w, ["init", "--kind", "adhoc", "--slug", "inh-live", "--title", "Inherited live"]);
      const dir = init.last.jobDir;
      fs.writeFileSync(init.last.promptPath, fs.readFileSync(init.last.promptPath, "utf8").replace("{{TASK}}", "Round 1 live."));
      writeRun(w, "terminal-30", { runSeq: 0, state: "idle" });
      const d1 = cli(
        w,
        ["dispatch", "--job", dir, "--worker", "terminal-30", "--cli", "agy", "--cwd", boundDir, "--prompt", init.last.promptPath, "--tier", "mechanical"],
        { LEADER_TOKEN_PROBE: makeFakeProbe("p-main", 0, { ok: true, themeId: "5", orgId: "9", role: "main" }) },
      );
      assert.equal(d1.code, 0, d1.stderr);
      assert.doesNotMatch(fs.readFileSync(init.last.promptPath, "utf8"), /--no-files/);
      assert.equal(cli(w, ["worker", "done", "--job", dir, "--round", "1", "--outcome", "succeeded", "--report", d1.last.reportPath, ...inlineTail]).code, 4);
      finishRoundWithFile(dir, 1, "terminal-30", d1.last.reportPath);

      const fu2 = path.join(w.root, "inh-live-r2.md");
      const jNow = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
      fs.writeFileSync(fu2, `Job ${jNow.job} round 2.\nGhi report vào {{REPORT_PATH}}\n`, "utf8");
      writeRun(w, "terminal-31", { runSeq: 0, state: "idle" });
      const d2 = cli(w, ["dispatch", "--job", dir, "--worker", "terminal-31", "--cli", "agy", "--kind", "followup", "--cwd", plainDir, "--prompt", fu2, "--tier", "mechanical"]);
      assert.equal(d2.code, 0, d2.stderr);
      assert.equal(d2.last.tokenProbe, undefined);
      assert.equal(d2.last.liveTheme, true);
      assert.doesNotMatch(fs.readFileSync(fu2, "utf8"), /--no-files/, "r2 prompt must not offer shortcut when r1 was liveTheme");
      assert.doesNotMatch(fs.readFileSync(d2.last.launcherPath, "utf8"), /1 lệnh worker done/);
      const wd2 = cli(w, ["worker", "done", "--job", dir, "--round", "2", "--outcome", "succeeded", "--report", d2.last.reportPath, ...inlineTail]);
      assert.equal(wd2.code, 4, wd2.stderr);
      assert.equal(fs.existsSync(d2.last.reportPath), false);
    }

    // 2. Prior themeRole "unpublished" (liveTheme:false) -> round 2 followup in org-only folder (real probe noThemeId:true): BOTH refuse
    {
      const init = cli(w, ["init", "--kind", "adhoc", "--slug", "inh-unpub", "--title", "Inherited unpublished"]);
      const dir = init.last.jobDir;
      fs.writeFileSync(init.last.promptPath, fs.readFileSync(init.last.promptPath, "utf8").replace("{{TASK}}", "Round 1 unpublished."));
      writeRun(w, "terminal-32", { runSeq: 0, state: "idle" });
      const d1 = cli(
        w,
        ["dispatch", "--job", dir, "--worker", "terminal-32", "--cli", "agy", "--cwd", boundDir, "--prompt", init.last.promptPath, "--tier", "mechanical"],
        { LEADER_TOKEN_PROBE: makeFakeProbe("p-unpub", 0, { ok: true, themeId: "5", orgId: "9", role: "unpublished" }) },
      );
      assert.equal(d1.code, 0, d1.stderr);
      finishRoundWithFile(dir, 1, "terminal-32", d1.last.reportPath);

      const fu2 = path.join(w.root, "inh-unpub-r2.md");
      const jNow = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
      fs.writeFileSync(fu2, `Job ${jNow.job} round 2.\nGhi report vào {{REPORT_PATH}}\n`, "utf8");
      writeRun(w, "terminal-33", { runSeq: 0, state: "idle" });
      const d2 = cli(w, ["dispatch", "--job", dir, "--worker", "terminal-33", "--cli", "agy", "--kind", "followup", "--cwd", orgOnlyDir, "--prompt", fu2, "--tier", "mechanical"]);
      assert.equal(d2.code, 0, d2.stderr);
      assert.equal(d2.last.tokenProbe.noThemeId, true);
      assert.doesNotMatch(fs.readFileSync(fu2, "utf8"), /--no-files/, "r2 prompt must stay disabled when prior round knew themeRole");
      assert.equal(cli(w, ["worker", "done", "--job", dir, "--round", "2", "--outcome", "succeeded", "--report", d2.last.reportPath, ...inlineTail]).code, 4);
      assert.equal(fs.existsSync(d2.last.reportPath), false);
    }

    // 3. Prior fatal probe (LOGIN round) -> round 2 --skip-token-probe (afterFatalProbe:true + job.tokenProbeFatal): BOTH refuse
    {
      const init = cli(w, ["init", "--kind", "adhoc", "--slug", "inh-fatal", "--title", "Inherited fatal"]);
      const dir = init.last.jobDir;
      fs.writeFileSync(init.last.promptPath, fs.readFileSync(init.last.promptPath, "utf8").replace("{{TASK}}", "Round 1 fatal."));
      writeRun(w, "terminal-34", { runSeq: 0, state: "idle" });
      const d1 = cli(
        w,
        ["dispatch", "--job", dir, "--worker", "terminal-34", "--cli", "agy", "--cwd", boundDir, "--prompt", init.last.promptPath, "--tier", "mechanical"],
        { LEADER_TOKEN_PROBE: makeFakeProbe("p-fatal", 1, { ok: false, themeId: "5", orgId: "9", error: "Token hết hạn" }) },
      );
      assert.equal(d1.code, 0, d1.stderr);
      assert.match(fs.readFileSync(init.last.promptPath, "utf8"), /^# LOGIN/m);
      assert.doesNotMatch(fs.readFileSync(init.last.promptPath, "utf8"), /--no-files/);
      assert.equal(cli(w, ["worker", "done", "--job", dir, "--round", "1", "--outcome", "succeeded", "--report", d1.last.reportPath, ...inlineTail]).code, 4);
      finishRoundWithFile(dir, 1, "terminal-34", d1.last.reportPath);

      const fu2 = path.join(w.root, "inh-fatal-r2.md");
      const jNow = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
      fs.writeFileSync(fu2, `Job ${jNow.job} round 2.\nGhi report vào {{REPORT_PATH}}\n`, "utf8");
      writeRun(w, "terminal-35", { runSeq: 0, state: "idle" });
      const d2 = cli(w, [
        "dispatch", "--job", dir, "--worker", "terminal-35", "--cli", "agy", "--kind", "followup",
        "--cwd", boundDir, "--skip-token-probe", "--reason", "read-only after fatal", "--prompt", fu2, "--tier", "mechanical",
      ]);
      assert.equal(d2.code, 0, d2.stderr);
      assert.equal(d2.last.skipTokenProbe.afterFatalProbe, true);
      assert.match(fs.readFileSync(fu2, "utf8"), /# CHỈ ĐỌC/);
      assert.doesNotMatch(fs.readFileSync(fu2, "utf8"), /--no-files/);
      assert.doesNotMatch(fs.readFileSync(d2.last.launcherPath, "utf8"), /1 lệnh worker done/);
      assert.equal(cli(w, ["worker", "done", "--job", dir, "--round", "2", "--outcome", "succeeded", "--report", d2.last.reportPath, ...inlineTail]).code, 4);
      assert.equal(fs.existsSync(d2.last.reportPath), false);
    }

    // 4. Individual guard flags on a clean round: loginBlock, job.tokenProbeFatal, skipTokenProbe.afterFatalProbe, themeRole
    {
      const g = setupAdhocRound(w, "ind-guards", { terminal: "terminal-36" });
      const snap = fs.readFileSync(path.join(g.dir, "job.json"), "utf8");
      const reset = () => fs.writeFileSync(path.join(g.dir, "job.json"), snap);
      for (const mutate of [
        (j) => { j.rounds[0].loginBlock = true; },
        (j) => { j.tokenProbeFatal = { at: Date.now(), themeId: "5", orgId: "9", error: "expired" }; },
        (j) => { j.rounds[0].skipTokenProbe = { reason: "r", afterFatalProbe: true }; },
        (j) => { j.rounds[0].themeRole = "unpublished"; },
      ]) {
        g.patchJob(mutate);
        const r = cli(w, ["worker", "done", "--job", g.dir, "--round", "1", "--outcome", "succeeded", "--report", g.reportPath, ...inlineTail]);
        assert.equal(r.code, 4, r.stderr);
        assert.equal(fs.existsSync(g.reportPath), false);
        reset();
      }
    }

    assert.equal(fs.existsSync(inboxFile), false, "no refused guard case may wake Leader");
  });
});
