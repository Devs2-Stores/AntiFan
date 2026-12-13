// leader-agy-quota-cache.test.mjs - cross-process AGY quota cache for `leader-job.mjs assess`:
// TTL boundaries (60s normal, 15s low <10% / 0%), reset-time ceiling across all windows,
// corrupt/future/invalid entries, probe failure without reusing stale data, --no-quota / --refresh-quota,
// binary/profile/test isolation, atomic concurrency, and CLI cold/warm integration.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import {
  defaultQuotaCacheDir,
  getAgyQuota,
  QUOTA_CACHE_LOW_TTL_MS,
  QUOTA_CACHE_SCHEMA,
  QUOTA_CACHE_TTL_MS,
  quotaCacheKey,
  readCachedAgyQuota,
  writeCachedAgyQuota,
} from "../../scripts/leader/agy-quota-cache.mjs";
import { assessRound, parseAgyUsage } from "../../scripts/leader/round-assess.mjs";
import { cleanup, cli, world } from "./leader-job-cli-helpers.mjs";

after(cleanup);

const BASE_NOW = Date.parse("2026-12-13T01:00:00.000Z");

const usageText = ({
  gWeekly = "45%",
  gWeeklyReset = "2026-12-15T00:00:00Z",
  gFive = "80%",
  gFiveReset = "2026-12-13T05:00:00Z",
  cWeekly = "disabled",
  cWeeklyReset = "",
  cFive = "disabled",
  cFiveReset = "",
} = {}) =>
  [
    `Gemini\tWeekly Limit Remaining\t${gWeekly}\t${gWeeklyReset}`,
    `Gemini\tFive Hour Limit Remaining\t${gFive}\t${gFiveReset}`,
    `Claude / GPT\tWeekly Limit Remaining\t${cWeekly}\t${cWeeklyReset}`,
    `Claude / GPT\tFive Hour Limit Remaining\t${cFive}\t${cFiveReset}`,
    "",
  ].join("\r\n");

function fakeRunner(outputs) {
  let idx = 0;
  const calls = [];
  const run = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const next = outputs[Math.min(idx, outputs.length - 1)];
    idx += 1;
    return typeof next === "function" ? next(calls.length) : next;
  };
  return { run, calls };
}

function makeFakeAgyBinary(w, scriptBody) {
  const dir = path.join(w.root, "fake-agy");
  fs.mkdirSync(dir, { recursive: true });
  const jsFile = path.join(dir, "mock-agy.mjs");
  fs.writeFileSync(jsFile, scriptBody, "utf8");
  if (process.platform === "win32") {
    const cmdFile = path.join(dir, "agy.cmd");
    fs.writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, "utf8");
    return cmdFile;
  }
  const shFile = path.join(dir, "agy");
  fs.writeFileSync(shFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, "utf8");
  fs.chmodSync(shFile, 0o755);
  return shFile;
}

function adhocJob(w, task = "Sửa lỗi padding nút mua trên mobile.") {
  const r = cli(w, ["init", "--kind", "adhoc", "--slug", "qcache", "--title", "Quota cache test"]);
  assert.equal(r.code, 0, r.stderr);
  fs.writeFileSync(r.last.promptPath, fs.readFileSync(r.last.promptPath, "utf8").replace("{{TASK}}", task));
  return r.last.jobDir;
}

