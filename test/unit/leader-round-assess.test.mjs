// leader-round-assess.test.mjs - what the next round of a Leader job should run on: the reading of the task and the job
// (round-assess.mjs), the brief dispatch places in the prompt (applyBrief), and the `assess` command that prints the
// dispatch line applying both.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { applyBrief } from "../../scripts/leader/leader-job.mjs";
import { assessRound, fold, LOW_QUOTA_PCT, PANE_ROUNDS_BEFORE_FRESH, paneOf, parseAgyUsage, readAgyQuota, SHOPIFY_OMP, shopifyEvidence, taskTextOf } from "../../scripts/leader/round-assess.mjs";
import { cleanup, cli, world } from "./leader-job-cli-helpers.mjs";

after(cleanup);

const HEADER = "# Worker\nQuy tắc chung của job.\n";
/** A round prompt as init writes it: the worker header, then the task under "# Việc". */
const promptOf = (task) => `${HEADER}\n# Việc\n${task}\n`;

const AGY_STD = { terminal: "terminal-7", cli: "agy", tier: "standard", model: "gemini-4-hydrogen-high", effort: "high" };
const FAIL = { dashboard: { status: "FAIL" } };
/** A job whose rounds ran as given: numbered from 1, kind work and mode fresh unless given. */
const jobOf = (...rounds) => ({ rounds: rounds.map((r, i) => ({ n: i + 1, kind: "work", mode: "fresh", ...r })) });

const DEEP_TASK = "Điều tra nguyên nhân gốc lỗi crash chập chờn khi mở tab.";
const USAGE = [
  "Gemini\tWeekly Limit Remaining\t42%\t2026-12-15T00:00:00Z",
  "Gemini\tFive Hour Limit Remaining\t0%\t2026-12-13T05:00:00Z",
  "Claude / GPT\tWeekly Limit Remaining\tdisabled\t",
  "",
].join("\r\n");

describe("reading the task", () => {
  test("fold drops Vietnamese diacritics and case, đ as d", () => {
    assert.equal(fold("Điều tra NGUYÊN NHÂN gốc, đổi chữ"), "dieu tra nguyen nhan goc, doi chu");
  });

  test("taskTextOf keeps what follows the last task heading, without the blocks dispatch adds", () => {
    const task = "Sửa padding nút mua trên mobile.";
    assert.equal(taskTextOf(`${applyBrief(promptOf(task), "standard")}\n# Report (bắt buộc)\nGhi report vào x\n`), task);
    for (const heading of ["# Bối cảnh vòng trước (pane mới)", "# Điền sẵn từ vòng trước", "# Nhật ký tiến độ", "# GIỚI HẠN HÀNH ĐỘNG"]) {
      assert.equal(taskTextOf(`${promptOf(task)}\n${heading}\nnội dung thêm\n`), task, heading);
    }
    // CRLF throughout (templates check out with core.autocrlf; a Windows editor rewrites the whole file).
    const crlf = `${applyBrief(promptOf(task), "standard")}\n# Report (bắt buộc)\nGhi report vào x\n`.replace(/\r?\n/g, "\r\n");
    assert.equal(taskTextOf(crlf), task);
    // A hand-written followup has no heading: all of it is task, once the brief dispatch put on top is gone.
    assert.equal(taskTextOf(applyBrief("  Làm tiếp phần còn lại.\n", "deep")), "Làm tiếp phần còn lại.");
    assert.equal(taskTextOf(""), "");
  });
});

