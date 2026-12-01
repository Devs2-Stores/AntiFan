// leader-round-restore.test.mjs - tests for `leader-job.mjs restore` and `scripts/leader/round-restore.mjs`.
//
// Builds simulated <job>/snapshots/r<N>/manifest.json fixtures directly per the CONTEXT.md contract
// (no dependency on any snapshot creator code, no git repository needed).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { executeRestore, loadSnapshotManifest, planRestore, sha256File } from "../../scripts/leader/round-restore.mjs";
import { cleanup, cli, dispatch, initJob, settle, world } from "./leader-job-cli-helpers.mjs";

after(cleanup);

const fwd = (p) => String(p).replace(/\\/g, "/");

/**
 * Write a simulated <job>/snapshots/r<N>/manifest.json + files/ copy tree per CONTEXT.md contract:
 *   entries: [{ rel, absPath?, content?: Buffer|string|null, existed: boolean }]
 */
function createSimulatedSnapshot(jobDir, roundNum, cwd, entries) {
  const snapDir = path.join(jobDir, "snapshots", `r${roundNum}`);
  const filesDir = path.join(snapDir, "files");
  fs.mkdirSync(filesDir, { recursive: true });
  const manifestEntries = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const absPath = fwd(path.resolve(e.absPath ?? path.join(cwd, e.rel)));
    if (e.existed) {
      const copyRel = e.copy ?? `files/${fwd(e.rel ?? `item-${i}`)}`;
      const copyAbs = path.join(snapDir, copyRel);
      fs.mkdirSync(path.dirname(copyAbs), { recursive: true });
      const buf = Buffer.isBuffer(e.content) ? e.content : Buffer.from(String(e.content), "utf8");
      fs.writeFileSync(copyAbs, buf);
      manifestEntries.push({
        path: absPath,
        existed: true,
        sha256: sha256File(copyAbs),
        copy: copyRel,
      });
    } else {
      manifestEntries.push({
        path: absPath,
        existed: false,
        sha256: null,
        copy: null,
      });
    }
  }

  const manifestPath = path.join(snapDir, "manifest.json");
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        round: roundNum,
        takenAt: Date.now() - 10_000,
        cwd: fwd(path.resolve(cwd)),
        files: manifestEntries,
      },
      null,
      2,
    ),
  );
  return { snapDir, manifestPath };
}

