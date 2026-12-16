// leader-guard.test.mjs - behavioral tests for the Leader terminal guard hook.
//
// A Leader may not end its turn while a dispatched job is open (session_stop) and may not do
// worker work (tool_call): edit a theme, run a write-class theme CLI command, write the sheet,
// run a page-writing script, or investigate the work itself past a small budget of reads between
// two worker dispatches. Everything runs against temp dirs; the real data root, the real
// registry and the real ~/.omp are never touched.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire, syncBuiltinESMExports } from "node:module";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = path.join(REPO, "src", "omp-hooks");
const CLI = path.join(REPO, "scripts", "leader", "leader-job.mjs");

// The hook imports its siblings by extensionless relative specifier, which Node's ESM
// resolver rejects: copy the unit into a temp tree as .mts with the specifiers rewritten.
const UNIT = ["edit-mode", "theme-paths", "edit-guard-policy", "theme-push-policy", "app-restart-policy", "run-state", "leader-guard"];
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "leader-guard-"));
const SPECIFIER_RE = new RegExp(`from "\\./(${UNIT.join("|")})"`, "g");
for (const name of UNIT) {
  const source = fs.readFileSync(path.join(SRC, `${name}.ts`), "utf8").replace(SPECIFIER_RE, 'from "./$1.mts"');
  fs.writeFileSync(path.join(TEMP, `${name}.mts`), source);
}
const guard = await import(pathToFileURL(path.join(TEMP, "leader-guard.mts")).href);
const { default: leaderGuardHook, findOpenJobs, findLeakedWorkers, buildStopReason, canonicalTool, investigationLabel, isExactFileRead, LEADER_READ_ALLOW_ROOTS } = guard;

const LEADER = "terminal-7";
const OTHER_LEADER = "terminal-9";
const ENV_KEYS = ["ANTIFAN_TERMINAL_SESSION_ID", "ANTIFAN_CONFIG_DIR", "ANTIFAN_DATA_ROOT", "LEADER_JOBS_ROOT", "LEADER_RUNS_DIR"];
const ENV_AT_LOAD = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const made = [];

after(() => {
  for (const key of ENV_KEYS) {
    if (ENV_AT_LOAD[key] === undefined) delete process.env[key];
    else process.env[key] = ENV_AT_LOAD[key];
  }
  for (const dir of [TEMP, ...made]) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

let jobsRoot;
let runsDir;
let configDir;
let themeRoot;
let plainDir;

/** Arms the process env as the terminal `terminal` of a world whose registry lists `leaders`. */
function arm({ terminal = LEADER, leaders = [LEADER] } = {}) {
  process.env.ANTIFAN_TERMINAL_SESSION_ID = terminal;
  process.env.ANTIFAN_CONFIG_DIR = configDir;
  process.env.LEADER_JOBS_ROOT = jobsRoot;
  process.env.LEADER_RUNS_DIR = runsDir;
  fs.writeFileSync(path.join(configDir, "leader-terminals.json"), JSON.stringify({ schema: 1, leaders, workers: {} }));
}

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  jobsRoot = tempDir("leader-jobs-");
  runsDir = tempDir("leader-runs-");
  configDir = tempDir("leader-config-");
  themeRoot = tempDir("leader-theme-");
  for (const dir of ["layout", "templates", "sections", "snippets", "assets", "config"]) {
    fs.mkdirSync(path.join(themeRoot, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(themeRoot, "sections", "hero.liquid"), "<div></div>\n");
  plainDir = tempDir("leader-plain-");
  arm();
});

function makeHook({ hasUI = true } = {}) {
  const handlers = new Map();
  const warnings = [];
  const pi = {
    on: (event, fn) => handlers.set(event, fn),
    logger: { info: () => {}, warn: (message) => warnings.push(message) },
  };
  leaderGuardHook(pi);
  const ctx = { cwd: plainDir, sessionManager: { getSessionId: () => "omp-session" }, hasUI };
  return {
    warnings,
    stop: () => handlers.get("session_stop")({ type: "session_stop", messages: [], stop_hook_active: false }, ctx),
    call: (toolName, input, cwd = plainDir) =>
      handlers.get("tool_call")({ type: "tool_call", toolName, input }, { ...ctx, cwd }),
    through: (extraCtx) => ({
      call: (toolName, input, cwd = plainDir) =>
        handlers.get("tool_call")({ type: "tool_call", toolName, input }, { ...ctx, cwd, ...extraCtx }),
    }),
    /** The host's `tool_result` event for a finished tool call; `content` is serialised like an MCP reply. */
    result: (toolName, content, { isError = false, input = {} } = {}) =>
      handlers.get("tool_result")(
        { type: "tool_result", toolName, toolCallId: "call-1", input, content: [{ type: "text", text: typeof content === "string" ? content : JSON.stringify(content) }], isError },
        ctx,
      ),
    emit: (eventName, event) => handlers.get(eventName)(event, ctx),
  };
}

function writeJob(name, { terminal = LEADER, state = "dispatched", rounds = [{ n: 1 }], ...extra } = {}) {
  const dir = path.join(jobsRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "job.json"),
    JSON.stringify({
      schema: "leader-job/1",
      job: name,
      leader: { terminal, ompSessionId: "s" },
      subject: { kind: "feedback", issueId: "1", host: "Taiz", shop: "shop.example", sheetId: "S" },
      state,
      rounds,
      ...extra,
    }),
  );
  return dir.replace(/\\/g, "/");
}

/** One round per terminal, in order: the last one is the worker the job still talks to. */
const workerRounds = (...terminals) => terminals.map((worker, index) => ({ n: index + 1, worker: { terminal: worker } }));

/** The Manager keeps a run file for every open terminal and removes it when the terminal closes. */
const openTerminal = (terminal, state = "idle", cwd) =>
  fs.writeFileSync(
    path.join(runsDir, `${terminal}.json`),
    JSON.stringify({ schema: 1, terminalSessionId: terminal, state, runSeq: 1, ...(cwd === undefined ? {} : { cwd }) }),
  );

/** A `leader-report/1` file: the status line, prose, and exactly one fenced JSON block. */
function reportText(body = {}, status = "DONE") {
  return [`STATUS: ${status}`, "", "```json", JSON.stringify({ schema: "leader-report/1", ...body }), "```", ""].join("\n");
}

/**
 * A job of this Leader whose round-1 worker ran in `workerCwd` and wrote `report`. `leaderQa: null`
 * leaves the marker out (a job started before the Leader-QA model).
 */
function writeQaJob({ leaderQa = 1, state = "reported", worker = "terminal-12", workerCwd = themeRoot, report = reportText() } = {}) {
  const name = "261123-1200-handover";
  const dir = path.join(jobsRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const reportPath = path.join(dir, "handover.report.md");
  fs.writeFileSync(
    path.join(dir, "job.json"),
    JSON.stringify({
      schema: "leader-job/1",
      job: name,
      leader: { terminal: LEADER, ompSessionId: "s" },
      subject: { kind: "feedback", issueId: "1", host: "Taiz", shop: "shop.example", sheetId: "S" },
      profile: "haravan",
      ...(leaderQa === null ? {} : { leaderQa }),
      state,
      rounds: [{ n: 1, kind: "work", worker: { terminal: worker }, reportPath: slash(reportPath) }],
    }),
  );
  if (report !== null) fs.writeFileSync(reportPath, report);
  openTerminal(worker, "idle", workerCwd);
  return { dir: slash(dir), reportPath };
}

function assertRefused(result, code) {
  assert.ok(result, `expected a refusal ${code}, got ${JSON.stringify(result)}`);
  assert.equal(result.block, true);
  assert.ok(result.reason.startsWith(`${code}:`), `reason ${result.reason}`);
  assert.match(result.reason, /hand this to a worker/);
}

// ---------------------------------------------------------------------------
// session_stop
// ---------------------------------------------------------------------------

test("stop is blocked while a job of this Leader is dispatched, with the exact next command", async () => {
  const dir = writeJob("261030-1340-whenever282", { state: "dispatched" });
  const result = await makeHook().stop();
  assert.equal(result.decision, "block");
  assert.ok(result.reason.includes(dir));
  assert.match(result.reason, /\[dispatched\]/);
  assert.ok(result.reason.includes("node scripts/leader/leader-job.mjs wait-any"));
  assert.match(result.reason, /async:true, timeout:0/);
});

test("stop is blocked for settled and reported jobs and names the round to validate and verify", async () => {
  const settled = writeJob("job-settled", { state: "settled", rounds: [{ n: 1 }, { n: 2 }] });
  const reported = writeJob("job-reported", { state: "reported", rounds: [{ n: 1 }] });
  const result = await makeHook().stop();
  assert.equal(result.decision, "block");
  assert.ok(result.reason.includes(`validate-report --job ${settled} --round 2`));
  assert.ok(result.reason.includes(`verify-sheet --job ${settled} --round 2`));
  assert.ok(result.reason.includes(`verify-sheet --job ${reported} --round 1`));
});

test("stop is blocked while a worker is dead and says to resume on a NEW terminal, not to wait again", async () => {
  const dir = writeJob("job-dead", { state: "worker_dead", rounds: [{ n: 1 }] });
  const result = await makeHook().stop();
  assert.equal(result.decision, "block");
  assert.ok(result.reason.includes(dir));
  assert.match(result.reason, /NEW terminal/);
  assert.ok(!result.reason.includes(`leader-job.mjs wait --job ${dir}`));
});

test("buildStopReason names wait-any only when a job is dispatched", () => {
  const job = (state) => ({ dir: "/jobs/j1", state });
  assert.match(buildStopReason([job("dispatched")]), /leader-job\.mjs wait-any/);
  assert.ok(!buildStopReason([job("reported")]).includes("wait-any"));
  assert.ok(!buildStopReason([job("verified")]).includes("wait-any"));
});

test("stop is allowed for needs_input, verified, user-approved, closed and open jobs", async () => {
  for (const state of ["needs_input", "verified", "user-approved", "closed", "open"]) {
    writeJob(`job-${state}`, { state });
  }
  assert.equal(await makeHook().stop(), undefined);
});

test("stop is allowed when the open job belongs to another Leader", async () => {
  writeJob("job-other", { terminal: OTHER_LEADER, state: "dispatched" });
  assert.equal(await makeHook().stop(), undefined);
});

test("stop is allowed for a terminal that is not a Leader, even with an open job under its id", async () => {
  writeJob("job-mine", { state: "dispatched" });
  arm({ leaders: [OTHER_LEADER] });
  assert.equal(await makeHook().stop(), undefined);
  delete process.env.ANTIFAN_TERMINAL_SESSION_ID;
  assert.equal(await makeHook().stop(), undefined);
});

test("stop fails open on a corrupt job.json, a missing jobs root and a missing registry", async () => {
  const dir = path.join(jobsRoot, "job-corrupt");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "job.json"), '{"leader": {"terminal": "terminal-7"}, "state": "dispat');
  assert.equal(await makeHook().stop(), undefined);

  process.env.LEADER_JOBS_ROOT = path.join(jobsRoot, "absent");
  assert.equal(await makeHook().stop(), undefined);

  process.env.LEADER_JOBS_ROOT = jobsRoot;
  fs.rmSync(path.join(configDir, "leader-terminals.json"));
  writeJob("job-live", { state: "dispatched" });
  assert.equal(await makeHook().stop(), undefined);
});

