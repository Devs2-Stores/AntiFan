var exports = exports || {};
var module = { exports: exports };
"use strict";
/**
 * Session activity classification: the one state machine behind both the
 * terminal tab strip indicators (standalone.js renderer) and the floating
 * session pet (main process). Kept environment-free — no DOM, no Electron — so
 * the same compiled module drives a classic-script global in the renderer and a
 * plain import in main; behavior stays identical on both surfaces.
 *
 * Per-session flags:
 *   isStreaming   output is arriving right now
 *   isAi          the stream looks like an agent turn (Claude/Codex/… markers)
 *   isThinking    an AI stream went quiet — the agent is reasoning, not done
 *   isWaiting     the tail ended on a prompt asking the user (y/n, "?", approval)
 *   isCompleted   output went quiet for IDLE_MS after streaming (non-AI), or an
 *                 AI session stayed quiet past THINK_CAP_MS — the turn is over
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.SessionActivityTracker = void 0;
exports.sessionActivityLevel = sessionActivityLevel;
function sessionActivityLevel(act) {
    if (!act)
        return 'idle';
    if (act.isWaiting)
        return 'waiting';
    if (act.isStreaming)
        return 'streaming';
    if (act.isThinking)
        return 'thinking';
    if (act.isCompleted)
        return 'completed';
    if (act.isSleeping)
        return 'sleeping';
    return 'idle';
}
/** AI quiet window before the session reads as finished — a long tool call or
 * reasoning stretch keeps 'thinking' instead of flashing 'done'. */
