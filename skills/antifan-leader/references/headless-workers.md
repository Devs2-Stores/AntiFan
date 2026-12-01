# Headless ACP Workers (`--headless`)

Structured ACP workers run `omp acp` or `agy acp --dangerously-skip-permissions` over stdio JSON-RPC inside a detached `node scripts/leader/acp-worker.mjs` process, instead of opening a PowerShell/ConPTY pane with xterm, WebGL, tab-streaming CSS animations, and hidden-surface `activity` IPC fanout.

- **Per-worker savings vs. TUI pane:** drops `powershell.exe` (~60-100 MB), `conhost.exe` (~5 MB), renderer `xterm` scrollback/WebGL state, and continuous `terminal-activity` parsing/repainting; leaves only the agent process (`omp` or `agy`) and its MCP servers.
- **No `terminal.create` / `terminal.write` needed:** `leader-job.mjs dispatch --headless` spawns the worker directly and records `round.headless = { runDir, pid }` on the round.

---

## 1. Dispatching a headless round

```sh
node scripts/leader/leader-job.mjs dispatch \
  --job <JOB_DIR> --headless --cli omp|agy \
  --kind work|followup --tier mechanical|standard|deep [--cwd <DIR>]
```

Rules and behavior:
- **Supported kinds:** `work` and `followup` only (`close` and `review` still use the pane path or are refused with `--headless`).
- **Supported CLIs:** `--cli omp` (default) and `--cli agy`, with the same `--tier`, `--model`, `--effort`, and `--reason` model catalog rules.
- **`--worker` is optional:** when omitted, `round.worker.terminal` defaults to `headless-r<N>`.
- **Fresh ACP session per round:** `--headless` always uses `mode = "fresh"` (`--mode followup` is refused). A `--kind followup` round starts a new ACP process with the follow-up prompt file and context.
- **Run directory:** `<jobDir>/r<N>`.
- **Env isolation:** `ANTIFAN_TERMINAL_SESSION_ID` and `ANTIFAN_TERMINAL_AFFINITY_SESSION_ID` are stripped from the spawned child environment so headless OMP workers never overwrite the Leader's own run file or load `leader-guard` as a Leader.
- **No pane `input`:** the `dispatch` JSON line omits `input` and includes `headless: { runDir, pid }` and `cli`.
- **Test/runner override:** `LEADER_ACP_WORKER_SCRIPT` overrides the default `scripts/leader/acp-worker.mjs` path.

---

## 2. Shared ACP Worker Contract (`acp-worker.mjs`)

Spawned command:

```sh
node scripts/leader/acp-worker.mjs \
  --cli omp|agy --cwd <DIR> --prompt-file <FILE> --run-dir <DIR> \
  [--model <M>] [--effort <E>] [--env K=V]...
```

Agent launch commands:
- `omp` -> `omp acp`
- `agy` -> `agy acp --dangerously-skip-permissions`

Files under `<run-dir>` (`<jobDir>/r<N>`):
- `acp-worker.json` (atomically written on state transitions and at most once per 5 s on updates):
  ```json
  {
    "pid": 12345,
    "agentPid": 12346,
    "cli": "omp",
    "state": "starting | running | done | failed | stopped",
    "startedAt": 1796000000000,
    "updatedAt": 1796000005000,
    "endedAt": 1796000060000,
    "stopReason": "end_turn",
    "sessionId": "sess-1",
    "error": null
  }
  ```
- `transcript.jsonl`: one JSON line `{ "at": <epochMs|ISO>, "update": <ACP session/update> }` per update.
- `stop`: written by Leader stop/close; `acp-worker.mjs` sends ACP `session/cancel`, kills the agent process tree, and sets `state: "stopped"`.
- `acp-worker.stderr.log`: appended stderr from the detached `acp-worker.mjs` process.

---

## 3. Monitoring, Status & Liveness

All Leader status and wait tools read `<runDir>/acp-worker.json` (and `<runDir>/transcript.jsonl` + `<reportPath>`):

| `acp-worker.json` state | Condition | Verdict across `status` / `next` / `wait` / `wait-workers` |
|---|---|---|
| Missing (`ENOENT`) | Process alive & within `START_GRACE_MS` (3 min) | `starting` (pending / working) |
| Missing (`ENOENT`) | Process dead or past `START_GRACE_MS` | `worker_dead` (`dead: true`) |
| `starting` or `running` | PID alive & activity within `--stale-min` (default 90 min) | `working` (pending; `LJ wait` emits `stalled` exit 9 past `--stall-min`) |
| `starting` or `running` | PID gone or silent past `--stale-min` | `worker_dead` (`dead: true`) |
| `done` | Report file missing or older than `dispatchedAt` | `worker_dead` (`dead: true`) — finished without writing its report |
| `done` | Report file exists with `mtimeMs >= dispatchedAt` (or no report required in standalone `wait-workers`) | `settled` (`dead: false`) |
| `failed` | Any | `worker_dead` (`dead: true`, carries `error` / `stopReason`) |
| `stopped` | Any | `stopped` in `worker-status.mjs` (`dead: false, alive: false`), `worker_dead` if a dispatched round was stopped externally before settling |

Commands:
- **Job status / board / wait:**
  - `node scripts/leader/leader-job.mjs status --job <DIR>`
  - `node scripts/leader/leader-job.mjs next --job <DIR>`
  - `node scripts/leader/leader-job.mjs needs-me`
  - `node scripts/leader/leader-job.mjs wait --job <DIR>` (also checks early `STATUS: NEEDS_INPUT` in line 1 of the report)
  - `node scripts/leader/leader-job.mjs wait-any`
- **Single-worker status (read-only):**
  - `node scripts/leader/worker-status.mjs --run-dir <RUN_DIR> [--report <FILE>] [--tools 5]`
  - `node scripts/leader/worker-status.mjs --job <JOB_DIR> [--round N] [--tools 5]`
- **Multi-worker waiter (outside ledger):**
  - `node scripts/leader/wait-workers.mjs --headless <RUN_DIR>[,<writtenAtMs>[,<reportPath>]] ... [--all] [--timeout-min N] [--stale-min N]`

---

## 4. Stopping, Closing & Follow-ups

- **Stop one or more headless workers directly:**
  - `node scripts/leader/close-worker.mjs --headless <RUN_DIR> [--settle-sec 15]`
  - `node scripts/leader/close-worker.mjs --job <JOB_DIR> [--round N] [--settle-sec 15]`
  - Writes `<runDir>/stop` and polls `acp-worker.json` until `state === "stopped"` (or the process exits). Does not require `ANTIFAN_TERMINAL_SESSION_ID` or the AntiFan MCP proxy when no pane terminal IDs are passed.
- **Closing a job (`LJ close`):**
  - `leader-job.mjs close --job <DIR>` automatically stops any active headless rounds (writing `<runDir>/stop` and waiting up to `--settle-ms`, default 5000 ms) before closing the job.
  - `--keep-workers` skips stopping active workers and sets `job.workersKept = true`.
- **`NEEDS_INPUT` / follow-ups:**
  - `leader-job.mjs answer` refuses headless rounds (exit 4) because ACP headless workers are one-shot per round and have no interactive pane. Dispatch `--headless --kind followup` with the answer in the follow-up prompt instead.