test("a corrupt job file does not hide another open job of the same Leader", async () => {
  const dir = path.join(jobsRoot, "job-corrupt");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "job.json"), "not json");
  const live = writeJob("job-live", { state: "dispatched" });
  const result = await makeHook().stop();
  assert.equal(result.decision, "block");
  assert.ok(result.reason.includes(live));
  assert.deepEqual(findOpenJobs(LEADER, process.env).map((job) => job.state), ["dispatched"]);
});

test("stop is blocked while a worker terminal of a closed job is still open, naming the terminal and the close call", async () => {
  writeJob("job-closed", { state: "closed", rounds: workerRounds("terminal-85") });
  openTerminal("terminal-85");
  const result = await makeHook().stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /terminal-85: its job is closed, OMP idle/);
  assert.match(result.reason, /terminal\.close \{sessionId, removeMintedProject:true\}/);
  assert.deepEqual(findLeakedWorkers(LEADER, process.env).map((worker) => worker.terminal), ["terminal-85"]);
});

test("stop is blocked for a worker a later round replaced, never for the worker the job still talks to", async () => {
  writeJob("job-replaced", { state: "needs_input", rounds: workerRounds("terminal-82", "terminal-103") });
  openTerminal("terminal-82");
  openTerminal("terminal-103");
  const result = await makeHook().stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /terminal-82: a later round replaced it/);
  assert.ok(!result.reason.includes("terminal-103"), "the current worker is still needed");
});

test("a replaced worker that is still running is told to settle first", async () => {
  writeJob("job-replaced", { state: "needs_input", rounds: workerRounds("terminal-82", "terminal-103") });
  openTerminal("terminal-82", "running");
  const result = await makeHook().stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /terminal-82: .*still running: wait for it to settle first/);
});

test("stop is allowed once the replaced worker's terminal is closed, and only the current one is open", async () => {
  writeJob("job-replaced", { state: "needs_input", rounds: workerRounds("terminal-82", "terminal-103") });
  openTerminal("terminal-103");
  assert.equal(await makeHook().stop(), undefined);
});

test("a terminal another unfinished job of the same Leader still uses is not a leak", async () => {
  writeJob("job-a", { state: "needs_input", rounds: workerRounds("terminal-82", "terminal-103") });
  writeJob("job-b", { state: "needs_input", rounds: workerRounds("terminal-82") });
  openTerminal("terminal-82");
  openTerminal("terminal-103");
  assert.equal(await makeHook().stop(), undefined);
});

test("a worker kept on purpose (workersKept) and another Leader's workers are not this Leader's leak", async () => {
  writeJob("job-kept", { state: "closed", workersKept: true, rounds: workerRounds("terminal-85") });
  writeJob("job-other", { terminal: OTHER_LEADER, state: "closed", rounds: workerRounds("terminal-86") });
  openTerminal("terminal-85");
  openTerminal("terminal-86");
  assert.equal(await makeHook().stop(), undefined);
});

test("an open job and a leaked worker are reported together in one block", async () => {
  const live = writeJob("job-live", { state: "dispatched", rounds: workerRounds("terminal-90") });
  writeJob("job-closed", { state: "closed", rounds: workerRounds("terminal-85") });
  openTerminal("terminal-85");
  const result = await makeHook().stop();
  assert.equal(result.decision, "block");
  assert.ok(result.reason.includes("leader-job.mjs wait-any"));
  assert.match(result.reason, /terminal-85: its job is closed/);
});

test("a missing run file directory is no leak: the stop guard fails open", async () => {
  writeJob("job-closed", { state: "closed", rounds: workerRounds("terminal-85") });
  process.env.LEADER_RUNS_DIR = path.join(runsDir, "absent");
  assert.equal(await makeHook().stop(), undefined);
});

test("the hook and `leader-job.mjs status` name the same leaked workers", () => {
  writeJob("job-closed", { state: "closed", rounds: workerRounds("terminal-85", "terminal-86") });
  writeJob("job-closed-gone", { state: "closed", rounds: workerRounds("terminal-87") });
  writeJob("job-replaced", { state: "needs_input", rounds: workerRounds("terminal-82", "terminal-103") });
  writeJob("job-shared-a", { state: "verified", rounds: workerRounds("terminal-60", "terminal-61") });
  writeJob("job-shared-b", { state: "needs_input", rounds: workerRounds("terminal-60") });
  writeJob("job-kept", { state: "closed", workersKept: true, rounds: workerRounds("terminal-95") });
  writeJob("job-other", { terminal: OTHER_LEADER, state: "closed", rounds: workerRounds("terminal-96") });
  for (const terminal of ["terminal-85", "terminal-86", "terminal-82", "terminal-103", "terminal-60", "terminal-61", "terminal-95", "terminal-96"]) {
    openTerminal(terminal);
  }
  const hook = findLeakedWorkers(LEADER, process.env).map((worker) => worker.terminal).sort();
  const run = spawnSync(process.execPath, [CLI, "status", "--leader", LEADER, "--all"], { encoding: "utf8", env: { ...process.env } });
  assert.equal(run.status, 0, run.stderr);
  const cli = run.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))
    .filter((row) => row.job)
    .flatMap((row) => row.leakedWorkers);
  assert.deepEqual([...new Set(cli)].sort(), hook);
  assert.deepEqual(hook, ["terminal-82", "terminal-85", "terminal-86"]);
});

// ---------------------------------------------------------------------------
// tool_call: Leader terminal
// ---------------------------------------------------------------------------

test("canonicalTool maps every spelling of an MCP tool to one name", () => {
  for (const name of [
    "mcp__antifan_browser_anti_sheet_write_cell",
    "anti.sheet.write_cell",
    "xd://mcp__antifan_browser_anti_sheet_write_cell",
    "mcp__antifan-browser__anti.sheet.write_cell",
  ]) {
    assert.equal(canonicalTool(name), "anti_sheet_write_cell", name);
  }
});

test("theme file writes are refused through edit, write and ast_edit", async () => {
  const hook = makeHook();
  const hero = path.join(themeRoot, "sections", "hero.liquid");
  assertRefused(await hook.call("write", { path: hero, content: "x" }), "REFUSED_LEADER_THEME_EDIT");
  assertRefused(
    await hook.call("write", { path: path.join(themeRoot, "snippets", "new-file.liquid"), content: "x" }),
    "REFUSED_LEADER_THEME_EDIT",
  );
  assertRefused(await hook.call("edit", { input: `[${hero}#ABCD]\nPUT 1:\n+x` }), "REFUSED_LEADER_THEME_EDIT");
  assertRefused(
    await hook.call("ast_edit", { ops: [{ pat: "a", out: "b" }], paths: [`${themeRoot.replace(/\\/g, "/")}/sections/**/*.liquid`] }),
    "REFUSED_LEADER_THEME_EDIT",
  );
  // A relative path resolves against the session cwd.
  assertRefused(await hook.call("write", { path: "sections/hero.liquid", content: "x" }, themeRoot), "REFUSED_LEADER_THEME_EDIT");
});

test("writes outside a theme workspace pass: job ledger, AntiFan repo, plain folders", async () => {
  const hook = makeHook();
  assert.equal(await hook.call("write", { path: path.join(jobsRoot, "job-a", "prompt.md"), content: "x" }), undefined);
  assert.equal(await hook.call("edit", { input: `[${path.join(REPO, "scripts", "leader", "leader-job.mjs")}#ABCD]\nPUT 1:\n+x` }), undefined);
  assert.equal(await hook.call("write", { path: path.join(REPO, "src", "omp-hooks", "leader-guard.ts"), content: "x" }), undefined);
  assert.equal(await hook.call("write", { path: path.join(plainDir, "notes.md"), content: "x" }), undefined);
  assert.equal(await hook.call("read", { path: path.join(themeRoot, "sections", "hero.liquid") }), undefined);
});

test("a job folder nested under a theme-shaped path is still allowed", async () => {
  // The ledger root wins over theme detection (a snapshot may carry theme-like folders).
  for (const dir of ["layout", "templates", "sections"]) fs.mkdirSync(path.join(jobsRoot, dir), { recursive: true });
  const hook = makeHook();
  assert.equal(await hook.call("write", { path: path.join(jobsRoot, "sections", "x.liquid"), content: "x" }), undefined);
});

test("write-class theme CLI commands are refused, read-only ones pass", async () => {
  const hook = makeHook();
  for (const command of [
    "hrv theme push --only sections/hero.liquid",
    "hrv theme publish 123",
    "haravan theme delete 5",
    "shopify theme push --theme 5",
    "shopify theme dev",
    "sapo theme push",
    "hrv api put /web/themes/1.json",
  ]) {
    assertRefused(await hook.call("bash", { command }), "REFUSED_LEADER_THEME_CLI");
  }
  for (const command of ["hrv theme info -j", "hrv theme list", "shopify theme list", "hrv theme push --help", "git status", "node scripts/leader/leader-job.mjs status"]) {
    assert.equal(await hook.call("bash", { command }), undefined, command);
  }
});

test("a read-only sapo command chained on a line is refused for its shape, never as a write; a chained push stays refused", async () => {
  const hook = makeHook();
  const chained = await hook.call("bash", { command: "sapo info; echo done" }, themeRoot);
  assertRefused(chained, "REFUSED_LEADER_THEME_CLI");
  assert.match(chained.reason, /REFUSED_THEME_COMPLEX/);
  assert.doesNotMatch(chained.reason, /changes or syncs a theme/);
  assertRefused(await hook.call("bash", { command: "sapo info; sapo theme push --force" }, themeRoot), "REFUSED_LEADER_THEME_CLI");
  assertRefused(await hook.call("bash", { command: "sapo theme push" }, themeRoot), "REFUSED_LEADER_THEME_CLI");
});

test("PowerShell null-discards and Out-File option values are not theme writes; real theme writes stay refused", async () => {
  const hook = makeHook();
  for (const command of [
    "(git status 2>$null)",
    "git diff | Out-File -Encoding UTF8 E:/Work/scratch/diff.txt",
    "git diff | Out-File -FilePath $null",
    "git diff | Out-File -Width 200 E:/Work/scratch/diff.txt",
    "(git status 2>$null)",
    "git status 2>$null);",
    "echo x > nul)",
    'git commit -m "a>b"',
    'git commit -m "fix: a -> b > c"',
    'echo "x>y"',
    "printf '%s>%s' a b",
    'echo "x > y"',
    'echo "a > b" | rg a',
    'node -e "console.log(1>0)"',
    'python -c "print(1>0)"',
    'rg "x>=1" src',
    'git log --format="%h>%s" -5',
    'gh pr create --title "a>b"',
    "echo 'a > assets/a.css'",
    'git commit -m "a>b" 2>&1',
    "echo x | Tee-Object -FilePath $null",
    "echo x | Tee-Object -Variable v",
    "echo x > /dev/null);",
    "echo x >> $null;",
  ]) {
    assert.equal(await makeHook().call("bash", { command }, themeRoot), undefined, command); // fresh hook: rg/git log spend the investigate budget
  }
  for (const command of [
    "echo x | Out-File -Encoding UTF8 layout/theme.liquid",
    "echo x | Out-File -FilePath assets/app.css -Encoding UTF8",
    "echo x | Out-File -Width 80 -FilePath assets/app.css",
    "echo x | Set-Content -Encoding UTF8 sections/hero.liquid",
    "(git status 2>layout/x.liquid)",
    "echo x | Out-File layout/theme.liquid",
    "Out-File -Encoding layout/theme.liquid",
    "Out-File -Width layout/theme.liquid",
    "Set-Content -Stream assets/a.css",
    "Out-File -InputObject assets/a.css",
    "Add-Content -Encoding assets/a.css",
    "Out-File -Encoding assets/a.css -Encoding UTF8",
    'pwsh -c "Out-File -Encoding layout/theme.liquid"',
    "$(Out-File -Encoding layout/theme.liquid)",
    "echo x > )",
    "echo x > );",
    "rm )",
    "cmd 2>$null)> assets/a.css",
    "(cmd 2>$null)> assets/a.css",
    "echo x>assets/a.css;echo y",
    "Out-File -FilePath:assets/a.css",
    "echo x > $null) assets/a.css",
    'echo "x>y" > assets/a.css',
    'node -e "console.log(1>0)" > assets/a.css',
    'echo "a"> assets/a.css',
    'echo "a\\" > assets/a.css',
    'echo "a" "b\\" > assets/a.css',
    'echo "a>assets/a.css',
    'git commit -m "say \\"a>b\\""', // PowerShell closes the string at \" and redirects into b\\
    'echo "a`" > assets/a.css',
    'echo "a\\"">assets/a.css',
    "echo $'a\\'b'>assets/a.css",
    'bash -c "echo x>assets/a.css"',
    "Tee-Object -FilePath assets/a.css",
    "Tee-Object -FilePath:assets/a.css",
    "Tee-Object -Path:assets/a.css",
    "Tee-Object assets/a.css",
    "echo x | Tee-Object layout/theme.liquid -Append",
    "echo x | tee assets/a.css",
  ]) {
    assert.ok(await hook.call("bash", { command }, themeRoot), command);
  }
});

