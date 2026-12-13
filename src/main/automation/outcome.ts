/**
 * Local Automation Runner — deterministic command outcome classifier.
 *
 * Separates genuine execution failures (including zero-exit processes that emit
 * structured JSON errors, partial failures, fatal status markers, unhandled tracebacks,
 * or concrete stderr error payloads) from benign stderr output (warnings, git/tool progress,
 * zero error counters, prose mentions of the word "error", and later terminal recoveries).
 *
 * Ordering guarantees:
 * - Within a stream, a recovery line/object ONLY supersedes failures that appeared BEFORE it.
 * - A late fatal error or failed JSON AFTER an earlier recovery/OK ALWAYS fails the run.
 * - An earlier recovery/OK on stdout NEVER hides an independent unrecovered fatal error on stderr.
 * - Partial failure counters (`failed > 0`, `errors: [...]`, nested failed `status`) are NOT
 *   hidden by a wrapper `ok: true` unless explicitly marked `recovered: true`.
 */

import type { AutomationActionKind, AutomationOutcomeCode } from './types';

export interface OutcomeClassificationInput {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  error?: string;
  stdoutTail: string;
  stderrTail: string;
  actionKind?: AutomationActionKind;
  timeoutSec?: number;
}

export interface OutcomeClassification {
  status: 'ok' | 'failed' | 'timeout';
  outcomeCode: AutomationOutcomeCode;
  reason?: string;
}

const FAILURE_JSON_STATUSES = new Set([
  'failed',
  'fail',
  'error',
  'errored',
  'fatal',
  'crashed',
  'aborted',
  'rejected',
  'partial_failed',
  'partial_error',
]);

const FAILURE_COUNT_KEYS = [
  'failed',
  'failed_count',
  'failedCount',
  'error_count',
  'errorCount',
  'failures',
] as const;

const NESTED_RESULT_KEYS = ['counts', 'summary', 'result', 'data'] as const;

const RECOVERY_RE =
  /\b(recovered|retried\s+successfully|retry\s+\d+\s+succeeded|fallback\s+succeeded|self-healed)\b/i;

const BENIGN_WARNING_PREFIX_RE =
  /^(?:\(node:\d+\)\s*(?:\[[^\]]+\]\s*)?)?(?:deprecationwarning|experimentalwarning|futurewarning|userwarning|runtimewarning|pendingdeprecationwarning|npm\s+(?:warn|notice)|warning\s*:|warn\s*:|info\s*:|debug\s*:|\[(?:warn|warning|info|debug)\])/i;

const ZERO_ERROR_MENTION_RE =
  /\b(?:0\s+errors?|no\s+errors?|without\s+errors?|(?:errors?|failed|error_count|failed_count)\s*[:=]\s*0)\b/i;

const UNHANDLED_EXCEPTION_LINE_RE =
  /(?:^|\s)(?:Traceback \(most recent call last\):|UnhandledPromiseRejection(?:Warning)?:|Uncaught\s+(?:[A-Z]\w*Error|Exception)\s*:|(?:SyntaxError|TypeError|ReferenceError|RangeError|ValueError|KeyError|FileNotFoundError|PermissionError|JSONDecodeError|RuntimeError|OSError|ImportError|ModuleNotFoundError|AttributeError|ZeroDivisionError|AssertionError|GateError|PhotoError|NovError|AffiliateError|BudgetError|PullError|CrossError|YtError)\s*:\s*\S)/;

const PYTHON_JSON_DECODE_RE =
  /Expecting\s+(?:value|property name|',' delimiter|':' delimiter):\s*line\s+\d+\s+column\s+\d+/i;

const STDERR_EXPLICIT_ERROR_PREFIX_RE =
  /^(?:(?:[a-zA-Z0-9_.-]+|\[[^\]]+\])\s*:\s*)?(?:Error|ERROR|FATAL|CRITICAL|PANIC|LỖI|LOI)\s*[:!]\s*\S/;

const STDOUT_FATAL_PREFIX_RE =
  /^(?:FATAL|CRITICAL|PANIC|LỖI|LOI|BỊ CHẶN\s*\([^)]+\))\s*[:!]\s*\S/;

const STDERR_UNREADABLE_FILE_RE =
  /^(?:[a-zA-Z0-9_.-]+\s*:\s*).+\bkhông đọc được\s*:\s*\S/i;

const STDERR_OS_ERRNO_RE =
  /^(?:Error:\s*)?(?:ENOENT|EACCES|EPERM|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|ERR_[A-Z0-9_]+)\s*:\s*\S/;

