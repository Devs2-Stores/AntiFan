#!/usr/bin/env node
/**
 * Install the AntiFan Antigravity (agy) lifecycle & leader-guard hook into the
 * Gemini/agy config directory (`~/.gemini/config` by default, or `AGY_CONFIG_DIR`
 * / `--config-dir <dir>`).
 *
 *   node scripts/install-agy-hooks.mjs --check     # compare script + hooks.json block, no writes
 *   node scripts/install-agy-hooks.mjs --install   # atomic install + backup + manifest
 *   node scripts/install-agy-hooks.mjs --rollback  # restore backups
 *
 * Registers the `antifan-leader-guard` block in `<configDir>/hooks.json` covering
 * PreInvocation, PostInvocation, PreToolUse (*), PostToolUse (*), and Stop, while
 * preserving every sibling block (such as `orca-status`, `superpowers-bootstrap`,
 * and `append-theme-safety-note`).
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const AGY_HOOK_SOURCE_REL = "src/agy-hooks/antifan-leader-guard-agy.mjs";
export const AGY_HOOK_FILENAME = "antifan-leader-guard-agy.mjs";
export const AGY_HOOKS_BLOCK_KEY = "antifan-leader-guard";
export const DEFAULT_AGY_HOOK_RUNTIME = "bun";

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function resolveAgyConfigDir({ configDir, env = process.env } = {}) {
  if (typeof configDir === "string" && configDir.trim()) return path.resolve(configDir.trim());
  if (typeof env.AGY_CONFIG_DIR === "string" && env.AGY_CONFIG_DIR.trim()) {
    return path.resolve(env.AGY_CONFIG_DIR.trim());
  }
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();
  return path.join(path.resolve(home), ".gemini", "config");
}

function formatHookCommand(runtime, scriptPath, eventName) {
  const normalized = scriptPath.replace(/\\/g, "/");
  const quoted = /\s/.test(normalized) ? `"${normalized}"` : normalized;
  return eventName ? `${runtime} ${quoted} --event ${eventName}` : `${runtime} ${quoted}`;
}

export function buildAgyHooksBlock(scriptPath, runtime = DEFAULT_AGY_HOOK_RUNTIME) {
  const cmdFor = (eventName) => formatHookCommand(runtime, scriptPath, eventName);
  return {
    PreInvocation: [
      {
        type: "command",
        command: cmdFor("PreInvocation"),
        timeout: 5,
      },
    ],
    PostInvocation: [
      {
        type: "command",
        command: cmdFor("PostInvocation"),
        timeout: 5,
      },
    ],
    PreToolUse: [
      {
        matcher: "*",
        hooks: [
          {
            type: "command",
            command: cmdFor("PreToolUse"),
            timeout: 10,
          },
        ],
      },
    ],
    PostToolUse: [
      {
        matcher: "*",
        hooks: [
          {
            type: "command",
            command: cmdFor("PostToolUse"),
            timeout: 5,
          },
        ],
      },
    ],
    Stop: [
      {
        type: "command",
        command: cmdFor("Stop"),
        timeout: 10,
      },
    ],
  };
}

function atomicWriteText(targetPath, text) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  try {
    fs.writeFileSync(tmpPath, text, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

function readHooksJsonStrict(hooksJsonPath) {
  if (!fs.existsSync(hooksJsonPath)) return { exists: false, data: {} };
  const raw = fs.readFileSync(hooksJsonPath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`cannot parse ${hooksJsonPath}: ${err?.message ?? err}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${hooksJsonPath} must contain a JSON object`);
  }
  return { exists: true, data: parsed };
}

function pathsFor(configDir) {
  const hooksDir = path.join(configDir, "hooks");
  return {
    configDir,
    hooksDir,
    sourcePath: path.join(ROOT, AGY_HOOK_SOURCE_REL),
    targetPath: path.join(hooksDir, AGY_HOOK_FILENAME),
    hooksJsonPath: path.join(configDir, "hooks.json"),
    manifestPath: path.join(hooksDir, ".antifan-agy-hooks.json"),
  };
}

export function checkAgyHooks({ configDir, runtime = DEFAULT_AGY_HOOK_RUNTIME, env = process.env } = {}) {
  const dir = resolveAgyConfigDir({ configDir, env });
  const p = pathsFor(dir);
  if (!fs.existsSync(p.sourcePath)) {
    throw new Error(`missing hook source: ${AGY_HOOK_SOURCE_REL}`);
  }
  const sourceText = fs.readFileSync(p.sourcePath, "utf8");
  const sourceHash = sha256(sourceText);

  let scriptState = "IN_SYNC";
  if (!fs.existsSync(p.targetPath)) {
    scriptState = "MISSING";
  } else {
    const installedText = fs.readFileSync(p.targetPath, "utf8");
    if (sha256(installedText) !== sourceHash) scriptState = "STALE";
  }

  const expectedBlock = buildAgyHooksBlock(p.targetPath, runtime);
  let hooksJsonState = "IN_SYNC";
  if (!fs.existsSync(p.hooksJsonPath)) {
    hooksJsonState = "MISSING";
  } else {
    const { data } = readHooksJsonStrict(p.hooksJsonPath);
    const currentBlock = data[AGY_HOOKS_BLOCK_KEY];
    if (!currentBlock) hooksJsonState = "MISSING";
    else if (JSON.stringify(currentBlock) !== JSON.stringify(expectedBlock)) hooksJsonState = "STALE";
  }

  const ok = scriptState === "IN_SYNC" && hooksJsonState === "IN_SYNC";
  return {
    ok,
    code: ok ? 0 : 1,
    scriptState,
    hooksJsonState,
    targetPath: p.targetPath,
    hooksJsonPath: p.hooksJsonPath,
    sha256: sourceHash,
  };
}

export function installAgyHooks({ configDir, runtime = DEFAULT_AGY_HOOK_RUNTIME, env = process.env } = {}) {
  const dir = resolveAgyConfigDir({ configDir, env });
  const p = pathsFor(dir);
  if (!fs.existsSync(p.sourcePath)) {
    throw new Error(`missing hook source: ${AGY_HOOK_SOURCE_REL}`);
  }

  // Validate existing hooks.json before touching anything so a malformed config never gets overwritten.
  const hooksJson = readHooksJsonStrict(p.hooksJsonPath);
  const sourceText = fs.readFileSync(p.sourcePath, "utf8");
  const sourceHash = sha256(sourceText);
  const expectedBlock = buildAgyHooksBlock(p.targetPath, runtime);

  fs.mkdirSync(p.hooksDir, { recursive: true });
  if (fs.existsSync(p.targetPath)) {
    fs.copyFileSync(p.targetPath, `${p.targetPath}.bak`);
  }
  atomicWriteText(p.targetPath, sourceText);

  if (hooksJson.exists) {
    fs.copyFileSync(p.hooksJsonPath, `${p.hooksJsonPath}.bak`);
  }
  const updatedHooksJson = {
    ...hooksJson.data,
    [AGY_HOOKS_BLOCK_KEY]: expectedBlock,
  };
  atomicWriteText(p.hooksJsonPath, `${JSON.stringify(updatedHooksJson, null, 2)}\n`);

  const manifest = {
    schema: 1,
    installedAt: new Date().toISOString(),
    repoRoot: ROOT,
    node: process.version,
    runtime,
    source: AGY_HOOK_SOURCE_REL,
    target: p.targetPath,
    sha256: sourceHash,
    hooksJsonPath: p.hooksJsonPath,
    hooksBlockKey: AGY_HOOKS_BLOCK_KEY,
  };
  atomicWriteText(p.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  return {
    ok: true,
    code: 0,
    targetPath: p.targetPath,
    hooksJsonPath: p.hooksJsonPath,
    manifestPath: p.manifestPath,
    sha256: sourceHash,
  };
}

export function rollbackAgyHooks({ configDir, env = process.env } = {}) {
  const dir = resolveAgyConfigDir({ configDir, env });
  const p = pathsFor(dir);

  let scriptAction = "NO_BACKUP";
  const scriptBak = `${p.targetPath}.bak`;
  if (fs.existsSync(scriptBak)) {
    fs.copyFileSync(scriptBak, p.targetPath);
    scriptAction = "RESTORED";
  } else if (fs.existsSync(p.targetPath)) {
    fs.renameSync(p.targetPath, `${p.targetPath}.discarded`);
    scriptAction = "DISCARDED";
  }

  let hooksJsonAction = "NO_BACKUP";
  const hooksJsonBak = `${p.hooksJsonPath}.bak`;
  if (fs.existsSync(hooksJsonBak)) {
    fs.copyFileSync(hooksJsonBak, p.hooksJsonPath);
    hooksJsonAction = "RESTORED";
  } else if (fs.existsSync(p.hooksJsonPath)) {
    const { data } = readHooksJsonStrict(p.hooksJsonPath);
    if (Object.prototype.hasOwnProperty.call(data, AGY_HOOKS_BLOCK_KEY)) {
      const next = { ...data };
      delete next[AGY_HOOKS_BLOCK_KEY];
      atomicWriteText(p.hooksJsonPath, `${JSON.stringify(next, null, 2)}\n`);
      hooksJsonAction = "BLOCK_REMOVED";
    }
  }

  return {
    ok: true,
    code: 0,
    scriptAction,
    hooksJsonAction,
    targetPath: p.targetPath,
    hooksJsonPath: p.hooksJsonPath,
    manifestPath: p.manifestPath,
  };
}

function parseCliArgs(argv) {
  let mode = "check";
  let configDir = null;
  let runtime = process.env.AGY_HOOK_RUNTIME?.trim() || DEFAULT_AGY_HOOK_RUNTIME;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--install") mode = "install";
    else if (arg === "--rollback") mode = "rollback";
    else if (arg === "--check") mode = "check";
    else if (arg === "--config-dir") {
      if (i + 1 >= argv.length) throw new Error("--config-dir requires a path");
      configDir = argv[++i];
    } else if (arg === "--runtime") {
      if (i + 1 >= argv.length) throw new Error("--runtime requires a value");
      runtime = argv[++i];
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { mode, configDir, runtime };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.mode === "install") {
      const res = installAgyHooks(opts);
      console.log(`agy-hook         INSTALLED       ${res.targetPath}  sha256=${res.sha256.slice(0, 12)}`);
      console.log(`hooks.json       UPDATED         ${res.hooksJsonPath}  block=${AGY_HOOKS_BLOCK_KEY}`);
      console.log(`manifest: ${res.manifestPath}`);
      process.exit(res.code);
    } else if (opts.mode === "rollback") {
      const res = rollbackAgyHooks(opts);
      console.log(`agy-hook         ${res.scriptAction.padEnd(15)} ${res.targetPath}`);
      console.log(`hooks.json       ${res.hooksJsonAction.padEnd(15)} ${res.hooksJsonPath}`);
      process.exit(res.code);
    } else {
      const res = checkAgyHooks(opts);
      console.log(`agy-hook         ${res.scriptState.padEnd(15)} ${res.targetPath}`);
      console.log(`hooks.json       ${res.hooksJsonState.padEnd(15)} ${res.hooksJsonPath}`);
      if (!res.ok) {
        console.log("\nAgy hook not in sync - run: node scripts/install-agy-hooks.mjs --install");
      }
      process.exit(res.code);
    }
  } catch (error) {
    console.error(`[install-agy-hooks] failed: ${error?.message ?? error}`);
    process.exit(2);
  }
}