test("a Leader keeps running Haravan sign-in commands: the worker rule for them does not reach the Leader", async () => {
  const hook = makeHook();
  for (const command of ["hrv whoiam", "hrv select", "hrv select 1000123", "hrv login", "hrv login --no-open", "hrv logout", "hrv refresh-all --force", "hrv whoiam && hrv theme info -j"]) {
    assert.equal(await hook.call("bash", { command }), undefined, command);
  }
  assertRefused(await hook.call("bash", { command: "hrv whoiam; hrv theme push --only a" }), "REFUSED_LEADER_THEME_CLI");
});

test("a Leader is refused a fully scoped shopify theme push that a worker may run after verification", async () => {
  const hook = makeHook();
  assertRefused(
    await hook.call("bash", { command: "shopify theme push --theme 123456789 --store demo-shop --only sections/a.liquid --nodelete" }),
    "REFUSED_LEADER_THEME_CLI",
  );
});

test("an eval cell that starts the theme CLI is refused, one that only mentions it is not", async () => {
  const hook = makeHook();
  assertRefused(
    await hook.call("eval", { code: "import subprocess\nsubprocess.run(['hrv','theme','push','--only','a'])" }),
    "REFUSED_LEADER_THEME_CLI",
  );
  assert.equal(await hook.call("eval", { code: "text = open('report.md').read()\nprint('hrv theme push' in text)" }), undefined);
});

test("an eval cell that spawns a node script with template-literal arguments and a CLI-free storefront string is not refused", async () => {
  const hook = makeHook();
  const cell = [
    "const { execFileSync } = require('child_process');",
    "const extra = { 312: 'Trang loi: https://chalames.vn/pages/about-us (shop chalames-vn.myharavan.com).' };",
    "for (const row of [308, 312]) {",
    "  execFileSync('node',['E:/Work/apps/AntiFan/scripts/leader/untrusted.mjs','--in',`${dir}/customer.txt`,'--label',`#${row} message+devNote`],{cwd:'E:/Work/apps/AntiFan'});",
    "}",
  ].join("\n");
  assert.equal(await hook.call("eval", { code: cell }), undefined);
  // The same shapes that really start the CLI stay refused.
  for (const code of [
    "const { execFileSync } = require('child_process');\nexecFileSync('hrv', ['theme', 'push', '--only', 'a']);",
    "const { execSync } = require('child_process');\nexecSync('hrv theme list', { cwd: dir });",
    "import subprocess\nsubprocess.run(['bash', '-c', 'hrv theme push'])",
    "import os\nos.system('npx hrv theme push --nodelete')",
  ]) {
    assertRefused(await hook.call("eval", { code }), "REFUSED_LEADER_THEME_CLI");
  }
});

test("a bash line whose command word is a variable set to a plain non-CLI literal on the same line is not refused", async () => {
  const hook = makeHook();
  const noted =
    'LJ="node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs"; J=E:/Work/scratch/leader/261111-0143-note-replace-live; ' +
    '$LJ record --job $J --round 1 --kind adhoc --status PASS --note "Leader doc lai issue qua API theo id: n=1, Stage Done; note tam khong con" && ' +
    "node E:/Work/apps/AntiFan/scripts/leader/close-worker.mjs terminal-684 && $LJ close --job $J";
  assert.equal(await hook.call("bash", { command: noted }), undefined);
  assert.equal(await hook.call("bash", { command: 'LJ=node;\n${LJ} scripts/leader/leader-job.mjs record --note "qua API"' }), undefined);
});

test("a bash line that really runs the theme CLI through variables, chains or wrappers stays refused", async () => {
  const hook = makeHook();
  for (const command of [
    "H=hrv; $H theme push --only a",
    "H=hrv; ${H} api put /web/themes/1.json",
    "A=hrv; B=theme; $A $B push --only a",
    'LJ="node x.mjs"; hrv theme push --only a',
    'LJ="node x.mjs"; $LJ record --note "qua API"; hrv theme push --only a',
    // not resolvable from the line itself: an environment variable, a conditional or later reassignment, a mutator word
    '$LJ record --job j --note "qua API xong"',
    'H=node; false || H=hrv; $H api put /web/themes/1.json',
    'H=node; H=hrv; $H api put /web/themes/1.json',
    'H=node; eval "H=hrv"; $H api put /web/themes/1.json',
    'H=node; read H <<< hrv; $H api put /web/themes/1.json',
    'H=hrv; IFS=r; $H api put /web/themes/1.json',
  ]) {
    assertRefused(await hook.call("bash", { command }), "REFUSED_LEADER_THEME_CLI");
  }
});

test("shell writes into a theme folder are refused (best effort), into the ledger are not", async () => {
  const hook = makeHook();
  const hero = path.join(themeRoot, "sections", "hero.liquid").replace(/\\/g, "/");
  assertRefused(await hook.call("bash", { command: `echo x > ${hero}` }), "REFUSED_LEADER_THEME_EDIT");
  assertRefused(await hook.call("bash", { command: `Set-Content -Path "${hero}" -Value x` }), "REFUSED_LEADER_THEME_EDIT");
  assertRefused(await hook.call("bash", { command: "rm hero.liquid", cwd: path.join(themeRoot, "sections") }), "REFUSED_LEADER_THEME_EDIT");
  const note = path.join(jobsRoot, "job-a", "note.md").replace(/\\/g, "/");
  assert.equal(await hook.call("bash", { command: `echo x > ${note}` }), undefined);
  assert.equal(await hook.call("bash", { command: `type ${hero}` }), undefined);
});

// 2026-11-29 kaizen (Leader observed live, bash cwd in a theme workspace): the old rule refused a line whenever a
// write verb appeared anywhere in it - even inside a quoted `--title` - because the cwd alone answered for the target.
// A verb is now refused only when its own target operand resolves into the theme; quoted words are data.
test("a shell write verb is attributed to its target operand, not to the cwd or to quoted words", async () => {
  const hook = makeHook();
  const hero = path.join(themeRoot, "sections", "hero.liquid").replace(/\\/g, "/");
  const theme = slash(themeRoot);
  const scratch = slash(path.join(jobsRoot, "_kaizen-tmp"));
  // The two false positives, run with the bash cwd inside the theme workspace:
  assert.equal(await hook.call("bash", { command: `rm -rf ${scratch}`, cwd: themeRoot }), undefined, "absolute target outside the theme");
  assert.equal(await hook.call("bash", { command: `rm -rf E:/Work/scratch/leader/_kaizen-tmp`, cwd: themeRoot }), undefined, "target under the Leader scratch root");
  const initLine =
    `node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs init --kind adhoc --slug kaizen-leader-guard ` +
    `--title "Kaizen: leader-guard rm false positive, init leader mismatch, worker model resolve" 2>&1 | cut -c1-200`;
  assert.equal(await hook.call("bash", { command: initLine, cwd: themeRoot }), undefined, "a quoted --title word is not a write verb");
  assert.equal(await hook.call("bash", { command: `cp ${hero} ${slash(plainDir)}/backup.json`, cwd: themeRoot }), undefined, "copying a theme file out reads it");
  // The real writes stay refused from every cwd:
  assertRefused(await hook.call("bash", { command: "rm -rf sections/hero.liquid", cwd: themeRoot }), "REFUSED_LEADER_THEME_EDIT");
  assertRefused(await hook.call("bash", { command: "echo x >> notes.txt", cwd: themeRoot }), "REFUSED_LEADER_THEME_EDIT");
  assertRefused(await hook.call("bash", { command: "git rm sections/hero.liquid", cwd: themeRoot }), "REFUSED_LEADER_THEME_EDIT");
  assertRefused(await hook.call("bash", { command: `mv ${slash(plainDir)}/a.md ${theme}/sections`, cwd: plainDir }), "REFUSED_LEADER_THEME_EDIT");
  assertRefused(await hook.call("bash", { command: `bash -c "rm ${hero}"`, cwd: plainDir }), "REFUSED_LEADER_THEME_EDIT");
  assertRefused(await hook.call("bash", { command: `echo $(rm -rf ${theme}/sections)`, cwd: plainDir }), "REFUSED_LEADER_THEME_EDIT");
  assertRefused(await hook.call("bash", { command: `cd ${theme} && rm notes.liquid`, cwd: plainDir }), "REFUSED_LEADER_THEME_EDIT");
});

test("the sheet write tool is refused through the native name, write xd:// and eval", async () => {
  const hook = makeHook();
  const args = { cell: "F12", value: "Done" };
  assertRefused(await hook.call("mcp__antifan_browser_anti_sheet_write_cell", args), "REFUSED_LEADER_SHEET_WRITE");
  assertRefused(
    await hook.call("mcp__antifan_browser_anti_sheet_write_range", { startCell: "F12", values: [["Done"]] }),
    "REFUSED_LEADER_SHEET_WRITE",
  );
  assertRefused(
    await hook.call("eval", { code: "await tool.mcp__antifan_browser_anti_sheet_write_range({startCell: 'F12', values: [['Done']]})" }),
    "REFUSED_LEADER_SHEET_WRITE",
  );
  assertRefused(await hook.call("anti.sheet.write_cell", args), "REFUSED_LEADER_SHEET_WRITE");
  assertRefused(
    await hook.call("write", { path: "xd://mcp__antifan_browser_anti_sheet_write_cell", content: JSON.stringify(args) }),
    "REFUSED_LEADER_SHEET_WRITE",
  );
  assertRefused(
    await hook.call("eval", { code: "await tool.mcp__antifan_browser_anti_sheet_write_cell({cell: 'F12', value: 'Done'})" }),
    "REFUSED_LEADER_SHEET_WRITE",
  );
});

