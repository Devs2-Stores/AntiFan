import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildAgentCommand,
  DEFAULT_UPDATE_THROTTLE_MS,
  parseArgs,
  pickAllowOption,
  runAcpWorker,
} from "../../scripts/leader/acp-worker.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKER_CLI = path.join(REPO, "scripts", "leader", "acp-worker.mjs");
const FAKE_AGENT = path.join(REPO, "test", "unit", "leader-acp-fake-agent.mjs");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "leader-acp-worker-"));

const trackedPids = new Set();

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function waitUntil(fn, timeoutMs = 10_000, pollMs = 30) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await fn();
    if (val) return val;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

async function waitForDead(pid, timeoutMs = 3_000) {
  return waitUntil(() => !pidAlive(pid), timeoutMs, 25);
}

let caseIdx = 0;
function makeCaseDir(name) {
  const dir = path.join(TEMP, `${++caseIdx}-${name}`);
  const cwd = path.join(dir, "cwd");
  const runDir = path.join(dir, "run");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  return { dir, cwd, runDir };
}

function fakeAgentEnv({ scenario, cliFlavor = "omp", traceFile, grandchildPidFile, burstCount, postBurstDelayMs, extraEnv = {} }) {
  const args = [FAKE_AGENT, "--scenario", scenario, "--cli-flavor", cliFlavor];
  if (traceFile) args.push("--trace-file", traceFile);
  if (grandchildPidFile) args.push("--grandchild-pid-file", grandchildPidFile);
  if (burstCount !== undefined) args.push("--burst-count", String(burstCount));
  if (postBurstDelayMs !== undefined) args.push("--post-burst-delay-ms", String(postBurstDelayMs));
  return {
    ...process.env,
    ACP_WORKER_AGENT_CMD: process.execPath,
    ACP_WORKER_AGENT_ARGS: JSON.stringify(args),
    ...extraEnv,
  };
}