function truncateReason(text: string, maxLen = 220): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

interface PositionedJsonObject {
  obj: Record<string, unknown>;
  startLine: number;
  endLine: number;
}

/**
 * Extracts JSON objects from `lines` in chronological order (top-to-bottom),
 * supporting single-line JSONL records, whole-stream JSON, and trailing pretty-printed JSON.
 */
function extractChronologicalJsonObjects(text: string, lines: readonly string[]): PositionedJsonObject[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainRecord(parsed)) {
        return [{ obj: parsed, startLine: 0, endLine: Math.max(0, lines.length - 1) }];
      }
    } catch {
      // Fall through to line-by-line scan (e.g. multiple JSON objects on separate lines)
    }
  }

  const results: PositionedJsonObject[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line);
      if (isPlainRecord(parsed)) {
        results.push({ obj: parsed, startLine: i, endLine: i });
      }
    } catch {
      // Ignore non-JSON lines
    }
  }

  // Also detect a trailing pretty-printed multi-line JSON object (bounded to last 40 lines)
  const lastJsonEnd = results.length > 0 ? (results[results.length - 1] as PositionedJsonObject).endLine : -1;
  let endIdx = -1;
  for (let i = lines.length - 1; i > lastJsonEnd && i >= Math.max(0, lines.length - 40); i -= 1) {
    const line = (lines[i] ?? '').trim();
    if (!line) continue;
    if (line === '}' || line.endsWith('}')) {
      endIdx = i;
    }
    break;
  }
  if (endIdx !== -1) {
    for (let startIdx = endIdx - 1; startIdx > lastJsonEnd && startIdx >= Math.max(0, endIdx - 40); startIdx -= 1) {
      const startLine = (lines[startIdx] ?? '').trim();
      if (!startLine.startsWith('{')) continue;
      const candidate = lines.slice(startIdx, endIdx + 1).join('\n');
      try {
        const parsed = JSON.parse(candidate);
        if (isPlainRecord(parsed)) {
          results.push({ obj: parsed, startLine: startIdx, endLine: endIdx });
          break;
        }
      } catch {
        // Keep scanning upwards for outer `{`
      }
    }
  }

  return results;
}

interface JsonInspectionResult {
  failed: boolean;
  recovered: boolean;
  reason?: string;
}

function inspectJsonObject(obj: Record<string, unknown>, parentRecovered = false, depth = 0): JsonInspectionResult {
  const recovered = parentRecovered || obj.recovered === true;

  if (obj.ok === false) {
    const detail =
      typeof obj.error === 'string'
        ? obj.error
        : typeof obj.message === 'string'
          ? obj.message
          : typeof obj.reason === 'string'
            ? obj.reason
            : 'ok=false';
    return { failed: true, recovered: false, reason: `Structured JSON error: ${truncateReason(detail)}` };
  }

  if (obj.success === false) {
    const detail =
      typeof obj.error === 'string'
        ? obj.error
        : typeof obj.message === 'string'
          ? obj.message
          : typeof obj.reason === 'string'
            ? obj.reason
            : 'success=false';
    return { failed: true, recovered: false, reason: `Structured JSON error: ${truncateReason(detail)}` };
  }

  const exitCodeVal =
    typeof obj.exitCode === 'number'
      ? obj.exitCode
      : typeof obj.exit_code === 'number'
        ? obj.exit_code
        : null;
  if (exitCodeVal !== null && exitCodeVal !== 0) {
    return { failed: true, recovered: false, reason: `Structured JSON reported non-zero exit_code=${exitCodeVal}` };
  }

  if (typeof obj.status === 'string') {
    const norm = obj.status.trim().toLowerCase();
    if (FAILURE_JSON_STATUSES.has(norm) && !recovered) {
      const detail =
        typeof obj.error === 'string'
          ? obj.error
          : typeof obj.detail === 'string'
            ? obj.detail
            : typeof obj.message === 'string'
              ? obj.message
              : norm;
      return { failed: true, recovered: false, reason: `Structured JSON status=${norm}: ${truncateReason(detail)}` };
    }
  }

  if (!recovered) {
    if (typeof obj.error === 'string' && obj.error.trim().length > 0) {
      return { failed: true, recovered: false, reason: `Structured JSON error: ${truncateReason(obj.error)}` };
    }
    if (isPlainRecord(obj.error) && Object.keys(obj.error).length > 0) {
      const msg = typeof obj.error.message === 'string' ? obj.error.message : JSON.stringify(obj.error);
      return { failed: true, recovered: false, reason: `Structured JSON error: ${truncateReason(msg)}` };
    }
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      const first = typeof obj.errors[0] === 'string' ? obj.errors[0] : JSON.stringify(obj.errors[0]);
      return {
        failed: true,
        recovered: false,
        reason: `Structured JSON reported ${obj.errors.length} error(s): ${truncateReason(first)}`,
      };
    }

    // Preserve real partial-failure visibility (e.g. {ok:true, failed:1} or {counts:{failed:1}}):
    // wrapper ok:true must NOT hide non-zero failure counters unless explicitly marked recovered:true.
    for (const key of FAILURE_COUNT_KEYS) {
      const val = obj[key];
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        const partialNote = obj.ok === true || obj.success === true ? 'partial failure ' : '';
        return {
          failed: true,
          recovered: false,
          reason: `Structured JSON reported ${partialNote}${key}=${val}`,
        };
      }
    }

    if (depth < 2) {
      for (const nestedKey of NESTED_RESULT_KEYS) {
        const child = obj[nestedKey];
        if (!isPlainRecord(child)) continue;
        const childRes = inspectJsonObject(child, recovered, depth + 1);
        if (childRes.failed) {
          return childRes;
        }
      }
    }
  }

  return { failed: false, recovered };
}

