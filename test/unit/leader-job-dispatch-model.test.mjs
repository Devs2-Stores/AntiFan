// dispatch judges the worker's model before it spends a round: a work round on the 9router/cc route is refused (its
// tool names carry an _ide suffix the runtime rejects), an active credential block of the model's provider only warns,
// and a pane whose model nothing names never blocks the round. A fresh pane starts on the model the Leader chose
// (--tier or --model), never on the configured default; a follow-up pane is judged from the same resolver worker-status
// uses, so the two can never disagree.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { providerBlock, readConfiguredDefaultModel, resolveWorkerModel } from "../../scripts/leader/worker-model.mjs";
import { status } from "../../scripts/leader/worker-status.mjs";
import { TEMP, cleanup, dispatch, initJob, world, writeRun } from "./leader-job-cli-helpers.mjs";

after(cleanup);

const OMP_ID = "01a1a204-61ed-74d8-8cc4-818fcfdc0eaf";
const HOUR = 60 * 60_000;
/** A credential payload that must never reach the output: the reader selects columns, never this blob. */
const SECRET = "sk-live-must-never-be-printed-7c1d";
let n = 0;

/** A temp OMP home: sessions dir, config.yml with modelRoles.default, and the auth DB beside it. */
function ompHome({ defaultModel = null, quoted = false, rows = null, db = "sqlite" } = {}) {
  const dir = path.join(TEMP, `omp-${++n}`);
  const sessions = path.join(dir, "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const config = path.join(dir, "config.yml");
  const lines = ["shellPath: C:\\Program Files\\Git\\bin\\bash.exe", "modelRoles:"];
  if (defaultModel) lines.push(`  task: some/task-model:max`, `  default: ${quoted ? `"${defaultModel}"` : defaultModel}`);
  else lines.push("  task: some/task-model:max");
  lines.push("theme:", "  dark: titanium", "");
  fs.writeFileSync(config, lines.join("\n"));
  const dbFile = path.join(dir, "agent.db");
  if (db === "garbage") fs.writeFileSync(dbFile, "this is not a sqlite database");
  if (rows) agentDb(dbFile, rows);
  return { dir, sessions, config, dbFile, env: { OMP_SESSIONS_DIR: sessions, OMP_CONFIG_FILE: config } };
}

/** The two tables of the OMP auth DB the reader touches; `data` holds a secret the output must never repeat. */
function agentDb(file, rows) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE auth_credentials (
             id INTEGER PRIMARY KEY, provider TEXT NOT NULL, credential_type TEXT NOT NULL,
             data TEXT NOT NULL, disabled_cause TEXT DEFAULT NULL);
           CREATE TABLE auth_credential_blocks (
             credential_id INTEGER NOT NULL, provider_key TEXT NOT NULL, block_scope TEXT NOT NULL DEFAULT '',
             blocked_until_ms INTEGER NOT NULL, updated_at INTEGER NOT NULL,
             PRIMARY KEY (credential_id, provider_key, block_scope));`);
  for (const row of rows) {
    db.prepare("INSERT OR IGNORE INTO auth_credentials (id, provider, credential_type, data, disabled_cause) VALUES (?, ?, ?, ?, ?)").run(
      row.credentialId,
      row.provider,
      "oauth",
      SECRET,
      row.disabledCause ?? null,
    );
    db.prepare("INSERT INTO auth_credential_blocks (credential_id, provider_key, block_scope, blocked_until_ms, updated_at) VALUES (?, ?, ?, ?, ?)").run(
      row.credentialId,
      row.providerKey,
      row.scope ?? "",
      row.until,
      Date.now(),
    );
  }
  db.close();
}

/** Write one OMP transcript for `OMP_ID` under a project slug, body built from records. */
function transcript(sessions, records, { cwd = "E:\\Work\\x", id = OMP_ID } = {}) {
  const slug = `--${cwd.replace(/[\\/:]/g, "-")}--`;
  const base = path.join(sessions, slug);
  fs.mkdirSync(base, { recursive: true });
  const file = path.join(base, `2026-11-20T07-22-54-460Z_${id}.jsonl`);
  fs.writeFileSync(file, `${records.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n")}\n`);
  return file;
}

const modelChange = (model) => ({ type: "model_change", timestamp: "2026-11-20T07:22:56.205Z", model });
const modelUsage = (model) => ({ type: "model_usage", timestamp: "2026-11-20T09:00:00.000Z", model });

describe("dispatch refuses a 9router/cc model", () => {
  test("a fresh pane starts on the chosen model: a configured default on that route never reaches it", () => {
    const home = ompHome({ defaultModel: "9router/cc/claude-haiku-5-5:max" });
    const w = world(home.env);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work", "", ["--tier", "standard"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.model, "anthropic/claude-sonnet-5-5");
    assert.equal(r.last.modelSource, "tier");
    assert.match(r.last.input, /^omp --model anthropic\/claude-sonnet-5-5 --thinking medium "@.+\.md"\r$/);
    assert.equal(/9router/.test(r.stderr), false);
  });

  test("--allow-ide-suffix-model lets a --model on that route through and records the model it ran on", () => {
    const home = ompHome({ defaultModel: "anthropic/claude-sonnet-5-5" });
    const w = world(home.env);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work", "", ["--model", "9router/cc/claude-haiku-5-5", "--effort", "low", "--reason", "vòng chỉ chạy script, không cần browser", "--allow-ide-suffix-model"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.model, "9router/cc/claude-haiku-5-5");
    const round = j.job().rounds[0];
    assert.equal(round.worker.model, "9router/cc/claude-haiku-5-5");
    assert.equal(round.worker.modelSource, "flag");
    assert.equal(round.worker.cost, "unknown");
    assert.equal(round.worker.reason, "vòng chỉ chạy script, không cần browser");
  });

  test("a follow-up pane answers from its own transcript and names where the verdict came from", () => {
    const home = ompHome({ defaultModel: "anthropic/claude-sonnet-5-5" });
    const w = world(home.env);
    writeRun(w, "terminal-7", { ompSessionId: OMP_ID, runSeq: 1 });
    transcript(home.sessions, [modelChange("9router/cc/claude-sonnet-5-5"), modelUsage("deepseek-v4.1-flash")]);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work");
    assert.equal(r.code, 4, r.stderr);
    assert.match(r.stderr, /9router\/cc\/claude-sonnet-5-5/);
    assert.match(r.stderr, /its OMP transcript/);
    assert.equal(r.last.modelSource, "transcript");
    assert.equal(j.job().rounds.length, 0);
  });

  test("a usage row without a provider never hides the route of the model_change row above it", () => {
    const home = ompHome({ defaultModel: "anthropic/claude-sonnet-5-5" });
    const w = world(home.env);
    writeRun(w, "terminal-7", { ompSessionId: OMP_ID, runSeq: 1 });
    const filler = JSON.stringify({ type: "pad", text: "x".repeat(120_000) });
    transcript(home.sessions, [modelChange("9router/cc/claude-haiku-5-5"), filler, modelUsage("cc/claude-haiku-5-5")]);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work");
    assert.equal(r.code, 4, r.stderr);
    assert.match(r.stderr, /9router\/cc\/claude-haiku-5-5/);
  });
});

describe("dispatch warns about a blocked provider", () => {
  const blockRows = (until) => [{ credentialId: 20, provider: "anthropic", providerKey: "anthropic:oauth", until }];

  test("an active block warns with provider, reason and the time it lifts, and the round still goes out", () => {
    const until = Date.now() + 2 * HOUR;
    const home = ompHome({ rows: blockRows(until) });
    const w = world(home.env);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work");
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /anthropic is under an active credential block \(anthropic:oauth, provider-wide\)/);
    assert.match(r.stderr, /OMP recorded no reason/);
    assert.match(r.stderr, new RegExp(new Date(until).toISOString().slice(0, 19)));
    assert.equal(r.last.providerBlock.provider, "anthropic");
    assert.equal(r.last.providerBlock.until, new Date(until).toISOString());
    assert.equal(r.last.providerBlock.reason, "OMP recorded no reason");
    const worker = j.job().rounds[0].worker;
    assert.equal(worker.model, "anthropic/claude-sonnet-5-5", "no tier above serves either, so the round stays on its tier's model");
    assert.deepEqual(worker.unavailable.map((row) => row.model), ["anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5"]);
    assert.match(r.stderr, /A paid model instead: --model aibox\/qwen3\.8-flash/, "the paid model is offered, never taken on its own");
    assert.equal(w.env.OMP_AUTH_DB, undefined, "the DB sits beside the config the test points at");
    assert.equal(JSON.stringify(r.lines).includes(SECRET), false, "credential data is never selected, so never printed");
    assert.equal(r.stderr.includes(SECRET), false);
  });

  test("a disabled credential is the stated reason when OMP recorded one", () => {
    const until = Date.now() + HOUR;
    const home = ompHome({ rows: [{ ...blockRows(until)[0], disabledCause: "deleted by user" }] });
    const w = world(home.env);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.providerBlock.reason, "its credential is disabled");
    assert.equal(/deleted by user/.test(r.stderr), false, "the stored cause is not echoed");
  });

  test("a block that already lifted is silent", () => {
    const home = ompHome({ defaultModel: "anthropic/claude-sonnet-5-5", rows: blockRows(Date.now() - HOUR) });
    const w = world(home.env);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(/credential block/.test(r.stderr), false);
    assert.equal(r.last.providerBlock, undefined);
  });

  test("a clean model is silent even when another provider is blocked", () => {
    const home = ompHome({ rows: blockRows(Date.now() + HOUR) });
    const w = world(home.env);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work", "", ["--model", "opencode-go/deepseek-v4.1-flash:max", "--reason", "thử model ngoài danh mục"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(/credential block/.test(r.stderr), false);
    assert.equal(r.last.providerBlock, undefined);
    assert.equal(r.last.model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(j.job().rounds[0].worker.model, "opencode-go/deepseek-v4.1-flash");
  });

  test("an auth DB that cannot be read says nothing about quota and never blocks the round", () => {
    const home = ompHome({ defaultModel: "anthropic/claude-sonnet-5-5", db: "garbage" });
    const w = world(home.env);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(/quota|credential block/.test(r.stderr), false);
    assert.equal(r.last.providerBlock, undefined);
  });
});