// The user (03/11/2026) lets a Leader operate a page itself: clicks, typing, uploads and in-page
// scripts that write all pass, on the native name, write xd://, eval and Playwright alike. Theme
// files, the theme CLI and the sheet writers stay refused (tests above).
test("a Leader may operate a page: page tools pass on every route", async () => {
  const hook = makeHook();
  for (const name of ["anti_agent_cursor_click", "anti_agent_cursor_type", "anti_agent_sequence", "anti_agent_file_upload", "anti_agent_drop", "anti_agent_drag", "anti_agent_set_control"]) {
    assert.equal(await hook.call(`mcp__antifan_browser_${name}`, { selector: "#x" }), undefined, name);
  }
  assert.equal(await hook.call("write", { path: "xd://mcp__antifan_browser_anti_agent_cursor_click", content: '{"selector":"#save"}' }), undefined);
  assert.equal(await hook.call("eval", { code: "await tool.mcp__antifan_browser_anti_agent_sequence({steps: []})" }), undefined);
  assert.equal(await hook.call("mcp__playwright_browser_click", { ref: "e1" }), undefined);
});

test("a Leader may run an in-page script that writes, inline or from a file, on every route", async () => {
  const hook = makeHook();
  for (const expression of [
    "quickUpdate(288, 'Done')",
    "addNewComment(12, 'ok')",
    "fetch('/cart/add.js', {body: 'id=1'})",
    "fetch(u, { method: 'POST' })",
    "x.open('PUT', u)",
  ]) {
    assert.equal(await hook.call("mcp__antifan_browser_anti_browser_evaluate", { expression }), undefined, expression);
  }
  const write = "quickUpdate(288, 'Done')";
  assert.equal(
    await hook.call("write", { path: "xd://mcp__antifan_browser_anti_browser_evaluate", content: JSON.stringify({ expression: write }) }),
    undefined,
  );
  assert.equal(await hook.call("eval", { code: `await tool.mcp__antifan_browser_anti_browser_evaluate({expression: "${write}"})` }), undefined);
  const file = path.join(plainDir, "write.js");
  fs.writeFileSync(file, "const r = await fetch('/x', { method: 'PATCH' }); r.ok");
  assert.equal(await hook.call("mcp__antifan_browser_anti_browser_evaluate", { expressionFile: "write.js" }), undefined);
});

test("read-only evaluate and screenshots pass on every route", async () => {
  const hook = makeHook();
  const read = "originalFeedback.filter((f) => f.shop === 'whenever').map((f) => f.id)";
  assert.equal(await hook.call("mcp__antifan_browser_anti_browser_evaluate", { expression: read }), undefined);
  assert.equal(
    await hook.call("write", { path: "xd://mcp__antifan_browser_anti_browser_evaluate", content: JSON.stringify({ expression: read }) }),
    undefined,
  );
  assert.equal(await hook.call("eval", { code: `await tool.mcp__antifan_browser_anti_browser_evaluate({expression: "${read}"})` }), undefined);
  assert.equal(await hook.call("mcp__antifan_browser_anti_screenshot_viewport", {}), undefined);
  assert.equal(await hook.call("mcp__antifan_browser_anti_inspect_dom", { selector: "body" }), undefined);
  assert.equal(await hook.call("mcp__antifan_browser_terminal_write", { text: "hello" }), undefined);
});

test("a refusal is reported to the host logger", async () => {
  const hook = makeHook();
  await hook.call("mcp__antifan_browser_anti_sheet_write_cell", { cell: "A1", value: "x" });
  assert.equal(hook.warnings.length, 1);
  assert.match(hook.warnings[0], /^REFUSED_LEADER_SHEET_WRITE/);
});

// ---------------------------------------------------------------------------
// tool_call: terminals that are not a Leader
// ---------------------------------------------------------------------------

test("a terminal that is not a Leader is never gated", async () => {
  const hero = path.join(themeRoot, "sections", "hero.liquid");
  for (const setup of [() => arm({ leaders: [OTHER_LEADER] }), () => delete process.env.ANTIFAN_TERMINAL_SESSION_ID]) {
    arm();
    setup();
    const hook = makeHook();
    assert.equal(await hook.call("write", { path: hero, content: "x" }), undefined);
    assert.equal(await hook.call("bash", { command: "hrv theme push --only a" }), undefined);
    assert.equal(await hook.call("mcp__antifan_browser_anti_sheet_write_cell", { cell: "A1", value: "x" }), undefined);
  }
});

test("a worker terminal (registered under workers, not leaders) is not gated by the Leader guard", async () => {
  fs.writeFileSync(
    path.join(configDir, "leader-terminals.json"),
    JSON.stringify({ schema: 1, leaders: [OTHER_LEADER], workers: { [LEADER]: { leaderId: OTHER_LEADER, assignedAt: 1 } } }),
  );
  const hook = makeHook();
  assert.equal(await hook.call("write", { path: path.join(themeRoot, "sections", "hero.liquid"), content: "x" }), undefined);
  assert.equal(await hook.stop(), undefined);
});

/** Counts the reads of the registry file; `restore()` puts `fs.readFileSync` back. */
function countRegistryReads() {
  const nodeFs = createRequire(import.meta.url)("node:fs");
  const original = nodeFs.readFileSync;
  const state = { reads: 0 };
  nodeFs.readFileSync = function patched(file, ...rest) {
    if (typeof file === "string" && path.basename(file) === "leader-terminals.json") state.reads += 1;
    return original.call(this, file, ...rest);
  };
  syncBuiltinESMExports();
  return {
    state,
    restore() {
      nodeFs.readFileSync = original;
      syncBuiltinESMExports();
    },
  };
}

test("an old registry is parsed once, and a rewrite between two calls is seen at once", async () => {
  const registry = path.join(configDir, "leader-terminals.json");
  const setMtime = (seconds) => fs.utimesSync(registry, seconds, seconds);
  const hourAgo = Date.now() / 1000 - 3600;
  arm({ leaders: [LEADER] });
  setMtime(hourAgo);
  const counter = countRegistryReads();
  try {
    assert.equal(await guard.isLeaderTerminal(), true);
    assert.equal(await guard.isLeaderTerminal(), true);
    assert.equal(counter.state.reads, 1, "an unchanged old file is parsed once");

    // Same size, different content, different (still old) mtime: seen on the next call.
    fs.writeFileSync(registry, JSON.stringify({ schema: 1, leaders: [OTHER_LEADER], workers: {} }));
    setMtime(hourAgo + 60);
    assert.equal(await guard.isLeaderTerminal(), false, "the rewrite is visible at once");

    // A file written just now is inside the racy window: every call reads it.
    arm({ leaders: [LEADER] });
    const before = counter.state.reads;
    assert.equal(await guard.isLeaderTerminal(), true);
    arm({ leaders: [OTHER_LEADER] });
    assert.equal(await guard.isLeaderTerminal(), false, "a same-size rewrite within one timestamp tick is not hidden by the cache");
    assert.ok(counter.state.reads - before >= 2, "a young registry is never served from the cache");
  } finally {
    counter.restore();
  }
});

test("a malformed event or empty tool name never throws and never blocks", async () => {
  const hook = makeHook();
  assert.equal(await hook.call("", {}), undefined);
  assert.equal(await hook.call("write", undefined), undefined);
  assert.equal(await hook.call("bash", { command: 42 }), undefined);
});

// ---------------------------------------------------------------------------
// tool_call: investigation budget
// ---------------------------------------------------------------------------

const INVESTIGATE = "REFUSED_LEADER_INVESTIGATE";
const slash = (target) => target.replace(/\\/g, "/");

function assertInvestigateRefused(result) {
  assert.ok(result, `expected a refusal ${INVESTIGATE}, got ${JSON.stringify(result)}`);
  assert.equal(result.block, true);
  assert.ok(result.reason.startsWith(`${INVESTIGATE}:`), `reason ${result.reason}`);
  assert.match(result.reason, /Bạn là Leader \(điều phối\)/);
  assert.match(result.reason, /Bước 0: điều tra và báo cáo/);
  assert.match(result.reason, /`terminal\.create`/);
}

/** One investigation call per route (native tools, shell, eval, web), all outside the read allow-list. */
function investigations() {
  return [
    ["read", { path: path.join(themeRoot, "sections") }],
    ["grep", { pattern: "hero", path: themeRoot }],
    ["glob", { path: `${slash(themeRoot)}/sections/*.liquid` }],
    ["bash", { command: "git log --oneline -5" }],
    ["eval", { code: "archive.recent_projects()" }],
    ["web_search", { query: "liquid section schema" }],
  ];
}

async function spendBudget(hook) {
  for (const [tool, input] of investigations().slice(0, 4)) {
    assert.equal(await hook.call(tool, input), undefined, `${tool} is within the budget`);
  }
}

test("a Leader's fifth investigation call is refused with REFUSED_LEADER_INVESTIGATE and stays refused", async () => {
  const hook = makeHook();
  const calls = investigations();
  await spendBudget(hook);
  assertInvestigateRefused(await hook.call(...calls[4]));
  assertInvestigateRefused(await hook.call(...calls[5]));
  assertInvestigateRefused(await hook.call(...calls[0]));
  assert.match(hook.warnings.at(-1), new RegExp(`^${INVESTIGATE}:`));
});

test("every route counts toward one budget: lsp, ast_edit, write xd://, eval subprocess, shell", async () => {
  const hook = makeHook();
  const hero = path.join(themeRoot, "sections", "hero.liquid");
  assert.equal(await hook.call("lsp", { action: "diagnostics", file: hero }), undefined);
  assert.equal(await hook.call("ast_edit", { ops: [{ pat: "a", out: "a" }], paths: [plainDir] }), undefined);
  assert.equal(await hook.call("write", { path: "xd://lsp", content: JSON.stringify({ action: "symbols", file: hero }) }), undefined);
  assert.equal(await hook.call("eval", { code: `import subprocess\nsubprocess.run(["git", "-C", r"${themeRoot}", "log"])` }), undefined);
  assertInvestigateRefused(await hook.call("bash", { command: `rg -n hero ${slash(themeRoot)}` }));
});

test("a real dispatch resets the budget: terminal.create or a terminal.write that carries an instruction", async () => {
  const created = { sessionId: "terminal-12", cwd: "E:/Work/scratch/leader/x", workerOf: LEADER };
  const written = { written: true, woke: false, writtenAt: 1, run: { state: "idle", stale: false, runSeq: 1 } };
  const instruction = "Bước 0: điều tra và báo cáo kết quả";
  const refusedCall = investigations()[4];
  for (const dispatch of [
    (hook) => hook.result("mcp__antifan_browser_terminal_create", created),
    (hook) => hook.result("terminal.create", created),
    (hook) => hook.result("mcp__antifan_browser_terminal_write", written, { input: { sessionId: "terminal-12", input: `${instruction}\r` } }),
    (hook) => hook.result("mcp__antifan_browser_terminal_write", written, { input: { sessionId: "terminal-12", message: instruction } }),
    (hook) =>
      hook.result("write", written, {
        input: { path: "xd://mcp__antifan_browser_terminal_write", content: JSON.stringify({ sessionId: "terminal-12", input: `${instruction}\r` }) },
      }),
    (hook) =>
      hook.result("write", written, {
        input: { path: "xd://mcp__antifan_browser_terminal_write", content: JSON.stringify({ sessionId: "terminal-12", message: instruction }) },
      }),
  ]) {
    const hook = makeHook();
    await spendBudget(hook);
    assertInvestigateRefused(await hook.call(...refusedCall));
    await dispatch(hook);
    await spendBudget(hook);
    assertInvestigateRefused(await hook.call(...refusedCall));
  }
});