interface StreamFailure {
  outcomeCode: AutomationOutcomeCode;
  reason: string;
}

/**
 * Evaluates a single stream (stdout or stderr) in strict chronological line order.
 * A recovery marker (line or JSON with `recovered: true`) clears ONLY earlier failures
 * in that SAME stream; any failure emitted AFTER the recovery remains active and fails the run.
 */
function evaluateStdoutChronological(stdout: string): StreamFailure | null {
  if (!stdout.trim()) return null;
  const lines = stdout.split(/\r?\n/);
  const jsonObjects = extractChronologicalJsonObjects(stdout, lines);
  const jsonByStartLine = new Map<number, PositionedJsonObject>();
  const jsonLineRangeMask = new Set<number>();
  for (const item of jsonObjects) {
    jsonByStartLine.set(item.startLine, item);
    for (let ln = item.startLine; ln <= item.endLine; ln += 1) {
      jsonLineRangeMask.add(ln);
    }
  }

  let activeFailure: StreamFailure | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const jsonEntry = jsonByStartLine.get(i);
    if (jsonEntry) {
      const inspected = inspectJsonObject(jsonEntry.obj);
      if (inspected.failed) {
        activeFailure = {
          outcomeCode: 'structured_json_error',
          reason: inspected.reason ?? 'Structured JSON reported failure',
        };
      } else if (inspected.recovered) {
        // Explicit later JSON recovery supersedes earlier transient failures on stdout.
        activeFailure = null;
      }
      i = jsonEntry.endLine;
      continue;
    }

    if (jsonLineRangeMask.has(i)) continue;

    const line = (lines[i] ?? '').trim();
    if (!line) continue;

    const statusMatch = /^STATUS:\s*(DONE|OK|SUCCESS|FAILED|ERROR)\b/i.exec(line);
    if (statusMatch) {
      const token = (statusMatch[1] as string).toUpperCase();
      if (token === 'FAILED' || token === 'ERROR') {
        activeFailure = {
          outcomeCode: 'structured_status_error',
          reason: `Zero-exit process emitted ${truncateReason(line)}`,
        };
      } else {
        // Later terminal STATUS: DONE/OK supersedes an earlier STATUS: FAILED / transient failure line.
        activeFailure = null;
      }
      continue;
    }

    if (RECOVERY_RE.test(line)) {
      activeFailure = null;
      continue;
    }

    const exitKv = /^exit(?:_code)?\s*=\s*([1-9]\d*)\s*$/i.exec(line);
    if (exitKv) {
      activeFailure = {
        outcomeCode: 'structured_status_error',
        reason: `Zero-exit process emitted ${line}`,
      };
      continue;
    }

    if (/\b(?:failed|failed_count|error_count)=([1-9]\d*)\b/i.test(line) && !ZERO_ERROR_MENTION_RE.test(line)) {
      activeFailure = {
        outcomeCode: 'structured_status_error',
        reason: `Zero-exit process reported non-zero failure count: ${truncateReason(line)}`,
      };
      continue;
    }

    if (STDOUT_FATAL_PREFIX_RE.test(line)) {
      activeFailure = {
        outcomeCode: 'structured_status_error',
        reason: `Zero-exit process emitted fatal output: ${truncateReason(line)}`,
      };
      continue;
    }

    if (UNHANDLED_EXCEPTION_LINE_RE.test(line) && !BENIGN_WARNING_PREFIX_RE.test(line)) {
      activeFailure = {
        outcomeCode: 'unhandled_exception',
        reason: `Zero-exit process emitted unhandled error: ${truncateReason(line)}`,
      };
    }
  }

  return activeFailure;
}