describe("agy-quota-cache: TTL, reset ceiling, low & zero quota", () => {
  test("normal quota (>=10%, including exact 10%) caches up to 60s and expires at exactly 60s", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const env = { ...w.env };
    let now = BASE_NOW;
    const { run, calls } = fakeRunner([
      { status: 0, stdout: usageText({ gWeekly: "10%", gFive: "50%" }) },
      { status: 0, stdout: usageText({ gWeekly: "12%", gFive: "55%" }) },
    ]);

    const cold = getAgyQuota({ bin: "C:/tools/agy.exe", env, run, cacheDir, now: () => now });
    assert.equal(cold.ok, true);
    assert.equal(cold.meta.source, "probe");
    assert.equal(cold.meta.cacheHit, false);
    assert.equal(cold.meta.ageMs, 0);
    assert.equal(cold.meta.ttlMs, QUOTA_CACHE_TTL_MS);
    assert.equal(QUOTA_CACHE_TTL_MS, 60_000);
    assert.equal(calls.length, 1);

    // 59,999 ms: still warm hit
    now = BASE_NOW + 59_999;
    const warm = getAgyQuota({ bin: "C:/tools/agy.exe", env, run, cacheDir, now: () => now });
    assert.equal(warm.ok, true);
    assert.equal(warm.meta.source, "cache");
    assert.equal(warm.meta.cacheHit, true);
    assert.equal(warm.meta.ageMs, 59_999);
    assert.equal(warm.quota.gemini.weekly, 10);
    assert.equal(calls.length, 1);

    // 60,000 ms: exact boundary expires -> fresh probe
    now = BASE_NOW + 60_000;
    const expired = getAgyQuota({ bin: "C:/tools/agy.exe", env, run, cacheDir, now: () => now });
    assert.equal(expired.ok, true);
    assert.equal(expired.meta.source, "probe");
    assert.equal(expired.meta.cacheHit, false);
    assert.equal(expired.meta.cacheMiss, "expired");
    assert.equal(expired.quota.gemini.weekly, 12);
    assert.equal(calls.length, 2);
  });

  test("low quota (<10%) and 0% quota use max 15s TTL; 0% still routes assessRound to omp", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const env = { ...w.env };
    let now = BASE_NOW;

    // Low quota (9.5%)
    const lowRunner = fakeRunner([
      { status: 0, stdout: usageText({ gWeekly: "9.5%", gFive: "80%" }) },
      { status: 0, stdout: usageText({ gWeekly: "0%", gFive: "80%" }) },
    ]);
    const r1 = getAgyQuota({ bin: "C:/tools/agy.exe", env, run: lowRunner.run, cacheDir, now: () => now });
    assert.equal(r1.ok, true);
    assert.equal(r1.meta.ttlMs, QUOTA_CACHE_LOW_TTL_MS);
    assert.equal(QUOTA_CACHE_LOW_TTL_MS, 15_000);

    now = BASE_NOW + 14_999;
    const r2 = getAgyQuota({ bin: "C:/tools/agy.exe", env, run: lowRunner.run, cacheDir, now: () => now });
    assert.equal(r2.meta.cacheHit, true);
    assert.equal(r2.meta.ageMs, 14_999);
    assert.equal(lowRunner.calls.length, 1);

    now = BASE_NOW + 15_000;
    const r3 = getAgyQuota({ bin: "C:/tools/agy.exe", env, run: lowRunner.run, cacheDir, now: () => now });
    assert.equal(r3.meta.cacheHit, false);
    assert.equal(r3.meta.cacheMiss, "expired");
    assert.equal(r3.quota.gemini.weekly, 0);
    assert.equal(lowRunner.calls.length, 2);

    // Cached 0% is hit within 15s and still moves assessRound to omp
    now = BASE_NOW + 15_000 + 5_000;
    const r4 = getAgyQuota({ bin: "C:/tools/agy.exe", env, run: lowRunner.run, cacheDir, now: () => now });
    assert.equal(r4.meta.cacheHit, true);
    assert.equal(r4.meta.ttlMs, 15_000);
    const assessed = assessRound({ job: { rounds: [] }, kind: "work", prompt: "# Việc\nSửa lỗi padding.", quota: r4.quota });
    assert.equal(assessed.recommend.cli, "omp");
    assert.match(assessed.recommend.cliReason, /weekly 0%/);

    // 5-hour window 0% (with healthy weekly 60%) also uses 15s TTL and routes to omp on both cold and warm hit
    now = BASE_NOW;
    const fiveZeroRun = fakeRunner([
      { status: 0, stdout: usageText({ gWeekly: "60%", gFive: "0%" }) },
      { status: 0, stdout: usageText({ gWeekly: "60%", gFive: "100%" }) },
    ]);
    const fz1 = getAgyQuota({ bin: "C:/tools/agy-5h.exe", env, run: fiveZeroRun.run, cacheDir, now: () => now });
    assert.equal(fz1.ok, true);
    assert.equal(fz1.meta.ttlMs, 15_000);
    assert.equal(assessRound({ job: { rounds: [] }, kind: "work", prompt: "# Việc\nSửa lỗi padding.", quota: fz1.quota }).recommend.cli, "omp");

    now = BASE_NOW + 10_000;
    const fz2 = getAgyQuota({ bin: "C:/tools/agy-5h.exe", env, run: fiveZeroRun.run, cacheDir, now: () => now });
    assert.equal(fz2.meta.cacheHit, true);
    assert.equal(fiveZeroRun.calls.length, 1);
    const fzAssess = assessRound({ job: { rounds: [] }, kind: "work", prompt: "# Việc\nSửa lỗi padding.", quota: fz2.quota });
    assert.equal(fzAssess.recommend.cli, "omp");
    assert.match(fzAssess.recommend.cliReason, /5-hour 0%/);

    now = BASE_NOW + 15_000;
    const fz3 = getAgyQuota({ bin: "C:/tools/agy-5h.exe", env, run: fiveZeroRun.run, cacheDir, now: () => now });
    assert.equal(fz3.meta.cacheHit, false);
    assert.equal(fz3.quota.gemini.fiveHour, 100);
    assert.equal(fiveZeroRun.calls.length, 2);
  });

  test("never serves cache past ANY window reset timestamp (Gemini or Claude/GPT)", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const env = { ...w.env };
    let now = BASE_NOW;
    const soonReset = new Date(BASE_NOW + 5_000).toISOString();
    const laterReset = new Date(BASE_NOW + 300_000).toISOString();

    // Case A: Gemini fiveHour resets in 5s
    const runA = fakeRunner([
      { status: 0, stdout: usageText({ gWeekly: "50%", gFive: "50%", gFiveReset: soonReset }) },
      { status: 0, stdout: usageText({ gWeekly: "50%", gFive: "100%", gFiveReset: laterReset }) },
    ]);
    getAgyQuota({ bin: "C:/tools/agy-a.exe", env, run: runA.run, cacheDir, now: () => now });

    now = BASE_NOW + 4_999;
    const beforeReset = getAgyQuota({ bin: "C:/tools/agy-a.exe", env, run: runA.run, cacheDir, now: () => now });
    assert.equal(beforeReset.meta.cacheHit, true);
    assert.equal(runA.calls.length, 1);

    now = BASE_NOW + 5_000;
    const atReset = getAgyQuota({ bin: "C:/tools/agy-a.exe", env, run: runA.run, cacheDir, now: () => now });
    assert.equal(atReset.meta.cacheHit, false);
    assert.equal(atReset.meta.cacheMiss, "reset-passed");
    assert.equal(atReset.quota.gemini.fiveHour, 100);
    assert.equal(runA.calls.length, 2);

    // Case B: Claude/GPT window resets in 4s even though Gemini windows are far away
    now = BASE_NOW;
    const claudeReset = new Date(BASE_NOW + 4_000).toISOString();
    const runB = fakeRunner([
      { status: 0, stdout: usageText({ gWeekly: "70%", gFive: "70%", cFive: "60%", cFiveReset: claudeReset }) },
      { status: 0, stdout: usageText({ gWeekly: "70%", gFive: "70%", cFive: "100%", cFiveReset: laterReset }) },
    ]);
    getAgyQuota({ bin: "C:/tools/agy-b.exe", env, run: runB.run, cacheDir, now: () => now });

    now = BASE_NOW + 4_000;
    const pastOtherReset = getAgyQuota({ bin: "C:/tools/agy-b.exe", env, run: runB.run, cacheDir, now: () => now });
    assert.equal(pastOtherReset.meta.cacheHit, false);
    assert.equal(pastOtherReset.meta.cacheMiss, "reset-passed");
    assert.equal(runB.calls.length, 2);
  });
});

