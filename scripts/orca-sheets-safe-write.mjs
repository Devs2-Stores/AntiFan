#!/usr/bin/env node
/**
 * Safe Google Sheets writer via `orca sheets write|append|upsert --values-file -`.
 * Neutralizes spreadsheet formula injection (AGENTS.md §1.F rule 4) with full
 * parity to `E:/Work/skills/evals/lib/sheet-formula-neutralizer.mjs`.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// Leading whitespace and C0/Unicode invisible characters can hide the trigger from a naive first-char check.
export const LEADING_IGNORABLE =
  /^[\s\u0000-\u001f\u007f\u00a0\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\ufeff]*/;
export const FORMULA_TRIGGERS = new Set(["=", "+", "-", "@"]);
export const PLAIN_NUMBER = /^[-+]?(\d+([.,]\d+)*|[.,]\d+)$/;

const VALID_MODES = new Set(["write", "append", "upsert"]);

export function neutralizeSheetFormula(value, { numeric = false } = {}) {
  if (typeof value !== "string") return value;
  if (value.startsWith("'")) return value;
  const lead = LEADING_IGNORABLE.exec(value)?.[0] ?? "";
  const rest = value.slice(lead.length);
  if (!rest || !FORMULA_TRIGGERS.has(rest[0])) return value;
  if (numeric && PLAIN_NUMBER.test(value.trim())) return value;
  return `'${value}`;
}

export function neutralizeSheetRow(row, opts = {}) {
  if (!Array.isArray(row)) {
    throw new TypeError("Sheet row must be an array.");
  }
  return row.map((value) => neutralizeSheetFormula(value, opts));
}

export function neutralizeSheetRows(rows, { numericCols = new Set(), allowFormulaCols = new Set() } = {}) {
  if (!Array.isArray(rows) || !rows.every((row) => Array.isArray(row))) {
    throw new TypeError("Input must be a JSON 2D array of rows (Array<Array<unknown>>).");
  }
  return rows.map((row) =>
    row.map((cell, colIdx) => {
      if (allowFormulaCols.has(colIdx)) return cell;
      return neutralizeSheetFormula(cell, { numeric: numericCols.has(colIdx) });
    })
  );
}

export function usageText() {
  return [
    "Usage:",
    "  node scripts/orca-sheets-safe-write.mjs --dry-run [--input <file>] [--numeric-cols 0,2] [--allow-formula-cols 3]",
    "  node scripts/orca-sheets-safe-write.mjs --mode <write|append|upsert> --sheet <spreadsheetId> [--tab <tabName>] [--range <A1>] [--key <colName>] [--account <email>] [--numeric-cols <idx,...>] [--allow-formula-cols <idx,...>] [--formulas] [--input <file>] [--orca-bin <path>] [--json]",
    "",
    "Options:",
    "  --input <path>               Read 2D JSON array from file instead of stdin",
    "  --numeric-cols <idx,...>     0-based column indexes where valid +/- numbers stay unquoted",
    "  --allow-formula-cols <i,...> 0-based column indexes where formulas are kept intentionally",
    "  --dry-run                    Print neutralized 2D JSON array to stdout without calling orca",
    "  --mode <write|append|upsert> Target `orca sheets` subcommand",
    "  --sheet <spreadsheetId>      Google Spreadsheet ID",
    "  --tab <tabName>              Target sheet tab name",
    "  --range <A1>                 Cell range (required when --mode write)",
    "  --key <colName>              Key header or column letter (required when --mode upsert)",
    "  --account <email>            Connected Google account email",
    "  --formulas                   Forward --formulas to `orca sheets`",
    "  --orca-bin <path>            Override Orca CLI binary (default: ORCA_CLI_COMMAND or 'orca')",
    "  --json                       Forward --json to `orca sheets`",
    "  -h, --help                   Show this help message",
  ].join("\n");
}

function parseColList(raw, flagName, target) {
  const value = String(raw ?? "").trim();
  if (!value) {
    throw new Error(`${flagName} requires a comma-separated list of non-negative column indexes.`);
  }
  for (const part of value.split(",")) {
    const trimmed = part.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`Invalid column index '${part}' in ${flagName}; expected non-negative integer.`);
    }
    target.add(Number(trimmed));
  }
}

