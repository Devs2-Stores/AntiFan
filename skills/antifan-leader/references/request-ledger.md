# Idempotent mutating commands (`--request-id` and `request-show`)

Reference for `leader-job.mjs` (`LJ`) and `E:/Work/apps/AntiFan/scripts/leader/request-ledger.mjs`. Keeps retries after a timeout, disconnect, or double invocation from creating duplicate rounds, answers, approvals, or verification records.

## Supported commands

Pass `--request-id <id>` on any of the five mutating commands:

- `LJ dispatch --job DIR --worker TERMINAL ... --request-id ID`
- `LJ record --job DIR --round N --kind KIND --status STATUS ... --request-id ID`
- `LJ approve --job DIR ... --request-id ID`
- `LJ close --job DIR ... --request-id ID`
- `LJ answer --job DIR --text "..." ... --request-id ID`

Valid `--request-id`: 1-128 characters matching `[A-Za-z0-9._:@/-]` (no whitespace; prototype keys `__proto__`, `constructor`, `prototype` are rejected with exit 2). May be passed at most once per call.

## Inspecting whether a request already took effect

```sh
node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs request-show --job DIR --request-id ID
```

Outputs one JSON line (exit 0):
- Applied: `{ cmd: "request-show", ok: true, job, jobDir, state, requestId, applied: true, command, at, receipt }`
- Not applied (or job has no `requests` map yet): `{ cmd: "request-show", ok: true, job, jobDir, state, requestId, applied: false, command: null, at: null, receipt: null }`

## Behavior table

| Case | Exit | Side effects on `job.json` | Stdout JSON |
| --- | --- | --- | --- |
| No `--request-id` | Unchanged | Unchanged (`job.requests` is not created) | Unchanged |
| First call with `--request-id ID`, succeeds (or `record --status FAIL`) | Normal (`0`, or `1` for `record FAIL`) | Atomically persists state change + `job.requests[ID]` | Normal receipt plus `requestId` |
| First call refused before saving (e.g. exit `4` busy worker, exit `2` usage) | Normal (`2`/`4`) | None; `ID` is NOT stored (`applied: false`) | Error JSON; retry with same `ID` once fixed runs normally |
| Repeat call with same `ID` + same command + same canonical parameters | `0` | None (does not append round/answer, mint new `closeToken`, or re-run checks) | Stored `receipt` with `"replayed": true` |
| Repeat call with same `ID` + different command or different parameters | `2` | None | Usage/conflict error with `next:` pointing to `request-show` |

## Canonical parameter comparison and storage contract

`job.json.requests` maps each applied `requestId` to:

```json
{
  "command": "dispatch",
  "at": 1700000000000,
  "paramsHash": "<sha256>",
  "receipt": { "cmd": "dispatch", "ok": true, "requestId": "..." }
}
```

When computing `paramsHash`:
- Transport/routing flags (`--request-id`, `--job`, `--runs-dir`, `--sessions-dir`) and flag order are ignored.
- Path flags (`--prompt`, `--cwd`, `--evidence`) are resolved and slash/case normalized.
- Order-insensitive repeatable flags (`--cap`, `--forbid`, `--evidence`) are sorted before hashing; `--note` preserves order.
- Boolean flags default to absent when `false`.