describe("agy-quota-cache: corrupt/future/invalid files, probe errors, write failures, secret hygiene", () => {
  test("discards corrupt JSON, future fetchedAt, invalid schema/values, and recovers cleanly", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const env = { ...w.env };
    const { keyHash } = quotaCacheKey({ bin: "C:/tools/agy.exe", env });
    fs.mkdirSync(cacheDir, { recursive: true });
    const cachePath = path.join(cacheDir, `${keyHash}.json`);

    // 1. Corrupt truncated JSON
    fs.writeFileSync(cachePath, '{"schema":"agy-quota-cache/1","fetchedAt":', "utf8");
    const c1 = readCachedAgyQuota({ cacheDir, keyHash, now: BASE_NOW });
    assert.equal(c1.hit, false);
    assert.equal(c1.reason, "corrupt");

    // 2. Future timestamp (clock skew)
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        schema: QUOTA_CACHE_SCHEMA,
        keyHash,
        fetchedAt: BASE_NOW + 1,
        quota: parseAgyUsage(usageText()),
      }),
      "utf8",
    );
    const c2 = readCachedAgyQuota({ cacheDir, keyHash, now: BASE_NOW });
    assert.equal(c2.hit, false);
    assert.equal(c2.reason, "future");

    // 3. Invalid quota percentage out of range / bad reset string
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        schema: QUOTA_CACHE_SCHEMA,
        keyHash,
        fetchedAt: BASE_NOW - 1000,
        quota: { gemini: { weekly: 150, fiveHour: 50, weeklyResetAt: "not-a-date", fiveHourResetAt: null } },
      }),
      "utf8",
    );
    const c3 = readCachedAgyQuota({ cacheDir, keyHash, now: BASE_NOW });
    assert.equal(c3.hit, false);
    assert.equal(c3.reason, "invalid");

    // 4. Key hash mismatch
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        schema: QUOTA_CACHE_SCHEMA,
        keyHash: "0000000000000000",
        fetchedAt: BASE_NOW - 1000,
        quota: parseAgyUsage(usageText()),
      }),
      "utf8",
    );
    const c4 = readCachedAgyQuota({ cacheDir, keyHash, now: BASE_NOW });
    assert.equal(c4.hit, false);
    assert.equal(c4.reason, "key-mismatch");

    // Live recovery overwrites bad file and stores no raw/secret strings
    const rawSecret = "Bearer secret_token_do_not_persist_1234567890";
    const { run } = fakeRunner([{ status: 0, stdout: `${rawSecret}\n${usageText({ gWeekly: "61%" })}` }]);
    const recovered = getAgyQuota({ bin: "C:/tools/agy.exe", env, run, cacheDir, now: () => BASE_NOW });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.quota.gemini.weekly, 61);
    const diskText = fs.readFileSync(cachePath, "utf8");
    assert.ok(!diskText.includes("secret_token"), "raw stdout/secrets must never be persisted");
    assert.ok(!diskText.includes("Bearer"), "raw stdout must never be persisted");
  });

  test("failed refresh never reuses stale cache and invalidates old entry without deleting a newer concurrent write", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const env = { ...w.env };
    let now = BASE_NOW;

    // Seed valid cache at t=0
    const seed = fakeRunner([{ status: 0, stdout: usageText({ gWeekly: "55%" }) }]);
    const seeded = getAgyQuota({ bin: "C:/tools/agy.exe", env, run: seed.run, cacheDir, now: () => now });
    assert.equal(seeded.ok, true);

    // At t=5s, forced refresh fails -> must return error (NOT 55%) and invalidate the stale file
    now = BASE_NOW + 5_000;
    const failRun = fakeRunner([{ status: 1, stdout: "Not signed in\n" }]);
    const failed = getAgyQuota({ bin: "C:/tools/agy.exe", env, run: failRun.run, cacheDir, refresh: true, now: () => now });
    assert.equal(failed.ok, false);
    assert.equal(failed.quota, null);
    assert.equal(failed.meta.source, "probe-error");

    // Subsequent normal call at t=6s must NOT reuse the old 55% cache
    now = BASE_NOW + 6_000;
    const afterFailRun = fakeRunner([{ status: 0, stdout: usageText({ gWeekly: "33%" }) }]);
    const afterFail = getAgyQuota({ bin: "C:/tools/agy.exe", env, run: afterFailRun.run, cacheDir, now: () => now });
    assert.equal(afterFail.ok, true);
    assert.equal(afterFail.meta.cacheHit, false);
    assert.equal(afterFail.quota.gemini.weekly, 33);
    assert.equal(afterFailRun.calls.length, 1);

    // Concurrent safety: if Leader B writes a fresher entry (t=12s) while Leader A's refresh (started t=10s)
    // times out at t=13s, Leader A's failure must NOT erase Leader B's fresher valid entry.
    now = BASE_NOW + 10_000;
    const { keyHash } = quotaCacheKey({ bin: "C:/tools/agy.exe", env });
    const racingFail = getAgyQuota({
      bin: "C:/tools/agy.exe",
      env,
      cacheDir,
      refresh: true,
      now: () => now,
      run: () => {
        writeCachedAgyQuota({ cacheDir, keyHash, quota: parseAgyUsage(usageText({ gWeekly: "88%" })), fetchedAt: BASE_NOW + 12_000, now: BASE_NOW + 12_000 });
        now = BASE_NOW + 13_000;
        return { error: new Error("timeout") };
      },
    });
    assert.equal(racingFail.ok, false);
    const intact = readCachedAgyQuota({ cacheDir, keyHash, now: BASE_NOW + 13_000 });
    assert.equal(intact.hit, true);
    assert.equal(intact.quota.gemini.weekly, 88);
  });

  test("unwritable cache path is fail-safe and still returns live probe result", () => {
    const w = world();
    const blockerFile = path.join(w.root, "not-a-directory");
    fs.writeFileSync(blockerFile, "file", "utf8");
    const { run } = fakeRunner([{ status: 0, stdout: usageText({ gWeekly: "77%" }) }]);

    const res = getAgyQuota({ bin: "C:/tools/agy.exe", env: w.env, run, cacheDir: blockerFile, now: () => BASE_NOW });
    assert.equal(res.ok, true);
    assert.equal(res.quota.gemini.weekly, 77);
    assert.equal(res.meta.source, "probe");
    assert.ok(res.meta.cacheWriteError, "write error is surfaced in metadata without failing assess");
  });

  test("noQuota skips reading, writing and probing completely", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const { run, calls } = fakeRunner([{ status: 0, stdout: usageText() }]);
    const res = getAgyQuota({ bin: "C:/tools/agy.exe", env: w.env, run, cacheDir, noQuota: true, now: () => BASE_NOW });
    assert.equal(res.ok, true);
    assert.equal(res.skipped, true);
    assert.equal(res.quota, null);
    assert.equal(res.meta.source, "skipped");
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(cacheDir), false, "noQuota must not create or touch cache dir");
  });
});