test("a confirmed write that carries no instruction does not reset: keys, empty, blank or token-sized text, unreadable arguments", async () => {
  const written = { written: true, woke: false, writtenAt: 1 };
  const nativeWrite = "mcp__antifan_browser_terminal_write";
  const viaDevice = (content) => ({ path: "xd://mcp__antifan_browser_terminal_write", content });
  for (const [toolName, input] of [
    [nativeWrite, { sessionId: "terminal-12", key: "enter" }],
    [nativeWrite, { sessionId: "terminal-12", keys: ["ctrl+c", "enter"] }],
    [nativeWrite, { sessionId: "terminal-12", input: "" }],
    [nativeWrite, { sessionId: "terminal-12", input: "  \r" }],
    [nativeWrite, { sessionId: "terminal-12", input: "ok\r" }],
    [nativeWrite, { sessionId: "terminal-12", message: "ok" }],
    [nativeWrite, { sessionId: "terminal-12", input: "\u0001\u0002\u0003 a b c d e f g h \r\n" }],
    [nativeWrite, { sessionId: "terminal-12" }],
    ["write", viaDevice(JSON.stringify({ sessionId: "terminal-12", key: "enter" }))],
    ["write", viaDevice(JSON.stringify({ sessionId: "terminal-12", input: "ok\r" }))],
    ["write", viaDevice("{not json")],
  ]) {
    const hook = makeHook();
    await spendBudget(hook);
    await hook.result(toolName, written, { input: toolName === "write" ? input : input });
    assertInvestigateRefused(await hook.call(...investigations()[4]));
  }
  const hook = makeHook();
  await spendBudget(hook);
  await hook.result(nativeWrite, { written: false }, { input: { sessionId: "terminal-12", input: "a long enough instruction here" } });
  assertInvestigateRefused(await hook.call(...investigations()[4]));
});

function exactFile(name, bytes = 20) {
  const file = path.join(plainDir, name);
  fs.writeFileSync(file, "x".repeat(bytes));
  return file;
}

test("an exact single-file read is free; directories, globs, big, missing and past-session files count", async () => {
  const hook = makeHook();
  const small = exactFile("note.txt");
  await spendBudget(hook);
  for (const target of [small, `${slash(small)}:1-10`, `${slash(small)}:raw`, `${slash(small)}:2-3:raw`]) {
    assert.equal(await hook.call("read", { path: target }), undefined, `exact read ${target}`);
  }
  assert.equal(await hook.call("write", { path: "xd://read", content: JSON.stringify({ path: small }) }), undefined);
  const big = exactFile("big.bin", 2 * 1024 * 1024 + 1);
  const edge = exactFile("edge.bin", 2 * 1024 * 1024);
  assert.equal(await hook.call("read", { path: edge }), undefined, "the size cap itself still fits");
  const dataRoot = path.join(tempDir("leader-omp-"), ".omp");
  const session = path.join(dataRoot, "agent", "sessions", "proj", "a.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  fs.writeFileSync(session, "{}");
  process.env.ANTIFAN_DATA_ROOT = dataRoot;
  assert.equal(isExactFileRead({ toolName: "read", input: { path: session }, cwd: plainDir }), false);
  for (const target of [plainDir, `${slash(plainDir)}/*.txt`, big, path.join(plainDir, "missing.txt"), session]) {
    assertInvestigateRefused(await hook.call("read", { path: target }));
  }
  assertInvestigateRefused(await hook.call("grep", { pattern: "x", path: small }));
  assertInvestigateRefused(await hook.call("bash", { command: `cat ${slash(small)}` }));
});

test("exact reads are limited per dispatch window and a dispatch restores both allowances", async () => {
  const hook = makeHook();
  const small = exactFile("note.txt");
  await spendBudget(hook);
  for (let i = 0; i < 8; i += 1) assert.equal(await hook.call("read", { path: small }), undefined, `exact read ${i + 1}`);
  assertInvestigateRefused(await hook.call("read", { path: small }));
  await hook.result("terminal.create", { sessionId: "terminal-12" });
  await spendBudget(hook);
  for (let i = 0; i < 8; i += 1) assert.equal(await hook.call("read", { path: small }), undefined, `exact read ${i + 1} after dispatch`);
  assertInvestigateRefused(await hook.call("read", { path: small }));
});

// --- files a Leader-QA report hands over -------------------------------------------------------

/**
 * Spends the eight exact single-file reads of the window, so the next filed read is charged: only the
 * hand-over rule can still make it free. Call after `spendBudget`.
 */
async function exhaustExactReads(hook) {
  const filler = exactFile("filler.txt");
  for (let i = 0; i < 8; i += 1) assert.equal(await hook.call("read", { path: filler }), undefined, `filler read ${i + 1}`);
}

test("a leaderQa job's newest report makes read and grep of the handed-over files free", async () => {
  const hero = path.join(themeRoot, "sections", "hero.liquid");
  const css = path.join(plainDir, "app.css");
  fs.writeFileSync(css, "body{}\n");
  const backup = path.join(themeRoot, "backup", "hero.liquid");
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.writeFileSync(backup, "<div></div>\n");
  writeQaJob({
    report: reportText({
      files: ["sections/hero.liquid", slash(css)],
      handover: {
        checks: [{ url: "https://shop.example/?themeid=1", viewport: "375x812", selector: ".hero", expect: "visible" }],
        backup: slash(backup),
        risks: ["the slider still crops at 320"],
      },
    }),
  });
  const hook = makeHook();
  await spendBudget(hook);
  for (const target of [hero, `${slash(hero)}:1-10`, `${slash(hero)}:2-3:raw`, slash(css), slash(backup)]) {
    assert.equal(await hook.call("read", { path: target }), undefined, `the report handed over ${target}`);
  }
  assert.equal(await hook.call("grep", { pattern: "div", path: hero }), undefined, "grep of a handed-over file");
  assert.equal(await hook.call("grep", { pattern: "div", path: `${slash(hero)};${slash(css)}` }), undefined, "grep of several handed-over files");
  assertInvestigateRefused(await hook.call(...investigations()[4]), "the free reads spent nothing");

  // Only the listed files, only as files: everything else still spends and is blocked.
  await exhaustExactReads(hook);
  assert.equal(await hook.call("read", { path: hero }), undefined, "the hand-over is free even past the exact-read allowance");
  const other = path.join(themeRoot, "assets", "other.css");
  fs.writeFileSync(other, "x{}\n");
  assertInvestigateRefused(await hook.call("read", { path: other }), "a file the report does not name");
  assertInvestigateRefused(await hook.call("read", { path: path.join(themeRoot, "sections") }), "a directory never qualifies");
  assertInvestigateRefused(await hook.call("read", { path: `${slash(themeRoot)}/sections/*.liquid` }), "a glob never qualifies");
  assertInvestigateRefused(await hook.call("grep", { pattern: "x", path: themeRoot }), "grep over the whole workspace");
  assertInvestigateRefused(await hook.call("bash", { command: `cat ${slash(hero)}` }), "a shell read is not a read tool");
});

test("the same handed-over path is charged for a job without leaderQa", async () => {
  const hero = path.join(themeRoot, "sections", "hero.liquid");
  writeQaJob({ leaderQa: null, report: reportText({ files: ["sections/hero.liquid"] }) });
  const hook = makeHook();
  await spendBudget(hook);
  await exhaustExactReads(hook);
  assertInvestigateRefused(await hook.call("read", { path: hero }));
  assertInvestigateRefused(await hook.call("grep", { pattern: "div", path: hero }));
});

test("a report whose files the tool does not name, or a path outside the job's workspace, is charged", async () => {
  const hero = path.join(themeRoot, "sections", "hero.liquid");
  const outside = path.join(tempDir("leader-elsewhere-"), "hero.liquid");
  fs.writeFileSync(outside, "<div></div>\n");
  writeQaJob({ report: reportText({ files: ["sections/hero.liquid"] }) });
  const hook = makeHook();
  await spendBudget(hook);
  await exhaustExactReads(hook);
  assertInvestigateRefused(await hook.call("read", { path: outside }), "another folder's file of the same name");
  const sameFile = makeHook();
  await spendBudget(sameFile);
  await exhaustExactReads(sameFile);
  assert.equal(await sameFile.call("read", { path: hero }), undefined, "the same file under the worker's folder is free");
});

test("a missing or unparsable newest report hands over nothing", async () => {
  const hero = path.join(themeRoot, "sections", "hero.liquid");
  for (const report of [
    null,
    "STATUS: DONE\n\nno fenced block here\n",
    "STATUS: DONE\n\n```json\n{\"files\":[\"sections/hero.liquid\"]\n```\n",
    ["STATUS: DONE", "", "```json", "{}", "```", "", "```json", "{}", "```", ""].join("\n"),
    "no status line\n\n```json\n{\"files\":[\"sections/hero.liquid\"]}\n```\n",
  ]) {
    writeQaJob({ report });
    const hook = makeHook();
    await spendBudget(hook);
    await exhaustExactReads(hook);
    assertInvestigateRefused(await hook.call("read", { path: hero }), `report ${JSON.stringify(report)} hands over nothing`);
  }
});

const SHELL_PANE = { written: true, woke: false, writtenAt: 1 };
const WRITE = "mcp__antifan_browser_terminal_write";

async function resets(result, toolName, input) {
  const hook = makeHook();
  await spendBudget(hook);
  await hook.result(toolName, result, { input });
  return (await hook.call(...investigations()[4])) === undefined;
}

test("text typed into a bare shell pane does not reset; a live agent run or an omp start does", async () => {
  const chatter = { sessionId: "terminal-12", input: "echo okokokokokokok\r" };
  assert.equal(await resets(SHELL_PANE, WRITE, chatter), false, "no run in the result");
  assert.equal(await resets({ ...SHELL_PANE, run: { state: "ended", stale: true } }, WRITE, chatter), false, "ended run");
  assert.equal(await resets({ ...SHELL_PANE, run: { state: "idle", stale: true } }, WRITE, chatter), false, "stale run");
  assert.equal(await resets({ ...SHELL_PANE, run: { state: "idle", stale: false } }, WRITE, chatter), true, "live idle agent");
  assert.equal(await resets({ ...SHELL_PANE, run: { state: "running", stale: false } }, WRITE, chatter), true, "live running agent");
  const start = { sessionId: "terminal-12", input: 'omp "@E:/Work/scratch/leader/x/dev.prompt.md"\r' };
  assert.equal(await resets(SHELL_PANE, WRITE, start), true, "omp start in a shell pane");
  assert.equal(await resets(SHELL_PANE, WRITE, { sessionId: "terminal-12", input: "omp\r" }), false, "too short");
  assert.equal(await resets(SHELL_PANE, WRITE, { sessionId: "terminal-12", input: "echo omp \"@a.md\" please" }), false, "omp is not the command");
});

test("terminal.create that reused an existing pane does not reset; a fresh one does", async () => {
  assert.equal(await resets({ sessionId: "terminal-12", reused: true, ownerBound: true }, "terminal.create", {}), false);
  assert.equal(await resets({ sessionId: "terminal-12", reused: false }, "terminal.create", {}), true);
  assert.equal(await resets({ sessionId: "terminal-12", ownerBound: true }, "terminal.create", {}), true);
});

test("an unreadable result or one without written:true resets nothing", async () => {
  const input = { sessionId: "terminal-12", input: "Bước 0: điều tra và báo cáo kết quả" };
  const run = { state: "idle", stale: false };
  for (const result of ["{not json", "", "ok", {}, { run }, { written: "true", run }, { written: 1, run }, { written: false, run }]) {
    assert.equal(await resets(result, WRITE, input), false, JSON.stringify(result));
  }
  assert.equal(await resets("{not json", "terminal.create", {}), false);
  assert.equal(await resets({}, "terminal.create", {}), false);
});

test("a dispatch sent with the text alias counts like input, under the same length rule", async () => {
  const run = { written: true, woke: false, writtenAt: 1, run: { state: "idle", stale: false } };
  const text = "Bước 0: điều tra và báo cáo kết quả\r";
  assert.equal(await resets(run, WRITE, { sessionId: "terminal-12", text }), true);
  assert.equal(await resets(run, WRITE, { sessionId: "terminal-12", text: "ok\r" }), false);
  assert.equal(await resets(SHELL_PANE, WRITE, { sessionId: "terminal-12", text: 'omp "@E:/x/dev.prompt.md"\r' }), true);
  const device = (args) => ({ path: "xd://mcp__antifan_browser_terminal_write", content: JSON.stringify(args) });
  assert.equal(await resets(run, "write", device({ sessionId: "terminal-12", text })), true);
});

test("a text that was never submitted, or an omp line without a prompt file, does not reset", async () => {
  const live = { written: true, woke: false, writtenAt: 1, run: { state: "idle", stale: false } };
  assert.equal(await resets(live, WRITE, { sessionId: "terminal-12", input: "aaaaaaaaaaaaaaaa" }), false, "typed, no Enter");
  assert.equal(await resets(live, WRITE, { sessionId: "terminal-12", text: "aaaaaaaaaaaaaaaa" }), false);
  assert.equal(await resets(live, WRITE, { sessionId: "terminal-12", input: "aaaaaaaaaaaaaaaa\n" }), true, "newline submits");
  assert.equal(await resets(live, WRITE, { sessionId: "terminal-12", input: "aaaaaaaaaaaaaaaa\r" }), true);
  assert.equal(await resets(live, WRITE, { sessionId: "terminal-12", message: "aaaaaaaaaaaaaaaa" }), true, "message is submitted by the host");
  assert.equal(await resets(SHELL_PANE, WRITE, { sessionId: "terminal-12", input: "omp --version --aaaa\r" }), false, "no prompt file");
  assert.equal(await resets(SHELL_PANE, WRITE, { sessionId: "terminal-12", input: 'omp "@E:/x/dev.prompt.md"' }), false, "not submitted");
  assert.equal(await resets(SHELL_PANE, WRITE, { sessionId: "terminal-12", input: 'omp.exe --model x "@E:/x/dev.prompt.md"\r' }), true);
  assert.equal(await resets(SHELL_PANE, WRITE, { sessionId: "terminal-12", input: "omp send me@ now please\r" }), false, "@ not followed by a path");
});

test("past sessions stay out of the free reads by real path, junction and profile folder", async () => {
  const omp = path.join(tempDir("leader-omp-"), ".omp");
  const sessions = path.join(omp, "agent", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const real = path.join(sessions, "a.jsonl");
  fs.writeFileSync(real, "{}");
  const profile = path.join(omp, "profiles", "work", "agent", "sessions");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, "b.jsonl"), "{}");
  const alias = path.join(tempDir("leader-link-"), "innocent");
  fs.symlinkSync(sessions, alias, "junction");
  const env = { ANTIFAN_DATA_ROOT: omp };
  const exact = (target) => isExactFileRead({ toolName: "read", input: { path: target }, cwd: plainDir }, env);
  assert.equal(exact(real), false);
  assert.equal(exact(path.join(profile, "b.jsonl")), false, "profile sessions");
  assert.equal(exact(path.join(alias, "a.jsonl")), false, "junction into the sessions folder");
  const ordinary = path.join(omp, "config.yml");
  fs.writeFileSync(ordinary, "x");
  assert.equal(exact(ordinary), true, "an ordinary file next to them is still exact");
  const label = (target) => investigationLabel({ toolName: "read", input: { path: target }, cwd: plainDir }, env);
  assert.notEqual(label(real), null);
  assert.notEqual(label(path.join(profile, "b.jsonl")), null);
  assert.equal(label(ordinary), null, "allow-listed config stays free");
  const aliasInOmp = path.join(omp, "alias");
  fs.symlinkSync(sessions, aliasInOmp, "junction");
  assert.notEqual(label(path.join(aliasInOmp, "a.jsonl")), null, "a junction inside an allowed root into sessions");
});