describe("the Gemini quota", () => {
  test("parseAgyUsage reads percent and reset per family and window; disabled is null, nothing parseable is null", () => {
    assert.deepEqual(parseAgyUsage(USAGE), {
      gemini: { weekly: 42, fiveHour: 0, weeklyResetAt: "2026-12-15T00:00:00Z", fiveHourResetAt: "2026-12-13T05:00:00Z" },
      claudeGpt: { weekly: null, fiveHour: null, weeklyResetAt: null, fiveHourResetAt: null },
    });
    assert.equal(parseAgyUsage("Not logged in.\n"), null);
    assert.equal(parseAgyUsage("Gemini\tWeekly Limit Remaining\tgarbled\t\n"), null);
    assert.equal(parseAgyUsage("Gemini\tWeekly Limit Remaining\t150%\t2026-12-15T00:00:00Z\n"), null);
    assert.equal(parseAgyUsage(undefined), null);
  });

  test("readAgyQuota runs `<bin> usage`, a .cmd shim quoted through the shell on Windows, rejects non-zero exit, and never throws", () => {
    const calls = [];
    const run = (cmd, args, opts) => {
      calls.push({ cmd, args, shell: opts.shell, timeout: opts.timeout });
      return { status: 0, stdout: USAGE };
    };
    const ok = readAgyQuota({ run, bin: "C:/tools/agy.exe" });
    assert.equal(ok.ok, true);
    assert.equal(ok.quota.gemini.weekly, 42);
    assert.deepEqual(calls[0], { cmd: "C:/tools/agy.exe", args: ["usage"], shell: false, timeout: 15000 });
    readAgyQuota({ run, bin: "C:/npm/agy.cmd" });
    const win = process.platform === "win32";
    assert.deepEqual(calls[1], { cmd: win ? '"C:/npm/agy.cmd"' : "C:/npm/agy.cmd", args: ["usage"], shell: win, timeout: 15000 });
    assert.deepEqual(readAgyQuota({ run: () => ({ error: new Error("spawn agy ENOENT") }) }), { ok: false, error: "spawn agy ENOENT" });
    assert.deepEqual(readAgyQuota({ run: () => ({ status: 1, stdout: "Please sign in\n" }) }), { ok: false, error: "agy usage printed nothing parseable (exit 1)" });
    assert.deepEqual(readAgyQuota({ run: () => ({ status: 1, stdout: USAGE }) }), { ok: false, error: "agy usage exited with status 1" });
    assert.deepEqual(readAgyQuota({ run: () => ({ status: null, signal: "SIGTERM", stdout: USAGE }) }), { ok: false, error: "agy usage terminated by signal SIGTERM" });
    assert.deepEqual(
      readAgyQuota({
        run: () => {
          throw new Error("boom");
        },
      }),
      { ok: false, error: "boom" },
    );
  });
});

describe("paneOf", () => {
  test("the latest live round on the worker, and the rounds its pane has taken since it was launched", () => {
    const job = jobOf(
      { worker: AGY_STD },
      { kind: "followup", mode: "followup", worker: AGY_STD },
      { kind: "followup", mode: "followup", worker: AGY_STD, deadAt: 1 },
      { worker: { terminal: "terminal-9", tier: "deep", model: "anthropic/claude-opus-5-5" } },
    );
    assert.deepEqual(paneOf(job, "terminal-7"), { round: 2, cli: "agy", model: "gemini-4-hydrogen-high", tier: "standard", rounds: 2 });
    assert.deepEqual(paneOf(job, "terminal-9"), { round: 4, cli: "omp", model: "anthropic/claude-opus-5-5", tier: "deep", rounds: 1 });
    assert.equal(paneOf(job, "terminal-5"), null);
    assert.equal(paneOf(job, null), null);
    // A fresh round on the same terminal id is a new launch: the count starts again there.
    const relaunched = jobOf({ worker: AGY_STD }, { kind: "followup", mode: "followup", worker: AGY_STD }, { kind: "followup", worker: AGY_STD }, { kind: "followup", mode: "followup", worker: AGY_STD });
    assert.equal(paneOf(relaunched, "terminal-7").rounds, 2);
  });
});