/**
 * Evaluates stderr independently in strict chronological order so an earlier recovery on stdout
 * can NEVER hide an unrecovered fatal error emitted on stderr.
 */
function evaluateStderrChronological(stderr: string): StreamFailure | null {
  if (!stderr.trim()) return null;
  const lines = stderr.split(/\r?\n/);
  const jsonObjects = extractChronologicalJsonObjects(stderr, lines);
  const jsonByStartLine = new Map<number, PositionedJsonObject>();
  const jsonLineRangeMask = new Set<number>();
  for (const item of jsonObjects) {
    jsonByStartLine.set(item.startLine, item);
    for (let ln = item.startLine; ln <= item.endLine; ln += 1) {
      jsonLineRangeMask.add(ln);
    }
  }

  let activeFailure: StreamFailure | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const jsonEntry = jsonByStartLine.get(i);
    if (jsonEntry) {
      const inspected = inspectJsonObject(jsonEntry.obj);
      if (inspected.failed) {
        activeFailure = {
          outcomeCode: 'structured_json_error',
          reason: inspected.reason ?? 'Structured JSON on stderr reported failure',
        };
      } else if (inspected.recovered) {
        activeFailure = null;
      }
      i = jsonEntry.endLine;
      continue;
    }

    if (jsonLineRangeMask.has(i)) continue;

    const line = (lines[i] ?? '').trim();
    if (!line) continue;

    if (RECOVERY_RE.test(line)) {
      activeFailure = null;
      continue;
    }

    if (BENIGN_WARNING_PREFIX_RE.test(line)) continue;
    if (ZERO_ERROR_MENTION_RE.test(line)) continue;

    const isUnhandled = UNHANDLED_EXCEPTION_LINE_RE.test(line);
    const isFatalStderr =
      isUnhandled ||
      PYTHON_JSON_DECODE_RE.test(line) ||
      STDERR_EXPLICIT_ERROR_PREFIX_RE.test(line) ||
      STDERR_UNREADABLE_FILE_RE.test(line) ||
      STDERR_OS_ERRNO_RE.test(line);

    if (!isFatalStderr) continue;

    activeFailure = {
      outcomeCode: isUnhandled ? 'unhandled_exception' : 'stderr_fatal_error',
      reason: `Zero-exit process emitted error on stderr: ${truncateReason(line)}`,
    };
  }

  return activeFailure;
}

/**
 * Classifies the true outcome of a completed shell / agent-turn command execution.
 */
export function classifyCommandOutcome(input: OutcomeClassificationInput): OutcomeClassification {
  if (input.timedOut) {
    const label = input.actionKind === 'agent-turn' ? 'Agent turn' : 'Command';
    return {
      status: 'timeout',
      outcomeCode: 'timeout',
      reason:
        input.timeoutSec !== undefined
          ? `${label} timed out after ${input.timeoutSec}s`
          : `${label} timed out`,
    };
  }

  if (input.error) {
    return {
      status: 'failed',
      outcomeCode: 'spawn_error',
      reason: input.error,
    };
  }

  if (input.exitCode !== 0) {
    if (input.signal) {
      return {
        status: 'failed',
        outcomeCode: 'signal_terminated',
        reason: `Process terminated by signal ${input.signal}`,
      };
    }
    return {
      status: 'failed',
      outcomeCode: 'nonzero_exit',
      reason:
        input.exitCode !== null
          ? `Process exited with code ${input.exitCode}`
          : 'Process exited without a status code',
    };
  }

  const stdoutFailure = evaluateStdoutChronological(input.stdoutTail ?? '');
  if (stdoutFailure) {
    return {
      status: 'failed',
      outcomeCode: stdoutFailure.outcomeCode,
      reason: stdoutFailure.reason,
    };
  }

  const stderrFailure = evaluateStderrChronological(input.stderrTail ?? '');
  if (stderrFailure) {
    return {
      status: 'failed',
      outcomeCode: stderrFailure.outcomeCode,
      reason: stderrFailure.reason,
    };
  }

  return { status: 'ok', outcomeCode: 'ok' };
}
