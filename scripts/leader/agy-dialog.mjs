// agy-dialog.mjs - detect Agy CLI interactive TUI dialogs (workspace trust or choice prompts) from pane buffers.
//
// Fallback layer when an Agy worker stops on a TUI prompt instead of progressing (e.g.
// "Accessing workspace: <cwd> / Do you trust the contents of this project? / > Yes, I trust this folder / No, exit").
// Read-only: reading a pane buffer never writes to any terminal.

import fs from "node:fs";
import path from "node:path";
import { McpStdio } from "./close-worker.mjs";
import { defaultDirs, readRegistry } from "./fleet-watch.mjs";
import { normWinTrustPath } from "./agy-trust.mjs";

const TEXT_MAX = 400;
const TAIL_LINES = 40;

function clip(value) {
  const s = String(value ?? "").trim();
  return s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX)}...` : s;
}

/**
 * Strip ANSI escape sequences (CSI/OSC/charset) and resolve carriage-return line overwrites into clean text lines.
 */
export function stripAnsi(raw) {
  if (typeof raw !== "string" || !raw) return "";
  const cleaned = raw
    // OSC sequences: ESC ] ... (BEL or ST)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    // CSI sequences: ESC [ ... final byte
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    // Single-char ESC sequences (charset, keypad, etc.)
    .replace(/\x1b[@-Z\\-_]/g, "")
    // Normalize CRLF before handling bare CR overwrites
    .replace(/\r\n/g, "\n");
  return cleaned
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r").filter((p) => p.length > 0);
      return parts.length ? parts[parts.length - 1] : "";
    })
    .join("\n");
}

function stripBoxChrome(line) {
  return line
    .replace(/^[\s│┃┆┇┊┋║|]+/, "")
    .replace(/[\s│┃┆┇┊┋║|]+$/, "")
    .trim();
}

function isBoxBorder(line) {
  const t = line.trim();
  return !t || /^[─━┄┅┈┉═┌┐└┘├┤┬┴┼╭╮╰╯+\-=]+$/.test(t);
}

function isFooterHint(line) {
  return /(?:enter\s+to\s+(?:confirm|select|submit)|use\s+(?:arrow|up\/down)|↑\s*\/?\s*↓|esc\s+to\s+(?:cancel|exit)|ctrl\+c)/i.test(line);
}

function isShellPrompt(line) {
  return /^PS\s+[A-Za-z]:\\[^>]*>\s*$/.test(line) || /^[A-Za-z]:\\[^>]*>\s*$/.test(line);
}

function keysForSelection(count, selectedIndex, targetIndex) {
  const delta = targetIndex - selectedIndex;
  return [...Array(Math.abs(delta)).fill(delta > 0 ? "down" : "up"), "enter"];
}

function buildDialog({ kind, workspace = null, question, options, selectedIndex }) {
  const sel = Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < options.length ? selectedIndex : 0;
  const answerKeys = options.map((_, i) => keysForSelection(options.length, sel, i));
  const trustOptionIndex = kind === "trust_workspace" ? options.findIndex((o) => /\byes\b.*trust/i.test(o.label)) : -1;
  return {
    source: "agy-pane",
    kind,
    isTrustDialog: kind === "trust_workspace",
    ...(workspace ? { workspace } : {}),
    question: clip(question),
    options,
    selectedIndex: sel,
    ...(kind === "trust_workspace" ? { trustOptionIndex } : {}),
    questions: [
      {
        id: kind === "trust_workspace" ? "agy-trust" : "agy-choice",
        question: clip(question),
        options,
        recommended: sel,
        multi: false,
        answerKeys,
      },
    ],
    answerKeys,
    finishKeys: [],
    answerable: options.length > 0,
  };
}

const SELECTED_OPT_RE = /^(?:[>❯›▸●])\s*(?:\d+[.)]\s*)?(.+)$/;
const NUMBERED_OPT_RE = /^\d+[.)]\s+(.+)$/;
const TRUST_QUESTION_RE = /Do you trust the contents of this project\??/i;
const ACCESSING_WS_RE = /Accessing workspace:\s*(.+)$/i;
const CHOICE_PROMPT_RE = /(?:\?\s*$|^(?:Select|Choose|Allow|Overwrite|Confirm|Trust|Do you|Would you|Proceed|Approve)\b)/i;

/**
 * Inspect the tail of a terminal pane buffer and return a structured dialog descriptor when Agy is visibly
 * parked on a workspace trust dialog or interactive choice dialog; returns null otherwise.
 */
export function detectAgyDialog(rawBuffer) {
  if (typeof rawBuffer !== "string" || !rawBuffer.trim()) return null;
  const allLines = stripAnsi(rawBuffer)
    .split("\n")
    .map((l) => stripBoxChrome(l))
    .filter((l) => !isBoxBorder(l));
  if (!allLines.length) return null;

  const tail = allLines.slice(-TAIL_LINES);
  const lastNonFooter = [...tail].reverse().find((l) => !isFooterHint(l)) ?? "";
  if (isShellPrompt(lastNonFooter)) return null;

  // 1) Workspace trust dialog (highest precision).
  let trustIdx = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (TRUST_QUESTION_RE.test(tail[i])) {
      trustIdx = i;
      break;
    }
  }
  if (trustIdx >= 0) {
    // Only treat as active if the trust prompt sits near the bottom of the pane (not scrolled far past by active work).
    const after = tail.slice(trustIdx + 1).filter((l) => !isFooterHint(l));
    if (after.length > 0 && after.length <= 8) {
      let workspace = null;
      for (let i = trustIdx - 1; i >= Math.max(0, trustIdx - 5); i--) {
        const m = ACCESSING_WS_RE.exec(tail[i]);
        if (m) {
          workspace = m[1].trim();
          break;
        }
      }
      const options = [];
      let selectedIndex = 0;
      for (const line of after) {
        const selM = SELECTED_OPT_RE.exec(line);
        if (selM) {
          selectedIndex = options.length;
          options.push({ label: clip(selM[1]) });
          continue;
        }
        const numM = NUMBERED_OPT_RE.exec(line);
        if (numM) {
          options.push({ label: clip(numM[1]) });
          continue;
        }
        if (/^(?:Yes\b|No\b)/i.test(line) && line.length <= 120) {
          options.push({ label: clip(line) });
        }
      }
      if (options.some((o) => /\btrust\b/i.test(o.label)) || options.some((o) => /\bno,\s*exit\b/i.test(o.label))) {
        return buildDialog({
          kind: "trust_workspace",
          workspace,
          question: tail[trustIdx],
          options,
          selectedIndex,
        });
      }
    }
  }

  // 2) Generic Agy interactive choice/confirmation dialog near the tail of the pane.
  const activeTail = tail.slice(-20);
  const contentLines = activeTail.filter((l) => !isFooterHint(l));
  const hasFooter = activeTail.length > contentLines.length;
  if (contentLines.length < 3) return null;

  // Walk backwards from the bottom to find a contiguous option list (2..8 short lines) with exactly one highlighted cursor line.
  const maxOpts = Math.min(8, contentLines.length - 1);
  for (let optCount = maxOpts; optCount >= 2; optCount--) {
    const startIdx = contentLines.length - optCount;
    const block = contentLines.slice(startIdx);
    if (block.some((l) => l.length > 140)) continue;
    let selectedIdx = -1;
    let selectedCount = 0;
    const options = [];
    let valid = true;
    for (let i = 0; i < block.length; i++) {
      const line = block[i];
      const selM = SELECTED_OPT_RE.exec(line);
      if (selM) {
        selectedCount++;
        selectedIdx = i;
        options.push({ label: clip(selM[1]) });
      } else {
        const numM = NUMBERED_OPT_RE.exec(line);
        const label = numM ? numM[1] : line;
        // Plain prose ending with a sentence period is unlikely to be a short menu item unless numbered or footer is present.
        if (!numM && !hasFooter && /[.!]\s*$/.test(label) && label.length > 60) {
          valid = false;
          break;
        }
        options.push({ label: clip(label) });
      }
    }
    if (!valid || selectedCount !== 1) continue;

    // Look immediately above the option block (1..2 lines) for a question / confirmation prompt.
    let questionLine = null;
    for (let q = startIdx - 1; q >= Math.max(0, startIdx - 2); q--) {
      const cand = contentLines[q];
      if (CHOICE_PROMPT_RE.test(cand) && cand.length <= 240) {
        questionLine = cand;
        break;
      }
    }
    if (!questionLine) continue;

    return buildDialog({
      kind: "choice",
      question: questionLine,
      options,
      selectedIndex: selectedIdx,
    });
  }

  return null;
}

function trustKeysForPath(p) {
  if (typeof p !== "string" || !p.trim()) return [];
  const out = new Set();
  out.add(normWinTrustPath(p).toLowerCase());
  try {
    const real = fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
    out.add(normWinTrustPath(real).toLowerCase());
  } catch {}
  return [...out];
}

export function sameTrustWorkspace(a, b) {
  const ka = trustKeysForPath(a);
  const kb = trustKeysForPath(b);
  if (!ka.length || !kb.length) return false;
  return ka.some((x) => kb.includes(x));
}

/**
 * Check whether `dialog` is specifically the workspace trust dialog for THIS round's cwd AND the cursor is already on
 * "Yes, I trust this folder" (so sending a single Enter is safe and cannot hit "No, exit").
 */
export function isTrustDialogForRound(dialog, { roundCwd = null, jobCwd = null, paneCwd = null } = {}) {
  if (!dialog || dialog.kind !== "trust_workspace") return { match: false, reason: "not a trust dialog" };
  if (dialog.trustOptionIndex == null || dialog.trustOptionIndex < 0) return { match: false, reason: "no trust option found" };
  if (dialog.selectedIndex !== dialog.trustOptionIndex) {
    return { match: false, reason: `cursor is on option ${dialog.selectedIndex}, not trust option ${dialog.trustOptionIndex}` };
  }
  const expectedCwd = roundCwd || jobCwd || paneCwd || null;
  if (!expectedCwd) return { match: false, reason: "round cwd is unknown" };
  if (!dialog.workspace) return { match: false, reason: "dialog does not show workspace path" };
  if (!sameTrustWorkspace(dialog.workspace, expectedCwd)) {
    return { match: false, reason: `dialog workspace ${dialog.workspace} does not match round cwd ${expectedCwd}` };
  }
  return { match: true, workspace: dialog.workspace, expectedCwd };
}

// Agy pane "stopped" detection. The TUI redraws a braille spinner line ("⣯  3/6 steps · Reading file...") many times a
// second while a turn runs, so a stopped pane is one whose tail shows something AFTER the last activity line.
const AGY_ACTIVITY_RE = /^(?:[\u2801-\u28ff]|\d+\/\d+\s+steps\s+·|(?:Working|Thinking|Reading|Running|Writing|Editing|Searching|Exploring|Analyzing|Planning)\b.*\.\.\.)/;
const AGY_API_ERROR_RE = /\b(?:INVALID_ARGUMENT|RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|PERMISSION_DENIED|FAILED_PRECONDITION|UNAUTHENTICATED)\b.*\(code \d{3}\)/;
const AGY_ERROR_ID_RE = /^Error ID:/;
const AGY_FOOTER_RE = /\?\s*for shortcuts|Accept-edits mode|^>\s*$/i;
const AGY_BG_TASKS_RE = /\b[1-9]\d*\s+task\(s\)/;
const RESTORE_SEPARATOR_RE = /^──\s*phiên trước\s*──$/;

/**
 * Classify an Agy pane tail (raw ANSI) as stopped, or null while it works or when nothing is recognisable.
 * - api_error: an API error line (`INVALID_ARGUMENT (code 400)` …) or `Error ID:` sits after the last activity line.
 * - restored: the pane was restored after an app restart (`── phiên trước ──`) and no Agy output followed it: agy is gone.
 * - idle: the input box / `? for shortcuts` footer sits after the last activity line and the footer shows no background
 *   task. One sample is not proof (the footer is redrawn while working too): callers confirm with an unchanged lastSeq.
 * Returns { kind, line } with `line` clipped to 400 chars.
 */
export function detectAgyStopped(rawBuffer) {
  if (typeof rawBuffer !== "string" || !rawBuffer.trim()) return null;
  const lines = stripAnsi(rawBuffer)
    .split("\n")
    .map((l) => stripBoxChrome(l))
    .filter((l) => !isBoxBorder(l));
  if (!lines.length) return null;
  const isAgyLine = (l) => AGY_ACTIVITY_RE.test(l) || AGY_FOOTER_RE.test(l) || AGY_API_ERROR_RE.test(l) || AGY_ERROR_ID_RE.test(l);
  const lastIndex = (re) => {
    for (let i = lines.length - 1; i >= 0; i--) if (re.test(lines[i])) return i;
    return -1;
  };
  const sepIdx = lastIndex(RESTORE_SEPARATOR_RE);
  if (sepIdx >= 0 && !lines.slice(sepIdx + 1).some(isAgyLine)) return { kind: "restored", line: clip(lines[sepIdx]) };

  const activityIdx = lastIndex(AGY_ACTIVITY_RE);
  const errLines = [lastIndex(AGY_API_ERROR_RE), lastIndex(AGY_ERROR_ID_RE)].filter((i) => i > activityIdx).sort((a, b) => a - b);
  if (errLines.length) return { kind: "api_error", line: clip(errLines.map((i) => lines[i]).join(" ")) };
  const footerIdx = lastIndex(AGY_FOOTER_RE);
  if (footerIdx > activityIdx) {
    const statusLine = lines[lastIndex(/\?\s*for shortcuts/i)] ?? "";
    if (AGY_BG_TASKS_RE.test(statusLine)) return null;
    return { kind: "idle", line: clip(lines[footerIdx]) };
  }
  return null;
}

/** Read a test-injected pane snapshot from `LEADER_PANE_SNAPSHOT_DIR` (JSON `{cwd, buffer, lastSeq}` or plain `.txt`). */
export function readSnapshotFromDir(dir, terminal) {
  if (!dir || !terminal) return null;
  const jsonFile = path.join(dir, `${terminal}.json`);
  try {
    const raw = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
    if (raw && typeof raw === "object") {
      return {
        terminal,
        cwd: typeof raw.cwd === "string" ? raw.cwd : null,
        buffer: typeof raw.buffer === "string" ? raw.buffer : "",
        lastSeq: typeof raw.lastSeq === "number" ? raw.lastSeq : null,
      };
    }
  } catch {}
  const txtFile = path.join(dir, `${terminal}.txt`);
  try {
    return {
      terminal,
      cwd: null,
      buffer: fs.readFileSync(txtFile, "utf8"),
      lastSeq: null,
    };
  } catch {}
  return null;
}

function extractTerminalRows(answer) {
  if (!answer || typeof answer !== "object") return [];
  if (Array.isArray(answer.terminals)) return answer.terminals;
  if (Array.isArray(answer.sessions)) return answer.sessions;
  if (Array.isArray(answer.items)) return answer.items;
  if (Array.isArray(answer)) return answer;
  return [];
}

const BRIDGE_FILES = ["bridge-dev.json", "bridge.json", "antifan_bridge_dev.json", "antifan_bridge.json"];
const PANE_PROBE_TIMEOUT_MS = 10_000;
const PANE_TAIL_WAIT_MS = 2_000;

function hasLiveBridgeForConfig(env, configDir) {
  if (env?.ANTIFAN_BRIDGE_PORT) return true;
  if (!configDir) return false;
  return BRIDGE_FILES.some((f) => fs.existsSync(path.join(configDir, f)));
}

/**
 * Read a worker pane's live tail + cwd (or `LEADER_PANE_SNAPSHOT_DIR` in isolated tests). The cwd comes from
 * `terminal.list { includeBuffer: false }`; the buffer from `terminal.wait` output-match on any character, which answers
 * at once with that pane's last 4096 raw bytes (`outputTail`) and `lastSeq`. `terminal.list { includeBuffer: true }`
 * is no use here: it splits one byte budget over every session, so a background pane comes back with ~100 bytes.
 * Fail-open: returns null when not run from a marked Leader or when AntiFan MCP is unavailable.
 */
export async function readPaneSnapshot(terminal, env = process.env, deps = {}) {
  if (!terminal) return null;
  const snapDir = env?.LEADER_PANE_SNAPSHOT_DIR?.trim();
  if (snapDir) return readSnapshotFromDir(snapDir, terminal);

  const own = env?.ANTIFAN_TERMINAL_SESSION_ID || null;
  const configDir = defaultDirs(env).configDir;
  const registry = (deps.readRegistry ?? readRegistry)(configDir);
  if (!own || !registry || !Array.isArray(registry.leaders) || !registry.leaders.includes(own)) return null;
  if (registry.workers?.[terminal]?.leaderId !== own) return null;
  if (!deps.mcp && !hasLiveBridgeForConfig(env, configDir)) return null;

  const mcp = deps.mcp ?? new McpStdio();
  const timeoutMs = deps.timeoutMs ?? PANE_PROBE_TIMEOUT_MS;
  let timer = null;
  try {
    const query = (async () => {
      if (!deps.mcp) await mcp.start();
      const rows = extractTerminalRows(await mcp.call("terminal.list", { includeBuffer: false }));
      const hit = rows.find((r) => (r?.id ?? r?.sessionId) === terminal);
      if (!hit) return null;
      const tail = await mcp.call("terminal.wait", { sessionId: terminal, condition: "output-match", pattern: "[\\s\\S]", timeoutMs: PANE_TAIL_WAIT_MS });
      return {
        terminal,
        cwd: typeof hit.cwd === "string" ? hit.cwd : null,
        buffer: typeof tail?.outputTail === "string" ? tail.outputTail : "",
        lastSeq: typeof tail?.lastSeq === "number" ? tail.lastSeq : null,
      };
    })();
    return await Promise.race([
      query,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("pane probe timed out")), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (!deps.mcp) mcp.stop();
  }
}