describe("assessRound: tier, model and effort from the work", () => {
  const assessWork = (task, extra = {}) => assessRound({ job: jobOf(), kind: "work", prompt: promptOf(task), ...extra });

  test("deep reasoning picks the deep tier; three deep signals or more raise it to xhigh", () => {
    const hard = assessWork(DEEP_TASK);
    assert.deepEqual(hard.recommend, { cli: "agy", cliReason: null, tier: "deep", model: "gemini-4-neon-xhigh", effort: "xhigh", afterFail: false, brief: "deep", mode: "fresh", resume: false });
    assert.deepEqual(hard.signals.deep, ["nguyen nhan goc", "dieu tra", "chap chon", "crash"]);
    const kaizen = assessWork("Kaizen trang sản phẩm theo DNA mới.").recommend;
    assert.deepEqual([kaizen.tier, kaizen.model, kaizen.effort, kaizen.brief], ["deep", "gemini-4-neon-high", "high", "deep"]);
    // A guard is not the work: what a clause says not to do does not count; the next clause does.
    const guarded = assessWork("Sửa lỗi padding nút mua. Không điều tra/sửa shop khác; do not touch excluded INP #311.");
    assert.deepEqual([guarded.signals.deep, guarded.recommend.tier], [[], "standard"]);
    assert.deepEqual(assessWork("Lỗi không ổn định, điều tra nguyên nhân gốc.").signals.deep, ["nguyen nhan goc", "dieu tra"]);
  });

  test("a short spelled-out mechanical task runs on hydrogen-low; a longer one on the tier's medium", () => {
    const quick = assessWork("Chạy lại gate qa_validate rồi chụp màn hình trang chủ.");
    assert.deepEqual(quick.signals.mechanical, ["chup man hinh", "chay lai", "qa_validate"]);
    assert.deepEqual([quick.recommend.tier, quick.recommend.model, quick.recommend.effort, quick.recommend.brief], ["mechanical", "gemini-4-hydrogen-low", "low", "fast"]);
    const pages = Array.from({ length: 30 }, (_, i) => `- /pages/trang-${i}`).join("\n");
    const longer = assessWork(`Chạy lại gate qa_validate rồi chụp màn hình các trang sau:\n${pages}`);
    assert.ok(longer.signals.taskChars > 400 && longer.signals.taskChars < 1500, String(longer.signals.taskChars));
    assert.deepEqual([longer.recommend.tier, longer.recommend.model, longer.recommend.effort], ["mechanical", "gemini-4-hydrogen-medium", "medium"]);
    // A file name or folder is not the work: theme.css and assets/css/ do not make a push a CSS change.
    const push = assessWork("Push --only assets/theme.css và assets/css/base.css lên theme đã bind, chụp ảnh màn hình 375 và 1440.");
    assert.deepEqual([push.signals.standard, push.signals.mechanical, push.recommend.tier, push.recommend.model], [[], ["push --only", "chup anh"], "mechanical", "gemini-4-hydrogen-low"]);
  });

  test("a targeted change, or a mechanical step next to one, runs standard on hydrogen-high; no task is warned about", () => {
    const css = assessWork("Sửa lỗi padding nút mua trên mobile.");
    assert.deepEqual(css.recommend, { cli: "agy", cliReason: null, tier: "standard", model: "gemini-4-hydrogen-high", effort: "high", afterFail: false, brief: "standard", mode: "fresh", resume: false });
    assert.deepEqual(css.signals.standard, ["padding", "mobile", "sua loi"]);
    assert.equal(assessWork("Đổi link nút mua và sửa CSS màu nút.").recommend.tier, "standard");
    const empty = assessRound({ job: jobOf(), kind: "work", prompt: "" });
    assert.equal(empty.recommend.tier, "standard");
    assert.match(empty.warnings.join("\n"), /no task text to read/);
  });

  test("close rounds run mechanical and review rounds standard, with no brief, whatever the job's verdicts", () => {
    for (const [kind, tier, model] of [["close", "mechanical", "gemini-4-hydrogen-medium"], ["review", "standard", "gemini-4-hydrogen-high"]]) {
      const r = assessRound({ job: jobOf({ worker: AGY_STD, verification: FAIL }), kind, prompt: promptOf(DEEP_TASK) }).recommend;
      assert.deepEqual([r.tier, r.model, r.brief, r.afterFail], [tier, model, "none", false], kind);
    }
  });
});

describe("assessRound after a FAIL", () => {
  test("the next round climbs one tier and one effort, on a new pane that resumes the conversation", () => {
    const a = assessRound({ job: jobOf({ worker: AGY_STD, verification: FAIL }), kind: "followup", worker: "terminal-7", prompt: "Sửa tiếp lỗi padding.", paneAlive: "alive" });
    assert.deepEqual(a.recommend, { cli: "agy", cliReason: null, tier: "deep", model: "gemini-4-neon-xhigh", effort: "xhigh", afterFail: true, brief: "deep", mode: "fresh", resume: true });
    assert.deepEqual(a.signals.afterFail, { fromRound: 1, failed: ["dashboard"], ran: { tier: "standard", model: "gemini-4-hydrogen-high", effort: "high" } });
    assert.match(a.reasons.join("\n"), /below what the round needs: a new pane on gemini-4-neon-xhigh that resumes the conversation/);
  });

  test("a FAIL on a model no tier serves is assessed from the task alone, with a warning", () => {
    const orchestrator = { terminal: "terminal-7", cli: "agy", tier: null, model: "gemini-pro-orchestrator", effort: "high" };
    const a = assessRound({ job: jobOf({ worker: orchestrator, verification: FAIL }), kind: "work", prompt: promptOf("Sửa lỗi padding trên mobile.") });
    assert.deepEqual([a.recommend.tier, a.recommend.afterFail], ["standard", false]);
    assert.match(a.warnings.join("\n"), /FAILed on gemini-pro-orchestrator, which no tier serves: assessed from the task alone/);
  });
});

