// Pre-round file snapshot for non-git projects (round-snapshot.mjs and leader-job.mjs dispatch --files).

import assert from "node:assert/strict";
import crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import {
  DEFAULT_SNAPSHOT_MAX_MB,
  parseSnapshotMaxMb,
  snapshotDirFor,
  splitFilePatterns,
  takeSnapshot,
} from "../../scripts/leader/round-snapshot.mjs";
import { cleanup, cli, dispatch, initJob, TEMP, world } from "./leader-job-cli-helpers.mjs";

after(cleanup);

let seq = 0;
const makeDir = (name) => {
  const dir = path.join(TEMP, `snap-${++seq}-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const writeBytes = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

const sha256Of = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const fwd = (p) => String(p).replace(/\\/g, "/");

describe("round-snapshot helpers", () => {
  test("parseSnapshotMaxMb accepts default and positive numbers, rejects invalid values", () => {
    assert.deepEqual(parseSnapshotMaxMb(undefined), { ok: true, maxMb: DEFAULT_SNAPSHOT_MAX_MB });
    assert.deepEqual(parseSnapshotMaxMb("0.5"), { ok: true, maxMb: 0.5 });
    assert.deepEqual(parseSnapshotMaxMb("50"), { ok: true, maxMb: 50 });
    for (const bad of ["", "   ", "0", "-5", "abc", "Infinity", true, false]) {
      assert.equal(parseSnapshotMaxMb(bad).ok, false, `expected invalid for ${JSON.stringify(bad)}`);
    }
  });

  test("splitFilePatterns splits top-level commas and expands single brace groups", () => {
    assert.deepEqual(splitFilePatterns("a.css, assets/*.{css,js}, snippets/**/*.liquid "), [
      "a.css",
      "assets/*.css",
      "assets/*.js",
      "snippets/**/*.liquid",
    ]);
    assert.deepEqual(splitFilePatterns(["a.css,b.js", " c.txt "]), ["a.css", "b.js", "c.txt"]);
    assert.deepEqual(splitFilePatterns(" , "), []);
  });
});

describe("takeSnapshot", () => {
  test("copies literal and binary files from a non-git folder and records missing files", () => {
    const projectDir = makeDir("proj-basic");
    const jobDir = makeDir("job-basic");
    assert.equal(fs.existsSync(path.join(projectDir, ".git")), false, "fixture has no .git");

    const cssFile = writeBytes(path.join(projectDir, "assets", "theme.css"), "body { color: #111; }\n");
    const binBytes = Buffer.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const binFile = writeBytes(path.join(projectDir, "assets", "icon.bin"), binBytes);
    const missingFile = path.join(projectDir, "assets", "future-new.css");

    const now = 1764600000000;
    const res = takeSnapshot({
      jobDir,
      round: 1,
      cwd: projectDir,
      files: `assets/theme.css,${fwd(binFile)},assets/future-new.css`,
      now,
    });

    assert.equal(res.ok, true, res.message);
    assert.equal(res.files, 3);
    assert.equal(res.copied, 2);
    assert.equal(res.missing, 1);
    assert.equal(res.bytes, fs.statSync(cssFile).size + binBytes.length);

    const manifestPath = path.join(snapshotDirFor(jobDir, 1), "manifest.json");
    assert.equal(fs.existsSync(manifestPath), true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.round, 1);
    assert.equal(manifest.takenAt, now);
    assert.equal(manifest.cwd, fwd(projectDir));
    assert.equal(manifest.files.length, 3);

    const byPath = new Map(manifest.files.map((e) => [e.path, e]));
    const cssEntry = byPath.get(fwd(cssFile));
    assert.equal(cssEntry.existed, true);
    assert.equal(cssEntry.sha256, sha256Of(cssFile));
    assert.equal(cssEntry.copy, "files/assets/theme.css");
    assert.equal(fs.readFileSync(path.join(snapshotDirFor(jobDir, 1), cssEntry.copy), "utf8"), "body { color: #111; }\n");

    const binEntry = byPath.get(fwd(binFile));
    assert.equal(binEntry.existed, true);
    assert.equal(binEntry.sha256, sha256Of(binFile));
    assert.deepEqual(fs.readFileSync(path.join(snapshotDirFor(jobDir, 1), binEntry.copy)), binBytes);

    const missEntry = byPath.get(fwd(missingFile));
    assert.deepEqual(missEntry, {
      path: fwd(missingFile),
      existed: false,
      sha256: null,
      copy: null,
    });
    assert.equal(fs.existsSync(path.join(snapshotDirFor(jobDir, 1), "files", "assets", "future-new.css")), false);
  });

  test("resolves globs, braces, Windows backslashes, spaces, Unicode names, and deduplicates", () => {
    const projectDir = makeDir("proj-glob");
    const jobDir = makeDir("job-glob");

    const f1 = writeBytes(path.join(projectDir, "snippets", "card product.liquid"), "<div>card</div>");
    const f2 = writeBytes(path.join(projectDir, "snippets", "nested", "tiếng việt.liquid"), "<span>vn</span>");
    const f3 = writeBytes(path.join(projectDir, "assets", "app.css"), ".a{}");
    const f4 = writeBytes(path.join(projectDir, "assets", "app.js"), "console.log(1);");
    writeBytes(path.join(projectDir, "assets", "ignore.txt"), "skip");

    const res = takeSnapshot({
      jobDir,
      round: 2,
      cwd: projectDir,
      files: [String.raw`snippets\**\*.liquid`, "assets/*.{css,js}", "snippets/card product.liquid"],
    });

    assert.equal(res.ok, true, res.message);
    assert.equal(res.files, 4);
    assert.equal(res.copied, 4);
    const paths = res.manifest.files.map((e) => e.path);
    assert.deepEqual(paths, [fwd(f3), fwd(f4), fwd(f1), fwd(f2)].sort());
  });

  test("always ignores node_modules and .git everywhere while preserving .gitignore", () => {
    const projectDir = makeDir("proj-ignore");
    const jobDir = makeDir("job-ignore");

    const kept = writeBytes(path.join(projectDir, "src", "index.js"), "export const x = 1;\n");
    const gitignore = writeBytes(path.join(projectDir, ".gitignore"), "node_modules/\n");
    // Large files inside node_modules / .git must neither be copied nor count toward the size limit.
    writeBytes(path.join(projectDir, "node_modules", "pkg", "huge.js"), Buffer.alloc(16 * 1024, 65));
    writeBytes(path.join(projectDir, "src", "node_modules", "nested.js"), "nested");
    writeBytes(path.join(projectDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeBytes(path.join(projectDir, ".git", "objects", "pack.bin"), Buffer.alloc(16 * 1024, 66));

    const res = takeSnapshot({
      jobDir,
      round: 1,
      cwd: projectDir,
      files: "**/*,node_modules/pkg/huge.js,.git/HEAD,.gitignore",
      maxBytes: 1024,
    });

    assert.equal(res.ok, true, res.message);
    assert.deepEqual(
      res.manifest.files.map((e) => e.path),
      [fwd(gitignore), fwd(kept)].sort(),
    );
  });

  test("keeps files outside cwd inside files/__outside__/ without directory traversal", () => {
    const base = makeDir("proj-outside");
    const projectDir = path.join(base, "theme");
    fs.mkdirSync(projectDir, { recursive: true });
    const jobDir = makeDir("job-outside");

    const outside = writeBytes(path.join(base, "shared-note.txt"), "outside-content");
    const res = takeSnapshot({
      jobDir,
      round: 1,
      cwd: projectDir,
      files: "../shared-note.txt",
    });

    assert.equal(res.ok, true, res.message);
    assert.equal(res.files, 1);
    const entry = res.manifest.files[0];
    assert.equal(entry.path, fwd(outside));
    assert.equal(entry.existed, true);
    assert.equal(entry.copy.startsWith("files/__outside__/"), true);
    const copiedAbs = path.resolve(snapshotDirFor(jobDir, 1), entry.copy);
    assert.equal(fwd(copiedAbs).startsWith(`${fwd(path.join(snapshotDirFor(jobDir, 1), "files"))}/`), true);
    assert.equal(fs.readFileSync(copiedAbs, "utf8"), "outside-content");
  });

  test("enforces size limit before writing snapshot dir and succeeds at exact boundary", () => {
    const projectDir = makeDir("proj-limit");
    const jobDir = makeDir("job-limit");
    writeBytes(path.join(projectDir, "big.bin"), Buffer.alloc(1024, 0x41));

    const over = takeSnapshot({
      jobDir,
      round: 1,
      cwd: projectDir,
      files: "big.bin",
      maxBytes: 1023,
    });
    assert.equal(over.ok, false);
    assert.equal(over.code, "REFUSED");
    assert.equal(fs.existsSync(snapshotDirFor(jobDir, 1)), false, "refused snapshot leaves no dir on disk");

    const exact = takeSnapshot({
      jobDir,
      round: 1,
      cwd: projectDir,
      files: "big.bin",
      maxBytes: 1024,
    });
    assert.equal(exact.ok, true, exact.message);
    assert.equal(exact.bytes, 1024);
  });

  test("returns USAGE for relative patterns without cwd or empty files", () => {
    const jobDir = makeDir("job-usage");
    const rel = takeSnapshot({ jobDir, round: 1, cwd: null, files: "a.css" });
    assert.equal(rel.ok, false);
    assert.equal(rel.code, "USAGE");

    const empty = takeSnapshot({ jobDir, round: 1, cwd: jobDir, files: " , " });
    assert.equal(empty.ok, false);
    assert.equal(empty.code, "USAGE");
  });
});

describe("leader-job dispatch --files snapshot integration", () => {
  test("work and followup rounds create r1 and r2 snapshots and report {files, bytes}", () => {
    const w = world();
    const j = initJob(w, "snap-e2e");
    const proj = makeDir("e2e-proj");
    const css = writeBytes(path.join(proj, "a.css"), "body{margin:0}");
    const liq = writeBytes(path.join(proj, "snippets", "hero.liquid"), "<section>v1</section>");

    const d1 = dispatch(w, j, "terminal-7", "work", "", [
      "--cwd",
      proj,
      "--files",
      "a.css,snippets/**/*.liquid,missing.css",
    ]);
    assert.equal(d1.code, 0, d1.stderr);
    const expectedBytes1 = fs.statSync(css).size + fs.statSync(liq).size;
    assert.equal(d1.last.snapshot.files, 3);
    assert.equal(d1.last.snapshot.bytes, expectedBytes1);
    assert.equal(fs.existsSync(path.join(j.dir, "snapshots", "r1", "manifest.json")), true);

    // Mutate workspace files during round 1; r1 snapshot preserves the pre-round state.
    fs.writeFileSync(css, "body{margin:10px;padding:4px}");
    assert.equal(fs.readFileSync(path.join(j.dir, "snapshots", "r1", "files", "a.css"), "utf8"), "body{margin:0}");

    // Follow-up round uses remembered job.cwd and captures post-r1 contents into r2.
    const d2 = dispatch(w, j, "terminal-7", "followup", "", ["--files", "a.css"]);
    assert.equal(d2.code, 0, d2.stderr);
    assert.equal(d2.last.snapshot.files, 1);
    assert.equal(d2.last.snapshot.bytes, fs.statSync(css).size);
    assert.equal(fs.readFileSync(path.join(j.dir, "snapshots", "r2", "files", "a.css"), "utf8"), "body{margin:10px;padding:4px}");
    assert.equal(fs.readFileSync(path.join(j.dir, "snapshots", "r1", "files", "a.css"), "utf8"), "body{margin:0}");
  });

  test("refuses exit 4 when exceeding --snapshot-max-mb unless --no-snapshot --reason is passed", () => {
    const w = world();
    const j = initJob(w, "snap-cap");
    const proj = makeDir("e2e-cap");
    writeBytes(path.join(proj, "payload.bin"), Buffer.alloc(4096, 0x5a));

    const refused = dispatch(w, j, "terminal-7", "work", "", [
      "--cwd",
      proj,
      "--files",
      "payload.bin",
      "--snapshot-max-mb",
      "0.001",
    ]);
    assert.equal(refused.code, 4);
    assert.match(refused.stderr, /exceeds size cap/);
    assert.match(refused.stderr, /next:/);
    assert.equal(j.job().rounds.length, 0, "refused dispatch does not append a round");
    assert.equal(fs.existsSync(path.join(j.dir, "snapshots", "r1")), false);

    const noReason = dispatch(w, j, "terminal-7", "work", "", [
      "--cwd",
      proj,
      "--files",
      "payload.bin",
      "--no-snapshot",
    ]);
    assert.equal(noReason.code, 2);
    assert.equal(j.job().rounds.length, 0);

    const badMax = dispatch(w, j, "terminal-7", "work", "", [
      "--cwd",
      proj,
      "--files",
      "payload.bin",
      "--snapshot-max-mb",
      "0",
    ]);
    assert.equal(badMax.code, 2);
    assert.equal(j.job().rounds.length, 0);

    const skipped = dispatch(w, j, "terminal-7", "work", "", [
      "--cwd",
      proj,
      "--files",
      "payload.bin",
      "--snapshot-max-mb",
      "0.001",
      "--no-snapshot",
      "--reason",
      "large binary asset backed up externally",
    ]);
    assert.equal(skipped.code, 0, skipped.stderr);
    assert.deepEqual(skipped.last.snapshot, {
      files: 0,
      bytes: 0,
      skipped: true,
      reason: "large binary asset backed up externally",
    });
    assert.equal(j.job().rounds.length, 1);
    assert.equal(fs.existsSync(path.join(j.dir, "snapshots", "r1")), false);
  });

  test("omits snapshot without --files or on review/close rounds, and accepts repeated --files flags", () => {
    const w = world();
    const j = initJob(w, "snap-kinds");
    const proj = makeDir("e2e-kinds");
    const a = writeBytes(path.join(proj, "a.css"), "a");
    const b = writeBytes(path.join(proj, "b.css"), "bb");

    const plain = dispatch(w, j, "terminal-7", "work", "", ["--cwd", proj]);
    assert.equal(plain.code, 0, plain.stderr);
    assert.equal(plain.last.snapshot, undefined);
    assert.equal(fs.existsSync(path.join(j.dir, "snapshots")), false);

    const repeated = dispatch(w, j, "terminal-7", "followup", "", ["--files", "a.css", "--files", "b.css"]);
    assert.equal(repeated.code, 0, repeated.stderr);
    assert.equal(repeated.last.snapshot.files, 2);
    assert.equal(repeated.last.snapshot.bytes, fs.statSync(a).size + fs.statSync(b).size);

    const rev = dispatch(w, j, "terminal-8", "review", "{{REVIEW_TARGETS}}", ["--files", "a.css"]);
    assert.equal(rev.code, 0, rev.stderr);
    assert.equal(rev.last.snapshot, undefined);
    assert.equal(fs.existsSync(path.join(j.dir, "snapshots", "r3")), false);

    j.patch((job) => {
      job.state = "user-approved";
      job.approvedAt = Date.now();
      job.approval = { at: Date.now(), closeToken: "tok-close-1", tokenUsedAt: null };
    });
    const cls = cli(w, ["dispatch", "--job", j.dir, "--worker", "terminal-9", "--kind", "close", "--files", "a.css"]);
    assert.equal(cls.code, 0, cls.stderr);
    assert.equal(cls.last.snapshot, undefined);
    assert.equal(fs.existsSync(path.join(j.dir, "snapshots", "r4")), false);
  });
});