test("only a successful dispatch resets: a request, an error, an unconfirmed write or another tool does not", async () => {
  const hook = makeHook();
  await spendBudget(hook);
  assert.equal(await hook.call("mcp__antifan_browser_terminal_create", { cwd: slash(plainDir) }), undefined);
  assert.equal(await hook.call("mcp__antifan_browser_terminal_write", { sessionId: "terminal-12", input: "x" }), undefined);
  await hook.result("mcp__antifan_browser_terminal_create", "TERMINAL_FORBIDDEN: not a Leader", { isError: true });
  await hook.result("mcp__antifan_browser_terminal_write", "POLICY_DENIED: refused", { isError: true });
  await hook.result("mcp__antifan_browser_terminal_write", { written: false, woke: false });
  for (const name of ["terminal_list", "terminal_wait", "terminal_close", "terminal_resize", "anti_browser_evaluate"]) {
    await hook.result(`mcp__antifan_browser_${name}`, { written: true, closed: true });
  }
  assertInvestigateRefused(await hook.call(...investigations()[4]));
});

test("allow-listed reads and the Leader's own coordination calls never use the budget", async () => {
  const hook = makeHook();
  const job = path.join(jobsRoot, "261102-1017-demo");
  fs.mkdirSync(job, { recursive: true });
  const report = path.join(job, "dev.report.md");
  fs.writeFileSync(report, "STATUS: DONE\n");
  const free = [];
  for (const root of LEADER_READ_ALLOW_ROOTS) {
    free.push(["read", { path: path.join(root, "agent", "x.md") }]);
    free.push(["grep", { pattern: "x", path: `${slash(root)}/**/*.md` }]);
    free.push(["glob", { path: `${slash(root)}/*.json` }]);
    free.push(["bash", { command: `cat ${slash(root)}/notes.md` }]);
  }
  free.push(
    ["read", { path: report }],
    ["read", { path: `${slash(report)}:1-40` }],
    ["read", { path: slash(job) }],
    ["grep", { pattern: "STATUS", path: slash(jobsRoot) }],
    ["bash", { command: `cat ${slash(report)}` }],
    ["bash", { command: `ls ${slash(jobsRoot)}` }],
    ["bash", { command: `rg -n STATUS ${slash(jobsRoot)}` }],
    ["bash", { command: `cd ${slash(job)} && ls` }],
    ["bash", { command: `node scripts/leader/leader-job.mjs status --job ${slash(job)}` }],
    ["bash", { command: "node E:/Work/apps/AntiFan/scripts/leader/wait-workers.mjs --w terminal-12,1700000000000,1 --all" }],
    ["bash", { command: `node scripts/leader/leader-job.mjs verify-sheet --job ${slash(job)} --round 1 | rg -c ok` }],
    ["bash", { command: "git merge leader-guard-investigate-budget" }],
    ["bash", { command: "git worktree remove ../wt/x" }],
    ["eval", { code: `print(open(r"${report}").read())` }],
  );
  for (const uri of [
    "skill://antifan-leader",
    "skill://antifan-leader/references/leader-discipline.md:1-30",
    "memory://root",
    "local://notes.md",
    "out://",
    "agent://0-Scout",
    "proc://",
    "history://1",
    "artifact://8:34-64",
    "xd://lsp",
  ]) {
    free.push(["read", { path: uri }]);
  }
  free.push(["glob", { path: "local://*.md" }]);
  for (const name of [
    "mcp__antifan_browser_terminal_list",
    "mcp__antifan_browser_terminal_wait",
    "mcp__antifan_browser_terminal_close",
    "mcp__antifan_browser_terminal_create",
    "mcp__antifan_browser_terminal_write",
    "mcp__antifan_browser_core_query",
    "mcp__antifan_browser_core_context_pack_v2",
    "mcp__antifan_browser_anti_browser_evaluate",
    "mcp__antifan_browser_anti_screenshot_viewport",
    "todo",
    "task",
    "wait",
  ]) {
    free.push([name, { expression: "document.title", sessionId: "terminal-12", cwd: slash(job) }]);
  }
  free.push(
    ["ask", { html: "<form><p>stop: money</p><p>Buy the domain for 12 USD?</p></form>" }],
    ["write", { path: path.join(job, "dev.prompt.md"), content: "# prompt" }],
    ["edit", { input: `[${slash(path.join(job, "dev.prompt.md"))}#ABCD]\nPUT 1:\n+x` }],
  );
  for (const [tool, input] of free) {
    assert.equal(await hook.call(tool, input), undefined, `${tool} ${JSON.stringify(input)} must not count`);
  }
  await spendBudget(hook);
  assertInvestigateRefused(await hook.call(...investigations()[4]));
});

test("classification: what counts as an investigation call and what does not", () => {
  const label = (toolName, input) => investigationLabel({ toolName, input, cwd: plainDir });
  const hero = path.join(themeRoot, "sections", "hero.liquid");
  const sessions = path.join(os.homedir(), ".omp", "agent", "sessions", "proj", "a.jsonl");
  const counted = [
    ["read", { path: hero }],
    ["read", { path: sessions }],
    ["read", { path: "~/.omp/agent/sessions/x.jsonl" }],
    ["read", { path: "https://example.com/docs" }],
    ["read", { path: "pr://12" }],
    ["grep", { pattern: "x", path: `${slash(jobsRoot)};${slash(themeRoot)}` }],
    ["grep", { pattern: "x" }],
    ["glob", { path: "**/*.liquid" }],
    ["lsp", { action: "diagnostics", file: "*" }],
    ["lsp", { action: "references", file: hero, symbol: "x" }],
    ["ast_edit", { ops: [], paths: [plainDir] }],
    ["web_search", { query: "x" }],
    ["bash", { command: "git status" }],
    ["bash", { command: "git -C E:/x log -3" }],
    ["bash", { command: "git --no-pager diff HEAD~1" }],
    ["bash", { command: "git worktree list" }],
    ["bash", { command: "git branch -a" }],
    ["bash", { command: `rg -n hero ${hero}` }],
    ["bash", { command: "grep -rn hero ." }],
    ["bash", { command: `cat ${hero}` }],
    ["bash", { command: "ls" }],
    ["bash", { command: `ls ${themeRoot}` }],
    ["bash", { command: "find . -name '*.liquid'" }],
    ["bash", { command: `Get-Content ${hero}` }],
    ["bash", { command: `type ${hero}` }],
    ["bash", { command: `powershell -NoProfile -Command "Get-ChildItem ${themeRoot}"` }],
    ["bash", { command: `cd ${slash(themeRoot)} && rg hero` }],
    ["bash", { command: "echo start; git log -1" }],
    ["bash", { command: "ls", cwd: themeRoot }],
    ["eval", { code: "archive.recent_projects()" }],
    ["eval", { code: "await archive.search('x')" }],
    ["eval", { code: `glob.glob(r"${sessions}")` }],
    ["eval", { code: 'subprocess.run(["git", "log"])' }],
    ["eval", { code: "!git log -3" }],
    ["eval", { code: `print(open(r"${hero}").read())` }],
    ["eval", { code: `await tool.grep({pattern: "x", path: "${slash(themeRoot)}"})` }],
    ["eval", { code: 'await tool.web_search({query: "x"})' }],
    ["write", { path: "xd://lsp", content: JSON.stringify({ action: "symbols", file: hero }) }],
  ];
  for (const [tool, input] of counted) assert.ok(label(tool, input), `${tool} ${JSON.stringify(input)} should count`);
  const free = [
    ["bash", { command: "git merge x" }],
    ["bash", { command: "git commit -m x" }],
    ["bash", { command: "git worktree add -b b ../wt/b" }],
    ["bash", { command: "git branch -D old" }],
    ["bash", { command: "git push origin x" }],
    ["bash", { command: "node scripts/leader/leader-job.mjs status --job x" }],
    ["bash", { command: "node scripts/leader/leader-job.mjs status --job x | rg ok | head -3" }],
    ["bash", { command: "echo hello" }],
    ["mcp__antifan_browser_anti_browser_evaluate", { expression: "document.title" }],
    ["eval", { code: "print(1 + 1)" }],
    ["eval", { code: "cat = 3\nprint(cat)" }],
    ["eval", { code: "items.find(x => x.id === 3)" }],
    ["read", {}],
    ["read", { path: 42 }],
    ["lsp", { action: "status" }],
    ["ast_edit", { ops: [] }],
    ["terminal.list", {}],
  ];
  for (const [tool, input] of free) assert.equal(label(tool, input), null, `${tool} ${JSON.stringify(input)} must not count`);
});