describe("assessRound: the cli", () => {
  test("a spent Gemini window moves the round to omp at the same tier, keeping only the effort the task asks", () => {
    const quota = parseAgyUsage(USAGE);
    const hard = assessRound({ job: jobOf(), kind: "work", prompt: promptOf(DEEP_TASK), quota });
    assert.deepEqual(hard.recommend, {
      cli: "omp",
      cliReason: "agy Gemini quota spent (5-hour 0% until 2026-12-13T05:00:00Z)",
      tier: "deep",
      model: null,
      effort: "xhigh",
      afterFail: false,
      brief: "deep",
      mode: "fresh",
      resume: false,
    });
    assert.equal(assessRound({ job: jobOf(), kind: "work", prompt: promptOf("Sửa lỗi padding."), quota }).recommend.effort, null);
  });

  test("a low quota is warned about; without agy the round runs omp with the reason dispatch needs", () => {
    const pct = LOW_QUOTA_PCT - 1;
    const low = assessRound({ job: jobOf(), kind: "work", prompt: promptOf("Sửa lỗi padding."), quota: { gemini: { weekly: pct, fiveHour: 80, weeklyResetAt: "2026-12-15T00:00:00Z", fiveHourResetAt: null } } });
    assert.equal(low.recommend.cli, "agy");
    assert.match(low.warnings.join("\n"), new RegExp(`agy Gemini quota is low \\(weekly ${pct}%, 5-hour 80%; weekly resets 2026-12-15T00:00:00Z\\)`));
    const missing = assessRound({ job: jobOf(), kind: "work", prompt: promptOf("Sửa lỗi padding."), agyMissing: "agy command not found on PATH" }).recommend;
    assert.deepEqual([missing.cli, missing.cliReason, missing.model], ["omp", "agy unavailable: agy command not found on PATH", null]);
  });
});

describe("assessRound: where a followup goes", () => {
  const passed = jobOf({ worker: AGY_STD, verification: { dashboard: { status: "PASS" } } });
  const followup = (job, prompt, extra = {}) => assessRound({ job, kind: "followup", worker: "terminal-7", prompt, paneAlive: "alive", ...extra });

  test("a live pane that serves the tier takes the followup typed into it; a pane below it is resumed on a new pane", () => {
    assert.deepEqual(followup(passed, "Sửa thêm padding nút mua.").recommend, {
      cli: "agy",
      cliReason: null,
      tier: "standard",
      model: "gemini-4-hydrogen-high",
      effort: "high",
      afterFail: false,
      brief: "standard",
      mode: "followup",
      resume: false,
    });
    const deeper = followup(passed, "Kaizen lại kiến trúc phần giỏ hàng.").recommend;
    assert.deepEqual([deeper.mode, deeper.resume, deeper.model], ["fresh", true, "gemini-4-neon-high"]);
  });

  test("a long pane gets a clean new one, a closed pane is resumed, a pane on the other cli is replaced", () => {
    const rounds = Array.from({ length: PANE_ROUNDS_BEFORE_FRESH }, (_, i) => (i ? { kind: "followup", mode: "followup", worker: AGY_STD } : { worker: AGY_STD }));
    const long = followup(jobOf(...rounds), "Sửa thêm padding.");
    assert.deepEqual([long.recommend.mode, long.recommend.resume], ["fresh", false]);
    assert.match(long.reasons.join("\n"), new RegExp(`has taken ${PANE_ROUNDS_BEFORE_FRESH} rounds since it started`));

    const gone = followup(passed, "Sửa thêm padding.", { paneAlive: "gone" }).recommend;
    assert.deepEqual([gone.mode, gone.resume], ["fresh", true]);

    const ompPane = jobOf({ worker: { terminal: "terminal-7", tier: "standard", model: "anthropic/claude-sonnet-5-5" } });
    const switched = followup(ompPane, "Sửa thêm padding.");
    assert.deepEqual([switched.recommend.cli, switched.recommend.mode, switched.recommend.resume], ["agy", "fresh", false]);
    assert.match(switched.reasons.join("\n"), /terminal-7 runs omp, the round runs agy: a new pane/);
  });

  test("on omp a followup typed into the pane leaves model and effort to the pane", () => {
    const ompPane = jobOf({ worker: { terminal: "terminal-7", tier: "deep", model: "anthropic/claude-opus-5-5" } });
    assert.deepEqual(followup(ompPane, DEEP_TASK, { agyMissing: "agy command not found on PATH" }).recommend, {
      cli: "omp",
      cliReason: "agy unavailable: agy command not found on PATH",
      tier: "deep",
      model: null,
      effort: null,
      afterFail: false,
      brief: "deep",
      mode: "followup",
      resume: false,
    });
  });
});