function spawnWorkerCli(cliArgs, env) {
  const child = spawn(process.execPath, [WORKER_CLI, ...cliArgs], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (child.pid) trackedPids.add(child.pid);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    stdout += d;
  });
  child.stderr.on("data", (d) => {
    stderr += d;
  });
  const done = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
  return { child, done };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readJsonLines(file) {
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

after(() => {
  for (const pid of trackedPids) {
    if (pidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
  fs.rmSync(TEMP, { recursive: true, force: true });
});

describe("acp-worker unit helpers", () => {
  test("buildAgentCommand places omp flags before `acp` and emits expected agy command", () => {
    const ompBare = buildAgentCommand({ cli: "omp", model: null, effort: null }, {});
    assert.deepEqual(ompBare, { command: "omp", args: ["--auto-approve", "acp"] });

    const ompWithOpts = buildAgentCommand({ cli: "omp", model: "devin/swe-2-1", effort: "medium" }, {});
    assert.deepEqual(ompWithOpts, {
      command: "omp",
      args: ["--auto-approve", "--model", "devin/swe-2-1", "--thinking", "medium", "acp"],
    });
    assert.equal(ompWithOpts.args.at(-1), "acp");

    const agyCmd = buildAgentCommand({ cli: "agy", model: "gemini-4-carbon-high", effort: "low" }, {});
    assert.deepEqual(agyCmd, { command: "agy", args: ["acp", "--dangerously-skip-permissions"] });
  });

  test("parseArgs validates required flags, repeatable --env, and --stop mode", () => {
    const parsed = parseArgs([
      "--cli",
      "omp",
      "--cwd",
      ".",
      "--prompt-file",
      "p.md",
      "--run-dir",
      "run",
      "--model=m1",
      "--effort",
      "high",
      "--env",
      "A=1",
      "--env=B=x=y",
    ]);
    assert.equal(parsed.mode, "run");
    assert.equal(parsed.cli, "omp");
    assert.equal(parsed.model, "m1");
    assert.equal(parsed.effort, "high");
    assert.deepEqual(parsed.envEntries, [
      ["A", "1"],
      ["B", "x=y"],
    ]);

    const stopParsed = parseArgs(["--stop", "--run-dir", "run", "--wait-ms", "2500"]);
    assert.equal(stopParsed.mode, "stop");
    assert.equal(stopParsed.waitMs, 2500);
    assert.equal(path.basename(stopParsed.stopFile), "stop");

    assert.throws(() => parseArgs(["--cli", "codex", "--cwd", ".", "--prompt-file", "p", "--run-dir", "r"]), /Unsupported --cli/);
    assert.throws(() => parseArgs(["--cli", "omp", "--cwd", ".", "--prompt-file", "p", "--run-dir", "r", "--env", "NO_EQ"]), /expected K=V/);
    assert.throws(() => parseArgs(["--cli", "omp", "--cwd", "."]), /Missing required/);

    const badCli = spawnSync(process.execPath, [WORKER_CLI, "--cli", "invalid"], { encoding: "utf8" });
    assert.equal(badCli.status, 2);
    assert.match(badCli.stderr, /Unsupported --cli/);
  });

  test("pickAllowOption prefers allow_once, then allow_always, and returns null when none allow", () => {
    assert.equal(
      pickAllowOption([
        { optionId: "r", kind: "reject_once", name: "Deny" },
        { optionId: "aa", kind: "allow_always", name: "Always" },
        { optionId: "ao", kind: "allow_once", name: "Once" },
      ])?.optionId,
      "ao",
    );
    assert.equal(
      pickAllowOption([
        { optionId: "r", kind: "reject_once", name: "Deny" },
        { optionId: "aa", kind: "allow_always", name: "Always" },
      ])?.optionId,
      "aa",
    );
    assert.equal(
      pickAllowOption([
        { optionId: "r1", kind: "reject_once", name: "Deny" },
        { optionId: "r2", kind: "reject_always", name: "Never" },
      ]),
      null,
    );
  });
});

describe("acp-worker protocol lifecycle with fake ACP agent", () => {
  test("full happy path: initialize -> session/new -> prompt -> updates -> request_permission(allow) -> end_turn", async () => {
    const { dir, cwd, runDir } = makeCaseDir("happy");
    const promptFile = path.join(dir, "prompt.md");
    const traceFile = path.join(dir, "trace.jsonl");
    fs.writeFileSync(promptFile, "\uFEFFreply with the word ok", "utf8");

    const env = fakeAgentEnv({ scenario: "happy", cliFlavor: "omp", traceFile });
    const { done } = spawnWorkerCli(
      [
        "--cli",
        "omp",
        "--cwd",
        cwd,
        "--prompt-file",
        promptFile,
        "--run-dir",
        runDir,
        "--env",
        "TEST_ALPHA=1",
        "--env",
        "TEST_COMPLEX=foo=bar",
      ],
      env,
    );

    const res = await done;
    assert.equal(res.code, 0, res.stderr);

    const statePath = path.join(runDir, "acp-worker.json");
    const transcriptPath = path.join(runDir, "transcript.jsonl");
    const state = readJson(statePath);

    assert.equal(typeof state.pid, "number");
    assert.equal(typeof state.agentPid, "number");
    assert.equal(state.cli, "omp");
    assert.equal(state.state, "done");
    assert.equal(typeof state.startedAt, "number");
    assert.equal(typeof state.updatedAt, "number");
    assert.equal(typeof state.endedAt, "number");
    assert.ok(state.updatedAt >= state.startedAt);
    assert.ok(state.endedAt >= state.startedAt);
    assert.equal(state.stopReason, "end_turn");
    assert.equal(state.sessionId, "sess-fake-001");
    assert.equal("error" in state, false);

    const leftovers = fs.readdirSync(runDir).filter((n) => n.includes(".tmp-"));
    assert.deepEqual(leftovers, []);

    const transcript = readJsonLines(transcriptPath);
    assert.equal(transcript.length, 3);
    assert.equal(transcript[0].update.sessionUpdate, "agent_thought_chunk");
    assert.equal(transcript[1].update.sessionUpdate, "tool_call");
    assert.equal(transcript[2].update.sessionUpdate, "agent_message_chunk");
    assert.equal(transcript[2].update.content.text, "ok");
    for (const line of transcript) {
      assert.equal(typeof line.at, "number");
    }

    const trace = readJsonLines(traceFile);
    const meta = trace.find((t) => t.dir === "meta");
    assert.equal(meta.testEnv.TEST_ALPHA, "1");
    assert.equal(meta.testEnv.TEST_COMPLEX, "foo=bar");

    const rxMsgs = trace.filter((t) => t.dir === "rx").map((t) => t.msg);
    const methods = rxMsgs.filter((m) => typeof m.method === "string").map((m) => m.method);
    assert.deepEqual(methods, ["initialize", "session/new", "session/prompt"]);

    const newReq = rxMsgs.find((m) => m.method === "session/new");
    assert.deepEqual(newReq.params, { cwd, mcpServers: [] });

    const promptReq = rxMsgs.find((m) => m.method === "session/prompt");
    assert.deepEqual(promptReq.params, {
      sessionId: "sess-fake-001",
      prompt: [{ type: "text", text: "reply with the word ok" }],
    });

    const permReply = rxMsgs.find((m) => typeof m.id === "number" && !m.method);
    assert.deepEqual(permReply.result, { outcome: { outcome: "selected", optionId: "allow-once" } });

    await waitForDead(state.agentPid);
  });

  test("permission edge cases: falls back to allow_always and cancels when no allow option exists", async () => {
    const c1 = makeCaseDir("perm-always");
    const p1 = path.join(c1.dir, "prompt.md");
    const t1 = path.join(c1.dir, "trace.jsonl");
    fs.writeFileSync(p1, "go", "utf8");
    const r1 = await spawnWorkerCli(
      ["--cli", "omp", "--cwd", c1.cwd, "--prompt-file", p1, "--run-dir", c1.runDir],
      fakeAgentEnv({ scenario: "permission-always", traceFile: t1 }),
    ).done;
    assert.equal(r1.code, 0, r1.stderr);
    const s1 = readJson(path.join(c1.runDir, "acp-worker.json"));
    assert.equal(s1.state, "done");
    assert.equal(s1.stopReason, "end_turn");
    const reply1 = readJsonLines(t1).find((e) => e.dir === "rx" && !e.msg.method);
    assert.deepEqual(reply1.msg.result, { outcome: { outcome: "selected", optionId: "allow-always" } });

    const c2 = makeCaseDir("perm-none");
    const p2 = path.join(c2.dir, "prompt.md");
    const t2 = path.join(c2.dir, "trace.jsonl");
    fs.writeFileSync(p2, "go", "utf8");
    const r2 = await spawnWorkerCli(
      ["--cli", "omp", "--cwd", c2.cwd, "--prompt-file", p2, "--run-dir", c2.runDir],
      fakeAgentEnv({ scenario: "permission-none", traceFile: t2 }),
    ).done;
    assert.equal(r2.code, 0, r2.stderr);
    const s2 = readJson(path.join(c2.runDir, "acp-worker.json"));
    assert.equal(s2.state, "done");
    assert.equal(s2.stopReason, "cancelled");
    const reply2 = readJsonLines(t2).find((e) => e.dir === "rx" && !e.msg.method);
    assert.deepEqual(reply2.msg.result, { outcome: { outcome: "cancelled" } });
  });

  test("applies model and effort per CLI semantics (agy set_model->thought_level; omp configOptions only)", async () => {
    const agyCase = makeCaseDir("agy-opts");
    const agyPrompt = path.join(agyCase.dir, "prompt.md");
    const agyTrace = path.join(agyCase.dir, "trace.jsonl");
    fs.writeFileSync(agyPrompt, "hello", "utf8");
    const agyRes = await spawnWorkerCli(
      ["--cli", "agy", "--cwd", agyCase.cwd, "--prompt-file", agyPrompt, "--run-dir", agyCase.runDir, "--model", "gemini-4-carbon-high", "--effort", "medium"],
      fakeAgentEnv({ scenario: "happy", cliFlavor: "agy", traceFile: agyTrace }),
    ).done;
    assert.equal(agyRes.code, 0, agyRes.stderr);

    const agyTraceLines = readJsonLines(agyTrace);
    const agyMeta = agyTraceLines.find((t) => t.dir === "meta");
    assert.equal(agyMeta.testEnv.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
    const agyMethods = agyTraceLines.filter((t) => t.dir === "rx" && t.msg.method).map((t) => t.msg.method);
    assert.deepEqual(agyMethods, ["initialize", "session/new", "session/set_model", "session/set_config_option", "session/prompt"]);
    const agyEffortCall = agyTraceLines.find((t) => t.dir === "rx" && t.msg.method === "session/set_config_option");
    assert.deepEqual(agyEffortCall.msg.params, { sessionId: "sess-fake-001", configId: "thought_level", value: "medium" });

    const ompCase = makeCaseDir("omp-opts");
    const ompPrompt = path.join(ompCase.dir, "prompt.md");
    const ompTrace = path.join(ompCase.dir, "trace.jsonl");
    fs.writeFileSync(ompPrompt, "hello", "utf8");
    const ompRes = await spawnWorkerCli(
      ["--cli", "omp", "--cwd", ompCase.cwd, "--prompt-file", ompPrompt, "--run-dir", ompCase.runDir, "--model", "devin/swe-2-1", "--effort", "medium"],
      fakeAgentEnv({ scenario: "happy", cliFlavor: "omp", traceFile: ompTrace }),
    ).done;
    assert.equal(ompRes.code, 0, ompRes.stderr);

    const ompMethods = readJsonLines(ompTrace)
      .filter((t) => t.dir === "rx" && t.msg.method)
      .map((t) => t.msg.method);
    assert.equal(ompMethods.includes("session/set_model"), false);
    assert.deepEqual(ompMethods, ["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt"]);
  });

  test("throttles acp-worker.json writes on burst session/update while keeping every transcript line", async () => {
    assert.equal(DEFAULT_UPDATE_THROTTLE_MS, 5_000);
    const { dir, cwd, runDir } = makeCaseDir("throttle");
    const promptFile = path.join(dir, "prompt.md");
    fs.writeFileSync(promptFile, "burst", "utf8");

    const writes = [];
    const res = await runAcpWorker({
      cli: "omp",
      cwd,
      promptFile,
      runDir,
      updateThrottleMs: 300,
      agentCommand: {
        command: process.execPath,
        args: [FAKE_AGENT, "--scenario", "burst", "--burst-count", "20", "--post-burst-delay-ms", "400"],
      },
      onStateWrite: (snap) => writes.push(snap),
    });

    assert.equal(res.state, "done");
    const transcript = readJsonLines(path.join(runDir, "transcript.jsonl"));
    assert.equal(transcript.length, 20);

    const runningWrites = writes.filter((w) => w.state === "running");
    assert.ok(runningWrites.length <= 2, `expected <= 2 running writes, got ${runningWrites.length}`);
    if (runningWrites.length === 2) {
      assert.ok(runningWrites[1].updatedAt - runningWrites[0].updatedAt >= 250);
    }
    assert.equal(writes.at(-1).state, "done");
  });

  test("stop file triggers session/cancel, kills agent process tree (including grandchild), and writes state stopped", async () => {
    const { dir, cwd, runDir } = makeCaseDir("stop-file");
    const promptFile = path.join(dir, "prompt.md");
    const traceFile = path.join(dir, "trace.jsonl");
    const grandchildPidFile = path.join(dir, "grandchild.pid");
    fs.writeFileSync(promptFile, "hang", "utf8");

    const env = fakeAgentEnv({ scenario: "hang-cancel", traceFile, grandchildPidFile });
    const { done } = spawnWorkerCli(["--cli", "omp", "--cwd", cwd, "--prompt-file", promptFile, "--run-dir", runDir], env);

    const statePath = path.join(runDir, "acp-worker.json");
    const running = await waitUntil(() => {
      try {
        const s = readJson(statePath);
        return s.state === "running" && fs.existsSync(grandchildPidFile) ? s : null;
      } catch {
        return null;
      }
    });

    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
    trackedPids.add(running.agentPid);
    trackedPids.add(grandchildPid);
    assert.equal(pidAlive(grandchildPid), true);

    fs.writeFileSync(path.join(runDir, "stop"), "stop now\n", "utf8");

    const res = await done;
    assert.equal(res.code, 0, res.stderr);

    const finalState = readJson(statePath);
    assert.equal(finalState.state, "stopped");
    assert.equal(finalState.stopReason, "cancelled");
    assert.equal(typeof finalState.endedAt, "number");

    const cancelMsg = readJsonLines(traceFile).find((e) => e.dir === "rx" && e.msg.method === "session/cancel");
    assert.ok(cancelMsg, "expected session/cancel sent to agent");
    assert.equal(cancelMsg.msg.params.sessionId, "sess-fake-001");

    await waitForDead(running.agentPid);
    await waitForDead(grandchildPid);
  });

  test("CLI `--stop --run-dir` writes stop file, waits for worker to reach stopped, and cleans process tree", async () => {
    const { dir, cwd, runDir } = makeCaseDir("stop-cli");
    const promptFile = path.join(dir, "prompt.md");
    const traceFile = path.join(dir, "trace.jsonl");
    const grandchildPidFile = path.join(dir, "grandchild.pid");
    fs.writeFileSync(promptFile, "hang", "utf8");

    const env = fakeAgentEnv({ scenario: "hang-cancel", traceFile, grandchildPidFile });
    const { done } = spawnWorkerCli(["--cli", "omp", "--cwd", cwd, "--prompt-file", promptFile, "--run-dir", runDir], env);

    const statePath = path.join(runDir, "acp-worker.json");
    const running = await waitUntil(() => {
      try {
        const s = readJson(statePath);
        return s.state === "running" && fs.existsSync(grandchildPidFile) ? s : null;
      } catch {
        return null;
      }
    });
    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
    trackedPids.add(running.agentPid);
    trackedPids.add(grandchildPid);

    const stopCmd = await spawnWorkerCli(["--stop", "--run-dir", runDir, "--wait-ms", "8000"], process.env).done;
    assert.equal(stopCmd.code, 0, stopCmd.stderr);
    const stopOut = JSON.parse(stopCmd.stdout.trim());
    assert.equal(stopOut.settled, true);
    assert.equal(stopOut.state, "stopped");

    const workerRes = await done;
    assert.equal(workerRes.code, 0, workerRes.stderr);

    const finalState = readJson(statePath);
    assert.equal(finalState.state, "stopped");
    assert.equal(finalState.stopReason, "cancelled");

    const cancelMsg = readJsonLines(traceFile).find((e) => e.dir === "rx" && e.msg.method === "session/cancel");
    assert.ok(cancelMsg);

    await waitForDead(running.agentPid);
    await waitForDead(grandchildPid);
  });

  test("SIGTERM triggers session/cancel, kills agent tree, and records state stopped", async () => {
    const { dir, cwd, runDir } = makeCaseDir("sigterm");
    const promptFile = path.join(dir, "prompt.md");
    const traceFile = path.join(dir, "trace.jsonl");
    const grandchildPidFile = path.join(dir, "grandchild.pid");
    fs.writeFileSync(promptFile, "hang", "utf8");

    const workerPromise = runAcpWorker({
      cli: "omp",
      cwd,
      promptFile,
      runDir,
      cancelGraceMs: 250,
      agentCommand: {
        command: process.execPath,
        args: [FAKE_AGENT, "--scenario", "hang-cancel", "--trace-file", traceFile, "--grandchild-pid-file", grandchildPidFile],
      },
    });

    const statePath = path.join(runDir, "acp-worker.json");
    const running = await waitUntil(() => {
      try {
        const s = readJson(statePath);
        return s.state === "running" && fs.existsSync(grandchildPidFile) ? s : null;
      } catch {
        return null;
      }
    });
    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
    trackedPids.add(running.agentPid);
    trackedPids.add(grandchildPid);

    process.emit("SIGTERM");

    const result = await workerPromise;
    assert.equal(result.state, "stopped");
    assert.equal(result.exitCode, 0);

    const finalState = readJson(statePath);
    assert.equal(finalState.state, "stopped");
    assert.equal(finalState.stopReason, "cancelled");
    assert.equal(typeof finalState.endedAt, "number");

    const cancelMsg = readJsonLines(traceFile).find((e) => e.dir === "rx" && e.msg.method === "session/cancel");
    assert.ok(cancelMsg);
    assert.equal(cancelMsg.msg.params.sessionId, "sess-fake-001");

    await waitForDead(running.agentPid);
    await waitForDead(grandchildPid);
  });

  test("agent dying mid-turn or returning JSON-RPC error writes state failed", async () => {
    // 1. Agent exits unexpectedly mid-turn after emitting one update
    const mid = makeCaseDir("crash-mid");
    const midPrompt = path.join(mid.dir, "prompt.md");
    fs.writeFileSync(midPrompt, "crash", "utf8");
    const midRes = await spawnWorkerCli(
      ["--cli", "omp", "--cwd", mid.cwd, "--prompt-file", midPrompt, "--run-dir", mid.runDir],
      fakeAgentEnv({ scenario: "crash-mid-turn" }),
    ).done;
    assert.equal(midRes.code, 1);

    const midState = readJson(path.join(mid.runDir, "acp-worker.json"));
    assert.equal(midState.state, "failed");
    assert.equal(typeof midState.endedAt, "number");
    assert.equal(midState.sessionId, "sess-fake-001");
    assert.match(midState.error, /137/);
    assert.match(midState.error, /fatal crash mid-turn/);

    const midTranscript = readJsonLines(path.join(mid.runDir, "transcript.jsonl"));
    assert.equal(midTranscript.length, 1);
    assert.equal(midTranscript[0].update.content.text, "partial-");

    // 2. Agent returns a JSON-RPC error on session/prompt
    const rpc = makeCaseDir("rpc-err");
    const rpcPrompt = path.join(rpc.dir, "prompt.md");
    fs.writeFileSync(rpcPrompt, "err", "utf8");
    const rpcRes = await spawnWorkerCli(
      ["--cli", "omp", "--cwd", rpc.cwd, "--prompt-file", rpcPrompt, "--run-dir", rpc.runDir],
      fakeAgentEnv({ scenario: "rpc-error" }),
    ).done;
    assert.equal(rpcRes.code, 1);

    const rpcState = readJson(path.join(rpc.runDir, "acp-worker.json"));
    assert.equal(rpcState.state, "failed");
    assert.match(rpcState.error, /Model quota exhausted/);
    await waitForDead(rpcState.agentPid);

    // 3. Agent crashes during initialize
    const init = makeCaseDir("crash-init");
    const initPrompt = path.join(init.dir, "prompt.md");
    fs.writeFileSync(initPrompt, "init", "utf8");
    const initRes = await spawnWorkerCli(
      ["--cli", "omp", "--cwd", init.cwd, "--prompt-file", initPrompt, "--run-dir", init.runDir],
      fakeAgentEnv({ scenario: "crash-init" }),
    ).done;
    assert.equal(initRes.code, 1);

    const initState = readJson(path.join(init.runDir, "acp-worker.json"));
    assert.equal(initState.state, "failed");
    assert.match(initState.error, /42/);
    assert.match(initState.error, /init failed boom/);
  });
});