test("Leader QA: read-only AntiFan storefront checks and screenshot reads never use the budget; source reads still do", async () => {
  const hook = makeHook();
  const qaTools = [
    "anti_browser_evaluate",
    "anti_browser_navigate",
    "anti_browser_tabs_create",
    "anti_browser_tabs_activate",
    "anti_browser_tabs_list",
    "anti_browser_wait",
    "anti_browser_set_viewport",
    "anti_inspect_dom",
    "anti_inspect_layout",
    "anti_inspect_styles",
    "anti_inspect_snapshot",
    "anti_inspect_responsive_matrix",
    "anti_screenshot_viewport",
    "anti_screenshot_full_page",
    "anti_qa_visual_quality",
    "anti_qa_page_structure",
    "anti_visual_compare",
  ];
  for (let round = 0; round < 3; round += 1) {
    for (const name of qaTools) {
      const input = { expression: "document.title", url: "https://shop.example/?themeid=1", selector: ".x", sessionId: "terminal-12" };
      assert.equal(await hook.call(`mcp__antifan_browser_${name}`, input), undefined, `${name} must not count`);
      assert.equal(await hook.call("write", { path: `xd://mcp__antifan_browser_${name}`, content: JSON.stringify(input) }), undefined, `xd ${name} must not count`);
    }
  }
  for (const shot of ["E:/Work/scratch/leader/x/shot.png", path.join(themeRoot, "shot-375.jpg"), `${slash(path.join(plainDir, "m.webp"))}:raw`]) {
    for (let i = 0; i < 12; i += 1) assert.equal(await hook.call("read", { path: shot }), undefined, `reading ${shot} must not count`);
  }
  // The QA calls spent nothing: the theme source is still budgeted and blocked on the fifth call.
  await spendBudget(hook);
  assertInvestigateRefused(await hook.call(...investigations()[4]));
  assert.ok(investigationLabel({ toolName: "read", input: { path: path.join(themeRoot, "sections", "hero.liquid") }, cwd: plainDir }), "theme source still counts");
  const sessions = path.join(os.homedir(), ".omp", "agent", "sessions", "proj", "shot.png");
  assert.ok(investigationLabel({ toolName: "read", input: { path: sessions }, cwd: plainDir }), "a past-session image still counts");
  assert.ok(investigationLabel({ toolName: "read", input: { path: "https://example.com/a.png" }, cwd: plainDir }), "an image URL still counts");
});

test("a call refused for another reason keeps its own code, spends nothing, and wins over an empty budget", async () => {
  const hook = makeHook();
  const hero = path.join(themeRoot, "sections", "hero.liquid");
  for (let i = 0; i < 6; i += 1) {
    assertRefused(await hook.call("write", { path: hero, content: "x" }), "REFUSED_LEADER_THEME_EDIT");
  }
  await spendBudget(hook);
  assertRefused(await hook.call("write", { path: hero, content: "x" }), "REFUSED_LEADER_THEME_EDIT");
  assertRefused(await hook.call("bash", { command: "git log; hrv theme push --only a" }), "REFUSED_LEADER_THEME_CLI");
  assertInvestigateRefused(await hook.call(...investigations()[4]));
});

test("a terminal that is not a Leader never uses the budget", async () => {
  for (const setup of [
    () => arm({ leaders: [OTHER_LEADER] }),
    () => delete process.env.ANTIFAN_TERMINAL_SESSION_ID,
    () => fs.writeFileSync(path.join(configDir, "leader-terminals.json"), "{not json"),
    () =>
      fs.writeFileSync(
        path.join(configDir, "leader-terminals.json"),
        JSON.stringify({ schema: 1, leaders: [OTHER_LEADER], workers: { [LEADER]: { leaderId: OTHER_LEADER, assignedAt: 1 } } }),
      ),
  ]) {
    arm();
    setup();
    const hook = makeHook();
    for (let round = 0; round < 3; round += 1) {
      for (const [tool, input] of investigations()) assert.equal(await hook.call(tool, input), undefined, `${tool} on a non-Leader`);
    }
  }
});

test("a call whose context has no UI, or does not say, is neither refused nor counted, and the write boundary still applies to it", async () => {
  const hook = makeHook();
  for (const hasUI of [false, undefined]) {
    const headless = hook.through({ hasUI });
    for (let round = 0; round < 3; round += 1) {
      for (const [tool, input] of investigations()) assert.equal(await headless.call(tool, input), undefined, `${tool} with hasUI=${hasUI}`);
    }
    assertRefused(await headless.call("write", { path: path.join(themeRoot, "sections", "hero.liquid"), content: "x" }), "REFUSED_LEADER_THEME_EDIT");
    assertRefused(await headless.call("bash", { command: "hrv theme push --only a" }), "REFUSED_LEADER_THEME_CLI");
  }
  await spendBudget(hook);
  assertInvestigateRefused(await hook.call(...investigations()[4]));
});

test("a guard failure or a malformed event never blocks, never throws and never spends the budget", async () => {
  const hook = makeHook();
  const exploding = {};
  Object.defineProperty(exploding, "path", {
    enumerable: true,
    get() {
      throw new Error("state exploded");
    },
  });
  assert.equal(await hook.call("read", exploding), undefined);
  assert.match(hook.warnings.at(-1), /tool_call check failed, call allowed: state exploded/);
  await spendBudget(hook);
  assertInvestigateRefused(await hook.call(...investigations()[4]));

  for (const [tool, input] of [
    ["read", { path: 42 }],
    ["read", undefined],
    ["grep", { path: ["a"] }],
    ["glob", { path: 7 }],
    ["lsp", { file: {} }],
    ["ast_edit", { paths: "x" }],
    ["bash", { command: 42 }],
    ["bash", { command: "\u0000'\"|&&;;|" }],
    ["eval", { code: null }],
  ]) {
    assert.equal(await makeHook().call(tool, input), undefined, `${tool} ${JSON.stringify(input)}`);
  }
  for (const event of [
    undefined,
    null,
    {},
    { toolName: 42 },
    { toolName: "mcp__antifan_browser_terminal_create", content: 7 },
    { toolName: "mcp__antifan_browser_terminal_write", content: [{ type: "text", text: "{not json" }, null] },
    { toolName: "write", input: { path: 5 }, content: [] },
  ]) {
    assert.equal(await hook.emit("tool_result", event), undefined);
  }
});

// ---------------------------------------------------------------------------
// decide, don't ask
// ---------------------------------------------------------------------------

const ASK = "REFUSED_LEADER_ASK_REVERSIBLE";

/** The refusal tells the Leader to decide, give a one-line reason and go on, and names the five stop conditions. */
function assertDecideReason(reason) {
  assert.ok(reason.startsWith(`${ASK}:`), reason);
  assert.match(reason, /pick the safest option yourself/);
  assert.match(reason, /one-line reason/);
  assert.match(reason, /keep going/);
  assert.match(reason, /`stop: <class>`/);
  for (const name of ["destructive", "scope", "money", "unexplained", "prereq"]) assert.ok(reason.includes(`${name} (`), `${name} in ${reason}`);
  assert.doesNotMatch(reason, /hand this to a worker/);
}

const assistantSaid = (text) => ({ role: "assistant", content: [{ type: "thinking", thinking: "Hỏi owner?" }, { type: "text", text }], stopReason: "stop" });
const stopAfter = (text, extra = {}) => ({ type: "session_stop", messages: [], turn_id: 4, last_assistant_message: assistantSaid(text), stop_hook_active: false, ...extra });

test("a Leader's ask that names no stop condition is refused with REFUSED_LEADER_ASK_REVERSIBLE", async () => {
  const hook = makeHook();
  for (const [tool, input] of [
    ["ask", { html: '<form><p>Which breakpoint first?</p><label><input type="radio" name="bp" value="375" checked> 375</label></form>' }],
    ["ask_user_question", { questions: [{ question: "Restart the dev server the worker started?", options: [{ label: "Yes" }, { label: "No" }] }] }],
    ["ask", { html: "<form><p>stop: someday</p><p>Close the finished worker?</p></form>" }],
    ["ask", { html: "<form><p>Nothing makes us stop: money is not involved. Rerun the suite?</p></form>" }],
    ["ask", { html: "<form><p>stop: moneyish</p></form>" }],
  ]) {
    const result = await hook.call(tool, input);
    assert.equal(result?.block, true, `${tool} ${JSON.stringify(input)} must be refused`);
    assertDecideReason(result.reason);
  }
  arm({ terminal: "terminal-3" });
  assert.equal(await makeHook().call("ask", { html: "<form><p>A or B?</p></form>" }), undefined, "not a Leader: ask is not guarded");
});

test("a Leader's ask that declares one of the five stop conditions on its own line goes through and spends nothing", async () => {
  const hook = makeHook();
  for (const [tool, input] of [
    ["ask", { html: "<form><p>stop: money</p><p>Buy the domain for 12 USD?</p></form>" }],
    ["ask", { html: "<form>\n  <p>The LOGIN block failed twice.</p>\n  <p>Stop: prereq - wrong password on the card</p>\n</form>" }],
    ["ask_user_question", { questions: [{ question: "Delete the old theme copy?\nstop: destructive", options: [{ label: "Yes" }] }] }],
    ["ask", { question: "- stop: scope\nAlso redesign the header?" }],
    ["ask", { html: "<p>`stop:unexplained`</p>" }],
  ]) {
    assert.equal(await hook.call(tool, input), undefined, `${tool} ${JSON.stringify(input)} must pass`);
  }
  await spendBudget(hook);
  assertInvestigateRefused(await hook.call(...investigations()[4]));
});

test("a Leader turn that ends with a question to the owner is blocked with REFUSED_LEADER_ASK_REVERSIBLE", async () => {
  const hook = makeHook();
  for (const event of [
    stopAfter("Worker terminal-12 đã xong.\n\nBạn muốn tôi đóng worker đó luôn không?"),
    stopAfter("| key | STATUS |\n|---|---|\n| a | DONE |\n\n**Chạy lại suite hay dừng ở đây?**  "),
    stopAfter("Restart the dev server the worker started (port 9292)？"),
    { type: "session_stop", messages: [{ role: "user", content: "go" }, assistantSaid("Rerun the suite?"), { role: "toolResult", content: [] }], stop_hook_active: false },
  ]) {
    const result = await hook.emit("session_stop", event);
    assert.equal(result?.decision, "block", JSON.stringify(event));
    assertDecideReason(result.reason);
  }
  const dir = writeJob("261129-1700-open", { state: "dispatched" });
  const both = await hook.emit("session_stop", stopAfter("A hay B?"));
  assert.ok(both.reason.startsWith(`${ASK}:`), both.reason);
  assert.ok(both.reason.includes(dir), "the open job keeps its own next step");
});

