import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import {
  NON_RETRYABLE,
  closeWorkers,
  createOrcaCloseTransport,
  main,
  parseArgs,
  parseOrcaDispatchOpen,
  parseOrcaTerminalIds,
} from "../../scripts/leader/close-worker.mjs";

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "close-worker-orca-"));

after(() => {
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function makeWorld(name, initialRegistry) {
  const root = path.join(TEMP, name);
  const configDir = path.join(root, "config");
  const runsDir = path.join(root, "runs");
  const jobsRoot = path.join(root, "jobs");
  const eventsFile = path.join(root, "events.jsonl");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });
  const registryPath = path.join(configDir, "leader-terminals.json");
  fs.writeFileSync(registryPath, JSON.stringify(initialRegistry), "utf8");
  return {
    root,
    configDir,
    runsDir,
    jobsRoot,
    eventsFile,
    registryPath,
    readRegistry: () => JSON.parse(fs.readFileSync(registryPath, "utf8")),
    writeRegistry: (next) => fs.writeFileSync(registryPath, JSON.stringify(next), "utf8"),
    env: {
      ...process.env,
      ANTIFAN_TERMINAL_SESSION_ID: "terminal-1",
      ANTIFAN_CONFIG_DIR: configDir,
      ANTIFAN_RUNS_DIR: runsDir,
      LEADER_JOBS_ROOT: jobsRoot,
    },
  };
}

async function runMainCaptured(argv, env, runtimeDeps) {
  const chunks = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    return true;
  };
  let code;
  try {
    code = await main(argv, env, runtimeDeps);
  } finally {
    process.stdout.write = origWrite;
  }
  const lines = chunks
    .join("")
    .split(/\r?\n/)
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l));
  return { code, lines, summary: lines.at(-1) };
}

