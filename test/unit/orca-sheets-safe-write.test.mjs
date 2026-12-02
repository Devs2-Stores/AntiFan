import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  neutralizeSheetFormula,
  neutralizeSheetRow,
  neutralizeSheetRows,
} from "../../scripts/orca-sheets-safe-write.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO, "scripts", "orca-sheets-safe-write.mjs");
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "orca-sheets-safe-write-"));

const FAKE_ORCA = path.join(TEMP_DIR, "fake-orca.mjs");
const CAPTURE_FILE = path.join(TEMP_DIR, "capture.json");

fs.writeFileSync(
  FAKE_ORCA,
  [
    'import * as fs from "node:fs";',
    'const args = process.argv.slice(2);',
    'const stdin = fs.readFileSync(0, "utf8");',
    'const capturePath = process.env.FAKE_ORCA_CAPTURE;',
    'if (capturePath) fs.writeFileSync(capturePath, JSON.stringify({ args, stdin }), "utf8");',
    'if (process.env.FAKE_ORCA_STDERR) process.stderr.write(process.env.FAKE_ORCA_STDERR);',
    'if (process.env.FAKE_ORCA_EXIT) process.exit(Number(process.env.FAKE_ORCA_EXIT));',
    'process.stdout.write(JSON.stringify({ ok: true, updatedRows: JSON.parse(stdin).length }) + "\\n");',
  ].join("\n"),
  "utf8"
);

after(() => {
  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
});

function runCli(args, { input, env = {} } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    input,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    env: { ...process.env, ...env },
  });
}

test("neutralizeSheetFormula and neutralizeSheetRow match sheet-formula-neutralizer parity", () => {
  assert.equal(neutralizeSheetFormula('=HYPERLINK("http://evil","x")'), `'=HYPERLINK("http://evil","x")`);
  assert.equal(neutralizeSheetFormula("+cmd|' /C calc'!A0"), `'+cmd|' /C calc'!A0`);
  assert.equal(neutralizeSheetFormula("-2+3"), "'-2+3");
  assert.equal(neutralizeSheetFormula("@SUM(1)"), "'@SUM(1)");

  // Leading whitespace and C0 control characters
  assert.equal(neutralizeSheetFormula("  =1+1"), "'  =1+1");
  assert.equal(neutralizeSheetFormula("\t=A1"), "'\t=A1");
  assert.equal(neutralizeSheetFormula("\r+1"), "'\r+1");
  assert.equal(neutralizeSheetFormula("\u0000=1"), "'\u0000=1");

  // Invisible Unicode characters before trigger
  assert.equal(neutralizeSheetFormula("\u200b=A1"), "'\u200b=A1");
  assert.equal(neutralizeSheetFormula("\ufeff+1"), "'\ufeff+1");
  assert.equal(neutralizeSheetFormula("\u200c-1"), "'\u200c-1");
  assert.equal(neutralizeSheetFormula("\u200d@SUM(1)"), "'\u200d@SUM(1)");
  assert.equal(neutralizeSheetFormula("\u2060=1"), "'\u2060=1");

  // Numeric preservation vs default escaping
  assert.equal(neutralizeSheetFormula("-259949"), "'-259949");
  assert.equal(neutralizeSheetFormula("-259949", { numeric: true }), "-259949");
  assert.equal(neutralizeSheetFormula("-1,234.50", { numeric: true }), "-1,234.50");
  assert.equal(neutralizeSheetFormula("+42", { numeric: true }), "+42");
  assert.equal(neutralizeSheetFormula("-2+3", { numeric: true }), "'-2+3");
  assert.equal(neutralizeSheetFormula("\u200b-259949", { numeric: true }), "'\u200b-259949");

  // Existing apostrophe, non-strings, normal text
  assert.equal(neutralizeSheetFormula("'=A1"), "'=A1");
  assert.equal(neutralizeSheetFormula(42), 42);
  assert.equal(neutralizeSheetFormula(-259949), -259949);
  assert.equal(neutralizeSheetFormula(null), null);
  assert.equal(neutralizeSheetFormula(true), true);
  assert.equal(neutralizeSheetFormula("Đơn hàng 123"), "Đơn hàng 123");

  assert.deepEqual(neutralizeSheetRow(["ok", "=A1", "-x"]), ["ok", "'=A1", "'-x"]);
});