describe("agy-quota-cache: isolation & concurrency", () => {
  test("isolates keys by AGY binary path, AGY_DATA_DIR, AGY_SETTINGS_PATH and AGY_PROFILE", () => {
    const base = { AGY_SETTINGS_PATH: "C:/tmp/p1/settings.json" };
    const k1 = quotaCacheKey({ bin: "C:/bin1/agy.exe", env: base }).keyHash;
    const k2 = quotaCacheKey({ bin: "C:/bin2/agy.exe", env: base }).keyHash;
    const k3 = quotaCacheKey({ bin: "C:/bin1/agy.exe", env: { AGY_SETTINGS_PATH: "C:/tmp/p2/settings.json" } }).keyHash;
    const k4 = quotaCacheKey({ bin: "C:/bin1/agy.exe", env: { ...base, AGY_DATA_DIR: "C:/tmp/data-alt" } }).keyHash;
    const k5 = quotaCacheKey({ bin: "C:/bin1/agy.exe", env: { ...base, AGY_PROFILE: "work-b" } }).keyHash;
    assert.equal(new Set([k1, k2, k3, k4, k5]).size, 5, "all five scopes must have distinct cache keys");
  });

  test("defaultQuotaCacheDir stays under active runtime/data root, never inside repo or job dir", () => {
    const w = world();
    const byDataRoot = defaultQuotaCacheDir({ env: { ANTIFAN_DATA_ROOT: w.root } });
    assert.equal(path.resolve(byDataRoot), path.resolve(w.root, "runtime", "agy-quota-cache"));
    const byRuns = defaultQuotaCacheDir({ runsDir: path.join(w.root, "runtime", "runs") });
    assert.equal(path.resolve(byRuns), path.resolve(w.root, "runtime", "agy-quota-cache"));
  });

  test("concurrent multi-process writers never leave torn JSON or stray temp files", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const { keyHash } = quotaCacheKey({ bin: "C:/tools/agy.exe", env: w.env });
    const workerScript = path.join(w.root, "race-writer.mjs");
    fs.writeFileSync(
      workerScript,
      `import { writeCachedAgyQuota, readCachedAgyQuota } from ${JSON.stringify(new URL("../../scripts/leader/agy-quota-cache.mjs", import.meta.url).href)};
const [cacheDir, keyHash, startPct] = process.argv.slice(2);
const base = ${BASE_NOW};
for (let i = 0; i < 15; i++) {
  const pct = (Number(startPct) + i) % 100;
  writeCachedAgyQuota({
    cacheDir,
    keyHash,
    fetchedAt: base + i * 10,
    quota: { gemini: { weekly: pct, fiveHour: 80, weeklyResetAt: "2026-12-15T00:00:00Z", fiveHourResetAt: "2026-12-13T05:00:00Z" } },
  });
  const r = readCachedAgyQuota({ cacheDir, keyHash, now: base + i * 10 + 5 });
  if (!r.hit && r.reason === "corrupt") {
    console.error("TORN_JSON_DETECTED");
    process.exit(9);
  }
}
`,
      "utf8",
    );

    // Run 3 genuinely parallel child processes writing and reading the same cache entry concurrently
    const children = [];
    for (let p = 0; p < 3; p++) {
      children.push(
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [workerScript, cacheDir, keyHash, String(10 + p * 20)], { stdio: ["ignore", "pipe", "pipe"] });
          let stderr = "";
          child.stderr.on("data", (d) => { stderr += d.toString(); });
          child.on("error", reject);
          child.on("close", (code) => {
            if (code !== 0) reject(new Error(`worker ${p} failed (${code}): ${stderr}`));
            else resolve();
          });
        }),
      );
    }
    return Promise.all(children).then(() => {
      const finalRead = readCachedAgyQuota({ cacheDir, keyHash, now: BASE_NOW + 500 });
      assert.equal(finalRead.hit, true);
      const leftovers = fs.readdirSync(cacheDir).filter((f) => f.includes(".tmp-"));
      assert.deepEqual(leftovers, [], "no stray temp files left after atomic writes");
    });
  });
});

