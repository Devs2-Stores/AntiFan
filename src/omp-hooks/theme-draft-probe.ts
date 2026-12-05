/**
 * The decision "may this shell line run a theme command?", shared by everything that carries a
 * keystroke to a shell: the edit-guard hook (the bash tool) and the Manager (`terminal.write`).
 *
 * Solo Dev Local + 3 live-data safety belts (owner policy 2026-12-05): the gate reads the line
 * (`planSoloDevThemeLine`, `theme-push-policy.ts`) and decides in memory. It spawns no CLI, reads no
 * Leader registry and needs no terminal id; the only refusals are the three belts (a push without
 * `--nodelete`, a push that would send `config/settings_data.json` unnamed, and `theme delete` /
 * `--force` / `--prune` / `logout`).
 *
 * It decides only; the caller writes its own audit rows. Free of Electron and Manager imports on
 * purpose: the hook bundle ships it. The `run*` helpers stay for the settings_data pre-write fetch.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { planSoloDevThemeLine } from "./theme-push-policy";
import { APPROVAL_SELF_CODE, APPROVAL_SELF_REASON, namesApprovalStore, type PushApprovalContext, type PushApprovalUse } from "./theme-push-approval";


/** Shell command prefix that runs the Haravan CLI; tests and non-PATH installs override it. */
export const HRV_COMMAND_ENV = "ANTIFAN_HRV_COMMAND";
/** Shell command prefix that runs the Shopify CLI; tests and non-PATH installs override it. */
export const SHOPIFY_COMMAND_ENV = "ANTIFAN_SHOPIFY_COMMAND";
/** Shell command prefix that runs the Sapo CLI; tests and non-PATH installs override it. */
export const SAPO_COMMAND_ENV = "ANTIFAN_SAPO_COMMAND";

export interface HrvRun {
  /** Combined stdout+stderr (capped), or null when the CLI never ran to completion. */
  output: string | null;
  exitCode: number | null;
  /** Why `output` is null: spawn error or timeout. */
  failure: string;
}

/**
 * The text of a thrown value, without letting the value decide whether the caller can
 * report. A null-prototype object, a throwing `message` getter or a hostile `toString`
 * all reach here from the same place a refusal is being built.
 */
export function describeError(err: unknown): string {
  try {
    if (err instanceof Error && typeof err.message === "string") return err.message;
  } catch {
    /* a throwing message getter falls through to the coercion below */
  }
  try {
    return String(err);
  } catch {
    try {
      return Object.prototype.toString.call(err);
    } catch {
      return "unprintable error";
    }
  }
}

/**
 * Stops the probe and everything it started. `shell: true` runs the CLI under `cmd.exe` /
 * `sh`; `child.kill()` ends only that shell on Windows and leaves `hrv` (node) running past
 * the timeout, so the tree is taken down instead: `taskkill /T /F` on Windows, the process
 * group elsewhere (the probe is spawned as a group leader there). The plain kill is the
 * fallback when the tree kill itself cannot run.
 */
function killProbeTree(child: ChildProcess): void {
  const pid = child.pid;
  const plainKill = () => {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  };
  if (pid === undefined) return plainKill();
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.on("error", plainKill);
      killer.on("close", (code) => {
        if (code !== 0) plainKill();
      });
    } catch {
      plainKill();
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    plainKill();
  }
}

/**
 * `<cli> <args>` in `cwd`, where `<cli>` is the value of `envName` or `fallback`. One shell line
 * (a `.cmd` shim on Windows needs the shell), so callers must interpolate only values they
 * validated as plain tokens.
 */
function runCli(envName: string, fallback: string, cwd: string, args: string, timeoutMs: number): Promise<HrvRun> {
  const { promise, resolve } = Promise.withResolvers<HrvRun>();
  const command = (process.env[envName] ?? "").trim() || fallback;
  let output = "";
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  const finish = (run: HrvRun) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(run);
  };
  try {
    const child = spawn(`${command} ${args}`, {
      cwd,
      shell: true,
      windowsHide: true,
      // A group leader off Windows, so the timeout can end the whole group.
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const collect = (chunk: Buffer) => {
      if (output.length < 16_384) output += chunk.toString("utf8");
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("error", (err) => finish({ output: null, exitCode: null, failure: describeError(err) }));
    child.on("close", (code) => finish({ output, exitCode: code, failure: "" }));
    timer = setTimeout(() => {
      killProbeTree(child);
      finish({ output: null, exitCode: null, failure: `timed out after ${timeoutMs} ms` });
    }, timeoutMs);
  } catch (err) {
    finish({ output: null, exitCode: null, failure: describeError(err) });
  }
  return promise;
}

/** `hrv <args>` in `cwd`; see `runCli`. */
export function runHrv(cwd: string, args: string, timeoutMs: number): Promise<HrvRun> {
  return runCli(HRV_COMMAND_ENV, "hrv", cwd, args, timeoutMs);
}

/** `shopify <args>` in `cwd`; see `runCli`. */
export function runShopify(cwd: string, args: string, timeoutMs: number): Promise<HrvRun> {
  return runCli(SHOPIFY_COMMAND_ENV, "shopify", cwd, args, timeoutMs);
}

/** `sapo <args>` in `cwd`; see `runCli`. */
export function runSapo(cwd: string, args: string, timeoutMs: number): Promise<HrvRun> {
  return runCli(SAPO_COMMAND_ENV, "sapo", cwd, args, timeoutMs);
}




export function lastOutputLine(output: string): string {
  const lines = output
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\(node:\d+\)|^\(Use `node/.test(line));
  return lines[lines.length - 1] ?? "(no output)";
}


export type ThemeGateOutcome =
  /** The line runs no theme CLI. */
  | { decision: "pass" }
  /** Every theme command in the line may run. `verified` stays empty (no probe runs); `approved` is kept for old push-approval audit rows. */
  | { decision: "allow"; verified: string[]; approved?: PushApprovalUse[] }
  | { decision: "block"; code: string; reason: string; command: string };

/**
 * Gate one shell line. `cwd` is the folder the line runs in; a `cd` / `Set-Location` before the
 * command moves it. `timeoutMs`, `assumeDirChanged` and `approval` are accepted so callers keep
 * their signature: Solo Dev runs no probe, trusts the `cd` words it reads, and has no live-push
 * approval to claim.
 */
export async function gateThemeLine(o: {
  text: string;
  cwd: string;
  timeoutMs?: number;
  assumeDirChanged?: boolean;
  approval?: PushApprovalContext;
}): Promise<ThemeGateOutcome> {
  if (namesApprovalStore(o.text)) {
    return { decision: "block", code: APPROVAL_SELF_CODE, reason: APPROVAL_SELF_REASON, command: o.text.slice(0, 200) };
  }
  const plan = planSoloDevThemeLine(o.text, { cwd: o.cwd });
  if (plan.decision === "none") return { decision: "pass" };
  if (plan.decision === "block") return { decision: "block", code: plan.code, reason: plan.reason, command: plan.command };
  return { decision: "allow", verified: [] };
}