describe("a follow-up pane whose model nothing names", () => {
  test("no transcript and no modelRoles.default continues as model unknown, with the tier warning", () => {
    const home = ompHome();
    const w = world(home.env);
    writeRun(w, "terminal-7", { ompSessionId: OMP_ID, runSeq: 1 });
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.mode, "followup");
    assert.equal(r.last.model, "unknown");
    assert.equal(r.last.modelSource, null);
    assert.match(r.stderr, /model: unknown/);
    assert.match(r.stderr, /TIER_MODEL_MISMATCH/);
    assert.equal(j.job().rounds.length, 1);
  });
});

describe("the shared resolver", () => {
  test("readConfiguredDefaultModel reads only modelRoles.default, ignoring nested keys and quotes", () => {
    const home = ompHome({ defaultModel: "opencode-go/deepseek-v4.1-flash:max", quoted: true });
    assert.deepEqual(readConfiguredDefaultModel(home.config), {
      model: "opencode-go/deepseek-v4.1-flash",
      role: "default",
      configured: "opencode-go/deepseek-v4.1-flash:max",
    });
    const bare = ompHome();
    assert.equal(readConfiguredDefaultModel(bare.config), null, "a task-only config names no worker model");
    assert.equal(readConfiguredDefaultModel(path.join(TEMP, "no-such-config.yml")), null);
    const commented = path.join(TEMP, `config-comment-${++n}.yml`);
    fs.writeFileSync(commented, "modelRoles:\n  default: 'opencode-go/deepseek-v4.1-flash:max' # chốt 23/11\n  vision: anthropic/claude-sonnet-5-5\n");
    assert.equal(readConfiguredDefaultModel(commented).model, "opencode-go/deepseek-v4.1-flash");
  });

  test("resolveWorkerModel prefers the transcript route over the configured default", () => {
    const home = ompHome({ defaultModel: "anthropic/claude-sonnet-5-5" });
    transcript(home.sessions, [modelChange("9router/cc/claude-haiku-5-5")]);
    const resolved = resolveWorkerModel({ run: { ompSessionId: OMP_ID, cwd: "E:\\Work\\x" }, sessionsDir: home.sessions, configFile: home.config });
    assert.equal(resolved.model, "9router/cc/claude-haiku-5-5");
    assert.equal(resolved.source, "transcript");
    assert.equal(resolved.evidence, "model_change");
  });

  test("providerBlock matches on the provider part of provider_key, and only while the block is active", () => {
    const home = ompHome({ rows: [{ credentialId: 20, provider: "anthropic", providerKey: "anthropic:oauth", until: 2_000_000, scope: "" }] });
    assert.equal(providerBlock(home.dbFile, "anthropic/claude-sonnet-5-5", 1_000_000).providerKey, "anthropic:oauth");
    assert.equal(providerBlock(home.dbFile, "anthropic/claude-sonnet-5-5", 3_000_000), null, "lifted");
    assert.equal(providerBlock(home.dbFile, "opencode-go/deepseek-v4.1-flash", 1_000_000), null, "another provider");
    assert.equal(providerBlock(home.dbFile, "claude-sonnet-5-5", 1_000_000), null, "a name without a provider cannot be matched");
    assert.equal(providerBlock(path.join(TEMP, "no-such-agent.db"), "anthropic/claude-sonnet-5-5", 1_000_000), null);
  });
});