describe("CLI integration: leader-job.mjs assess cold/warm/refresh/no-quota", () => {
  test("cold assess probes once, second CLI process hits cache, --refresh-quota forces re-probe, --no-quota skips all", () => {
    const w = world();
    const dir = adhocJob(w);
    const countFile = path.join(w.root, "probe-count.txt");
    const modeFile = path.join(w.root, "probe-mode.txt");
    fs.writeFileSync(modeFile, "ok-45", "utf8");

    const bin = makeFakeAgyBinary(
      w,
      `import fs from "node:fs";
const countFile = ${JSON.stringify(countFile)};
const modeFile = ${JSON.stringify(modeFile)};
const n = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0) + 1;
fs.writeFileSync(countFile, String(n), "utf8");
const mode = fs.readFileSync(modeFile, "utf8").trim();
if (mode === "fail") {
  process.stdout.write("Not signed in\\n");
  process.exit(1);
}
const pct = mode === "zero" ? "0%" : mode === "low" ? "8%" : mode === "ok-90" ? "90%" : "45%";
const reset = new Date(Date.now() + 3600_000).toISOString();
process.stdout.write("Gemini\\tWeekly Limit Remaining\\t" + pct + "\\t" + reset + "\\n");
process.stdout.write("Gemini\\tFive Hour Limit Remaining\\t80%\\t" + reset + "\\n");
`,
    );

    const readCount = () => (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0);

    // 1. --no-quota: never invokes fake agy, never creates cache dir
    const skip = cli(w, ["assess", "--job", dir, "--no-quota"], { LEADER_AGY_BIN: bin });
    assert.equal(skip.code, 0, skip.stderr);
    assert.equal(readCount(), 0);
    assert.equal(skip.last.signals.quota, undefined);
    assert.equal(skip.last.quotaCache.source, "skipped");
    assert.equal(fs.existsSync(path.join(w.root, "agy-quota-cache")), false);

    // 2. Cold call: probes once and writes cache inside isolated runtime root (not jobDir)
    const cold = cli(w, ["assess", "--job", dir], { LEADER_AGY_BIN: bin });
    assert.equal(cold.code, 0, cold.stderr);
    assert.equal(readCount(), 1);
    assert.equal(cold.last.signals.quota.weekly, 45);
    assert.equal(cold.last.quotaCache.source, "probe");
    assert.equal(cold.last.quotaCache.cacheHit, false);
    assert.equal(cold.last.quotaCache.ttlMs, 60_000);
    assert.equal(fs.existsSync(path.join(dir, "agy-quota-cache")), false, "cache must never live in jobDir");

    // 3. Warm call in a separate CLI process: reuses cache without probing again
    fs.writeFileSync(modeFile, "ok-90", "utf8");
    const warm = cli(w, ["assess", "--job", dir], { LEADER_AGY_BIN: bin });
    assert.equal(warm.code, 0, warm.stderr);
    assert.equal(readCount(), 1, "warm CLI call must not spawn agy usage");
    assert.equal(warm.last.signals.quota.weekly, 45);
    assert.equal(warm.last.quotaCache.source, "cache");
    assert.equal(warm.last.quotaCache.cacheHit, true);
    assert.equal(typeof warm.last.quotaCache.ageMs, "number");
    assert.ok(warm.last.quotaCache.ageMs >= 0 && warm.last.quotaCache.ageMs < 60_000);

    // 4. --refresh-quota forces live probe and updates cache
    const refreshed = cli(w, ["assess", "--job", dir, "--refresh-quota"], { LEADER_AGY_BIN: bin });
    assert.equal(refreshed.code, 0, refreshed.stderr);
    assert.equal(readCount(), 2);
    assert.equal(refreshed.last.signals.quota.weekly, 90);
    assert.equal(refreshed.last.quotaCache.source, "refresh");
    assert.equal(refreshed.last.quotaCache.cacheHit, false);

    // 5. --refresh-quota with 0% still routes to omp and drops TTL to 15s
    fs.writeFileSync(modeFile, "zero", "utf8");
    const zero = cli(w, ["assess", "--job", dir, "--refresh-quota"], { LEADER_AGY_BIN: bin });
    assert.equal(zero.code, 0, zero.stderr);
    assert.equal(zero.last.recommend.cli, "omp");
    assert.equal(zero.last.quotaCache.ttlMs, 15_000);

    // 6. --refresh-quota failure does NOT reuse previous 0% cache and emits standard warning
    fs.writeFileSync(modeFile, "fail", "utf8");
    const failed = cli(w, ["assess", "--job", dir, "--refresh-quota"], { LEADER_AGY_BIN: bin });
    assert.equal(failed.code, 0, failed.stderr);
    assert.equal(failed.last.quotaCache.source, "probe-error");
    assert.equal(failed.last.signals.quota, undefined);
    assert.equal(failed.last.recommend.cli, "agy");
    assert.match(failed.last.warnings.join("\n"), /agy usage could not be read/);

    // 7. Conflicting --no-quota and --refresh-quota fails with usage exit 2
    const conflict = cli(w, ["assess", "--job", dir, "--no-quota", "--refresh-quota"], { LEADER_AGY_BIN: bin });
    assert.equal(conflict.code, 2);

    // 8. --help documents --refresh-quota and cache behavior
    const help = cli(w, ["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /--refresh-quota/);
  });
});

describe("agy-quota-cache: freshness, invalid outputs, and concurrent invalidation", () => {
  test("future fetchedAt cache entry never blocks writing a valid current reading and cannot resurrect later", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const env = { ...w.env };
    const bin = "C:/tools/agy-future.exe";
    const { keyHash } = quotaCacheKey({ bin, env });
    fs.mkdirSync(cacheDir, { recursive: true });

    // Seed future cache (55% at t+2s)
    fs.writeFileSync(
      path.join(cacheDir, `${keyHash}.json`),
      JSON.stringify({
        schema: QUOTA_CACHE_SCHEMA,
        keyHash,
        fetchedAt: BASE_NOW + 2_000,
        quota: parseAgyUsage(usageText({ gWeekly: "55%" })),
      }),
      "utf8",
    );

    // At t: probe returns 0%, must overwrite future entry and route to omp
    const { run, calls } = fakeRunner([
      { status: 0, stdout: usageText({ gWeekly: "0%", gFive: "80%" }) },
      { status: 0, stdout: usageText({ gWeekly: "99%", gFive: "99%" }) },
    ]);
    const atT = getAgyQuota({ bin, env, run, cacheDir, now: () => BASE_NOW });
    assert.equal(atT.ok, true);
    assert.equal(atT.quota.gemini.weekly, 0);
    assert.equal(assessRound({ job: { rounds: [] }, kind: "work", prompt: "# Việc\nSửa lỗi.", quota: atT.quota }).recommend.cli, "omp");

    // At t+3s (past the old t+2s future timestamp): must still read 0% from cache, NEVER resurrect 55%
    const atT3 = getAgyQuota({ bin, env, run, cacheDir, now: () => BASE_NOW + 3_000 });
    assert.equal(atT3.ok, true);
    assert.equal(atT3.meta.cacheHit, true);
    assert.equal(atT3.quota.gemini.weekly, 0);
    assert.equal(calls.length, 1);
  });

  test("non-zero exit with parseable stdout is rejected as probe-error and never cached", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const env = { ...w.env };
    const bin = "C:/tools/agy-nonzero.exe";

    const { run, calls } = fakeRunner([
      { status: 1, stdout: usageText({ gWeekly: "55%" }) },
      { status: 0, stdout: usageText({ gWeekly: "30%" }) },
    ]);
    const first = getAgyQuota({ bin, env, run, cacheDir, now: () => BASE_NOW });
    assert.equal(first.ok, false);
    assert.equal(first.quota, null);
    assert.equal(first.meta.source, "probe-error");

    const next = getAgyQuota({ bin, env, run, cacheDir, now: () => BASE_NOW + 3_000 });
    assert.equal(next.ok, true);
    assert.equal(next.meta.cacheHit, false);
    assert.equal(next.quota.gemini.weekly, 30);
    assert.equal(calls.length, 2);
  });

  test("live 0% with invalid reset (on Gemini or Claude/GPT) still routes to omp immediately, never caches, and re-probes next call", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const env = { ...w.env };

    // Case A: Gemini weekly 0% with bad weekly reset, valid 5h 80%
    const binA = "C:/tools/agy-bad-reset-a.exe";
    const runA = fakeRunner([
      { status: 0, stdout: usageText({ gWeekly: "0%", gWeeklyReset: "not-a-date", gFive: "80%" }) },
      { status: 0, stdout: usageText({ gWeekly: "40%", gFive: "80%" }) },
    ]);
    const a1 = getAgyQuota({ bin: binA, env, run: runA.run, cacheDir, now: () => BASE_NOW });
    assert.equal(a1.ok, true);
    assert.equal(a1.quota.gemini.weekly, 0);
    assert.equal(a1.meta.cached, false);
    assert.equal(a1.meta.cacheSkipReason, "invalid-reset");
    assert.equal(assessRound({ job: { rounds: [] }, kind: "work", prompt: "# Việc\nSửa lỗi.", quota: a1.quota }).recommend.cli, "omp");

    const a2 = getAgyQuota({ bin: binA, env, run: runA.run, cacheDir, now: () => BASE_NOW + 3_000 });
    assert.equal(a2.ok, true);
    assert.equal(a2.meta.cacheHit, false);
    assert.equal(a2.quota.gemini.weekly, 40);
    assert.equal(runA.calls.length, 2);

    // Case B: Gemini 5h 0% with valid Gemini resets, but Claude/GPT row has bad reset -> still omp, NOT cached, no raw written
    const binB = "C:/tools/agy-bad-reset-b.exe";
    const { keyHash: keyB } = quotaCacheKey({ bin: binB, env });
    const runB = fakeRunner([
      { status: 0, stdout: usageText({ gWeekly: "60%", gFive: "0%", cFive: "50%", cFiveReset: "garbled-reset" }) },
      { status: 0, stdout: usageText({ gWeekly: "60%", gFive: "90%" }) },
    ]);
    const b1 = getAgyQuota({ bin: binB, env, run: runB.run, cacheDir, now: () => BASE_NOW });
    assert.equal(b1.ok, true);
    assert.equal(b1.meta.cached, false);
    assert.equal(assessRound({ job: { rounds: [] }, kind: "work", prompt: "# Việc\nSửa lỗi.", quota: b1.quota }).recommend.cli, "omp");
    assert.equal(fs.existsSync(path.join(cacheDir, `${keyB}.json`)), false, "invalid-reset response must not write cache file");

    const b2 = getAgyQuota({ bin: binB, env, run: runB.run, cacheDir, now: () => BASE_NOW + 3_000 });
    assert.equal(b2.meta.cacheHit, false);
    assert.equal(b2.quota.gemini.fiveHour, 90);
    assert.equal(runB.calls.length, 2);
  });

  test("refresh returning uncacheable past-reset 0% removes stale cache while preserving a concurrent newer valid write", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const env = { ...w.env };
    const bin = "C:/tools/agy-past-reset.exe";

    // Seed 55% at t-1s
    const seedRun = fakeRunner([{ status: 0, stdout: usageText({ gWeekly: "55%" }) }]);
    getAgyQuota({ bin, env, run: seedRun.run, cacheDir, now: () => BASE_NOW - 1_000 });

    // Refresh at t returns 0% with reset at t-10ms (already past): must route to omp AND remove old 55% cache
    const pastReset = new Date(BASE_NOW - 10).toISOString();
    const refreshRun = fakeRunner([
      { status: 0, stdout: usageText({ gWeekly: "0%", gWeeklyReset: pastReset }) },
      { status: 0, stdout: usageText({ gWeekly: "75%" }) },
    ]);
    const ref = getAgyQuota({ bin, env, run: refreshRun.run, cacheDir, refresh: true, now: () => BASE_NOW });
    assert.equal(ref.ok, true);
    assert.equal(ref.quota.gemini.weekly, 0);
    assert.equal(ref.meta.cached, false);
    assert.equal(ref.meta.cacheSkipReason, "reset-passed");
    assert.equal(assessRound({ job: { rounds: [] }, kind: "work", prompt: "# Việc\nSửa lỗi.", quota: ref.quota }).recommend.cli, "omp");

    // Next call at t+3s must re-probe, NEVER read stale 55%
    const next = getAgyQuota({ bin, env, run: refreshRun.run, cacheDir, now: () => BASE_NOW + 3_000 });
    assert.equal(next.ok, true);
    assert.equal(next.meta.cacheHit, false);
    assert.equal(next.quota.gemini.weekly, 75);
    assert.equal(refreshRun.calls.length, 2);

    // Concurrent protection: if another process wrote a newer valid entry (t+4s) during a refresh started at t+3s
    // that ends with past-reset uncacheable output at t+5s, the newer valid entry stays intact
    const { keyHash } = quotaCacheKey({ bin, env });
    let clock = BASE_NOW + 3_000;
    const racing = getAgyQuota({
      bin,
      env,
      cacheDir,
      refresh: true,
      now: () => clock,
      run: () => {
        writeCachedAgyQuota({ cacheDir, keyHash, quota: parseAgyUsage(usageText({ gWeekly: "82%" })), fetchedAt: BASE_NOW + 4_000, now: BASE_NOW + 4_000 });
        clock = BASE_NOW + 5_000;
        return { status: 0, stdout: usageText({ gWeekly: "0%", gWeeklyReset: pastReset }) };
      },
    });
    assert.equal(racing.ok, true);
    assert.equal(racing.quota.gemini.weekly, 0);
    const preserved = readCachedAgyQuota({ cacheDir, keyHash, now: BASE_NOW + 6_000 });
    assert.equal(preserved.hit, true);
    assert.equal(preserved.quota.gemini.weekly, 82);
  });

  test("garbled/all-null Gemini output is never cached and cache without usable Gemini quota is rejected on read", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const env = { ...w.env };

    // Case A: garbled Gemini weekly -> probe-error, not cached, next call re-probes
    const binA = "C:/tools/agy-garbled-a.exe";
    const runA = fakeRunner([
      { status: 0, stdout: "Gemini\tWeekly Limit Remaining\tgarbled\t\n" },
      { status: 0, stdout: usageText({ gWeekly: "64%" }) },
    ]);
    const g1 = getAgyQuota({ bin: binA, env, run: runA.run, cacheDir, now: () => BASE_NOW });
    assert.equal(g1.ok, false);
    assert.equal(g1.meta.source, "probe-error");

    const g2 = getAgyQuota({ bin: binA, env, run: runA.run, cacheDir, now: () => BASE_NOW + 3_000 });
    assert.equal(g2.ok, true);
    assert.equal(g2.meta.cacheHit, false);
    assert.equal(g2.quota.gemini.weekly, 64);
    assert.equal(runA.calls.length, 2);

    // Case B: valid disabled output (no numeric Gemini quota) preserves disabled semantics live without caching null
    const binB = "C:/tools/agy-garbled-b.exe";
    const runB = fakeRunner([
      { status: 0, stdout: "Gemini\tWeekly Limit Remaining\tdisabled\t\nGemini\tFive Hour Limit Remaining\tdisabled\t\n" },
      { status: 0, stdout: usageText({ gWeekly: "50%" }) },
    ]);
    const d1 = getAgyQuota({ bin: binB, env, run: runB.run, cacheDir, now: () => BASE_NOW });
    assert.equal(d1.ok, true);
    assert.deepEqual(d1.quota.gemini, { weekly: null, fiveHour: null, weeklyResetAt: null, fiveHourResetAt: null });
    assert.equal(d1.meta.cached, false);
    assert.equal(d1.meta.cacheSkipReason, "no-usable-gemini");

    const d2 = getAgyQuota({ bin: binB, env, run: runB.run, cacheDir, now: () => BASE_NOW + 3_000 });
    assert.equal(d2.meta.cacheHit, false);
    assert.equal(d2.quota.gemini.weekly, 50);
    assert.equal(runB.calls.length, 2);

    // Case C: pre-seeded cache file containing only null Gemini / Claude-only is rejected by readCachedAgyQuota
    const { keyHash: keyC } = quotaCacheKey({ bin: "C:/tools/agy-garbled-c.exe", env });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(cacheDir, `${keyC}.json`),
      JSON.stringify({
        schema: QUOTA_CACHE_SCHEMA,
        keyHash: keyC,
        fetchedAt: BASE_NOW - 1_000,
        quota: { claudeGpt: { weekly: 50, fiveHour: 50, weeklyResetAt: null, fiveHourResetAt: null } },
      }),
      "utf8",
    );
    const readC = readCachedAgyQuota({ cacheDir, keyHash: keyC, now: BASE_NOW });
    assert.equal(readC.hit, false);
    assert.equal(readC.reason, "invalid");
  });

  test("parallel writers and refresh-invalidators never produce torn JSON or crash", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const { keyHash } = quotaCacheKey({ bin: "C:/tools/agy-race2.exe", env: w.env });
    const workerScript = path.join(w.root, "race-rw-inv.mjs");
    fs.writeFileSync(
      workerScript,
      `import { writeCachedAgyQuota, readCachedAgyQuota, invalidateCachedAgyQuota } from ${JSON.stringify(new URL("../../scripts/leader/agy-quota-cache.mjs", import.meta.url).href)};
const [cacheDir, keyHash, id] = process.argv.slice(2);
const base = ${BASE_NOW};
for (let i = 0; i < 20; i++) {
  const now = base + i * 25;
  if ((Number(id) + i) % 5 === 0) {
    invalidateCachedAgyQuota({ cacheDir, keyHash, maxFetchedAt: now - 5, now });
  } else {
    writeCachedAgyQuota({
      cacheDir,
      keyHash,
      fetchedAt: now,
      now,
      quota: { gemini: { weekly: (Number(id) * 10 + i) % 100, fiveHour: 70, weeklyResetAt: "2026-12-15T00:00:00Z", fiveHourResetAt: "2026-12-13T05:00:00Z" } },
    });
  }
  const r = readCachedAgyQuota({ cacheDir, keyHash, now: now + 5 });
  if (!r.hit && r.reason === "corrupt") {
    console.error("TORN_JSON_DETECTED");
    process.exit(9);
  }
}
`,
      "utf8",
    );

    const children = [];
    for (let p = 0; p < 4; p++) {
      children.push(
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [workerScript, cacheDir, keyHash, String(p)], { stdio: ["ignore", "pipe", "pipe"] });
          let stderr = "";
          child.stderr.on("data", (d) => { stderr += d.toString(); });
          child.on("error", reject);
          child.on("close", (code) => {
            if (code !== 0) reject(new Error(`worker ${p} failed (${code}): ${stderr}`));
            else resolve();
          });
        }),
      );
    }
    return Promise.all(children).then(() => {
      const leftovers = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((f) => f.includes(".tmp-")) : [];
      assert.deepEqual(leftovers, [], "no stray temp files left after parallel write/invalidate race");
    });
  });

  test("strict ISO reset validation rejects non-ISO/permissive Date.parse strings on read and write without writing garbage to disk", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const env = { ...w.env };

    const invalidCases = [
      ["parenthesized metadata suffix", "2029-05-16 09:00:00 GMT (invalid-metadata)"],
      ["bare year", "2099"],
      ["rolled-over Feb 30", "2099-02-30T01:30:00Z"],
      ["non-leap Feb 29", "2099-02-29T00:00:00Z"],
      ["impossible April 31", "2029-04-31T12:00:00Z"],
      ["date-only without time/tz", "2029-05-16"],
      ["missing timezone", "2029-05-16T09:00:00"],
      ["space separator", "2029-05-16 09:00:00Z"],
      ["trailing comment after ISO", "2029-05-16T09:00:00Z (extra)"],
      ["hour 24 out of range", "2029-05-16T24:00:00Z"],
      ["invalid tz hour +24:00", "2029-05-16T09:00:00+24:00"],
      ["invalid tz minute +07:60", "2029-05-16T09:00:00+07:60"],
      ["offset missing colon", "2029-05-16T09:00:00+0700"],
      ["dangling fractional dot", "2029-05-16T09:00:00.Z"],
    ];

    for (let i = 0; i < invalidCases.length; i++) {
      const [label, badReset] = invalidCases[i];
      const bin = `C:/tools/agy-iso-bad-${i}.exe`;
      const { keyHash } = quotaCacheKey({ bin, env });
      const cachePath = path.join(cacheDir, `${keyHash}.json`);

      // Direct write must refuse and never create a cache file
      const directWrite = writeCachedAgyQuota({
        cacheDir,
        keyHash,
        fetchedAt: BASE_NOW,
        now: BASE_NOW,
        quota: { gemini: { weekly: 35, fiveHour: 90, weeklyResetAt: badReset, fiveHourResetAt: "2029-05-16T09:00:00Z" } },
      });
      assert.equal(directWrite.ok, false, `${label}: direct write must reject`);
      assert.equal(directWrite.written, false, `${label}: direct write must not write`);
      assert.equal(fs.existsSync(cachePath), false, `${label}: direct write must leave no file on disk`);

      // Live probe via getAgyQuota returns reading for immediate decision, skips cache, leaves no garbage on disk, and re-probes next call
      const { run, calls } = fakeRunner([
        { status: 0, stdout: usageText({ gWeekly: "35%", gWeeklyReset: badReset, gFive: "90%", gFiveReset: "2029-05-16T09:00:00Z" }) },
        { status: 0, stdout: usageText({ gWeekly: "62%", gWeeklyReset: "2029-05-16T09:00:00Z", gFive: "90%", gFiveReset: "2029-05-16T09:00:00Z" }) },
      ]);
      const first = getAgyQuota({ bin, env, run, cacheDir, now: () => BASE_NOW });
      assert.equal(first.ok, true, `${label}: live reading stays usable`);
      assert.equal(first.quota.gemini.weekly, 35, `${label}: live weekly preserved`);
      assert.equal(first.meta.cached, false, `${label}: must not cache`);
      assert.equal(first.meta.cacheSkipReason, "invalid-reset", `${label}: skip reason`);
      assert.equal(fs.existsSync(cachePath), false, `${label}: no cache file written`);

      const second = getAgyQuota({ bin, env, run, cacheDir, now: () => BASE_NOW + 3_000 });
      assert.equal(second.ok, true, `${label}: follow-up probe succeeds`);
      assert.equal(second.meta.cacheHit, false, `${label}: follow-up must re-probe`);
      assert.equal(second.quota.gemini.weekly, 62, `${label}: follow-up gets fresh reading`);
      assert.equal(calls.length, 2, `${label}: probe called twice`);

      // Pre-seeded disk file with the same invalid reset must be rejected on read and re-probed
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(
        cachePath,
        JSON.stringify({
          schema: QUOTA_CACHE_SCHEMA,
          keyHash,
          fetchedAt: BASE_NOW - 1_000,
          quota: { gemini: { weekly: 35, fiveHour: 90, weeklyResetAt: badReset, fiveHourResetAt: "2029-05-16T09:00:00Z" } },
        }),
        "utf8",
      );
      const readRes = readCachedAgyQuota({ cacheDir, keyHash, now: BASE_NOW });
      assert.equal(readRes.hit, false, `${label}: disk read must reject`);
      assert.equal(readRes.reason, "invalid", `${label}: disk read reason`);
    }

    // Untrimmed surrounding whitespace is rejected on direct write, probe, and disk read
    const { keyHash: wsKey } = quotaCacheKey({ bin: "C:/tools/agy-iso-ws.exe", env });
    const wsPath = path.join(cacheDir, `${wsKey}.json`);
    const wsQuota = { gemini: { weekly: 35, fiveHour: 90, weeklyResetAt: " 2029-05-16T09:00:00Z ", fiveHourResetAt: "2029-05-16T09:00:00Z" } };
    assert.equal(writeCachedAgyQuota({ cacheDir, keyHash: wsKey, fetchedAt: BASE_NOW, now: BASE_NOW, quota: wsQuota }).written, false);
    assert.equal(fs.existsSync(wsPath), false);
    let wsProbes = 0;
    const wsLive = getAgyQuota({
      bin: "C:/tools/agy-iso-ws.exe",
      env,
      cacheDir,
      now: () => BASE_NOW,
      probe: () => {
        wsProbes += 1;
        return { ok: true, quota: wsQuota };
      },
    });
    assert.equal(wsLive.ok, true);
    assert.equal(wsLive.meta.cached, false);
    assert.equal(wsLive.meta.cacheSkipReason, "invalid-reset");
    assert.equal(fs.existsSync(wsPath), false);
    assert.equal(wsProbes, 1);
    fs.writeFileSync(wsPath, JSON.stringify({ schema: QUOTA_CACHE_SCHEMA, keyHash: wsKey, fetchedAt: BASE_NOW - 1_000, quota: wsQuota }), "utf8");
    assert.equal(readCachedAgyQuota({ cacheDir, keyHash: wsKey, now: BASE_NOW }).hit, false);

    // Refresh returning 0% with permissive Date.parse metadata suffix removes stale cache, routes to omp immediately, leaves no garbage on disk, and re-probes next call
    const binRef = "C:/tools/agy-iso-refresh.exe";
    const { keyHash: refKey } = quotaCacheKey({ bin: binRef, env });
    const refPath = path.join(cacheDir, `${refKey}.json`);
    const seedRun = fakeRunner([{ status: 0, stdout: usageText({ gWeekly: "55%" }) }]);
    getAgyQuota({ bin: binRef, env, run: seedRun.run, cacheDir, now: () => BASE_NOW - 2_000 });
    assert.equal(fs.existsSync(refPath), true);

    const refreshRun = fakeRunner([
      { status: 0, stdout: usageText({ gWeekly: "0%", gWeeklyReset: "2029-05-16 09:00:00 GMT (invalid-metadata)", gFive: "90%" }) },
      { status: 0, stdout: usageText({ gWeekly: "71%", gFive: "90%" }) },
    ]);
    const refreshed = getAgyQuota({ bin: binRef, env, run: refreshRun.run, cacheDir, refresh: true, now: () => BASE_NOW });
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.quota.gemini.weekly, 0);
    assert.equal(refreshed.meta.cached, false);
    assert.equal(refreshed.meta.cacheSkipReason, "invalid-reset");
    assert.equal(assessRound({ job: { rounds: [] }, kind: "work", prompt: "# Việc\nSửa lỗi.", quota: refreshed.quota }).recommend.cli, "omp");
    assert.equal(fs.existsSync(refPath), false, "uncacheable refresh must remove old cache file and write no metadata");

    const afterRefresh = getAgyQuota({ bin: binRef, env, run: refreshRun.run, cacheDir, now: () => BASE_NOW + 3_000 });
    assert.equal(afterRefresh.ok, true);
    assert.equal(afterRefresh.meta.cacheHit, false);
    assert.equal(afterRefresh.quota.gemini.weekly, 71);
    assert.equal(refreshRun.calls.length, 2);
  });

  test("strict ISO reset validation accepts valid AGY UTC/offset ISO formats and null/disabled resets", () => {
    const w = world();
    const cacheDir = path.join(w.root, "runtime", "agy-quota-cache");
    const env = { ...w.env };

    const validCases = [
      ["UTC Z without fractional seconds", "2029-05-16T09:00:00Z"],
      ["UTC Z with 1 fractional digit", "2029-05-16T09:00:00.5Z"],
      ["UTC Z with milliseconds", "2029-05-16T09:00:00.123Z"],
      ["UTC Z with nanoseconds", "2029-05-16T09:00:00.123456789Z"],
      ["positive timezone offset", "2029-05-16T16:00:00+07:00"],
      ["negative timezone offset with fractional", "2029-05-16T04:00:00.25-05:00"],
      ["leap day with +00:00", "2028-02-29T23:59:59+00:00"],
      ["absent reset (null) with disabled secondary family", ""],
    ];

    for (let i = 0; i < validCases.length; i++) {
      const [label, reset] = validCases[i];
      const bin = `C:/tools/agy-iso-ok-${i}.exe`;
      const { keyHash } = quotaCacheKey({ bin, env });
      const { run, calls } = fakeRunner([
        { status: 0, stdout: usageText({ gWeekly: "35%", gWeeklyReset: reset, gFive: "90%", gFiveReset: "2029-05-16T09:00:00Z", cWeekly: "disabled", cFive: "disabled" }) },
        { status: 0, stdout: usageText({ gWeekly: "88%", gFive: "90%" }) },
      ]);

      const cold = getAgyQuota({ bin, env, run, cacheDir, now: () => BASE_NOW });
      assert.equal(cold.ok, true, `${label}: cold probe ok`);
      assert.equal(cold.meta.cached, true, `${label}: valid reset must cache`);

      const warm = getAgyQuota({ bin, env, run, cacheDir, now: () => BASE_NOW + 5_000 });
      assert.equal(warm.ok, true, `${label}: warm read ok`);
      assert.equal(warm.meta.cacheHit, true, `${label}: warm read must hit cache`);
      assert.equal(warm.quota.gemini.weekly, 35, `${label}: cached weekly preserved`);
      assert.equal(warm.quota.gemini.weeklyResetAt, reset || null, `${label}: cached reset preserved`);
      assert.equal(warm.quota.claudeGpt.weekly, null, `${label}: disabled family preserved as null`);
      assert.equal(calls.length, 1, `${label}: no second probe on warm hit`);

      const disk = JSON.parse(fs.readFileSync(path.join(cacheDir, `${keyHash}.json`), "utf8"));
      assert.equal(disk.quota.gemini.weeklyResetAt, reset || null);
    }

    // Timezone offset (+07:00) enforces exact UTC reset ceiling (08:00:05+07:00 === 01:00:05Z === BASE_NOW + 5_000)
    const binTz = "C:/tools/agy-iso-tz-ceiling.exe";
    const tzReset = "2026-12-13T08:00:05+07:00";
    const tzRun = fakeRunner([
      { status: 0, stdout: usageText({ gWeekly: "50%", gFive: "50%", gFiveReset: tzReset }) },
      { status: 0, stdout: usageText({ gWeekly: "50%", gFive: "100%", gFiveReset: "2026-12-13T12:00:00+07:00" }) },
    ]);
    getAgyQuota({ bin: binTz, env, run: tzRun.run, cacheDir, now: () => BASE_NOW });

    const beforeTz = getAgyQuota({ bin: binTz, env, run: tzRun.run, cacheDir, now: () => BASE_NOW + 4_999 });
    assert.equal(beforeTz.meta.cacheHit, true);
    assert.equal(tzRun.calls.length, 1);

    const atTz = getAgyQuota({ bin: binTz, env, run: tzRun.run, cacheDir, now: () => BASE_NOW + 5_000 });
    assert.equal(atTz.meta.cacheHit, false);
    assert.equal(atTz.meta.cacheMiss, "reset-passed");
    assert.equal(atTz.quota.gemini.fiveHour, 100);
    assert.equal(tzRun.calls.length, 2);
  });
});