const THINK_CAP_MS = 45000;
/** Trailing-edge throttle: at most one classify pass per window per session. */
const CLASSIFY_THROTTLE_MS = 100;
/** Output quiet for this long after streaming => completed. */
const IDLE_MS = 5000;
/** The completed badge holds this long before the session drops to idle. */
const DONE_HOLD_MS = 2000;
/** Cross-chunk tail for OSC wait patterns split across two data events. */
const TAIL_BYTES = 64;
/** Bounded tail window scanned by regex classifiers so large bursts stay O(1). */
const CLASSIFY_TAIL_BYTES = 4096;
/** Maximum prefix of a chunk needed to complete a split OSC wait marker. */
const CONTROL_BOUNDARY_HEAD = 32;
/** Explicit agent signals: wait-alert OSC sequences beat every heuristic. */
const WAIT_ON_MARKERS = ['\x1b]777;antifan;wait=1', '\x1b]1337;antifan_wait=1'];
const WAIT_OFF_MARKERS = ['\x1b]777;antifan;wait=0', '\x1b]1337;antifan_wait=0'];
const CONTROL_PREVIEW = ['\x1b]777;antifan;', '\x1b]1337;antifan_wait='];
const ANSI_RE = /\u001b\[[0-9;?]*[a-zA-Z]/g;
const OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
/** Replayed xterm OSC 10/11/12 color replies echoed literally by PSReadLine onto a shell prompt. */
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
const AI_MARKER_RE = /Claude|Codex|OpenCode|DeepSeek|Gemini|Qwen|Kimi|ChatGPT|Antigravity|Thought for|Running command|Thinking\.\.\.|Streaming\.\.\.|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏|⣾|⣽|⣻|⢿|⡿|⣟|⣯|⣷|\[in_progress\]|\[task\]|Agent|Evaluating|Generating/i;
const YES_NO_TAIL_RE = /(?:\(y\/n\)|\(Y\/n\)|\(y\/N\)|\(Y\/N\)|\[y\/n\]|\[Y\/n\]|\[y\/N\]|\[Y\/N\])\s*$/i;
const WAIT_PROMPT_RE = /(?:Do you want to proceed|Waiting for user input|waiting for approval|Press any key|Enter your choice|chờ bạn trả lời|câu trả lời|\bAllow once\b|\bAllow always\b|\bDeny\b)/i;
/**
 * Every branch in AI_MARKER_RE and WAIT_PROMPT_RE (as well as shell prompts/banners
 * and y/n tails) contains at least one ASCII letter or Braille spinner glyph.
 * Chunks without ESC and without any of these characters cannot match markers.
 */
const ACTIVITY_TEXT_MARKER_HINT_RE = /[a-zA-Z\u2800-\u28ff]/;
class SessionActivityTracker {
    onChange;
    /**
     * Public by design: the tab strip reads records directly to paint icons, and
     * input paths clear `isWaiting` in place on a keystroke.
     */
    sessions = new Map();
    throttle = new Map();
    sweepTimer = null;
    sweepScheduledAt = 0;
    inTick = false;
    constructor(onChange) {
        this.onChange = onChange;
    }
    /**
     * Feed one terminal output chunk. Control sequences (wait alerts) bypass the
     * stream throttle; plain non-marker chunks on active streams only refresh the
     * idle deadline, and everything else classifies at most once per 100ms.
     */
    ingest(sessionId, data) {
        if (!sessionId || !data || typeof data !== 'string')
            return;
        const act = this.sessions.get(sessionId);
        let slot = this.throttle.get(sessionId);
        const hasEsc = data.indexOf('\x1b') !== -1;
        const hasOsc = hasEsc && data.indexOf('\x1b]') !== -1;
        const tailHasEsc = act !== undefined && act.tail.length > 0;
        const pendingHasEsc = slot !== undefined && slot.pendingHasEsc;
        if ((hasOsc || tailHasEsc || pendingHasEsc) &&
            this.hasControlMarker(act, slot, data, hasOsc, tailHasEsc, pendingHasEsc)) {
            if (slot && slot.pendingData) {
                const prefix = slot.pendingData.length > TAIL_BYTES
                    ? slot.pendingData.slice(-TAIL_BYTES)
                    : slot.pendingData;
                slot.pendingData = '';
                slot.pendingHasEsc = false;
                slot.flushAt = 0;
                this.classify(sessionId, prefix + data);
            }
            else {
                this.classify(sessionId, data, hasEsc, hasOsc);
            }
            return;
        }
        // Fast path: chunk has no ESC, no pending/cross-chunk ESC, and no marker
        // characters on an already-streaming session — refresh idle deadline only.
        if (!hasEsc &&
            !tailHasEsc &&
            !pendingHasEsc &&
            act !== undefined &&
            act.isStreaming &&
            !act.isWaiting &&
            !act.isSleeping &&
            (!slot || slot.flushAt === 0)) {
            const endIdx = this.lastNonWhitespaceIndex(data);
            if (endIdx === -1)
                return; // pure whitespace never extends idle deadline
            const lastChar = data.charCodeAt(endIdx);
            if (!this.isTailMarkerChar(lastChar)) {
                const tailSlice = data.length > CLASSIFY_TAIL_BYTES ? data.slice(-CLASSIFY_TAIL_BYTES) : data;
                if (!ACTIVITY_TEXT_MARKER_HINT_RE.test(tailSlice)) {
                    const now = Date.now();
                    act.lastActivityAt = now;
                    act.phaseKind = 'idle';
                    act.phaseDeadlineAt = now + IDLE_MS;
                    this.ensureTimer(act.phaseDeadlineAt, now);
                    return;
                }
            }
        }
        const now = Date.now();
        if (!slot) {
            slot = { lastRun: -CLASSIFY_THROTTLE_MS, flushAt: 0, pendingData: '', pendingHasEsc: false };
            this.throttle.set(sessionId, slot);
        }
        if (slot.flushAt > 0) {
            this.storePendingChunk(slot, data, hasEsc, tailHasEsc);
            return;
        }
        const elapsed = now - slot.lastRun;
        if (elapsed < CLASSIFY_THROTTLE_MS) {
            this.storePendingChunk(slot, data, hasEsc, tailHasEsc);
            slot.flushAt = slot.lastRun + CLASSIFY_THROTTLE_MS;
            this.ensureTimer(slot.flushAt, now);
            return;
        }
        slot.lastRun = now;
        this.classify(sessionId, data, hasEsc, hasOsc);
    }
    storePendingChunk(slot, data, hasEsc, tailHasEsc) {
        // Preserve short split ESC sequences across rapid chunks inside the throttle window.
        if ((tailHasEsc || slot.pendingHasEsc) && slot.pendingData && data.length < TAIL_BYTES) {
            const merged = slot.pendingData + data;
            slot.pendingData = merged.length > CLASSIFY_TAIL_BYTES ? merged.slice(-CLASSIFY_TAIL_BYTES) : merged;
            slot.pendingHasEsc = slot.pendingData.indexOf('\x1b') !== -1;
            return;
        }
        // Control markers already bypassed the throttle in ingest(), so retaining more than
        // CLASSIFY_TAIL_BYTES + 1 chars (+1 preserves the `isTruncated` banner guard) only wastes RAM/CPU.
        if (data.length > CLASSIFY_TAIL_BYTES + 1) {
            const tail = data.slice(-(CLASSIFY_TAIL_BYTES + 1));
            slot.pendingData = tail;
            slot.pendingHasEsc = hasEsc && tail.indexOf('\x1b') !== -1;
            return;
        }
        slot.pendingData = data;
        slot.pendingHasEsc = hasEsc;
    }
    hasControlMarker(act, slot, data, hasOsc, tailHasEsc, pendingHasEsc) {
        if (hasOsc) {
            if (data.indexOf(CONTROL_PREVIEW[0]) !== -1 || data.indexOf(CONTROL_PREVIEW[1]) !== -1) {
                return true;
            }
        }
        if (tailHasEsc || pendingHasEsc) {
            const pending = slot?.pendingData ?? '';
            const prevTail = pending
                ? (pending.length >= TAIL_BYTES ? pending.slice(-TAIL_BYTES) : ((act?.tail ?? '') + pending).slice(-TAIL_BYTES))
                : (act?.tail ?? '');
            if (prevTail) {
                const head = data.length > CONTROL_BOUNDARY_HEAD ? data.slice(0, CONTROL_BOUNDARY_HEAD) : data;
                const boundary = prevTail + head;
                if (boundary.indexOf(CONTROL_PREVIEW[0]) !== -1 || boundary.indexOf(CONTROL_PREVIEW[1]) !== -1) {
                    return true;
                }
            }
        }
        return false;
    }
    lastNonWhitespaceIndex(data) {
        for (let i = data.length - 1; i >= 0; i--) {
            const code = data.charCodeAt(i);
            if (code > 0x20 && code !== 0xa0)
                return i;
            if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0b && code !== 0x0c && code !== 0xa0) {
                return i;
            }
        }
        return -1;
    }
    isTailMarkerChar(code) {
        return (code === 0x3e || // >
            code === 0x24 || // $
            code === 0x23 || // #
            code === 0x29 || // )
            code === 0x5d || // ]
            code === 0x3f // ?
        );
    }
    createActivity(overrides) {
        return {
            isStreaming: false,
            isAi: false,
            isWaiting: false,
            isCompleted: false,
            isSleeping: false,
            isThinking: false,
            lastActivityAt: 0,
            phaseDeadlineAt: 0,
            phaseKind: null,
            tail: '',
            ...overrides,
        };
    }
    classify(sessionId, data, preHasEsc, preHasOsc) {
        if (!data || typeof data !== 'string')
            return;
        let act = this.sessions.get(sessionId);
        if (!act) {
            act = this.createActivity();
            this.sessions.set(sessionId, act);
        }
        const hasEsc = preHasEsc !== undefined ? preHasEsc : data.indexOf('\x1b') !== -1;
        const hasOsc = preHasOsc !== undefined ? preHasOsc : (hasEsc && data.indexOf('\x1b]') !== -1);
        const tailHasEsc = act.tail.length > 0;
        // Any real output revokes the presence flag the daemon's liveness set.
        act.isSleeping = false;
        if (tailHasEsc || hasOsc) {
            const tailLen = act.tail.length;
            const boundary = tailHasEsc
                ? act.tail + (data.length > CONTROL_BOUNDARY_HEAD ? data.slice(0, CONTROL_BOUNDARY_HEAD) : data)
                : '';
            const scanDataForOsc = hasOsc;
            let waitOnIdx = -1;
            for (const m of WAIT_ON_MARKERS) {
                if (boundary) {
                    const bIdx = boundary.lastIndexOf(m);
                    if (bIdx > waitOnIdx)
                        waitOnIdx = bIdx;
                }
                if (scanDataForOsc) {
                    const dIdx = data.lastIndexOf(m);
                    if (dIdx !== -1 && tailLen + dIdx > waitOnIdx)
                        waitOnIdx = tailLen + dIdx;
                }
            }
            let waitOffIdx = -1;
            for (const m of WAIT_OFF_MARKERS) {
                if (boundary) {
                    const bIdx = boundary.lastIndexOf(m);
                    if (bIdx > waitOffIdx)
                        waitOffIdx = bIdx;
                }
                if (scanDataForOsc) {
                    const dIdx = data.lastIndexOf(m);
                    if (dIdx !== -1 && tailLen + dIdx > waitOffIdx)
                        waitOffIdx = tailLen + dIdx;
                }
            }
            if (waitOffIdx !== -1 && waitOffIdx > waitOnIdx) {
                act.tail = '';
                act.isWaiting = false;
                this.changed(sessionId);
                return;
            }
            if (waitOnIdx !== -1 && waitOnIdx > waitOffIdx) {
                act.tail = '';
                this.settlePhase(act);
                act.isWaiting = true;
                act.isStreaming = false;
                act.isCompleted = false;
                this.clearTimerIfIdle();
                this.changed(sessionId);
                return;
            }
        }
        // Keep only an incomplete OSC tail starting at ESC so ordinary ANSI CSI codes
        // do not prevent future plain-text chunks from taking the fast path.
        // Bounded reverse scan over the final TAIL_BYTES avoids O(N) scans on large bursts.
        if (hasEsc) {
            let lastEsc = -1;
            const minEscIdx = data.length > TAIL_BYTES ? data.length - TAIL_BYTES : 0;
            for (let i = data.length - 1; i >= minEscIdx; i--) {
                if (data.charCodeAt(i) === 0x1b) {
                    lastEsc = i;
                    break;
                }
            }
            if (lastEsc !== -1) {
                const candidate = data.slice(lastEsc);
                act.tail =
                    candidate.length === 1 || (candidate.charCodeAt(1) === 0x5d && candidate.indexOf('\x07') === -1)
                        ? candidate
                        : '';
            }
            else {
                act.tail = '';
            }
        }
        else if (tailHasEsc) {
            if (data.length < TAIL_BYTES) {
                const merged = act.tail + data;
                const lastEsc = merged.lastIndexOf('\x1b');
                if (lastEsc !== -1 && merged.length - lastEsc <= TAIL_BYTES) {
                    const candidate = merged.slice(lastEsc);
                    act.tail =
                        candidate.length === 1 || (candidate.charCodeAt(1) === 0x5d && candidate.indexOf('\x07') === -1)
                            ? candidate
                            : '';
                }
                else {
                    act.tail = '';
                }
            }
            else {
                act.tail = '';
            }
        }
        // Scan only the bounded tail so large bursts never run regexes over megabytes.
        const isTruncated = data.length > CLASSIFY_TAIL_BYTES;
        const tailData = isTruncated ? data.slice(-CLASSIFY_TAIL_BYTES) : data;
        const tailHasAnsi = hasEsc && tailData.indexOf('\x1b') !== -1;
        let cleanText = tailHasAnsi ? tailData.replace(OSC_RE, '').replace(ANSI_RE, '') : tailData;
        if (cleanText.indexOf(']1') !== -1) {
            cleanText = cleanText.replace(OSC_COLOR_REPLY_ECHO_RE, '');
        }
        const clean = cleanText.trim();
        if (!clean)
            return; // pure cursor moves, clears, redraws, or echoed OSC color replies
        const lastChar = clean.charCodeAt(clean.length - 1);
        if (lastChar === 0x3e || lastChar === 0x24 || lastChar === 0x23) {
            for (let i = 0; i < IDLE_PROMPT_RES.length; i++) {
                if (IDLE_PROMPT_RES[i].test(clean))
                    return;
            }
        }
        const firstChar = clean.charCodeAt(0);
        if (!isTruncated &&
            (firstChar === 0x57 ||
                firstChar === 0x77 ||
                firstChar === 0x43 ||
                firstChar === 0x63 ||
                firstChar === 0x49 ||
                firstChar === 0x69)) {
            for (let i = 0; i < SHELL_BANNER_RES.length; i++) {
                if (SHELL_BANNER_RES[i].test(clean))
                    return;
            }
        }
        if (!act.isAi && ACTIVITY_TEXT_MARKER_HINT_RE.test(tailData) && AI_MARKER_RE.test(tailData)) {
            act.isAi = true;
        }
        const isYesNo = (lastChar === 0x29 || lastChar === 0x5d) &&
            clean.length >= 5 &&
            clean.charCodeAt(clean.length - 3) === 0x2f &&
            YES_NO_TAIL_RE.test(clean.slice(-5));
        const isAiWait = act.isAi &&
            ((lastChar === 0x3f && clean.length < 240) ||
                (ACTIVITY_TEXT_MARKER_HINT_RE.test(clean) && WAIT_PROMPT_RE.test(clean)));
        if (isYesNo || isAiWait) {
            this.settlePhase(act);
            act.isWaiting = true;
            act.isStreaming = false;
            act.isCompleted = false;
            this.clearTimerIfIdle();
            this.changed(sessionId);
            return;
        }
        if (act.isWaiting)
            act.isWaiting = false;
        const wasStreaming = act.isStreaming;
        const now = Date.now();
        act.isStreaming = true;
        act.isThinking = false;
        act.isCompleted = false;
        act.lastActivityAt = now;
        act.phaseKind = 'idle';
        act.phaseDeadlineAt = now + IDLE_MS;
        this.ensureTimer(act.phaseDeadlineAt, now);
        if (!wasStreaming)
            this.changed(sessionId);
    }
    /** A settled record holds no pending phase transition; the completed badge arms separately. */
    settlePhase(act) {
        act.phaseKind = null;
        act.phaseDeadlineAt = 0;
    }
    /**
     * Arm or tighten the single deadline timer. Because streaming deadlines only
     * move forward, keeping an earlier scheduled timer avoids clearTimeout/setTimeout
     * churn on every chunk.
     */
    ensureTimer(targetAt, now) {
        if (targetAt <= 0 || this.inTick)
            return;
        if (this.sweepTimer !== null && this.sweepScheduledAt <= targetAt)
            return;
        if (this.sweepTimer !== null)
            clearTimeout(this.sweepTimer);
        this.sweepScheduledAt = targetAt;
        this.sweepTimer = setTimeout(() => this.tick(), Math.max(1, targetAt - now));
    }
    scheduleNextTick() {
        let minDeadline = 0;
        for (const slot of this.throttle.values()) {
            if (slot.flushAt > 0 && (minDeadline === 0 || slot.flushAt < minDeadline)) {
                minDeadline = slot.flushAt;
            }
        }
        for (const act of this.sessions.values()) {
            if (act.phaseDeadlineAt > 0 && (minDeadline === 0 || act.phaseDeadlineAt < minDeadline)) {
                minDeadline = act.phaseDeadlineAt;
            }
        }
        if (minDeadline === 0) {
            if (this.sweepTimer !== null)
                clearTimeout(this.sweepTimer);
            this.sweepTimer = null;
            this.sweepScheduledAt = 0;
            return;
        }
        if (this.sweepTimer !== null && this.sweepScheduledAt === minDeadline)
            return;
        if (this.sweepTimer !== null)
            clearTimeout(this.sweepTimer);
        this.sweepScheduledAt = minDeadline;
        this.sweepTimer = setTimeout(() => this.tick(), Math.max(1, minDeadline - Date.now()));
    }
    clearTimerIfIdle() {
        if (this.inTick || this.sweepTimer === null)
            return;
        for (const slot of this.throttle.values()) {
            if (slot.flushAt > 0)
                return;
        }
        for (const act of this.sessions.values()) {
            if (act.phaseDeadlineAt > 0)
                return;
        }
        clearTimeout(this.sweepTimer);
        this.sweepTimer = null;
        this.sweepScheduledAt = 0;
    }
    tick() {
        this.sweepTimer = null;
        this.sweepScheduledAt = 0;
        this.inTick = true;
        try {
            const now = Date.now();
            let dueThrottleIds = null;
            for (const [sessionId, slot] of this.throttle) {
                if (slot.flushAt > 0 && slot.flushAt <= now) {
                    if (dueThrottleIds === null)
                        dueThrottleIds = [];
                    dueThrottleIds.push(sessionId);
                }
            }
            if (dueThrottleIds !== null) {
                for (let i = 0; i < dueThrottleIds.length; i++) {
                    const sessionId = dueThrottleIds[i];
                    const slot = this.throttle.get(sessionId);
                    if (!slot || slot.flushAt <= 0 || slot.flushAt > now)
                        continue;
                    const pending = slot.pendingData;
                    const pendingHasEsc = slot.pendingHasEsc;
                    slot.flushAt = 0;
                    slot.pendingData = '';
                    slot.pendingHasEsc = false;
                    slot.lastRun = now;
                    this.classify(sessionId, pending, pendingHasEsc);
                }
            }
            const phaseNow = Date.now();
            let duePhaseIds = null;
            for (const [sessionId, act] of this.sessions) {
                if (act.phaseDeadlineAt > 0 && act.phaseDeadlineAt <= phaseNow) {
                    if (duePhaseIds === null)
                        duePhaseIds = [];
                    duePhaseIds.push(sessionId);
                }
            }
            if (duePhaseIds !== null) {
                for (let i = 0; i < duePhaseIds.length; i++) {
                    const sessionId = duePhaseIds[i];
                    const act = this.sessions.get(sessionId);
                    if (!act || act.phaseDeadlineAt <= 0 || act.phaseDeadlineAt > phaseNow)
                        continue;
                    if (act.phaseKind === 'idle') {
                        act.isStreaming = false;
                        if (act.isAi) {
                            // An agent turn that went quiet is thinking, not done: long tool calls
                            // and reasoning stretches produce silence without producing an exit.
                            act.isThinking = true;
                            act.phaseKind = 'think';
                            act.phaseDeadlineAt = phaseNow + THINK_CAP_MS;
                        }
                        else {
                            act.isCompleted = true;
                            act.phaseKind = 'done';
                            act.phaseDeadlineAt = phaseNow + DONE_HOLD_MS;
                        }
                        this.changed(sessionId);
                    }
                    else if (act.phaseKind === 'think') {
                        act.isThinking = false;
                        act.isCompleted = true;
                        act.phaseKind = 'done';
                        act.phaseDeadlineAt = phaseNow + DONE_HOLD_MS;
                        this.changed(sessionId);
                    }
                    else if (act.phaseKind === 'done') {
                        act.isCompleted = false;
                        act.isAi = false;
                        act.phaseKind = null;
                        act.phaseDeadlineAt = 0;
                        this.changed(sessionId);
                    }
                }
            }
        }
        finally {
            this.inTick = false;
            this.scheduleNextTick();
        }
    }
    changed(sessionId) {
        try {
            this.onChange(sessionId);
        }
        catch {
            // A UI listener must never break classification for later chunks.
        }
    }
    /** The shell died: settle as completed so a pet/chip lands on ✓, not spinning. */
    noteExited(sessionId) {
        const act = this.sessions.get(sessionId);
        if (!act)
            return;
        this.settlePhase(act);
        const th = this.throttle.get(sessionId);
        if (th) {
            th.flushAt = 0;
            th.pendingData = '';
            th.pendingHasEsc = false;
        }
        const now = Date.now();
        act.isStreaming = false;
        act.isWaiting = false;
        act.isSleeping = false;
        act.isThinking = false;
        act.isCompleted = true;
        act.phaseKind = 'done';
        act.phaseDeadlineAt = now + DONE_HOLD_MS;
        this.ensureTimer(act.phaseDeadlineAt, now);
        this.changed(sessionId);
    }
    /** Session row is gone: drop every timer and record so nothing leaks or repaints. */
    noteClosed(sessionId) {
        this.sessions.delete(sessionId);
        this.throttle.delete(sessionId);
        this.clearTimerIfIdle();
    }
    /**
     * Session-state hydration: the daemon knows liveness without any output, so a
     * session that sleeps while its PTY stays quiet is authoritative. 'sleeping'
     * is a presence level, weaker than every classifier signal — data clears it.
     */
    noteSleeping(sessionId) {
        let act = this.sessions.get(sessionId);
        if (!act) {
            act = this.createActivity({ isSleeping: true });
            this.sessions.set(sessionId, act);
            this.changed(sessionId);
            return;
        }
        if (act.isSleeping)
            return;
        act.isSleeping = true;
        this.changed(sessionId);
    }
    /**
     * Daemon says the session is live but quiet: ensure a presence row at 'idle'.
     * Also the wake path — revokes a sleeping flag that real output never cleared
     * (an idle shell stays silent, so hydration is the only signal some rows get).
     */
    noteRunning(sessionId) {
        let act = this.sessions.get(sessionId);
        if (!act) {
            act = this.createActivity();
            this.sessions.set(sessionId, act);
            this.changed(sessionId);
            return;
        }
        if (!act.isSleeping)
            return;
        act.isSleeping = false;
        this.changed(sessionId);
    }
    /**
     * Authoritative wait signal: the run-state file (`waiting_user`) saw an ask
     * tool call — output heuristics can miss TUI prompts whose last line is a
     * hint bar, so the card is the truth. Clearing only drops the flag; the
     * next output chunk re-derives streaming/thinking on its own.
     */
    noteWaiting(sessionId, waiting) {
        if (!sessionId)
            return;
        let act = this.sessions.get(sessionId);
        if (waiting) {
            if (!act) {
                act = this.createActivity({ isAi: true });
                this.sessions.set(sessionId, act);
            }
            if (act.isWaiting)
                return;
            this.settlePhase(act);
            act.isWaiting = true;
            act.isStreaming = false;
            act.isThinking = false;
            act.isCompleted = false;
            this.clearTimerIfIdle();
            this.changed(sessionId);
            return;
        }
        if (act && act.isWaiting) {
            act.isWaiting = false;
            this.changed(sessionId);
        }
    }
    dispose() {
        if (this.sweepTimer !== null) {
            clearTimeout(this.sweepTimer);
            this.sweepTimer = null;
        }
        this.sweepScheduledAt = 0;
        this.sessions.clear();
        this.throttle.clear();
    }
}
exports.SessionActivityTracker = SessionActivityTracker;
//# sourceMappingURL=session-activity.js.map
window.SessionActivityTracker = exports.SessionActivityTracker;
window.sessionActivityLevel = exports.sessionActivityLevel;