describe("worker-status reads the same model", () => {
  test("a model_change above a later provider-less usage row still reports the full 9router route", () => {
    const dir = path.join(TEMP, `status-${++n}`);
    const runsDir = path.join(dir, "runs");
    const sessionsDir = path.join(dir, "sessions");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, "terminal-t.json"),
      JSON.stringify({ state: "idle", runSeq: 1, lastEventAt: 1, updatedAt: Date.now(), pid: process.pid, ompSessionId: OMP_ID, cwd: "E:\\Work\\x" }),
    );
    transcript(sessionsDir, [modelChange("9router/cc/claude-haiku-5-5"), modelUsage("cc/claude-haiku-5-5")]);
    const { code, out } = status({ terminal: "terminal-t", runsDir, sessionsDir, tools: 1, configFile: path.join(dir, "no-config.yml") });
    assert.equal(code, 0);
    assert.equal(out.model, "9router/cc/claude-haiku-5-5");
    assert.equal(out.modelSource, "transcript");
    assert.equal(out.warnings[0].code, "IDE_TOOL_SUFFIX_MODEL");
  });

  test("a pane with no OMP transcript falls back to the configured default, tagged as such", () => {
    const dir = path.join(TEMP, `status-${++n}`);
    const runsDir = path.join(dir, "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(dir, "config.yml"), "modelRoles:\n  default: anthropic/claude-sonnet-5-5\n");
    fs.writeFileSync(
      path.join(runsDir, "terminal-t.json"),
      JSON.stringify({ state: "idle", runSeq: 1, lastEventAt: 1, updatedAt: Date.now(), pid: process.pid, ompSessionId: OMP_ID, cwd: "E:\\Work\\x" }),
    );
    const { out } = status({ terminal: "terminal-t", runsDir, sessionsDir: path.join(dir, "sessions"), tools: 1, configFile: path.join(dir, "config.yml") });
    assert.equal(out.model, "anthropic/claude-sonnet-5-5");
    assert.equal(out.modelSource, "config");
    assert.equal("warnings" in out, false);
  });
});

