/**
 * OMP pre-tool hook enforcing Google Connector (`orca sheets|docs|drive`) before AntiFan Google actions.
 *
 * Uses "nhắc rồi cho qua" per session:
 * - First Google action via AntiFan without Connector failure or explicit fallback reason -> nudges with
 *   `orca sheets read` / `orca sheets write` / `orca docs read` / `orca drive read` and unlock conditions.
 * - Unlocks cleanly once `orca sheets|docs|drive` fails in the same session, when an explicit fallback
 *   reason is stated in text, or on retry after nudge — never permanently traps a session.
 * - Logs every bypass to `<dataRoot>/runtime/google-connector-fallback.jsonl` with secrets/PII redacted.
 * - Strictly fail-open: every handler catches and never blocks on internal errors.
 */

import {
  GOOGLE_CONNECTOR_CODE,
  appendGoogleConnectorLog,
  canonicalGoogleTool,
  createEmptyGoogleConnectorState,
  detectExplicitFallbackReason,
  detectGoogleConnectorTarget,
  detectOrcaConnectorFailure,
  evaluateGoogleConnectorPolicy,
  extractExplicitReasonFromCall,
  extractOrcaGoogleConnectorCommand,
  isLeaderSheetWriteCall,
  isLeaderTerminalSync,
  matchGoogleConnectorUrl,
  resolveGoogleConnectorLogPath,
  sanitizeGoogleUrlForLog,
  sanitizeTextForLog,
  type GoogleConnectorSessionState,
} from "./google-connector-policy";

export {
  GOOGLE_CONNECTOR_CODE,
  appendGoogleConnectorLog,
  canonicalGoogleTool,
  detectExplicitFallbackReason,
  detectGoogleConnectorTarget,
  detectOrcaConnectorFailure,
  extractExplicitReasonFromCall,
  extractOrcaGoogleConnectorCommand,
  matchGoogleConnectorUrl,
  resolveGoogleConnectorLogPath,
  sanitizeGoogleUrlForLog,
  sanitizeTextForLog,
};

const MAX_BRANCH_ENTRIES = 6;
const MAX_PENDING_COMMANDS_PER_SESSION = 50;

interface HookEvent {
  prompt?: unknown;
  toolName?: unknown;
  name?: unknown;
  toolCallId?: unknown;
  input?: unknown;
  args?: unknown;
  details?: unknown;
  content?: unknown;
  isError?: unknown;
  exitCode?: unknown;
  stderr?: unknown;
  error?: unknown;
  context?: unknown;
  reason?: unknown;
  fallbackReason?: unknown;
}

interface GatePi {
  on(event: "before_agent_start", handler: (event: HookEvent, ctx?: unknown) => undefined): void;
  on(event: "tool_call", handler: (event: HookEvent, ctx?: unknown) => { block: true; reason: string } | undefined): void;
  on(event: "tool_result", handler: (event: HookEvent, ctx?: unknown) => undefined): void;
  on(event: "session_shutdown", handler: (event: unknown, ctx?: unknown) => undefined): void;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function sessionIdOf(ctx: unknown): string {
  try {
    const manager = recordOf(ctx).sessionManager as { getSessionId?: () => unknown } | undefined;
    const raw = manager?.getSessionId?.();
    if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  } catch {
    // ignore sessionManager error
  }
  const envSession = process.env.ANTIFAN_OMP_SESSION_ID?.trim() || process.env.ANTIFAN_TERMINAL_SESSION_ID?.trim();
  return envSession || "default";
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "string" ? part : String(recordOf(part).text ?? "")))
    .filter((s) => s.length > 0)
    .join("\n");
}

function extractBranchEntry(entry: unknown): { role: "user" | "assistant"; text: string } | null {
  const rec = recordOf(entry);
  const msg = rec.message && typeof rec.message === "object" ? recordOf(rec.message) : rec;
  const role = String(msg.role ?? rec.type ?? "").trim().toLowerCase();
  if (role !== "user" && role !== "assistant") return null;
  const content = msg.content ?? msg.text;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((block) => {
        if (typeof block === "string") return block;
        const b = recordOf(block);
        if (b.type === "toolCall" || b.type === "tool_use" || b.type === "toolResult" || b.type === "tool_result") {
          return "";
        }
        return typeof b.text === "string" ? b.text : "";
      })
      .filter((s) => s.length > 0)
      .join("\n");
  }
  return text ? { role, text } : null;
}

function reasonFromBranch(ctx: unknown): string | null {
  try {
    const manager = recordOf(ctx).sessionManager as { getBranch?: () => unknown } | undefined;
    const branch = manager?.getBranch?.();
    if (!Array.isArray(branch) || branch.length === 0) return null;
    const start = Math.max(0, branch.length - MAX_BRANCH_ENTRIES);
    for (let i = branch.length - 1; i >= start; i -= 1) {
      const item = extractBranchEntry(branch[i]);
      if (!item) continue;
      const reason = detectExplicitFallbackReason(item.text);
      if (reason) return reason;
      if (item.role === "user") break;
    }
    return null;
  } catch {
    return null;
  }
}

