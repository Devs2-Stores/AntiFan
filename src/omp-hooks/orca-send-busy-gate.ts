/**
 * OMP pre-tool hook blocking `orca orchestration send` to an active worker dispatch
 * or a bot chat with recent activity (< 10 minutes by default).
 *
 * Strictly fail-open: every handler catches and never traps an OMP session.
 */

import {
  ORCA_SEND_BUSY_CODE,
  appendOrcaSendBusyLog,
  evaluateOrcaSendBusyGate,
  extractOrcaSendCommands,
  interpretBotChatsPayload,
  interpretWorkerShowPayload,
  resolveOrcaSendBusyLogPath,
} from "./orca-send-busy-policy";

export {
  ORCA_SEND_BUSY_CODE,
  appendOrcaSendBusyLog,
  evaluateOrcaSendBusyGate,
  extractOrcaSendCommands,
  interpretBotChatsPayload,
  interpretWorkerShowPayload,
  resolveOrcaSendBusyLogPath,
};

interface HookEvent {
  toolName?: unknown;
  name?: unknown;
  input?: unknown;
  args?: unknown;
}

interface GatePi {
  on(event: "tool_call", handler: (event: HookEvent, ctx?: unknown) => { block: true; reason: string } | undefined): void;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function extractShellCommand(event: HookEvent): string | null {
  const rec = recordOf(event);
  const rawName = String(rec.toolName ?? rec.name ?? "").trim().toLowerCase();
  const input = recordOf(rec.input ?? rec.args);
  if (rawName === "bash" || rawName === "shell") {
    return typeof input.command === "string" ? input.command : null;
  }
  if (rawName === "run_command") {
    const cmd = input.CommandLine ?? input.command;
    return typeof cmd === "string" ? cmd : null;
  }
  return null;
}

export default function orcaSendBusyGateHook(pi: GatePi): void {
  if (!pi || typeof pi.on !== "function") return;

  pi.on("tool_call", (event) => {
    try {
      const command = extractShellCommand(event);
      if (!command) return undefined;
      const result = evaluateOrcaSendBusyGate({
        command,
        runtime: "omp",
        env: process.env,
      });
      if (result.decision === "block") {
        return { block: true, reason: result.reason };
      }
      return undefined;
    } catch {
      return undefined;
    }
  });
}