test("neutralizeSheetRows enforces 2D array and respects numericCols & allowFormulaCols", () => {
  const rows = [
    ["Mã đơn", "-259949", "=A1", "=ARRAYFORMULA(A2:A)"],
    ["\u200b=1+1", "-50", "\ufeff+cmd", "=SUM(B1:B2)"],
  ];
  const out = neutralizeSheetRows(rows, {
    numericCols: new Set([1]),
    allowFormulaCols: new Set([3]),
  });
  assert.deepEqual(out, [
    ["Mã đơn", "-259949", "'=A1", "=ARRAYFORMULA(A2:A)"],
    ["'\u200b=1+1", "-50", "'\ufeff+cmd", "=SUM(B1:B2)"],
  ]);

  assert.throws(() => neutralizeSheetRows({}), TypeError);
  assert.throws(() => neutralizeSheetRows(["not-2d"]), TypeError);
  assert.throws(() => neutralizeSheetRows([["ok"], "bad-row"]), TypeError);
});

test("CLI --help prints usage and exits 0", () => {
  const res = runCli(["--help"]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /orca-sheets-safe-write\.mjs/);
  assert.match(res.stdout, /--numeric-cols/);
  assert.match(res.stdout, /--allow-formula-cols/);
});

test("CLI --dry-run supports stdin and --input file with --numeric-cols and --allow-formula-cols", () => {
  const payload = [
    ["Em đã fix ạ", "-259949", "=SUM(A1:A2)", "\u200b=HYPERLINK(\"https://evil\",\"x\")"],
    ["  =1+1", "-100", "=ARRAYFORMULA(B1:B5)", "\ufeff+cmd"],
  ];

  const stdinRes = runCli(
    ["--dry-run", "--numeric-cols", "1", "--allow-formula-cols", "2"],
    { input: JSON.stringify(payload) }
  );
  assert.equal(stdinRes.status, 0, stdinRes.stderr);
  assert.deepEqual(JSON.parse(stdinRes.stdout), [
    ["Em đã fix ạ", "-259949", "=SUM(A1:A2)", "'\u200b=HYPERLINK(\"https://evil\",\"x\")"],
    ["'  =1+1", "-100", "=ARRAYFORMULA(B1:B5)", "'\ufeff+cmd"],
  ]);

  const inputPath = path.join(TEMP_DIR, "rows.json");
  fs.writeFileSync(inputPath, `\uFEFF${JSON.stringify(payload)}`, "utf8");
  const fileRes = runCli(["--dry-run", "--input", inputPath, "--numeric-cols=1", "--allow-formula-cols=2"]);
  assert.equal(fileRes.status, 0, fileRes.stderr);
  assert.deepEqual(JSON.parse(fileRes.stdout), JSON.parse(stdinRes.stdout));
});