function eventContextText(event: HookEvent): string {
  const parts: string[] = [];
  if (typeof event.fallbackReason === "string") parts.push(event.fallbackReason);
  if (typeof event.reason === "string") parts.push(event.reason);
  if (typeof event.context === "string") parts.push(event.context);
  return parts.join("\n");
}

export default function googleConnectorGateHook(pi: GatePi): void {
  if (!pi || typeof pi.on !== "function") return;

  const sessions = new Map<string, GoogleConnectorSessionState>();
  const pendingCommands = new Map<string, Map<string, string>>();

  const getState = (sessionId: string): GoogleConnectorSessionState => {
    const existing = sessions.get(sessionId);
    if (existing) return existing;
    const fresh = createEmptyGoogleConnectorState();
    sessions.set(sessionId, fresh);
    return fresh;
  };

  pi.on("before_agent_start", (event, ctx) => {
    try {
      const prompt = typeof event?.prompt === "string" ? event.prompt : "";
      if (!prompt.trim()) return undefined;
      const sessionId = sessionIdOf(ctx);
      const reason = detectExplicitFallbackReason(prompt);
      if (reason) {
        const state = getState(sessionId);
        state.explicitReason = reason;
        state.updatedAt = Date.now();
      } else {
        const existing = sessions.get(sessionId);
        if (existing && existing.explicitReason !== null) {
          existing.explicitReason = null;
          existing.updatedAt = Date.now();
        }
      }
    } catch {
      // fail open
    }
    return undefined;
  });

  pi.on("tool_call", (event, ctx) => {
    try {
      const rec = recordOf(event);
      const toolName = String(rec.toolName ?? rec.name ?? "");
      const input = recordOf(rec.input ?? rec.args);
      const sessionId = sessionIdOf(ctx);

      const canonical = canonicalGoogleTool(toolName);
      const callId = typeof rec.toolCallId === "string" ? rec.toolCallId.trim() : "";
      if (callId && (canonical === "bash" || canonical === "eval")) {
        const text = canonical === "bash" ? input.command : input.code;
        if (typeof text === "string" && text.length > 0) {
          let map = pendingCommands.get(sessionId);
          if (!map) {
            map = new Map<string, string>();
            pendingCommands.set(sessionId, map);
          }
          if (map.size >= MAX_PENDING_COMMANDS_PER_SESSION) {
            const firstKey = map.keys().next().value;
            if (firstKey !== undefined) map.delete(firstKey);
          }
          map.set(callId, text);
        }
      }

      const target = detectGoogleConnectorTarget({ toolName, input });
      if (!target) return undefined;

      if (isLeaderSheetWriteCall(target, toolName, input) && isLeaderTerminalSync()) {
        return undefined;
      }

      const state = getState(sessionId);
      let callExplicitReason = extractExplicitReasonFromCall({
        input,
        eventContext: eventContextText(event),
        toolName,
      });
      if (!callExplicitReason && !state.explicitReason && !state.connectorFailed) {
        callExplicitReason = reasonFromBranch(ctx);
      }

      const decision = evaluateGoogleConnectorPolicy({
        sessionId,
        runtime: "omp",
        target,
        state,
        callExplicitReason,
      });

      if (decision.decision === "skip") return undefined;
      sessions.set(sessionId, decision.state);

      if (decision.decision === "allow") {
        appendGoogleConnectorLog(decision.logEntry);
        return undefined;
      }

      return { block: true, reason: decision.reason };
    } catch {
      return undefined;
    }
  });

  pi.on("tool_result", (event, ctx) => {
    try {
      const rec = recordOf(event);
      const toolName = String(rec.toolName ?? rec.name ?? "");
      const canonical = canonicalGoogleTool(toolName);
      const sessionId = sessionIdOf(ctx);
      const callId = typeof rec.toolCallId === "string" ? rec.toolCallId.trim() : "";
      const pendingMap = pendingCommands.get(sessionId);
      const pendingCmd = callId && pendingMap ? pendingMap.get(callId) : undefined;
      if (callId && pendingMap) pendingMap.delete(callId);

      if (canonical !== "bash" && canonical !== "eval") return undefined;

      const input = recordOf(rec.input ?? rec.args);
      const command =
        canonical === "bash"
          ? typeof input.command === "string"
            ? input.command
            : (pendingCmd ?? "")
          : typeof input.code === "string"
            ? input.code
            : (pendingCmd ?? "");
      if (!command) return undefined;

      const details = recordOf(rec.details);
      const failure = detectOrcaConnectorFailure({
        command,
        isError: rec.isError === true,
        exitCode: rec.exitCode ?? details.exitCode ?? details.code ?? details.status,
        error: rec.error,
        outputText: textOf(rec.content),
        stderrText: typeof details.stderr === "string" ? details.stderr : typeof rec.stderr === "string" ? rec.stderr : undefined,
      });
      if (!failure) return undefined;

      const state = getState(sessionId);
      state.connectorFailed = true;
      state.connectorFailureReason = failure;
      state.updatedAt = Date.now();
    } catch {
      // fail open
    }
    return undefined;
  });

  pi.on("session_shutdown", (_event, ctx) => {
    try {
      const sessionId = sessionIdOf(ctx);
      sessions.delete(sessionId);
      pendingCommands.delete(sessionId);
    } catch {
      // fail open
    }
    return undefined;
  });
}