describe("dispatch --model starts a fresh pane on another model", () => {
  test("the printed input launches omp --model --thinking and the round records model, effort and the paid reason", () => {
    const home = ompHome({ defaultModel: "devin/swe-2-1" });
    const w = world(home.env);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work", "", ["--model", "aibox/qwen3.8-flash:high", "--reason", "Anthropic đang bị chặn quota"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.last.input, /^omp --model aibox\/qwen3\.8-flash --thinking high "@.+\.md"\r$/, "the :level suffix becomes --thinking");
    assert.equal(r.last.model, "aibox/qwen3.8-flash");
    assert.equal(r.last.modelSource, "flag");
    const round = j.job().rounds[0];
    assert.deepEqual(
      [round.worker.model, round.worker.modelSource, round.worker.effort, round.worker.effortSource, round.worker.cost, round.worker.reason],
      ["aibox/qwen3.8-flash", "flag", "high", "model-suffix", "paid", "Anthropic đang bị chặn quota"],
    );
    assert.match(r.stderr, /paid per use; the reason is stored on the round/);
  });

  test("a model outside the catalog needs --effort and --reason: nothing is left to the session default", () => {
    const home = ompHome({ defaultModel: "devin/swe-2-1" });
    const w = world(home.env);
    const j = initJob(w);
    const noEffort = dispatch(w, j, "terminal-7", "work", "", ["--model", "devin/swe-2-1"]);
    assert.equal(noEffort.code, 2, noEffort.stderr);
    assert.match(noEffort.stderr, /needs --effort/);
    const noReason = dispatch(w, j, "terminal-7", "work", "", ["--model", "devin/swe-2-1", "--effort", "high"]);
    assert.equal(noReason.code, 2, noReason.stderr);
    assert.match(noReason.stderr, /not in the model catalog/);
    assert.equal(j.job().rounds.length, 0);
  });

  test("an explicit --model on the 9router/cc route is refused, naming the flag as its source", () => {
    const home = ompHome({ defaultModel: "anthropic/claude-sonnet-5-5" });
    const w = world(home.env);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work", "", ["--model", "9router/cc/claude-haiku-5-5", "--effort", "low", "--reason", "thử route"]);
    assert.equal(r.code, 4, r.stderr);
    assert.match(r.stderr, /9router\/cc\/claude-haiku-5-5/);
    assert.match(r.stderr, /from --model on this dispatch/);
    assert.equal(j.job().rounds.length, 0, "the refusal happens before the round is recorded");
  });

  test("--model must be a plain id: shell words and empty values are USAGE", () => {
    const home = ompHome({ defaultModel: "devin/swe-2-1" });
    const w = world(home.env);
    const j = initJob(w);
    const bad = dispatch(w, j, "terminal-7", "work", "", ["--model", "aibox/qwen 3.8; rm"]);
    assert.equal(bad.code, 2, bad.stderr);
    assert.match(bad.stderr, /not a plain model id/);
    assert.equal(j.job().rounds.length, 0);
  });

  test("--model on a follow-up pane is refused: a running OMP keeps its own model", () => {
    const home = ompHome({ defaultModel: "anthropic/claude-sonnet-5-5" });
    const w = world(home.env);
    writeRun(w, "terminal-7", { ompSessionId: OMP_ID, runSeq: 1 });
    transcript(home.sessions, [modelChange("anthropic/claude-sonnet-5-5")]);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work", "", ["--model", "aibox/qwen3.8-flash"]);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /only fits a fresh pane/);
    assert.equal(j.job().rounds.length, 0);
  });

  test("the credential-block warning judges the --model provider, not the config default", () => {
    const until = Date.now() + HOUR;
    const home = ompHome({
      defaultModel: "anthropic/claude-sonnet-5-5",
      rows: [{ credentialId: 20, provider: "aibox", providerKey: "aibox:oauth", until }],
    });
    const w = world(home.env);
    const j = initJob(w);
    const r = dispatch(w, j, "terminal-7", "work", "", ["--model", "aibox/qwen3.8-flash", "--effort", "low", "--reason", "Anthropic hết quota"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.providerBlock.provider, "aibox");
    assert.match(r.stderr, /aibox is under an active credential block/);
  });
});