describe("assessRound: Shopify work (owner rule 06/12/2026, E:/Work/AGENTS.md §19)", () => {
  const OPUS = SHOPIFY_OMP.model;
  const SHOP = { shop: "demo.myshopify.com", title: "Sửa header" };
  const shopJob = (...rounds) => ({ ...jobOf(...rounds), subject: SHOP });
  const opusPane = (extra = {}) => ({ worker: { terminal: "terminal-7", tier: null, model: OPUS, effort: "high" }, ...extra });
  const followup = (job, extra = {}) => assessRound({ job, kind: "followup", worker: "terminal-7", prompt: promptOf("Sửa thêm padding nút mua."), paneAlive: "alive", ...extra });

  test("runs on omp with the Shopify model at effort high whatever the tier, which still sets the brief, ahead of agy and its quota", () => {
    const a = assessRound({ job: shopJob(), kind: "work", prompt: promptOf("Đẩy lại file assets/app.js bằng push --only."), quota: parseAgyUsage(USAGE) });
    const cliReason = `Shopify work (shop demo.myshopify.com): owner rule 06/12/2026 runs it on omp ${OPUS} (E:/Work/AGENTS.md §19)`;
    assert.deepEqual(a.recommend, { cli: "omp", cliReason, tier: "mechanical", model: OPUS, effort: "high", afterFail: false, brief: "fast", mode: "fresh", resume: false });
    assert.deepEqual(a.signals.shopify, ["shop demo.myshopify.com"]);
    assert.equal(a.signals.quota, undefined, "the quota decides nothing for Shopify work");
    // Close and review rounds of Shopify work follow the same rule, with no brief.
    for (const kind of ["close", "review"]) {
      const r = assessRound({ job: shopJob(), kind }).recommend;
      assert.deepEqual([r.cli, r.model, r.effort, r.brief], ["omp", OPUS, "high", "none"], kind);
    }
  });

  test("shopifyEvidence reads the shop, the title, the folder (the one passed before the job's), an earlier round's reason and the task", () => {
    assert.deepEqual(shopifyEvidence({ subject: { title: "QA theme Shopify" }, rounds: [] }), ["job title"]);
    assert.deepEqual(shopifyEvidence({ subject: {}, cwd: "E:/Work/shopify/rebel", rounds: [] }), ["folder E:/Work/shopify/rebel"]);
    assert.deepEqual(shopifyEvidence({ subject: {}, cwd: "E:/Work/shopify/rebel", rounds: [] }, "", "E:/Work/haravan/s2"), []);
    assert.deepEqual(shopifyEvidence({ subject: {}, rounds: [{ worker: { reason: "Shopify work (job title): owner rule" } }] }), ["an earlier round's reason"]);
    assert.deepEqual(shopifyEvidence({ subject: {}, rounds: [] }, "Sửa section trên Shopify."), ["task text"]);
    assert.deepEqual(shopifyEvidence({ subject: { shop: "s2.myharavan.com", title: "Sửa header" }, cwd: "E:/Work/haravan/s2", rounds: [] }, "Sửa header."), []);
  });

  test("a followup goes into the pane on the Shopify model; a pane on another model is replaced by a new pane that resumes it", () => {
    const passed = shopJob(opusPane({ verification: { dashboard: { status: "PASS" } } }));
    assert.deepEqual(followup(passed).recommend, {
      cli: "omp",
      cliReason: `Shopify work (shop demo.myshopify.com): owner rule 06/12/2026 runs it on omp ${OPUS} (E:/Work/AGENTS.md §19)`,
      tier: "standard",
      model: null,
      effort: null,
      afterFail: false,
      brief: "standard",
      mode: "followup",
      resume: false,
    });
    const sonnet = followup(shopJob({ worker: { terminal: "terminal-7", tier: "standard", model: "anthropic/claude-sonnet-5-5", effort: "medium" } }));
    assert.deepEqual([sonnet.recommend.mode, sonnet.recommend.resume, sonnet.recommend.model, sonnet.recommend.effort], ["fresh", true, OPUS, "high"]);
    assert.match(sonnet.reasons.join("\n"), /terminal-7 runs anthropic\/claude-sonnet-5-5, Shopify work runs on anthropic\/claude-opus-5-5: a new pane that resumes the conversation/);
  });

  test("after a FAIL on the Shopify pane a new pane resumes it one effort above the higher of high and the failed round's", () => {
    const atHigh = followup(shopJob(opusPane({ verification: FAIL })));
    assert.deepEqual([atHigh.recommend.mode, atHigh.recommend.resume, atHigh.recommend.model, atHigh.recommend.effort], ["fresh", true, OPUS, "xhigh"]);
    assert.match(atHigh.reasons.join("\n"), /round 1 FAILed on terminal-7: a new pane on anthropic\/claude-opus-5-5 at effort xhigh resumes the conversation/);
    assert.deepEqual(atHigh.warnings, [], "the tier the Shopify model has none of is no warning");
    const atXhigh = followup(shopJob({ worker: { terminal: "terminal-7", tier: "deep", model: OPUS, effort: "xhigh" }, verification: FAIL }));
    assert.deepEqual([atXhigh.recommend.model, atXhigh.recommend.effort, atXhigh.recommend.afterFail], [OPUS, "max", true]);
    // A FAIL on an agy round of a job that turns out to be Shopify work starts the Shopify model one effort up.
    const fromAgy = followup(shopJob({ worker: AGY_STD, verification: FAIL }));
    assert.deepEqual([fromAgy.recommend.cli, fromAgy.recommend.model, fromAgy.recommend.effort, fromAgy.recommend.tier], ["omp", OPUS, "xhigh", "deep"]);
  });
});

