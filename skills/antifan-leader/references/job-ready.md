# Job Dependencies — Read & Wake (`ready`, `needs-me`, `wait-any`)

Read-only dependency tracking in `E:/Work/apps/AntiFan/scripts/leader/job-ready.mjs` and `leader-job.mjs`.

## Data Contract

- `job.json.deps`: optional `string[]` of absolute job directory paths (`<LEADER_JOBS_ROOT>/<job>`). Jobs without `deps` behave identically to legacy jobs.
- A dependency job is considered **done** when its `job.json.state` is one of:
  - `verified`
  - `user-approved`
  - `closed`
- Any other state (`open`, `dispatched`, `settled`, `reported`, `needs_input`, `worker_dead`), or a missing/unreadable `job.json`, keeps the dependency **pending**.

## `LJ ready [--leader T]`

Lists `open` jobs of the Leader whose `deps` are all done (or that have no `deps`), sorted with newly unblocked (`unblocked: true`) jobs first, and emits a suggested `dispatch` command for each (preserving `--cwd` when `job.cwd` is set). Also reports `blocked` jobs and their `pendingDeps`.

```sh
node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs ready
node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs ready --leader terminal-1
```

## `LJ needs-me` Groups

When any `open` job declares `deps`:

- **`ready`** (`depGroup: "ready"`): `open` jobs with non-empty `deps` that are all done. Flagged with `needsMe: true`, ranked right after `verified` / `user-approved` and before stale jobs, with a suggested `dispatch` command.
- **`blocked-by-deps`** (`depGroup: "blocked-by-deps"`): `open` jobs with one or more pending/missing deps (`needsMe: false` unless stale), listing `pendingDeps`.
- Plain `open` jobs without `deps` remain ungrouped and unflagged. When no job declares `deps`, `needs-me` output preserves the exact legacy `board.mjs` layout and ordering.

## `LJ wait-any` `unblocked` Event

`wait-any` watches both `dispatched` jobs and `open` jobs blocked by `deps`. As soon as a blocked job's last pending dependency reaches `verified`, `user-approved`, or `closed` (or if an unblocked job is already waiting at startup), `wait-any` exits `0` and emits:

```json
{"cmd":"wait-any","event":"unblocked","job":"...","jobDir":"...","deps":[...],"dispatch":"node .../leader-job.mjs dispatch --job ...","jobs":[...],"exit":0,"stillWatching":0}
```

Recommended Leader loop:
1. Run `LJ wait-any`
2. If `event === "unblocked"`, dispatch the unblocked job(s) using `dispatch` (or inspect via `LJ ready`), then run `LJ wait-any` again.
3. If `event === "first"`, handle the settled/dead/needs-input job as usual, then run `LJ wait-any` again.
