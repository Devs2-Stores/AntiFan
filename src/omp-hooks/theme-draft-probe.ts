/**
 * The decision "may this shell line run a theme command from a Leader's worker?", shared by
 * everything that carries a worker's keystrokes to a shell: the edit-guard hook (the bash
 * tool) and the Manager (`terminal.write`). One module owns classify -> find the binding ->
 * `hrv theme info -j` -> verdict, so both entry points apply the same classification.
 *
 * It decides only; the caller decides whether the caller is a worker, and writes its own
 * audit rows. Free of Electron and Manager imports on purpose: the hook bundle ships it.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { findBindingRoot, findSapoBindingRoot, readSapoBoundThemeId, resolveShopIdentity } from "./theme-paths";
import {
  classifyThemeLine,
  draftVerdict,
  parseSapoThemeInfo,
  parseShopifyThemeList,
  parseThemeInfo,
  planWorkerThemeCommand,
  sapoBoundVerdict,
  shopifyDraftVerdict,
  THEME_PUSH_CODES,
} from "./theme-push-policy";
import {
  APPROVAL_SELF_CODE,
  APPROVAL_SELF_REASON,
  approvalHint,
  claimPushApproval,
  namesApprovalStore,
  parseApprovedPush,
  type PushApprovalContext,
  type PushApprovalUse,
} from "./theme-push-approval";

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



/**
 * One probe attempt, retried once after a short backoff when the CLI could not answer in time at
 * all: a loaded host makes a correct theme look unverifiable, and the push rules must not read a
 * slow machine as a wrong binding. A run that produced output (any exit code, any error text) is a
 * definitive answer and is never retried; a probe that still cannot answer after the retry stays a
 * refusal, never a pass.
 */
async function runProbeWithRetry(runner: (cwd: string, args: string, timeoutMs: number) => Promise<HrvRun>, cwd: string, args: string, timeoutMs: number): Promise<HrvRun> {
  const first = await runner(cwd, args, timeoutMs);
  if (first.output !== null || !/timed out/.test(first.failure)) return first;
  const { promise: backoff, resolve: endBackoff } = Promise.withResolvers<void>();
  setTimeout(endBackoff, 750);
  await backoff;
  const second = await runner(cwd, args, timeoutMs);
  if (second.output !== null || second.failure === first.failure) {
    return second.output !== null ? second : { ...second, failure: `${second.failure} (first attempt also timed out, retried once)` };
  }
  return second;
}

/**
 * Environment variables the Shopify CLI reads in place of the flags a worker may not pass to
 * `theme push` (live, publish, create, development, force, legacy upload, environment, token). A
 * line that looks scoped on the command line would still act on them, so one set in this process
 * stops the push.
 */
const SHOPIFY_PUSH_ENV_OVERRIDES = [
  "SHOPIFY_FLAG_LIVE",
  "SHOPIFY_FLAG_ALLOW_LIVE",
  "SHOPIFY_FLAG_PUBLISH",
  "SHOPIFY_FLAG_UNPUBLISHED",
  "SHOPIFY_FLAG_DEVELOPMENT",
  "SHOPIFY_FLAG_FORCE",
  "SHOPIFY_FLAG_STABLE",
  "SHOPIFY_FLAG_ENVIRONMENT",
  "SHOPIFY_CLI_THEME_TOKEN",
];