function writeTarget(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

describe("leader-job restore", () => {
  test("restores existed=true files, deletes existed=false files, saves pre-restore backup for undo, and logs round.restores", () => {
    const w = world();
    const projectDir = path.join(w.root, "non-git-theme");
    fs.mkdirSync(projectDir, { recursive: true });
    assert.equal(fs.existsSync(path.join(projectDir, ".git")), false, "must work without git");

    const j = initJob(w, "restore-happy");
    const d = dispatch(w, j, "terminal-7", "work");
    assert.equal(d.code, 0, d.stderr);
    const s = settle(w, j, "terminal-7", 1);
    assert.equal(s.code, 0, s.stderr);

    const fExisting = path.join(projectDir, "existing.txt");
    const fBin = path.join(projectDir, "assets", "bin.dat");
    const fDeletedByWorker = path.join(projectDir, "sub", "deleted-by-worker.txt");
    const fUntouched = path.join(projectDir, "untouched.txt");
    const fCreatedByWorker = path.join(projectDir, "new-dir", "created-by-worker.txt");
    const fNeverCreated = path.join(projectDir, "never-created.txt");

    const origExisting = "original-line-1\noriginal-line-2\n";
    const origBin = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x80, 0x0d, 0x0a]);
    const origDeleted = "restore-my-dir-too\n";
    const origUntouched = "stay-same\n";

    createSimulatedSnapshot(j.dir, 1, projectDir, [
      { rel: "existing.txt", content: origExisting, existed: true },
      { rel: "assets/bin.dat", content: origBin, existed: true },
      { rel: "sub/deleted-by-worker.txt", content: origDeleted, existed: true },
      { rel: "untouched.txt", content: origUntouched, existed: true },
      { rel: "new-dir/created-by-worker.txt", existed: false },
      { rel: "never-created.txt", existed: false },
    ]);

    // Worker mutates the folder during round 1: modifies existing & binary, deletes sub/, creates new file.
    writeTarget(fExisting, "worker-overwrote-this\n");
    writeTarget(fBin, Buffer.from([0xaa, 0xbb, 0xcc]));
    writeTarget(fUntouched, origUntouched);
    writeTarget(fCreatedByWorker, "worker-created-file\n");
    assert.equal(fs.existsSync(fDeletedByWorker), false);

    const res = cli(w, ["restore", "--job", j.dir, "--round", "1"]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.last.cmd, "restore");
    assert.equal(res.last.ok, true);
    assert.equal(res.last.dryRun, false);
    assert.equal(res.last.round, 1);
    assert.deepEqual(res.last.counts, { total: 6, restore: 3, delete: 1, unchanged: 1, alreadyAbsent: 1 });

    // Target files match pre-round snapshot.
    assert.equal(fs.readFileSync(fExisting, "utf8"), origExisting);
    assert.equal(Buffer.compare(fs.readFileSync(fBin), origBin), 0);
    assert.equal(fs.readFileSync(fDeletedByWorker, "utf8"), origDeleted);
    assert.equal(fs.readFileSync(fUntouched, "utf8"), origUntouched);
    assert.equal(fs.existsSync(fCreatedByWorker), false, "worker-created file must be deleted");
    assert.equal(fs.existsSync(fNeverCreated), false);

    // Pre-restore backup was saved and follows the snapshot manifest contract so undo works.
    assert.ok(res.last.preRestoreDir && fs.existsSync(res.last.preRestoreDir), "pre-restore dir created");
    assert.ok(res.last.preRestoreManifest && fs.existsSync(res.last.preRestoreManifest), "pre-restore manifest created");
    const preManifest = loadSnapshotManifest(res.last.preRestoreManifest, 1);
    const byPrePath = new Map(preManifest.files.map((f) => [f.path, f]));
    assert.equal(byPrePath.get(fwd(fExisting)).existed, true);
    assert.equal(byPrePath.get(fwd(fBin)).existed, true);
    assert.equal(byPrePath.get(fwd(fCreatedByWorker)).existed, true);
    assert.equal(byPrePath.get(fwd(fDeletedByWorker)).existed, false);
    assert.equal(byPrePath.has(fwd(fUntouched)), false, "unchanged files do not need pre-restore copies");

    // Event logged in job.json.rounds[0].restores.
    const jobAfter = j.job();
    assert.equal(jobAfter.rounds[0].restores.length, 1);
    const ev = jobAfter.rounds[0].restores[0];
    assert.equal(typeof ev.at, "number");
    assert.equal(ev.preRestoreDir, res.last.preRestoreDir);
    assert.deepEqual(ev.restored, [fwd(fExisting), fwd(fBin), fwd(fDeletedByWorker)]);
    assert.deepEqual(ev.deleted, [fwd(fCreatedByWorker)]);
    assert.deepEqual(ev.unchanged, [fwd(fUntouched), fwd(fNeverCreated)]);

    // Undoing the restore from pre-restore-<ts>/manifest.json brings back the worker's state.
    const undoPlan = planRestore({ manifestPath: res.last.preRestoreManifest, expectedRound: 1 });
    executeRestore({ plan: undoPlan });
    assert.equal(fs.readFileSync(fExisting, "utf8"), "worker-overwrote-this\n");
    assert.equal(Buffer.compare(fs.readFileSync(fBin), Buffer.from([0xaa, 0xbb, 0xcc])), 0);
    assert.equal(fs.readFileSync(fCreatedByWorker, "utf8"), "worker-created-file\n");
    assert.equal(fs.existsSync(fDeletedByWorker), false);
  });

  test("second restore when already clean is a no-op with preRestoreDir=null and still logs event", () => {
    const w = world();
    const projectDir = path.join(w.root, "proj");
    fs.mkdirSync(projectDir, { recursive: true });
    const j = initJob(w, "idempotent");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    assert.equal(settle(w, j, "terminal-7", 1).code, 0);

    const f1 = path.join(projectDir, "a.txt");
    createSimulatedSnapshot(j.dir, 1, projectDir, [{ rel: "a.txt", content: "v1\n", existed: true }]);
    writeTarget(f1, "v2\n");

    const r1 = cli(w, ["restore", "--job", j.dir, "--round", "1"]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.ok(r1.last.preRestoreDir);

    const r2 = cli(w, ["restore", "--job", j.dir, "--round", "1"]);
    assert.equal(r2.code, 0, r2.stderr);
    assert.deepEqual(r2.last.counts, { total: 1, restore: 0, delete: 0, unchanged: 1, alreadyAbsent: 0 });
    assert.equal(r2.last.preRestoreDir, null);
    assert.equal(r2.last.preRestoreManifest, null);
    assert.equal(j.job().rounds[0].restores.length, 2);
  });

  test("--dry-run prints planned changes without touching files, creating pre-restore dir, or editing job.json", () => {
    const w = world();
    const projectDir = path.join(w.root, "dry");
    fs.mkdirSync(projectDir, { recursive: true });
    const j = initJob(w, "dry-run");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    assert.equal(settle(w, j, "terminal-7", 1).code, 0);

    const fEdit = path.join(projectDir, "edit.txt");
    const fSame = path.join(projectDir, "same.txt");
    const fExtra = path.join(projectDir, "extra.txt");
    const { snapDir } = createSimulatedSnapshot(j.dir, 1, projectDir, [
      { rel: "edit.txt", content: "before\n", existed: true },
      { rel: "same.txt", content: "same\n", existed: true },
      { rel: "extra.txt", existed: false },
      { rel: "ghost.txt", existed: false },
    ]);
    writeTarget(fEdit, "after\n");
    writeTarget(fSame, "same\n");
    writeTarget(fExtra, "extra\n");

    const jobFile = path.join(j.dir, "job.json");
    const jobBefore = fs.readFileSync(jobFile, "utf8");

    const r = cli(w, ["restore", "--job", j.dir, "--round", "1", "--dry-run"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.last.dryRun, true);
    assert.equal(r.last.preRestoreDir, null);
    assert.equal(r.last.preRestoreManifest, null);
    assert.deepEqual(r.last.counts, { total: 4, restore: 1, delete: 1, unchanged: 1, alreadyAbsent: 1 });
    assert.deepEqual(
      r.last.changes.map((c) => c.action),
      ["restore", "unchanged", "delete", "already-absent"],
    );

    assert.equal(fs.readFileSync(fEdit, "utf8"), "after\n");
    assert.equal(fs.existsSync(fExtra), true);
    assert.equal(
      fs.readdirSync(snapDir).some((n) => n.startsWith("pre-restore-")),
      false,
      "dry-run must not create pre-restore directory",
    );
    assert.equal(fs.readFileSync(jobFile, "utf8"), jobBefore, "dry-run must not touch job.json");
  });

  test("--file PATH selectively restores only named files (relative and absolute) and rejects unknown files", () => {
    const w = world();
    const projectDir = path.join(w.root, "partial");
    fs.mkdirSync(projectDir, { recursive: true });
    const j = initJob(w, "partial");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    assert.equal(settle(w, j, "terminal-7", 1).code, 0);

    const fA = path.join(projectDir, "a.txt");
    const fB = path.join(projectDir, "b.txt");
    const fC = path.join(projectDir, "sub", "c.txt");
    createSimulatedSnapshot(j.dir, 1, projectDir, [
      { rel: "a.txt", content: "orig-a\n", existed: true },
      { rel: "b.txt", content: "orig-b\n", existed: true },
      { rel: "sub/c.txt", existed: false },
    ]);
    writeTarget(fA, "edited-a\n");
    writeTarget(fB, "edited-b\n");
    writeTarget(fC, "created-c\n");

    const absC = process.platform === "win32" ? fC.toUpperCase() : fC;
    const r = cli(w, ["restore", "--job", j.dir, "--round", "1", "--file", "a.txt", "--file", absC]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.last.counts, { total: 2, restore: 1, delete: 1, unchanged: 0, alreadyAbsent: 0 });
    assert.equal(fs.readFileSync(fA, "utf8"), "orig-a\n");
    assert.equal(fs.existsSync(fC), false);
    assert.equal(fs.readFileSync(fB, "utf8"), "edited-b\n", "unselected file must stay modified");
    assert.deepEqual(j.job().rounds[0].restores[0].filter, [fwd(fA), fwd(fC)]);

    const bad = cli(w, ["restore", "--job", j.dir, "--round", "1", "--file", "not-in-manifest.txt"]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /file not found in snapshot manifest/);
    assert.match(bad.stderr, /next:/);
    assert.equal(fs.readFileSync(fB, "utf8"), "edited-b\n");
  });

  test("refuses with exit 4 while the target round or another round is dispatched, and allows worker_dead", () => {
    const w = world();
    const projectDir = path.join(w.root, "dispatched");
    fs.mkdirSync(projectDir, { recursive: true });
    const j = initJob(w, "dispatched");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);

    const f1 = path.join(projectDir, "f1.txt");
    const { snapDir } = createSimulatedSnapshot(j.dir, 1, projectDir, [{ rel: "f1.txt", content: "orig\n", existed: true }]);
    writeTarget(f1, "worker-wip\n");

    const refused = cli(w, ["restore", "--job", j.dir, "--round", "1"]);
    assert.equal(refused.code, 4, refused.stderr);
    assert.match(refused.stderr, /still dispatched/i);
    assert.match(refused.stderr, /next:/);
    assert.match(refused.last.next, /wait --job/);
    assert.equal(fs.readFileSync(f1, "utf8"), "worker-wip\n");
    assert.equal(
      fs.readdirSync(snapDir).some((n) => n.startsWith("pre-restore-")),
      false,
    );
    assert.equal(j.job().rounds[0].restores, undefined);

    // --dry-run is also refused while dispatched.
    assert.equal(cli(w, ["restore", "--job", j.dir, "--round", "1", "--dry-run"]).code, 4);

    // Settle round 1, dispatch round 2: restoring round 1 while round 2 is running is still refused.
    assert.equal(settle(w, j, "terminal-7", 1).code, 0);
    assert.equal(dispatch(w, j, "terminal-8", "followup", "tiep").code, 0);
    const refusedCrossRound = cli(w, ["restore", "--job", j.dir, "--round", "1"]);
    assert.equal(refusedCrossRound.code, 4);
    assert.match(refusedCrossRound.stderr, /round 2.*still dispatched/i);

    // Once round 2 is dead (worker_dead), restoring round 1 is allowed.
    j.patch((job) => {
      job.rounds[1].deadAt = Date.now();
      job.rounds[1].deadWhy = "pid gone";
      job.state = "worker_dead";
    });
    const okDead = cli(w, ["restore", "--job", j.dir, "--round", "1"]);
    assert.equal(okDead.code, 0, okDead.stderr);
    assert.equal(fs.readFileSync(f1, "utf8"), "orig\n");
  });

  test("rejects corrupted sha256, missing copy, path traversal, directory targets, and bad CLI args with zero partial writes", () => {
    const w = world();
    const projectDir = path.join(w.root, "integrity");
    fs.mkdirSync(projectDir, { recursive: true });
    const j = initJob(w, "integrity");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    assert.equal(settle(w, j, "terminal-7", 1).code, 0);

    const fValid = path.join(projectDir, "valid.txt");
    const fCorrupt = path.join(projectDir, "corrupt.txt");
    const { snapDir, manifestPath } = createSimulatedSnapshot(j.dir, 1, projectDir, [
      { rel: "valid.txt", content: "orig-valid\n", existed: true },
      { rel: "corrupt.txt", content: "orig-corrupt\n", existed: true },
    ]);
    writeTarget(fValid, "worker-valid\n");
    writeTarget(fCorrupt, "worker-corrupt\n");

    // Tamper 1 byte of corrupt.txt's snapshot copy without updating manifest sha256.
    fs.writeFileSync(path.join(snapDir, "files", "corrupt.txt"), "tampered-corrupt\n");

    const badSha = cli(w, ["restore", "--job", j.dir, "--round", "1"]);
    assert.equal(badSha.code, 1);
    assert.match(badSha.stderr, /sha256 mismatch/);
    // Pre-flight validation happens before any write: valid.txt must remain untouched.
    assert.equal(fs.readFileSync(fValid, "utf8"), "worker-valid\n");
    assert.equal(
      fs.readdirSync(snapDir).some((n) => n.startsWith("pre-restore-")),
      false,
    );
    assert.equal(j.job().rounds[0].restores, undefined);

    // Missing copy file.
    fs.rmSync(path.join(snapDir, "files", "corrupt.txt"));
    const badMissing = cli(w, ["restore", "--job", j.dir, "--round", "1"]);
    assert.equal(badMissing.code, 1);
    assert.match(badMissing.stderr, /snapshot copy is missing/);
    assert.equal(fs.readFileSync(fValid, "utf8"), "worker-valid\n");

    // Path traversal in manifest copy field.
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.files[1].copy = "../../job.json";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const badTraversal = cli(w, ["restore", "--job", j.dir, "--round", "1"]);
    assert.equal(badTraversal.code, 1);
    assert.match(badTraversal.stderr, /escapes snapshot directory/);

    // Target path is a directory on disk.
    const dirTarget = path.join(projectDir, "is-a-dir");
    fs.mkdirSync(dirTarget, { recursive: true });
    fs.writeFileSync(path.join(dirTarget, "keep.txt"), "keep\n");
    createSimulatedSnapshot(j.dir, 1, projectDir, [{ rel: "is-a-dir", existed: false }]);
    const badDir = cli(w, ["restore", "--job", j.dir, "--round", "1"]);
    assert.equal(badDir.code, 1);
    assert.match(badDir.stderr, /is a directory/);
    assert.equal(fs.readFileSync(path.join(dirTarget, "keep.txt"), "utf8"), "keep\n");

    // Manifest round mismatch.
    const m2 = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    m2.round = 2;
    fs.writeFileSync(manifestPath, JSON.stringify(m2));
    assert.equal(cli(w, ["restore", "--job", j.dir, "--round", "1"]).code, 1);

    // Missing manifest -> exit 2.
    fs.rmSync(manifestPath);
    assert.equal(cli(w, ["restore", "--job", j.dir, "--round", "1"]).code, 2);

    // Usage errors -> exit 2 with next: hint.
    assert.equal(cli(w, ["restore", "--job", j.dir]).code, 2);
    assert.equal(cli(w, ["restore", "--job", j.dir, "--round", "0"]).code, 2);
    assert.equal(cli(w, ["restore", "--job", j.dir, "--round", "abc"]).code, 2);
    const noRound = cli(w, ["restore", "--job", j.dir, "--round", "9"]);
    assert.equal(noRound.code, 2);
    assert.match(noRound.stderr, /next:/);
  });

  test("--help documents restore and jobs without restores stay compatible with status/next", () => {
    const w = world();
    const h = cli(w, ["--help"]);
    assert.equal(h.code, 0);
    assert.match(h.stdout, /restore --job DIR --round N \[--dry-run\] \[--file PATH\]/);

    const j = initJob(w, "compat");
    assert.equal(dispatch(w, j, "terminal-7", "work").code, 0);
    assert.equal(settle(w, j, "terminal-7", 1).code, 0);
    assert.equal(j.job().rounds[0].restores, undefined);
    assert.equal(cli(w, ["status", "--job", j.dir]).code, 0);
    assert.equal(cli(w, ["next", "--job", j.dir]).code, 0);
  });
});