describe("applyBrief", () => {
  test("places the brief before the task heading, replaces an earlier one, and none removes it", () => {
    const prompt = promptOf("Sửa lỗi padding.");
    const fast = applyBrief(prompt, "fast");
    assert.equal(fast.split("<!-- leader-brief:start -->").length, 2);
    assert.ok(fast.indexOf("<!-- leader-brief:end -->") < fast.indexOf("\n# Việc\n"), "the brief comes before the task");
    assert.match(fast, /Leader chọn mức fast/);
    assert.match(fast, /Việc cơ học/);
    assert.doesNotMatch(fast, /suy luận sâu/);

    const deep = applyBrief(fast, "deep");
    assert.equal(deep.split("<!-- leader-brief:start -->").length, 2, "one brief block after a re-dispatch");
    assert.match(deep, /Leader chọn mức deep/);
    assert.doesNotMatch(deep, /Việc cơ học/);

    const none = applyBrief(deep, "none");
    assert.doesNotMatch(none, /leader-brief/);
    assert.ok(none.startsWith(HEADER.trimEnd()));
    assert.equal(taskTextOf(none), "Sửa lỗi padding.");

    const top = applyBrief("Làm tiếp phần còn lại.", "standard");
    assert.ok(top.startsWith("<!-- leader-brief:start -->"));
    assert.match(top, /Leader chọn mức standard/);

    const crlf = applyBrief(promptOf("Sửa lỗi padding.").replace(/\n/g, "\r\n"), "fast");
    assert.ok(crlf.startsWith("# Worker\r\n") && crlf.indexOf("<!-- leader-brief:end -->") < crlf.indexOf("# Việc\r\n"), "a CRLF prompt gets the brief between header and task too");
    assert.equal(taskTextOf(crlf), "Sửa lỗi padding.");
  });
});