export function lastOutputLine(output: string): string {
  const lines = output
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\(node:\d+\)|^\(Use `node/.test(line));
  return lines[lines.length - 1] ?? "(no output)";
}

export type ThemeGateOutcome =
  /** The line names no theme CLI. */
  | { decision: "pass" }
  /** Every theme command in the line may run; `verified` lists the sync commands the login check (`hrv theme info -j` reported the bound theme id / `shopify theme list` proved a draft) cleared. */
  | { decision: "allow"; verified: string[]; approved?: PushApprovalUse[] }
  | { decision: "block"; code: string; reason: string; command: string };

/**
 * Gate one shell line of a worker. `cwd` is the folder the line will run in;
 * `assumeDirChanged` says the shell was moved by an earlier line, so the binding found
 * from `cwd` cannot be trusted and any sync action is unverifiable. `timeoutMs` bounds each
 * draft probe (`hrv theme info -j`, `shopify theme list`); a probe that cannot answer in time is a refusal, never a pass.
 * `approval` is the older Leader approval of a push to the LIVE theme (`theme-push-approval.ts`).
 * A push to the bound theme no longer draws `REFUSED_THEME_PUSH_LIVE` (live or copy alike), so
 * the claim below is not reached by today's rules and a recorded approval simply expires
 * unspent; the branch stays so an old `approve-push` record and its audit rows keep working.
 */
export async function gateThemeLine(o: {
  text: string;
  cwd: string;
  timeoutMs: number;
  assumeDirChanged?: boolean;
  approval?: PushApprovalContext;
}): Promise<ThemeGateOutcome> {
  if (namesApprovalStore(o.text)) {
    return { decision: "block", code: APPROVAL_SELF_CODE, reason: APPROVAL_SELF_REASON, command: o.text.slice(0, 200) };
  }
  const line = classifyThemeLine(o.text, { assumeDirChanged: o.assumeDirChanged });
  if (line.decision === "none") return { decision: "pass" };
  if (line.decision === "block") {
    return { decision: "block", code: line.code, reason: line.reason, command: line.command };
  }
  const bindingRoot = findBindingRoot(o.cwd);
  const identity = bindingRoot === null ? null : resolveShopIdentity(bindingRoot);
  const boundThemeId = identity && identity.source !== "sapo_cli_local" ? identity.themeId : null;
  // Only the CLI's own binding file names the org `hrv select` may pick; a workspace-context fallback does not.
  const boundOrgId = identity?.source === "cli_local" ? identity.orgId : null;
  const sapoRoot = findSapoBindingRoot(o.cwd);
  const sapoBoundThemeId = sapoRoot === null ? null : readSapoBoundThemeId(sapoRoot);
  const verified: string[] = [];
  const approved: PushApprovalUse[] = [];
  for (const cmd of line.commands) {
    const plan = planWorkerThemeCommand(cmd, cmd.cli === "sapo" ? sapoBoundThemeId : boundThemeId, boundOrgId);
    let verdict: { decision: "allow" } | { decision: "block"; code: string; reason: string };
    if (plan.decision === "verify-draft" && bindingRoot !== null) {
      const run = await runProbeWithRetry(runHrv, bindingRoot, "theme info -j", o.timeoutMs);
      const info = run.output === null || run.exitCode !== 0 ? null : parseThemeInfo(run.output);
      const detail =
        run.output === null ? run.failure : run.exitCode !== 0 ? `exit ${run.exitCode ?? "null"}: ${lastOutputLine(run.output)}` : lastOutputLine(run.output);
      verdict = draftVerdict(cmd, plan.themeId, info, detail);
      if (verdict.decision === "allow") verified.push(cmd.text);
    } else if (plan.decision === "verify-draft") {
      verdict = draftVerdict(cmd, plan.themeId, null, "no binding folder");
    } else if (plan.decision === "verify-sapo-bound") {
      const run = sapoRoot === null ? null : await runProbeWithRetry(runSapo, sapoRoot, "theme info --json", o.timeoutMs);
      const info = run === null || run.output === null || run.exitCode !== 0 ? null : parseSapoThemeInfo(run.output);
      const detail =
        run === null
          ? "no .sapo-cli_local.json folder"
          : run.output === null
            ? run.failure
            : run.exitCode !== 0
              ? `exit ${run.exitCode ?? "null"}: ${lastOutputLine(run.output)}`
              : lastOutputLine(run.output);
      verdict = sapoBoundVerdict(cmd, plan.themeId, info, detail);
      if (verdict.decision === "allow") verified.push(cmd.text);
    } else if (plan.decision === "verify-shopify-draft") {
      const override = SHOPIFY_PUSH_ENV_OVERRIDES.find((name) => (process.env[name] ?? "").trim().length > 0);
      if (override !== undefined) {
        verdict = {
          decision: "block",
          code: THEME_PUSH_CODES.PUSH_UNVERIFIED,
          reason: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: ${override} is set in the environment, and the Shopify CLI would apply it to '${cmd.text}' in place of a flag the push rules check. Stop and report STATUS: NEEDS_INPUT to the Leader with the exact command; only the user can approve it.`,
        };
      } else {
        const run = await runProbeWithRetry(runShopify, o.cwd, `theme list --id ${plan.themeId} --store ${plan.store} --json`, o.timeoutMs);
        const info = run.output === null || run.exitCode !== 0 ? null : parseShopifyThemeList(run.output);
        const detail =
          run.output === null ? run.failure : run.exitCode !== 0 ? `exit ${run.exitCode ?? "null"}: ${lastOutputLine(run.output)}` : lastOutputLine(run.output);
        verdict = shopifyDraftVerdict(cmd, plan, info, detail);
        if (verdict.decision === "allow") verified.push(cmd.text);
      }
    } else {
      verdict = plan;
    }
    if (verdict.decision === "block") {
      if (verdict.code === THEME_PUSH_CODES.PUSH_LIVE && o.approval !== undefined && cmd.cli === "hrv" && bindingRoot !== null && boundThemeId !== null) {
        const files = line.commands.length === 1 ? parseApprovedPush(o.text) : null;
        if (files !== null) {
          const claim = claimPushApproval(o.approval, { themeId: boundThemeId, root: bindingRoot, files }, o.text.trim());
          if (claim.status === "claimed") {
            approved.push(claim.use);
            continue;
          }
          return { decision: "block", code: verdict.code, reason: `${verdict.reason}\n${approvalHint(claim.miss, files)}`, command: cmd.text };
        }
      }
      return { decision: "block", code: verdict.code, reason: verdict.reason, command: cmd.text };
    }
  }
  return approved.length > 0 ? { decision: "allow", verified, approved } : { decision: "allow", verified };
}
