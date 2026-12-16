import type { TerminalDataPayload } from '../../shared/contracts';

// The activity classifier in src/shared/session-activity.ts inspects only the
// tail (64-char OSC overlap, $-anchored prompt detection, <240-char clean
// question check, and ~22-char OSC wait markers). 512 UTF-16 code units preserves
// all classification invariants while cutting per-envelope IPC payload 8x.
export const TERMINAL_ACTIVITY_DATA_TAIL_CHARS = 512;

// Steady-state activity envelopes are throttled per (surface, session) to 750 ms
// (leading + trailing). Because SessionActivityTracker holds streaming for
// IDLE_MS = 5000 ms, a 750 ms cadence keeps tab-strip indicators steady while
// cutting background IPC + renderer regex pressure 7.5x; state transitions
// bypass the throttle and dispatch immediately.
export const TERMINAL_ACTIVITY_THROTTLE_MS = 750;
export const TERMINAL_ACTIVITY_SLOTS_MAX = 256;
export const TERMINAL_ACTIVITY_SLOT_IDLE_MS = 10_000;
// Must stay aligned with IDLE_MS in src/shared/session-activity.ts so a quiet
// gap >= 5000 ms resets the slot back to idle and the next output sends immediately.
export const TERMINAL_ACTIVITY_STREAM_IDLE_MS = 5_000;

const CONTROL_TAIL_CHARS = 64;
const CSI_LOOKBACK_MAX = 32;

const WAIT_ON_MARKERS = ['\x1b]777;antifan;wait=1', '\x1b]1337;antifan_wait=1'];
const WAIT_OFF_MARKERS = ['\x1b]777;antifan;wait=0', '\x1b]1337;antifan_wait=0'];

const ANSI_RE = /\u001b\[[0-9;?]*[a-zA-Z]/g;
const OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const OSC_COLOR_REPLY_ECHO_RE = /(?:\u001b)?\]1[0-2];rgb:[0-9a-fA-F/]*(?:\u001b\\|\\|\u0007)?/g;
const IDLE_PROMPT_RES = [
  /^PS\s+[^>]*>\s*$/i,
  /^[a-zA-Z]:\\[^>]*>\s*$/i,
  /^[\w.-]+@[\w.-]+:[^$#]*[$#]\s*$/i,
];
const SHELL_BANNER_RES = [
  /^Windows\s+PowerShell/i,
  /^Copyright\s+\(C\)\s+Microsoft/i,
  /^Install the latest PowerShell/i,
];
const AI_MARKER_RE =
  /Claude|Codex|OpenCode|DeepSeek|Gemini|Qwen|Kimi|ChatGPT|Antigravity|Thought for|Running command|Thinking\.\.\.|Streaming\.\.\.|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏|⣾|⣽|⣻|⢿|⡿|⣟|⣯|⣷|\[in_progress\]|\[task\]|Agent|Evaluating|Generating/i;
const YES_NO_TAIL_RE =
  /(?:\(y\/n\)|\(Y\/n\)|\(y\/N\)|\(Y\/N\)|\[y\/n\]|\[Y\/n\]|\[y\/N\]|\[Y\/N\])\s*$/i;
const WAIT_PROMPT_RE =
  /(?:Do you want to proceed|Waiting for user input|waiting for approval|Press any key|Enter your choice|chờ bạn trả lời|câu trả lời|\bAllow once\b|\bAllow always\b|\bDeny\b)/i;

export type TerminalActivityStreamState = 'idle' | 'streaming' | 'waiting';

export interface TerminalActivityTarget {
  isDestroyed(): boolean;
}

export interface TerminalActivitySlot<TContents extends TerminalActivityTarget = TerminalActivityTarget> {
  sessionId: string;
  lastSentAt: number;
  lastStreamAt: number;
  lastGeneration: number | undefined;
  streamState: TerminalActivityStreamState;
  isAi: boolean;
  controlTail: string;
  timer: NodeJS.Timeout | null;
  pending: TerminalDataPayload | null;
  contents: TContents;
}

export interface TerminalActivityClassification {
  nextState: TerminalActivityStreamState;
  isAi: boolean;
  controlTail: string;
}

export function createTerminalActivitySlot<TContents extends TerminalActivityTarget>(
  sessionId: string,
  contents: TContents,
): TerminalActivitySlot<TContents> {
  return {
    sessionId,
    // Initialize one throttle window in the past so the first chunk always leads immediately,
    // even under test clocks starting at 0.
    lastSentAt: -TERMINAL_ACTIVITY_THROTTLE_MS,
    lastStreamAt: 0,
    lastGeneration: undefined,
    streamState: 'idle',
    isAi: false,
    controlTail: '',
    timer: null,
    pending: null,
    contents,
  };
}

export function resetTerminalActivitySlotState(slot: TerminalActivitySlot): void {
  slot.streamState = 'idle';
  slot.isAi = false;
  slot.controlTail = '';
  slot.lastStreamAt = 0;
}

function isCsiParamCode(code: number): boolean {
  // Digits '0'-'9' (48-57), ';' (59), '?' (63).
  return (code >= 48 && code <= 57) || code === 59 || code === 63;
}

function isAsciiLetterCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Slices up to `maxChars` from the end of `data`, never leaving a lone UTF-16
 * low surrogate or a severed ANSI CSI fragment (e.g. `38;2;255;255;255m`) at
 * the head that would fool the activity classifier into treating pure redraws
 * as streamed text.
 */
export function sliceTerminalActivityTail(
  data: string,
  maxChars = TERMINAL_ACTIVITY_DATA_TAIL_CHARS,
): { data: string; headDropped: boolean } {
  if (data.length <= maxChars) {
    return { data, headDropped: false };
  }
  let start = data.length - maxChars;
  // Never start inside a UTF-16 surrogate pair.
  const firstCode = data.charCodeAt(start);
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
    start += 1;
  }

  // Guard against splitting an ANSI CSI sequence (`\x1b[[0-9;?]*[A-Za-z]`).
  if (start > 0 && start < data.length) {
    let i = start - 1;
    let steps = 0;
    while (i > 0 && steps < CSI_LOOKBACK_MAX && isCsiParamCode(data.charCodeAt(i))) {
      i -= 1;
      steps += 1;
    }
    const atEscBeforeBracket =
      data.charCodeAt(i) === 0x1b && data.charCodeAt(start) === 91 && i === start - 1;
    const atBracketAfterEsc =
      data.charCodeAt(i) === 91 && i >= 1 && data.charCodeAt(i - 1) === 0x1b;

    if (atEscBeforeBracket || atBracketAfterEsc) {
      let j = start;
      if (data.charCodeAt(j) === 91) {
        j += 1;
      }
      while (j < data.length && isCsiParamCode(data.charCodeAt(j))) {
        j += 1;
      }
      if (j < data.length && isAsciiLetterCode(data.charCodeAt(j))) {
        start = j + 1;
      }
    }
  }

  return { data: data.slice(start), headDropped: true };
}