test("a Leader turn that names a stop condition, asks nothing, or was already continued by a stop hook may end", async () => {
  const hook = makeHook();
  for (const event of [
    stopAfter("stop: money\nMua domain 12 USD được không?"),
    stopAfter("Đã đóng worker terminal-12. Xong."),
    stopAfter("Vì sao lỗi? Do cache CDN.\n\nĐã đo lại: hết lỗi."),
    stopAfter("```js\nconst a = b ? c : d;\n```"),
    stopAfter("Bạn muốn tôi đóng worker đó luôn không?", { stop_hook_active: true }),
    { type: "session_stop", messages: [], stop_hook_active: false },
  ]) {
    assert.equal(await hook.emit("session_stop", event), undefined, JSON.stringify(event));
  }
  arm({ terminal: "terminal-3" });
  assert.equal(await makeHook().emit("session_stop", stopAfter("A hay B?")), undefined, "not a Leader: the question is not guarded");
});

test("Hạng 8: bash leader-job dispatch, bash MCP terminal create/write, and Agy launch-rN.ps1 reset investigate budget (while fake echo does not)", async () => {
  const refusedCall = investigations()[4];
  const validDispatches = [
    // 1. bash running leader-job.mjs dispatch -> ok:true
    (hook) =>
      hook.result(
        "bash",
        'note: ok\n{"cmd":"dispatch","ok":true,"job":"261215-x","round":1,"worker":"terminal-2334"}',
        { input: { command: "J=E:/Work/scratch/leader/261215-x; node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs dispatch --job $J --worker terminal-2334" } },
      ),
    // 2. bash running leader-job.mjs dispatch -> queued:true
    (hook) =>
      hook.result(
        "bash",
        '{"cmd":"dispatch","ok":true,"queued":true,"ticketId":"sq-123","job":"261215-x"}',
        { input: { command: "node scripts/leader/leader-job.mjs dispatch --job E:/Work/scratch/leader/261215-x --worker terminal-2334" } },
      ),
    // 3. bash running mcp__antifan_browser_terminal_create wrapper
    (hook) =>
      hook.result(
        "bash",
        '{"sessionId":"terminal-2338","cwd":"E:/Work/apps/AntiFan","workerOf":"terminal-7"}',
        { input: { command: 'mcp__antifan_browser_terminal_create \'{"cwd":"E:/Work/apps/AntiFan","name":"w1"}\'' } },
      ),
    // 4. bash running mcp__antifan_browser_terminal_write with Agy launcher
    (hook) =>
      hook.result(
        "bash",
        '{"written":true,"writtenAt":123}',
        { input: { command: 'mcp__antifan_browser_terminal_write \'{"sessionId":"terminal-2338","input":"& \\"E:/Work/scratch/leader/261215-x/launch-r1.ps1\\"\\r"}\'' } },
      ),
    // 5. native terminal_write sending Agy launch-r1.ps1 (no OMP run file)
    (hook) =>
      hook.result(
        "mcp__antifan_browser_terminal_write",
        { written: true, woke: false, writtenAt: 123 },
        { input: { sessionId: "terminal-2338", input: '& "E:/Work/scratch/leader/261215-x/launch-r1.ps1"\r' } },
      ),
  ];
  for (const runDispatch of validDispatches) {
    const hook = makeHook();
    await spendBudget(hook);
    assertInvestigateRefused(await hook.call(...refusedCall));
    await runDispatch(hook);
    await spendBudget(hook);
    assertInvestigateRefused(await hook.call(...refusedCall));
  }

  // Negative security checks: spoofed echo, non-dispatch leader-job, or reused create must NEVER reset budget.
  for (const nonDispatch of [
    (hook) => hook.result("bash", '{"cmd":"dispatch","ok":true}', { input: { command: "echo '{\"cmd\":\"dispatch\",\"ok\":true}'" } }),
    (hook) => hook.result("bash", '{"cmd":"status","ok":true}', { input: { command: "node scripts/leader/leader-job.mjs status" } }),
    (hook) => hook.result("bash", '{"sessionId":"terminal-12","reused":true}', { input: { command: 'mcp__antifan_browser_terminal_create \'{"cwd":"E:/Work"}\'' } }),
  ]) {
    const hook = makeHook();
    await spendBudget(hook);
    await nonDispatch(hook);
    assertInvestigateRefused(await hook.call(...refusedCall));
  }
});

test("Hạng 8: leading var assignment pointing to scratch/leader before leader-job.mjs does not spend investigate budget, while theme var still counts", async () => {
  const hook = makeHook();
  await spendBudget(hook);
  assert.equal(
    await hook.call("bash", {
      command: 'J=E:/Work/scratch/leader/261215-demo; ls "$J"; node scripts/leader/leader-job.mjs dispatch --job "$J" --worker terminal-2334',
    }),
    undefined,
  );
  assertInvestigateRefused(
    await hook.call("bash", {
      command: `J=${slash(themeRoot)}; cat "$J/sections/hero.liquid"`,
    }),
  );
});

test("Hạng 8: leader-job.mjs init/fill-task/dispatch mentioning theme CLI words in --title is not refused as REFUSED_LEADER_THEME_CLI", async () => {
  const hook = makeHook();
  const safeLoop =
    'for x in a b; do out=$(node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs init --kind adhoc --slug "p-$x" --title "Purity Sapo theme QA $x"); echo "$out"; done';
  assert.equal(await hook.call("bash", { command: safeLoop }), undefined);
  // Real theme CLI push inside a loop stays blocked.
  const badLoop = 'for x in a b; do sapo theme push --only "$x"; done';
  assertRefused(await hook.call("bash", { command: badLoop }), "REFUSED_LEADER_THEME_CLI");
});

test("Hạng 4: quick-dispatch resets investigate budget and is allowed even when --title mentions theme CLI words", async () => {
  const hook = makeHook();
  const refusedCall = investigations()[3];
  await spendBudget(hook);
  assertInvestigateRefused(await hook.call(...refusedCall));
  const qdCmd = 'node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs quick-dispatch --slug qd-sapo --title "Sapo theme audit" --task "Kiem tra sapo theme" --worker terminal-2334';
  assert.equal(await hook.call("bash", { command: qdCmd }), undefined);
  await hook.result(
    "bash",
    '{"cmd":"quick-dispatch","ok":true,"job":"261215-qd-sapo","round":1,"worker":"terminal-2334"}',
    { input: { command: qdCmd } },
  );
  await spendBudget(hook);
  assertInvestigateRefused(await hook.call(...refusedCall));
});

test("R3-2: leader-job.mjs answer/send/reap/restore mentioning theme CLI words are whitelisted while real theme CLI commands stay blocked", async () => {
  const hook = makeHook();
  const allowed = [
    'out=$(node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs answer --job E:/Work/scratch/leader/j1 --text "Chay hrv theme push --nodelete xong bao cao"); echo "$out"',
    'out=$(node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs send --job E:/Work/scratch/leader/j1 --text "Kiem tra sapo theme push trong log"); echo "$out"',
    'out=$(node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs reap --leader terminal-7 --reason "don pane shopify theme cu"); echo "$out"',
    'out=$(node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs restore --job E:/Work/scratch/leader/j1 --round 1 --file "snippets/hrv-theme.liquid"); echo "$out"',
    'out=$(node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs admin-theme-approve --job E:/Work/scratch/leader/j1 --round 1 --shop demo --theme 123 --files "layout/theme.liquid" --owner-quote "ok hrv theme"); echo "$out"',
  ];
  for (const command of allowed) {
    assert.equal(await hook.call("bash", { command }), undefined, `expected allowed: ${command}`);
  }
  const blocked = [
    "hrv theme push --force",
    "sapo theme push",
    'node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs answer --job j1 --text "ok"; hrv theme push --force',
    'node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs status && shopify theme push',
  ];
  for (const command of blocked) {
    assertRefused(await hook.call("bash", { command }), "REFUSED_LEADER_THEME_CLI");
  }
});

test("R3-6a: bash mcp-write resets investigate budget only when real submitted text >=16 chars (not key-only or short/unsubmitted input)", async () => {
  const refusedCall = investigations()[4];
  const nonDispatches = [
    // Key-only Enter into running agent must NOT reset budget.
    (hook) =>
      hook.result("bash", '{"written":true,"run":{"state":"idle","runSeq":2}}', {
        input: { command: 'mcp__antifan_browser_terminal_write \'{"sessionId":"terminal-12","key":"enter"}\'' },
      }),
    // Short submitted text (<16 visible chars) must NOT reset budget.
    (hook) =>
      hook.result("bash", '{"written":true,"run":{"state":"idle","runSeq":2}}', {
        input: { command: 'mcp__antifan_browser_terminal_write \'{"sessionId":"terminal-12","input":"ok tiep\\r"}\'' },
      }),
    // Long input WITHOUT submit (\r or \n) must NOT reset budget.
    (hook) =>
      hook.result("bash", '{"written":true,"run":{"state":"idle","runSeq":2}}', {
        input: { command: 'mcp__antifan_browser_terminal_write \'{"sessionId":"terminal-12","input":"Day la mot dong dai nhung khong co ky tu enter"}\'' },
      }),
  ];
  for (const fn of nonDispatches) {
    const hook = makeHook();
    await spendBudget(hook);
    assertInvestigateRefused(await hook.call(...refusedCall));
    await fn(hook);
    assertInvestigateRefused(await hook.call(...refusedCall));
  }

  // Real submitted message >=16 chars into live agent DOES reset budget.
  const hookOk = makeHook();
  await spendBudget(hookOk);
  assertInvestigateRefused(await hookOk.call(...refusedCall));
  await hookOk.result("bash", '{"written":true,"run":{"state":"idle","runSeq":2}}', {
    input: { command: 'mcp__antifan_browser_terminal_write \'{"sessionId":"terminal-12","message":"Doc prompt va lam tiep vong 2 ngay"}\'' },
  });
  await spendBudget(hookOk);
  assertInvestigateRefused(await hookOk.call(...refusedCall));
});

test("R3-6b: isSafeLeaderJobCliOnly blocks node -e/--eval/-p/-r code execution flags even when leader-job.mjs appears as an argument", async () => {
  const hook = makeHook();
  const bypasses = [
    'out=$(node --eval="require(\'child_process\').execSync(\'hrv theme push\')" scripts/leader/leader-job.mjs status); echo "$out"',
    'out=$(node -e "hrv theme push" scripts/leader/leader-job.mjs status); echo "$out"',
    'out=$(node --print="hrv theme push" scripts/leader/leader-job.mjs status); echo "$out"',
    'out=$(node -p "sapo theme push" scripts/leader/leader-job.mjs status); echo "$out"',
    'out=$(node -r ./evil.js scripts/leader/leader-job.mjs answer --job j1 --text "hrv theme push"); echo "$out"',
    'out=$(node --require=./evil.js scripts/leader/leader-job.mjs status --title "hrv theme push"); echo "$out"',
  ];
  for (const command of bypasses) {
    assertRefused(await hook.call("bash", { command }), "REFUSED_LEADER_THEME_CLI");
  }
});
