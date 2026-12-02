// leader-load-gate.test.mjs - unit and CLI integration tests for scripts/leader/load-gate.mjs
// and the Leader load admission gate in scripts/leader/leader-job.mjs (using injected probes).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import {
  DEFAULT_CPU_SAMPLE_MS,
  DEFAULT_MAX_CPU_PCT,
  DEFAULT_MIN_FREE_MB,
  ENV_MAX_CPU,
  ENV_MIN_FREE_MB,
  GIB,
  MIB,
  checkLoadAdmission,
  cpuLoadPct,
  evaluateLoad,
  measureLoad,
  readCommitInfo,
  readLoadThresholds,
} from "../../scripts/leader/load-gate.mjs";
import { EXIT, main, setLoadProbeImpl } from "../../scripts/leader/leader-job.mjs";
import { tierArgs } from "./leader-tier-args.mjs";
import { cleanup as cleanupHelpers, initJob, world as baseWorld, writeRun } from "./leader-job-cli-helpers.mjs";

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "leader-load-gate-"));
after(() => {
  cleanupHelpers();
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function cpuSnap(cores) {
  return cores.map(([user, sys, idle]) => ({ times: { user, nice: 0, sys, idle, irq: 0 } }));
}

function gateWorld(extraEnv = {}) {
  const w = baseWorld(extraEnv);
  // Restore real defaults (unset the test-helper bypass) unless overridden explicitly.
  if (!(ENV_MIN_FREE_MB in extraEnv)) delete w.env[ENV_MIN_FREE_MB];
  if (!(ENV_MAX_CPU in extraEnv)) delete w.env[ENV_MAX_CPU];
  if (!("ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE" in extraEnv)) delete w.env.ANTIFAN_SPAWN_PROBE_TEST_OVERRIDE;
  return w;
}

function makePrompt(w, j, body = "Làm việc được giao.") {
  const round = j.job().rounds.length + 1;
  const file = path.join(w.root, `load-prompt-${path.basename(j.dir)}-${round}.md`);
  fs.writeFileSync(file, `Việc của vòng ${round}. issue ${j.job().subject.issueId} host Taiz shop s.example.\n${body}\nGhi report vào {{REPORT_PATH}}\n`);
  return file;
}

async function runMain(w, args, { envOverride = {}, probe = null } = {}) {
  const merged = { ...w.env, ...envOverride };
  const keys = new Set([...Object.keys(merged), ENV_MIN_FREE_MB, ENV_MAX_CPU]);
  const saved = new Map();
  for (const k of keys) {
    saved.set(k, process.env[k]);
    const val = merged[k];
    if (val === undefined) delete process.env[k];
    else process.env[k] = String(val);
  }

  let out = "";
  let err = "";
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk) => {
    out += String(chunk);
    return true;
  };
  process.stderr.write = (chunk) => {
    err += String(chunk);
    return true;
  };

  setLoadProbeImpl(probe);
  try {
    const code = await main(tierArgs(args));
    const lines = out.split(/\r?\n/).filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    return { code, lines, last: lines.at(-1), stdout: out, stderr: err };
  } finally {
    setLoadProbeImpl(null);
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("load-gate module", () => {
  test("never spawns PowerShell or child_process", () => {
    const src = fs.readFileSync(new URL("../../scripts/leader/load-gate.mjs", import.meta.url), "utf8");
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(codeOnly, /child_process/i);
    assert.doesNotMatch(codeOnly, /powershell|pwsh|wmic/i);
  });

  test("cpuLoadPct computes 2-sample average across cores and handles edge cases", () => {
    assert.equal(cpuLoadPct(cpuSnap([[100, 50, 1000]]), cpuSnap([[100, 50, 2000]])), 0);
    assert.equal(cpuLoadPct(cpuSnap([[100, 50, 1000]]), cpuSnap([[400, 250, 1500]])), 50);
    assert.equal(cpuLoadPct(cpuSnap([[0, 0, 0]]), cpuSnap([[700, 200, 100]])), 90);
    assert.equal(cpuLoadPct(cpuSnap([[0, 0, 0]]), cpuSnap([[800, 152, 48]])), 95.2);
    assert.equal(cpuLoadPct(cpuSnap([[10, 10, 100]]), cpuSnap([[310, 110, 100]])), 100);
    assert.equal(cpuLoadPct(cpuSnap([[100, 50, 1000]]), cpuSnap([[100, 50, 1000]])), 0);
    assert.equal(cpuLoadPct([], []), null);
    assert.equal(cpuLoadPct(null, []), null);
    // Average across two cores: core 0 100% busy (1000/1000), core 1 80% busy (800/1000) -> 90.0%
    assert.equal(
      cpuLoadPct(cpuSnap([[0, 0, 0], [0, 0, 0]]), cpuSnap([[1000, 0, 0], [600, 200, 200]])),
      90,
    );
  });

  test("readLoadThresholds enforces hard 2048 MB floor, env overrides above floor, and rejects invalid inputs", () => {
    const def = readLoadThresholds({});
    assert.equal(def.minFreeMb, DEFAULT_MIN_FREE_MB);
    assert.equal(def.minFreeMb, 2048);
    assert.equal(def.minFreeBytes, 2048 * MIB);
    assert.equal(def.minFreeSource, "default");
    assert.equal(def.maxCpuPct, DEFAULT_MAX_CPU_PCT);
    assert.equal(def.maxCpuSource, "default");

    const empty = readLoadThresholds({ [ENV_MIN_FREE_MB]: "  ", [ENV_MAX_CPU]: "" });
    assert.equal(empty.minFreeMb, DEFAULT_MIN_FREE_MB);
    assert.equal(empty.maxCpuPct, DEFAULT_MAX_CPU_PCT);

    const raised = readLoadThresholds({ [ENV_MIN_FREE_MB]: "3072", [ENV_MAX_CPU]: "85.5" });
    assert.equal(raised.minFreeMb, 3072);
    assert.equal(raised.minFreeBytes, 3072 * MIB);
    assert.ok(raised.minFreeSource === "env" || raised.minFreeSource === "env-legacy");
    assert.equal(raised.maxCpuPct, 85.5);
    assert.ok(raised.maxCpuSource === "env" || raised.maxCpuSource === "env-legacy");

    // Hard 2048 MB reserve floor cannot be lowered via env config.
    const clamped = readLoadThresholds({ [ENV_MIN_FREE_MB]: "0", [ENV_MAX_CPU]: "100" });
    assert.equal(clamped.minFreeMb, 2048);
    assert.equal(clamped.reserveClamped, true);
    assert.equal(clamped.maxCpuPct, 100);

    // Code-only test override permits below-floor only when explicitly requested.
    const testOnly = readLoadThresholds({ [ENV_MIN_FREE_MB]: "0", [ENV_MAX_CPU]: "100" }, { allowBelowFloorForTest: true });
    assert.equal(testOnly.minFreeMb, 0);

    for (const bad of [
      { [ENV_MIN_FREE_MB]: "-1" },
      { [ENV_MIN_FREE_MB]: "abc" },
      { [ENV_MAX_CPU]: "-0.1" },
      { [ENV_MAX_CPU]: "101" },
      { [ENV_MAX_CPU]: "NaN" },
    ]) {
      assert.throws(() => readLoadThresholds(bad), RangeError);
    }
  });

  test("readCommitInfo reads fresh commit-pressure.json and falls back to Win32 or Linux /proc/meminfo", () => {
    const dir = fs.mkdtempSync(path.join(TEMP, "commit-"));
    const commitFile = path.join(dir, "commit-pressure.json");
    const now = 1_700_000_000_000;

    fs.writeFileSync(
      commitFile,
      JSON.stringify({
        schema: 1,
        at: now - 5_000,
        chargeBytes: 24 * GIB,
        maxLimitBytes: 40 * GIB,
        headroomBytes: 16 * GIB,
        floorBytes: 8 * GIB,
        alarmed: false,
      }),
    );
    const fresh = readCommitInfo({ commitFile, now, platform: "win32", readWin32Commit: () => assert.fail("should not fall back") });
    assert.equal(fresh.source, "commit-pressure.json");
    assert.equal(fresh.chargeMb, 24 * 1024);
    assert.equal(fresh.headroomMb, 16 * 1024);
    assert.equal(fresh.floorMb, 8 * 1024);

    // Stale (> 60s) falls back to Win32 reader
    fs.writeFileSync(
      commitFile,
      JSON.stringify({
        schema: 1,
        at: now - 61_000,
        chargeBytes: 24 * GIB,
        maxLimitBytes: 40 * GIB,
        headroomBytes: 16 * GIB,
        floorBytes: 8 * GIB,
      }),
    );
    const winFallback = readCommitInfo({
      commitFile,
      now,
      platform: "win32",
      readWin32Commit: () => ({ source: "GlobalMemoryStatusEx", chargeBytes: 10 * GIB, limitBytes: 32 * GIB, availBytes: 22 * GIB }),
    });
    assert.equal(winFallback.source, "GlobalMemoryStatusEx");
    assert.equal(winFallback.availBytes, 22 * GIB);

    // Corrupt JSON falls back to Win32 reader
    fs.writeFileSync(commitFile, "{broken");
    const corruptFallback = readCommitInfo({
      commitFile,
      now,
      platform: "win32",
      readWin32Commit: () => ({ source: "GlobalMemoryStatusEx", availMb: 12000 }),
    });
    assert.equal(corruptFallback.source, "GlobalMemoryStatusEx");
    assert.equal(corruptFallback.availMb, 12000);

    // Linux /proc/meminfo
    const linuxInfo = readCommitInfo({
      commitFile: null,
      platform: "linux",
      readFileSync: () => "MemTotal: 16384000 kB\nCommitLimit: 24576000 kB\nCommitted_AS: 10240000 kB\nSwapTotal: 8192000 kB\nSwapFree: 6144000 kB\n",
    });
    assert.equal(linuxInfo.source, "/proc/meminfo");
    assert.equal(linuxInfo.limitBytes, 24576000 * 1024);
    assert.equal(linuxInfo.chargeBytes, 10240000 * 1024);
    assert.equal(linuxInfo.availBytes, (24576000 - 10240000) * 1024);

    // No source available returns null
    assert.equal(readCommitInfo({ commitFile: null, platform: "darwin" }), null);
  });

  test("measureLoad takes two fast CPU samples alongside freemem and commit", async () => {
    const sleeps = [];
    let cpuCalls = 0;
    const snapshots = [
      cpuSnap([[100, 0, 900], [100, 0, 900]]),
      cpuSnap([[400, 100, 1500], [300, 100, 1600]]),
    ];
    const reading = await measureLoad({
      freemem: () => 2 * GIB,
      totalmem: () => 16 * GIB,
      cpus: () => snapshots[cpuCalls++],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      readCommit: () => ({ source: "injected", availMb: 8192 }),
      now: () => 123456,
    });
    assert.equal(cpuCalls, 2);
    assert.deepEqual(sleeps, [DEFAULT_CPU_SAMPLE_MS]);
    assert.equal(reading.freeMb, 2048);
    assert.equal(reading.totalMb, 16384);
    assert.equal(reading.cpuPct, 35);
    assert.equal(reading.cpuCores, 2);
    assert.equal(reading.cpuSampleMs, DEFAULT_CPU_SAMPLE_MS);
    assert.deepEqual(reading.commit, { source: "injected", availMb: 8192 });
    assert.equal(reading.sampledAt, 123456);
  });

  test("evaluateLoad and checkLoadAdmission enforce exact 2048 MB reserve + worker estimate and CPU boundaries", async () => {
    const thresholds = readLoadThresholds({});
    // Default worker estimate (agy = 600 MB) + 2048 MB reserve = 2648 MB required free RAM
    assert.equal(evaluateLoad({ freeBytes: 2648 * MIB, cpuPct: 90.0 }, thresholds).ok, true);

    const lowRam = evaluateLoad({ freeBytes: 2647 * MIB, cpuPct: 50.0 }, thresholds);
    assert.equal(lowRam.ok, false);
    assert.equal(lowRam.ramLow, true);
    assert.equal(lowRam.cpuHigh, false);
    assert.match(lowRam.reasons[0], /2048 MB reserve floor/);

    const highCpu = evaluateLoad({ freeBytes: 4096 * MIB, cpuPct: 90.1 }, thresholds);
    assert.equal(highCpu.ok, false);
    assert.equal(highCpu.ramLow, false);
    assert.equal(highCpu.cpuHigh, true);
    assert.match(highCpu.reasons[0], /CPU 90\.1% > 90% ceiling/);

    const both = await checkLoadAdmission({
      env: {},
      measure: async () => ({ freeBytes: 1000 * MIB, totalBytes: 16 * GIB, cpuPct: 95.5, commit: null }),
    });
    assert.equal(both.ok, false);
    assert.equal(both.ramLow, true);
    assert.equal(both.cpuHigh, true);
    assert.equal(both.reasons.length, 2);
  });
});

describe("leader-job load command and dispatch gate", () => {
  test("load command prints current reading, thresholds, and admit boolean with env overrides", async () => {
    const w = gateWorld();
    const okRes = await runMain(w, ["load"], {
      probe: async () => ({
        freeBytes: 3072 * MIB,
        totalBytes: 16384 * MIB,
        cpuPct: 42.3,
        cpuCores: 8,
        cpuSampleMs: 1000,
        commit: { source: "injected", availMb: 10240 },
      }),
    });
    assert.equal(okRes.code, EXIT.OK, okRes.stderr);
    assert.equal(okRes.last.cmd, "load");
    assert.equal(okRes.last.ok, true);
    assert.equal(okRes.last.admit, true);
    assert.equal(okRes.last.reading.freeMb, 3072);
    assert.equal(okRes.last.reading.cpuPct, 42.3);
    assert.equal(okRes.last.reading.commit.availMb, 10240);
    assert.equal(okRes.last.thresholds.minFreeMb, DEFAULT_MIN_FREE_MB);
    assert.equal(okRes.last.thresholds.maxCpuPct, DEFAULT_MAX_CPU_PCT);

    const overRes = await runMain(w, ["load"], {
      envOverride: { [ENV_MIN_FREE_MB]: "4096", [ENV_MAX_CPU]: "80" },
      probe: async () => ({ freeBytes: 3072 * MIB, totalBytes: 16384 * MIB, cpuPct: 85.0, commit: null }),
    });
    assert.equal(overRes.code, EXIT.OK);
    assert.equal(overRes.last.admit, false);
    assert.equal(overRes.last.thresholds.minFreeMb, 4096);
    assert.equal(overRes.last.thresholds.maxCpuPct, 80);
    assert.equal(overRes.last.breached.ramLow, true);
    assert.equal(overRes.last.breached.cpuHigh, true);
  });

  test("dispatch queues work round by default when free RAM is below 2048 MB reserve floor, and --no-queue refuses with exit 9 + canQueue:true", async () => {
    const w = gateWorld();
    const j = initJob(w, "ram-gate");
    const prompt = makePrompt(w, j);
    const queued = await runMain(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt], {
      probe: async () => ({ freeBytes: 1024 * MIB, totalBytes: 16 * GIB, cpuPct: 25.0, commit: { source: "injected", availMb: 4096 } }),
    });
    assert.equal(queued.code, EXIT.OK, queued.stderr);
    assert.equal(queued.last.queued, true);
    assert.match(String(queued.last.ticketId), /^sq-/);
    assert.equal(queued.last.position, 1);
    assert.ok(Array.isArray(queued.last.reasons) && queued.last.reasons.some((r) => /2048 MB reserve floor/.test(r)));
    assert.equal(j.job().rounds.length, 0, "queued dispatch must not append a round before spawn");

    // Explicit --no-queue fails fast with exit 9 and advertises canQueue:true
    const refused = await runMain(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt, "--no-queue"], {
      probe: async () => ({ freeBytes: 1024 * MIB, totalBytes: 16 * GIB, cpuPct: 25.0, commit: { source: "injected", availMb: 4096 } }),
    });
    assert.equal(refused.code, EXIT.STALLED);
    assert.equal(refused.last.code, 9);
    assert.equal(refused.last.event, "load-refused");
    assert.equal(refused.last.canQueue, true);
    assert.match(refused.stderr, /2048 MB reserve floor/);
    assert.equal(j.job().rounds.length, 0, "refused dispatch must not append a round");
  });

  test("dispatch queues on CPU > 90% by default and refuses with exit 9 on --no-queue", async () => {
    const w = gateWorld();
    const j = initJob(w, "cpu-gate");
    const prompt = makePrompt(w, j);
    let call = 0;
    const snaps = [cpuSnap([[0, 0, 0]]), cpuSnap([[820, 120, 60]])]; // 94.0%
    const res = await runMain(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt, "--no-queue"], {
      probe: {
        freemem: () => 4 * GIB,
        totalmem: () => 16 * GIB,
        cpus: () => snaps[call++],
        sleep: async () => {},
        readCommit: () => null,
      },
    });
    assert.equal(call, 2);
    assert.equal(res.code, EXIT.STALLED);
    assert.equal(res.last.code, 9);
    assert.equal(res.last.canQueue, true);
    assert.match(res.stderr, /CPU 94\.0% > 90% ceiling/);
    assert.equal(j.job().rounds.length, 0);
  });

  test("dispatch queues or refuses followup round (even to a live OMP session) when host is overloaded", async () => {
    const w = gateWorld();
    const j = initJob(w, "followup-gate");
    writeRun(w, "terminal-7", { state: "idle", ompSessionId: "omp-live" });
    const prompt = makePrompt(w, j);
    const res = await runMain(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--kind", "followup", "--prompt", prompt, "--no-queue"], {
      probe: async () => ({ freeBytes: 900 * MIB, totalBytes: 16 * GIB, cpuPct: 92.0, commit: null }),
    });
    assert.equal(res.code, EXIT.STALLED);
    assert.equal(res.last.event, "load-refused");
    assert.equal(res.last.canQueue, true);
    assert.equal(j.job().rounds.length, 0);
  });

  test("--force-load requires --reason (exit 2) and overrides the gate with reason stored on the round", async () => {
    const w = gateWorld();
    const j = initJob(w, "force-load");
    const prompt = makePrompt(w, j);

    const noReason = await runMain(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt, "--force-load"], {
      probe: async () => {
        throw new Error("probe should not run before usage check");
      },
    });
    assert.equal(noReason.code, EXIT.USAGE);
    assert.match(noReason.stderr, /--force-load needs --reason/);
    assert.equal(j.job().rounds.length, 0);

    let probeCalled = false;
    const forced = await runMain(
      w,
      ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt, "--force-load", "--reason", "hotfix khẩn"],
      {
        probe: async () => {
          probeCalled = true;
          return { freeBytes: 256 * MIB, totalBytes: 16 * GIB, cpuPct: 99.0, commit: null };
        },
      },
    );
    assert.equal(forced.code, EXIT.OK, forced.stderr);
    assert.equal(probeCalled, false);
    assert.match(forced.stderr, /--force-load bypassed load admission gate: hotfix khẩn/);
    assert.deepEqual(forced.last.forceLoad, { reason: "hotfix khẩn" });
    assert.deepEqual(j.job().rounds[0].forceLoad, { reason: "hotfix khẩn" });
  });

  test("close and review dispatches are not blocked by the load gate", async () => {
    const w = gateWorld();
    const j = initJob(w, "close-review");
    const workPrompt = makePrompt(w, j);

    // Admit round 1 first so review has a work round, and mark job user-approved for close.
    const r1 = await runMain(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", workPrompt], {
      probe: async () => ({ freeBytes: 4 * GIB, totalBytes: 16 * GIB, cpuPct: 20.0, commit: null }),
    });
    assert.equal(r1.code, EXIT.OK, r1.stderr);

    const overloadProbe = async () => ({ freeBytes: 200 * MIB, totalBytes: 16 * GIB, cpuPct: 98.0, commit: null });

    const rev = await runMain(w, ["dispatch", "--job", j.dir, "--worker", "terminal-8", "--kind", "review"], { probe: overloadProbe });
    assert.equal(rev.code, EXIT.OK, rev.stderr);

    j.patch((job) => {
      job.state = "user-approved";
      job.approvedAt = Date.now();
      job.approval = { closeToken: "tok-load-test" };
    });
    const cls = await runMain(w, ["dispatch", "--job", j.dir, "--worker", "terminal-9", "--kind", "close"], { probe: overloadProbe });
    assert.equal(cls.code, EXIT.OK, cls.stderr);
  });

  test("env thresholds customize dispatch admission (clamped at >= 2048 MB) and invalid env values fail with exit 2", async () => {
    const w = gateWorld();
    const j = initJob(w, "env-thresholds");
    const prompt = makePrompt(w, j);

    // 3000 MB free, 80% CPU fails raised 2500 MB reserve + 600 MB est = 3100 MB and 75% CPU ceiling
    const refused = await runMain(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt, "--no-queue"], {
      envOverride: { [ENV_MIN_FREE_MB]: "2500", [ENV_MAX_CPU]: "75" },
      probe: async () => ({ freeBytes: 3000 * MIB, totalBytes: 16 * GIB, cpuPct: 80.0, commit: null }),
    });
    assert.equal(refused.code, EXIT.STALLED);
    assert.equal(refused.last.thresholds.minFreeMb, 2500);
    assert.equal(refused.last.thresholds.maxCpuPct, 75);

    const badEnv = await runMain(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt], {
      envOverride: { [ENV_MAX_CPU]: "150" },
      probe: async () => ({ freeBytes: 4 * GIB, totalBytes: 16 * GIB, cpuPct: 10.0, commit: null }),
    });
    assert.equal(badEnv.code, EXIT.USAGE);
    assert.match(badEnv.stderr, /ANTIFAN_LEADER_MAX_CPU/);

    // Attempting to lower reserve below 2048 MB via env is clamped up to 2048 MB.
    const admitted = await runMain(w, ["dispatch", "--job", j.dir, "--worker", "terminal-7", "--prompt", prompt], {
      envOverride: { [ENV_MIN_FREE_MB]: "1800", [ENV_MAX_CPU]: "85" },
      probe: async () => ({ freeBytes: 3000 * MIB, totalBytes: 16 * GIB, cpuPct: 80.0, commit: { source: "injected", availMb: 5000 } }),
    });
    assert.equal(admitted.code, EXIT.OK, admitted.stderr);
    assert.equal(admitted.last.load.freeMb, 3000);
    assert.equal(admitted.last.load.cpuPct, 80);
    assert.equal(admitted.last.load.thresholds.minFreeMb, 2048);
    assert.equal(admitted.last.load.thresholds.maxCpuPct, 85);
  });
});
