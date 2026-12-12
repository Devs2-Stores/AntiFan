# Mid-round worker question channel (`ask-leader.mjs`)

Worker-side CLI for asking the Leader a question mid-round without ending the turn (`STATUS: NEEDS_INPUT` remains the fallback for blockers, guard mismatches, hook refusals, or timeouts).

## CLI Usage

```sh
node E:/Work/apps/AntiFan/scripts/leader/ask-leader.mjs --job DIR --text "..." [--option A --option B] [--timeout-min N] [--round N] [--worker TERMINAL] [--poll-ms N]
```

- `--job DIR`: job directory path (absolute or relative) or folder name under `LEADER_JOBS_ROOT` containing `job.json`. Never modifies `job.json`.
- `--text TEXT`: required non-empty question string.
- `--option VALUE`: optional, repeatable; collected into `options` on the question file.
- `--timeout-min N`: optional finite number `> 0`. When omitted, waits without a clock deadline until answered.
- `--poll-ms N`: fallback check interval in ms (defaults to `FALLBACK_TICK_MS` from `E:/Work/apps/AntiFan/scripts/leader/event-wait.mjs`, 2000 ms) alongside `fs.watch`.
- `--round N` / `--worker TERMINAL`: optional overrides for `round` / `worker` metadata.
- `-h, --help`: print usage and exit `0`.

## Exit Codes

- `0`: Answer file detected and valid; prints the answer JSON as a single line on stdout.
- `2`: Usage error, missing/invalid flags, or unreadable/invalid `job.json`.
- `3`: Timed out after `--timeout-min` elapsed (`{ id, timeout: true, timeoutMin, questionPath }` printed as one JSON line on stdout; diagnostic on stderr).

## File Contract & Concurrency

- Question file: `<job>/questions/q-<n>.json`
  `{ "id": "q-<n>", "round": <number|null>, "worker": <string|null>, "text": "...", "options"?: ["..."], "askedAt": <epochMs> }`
- Answer file: `<job>/questions/q-<n>.answer.json`
  `{ "id": "q-<n>", "text": "...", "choice"?: "...", "answeredBy": "leader" | "owner", "answeredAt": <epochMs> }`
- Sequence numbers `n` start at `1` and increase monotonically across existing `q-*.json` / `q-*.answer.json` files. Concurrent callers claim `<job>/questions/.q-<n>.lock` with `O_CREAT | O_EXCL` (`"wx"`) before writing via temp-file + atomic `renameSync`.
- Context inference resolves `worker` from `--worker`, `ANTIFAN_TERMINAL_SESSION_ID`, or the matched round in `job.json`, and prefers open rounds belonging to that worker (`!settledAt && !deadAt`).
- Answer polling checks `readAnswer` before awaiting `nextRunChange(questionsDir, { fallbackMs })`, ignores transient `ENOENT`/`EBUSY`/`EPERM`/`EACCES`, truncated JSON (`SyntaxError`), or mismatched `id` until a valid matching answer is present.

## Worker Header Snippet

Worker prompt guidance lives in `E:/Work/apps/AntiFan/scripts/leader/templates/ask-leader.md` (using `{{JOB_DIR}}` and `{{REPORT_PATH}}`) for the coordinator to embed into worker headers during integration.
