# Round restore from snapshot

`LJ restore --job DIR --round N [--dry-run] [--file PATH]...` rolls back file changes from a round using the snapshot manifest written before that round ran.

## Command

```text
node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs restore --job DIR --round N [--dry-run] [--file PATH]...
```

- `--job DIR`: job directory (or slug under `LEADER_JOBS_ROOT`) containing `job.json`.
- `--round N`: positive integer round number (`1`, `2`, ...) whose snapshot `<job>/snapshots/r<N>/manifest.json` is restored.
- `--dry-run`: verifies the manifest and snapshot copies, then prints the planned `changes` and `counts` without modifying target files, creating `pre-restore-*`, or editing `job.json`.
- `--file PATH`: repeatable filter to restore only specific file(s) listed in the manifest (relative paths resolve against `manifest.cwd`, then `round.cwd` / `job.cwd`).

## Snapshot manifest contract

`restore` reads `<job>/snapshots/r<N>/manifest.json`:

```json
{
  "round": 1,
  "takenAt": 1733000000000,
  "cwd": "E:/Work/customizes/shop",
  "files": [
    {
      "path": "E:/Work/customizes/shop/sections/header.liquid",
      "existed": true,
      "sha256": "<64-hex>",
      "copy": "files/sections/header.liquid"
    },
    {
      "path": "E:/Work/customizes/shop/assets/new.css",
      "existed": false,
      "sha256": null,
      "copy": null
    }
  ]
}
```

- `existed: true`: verifies that `<job>/snapshots/r<N>/<copy>` stays inside the snapshot directory, exists, and matches `sha256`, then atomically copies it back to `path` (skips if target already has that exact `sha256`).
- `existed: false`: deletes `path` if the worker created it (skips if already absent).

## Pre-restore safety backup & ledger event

- Before overwriting or deleting any target file, `restore` saves the current state into `<job>/snapshots/r<N>/pre-restore-<ts>/` alongside its own `manifest.json` so the restore itself can be undone. If no target file needs mutation, no `pre-restore-*` directory is created.
- On completion (non-dry-run), `restore` appends `{ at, preRestoreDir, filter?, restored, deleted, unchanged }` to `job.json` under `rounds[roundIndex].restores`.

## Policy & exit codes

- `0`: restore (or `--dry-run`) succeeded.
- `1`: integrity or target safety failure (manifest schema mismatch, `sha256` mismatch, missing or escaping snapshot copy, target is a directory or symlink). All checks run before any disk write, so a failure leaves targets untouched.
- `2`: usage/input error (missing/invalid `--round`, unknown round, missing/unreadable `manifest.json`, `--file` not present in manifest).
- `4`: policy refusal when the target round (or another round of the job, or `job.state === "dispatched"`) is still dispatched while a worker is running. `worker_dead`, `settled`, `reported`, `needs_input`, `verified`, `user-approved`, and `closed` rounds may be restored.