describe("the assess command", () => {
  /** An adhoc job whose round-1 prompt holds `task` (null leaves the {{TASK}} marker). */
  function adhocJob(w, task) {
    const r = cli(w, ["init", "--kind", "adhoc", "--slug", "assess", "--title", "Assess test"]);
    assert.equal(r.code, 0, r.stderr);
    if (task !== null) fs.writeFileSync(r.last.promptPath, fs.readFileSync(r.last.promptPath, "utf8").replace("{{TASK}}", task));
    return r.last.jobDir;
  }
  /** A file standing in for the agy CLI (assess --no-quota and dispatch never run it). */
  function fakeAgy(w) {
    const bin = path.join(w.root, "bin", process.platform === "win32" ? "agy.exe" : "agy");
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, "fake-agy");
    return bin;
  }
  /** The CLI arguments of a printed command line after `node <leader-job.mjs>`. */
  const argsOf = (command) => command.match(/"[^"]*"|\S+/g).slice(2).map((t) => (t.startsWith('"') ? JSON.parse(t) : t));

  test("prints the recommendation and a dispatch command that dispatch accepts as printed", () => {
    const w = world();
    const bin = fakeAgy(w);
    const dir = adhocJob(w, DEEP_TASK);
    const r = cli(w, ["assess", "--job", dir, "--no-quota"], { LEADER_AGY_BIN: bin });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([r.last.cmd, r.last.round, r.last.kind], ["assess", 1, "work"]);
    assert.deepEqual([r.last.recommend.cli, r.last.recommend.tier, r.last.recommend.model, r.last.recommend.brief], ["agy", "deep", "gemini-4-neon-xhigh", "deep"]);
    assert.ok(r.last.command.endsWith("--worker <TERMINAL> --kind work --cli agy --tier deep --model gemini-4-neon-xhigh --brief deep"), r.last.command);
    assert.match(r.last.note, /create the pane first/);
    assert.equal(r.last.signals.quota, undefined, "--no-quota reads no quota");

    const d = cli(w, argsOf(r.last.command).map((a) => (a === "<TERMINAL>" ? "terminal-a1" : a)), { LEADER_AGY_BIN: bin });
    assert.equal(d.code, 0, d.stderr);
    assert.deepEqual([d.last.cli, d.last.tier, d.last.model, d.last.brief], ["agy", "deep", "gemini-4-neon-xhigh", "deep"]);
    assert.match(fs.readFileSync(d.last.promptPath, "utf8"), /Leader chọn mức deep/);
  });

  test("an explicit --prompt is the one judged and the one the printed command sends", () => {
    const w = world();
    const bin = fakeAgy(w);
    // The job's own prompt holds a deep task, so a mechanical verdict proves the custom prompt was read.
    const dir = adhocJob(w, DEEP_TASK);
    const custom = path.join(w.root, "prompt dir", "custom prompt.md");
    fs.mkdirSync(path.dirname(custom), { recursive: true });
    fs.writeFileSync(custom, "Job {{JOB}}.\n\nĐẩy lại file assets/app.js bằng push --only rồi chụp màn hình trang chủ.\n\nReport vào: {{REPORT_PATH}}\n");
    const r = cli(w, ["assess", "--job", dir, "--prompt", custom, "--no-quota"], { LEADER_AGY_BIN: bin });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([r.last.recommend.tier, r.last.recommend.model, r.last.recommend.brief], ["mechanical", "gemini-4-hydrogen-low", "fast"]);
    assert.ok(r.last.command.includes(` --prompt ${JSON.stringify(custom.replaceAll("\\", "/"))} `), r.last.command);

    const d = cli(w, argsOf(r.last.command).map((a) => (a === "<TERMINAL>" ? "terminal-a1" : a)), { LEADER_AGY_BIN: bin });
    assert.equal(d.code, 0, d.stderr);
    assert.deepEqual([d.last.tier, d.last.model, d.last.brief], ["mechanical", "gemini-4-hydrogen-low", "fast"]);
    assert.match(fs.readFileSync(d.last.promptPath, "utf8"), /Đẩy lại file assets\/app\.js bằng push --only/);
  });

  test("a prompt still holding {{TASK}} is warned about and assessed as a guess", () => {
    const w = world();
    const r = cli(w, ["assess", "--job", adhocJob(w, null), "--no-quota"], { LEADER_AGY_BIN: fakeAgy(w) });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.last.warnings.join("\n"), /still holds the \{\{TASK\}\} marker: run fill-task first/);
    assert.match(r.last.warnings.join("\n"), /no task text to read/);
    assert.equal(r.last.recommend.tier, "standard");
  });

  test("without agy the command runs omp with the reason dispatch asks for", () => {
    const w = world();
    const r = cli(w, ["assess", "--job", adhocJob(w, "Sửa lỗi padding nút mua trên mobile.")], { LEADER_AGY_BIN: "" });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([r.last.recommend.cli, r.last.recommend.cliReason], ["omp", "agy unavailable: agy command disabled via LEADER_AGY_BIN"]);
    assert.match(r.last.command, / --cli omp --reason "agy unavailable: agy command disabled via LEADER_AGY_BIN" --tier standard --brief standard$/);
  });

  test("a followup goes into the live Agy pane; once the pane is gone, to a new pane that resumes it", () => {
    const w = world();
    const bin = fakeAgy(w);
    // The Manager lists a live worker in leader-terminals.json; dispatch only marks a listed one as agy.
    const registry = (workers) => fs.writeFileSync(path.join(w.config, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders: ["terminal-1"], workers }));
    registry({ "terminal-a2": { leaderId: "terminal-1", title: "agy" } });
    const dir = adhocJob(w, "Sửa lỗi padding nút mua trên mobile.");
    const d = cli(w, ["dispatch", "--job", dir, "--worker", "terminal-a2", "--cli", "agy", "--tier", "standard"], { LEADER_AGY_BIN: bin });
    assert.equal(d.code, 0, d.stderr);
    fs.writeFileSync(path.join(dir, "assess.r2.prompt.md"), "Sửa thêm padding nút mua.\n");

    const live = cli(w, ["assess", "--job", dir, "--no-quota"], { LEADER_AGY_BIN: bin });
    assert.equal(live.code, 0, live.stderr);
    assert.deepEqual([live.last.kind, live.last.worker, live.last.recommend.mode], ["followup", "terminal-a2", "followup"]);
    assert.deepEqual(live.last.warnings, []);
    assert.ok(live.last.command.endsWith("--worker terminal-a2 --kind followup --cli agy --tier standard --brief standard"), live.last.command);

    registry({});
    const gone = cli(w, ["assess", "--job", dir, "--no-quota"], { LEADER_AGY_BIN: bin });
    assert.equal(gone.code, 0, gone.stderr);
    assert.deepEqual([gone.last.recommend.mode, gone.last.recommend.resume], ["fresh", true]);
    assert.ok(gone.last.command.endsWith("--worker <NEW TERMINAL> --kind followup --cli agy --resume --tier standard --model gemini-4-hydrogen-high --brief standard"), gone.last.command);
  });

  test("Shopify work: the command names omp, the model, its effort and the folder, no tier, and dispatch accepts it as printed", () => {
    const w = world();
    const bin = fakeAgy(w);
    const dir = adhocJob(w, "Sửa lỗi padding nút mua trên mobile.");
    const folder = path.join(w.root, "shopify", "rebel");
    fs.mkdirSync(folder, { recursive: true });
    const f = folder.replaceAll("\\", "/");
    const r = cli(w, ["assess", "--job", dir, "--cwd", folder, "--no-quota"], { LEADER_AGY_BIN: bin });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([r.last.recommend.cli, r.last.recommend.tier, r.last.recommend.model, r.last.recommend.effort], ["omp", "standard", SHOPIFY_OMP.model, "high"]);
    assert.deepEqual(r.last.signals.shopify, [`folder ${f}`]);
    const cwdArg = /\s/.test(f) ? JSON.stringify(f) : f;
    assert.ok(
      r.last.command.endsWith(`--worker <TERMINAL> --kind work --cli omp --reason ${JSON.stringify(r.last.recommend.cliReason)} --cwd ${cwdArg} --model ${SHOPIFY_OMP.model} --effort high --brief standard`),
      r.last.command,
    );

    const d = cli(w, argsOf(r.last.command).map((a) => (a === "<TERMINAL>" ? "terminal-a1" : a)), { LEADER_AGY_BIN: bin });
    assert.equal(d.code, 0, d.stderr);
    assert.match(d.last.input, new RegExp(`^omp --model ${SHOPIFY_OMP.model.replace("/", "\\/")} --thinking high `));

    // The folder stays on the job: the next round is Shopify work without --cwd, and the closed pane is resumed.
    fs.writeFileSync(path.join(dir, "assess.r2.prompt.md"), "Sửa thêm padding nút mua.\n");
    const next = cli(w, ["assess", "--job", dir, "--no-quota"], { LEADER_AGY_BIN: bin });
    assert.equal(next.code, 0, next.stderr);
    assert.deepEqual(next.last.signals.shopify, [`folder ${f}`, "an earlier round's reason"]);
    assert.ok(next.last.command.endsWith(`--kind followup --cli omp --reason ${JSON.stringify(next.last.recommend.cliReason)} --resume --model ${SHOPIFY_OMP.model} --effort high --brief standard`), next.last.command);
  });
});