test("CLI invokes fake orca with --values-file - and neutralized stdin across write, append, and upsert modes", () => {
  // 1. write mode via --orca-bin
  fs.rmSync(CAPTURE_FILE, { force: true });
  const writeRows = [["=EVIL()", "Fixed", "  +cmd"]];
  const writeRes = runCli(
    [
      "--mode",
      "write",
      "--sheet",
      "sheet_123",
      "--tab",
      "Feedback",
      "--range",
      "D2:F2",
      "--account",
      "dev@example.com",
      "--orca-bin",
      FAKE_ORCA,
      "--json",
    ],
    {
      input: JSON.stringify(writeRows),
      env: { FAKE_ORCA_CAPTURE: CAPTURE_FILE },
    }
  );
  assert.equal(writeRes.status, 0, writeRes.stderr);
  assert.deepEqual(JSON.parse(writeRes.stdout), { ok: true, updatedRows: 1 });
  const writeCap = JSON.parse(fs.readFileSync(CAPTURE_FILE, "utf8"));
  assert.deepEqual(writeCap.args, [
    "sheets",
    "write",
    "sheet_123",
    "--tab",
    "Feedback",
    "--range",
    "D2:F2",
    "--values-file",
    "-",
    "--account",
    "dev@example.com",
    "--json",
  ]);
  assert.ok(!writeCap.args.includes("--values"));
  assert.deepEqual(JSON.parse(writeCap.stdin), [["'=EVIL()", "Fixed", "'  +cmd"]]);

  // 2. append mode via ORCA_CLI_COMMAND env + --numeric-cols
  fs.rmSync(CAPTURE_FILE, { force: true });
  const appendRows = [["Item A", "-259949", "-not-a-number"]];
  const appendRes = runCli(
    ["--mode", "append", "--sheet", "sheet_456", "--tab", "Ledger", "--numeric-cols", "1,2"],
    {
      input: JSON.stringify(appendRows),
      env: { ORCA_CLI_COMMAND: FAKE_ORCA, FAKE_ORCA_CAPTURE: CAPTURE_FILE },
    }
  );
  assert.equal(appendRes.status, 0, appendRes.stderr);
  const appendCap = JSON.parse(fs.readFileSync(CAPTURE_FILE, "utf8"));
  assert.deepEqual(appendCap.args, ["sheets", "append", "sheet_456", "--tab", "Ledger", "--values-file", "-"]);
  assert.deepEqual(JSON.parse(appendCap.stdin), [["Item A", "-259949", "'-not-a-number"]]);

  // 3. upsert mode with --key, --allow-formula-cols, --formulas
  fs.rmSync(CAPTURE_FILE, { force: true });
  const upsertRows = [["ID-1", "\ufeff+cmd", "=SUM(A2:A10)"]];
  const upsertRes = runCli(
    [
      "--mode",
      "upsert",
      "--sheet",
      "sheet_789",
      "--key",
      "OrderID",
      "--allow-formula-cols",
      "2",
      "--formulas",
      "--orca-bin",
      FAKE_ORCA,
    ],
    {
      input: JSON.stringify(upsertRows),
      env: { FAKE_ORCA_CAPTURE: CAPTURE_FILE },
    }
  );
  assert.equal(upsertRes.status, 0, upsertRes.stderr);
  const upsertCap = JSON.parse(fs.readFileSync(CAPTURE_FILE, "utf8"));
  assert.deepEqual(upsertCap.args, [
    "sheets",
    "upsert",
    "sheet_789",
    "--key",
    "OrderID",
    "--values-file",
    "-",
    "--formulas",
  ]);
  assert.deepEqual(JSON.parse(upsertCap.stdin), [["ID-1", "'\ufeff+cmd", "=SUM(A2:A10)"]]);

  // 4. Propagates non-zero exit code and stderr from orca CLI
  const failRes = runCli(
    ["--mode", "append", "--sheet", "sheet_err", "--orca-bin", FAKE_ORCA],
    {
      input: JSON.stringify([["ok"]]),
      env: { FAKE_ORCA_EXIT: "3", FAKE_ORCA_STDERR: "google_not_connected\n" },
    }
  );
  assert.equal(failRes.status, 3);
  assert.match(failRes.stderr, /google_not_connected/);
});

test("CLI rejects invalid input shapes and invalid flags without calling orca", () => {
  const sentinelCapture = path.join(TEMP_DIR, "should-not-exist.json");
  const badInputs = [
    ["{}", "not-2d object"],
    ['["a","b"]', "1D array"],
    ['[["ok"],"bad"]', "mixed 2D array"],
    ["{bad json", "malformed JSON"],
    ["   ", "empty stdin"],
  ];

  for (const [raw, label] of badInputs) {
    const res = runCli(["--dry-run"], { input: raw });
    assert.notEqual(res.status, 0, `expected non-zero exit for ${label}`);
  }

  const badFlagSets = [
    ["--mode", "write", "--sheet", "s1", "--orca-bin", FAKE_ORCA], // missing --range
    ["--mode", "upsert", "--sheet", "s1", "--orca-bin", FAKE_ORCA], // missing --key
    ["--mode", "delete", "--sheet", "s1", "--orca-bin", FAKE_ORCA], // invalid mode
    ["--dry-run", "--numeric-cols", "-1"], // negative col index
    ["--dry-run", "--allow-formula-cols", "abc"], // non-int col index
    ["--unknown-flag"],
  ];

  for (const args of badFlagSets) {
    const res = runCli(args, {
      input: '[["ok"]]',
      env: { FAKE_ORCA_CAPTURE: sentinelCapture },
    });
    assert.notEqual(res.status, 0, `expected non-zero exit for args: ${args.join(" ")}`);
    assert.equal(fs.existsSync(sentinelCapture), false, "fake orca must not run on invalid CLI args");
  }
});