/**
 * Builds the tail-bounded activity envelope for one dispatch. Preserves the
 * original payload reference when no truncation occurred; once head-truncated,
 * narrows `fromSeq` to `throughSeq`/`seq` so an active pane recovers via delta
 * instead of accepting a truncated head as the full sequence range.
 */
export function buildTerminalActivityEnvelope(
  payload: TerminalDataPayload,
  maxChars = TERMINAL_ACTIVITY_DATA_TAIL_CHARS,
): TerminalDataPayload {
  const sliced = sliceTerminalActivityTail(payload.data, maxChars);
  if (!sliced.headDropped) {
    return payload;
  }
  const end = typeof payload.throughSeq === 'number' ? payload.throughSeq : payload.seq;
  return { ...payload, data: sliced.data, fromSeq: end, headDropped: true };
}

/**
 * Newest envelope wins the cursor fields; the data tails join and stay bounded.
 * Keeps `prev.fromSeq` while nothing was dropped so contiguous coalesced
 * batches apply without resync, and narrows `fromSeq` to `end` once the head is cut.
 */
export function mergeTerminalActivityEnvelopes(
  prev: TerminalDataPayload,
  next: TerminalDataPayload,
  maxChars = TERMINAL_ACTIVITY_DATA_TAIL_CHARS,
): TerminalDataPayload {
  const sliced = sliceTerminalActivityTail(prev.data + next.data, maxChars);
  const end = typeof next.throughSeq === 'number' ? next.throughSeq : next.seq;
  const start = typeof prev.fromSeq === 'number' && prev.fromSeq > 0 ? prev.fromSeq : prev.seq;
  const incomplete = sliced.headDropped || prev.headDropped || next.headDropped;
  return { ...next, data: sliced.data, fromSeq: sliced.headDropped ? end : start, ...(incomplete ? { headDropped: true } : {}) };
}

/**
 * Lightweight state classifier mirroring `SessionActivityTracker` for main-side
 * transition detection (stream start / wait / prompt idle). Only transition edges
 * bypass the 750 ms throttle.
 */
export function classifyTerminalActivityChunk(
  data: string,
  prevState: TerminalActivityStreamState,
  controlTail: string,
  isAi: boolean,
): TerminalActivityClassification {
  if (!data) {
    return { nextState: prevState, isAi, controlTail };
  }

  const combined = controlTail + data;
  const nextTail = data.length > CONTROL_TAIL_CHARS ? data.slice(-CONTROL_TAIL_CHARS) : combined.slice(-CONTROL_TAIL_CHARS);

  if (combined.includes('\x1b]')) {
    const waitOnIdx = Math.max(...WAIT_ON_MARKERS.map((m) => combined.lastIndexOf(m)));
    const waitOffIdx = Math.max(...WAIT_OFF_MARKERS.map((m) => combined.lastIndexOf(m)));
    if (waitOffIdx !== -1 && waitOffIdx > waitOnIdx) {
      return { nextState: 'idle', isAi, controlTail: '' };
    }
    if (waitOnIdx !== -1 && waitOnIdx > waitOffIdx) {
      return { nextState: 'waiting', isAi, controlTail: '' };
    }
  }

  let cleanText = data.replace(OSC_RE, '').replace(ANSI_RE, '');
  if (cleanText.indexOf(']1') !== -1) {
    cleanText = cleanText.replace(OSC_COLOR_REPLY_ECHO_RE, '');
  }
  const clean = cleanText.trim();
  if (!clean) {
    return { nextState: prevState, isAi, controlTail: nextTail };
  }
  if (IDLE_PROMPT_RES.some((re) => re.test(clean))) {
    return { nextState: 'idle', isAi, controlTail: nextTail };
  }
  if (SHELL_BANNER_RES.some((re) => re.test(clean))) {
    return { nextState: prevState, isAi, controlTail: nextTail };
  }

  const nextIsAi = isAi || AI_MARKER_RE.test(data);
  if (YES_NO_TAIL_RE.test(clean) || (nextIsAi && WAIT_PROMPT_RE.test(clean))) {
    return { nextState: 'waiting', isAi: nextIsAi, controlTail: nextTail };
  }

  return { nextState: 'streaming', isAi: nextIsAi, controlTail: nextTail };
}
