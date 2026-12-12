# Pre-round file snapshot (`round-snapshot.mjs`)

Backs up declared files before a `work` or `followup` dispatch so projects without git have an exact, per-round restore point.

## CLI flags (`leader-job.mjs dispatch`)

- `--files "<p1,p2>"` (repeatable): comma-separated file paths, directories, or globs (`*`, `**`, `?`, `[...]`, single-level `{a,b}`) resolved relative to `--cwd` (or the job's remembered `job.cwd`).
- `--snapshot-max-mb <N>`: size ceiling in MB across all existing matched files (default `200`).
- `--no-snapshot --reason "<why>"`: explicitly bypasses taking the snapshot when files exceed the size ceiling or external backup is used (`--reason` is required, exit `2` without it).

## Output and storage contract

- On `work` or `followup` dispatches carrying `--files`, `dispatch` writes the backup **before** appending the round to `job.json` and emits:
  - Normal run: `snapshot: { files, bytes, manifest, missing? }`
  - Bypassed (`--no-snapshot --reason`): `snapshot: { files: 0, bytes: 0, skipped: true, reason }`
- Snapshot layout under `<job>/snapshots/r<N>/`:
  - `files/`: copies preserving relative layout under `cwd` (files outside `cwd` go under `files/__outside__/...`).
  - `manifest.json`:
    ```json
    {
      "round": 1,
      "takenAt": 1764600000000,
      "cwd": "E:/Work/customizes/shop",
      "files": [
        { "path": "E:/Work/customizes/shop/assets/theme.css", "existed": true, "sha256": "...", "copy": "files/assets/theme.css" },
        { "path": "E:/Work/customizes/shop/assets/new.css", "existed": false, "sha256": null, "copy": null }
      ]
    }
    ```
- `close` and `review` rounds do not take snapshots.

## Safety rules

- `node_modules` and `.git` segments are always ignored (in glob walks, directory walks, and explicit literal paths); directory symlinks/junctions are not traversed.
- Exceeding `--snapshot-max-mb` refuses with exit `4` (`next:` prints narrowing/override options), leaves no `snapshots/r<N>` directory, and appends no round to `job.json`.

## Module API (`E:/Work/apps/AntiFan/scripts/leader/round-snapshot.mjs`)

- `DEFAULT_SNAPSHOT_MAX_MB` (`200`)
- `IGNORED_DIRS` (`Set(["node_modules", ".git"])`)
- `snapshotDirFor(jobDir, round)`
- `parseSnapshotMaxMb(raw)`
- `splitFilePatterns(filesInput)`
- `takeSnapshot({ jobDir, round, cwd, files, maxMb, maxBytes, now })`