describe("close-worker orca CLI migration", () => {
  test("closes terminal handle via `orca terminal close` and proves gone via `orca terminal list`", async () => {
    const w = makeWorld("term-ok", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: {
        term_abc123: { leaderId: "terminal-1", assignedAt: 1000 },
      },
    });
    const calls = [];
    let openSet = new Set(["term_abc123"]);

    const runOrca = (args) => {
      calls.push(args);
      if (args[0] === "terminal" && args[1] === "close") {
        openSet.delete("term_abc123");
        w.writeRegistry({ schema: 1, leaders: ["terminal-1"], workers: {} });
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { closed: true } }), stderr: "" };
      }
      if (args[0] === "terminal" && args[1] === "list") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { terminals: [...openSet].map((handle) => ({ handle })) },
          }),
          stderr: "",
        };
      }
      throw new Error(`unexpected orca args: ${args.join(" ")}`);
    };

    const res = await runMainCaptured(
      ["term_abc123", "--config-dir", w.configDir, "--runs-dir", w.runsDir, "--jobs-root", w.jobsRoot, "--events-file", w.eventsFile, "--settle-sec", "1"],
      w.env,
      { runOrca, sleep: async () => {} },
    );

    assert.equal(res.code, 0);
    assert.equal(res.summary.closed, 1);
    assert.deepEqual(calls[0], ["terminal", "close", "--terminal", "term_abc123", "--json"]);
    assert.deepEqual(calls[1], ["terminal", "list", "--json"]);
    assert.equal(res.lines[0].result, "closed");
    assert.equal(res.lines[0].attempts, 1);
  });

  test("closes dispatch id (ctx_...) via `orca orchestration worker-stop` and verifies via `worker-show`", async () => {
    const w = makeWorld("dispatch-ok", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: {
        ctx_e89b446b247d: { leaderId: "terminal-1", assignedAt: 2000 },
      },
    });
    const calls = [];
    const runOrca = (args) => {
      calls.push(args);
      if (args[0] === "orchestration" && args[1] === "worker-stop") {
        w.writeRegistry({ schema: 1, leaders: ["terminal-1"], workers: {} });
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { processAction: "closed_agent_terminal" } }), stderr: "" };
      }
      if (args[0] === "orchestration" && args[1] === "worker-show") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { dispatchId: "ctx_e89b446b247d", liveness: "exited", terminalState: "released", state: "succeeded" },
          }),
          stderr: "",
        };
      }
      throw new Error(`unexpected orca args: ${args.join(" ")}`);
    };

    const res = await runMainCaptured(
      ["ctx_e89b446b247d", "--config-dir", w.configDir, "--runs-dir", w.runsDir, "--jobs-root", w.jobsRoot, "--events-file", w.eventsFile, "--settle-sec", "1"],
      w.env,
      { runOrca, sleep: async () => {} },
    );

    assert.equal(res.code, 0);
    assert.deepEqual(calls[0], ["orchestration", "worker-stop", "--dispatch", "ctx_e89b446b247d", "--json"]);
    assert.deepEqual(calls[1], ["orchestration", "worker-show", "--dispatch", "ctx_e89b446b247d", "--json"]);
    assert.equal(res.lines[0].result, "closed");
  });

  test("handles already-gone and NOT_FOUND from orca without failing", async () => {
    const w = makeWorld("already-gone", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: {
        term_stale: { leaderId: "terminal-1", assignedAt: 3000 },
      },
    });
    const calls = [];
    const runOrca = (args) => {
      calls.push(args);
      if (args[0] === "terminal" && args[1] === "close") {
        w.writeRegistry({ schema: 1, leaders: ["terminal-1"], workers: {} });
        return {
          code: 1,
          stdout: JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "Terminal not found" } }),
          stderr: "",
        };
      }
      if (args[0] === "terminal" && args[1] === "list") {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { terminals: [] } }), stderr: "" };
      }
      throw new Error(`unexpected orca args: ${args.join(" ")}`);
    };

    const res = await runMainCaptured(
      ["term_missing", "term_stale", "--config-dir", w.configDir, "--runs-dir", w.runsDir, "--jobs-root", w.jobsRoot, "--events-file", w.eventsFile, "--settle-sec", "1"],
      w.env,
      { runOrca, sleep: async () => {} },
    );

    assert.equal(res.code, 0);
    assert.equal(res.lines[0].terminal, "term_missing");
    assert.equal(res.lines[0].result, "already-gone");
    assert.equal(res.lines[1].terminal, "term_stale");
    assert.equal(res.lines[1].result, "closed");
    assert.equal(res.summary.closed, 2);
  });

  test("CAPABILITY_RETIRED and ENOENT fail fast in 1 attempt without 45s retry loop", async () => {
    assert.match("CAPABILITY_RETIRED", NON_RETRYABLE);

    let closeAttempts = 0;
    const retiredTransport = createOrcaCloseTransport({
      runOrca: (args) => {
        if (args[1] === "close") {
          closeAttempts += 1;
          return {
            code: 1,
            stdout: JSON.stringify({ ok: false, error: { code: "CAPABILITY_RETIRED", message: "terminal.close retired" } }),
            stderr: "",
          };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { terminals: [{ handle: "term_ret" }] } }), stderr: "" };
      },
    });
    const retiredRes = await closeWorkers(
      ["term_ret"],
      {
        registry: () => ({ schema: 1, leaders: ["terminal-1"], workers: { term_ret: { leaderId: "terminal-1" } } }),
        closeCall: (id) => retiredTransport.closeCall(id),
        isOpen: async (id) => (await retiredTransport.listOpenIds()).has(id),
        now: Date.now,
        sleep: async () => {},
      },
      { leader: "terminal-1", retries: 3, settleMs: 15_000 },
    );
    assert.equal(closeAttempts, 1, "CAPABILITY_RETIRED must stop on attempt 1");
    assert.equal(retiredRes.code, 1);
    assert.equal(retiredRes.results[0].result, "still-open");
    assert.equal(retiredRes.results[0].attempts, 1);
    assert.equal(retiredRes.results[0].error.code, "CAPABILITY_RETIRED");

    const w = makeWorld("enoent", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: { term_x: { leaderId: "terminal-1", assignedAt: 1000 } },
    });
    let enoentCalls = 0;
    const enoentRes = await runMainCaptured(
      ["term_x", "--retries", "3", "--settle-sec", "1", "--config-dir", w.configDir, "--runs-dir", w.runsDir, "--jobs-root", w.jobsRoot, "--events-file", w.eventsFile],
      w.env,
      {
        runOrca: () => {
          enoentCalls += 1;
          return { code: 1, stdout: "", stderr: "", error: Object.assign(new Error("spawn orca ENOENT"), { code: "ENOENT" }) };
        },
        sleep: async () => {},
      },
    );
    assert.equal(enoentRes.code, 1);
    assert.equal(enoentRes.lines[0].result, "still-open");
    assert.equal(enoentRes.lines[0].attempts, 1);
    assert.equal(enoentRes.lines[0].error.code, "REFUSED_ORCA_UNAVAILABLE");
    assert.equal(enoentCalls, 2); // 1 closeCall + 1 isOpen list check
  });

  test("retries transient non-zero failure up to --retries and recovers when terminal disappears", async () => {
    const w = makeWorld("retry-recover", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: { term_flaky: { leaderId: "terminal-1", assignedAt: 1000 } },
    });
    let closeTry = 0;
    let clock = 0;
    const res = await runMainCaptured(
      ["term_flaky", "--retries", "3", "--settle-sec", "1", "--config-dir", w.configDir, "--runs-dir", w.runsDir, "--jobs-root", w.jobsRoot, "--events-file", w.eventsFile],
      w.env,
      {
        now: () => (clock += 600),
        sleep: async () => {},
        runOrca: (args) => {
          if (args[1] === "close") {
            closeTry += 1;
            if (closeTry < 2) {
              return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "EXECUTION_UNCERTAIN", message: "timeout" } }), stderr: "" };
            }
            w.writeRegistry({ schema: 1, leaders: ["terminal-1"], workers: {} });
            return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
          }
          const open = closeTry < 2 ? [{ handle: "term_flaky" }] : [];
          return { code: 0, stdout: JSON.stringify({ ok: true, result: { terminals: open } }), stderr: "" };
        },
      },
    );
    assert.equal(res.code, 0);
    assert.equal(closeTry, 2);
    assert.equal(res.lines[0].result, "closed");
    assert.equal(res.lines[0].attempts, 2);
  });

  test("refuses leader own terminal and foreign leader worker with exit 4 and 0 close calls", async () => {
    const w = makeWorld("refused", {
      schema: 1,
      leaders: ["terminal-1", "terminal-2"],
      workers: {
        term_foreign: { leaderId: "terminal-2", assignedAt: 1000 },
      },
    });
    let orcaCalled = 0;
    const res = await runMainCaptured(
      ["terminal-1", "term_foreign", "--config-dir", w.configDir, "--runs-dir", w.runsDir, "--jobs-root", w.jobsRoot, "--events-file", w.eventsFile],
      w.env,
      {
        runOrca: () => {
          orcaCalled += 1;
          return { code: 0, stdout: JSON.stringify({ ok: true, result: { terminals: [] } }), stderr: "" };
        },
      },
    );
    assert.equal(res.code, 4);
    assert.equal(orcaCalled, 0);
    assert.equal(res.lines[0].result, "refused");
    assert.equal(res.lines[1].result, "refused");
    assert.deepEqual(parseOrcaTerminalIds({ result: { terminals: [{ handle: "a" }, { id: "b" }, { terminal: "c" }] } }), new Set(["a", "b", "c"]));
  });

  test("treats successful `orca terminal list` as authoritative even if stale registry entry stays, and falls back to registry when list fails", async () => {
    const wStale = makeWorld("stale-reg", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: {
        term_stale_reg: { leaderId: "terminal-1", assignedAt: 1000 },
      },
    });
    const staleRes = await runMainCaptured(
      ["term_stale_reg", "--settle-sec", "1", "--config-dir", wStale.configDir, "--runs-dir", wStale.runsDir, "--jobs-root", wStale.jobsRoot, "--events-file", wStale.eventsFile],
      wStale.env,
      {
        sleep: async () => {},
        runOrca: (args) => {
          if (args[1] === "close") return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
          // Intentionally keep leader-terminals.json unchanged; Orca says terminal is gone.
          return { code: 0, stdout: JSON.stringify({ ok: true, result: { terminals: [] } }), stderr: "" };
        },
      },
    );
    assert.equal(staleRes.code, 0);
    assert.equal(staleRes.lines[0].result, "closed");

    const wFallback = makeWorld("list-fail-fallback", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: {
        term_list_fail: { leaderId: "terminal-1", assignedAt: 1000 },
      },
    });
    let clock = 0;
    const fallbackRes = await runMainCaptured(
      ["term_list_fail", "--retries", "1", "--settle-sec", "1", "--config-dir", wFallback.configDir, "--runs-dir", wFallback.runsDir, "--jobs-root", wFallback.jobsRoot, "--events-file", wFallback.eventsFile],
      wFallback.env,
      {
        now: () => (clock += 600),
        sleep: async () => {},
        runOrca: (args) => {
          if (args[1] === "close") return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
          return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "ORCA_LIST_FAILED", message: "daemon unreachable" } }), stderr: "" };
        },
      },
    );
    assert.equal(fallbackRes.code, 1);
    assert.equal(fallbackRes.lines[0].result, "still-open");
  });

  test("dispatch failing stop_unknown, CAPABILITY_RETIRED, or worker-show error while live returns still-open (never false-closed)", async () => {
    const wUnknown = makeWorld("dispatch-stop-unknown", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: { ctx_live_unknown: { leaderId: "terminal-1", assignedAt: 1000 } },
    });
    let clockA = 0;
    const unknownRes = await runMainCaptured(
      ["ctx_live_unknown", "--retries", "1", "--settle-sec", "1", "--config-dir", wUnknown.configDir, "--runs-dir", wUnknown.runsDir, "--jobs-root", wUnknown.jobsRoot, "--events-file", wUnknown.eventsFile],
      wUnknown.env,
      {
        now: () => (clockA += 600),
        sleep: async () => {},
        runOrca: (args) => {
          if (args[1] === "worker-stop") {
            return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "stop_unknown", message: "unknown stop failure" } }), stderr: "" };
          }
          if (args[1] === "worker-show") {
            return {
              code: 0,
              stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_live_unknown", liveness: "live", terminalState: "active", state: "working" } }),
              stderr: "",
            };
          }
          throw new Error(`unexpected orca args: ${args.join(" ")}`);
        },
      },
    );
    assert.equal(unknownRes.code, 1);
    assert.equal(unknownRes.lines[0].result, "still-open");
    assert.equal(unknownRes.lines[0].error.code, "stop_unknown");

    const wRetired = makeWorld("dispatch-cap-retired", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: { ctx_live_retired: { leaderId: "terminal-1", assignedAt: 1000 } },
    });
    let stopCalls = 0;
    const retiredRes = await runMainCaptured(
      ["ctx_live_retired", "--retries", "3", "--settle-sec", "1", "--config-dir", wRetired.configDir, "--runs-dir", wRetired.runsDir, "--jobs-root", wRetired.jobsRoot, "--events-file", wRetired.eventsFile],
      wRetired.env,
      {
        sleep: async () => {},
        runOrca: (args) => {
          if (args[1] === "worker-stop") {
            stopCalls += 1;
            return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "CAPABILITY_RETIRED", message: "retired" } }), stderr: "" };
          }
          if (args[1] === "worker-show") {
            return {
              code: 0,
              stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_live_retired", liveness: "live", terminalState: "active" } }),
              stderr: "",
            };
          }
          throw new Error(`unexpected orca args: ${args.join(" ")}`);
        },
      },
    );
    assert.equal(stopCalls, 1);
    assert.equal(retiredRes.code, 1);
    assert.equal(retiredRes.lines[0].result, "still-open");
    assert.equal(retiredRes.lines[0].attempts, 1);
    assert.equal(retiredRes.lines[0].error.code, "CAPABILITY_RETIRED");

    const wShowErr = makeWorld("dispatch-show-error", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: { ctx_show_err: { leaderId: "terminal-1", assignedAt: 1000 } },
    });
    let clockB = 0;
    const showErrRes = await runMainCaptured(
      ["ctx_show_err", "--retries", "1", "--settle-sec", "1", "--config-dir", wShowErr.configDir, "--runs-dir", wShowErr.runsDir, "--jobs-root", wShowErr.jobsRoot, "--events-file", wShowErr.eventsFile],
      wShowErr.env,
      {
        now: () => (clockB += 600),
        sleep: async () => {},
        runOrca: (args) => {
          if (args[1] === "worker-stop") return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
          if (args[1] === "worker-show") {
            return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "ORCA_DAEMON_UNREACHABLE", message: "daemon down" } }), stderr: "" };
          }
          throw new Error(`unexpected orca args: ${args.join(" ")}`);
        },
      },
    );
    assert.equal(showErrRes.code, 1);
    assert.equal(showErrRes.lines[0].result, "still-open");

    const enoentTransport = createOrcaCloseTransport({
      runOrca: () => ({ code: 1, stdout: "", stderr: "", error: Object.assign(new Error("spawn orca ENOENT"), { code: "ENOENT" }) }),
    });
    assert.equal(await enoentTransport.isOpen("ctx_enoent"), true);
  });

  test("unregistered ctx_... that is live in worker-show is refused (exit 4, not already-gone); dispatch_not_found is already-gone", async () => {
    const wLive = makeWorld("unreg-live-dispatch", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: {},
    });
    const liveCalls = [];
    const liveRes = await runMainCaptured(
      ["ctx_unreg_live", "--config-dir", wLive.configDir, "--runs-dir", wLive.runsDir, "--jobs-root", wLive.jobsRoot, "--events-file", wLive.eventsFile],
      wLive.env,
      {
        runOrca: (args) => {
          liveCalls.push(args);
          if (args[0] === "orchestration" && args[1] === "worker-show") {
            return {
              code: 0,
              stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_unreg_live", liveness: "live", terminalState: "active" } }),
              stderr: "",
            };
          }
          throw new Error(`unexpected orca args: ${args.join(" ")}`);
        },
      },
    );
    assert.equal(liveRes.code, 4);
    assert.equal(liveRes.lines[0].result, "refused");
    assert.deepEqual(liveCalls, [["orchestration", "worker-show", "--dispatch", "ctx_unreg_live", "--json"]]);

    const wGone = makeWorld("unreg-gone-dispatch", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: {},
    });
    const goneRes = await runMainCaptured(
      ["ctx_unreg_missing", "ctx_unreg_released", "--config-dir", wGone.configDir, "--runs-dir", wGone.runsDir, "--jobs-root", wGone.jobsRoot, "--events-file", wGone.eventsFile],
      wGone.env,
      {
        runOrca: (args) => {
          if (args[3] === "ctx_unreg_missing") {
            return {
              code: 1,
              stdout: JSON.stringify({ ok: false, error: { code: "dispatch_not_found", message: "Worker Dispatch ctx_unreg_missing was not found." } }),
              stderr: "",
            };
          }
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_unreg_released", liveness: "exited", terminalState: "released", state: "succeeded" } }),
            stderr: "",
          };
        },
      },
    );
    assert.equal(goneRes.code, 0);
    assert.equal(goneRes.lines[0].result, "already-gone");
    assert.equal(goneRes.lines[1].result, "already-gone");
  });

  test("parseArgs accepts dispatch:ctx_abc (rejects malformed colons) and main closes dispatch:ctx_abc even when terminal list is empty", async () => {
    const parsed = parseArgs(["dispatch:ctx_abc", "--leader", "terminal-1"], { ANTIFAN_TERMINAL_SESSION_ID: "terminal-1" });
    assert.deepEqual(parsed.ids, ["dispatch:ctx_abc"]);
    assert.throws(() => parseArgs(["dispatch:", "--leader", "terminal-1"], { ANTIFAN_TERMINAL_SESSION_ID: "terminal-1" }), /bad terminal id/);
    assert.throws(() => parseArgs(["bad:ctx_abc", "--leader", "terminal-1"], { ANTIFAN_TERMINAL_SESSION_ID: "terminal-1" }), /bad terminal id/);

    assert.equal(parseOrcaDispatchOpen({ result: { liveness: "live", terminalState: "released" } }), true);
    assert.equal(parseOrcaDispatchOpen({ result: { liveness: "unknown", terminalState: "active" } }), true);
    assert.equal(parseOrcaDispatchOpen({ result: { liveness: "exited", terminalState: "released" } }), false);
    assert.equal(parseOrcaDispatchOpen({ result: {} }), true);

    const w = makeWorld("dispatch-prefix-close", {
      schema: 1,
      leaders: ["terminal-1"],
      workers: { ctx_abc: { leaderId: "terminal-1", assignedAt: 1000 } },
    });
    const calls = [];
    const res = await runMainCaptured(
      ["dispatch:ctx_abc", "--settle-sec", "1", "--config-dir", w.configDir, "--runs-dir", w.runsDir, "--jobs-root", w.jobsRoot, "--events-file", w.eventsFile],
      w.env,
      {
        sleep: async () => {},
        runOrca: (args) => {
          calls.push(args);
          if (args[1] === "worker-stop") return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
          if (args[1] === "worker-show") {
            return {
              code: 0,
              stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_abc", liveness: "exited", terminalState: "released" } }),
              stderr: "",
            };
          }
          if (args[0] === "terminal" && args[1] === "list") {
            return { code: 0, stdout: JSON.stringify({ ok: true, result: { terminals: [] } }), stderr: "" };
          }
          throw new Error(`unexpected orca args: ${args.join(" ")}`);
        },
      },
    );
    assert.equal(res.code, 0);
    assert.equal(res.lines[0].result, "closed");
    assert.deepEqual(calls, [
      ["orchestration", "worker-stop", "--dispatch", "ctx_abc", "--json"],
      ["orchestration", "worker-show", "--dispatch", "ctx_abc", "--json"],
    ]);
  });
});