export function parseArgs(argv) {
  const opts = {
    help: false,
    dryRun: false,
    input: "",
    mode: "",
    sheet: "",
    tab: "",
    range: "",
    key: "",
    account: "",
    formulas: false,
    orcaBin: "",
    json: false,
    numericCols: new Set(),
    allowFormulaCols: new Set(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    if (arg === "--formulas") {
      opts.formulas = true;
      continue;
    }
    if (arg === "--json") {
      opts.json = true;
      continue;
    }

    let flag = arg;
    let inlineVal;
    const eqAt = arg.indexOf("=");
    if (arg.startsWith("--") && eqAt !== -1) {
      flag = arg.slice(0, eqAt);
      inlineVal = arg.slice(eqAt + 1);
    }

    const readValue = () => {
      if (inlineVal !== undefined) return inlineVal;
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${flag}.`);
      }
      i += 1;
      return argv[i];
    };

    switch (flag) {
      case "--input":
        opts.input = readValue();
        break;
      case "--numeric-cols":
        parseColList(readValue(), "--numeric-cols", opts.numericCols);
        break;
      case "--allow-formula-cols":
        parseColList(readValue(), "--allow-formula-cols", opts.allowFormulaCols);
        break;
      case "--mode":
        opts.mode = readValue().trim();
        break;
      case "--sheet":
        opts.sheet = readValue();
        break;
      case "--tab":
        opts.tab = readValue();
        break;
      case "--range":
        opts.range = readValue();
        break;
      case "--key":
        opts.key = readValue();
        break;
      case "--account":
        opts.account = readValue();
        break;
      case "--orca-bin":
        opts.orcaBin = readValue();
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.help && !opts.dryRun) {
    if (!VALID_MODES.has(opts.mode)) {
      throw new Error("--mode must be one of: write, append, upsert (unless --dry-run is set).");
    }
    if (!opts.sheet.trim()) {
      throw new Error("--sheet <spreadsheetId> is required.");
    }
    if (opts.mode === "write" && !opts.range.trim()) {
      throw new Error("--range <A1> is required when --mode write.");
    }
    if (opts.mode === "upsert" && !opts.key.trim()) {
      throw new Error("--key <colName> is required when --mode upsert.");
    }
  }

  return opts;
}

export function buildOrcaSheetsArgs(opts) {
  const args = ["sheets", opts.mode, opts.sheet];
  if (opts.mode === "upsert" && opts.key) {
    args.push("--key", opts.key);
  }
  if (opts.tab) {
    args.push("--tab", opts.tab);
  }
  if (opts.mode === "write" && opts.range) {
    args.push("--range", opts.range);
  }
  args.push("--values-file", "-");
  if (opts.formulas) {
    args.push("--formulas");
  }
  if (opts.account) {
    args.push("--account", opts.account);
  }
  if (opts.json) {
    args.push("--json");
  }
  return args;
}

export function invokeOrcaSheets(opts, serializedJson) {
  const bin = opts.orcaBin?.trim() || process.env.ORCA_CLI_COMMAND?.trim() || "orca";
  const args = buildOrcaSheetsArgs(opts);
  const spawnCmd = /\.(?:mjs|cjs|js)$/i.test(bin) ? process.execPath : bin;
  const spawnArgs = /\.(?:mjs|cjs|js)$/i.test(bin) ? [bin, ...args] : args;

  return spawnSync(spawnCmd, spawnArgs, {
    input: serializedJson,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
}

function readInputJson(inputPath) {
  const raw = inputPath
    ? fs.readFileSync(inputPath, "utf8")
    : fs.readFileSync(0, "utf8");
  const clean = raw.replace(/^\uFEFF/, "").trim();
  if (!clean) {
    throw new Error("Input JSON is empty; expected a 2D array of rows.");
  }
  return JSON.parse(clean);
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${usageText()}\n`);
    return 2;
  }

  if (opts.help) {
    process.stdout.write(`${usageText()}\n`);
    return 0;
  }

  let rows;
  try {
    rows = readInputJson(opts.input);
  } catch (err) {
    process.stderr.write(`Failed to read JSON input: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  let neutralized;
  try {
    neutralized = neutralizeSheetRows(rows, {
      numericCols: opts.numericCols,
      allowFormulaCols: opts.allowFormulaCols,
    });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const serialized = JSON.stringify(neutralized);
  if (opts.dryRun) {
    process.stdout.write(`${serialized}\n`);
    return 0;
  }

  const result = invokeOrcaSheets(opts, serialized);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) {
    process.stderr.write(`Failed to run orca CLI: ${result.error.message}\n`);
    return 1;
  }
  return typeof result.status === "number" ? result.status : 1;
}

const isMain =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}
