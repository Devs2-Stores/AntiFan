/**
 * AntiFan Browser Desktop - Semantic Reference Isolated World Executor (World 1004)
 * Pure isolated-world script builder for fail-closed, synchronous DOM action execution.
 */

import { CapabilityError } from '../../shared/control-plane-contracts';
import {
  ISOLATED_AGENT_WORLD_ID,
  RendererActionRequest,
  RendererActionResponse,
  validateActionResponse,
} from './semantic-ref-types';
import { SECRET_FIELD_ATTRIBUTE } from './screenshot-guard-css';

export { ISOLATED_AGENT_WORLD_ID, validateActionResponse };

/**
 * The renderer request plus two flags only this executor reads. `forTyping` marks a focus
 * pre-flight that precedes text entry (a zero-size field can still take typed text, so it must not
 * be refused as an unclickable target); `controlState` turns a probe into a pure read of a
 * checkbox / radio / switch state that skips the visibility pre-flight.
 */
export type IsolatedExecutorRequest = RendererActionRequest & {
  forTyping?: boolean;
  controlState?: boolean;
  /** Actionability auto-wait timeout in ms (default 1500, clamped 200..10000). */
  actionTimeoutMs?: number;
  /** Optional tabId included in structured nextCall recovery hints. */
  tabId?: string;
};

export const DEFAULT_ACTION_TIMEOUT_MS = 1500;
export const MIN_ACTION_TIMEOUT_MS = 200;
export const MAX_ACTION_TIMEOUT_MS = 10_000;

/** Clamps an optional actionability auto-wait timeout to 200..10000 ms (default 1500). */
export function clampActionTimeoutMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_ACTION_TIMEOUT_MS;
  return Math.max(MIN_ACTION_TIMEOUT_MS, Math.min(MAX_ACTION_TIMEOUT_MS, Math.floor(value)));
}

export interface StructuredNextCall {
  tool: string;
  args: Record<string, unknown>;
  note?: string;
}

export interface OccludedBySummary {
  selector: string;
  tag?: string;
  id?: string;
  role?: string;
  text?: string;
  relation?: 'foreign' | 'ancestor';
  isModalLike?: boolean;
}

/**
 * Builds structured recovery guidance (`nextCall`, and `occludedBy` for occlusion refusals)
 * so an agent can self-recover from stale refs or non-actionable/occluded targets in one turn.
 */
export function buildActionErrorRecovery(input: {
  code: string;
  tabId?: string;
  ref?: string;
  selector?: string;
  reason?: string;
  occludedBy?: OccludedBySummary;
  obscuredBy?: string;
}): { nextCall?: StructuredNextCall; occludedBy?: OccludedBySummary } | undefined {
  const tabArgs: Record<string, unknown> = input.tabId ? { tabId: input.tabId } : {};
  const code = String(input.code || '').trim();
  if (
    code === 'REF_STALE' ||
    code === 'REF_NOT_FOUND' ||
    code === 'REF_DETACHED' ||
    code === 'REF_AMBIGUOUS'
  ) {
    return {
      nextCall: {
        tool: 'anti.inspect.snapshot',
        args: { ...tabArgs, diff: true, compact: true },
        note: 'Refresh stale or missing semantic refs before retrying',
      },
    };
  }
  if (code === 'REF_DOCUMENT_MUTATED') {
    return {
      nextCall: {
        tool: 'anti.inspect.snapshot',
        args: { ...tabArgs, compact: true },
        note: 'Document URL changed; capture fresh refs on the current page',
      },
    };
  }
  if (code === 'TARGET_OBSCURED' || (code === 'ELEMENT_NOT_ACTIONABLE' && input.reason === 'covered-by')) {
    const summary: OccludedBySummary | undefined = input.occludedBy
      ?? (input.obscuredBy
        ? {
            selector: input.obscuredBy,
            isModalLike: /(?:modal|popup|overlay|backdrop|dialog|drawer|cookie|banner|paywall)/i.test(input.obscuredBy),
          }
        : undefined);
    const nextCall: StructuredNextCall = summary?.isModalLike
      ? {
          tool: 'anti.agent.sequence',
          args: { ...tabArgs, actions: [{ type: 'dismissModals' }] },
          note: 'Dismiss the covering modal/overlay before retrying',
        }
      : {
          tool: 'anti.agent.cursor.scroll',
          args: { ...tabArgs, deltaY: -240 },
          note: 'Scroll the target clear of the covering element before retrying',
        };
    return { ...(summary ? { occludedBy: summary } : {}), nextCall };
  }
  if (code === 'ELEMENT_OUT_OF_VIEWPORT') {
    return {
      nextCall: {
        tool: 'anti.agent.cursor.scroll',
        args: { ...tabArgs, ...(input.selector ? { selector: input.selector } : { deltaY: 320 }) },
        note: 'Scroll the target into the viewport before retrying',
      },
    };
  }
  if (code === 'ELEMENT_NOT_ACTIONABLE' || code === 'ELEMENT_NOT_VISIBLE' || code === 'ELEMENT_DISABLED' || code === 'TARGET_ZERO_SIZE') {
    const useDiff = code === 'ELEMENT_NOT_VISIBLE' || code === 'ELEMENT_DISABLED' || input.reason === 'hidden' || input.reason === 'disabled';
    return {
      nextCall: {
        tool: 'anti.inspect.snapshot',
        args: { ...tabArgs, ...(useDiff ? { diff: true } : {}), compact: true },
        note:
          code === 'ELEMENT_DISABLED' || input.reason === 'disabled'
            ? 'Inspect prerequisite fields to enable this control'
            : code === 'TARGET_ZERO_SIZE'
              ? 'Target the visible wrapping label or control ref'
              : 'Inspect live actionable elements before retrying',
      },
    };
  }
  return undefined;
}

/** Longest field value echoed back after typing; the tail is kept because typed text lands last. */
export const FIELD_READBACK_MAX_CHARS = 500;

/**
 * Page-side field read-back shared by the synthetic type path and the trusted type verification
 * script. One definition so both paths agree on what "the text is in the field" means. A password
 * input is compared but never echoed.
 */
const FIELD_READBACK_SOURCE = `function isContentEditableNode(el) {
  if (!el) return false;
  if (el.isContentEditable === true) return true;
  let cur = el;
  for (let depth = 0; cur && depth < 12; depth++) {
    if (typeof cur.getAttribute === 'function') {
      const ce = cur.getAttribute('contenteditable');
      if (ce !== null && ce !== undefined) {
        const norm = String(ce).trim().toLowerCase();
        if (norm === 'false') return false;
        if (norm === '' || norm === 'true' || norm === 'plaintext-only') return true;
      }
    }
    cur = cur.parentElement || null;
  }
  return false;
}
function activeEditable() {
  let active = document.activeElement;
  for (let depth = 0; active && depth < 8; depth++) {
    if (active.shadowRoot && active.shadowRoot.activeElement) { active = active.shadowRoot.activeElement; continue; }
    if (active.tagName === 'IFRAME') {
      try {
        const inner = active.contentDocument && active.contentDocument.activeElement;
        if (inner && inner !== active.contentDocument.body) { active = inner; continue; }
      } catch {}
    }
    break;
  }
  return active && active !== document.body && active !== document.documentElement ? active : null;
}
function fieldReadBack(el, expected, clear) {
  if (!el) return { verified: null };
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  const editable = isContentEditableNode(el);
  let current;
  if (tag === 'input' || tag === 'textarea') current = String(el.value == null ? '' : el.value);
  else if (editable) current = typeof el.innerText === 'string' ? el.innerText : String(el.textContent || '');
  else return { verified: null };
  const fold = (s) => (editable ? String(s).replace(/\\s+/g, ' ').trim() : String(s).replace(/\\u00a0/g, ' ').replace(/\\r\\n/g, '\\n'));
  const cur = fold(current);
  const exp = fold(expected);
  const verified = clear ? cur === exp : cur.includes(exp);
  if (tag === 'input' && String(el.type || '').toLowerCase() === 'password') return { verified };
  if (cur.length > ${FIELD_READBACK_MAX_CHARS}) return { verified, readBack: cur.slice(-${FIELD_READBACK_MAX_CHARS}), readBackTruncated: true };
  return { verified, readBack: cur };
}`;

/** Result of the page-side field read-back. `verified: null` means the field could not be read. */
export interface FieldReadBack {
  verified: boolean | null;
  readBack?: string;
  readBackTruncated?: boolean;
}

/** Script that reads the focused field once the page has had a moment to revert the edit. */
export function buildFieldReadBackScript(expectedText: string, clear: boolean, delayMs = 40): string {
  const safeDelay = Number.isFinite(delayMs) ? Math.max(0, Math.floor(delayMs)) : 40;
  return `(async () => {
    try {
      ${FIELD_READBACK_SOURCE}
      const yieldMacrotask = () => new Promise((resolve) => {
        if (typeof MessageChannel === 'function') {
          const ch = new MessageChannel();
          ch.port1.onmessage = () => {
            try { ch.port1.close(); } catch {}
            try { ch.port2.close(); } catch {}
            resolve();
          };
          ch.port2.postMessage(0);
        } else {
          Promise.resolve().then(() => resolve());
        }
      });
      if (${safeDelay} > 0 && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
        await new Promise((resolve) => setTimeout(resolve, ${safeDelay}));
      } else {
        await yieldMacrotask();
        await yieldMacrotask();
      }
      const result = fieldReadBack(activeEditable(), ${JSON.stringify(expectedText)}, ${clear ? 'true' : 'false'});
      return { ok: true, verified: result.verified, readBack: result.readBack, readBackTruncated: result.readBackTruncated };
    } catch (err) {
      return { ok: false, verified: null };
    }
  })()`;
}

/** Narrows a raw isolated-world answer to a read-back; anything unexpected reads as "could not verify". */
export function parseFieldReadBack(raw: unknown): FieldReadBack {
  if (!raw || typeof raw !== 'object') return { verified: null };
  const obj = raw as Record<string, unknown>;
  if (obj.ok !== true || (typeof obj.verified !== 'boolean' && obj.verified !== null)) return { verified: null };
  return {
    verified: obj.verified as boolean | null,
    ...(typeof obj.readBack === 'string' ? { readBack: obj.readBack } : {}),
    ...(obj.readBackTruncated === true ? { readBackTruncated: true } : {}),
  };
}

/** A text / role locator for one element, resolved in the page instead of from a prior snapshot. */
export interface ElementLocator {
  /** ARIA role, explicit (`role` attribute) or implicit (`button`, `link`, `textbox`, ...). */
  role?: string;
  /** Accessible name; an exact (case-insensitive) match wins over a substring match. */
  name?: string;
  /** Visible text; resolves to the smallest element that contains it. */
  text?: string;
  /** Zero-based pick among several matches; without it more than one match is ambiguous. */
  nth?: number;
  /** CSS selector confining the search to its subtree(s). */
  within?: string;
}

const LOCATOR_KEYS: readonly string[] = ['role', 'name', 'text', 'nth', 'within'];
const LOCATOR_STRING_MAX = 300;

/** Validates an untrusted `locator` argument; the error names what is allowed. */
export function parseElementLocator(value: unknown): ElementLocator {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CapabilityError('INVALID_ARGUMENT', `locator must be an object with ${LOCATOR_KEYS.join(', ')} (at least one of role, name, text)`, { validKeys: [...LOCATOR_KEYS] });
  }
  const raw = value as Record<string, unknown>;
  const unknown = Object.keys(raw).filter((key) => !LOCATOR_KEYS.includes(key));
  if (unknown.length > 0) {
    throw new CapabilityError('INVALID_ARGUMENT', `locator has unknown key(s) ${unknown.map((k) => JSON.stringify(k)).join(', ')}; valid keys are ${LOCATOR_KEYS.join(', ')}`, { unknownKeys: unknown, validKeys: [...LOCATOR_KEYS] });
  }
  const out: ElementLocator = {};
  for (const key of ['role', 'name', 'text', 'within'] as const) {
    const entry = raw[key];
    if (entry === undefined) continue;
    if (typeof entry !== 'string' || !entry.trim() || entry.length > LOCATOR_STRING_MAX) {
      throw new CapabilityError('INVALID_ARGUMENT', `locator.${key} must be a non-empty string of at most ${LOCATOR_STRING_MAX} characters`, { key });
    }
    out[key] = key === 'role' ? entry.trim().toLowerCase() : entry.trim();
  }
  if (raw.nth !== undefined) {
    if (typeof raw.nth !== 'number' || !Number.isInteger(raw.nth) || raw.nth < 0 || raw.nth > 10_000) {
      throw new CapabilityError('INVALID_ARGUMENT', 'locator.nth must be a zero-based non-negative integer', { key: 'nth' });
    }
    out.nth = raw.nth;
  }
  if (out.role === undefined && out.name === undefined && out.text === undefined) {
    throw new CapabilityError('INVALID_ARGUMENT', 'locator needs at least one of role, name or text; nth and within only narrow a match', { validKeys: [...LOCATOR_KEYS] });
  }
  return out;
}

const CONTROL_STATE_ON = ['true', 'on', 'checked', 'yes', '1', 'selected', 'pressed', 'enabled'];
const CONTROL_STATE_OFF = ['false', 'off', 'unchecked', 'no', '0', 'unselected', 'unpressed', 'disabled'];

/** Reads the desired state of `set_control`: a boolean, 1/0, or a word such as "on" / "unchecked". */
export function parseControlStateInput(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === 0) return value === 1;
  if (typeof value === 'string') {
    const word = value.trim().toLowerCase();
    if (CONTROL_STATE_ON.includes(word)) return true;
    if (CONTROL_STATE_OFF.includes(word)) return false;
  }
  throw new CapabilityError(
    'INVALID_ARGUMENT',
    `state must be true or false (or one of ${[...CONTROL_STATE_ON, ...CONTROL_STATE_OFF].join(', ')}); got ${JSON.stringify(value)}`,
    { validStates: { on: CONTROL_STATE_ON, off: CONTROL_STATE_OFF } }
  );
}

export function buildIsolatedExecutorScript(request: IsolatedExecutorRequest): string {
  const resolvedActionTimeoutMs = clampActionTimeoutMs(request.actionTimeoutMs);
  const normalizedRequest: IsolatedExecutorRequest = {
    ...request,
    actionTimeoutMs: resolvedActionTimeoutMs,
  };
  const reqJson = JSON.stringify(normalizedRequest);

  // The body below is a template literal, so a bare backtick anywhere inside it - including inside a
  // comment - ends the string and turns the following JavaScript into TypeScript. Write markdown-style
  // references as \`name\` with the backslash, and leave regular expressions double-escaped (\\s).
  return `(async () => {
    try {
      const req = ${reqJson};
      const actionTimeoutMs = typeof req.actionTimeoutMs === 'number' && Number.isFinite(req.actionTimeoutMs)
        ? Math.max(${MIN_ACTION_TIMEOUT_MS}, Math.min(${MAX_ACTION_TIMEOUT_MS}, Math.floor(req.actionTimeoutMs)))
        : ${DEFAULT_ACTION_TIMEOUT_MS};
      const tabArgs = typeof req.tabId === 'string' && req.tabId.trim() ? { tabId: req.tabId.trim() } : {};

      function buildSnapshotNextCall(useDiff, note) {
        return {
          tool: 'anti.inspect.snapshot',
          args: { ...tabArgs, ...(useDiff ? { diff: true } : {}), compact: true },
          ...(note ? { note } : {}),
        };
      }

      function buildOcclusionNextCall(summary) {
        if (summary && summary.isModalLike) {
          return {
            tool: 'anti.agent.sequence',
            args: { ...tabArgs, actions: [{ type: 'dismissModals' }] },
            note: 'Dismiss the covering modal/overlay before retrying',
          };
        }
        return {
          tool: 'anti.agent.cursor.scroll',
          args: { ...tabArgs, deltaY: -240 },
          note: 'Scroll the target clear of the covering element before retrying',
        };
      }

      function summarizeOccludingNode(node, relation) {
        const selector = describeNode(node);
        const tag = node && node.tagName ? String(node.tagName).toLowerCase() : 'unknown';
        const id = node && node.id ? String(node.id) : '';
        let role = '';
        let ariaModal = false;
        let cls = '';
        let text = '';
        try {
          role = node && typeof node.getAttribute === 'function' ? String(node.getAttribute('role') || '').trim().toLowerCase() : '';
          ariaModal = Boolean(node && typeof node.getAttribute === 'function' && node.getAttribute('aria-modal') === 'true');
          cls = node ? (typeof node.className === 'string' ? node.className : (node.getAttribute ? String(node.getAttribute('class') || '') : '')) : '';
          text = node ? String(node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80) : '';
        } catch {}
        const isModalLike = Boolean(
          ariaModal ||
          role === 'dialog' ||
          role === 'alertdialog' ||
          /\\b(modal|popup|overlay|backdrop|dialog|drawer|cookie|banner|paywall|lightbox)\\b/i.test(cls + ' ' + id)
        );
        return {
          selector,
          tag,
          ...(id ? { id } : {}),
          ...(role ? { role } : {}),
          ...(text ? { text } : {}),
          ...(relation ? { relation } : {}),
          isModalLike,
        };
      }

      // 1. Guard against pre-action navigation / URL mutation
      if (typeof req.documentUrl === 'string' && req.documentUrl.trim() && window.location.href !== req.documentUrl.trim()) {
        return {
          ok: false,
          error: 'Document URL mutated before execution: expected "' + req.documentUrl + '", current "' + window.location.href + '"',
          code: 'REF_DOCUMENT_MUTATED',
          metadata: {
            nextCall: buildSnapshotNextCall(false, 'Document URL changed; capture fresh refs on the current page'),
          },
        };
      }

      function implicitRoleForRef(el) {
        if (!el || typeof el.getAttribute !== 'function') return '';
        const explicit = String(el.getAttribute('role') || '').trim().toLowerCase().split(/\\s+/)[0];
        if (explicit) return explicit;
        const tag = el.tagName ? String(el.tagName).toLowerCase() : '';
        if (tag === 'a' || tag === 'area') return el.hasAttribute && el.hasAttribute('href') ? 'link' : '';
        if (tag === 'button' || tag === 'summary') return 'button';
        if (tag === 'select') return (el.multiple || el.size > 1) ? 'listbox' : 'combobox';
        if (tag === 'textarea') return 'textbox';
        if (tag === 'input') {
          const type = String(el.getAttribute('type') || el.type || 'text').toLowerCase();
          if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
          if (type === 'checkbox') return 'checkbox';
          if (type === 'radio') return 'radio';
          if (type === 'range') return 'slider';
          if (type === 'number') return 'spinbutton';
          if (type === 'search') return 'searchbox';
          if (type === 'hidden' || type === 'file' || type === 'color') return '';
          return 'textbox';
        }
        return '';
      }

      function accessibleLabelForRef(el) {
        if (!el || typeof el.getAttribute !== 'function') return '';
        const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
        const ariaLabel = el.getAttribute('aria-label');
        if (ariaLabel && norm(ariaLabel)) return norm(ariaLabel);
        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
          const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
          const parts = labelledBy.split(/\\s+/).map((id) => {
            const node = (root && typeof root.getElementById === 'function' ? root.getElementById(id) : null) || (typeof document.getElementById === 'function' ? document.getElementById(id) : null);
            return node ? norm(node.textContent) : '';
          }).filter(Boolean);
          if (parts.length > 0) return parts.join(' ');
        }
        const tag = el.tagName ? String(el.tagName).toLowerCase() : '';
        if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          try {
            if (el.labels && el.labels.length > 0) {
              const fromLabels = Array.from(el.labels).map((l) => norm(l.innerText || l.textContent)).filter(Boolean).join(' ');
              if (fromLabels) return fromLabels;
            }
          } catch {}
          if (el.id && typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
            try {
              const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
              const lbl = (root && typeof root.querySelector === 'function' ? root.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null)
                || (typeof document.querySelector === 'function' ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null);
              if (lbl && norm(lbl.innerText || lbl.textContent)) return norm(lbl.innerText || lbl.textContent);
            } catch {}
          }
          const ph = el.getAttribute('placeholder');
          if (ph && norm(ph)) return norm(ph);
          if (tag === 'input' && (el.type === 'submit' || el.type === 'button')) {
            const val = el.getAttribute('value');
            if (val && norm(val)) return norm(val);
          }
        }
        const title = el.getAttribute('title');
        if (title && norm(title)) return norm(title);
        const alt = el.getAttribute('alt');
        if (alt && norm(alt)) return norm(alt);
        const txt = norm(el.innerText || el.textContent);
        return txt ? txt.slice(0, 120) : '';
      }

      function matchesFingerprint(el, fp, opts) {
        if (!el || !(el instanceof Element) || !fp || typeof fp !== 'object') return false;
        if (fp.tag && el.tagName.toLowerCase() !== String(fp.tag).toLowerCase()) return false;
        if (fp.id && el.id !== fp.id) return false;
        if (fp.role) {
          const wantRole = String(fp.role).trim().toLowerCase();
          const explicitRole = String((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase();
          if (explicitRole !== wantRole && implicitRoleForRef(el) !== wantRole) return false;
        }
        if (fp.type) {
          const wantType = String(fp.type).trim().toLowerCase();
          const attrType = String((el.getAttribute && el.getAttribute('type')) || '').trim().toLowerCase();
          const propType = String(el.type || '').trim().toLowerCase();
          if (attrType !== wantType && propType !== wantType) return false;
        }
        if (fp.name && el.getAttribute('name') !== fp.name) return false;
        if (fp.classHint && !(opts && opts.ignoreClassHint)) {
          const cls = typeof el.className === 'string' ? el.className : (el.getAttribute('class') || '');
          if (!cls.includes(fp.classHint)) return false;
        }
        return true;
      }

      function querySelectorAllDeep(selector, root) {
        const results = [];
        const seen = new Set();
        const queue = [root || document];
        let rootsVisited = 0;
        while (queue.length > 0 && rootsVisited < 200) {
          const cur = queue.shift();
          if (!cur) continue;
          rootsVisited++;
          if (typeof cur.querySelectorAll === 'function') {
            try {
              const found = cur.querySelectorAll(selector);
              for (let i = 0; i < found.length; i++) {
                const hit = found[i];
                if (hit && !seen.has(hit)) {
                  seen.add(hit);
                  results.push(hit);
                }
              }
            } catch {}
            try {
              const all = cur.querySelectorAll('*');
              for (let i = 0; i < all.length; i++) {
                const el = all[i];
                if (!el) continue;
                if (el.shadowRoot) queue.push(el.shadowRoot);
                if (el.tagName === 'IFRAME') {
                  try {
                    if (el.contentDocument) queue.push(el.contentDocument);
                  } catch {}
                }
              }
            } catch {}
          }
        }
        return results;
      }

      // 2. Traversal path resolver strictly confined to boundary chain
      function resolveTraversalPath(path) {
        if (!Array.isArray(path) || path.length === 0) return { element: null, deepestRoot: document };
        let current = document;
        let deepestRoot = document;
        for (let i = 0; i < path.length; i++) {
          const step = path[i];
          if (!step || typeof step !== 'object') return { element: null, deepestRoot };
          if (step.kind === 'dom') {
            const children = Array.from(current.children || []);
            let candidate = children[step.index] || null;
            if (!candidate && step.id) {
              if (typeof current.getElementById === 'function') {
                candidate = current.getElementById(step.id);
              }
            }
            if (!candidate) return { element: null, deepestRoot };
            current = candidate;
          } else if (step.kind === 'shadow') {
            if (!current.shadowRoot) return { element: null, deepestRoot };
            current = current.shadowRoot;
            deepestRoot = current;
          } else if (step.kind === 'iframe') {
            try {
              if (!current.contentDocument) return { element: null, deepestRoot };
              current = current.contentDocument;
              deepestRoot = current;
            } catch {
              return { element: null, deepestRoot };
            }
          } else {
            return { element: null, deepestRoot };
          }
        }
        return {
          element: current instanceof Element ? current : null,
          deepestRoot: deepestRoot,
        };
      }

      function findCandidatesInBoundary(root, fp, opts) {
        const start = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
        const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
        let inspectedCount = 0;
        const matches = [];
        const seen = new Set();
        let truncated = false;

        // Fast direct lookup when id is known
        if (fp && fp.id && root) {
          let byId = null;
          try {
            if (typeof root.getElementById === 'function') byId = root.getElementById(fp.id);
          } catch {}
          if (byId && byId.isConnected && matchesFingerprint(byId, fp, opts)) {
            return { matches: [byId], inspectedCount: 1, durationMs: nowMs() - start, truncated: false };
          }
        }

        // Targeted tag query avoids burning the element budget on <head>, <script>, or thousands of spacer <div>s
        if (fp && fp.tag && root && typeof root.querySelectorAll === 'function') {
          const tagHits = querySelectorAllDeep(String(fp.tag).toLowerCase(), root);
          for (let i = 0; i < tagHits.length; i++) {
            inspectedCount++;
            if (inspectedCount > 2000 || (nowMs() - start) > 150) {
              truncated = true;
              break;
            }
            const node = tagHits[i];
            if (node && !seen.has(node) && matchesFingerprint(node, fp, opts)) {
              seen.add(node);
              matches.push(node);
            }
          }
          return {
            matches,
            inspectedCount,
            durationMs: nowMs() - start,
            truncated,
          };
        }

        const SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, META: 1, LINK: 1, HEAD: 1 };
        const queue = [root];

        while (queue.length > 0) {
          const node = queue.shift();
          if (!node) continue;

          if (node instanceof Element) {
            if (SKIP_TAGS[node.tagName]) continue;
            inspectedCount++;
            if (inspectedCount > 2000 || (nowMs() - start) > 150) {
              truncated = true;
              break;
            }
            if (!seen.has(node) && matchesFingerprint(node, fp, opts)) {
              seen.add(node);
              matches.push(node);
            }
            if (node.shadowRoot) {
              queue.push(node.shadowRoot);
            }
            if (node.tagName.toLowerCase() === 'iframe') {
              try {
                if (node.contentDocument) queue.push(node.contentDocument);
              } catch {}
            }
          }

          const children = Array.from(node.children || []);
          for (let i = 0; i < children.length; i++) {
            queue.push(children[i]);
          }
        }

        return {
          matches,
          inspectedCount,
          durationMs: nowMs() - start,
          truncated,
        };
      }

      // One-time semantic re-resolution when an old @eN path/classHint breaks after in-page DOM changes.
      // Tries stable fingerprint signals (selector -> id/name -> role/tag + accessible label) and fails closed if ambiguous.
      function reResolveDescriptorOnce(root, descriptor) {
        if (!descriptor || typeof descriptor !== 'object') return { element: null, error: null };
        const fp = descriptor.fingerprint || {};
        const rootsToTry = root && root !== document ? [root, document] : [document];
        const snapHint = 'call anti.inspect.snapshot to refresh refs';

        // 1. Explicit selector hint in fingerprint
        if (typeof fp.selector === 'string' && fp.selector.trim()) {
          for (let r = 0; r < rootsToTry.length; r++) {
            const hits = querySelectorAllDeep(fp.selector.trim(), rootsToTry[r]).filter((el) => {
              if (!el || !el.isConnected) return false;
              if (fp.tag && el.tagName && el.tagName.toLowerCase() !== String(fp.tag).toLowerCase()) return false;
              return true;
            });
            if (hits.length === 1) {
              return { element: hits[0], error: null, reResolved: true };
            }
            if (hits.length > 1) {
              return {
                element: null,
                error: {
                  ok: false,
                  error: 'Semantic ref ' + (req.ref || '') + ' re-resolve by selector "' + fp.selector + '" matched ' + hits.length + ' elements; ' + snapHint,
                  code: 'REF_AMBIGUOUS',
                  metadata: {
                    matchCount: hits.length,
                    recovery: 'Call anti.inspect.snapshot to capture fresh @eN refs',
                    nextCall: buildSnapshotNextCall(true, 'Refresh semantic refs after ambiguous selector match'),
                  },
                },
              };
            }
          }
        }

        // 2. Relaxed semantic fingerprint (dropping volatile classHint), refined by accessible label when available
        const wantLabel = typeof descriptor.label === 'string' ? descriptor.label.replace(/\\s+/g, ' ').trim().toLowerCase() : '';
        const hasIdentity = Boolean(fp.id || fp.name || wantLabel || fp.role || descriptor.role);
        if (!hasIdentity) return { element: null, error: null };

        const relaxedFp = {
          tag: fp.tag,
          id: fp.id || descriptor.id,
          name: fp.name,
          type: fp.type || descriptor.type,
          role: fp.role || (descriptor.role && descriptor.role !== fp.tag ? descriptor.role : undefined),
        };

        for (let r = 0; r < rootsToTry.length; r++) {
          const searchRes = findCandidatesInBoundary(rootsToTry[r], relaxedFp, { ignoreClassHint: true });
          let candidates = searchRes.matches.filter((el) => el && el.isConnected);
          if (candidates.length === 0 && relaxedFp.role && relaxedFp.tag) {
            // Retry without explicit/implicit role constraint if tag + label/name identifies it
            const byTag = findCandidatesInBoundary(rootsToTry[r], { tag: relaxedFp.tag, id: relaxedFp.id, name: relaxedFp.name, type: relaxedFp.type }, { ignoreClassHint: true });
            candidates = byTag.matches.filter((el) => el && el.isConnected);
          }
          if (wantLabel && candidates.length > 0) {
            const exactLabel = candidates.filter((el) => accessibleLabelForRef(el).toLowerCase() === wantLabel);
            if (exactLabel.length > 0) {
              candidates = exactLabel;
            } else if (!relaxedFp.id && !relaxedFp.name) {
              const partialLabel = candidates.filter((el) => accessibleLabelForRef(el).toLowerCase().includes(wantLabel));
              candidates = partialLabel;
            }
          }
          if (candidates.length === 1) {
            return { element: candidates[0], error: null, reResolved: true };
          }
          if (candidates.length > 1) {
            return {
              element: null,
              error: {
                ok: false,
                error: 'Semantic ref ' + (req.ref || '') + ' is ambiguous after re-resolve (' + candidates.length + ' matching elements); ' + snapHint,
                code: 'REF_AMBIGUOUS',
                metadata: {
                  matchCount: candidates.length,
                  recovery: 'Call anti.inspect.snapshot to capture fresh @eN refs',
                  nextCall: buildSnapshotNextCall(true, 'Refresh semantic refs after ambiguous re-resolve'),
                },
              },
            };
          }
        }
        return { element: null, error: null };
      }

      let refReResolved = false;

      function resolveCandidate(allowReResolve) {
        if (req.descriptor && Array.isArray(req.descriptor.path)) {
          const fp = req.descriptor.fingerprint;
          const { element, deepestRoot } = resolveTraversalPath(req.descriptor.path);
          if (element && element.isConnected) {
            // Validate all populated terminal fingerprint fields on exact traversal candidate
            if (!fp || matchesFingerprint(element, fp)) {
              return { element, error: null };
            }
          }

          // Exact traversal failed or fingerprint mismatch -> enumerate within boundary root
          if (fp) {
            const searchRes = findCandidatesInBoundary(deepestRoot || document, fp);
            if (searchRes.matches.length === 1 && searchRes.matches[0].isConnected && !searchRes.truncated) {
              return { element: searchRes.matches[0], error: null };
            }
            if (searchRes.matches.length > 1) {
              // If strict match is ambiguous, check if label/selector narrows it uniquely once before failing
              if (allowReResolve !== false) {
                const reRes = reResolveDescriptorOnce(deepestRoot || document, req.descriptor);
                if (reRes.element) {
                  refReResolved = true;
                  return { element: reRes.element, error: null };
                }
              }
              return {
                element: null,
                error: {
                  ok: false,
                  error: 'Semantic ref is ambiguous: ' + searchRes.matches.length + ' matching elements found in boundary root; call anti.inspect.snapshot to refresh refs',
                  code: 'REF_AMBIGUOUS',
                  metadata: {
                    matchCount: searchRes.matches.length,
                    inspectedCount: searchRes.inspectedCount,
                    durationMs: searchRes.durationMs,
                    truncated: searchRes.truncated,
                    recovery: 'Call anti.inspect.snapshot to capture fresh @eN refs',
                    nextCall: buildSnapshotNextCall(true, 'Refresh semantic refs to disambiguate target'),
                  }
                }
              };
            }
            if (searchRes.truncated && allowReResolve === false) {
              return {
                element: null,
                error: {
                  ok: false,
                  error: 'Semantic ref is ambiguous: uniqueness search exceeded budget; call anti.inspect.snapshot to refresh refs',
                  code: 'REF_AMBIGUOUS',
                  metadata: {
                    matchCount: searchRes.matches.length,
                    inspectedCount: searchRes.inspectedCount,
                    durationMs: searchRes.durationMs,
                    truncated: searchRes.truncated,
                    recovery: 'Call anti.inspect.snapshot to capture fresh @eN refs',
                    nextCall: buildSnapshotNextCall(true, 'Refresh semantic refs after uniqueness search budget limit'),
                  }
                }
              };
            }
          }

          // Strict lookup missed (e.g. classHint mutated or DOM shifted): re-resolve ONCE via fingerprint before failing
          if (allowReResolve !== false) {
            const reRes = reResolveDescriptorOnce(deepestRoot || document, req.descriptor);
            if (reRes.error) return reRes;
            if (reRes.element && reRes.element.isConnected) {
              refReResolved = true;
              return { element: reRes.element, error: null };
            }
          }
          return { element: null, error: null };
        }

        if (req.selector && typeof req.selector === 'string') {
          try {
            let el = document.querySelector(req.selector);
            if (!el) {
              function queryShadowDeep(selector, root) {
                if (!root) return null;
                try {
                  const direct = root.querySelector(selector);
                  if (direct) return direct;
                } catch {}
                const elements = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
                for (let i = 0; i < elements.length; i++) {
                  if (elements[i] && elements[i].shadowRoot) {
                    const found = queryShadowDeep(selector, elements[i].shadowRoot);
                    if (found) return found;
                  }
                }
                return null;
              }
              el = queryShadowDeep(req.selector, document);
            }
            return { element: el && el.isConnected ? el : null, error: null };
          } catch (e) {
            return { element: null, error: { ok: false, error: 'Invalid selector: ' + e.message, code: 'INVALID_SELECTOR' } };
          }
        }
        return { element: null, error: null };
      }

      function isActionable(el) {
        if (!el || !el.isConnected) return false;
        const style = window.getComputedStyle ? window.getComputedStyle(el) : el.style || {};
        if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') <= 0) {
          // Smart Swatch & Form Delegation: a hidden input[type=radio|checkbox] is actionable
          // if wrapped by or associated with an active, visible <label>.
          if (el.tagName === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox')) {
            let label = el.closest ? el.closest('label') : null;
            if (!label && el.id && typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
              try {
                label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
              } catch {}
            }
            if (label && label.isConnected) {
              const labelStyle = window.getComputedStyle ? window.getComputedStyle(label) : label.style || {};
              if (labelStyle.display !== 'none' && labelStyle.visibility !== 'hidden' && parseFloat(labelStyle.opacity || '1') > 0) {
                return true;
              }
            }
          }
          return false;
        }
        if (el.disabled === true || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')) {
          return false;
        }
        return true;
      }

      // A pulsing CTA (transform: scale) or a spinning icon never reaches zero
      // position drift, so a naive frame-by-frame wait would burn every click
      // budget on a control that is perfectly clickable. Detect a running
      // infinite animation on the target itself and relax both the drift anchor
      // and the tolerance instead of waiting for motion that never stops.
      function hasRunningInfiniteAnimation(el) {
        try {
          if (!el || typeof el.getAnimations !== 'function') return false;
          const animations = el.getAnimations({ subtree: false });
          for (let i = 0; i < animations.length; i++) {
            const animation = animations[i];
            if (!animation || animation.playState === 'paused' || animation.playState === 'idle') continue;
            const effect = animation.effect;
            const timing = effect && typeof effect.getComputedTiming === 'function' ? effect.getComputedTiming() : null;
            if (!timing) continue;
            if (timing.iterations === Infinity || timing.duration === Infinity || timing.endTime === Infinity) {
              return true;
            }
          }
        } catch {}
        return false;
      }

      function describeNode(node) {
        if (!node || !node.tagName) return 'unknown';
        const tag = String(node.tagName).toLowerCase();
        const id = node.id ? '#' + node.id : '';
        let cls = '';
        try {
          const raw = typeof node.className === 'string' ? node.className : (node.getAttribute ? node.getAttribute('class') : '');
          if (raw) cls = '.' + String(raw).trim().split(/\\s+/).slice(0, 2).join('.');
        } catch {}
        return tag + id + cls;
      }

      // Does \`node\` sit inside \`ancestor\` in the COMPOSED tree? \`contains\` stops
      // at a shadow boundary, and this executor resolves refs inside open shadow
      // roots, so a shadow-inner target would otherwise read as a foreign
      // overlay covering itself.
      function composedContains(ancestor, node) {
        let current = node;
        while (current) {
          if (current === ancestor) return true;
          if (current.parentNode) {
            current = current.parentNode;
            continue;
          }
          // A shadow root has no parentNode; its host is the way out.
          const root = typeof current.getRootNode === 'function' ? current.getRootNode() : null;
          if (root && root !== current && root.host) {
            current = root.host;
            continue;
          }
          break;
        }
        return false;
      }

      // Is the point (cx, cy) still owned by the target, or did something else
      // swallow it? \`elementsFromPoint\` returns the z-order stack, so the first
      // element that can actually receive pointer input is the real owner of the
      // click. A non-interactive decorator (svg path, span) inside the target is
      // not an obstruction; an unrelated overlay in front of it is, and that is
      // reported instead of being clicked through.
      function labelTargetOf(labelNode) {
        if (!labelNode || labelNode.tagName !== 'LABEL') return null;
        try {
          if (labelNode.control) return labelNode.control;
        } catch {}
        const htmlFor = labelNode.htmlFor || (typeof labelNode.getAttribute === 'function' ? labelNode.getAttribute('for') : '');
        if (htmlFor) {
          const root = typeof labelNode.getRootNode === 'function' ? labelNode.getRootNode() : document;
          try {
            if (root && typeof root.getElementById === 'function') {
              const inRoot = root.getElementById(htmlFor);
              if (inRoot) return inRoot;
            }
          } catch {}
          try {
            if (root && typeof root.querySelector === 'function' && typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
              const inRootQ = root.querySelector('#' + CSS.escape(htmlFor));
              if (inRootQ) return inRootQ;
            }
          } catch {}
          try {
            if (typeof document.getElementById === 'function') {
              const inDoc = document.getElementById(htmlFor);
              if (inDoc) return inDoc;
            }
          } catch {}
        }
        try {
          if (typeof labelNode.querySelector === 'function') {
            return labelNode.querySelector('input, textarea, select, [contenteditable]');
          }
        } catch {}
        return null;
      }

      function isFieldDecoratorFor(coveringNode, inputNode) {
        if (!coveringNode || !inputNode || coveringNode.nodeType !== 1) return false;
        const tag = String(coveringNode.tagName || '').toUpperCase();
        const role = String((coveringNode.getAttribute && coveringNode.getAttribute('role')) || '').toLowerCase();
        if (role === 'dialog' || role === 'alertdialog' || (coveringNode.getAttribute && coveringNode.getAttribute('aria-modal') === 'true')) return false;
        const cls = typeof coveringNode.className === 'string' ? coveringNode.className.toLowerCase() : '';
        if (/\\b(modal|backdrop|overlay|dialog|popup|drawer|paywall|blocker)\\b/.test(cls)) return false;
        const labelNode = tag === 'LABEL' ? coveringNode : (coveringNode.closest ? coveringNode.closest('label') : null);
        if (labelNode && labelTargetOf(labelNode) === inputNode) return true;
        // Floating placeholder / icon / hint sibling sharing the same immediate field wrapper as the input
        const parent = inputNode.parentElement;
        if (parent && parent !== document.body && parent !== document.documentElement && parent.contains(coveringNode)) {
          if (tag === 'SPAN' || tag === 'I' || tag === 'SVG' || tag === 'PATH' || tag === 'P' || tag === 'LABEL' || /placeholder|label|icon|hint|floating/.test(cls)) {
            return true;
          }
        }
        return false;
      }

      function resolveInputReceiver(cx, cy) {
        let stack = [];
        try {
          const targetRoot = targetElement && typeof targetElement.getRootNode === 'function' ? targetElement.getRootNode() : null;
          if (targetRoot && targetRoot.nodeType === 11 && typeof targetRoot.elementsFromPoint === 'function') {
            stack = targetRoot.elementsFromPoint(cx, cy) || [];
          } else if (typeof document.elementsFromPoint === 'function') {
            stack = document.elementsFromPoint(cx, cy) || [];
          } else if (typeof document.elementFromPoint === 'function') {
            const single = document.elementFromPoint(cx, cy);
            stack = single ? [single] : [];
          }
        } catch {
          return null;
        }
        const typingMode = req.action === 'type' || (req.action === 'focus' && req.forTyping === true);
        for (let i = 0; i < stack.length; i++) {
          const node = stack[i];
          if (!node || node.nodeType !== 1) continue;
          let style = null;
          try {
            style = window.getComputedStyle ? window.getComputedStyle(node) : null;
          } catch {}
          if (style) {
            if (style.pointerEvents === 'none') continue;
            if (style.visibility === 'hidden' || parseFloat(style.opacity || '1') <= 0) continue;
          }
          // First pointer-receiving element owns the point: decide on it.
          if (composedContains(targetElement, node)) return null;
          // Smart Label & Swatch Delegation:
          // A label wrapping (or bound to) the target forwards its activation to
          // the control, so it and any of its child decorators (color spans, svgs, text)
          // are legitimate receivers, not obstructions.
          const labelNode = node.tagName === 'LABEL' ? node : (node.closest ? node.closest('label') : null);
          if (labelNode) {
            const bound = labelTargetOf(labelNode);
            if (bound === targetElement) return null;
            try {
              if (targetElement.closest && targetElement.closest('label') === labelNode) return null;
            } catch {}
            try {
              const swatchContainer = targetElement.closest ? targetElement.closest('[data-variant-swatch], .swatch, .swatches, .variant-picker, [data-swatch]') : null;
              if (swatchContainer && swatchContainer.contains(node)) return null;
            } catch {}
          }
          if (typingMode && isFieldDecoratorFor(node, targetElement)) return null;
          // Both remaining cases are refusals, but they are different defects:
          // an ancestor receiver means the target itself cannot be hit here
          // (typically pointer-events: none on it), while a foreign node means
          // something else is genuinely on top.
          return { node: node, relation: composedContains(node, targetElement) ? 'ancestor' : 'foreign' };
        }
        return null;
      }

      // A target's center is not always the point it accepts input: a footer
      // link under a sticky add-to-cart bar, or a CTA under a fixed header, is
      // genuinely clickable slightly off-center. Sample the center first, then
      // an inset ring, and use the first point the target actually owns — only
      // when every sample belongs to something else is the target obscured.
      function samplePoints(rect) {
        const points = [{ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }];
        const insetX = Math.min(rect.width * 0.25, 24);
        const insetY = Math.min(rect.height * 0.25, 24);
        if (rect.width > 2 * insetX) {
          points.push({ x: rect.x + insetX, y: rect.y + rect.height / 2 });
          points.push({ x: rect.x + rect.width - insetX, y: rect.y + rect.height / 2 });
        }
        if (rect.height > 2 * insetY) {
          points.push({ x: rect.x + rect.width / 2, y: rect.y + insetY });
          points.push({ x: rect.x + rect.width / 2, y: rect.y + rect.height - insetY });
        }
        const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
        const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
        if (!(vw > 0 && vh > 0)) return points;
        // A point off the viewport has no hit-test answer, which must not read as "the target owns
        // it": input sent there lands on nothing (or the root) while the action reports success.
        return points.filter((p) => p.x >= 0 && p.y >= 0 && p.x < vw && p.y < vh);
      }

      function readValueSignature(el) {
        const signature = { tag: '', value: null, ariaValueNow: null, ariaValueText: null };
        if (!el) return signature;
        signature.tag = String(el.tagName || '').toLowerCase();
        if ('value' in el && el.value !== undefined && el.value !== null) {
          signature.value = String(el.value).slice(0, 64);
        }
        if (typeof el.getAttribute === 'function') {
          signature.ariaValueNow = el.getAttribute('aria-valuenow');
          signature.ariaValueText = el.getAttribute('aria-valuetext');
        }
        return signature;
      }

      // The state a checkbox / radio / switch / toggle exposes, read from the element itself or
      // from the stateful control it wraps or is labelled for. Pure observation: no scroll, no
      // visibility gate, so a visually hidden native input still reports its real state.
      function statefulControl(el) {
        const roleOf = (n) => String((n.getAttribute && n.getAttribute('role')) || '').trim().toLowerCase();
        const isStateful = (n) => Boolean(n && n.nodeType === 1 && (
          (n.tagName === 'INPUT' && (n.type === 'checkbox' || n.type === 'radio')) ||
          n.hasAttribute('aria-checked') || n.hasAttribute('aria-pressed') || n.hasAttribute('aria-selected')
        ));
        if (isStateful(el)) return el;
        try {
          if (el.tagName === 'LABEL' && el.control && isStateful(el.control)) return el.control;
        } catch {}
        const inner = el.querySelector ? el.querySelector('input[type="checkbox"], input[type="radio"], [aria-checked], [aria-pressed], [aria-selected]') : null;
        if (inner && isStateful(inner)) return inner;
        return roleOf(el) === 'switch' ? el : null;
      }

      function readControlState(el) {
        const control = statefulControl(el);
        if (!control) {
          return { checked: null, kind: 'unknown', tag: String(el.tagName || '').toLowerCase(), reason: 'no checked, pressed or selected state on the target or inside it' };
        }
        const role = String(control.getAttribute('role') || '').trim().toLowerCase();
        const aria = (name) => {
          const raw = control.getAttribute(name);
          if (raw === 'true') return { checked: true };
          if (raw === 'false') return { checked: false };
          if (raw === 'mixed') return { checked: null, mixed: true };
          return null;
        };
        let state = null;
        let source = '';
        let kind = role || 'control';
        if (control.tagName === 'INPUT') {
          state = { checked: control.checked === true };
          source = 'checked';
          kind = role === 'switch' ? 'switch' : control.type;
          if (control.indeterminate === true) state = { checked: null, mixed: true };
        } else if (aria('aria-checked')) {
          state = aria('aria-checked');
          source = 'aria-checked';
        } else if (aria('aria-pressed')) {
          state = aria('aria-pressed');
          source = 'aria-pressed';
          kind = role || 'toggle';
        } else if (aria('aria-selected')) {
          state = aria('aria-selected');
          source = 'aria-selected';
          kind = role || 'selectable';
        }
        if (!state) {
          return { checked: null, kind: 'unknown', tag: String(control.tagName || '').toLowerCase(), reason: 'the control has no checked, pressed or selected value' };
        }
        return {
          checked: state.checked,
          ...(state.mixed ? { mixed: true } : {}),
          kind,
          source,
          tag: String(control.tagName || '').toLowerCase(),
          ...(role ? { role } : {}),
          disabled: control.disabled === true || control.getAttribute('aria-disabled') === 'true',
          ...(control !== el ? { controlTarget: describeNode(control) } : {}),
        };
      }

      ${FIELD_READBACK_SOURCE}

      function contentEditableRootOf(node) {
        if (!node || !isContentEditableNode(node)) return null;
        let cur = node;
        let top = node;
        for (let depth = 0; cur && depth < 12; depth++) {
          if (isContentEditableNode(cur)) top = cur;
          else break;
          cur = cur.parentElement || null;
        }
        return top;
      }

      function isEditableControl(node) {
        if (!node) return false;
        if (node.nodeType !== undefined && node.nodeType !== 1) return false;
        if (!node.tagName) {
          return ('value' in node) && node.disabled !== true && node.readOnly !== true;
        }
        const tag = String(node.tagName).toLowerCase();
        const ariaDisabled = typeof node.getAttribute === 'function' && node.getAttribute('aria-disabled') === 'true';
        const ariaReadOnly = typeof node.getAttribute === 'function' && node.getAttribute('aria-readonly') === 'true';
        if (tag === 'textarea') return node.disabled !== true && node.readOnly !== true && !ariaDisabled && !ariaReadOnly;
        if (tag === 'input') {
          const type = String(node.type || (node.getAttribute && node.getAttribute('type')) || 'text').toLowerCase();
          if (type === 'file' || type === 'hidden' || type === 'button' || type === 'submit' || type === 'reset' || type === 'checkbox' || type === 'radio' || type === 'image') return false;
          return node.disabled !== true && node.readOnly !== true && !ariaDisabled && !ariaReadOnly;
        }
        if (isContentEditableNode(node)) return !ariaDisabled && !ariaReadOnly;
        const explicitRole = typeof node.getAttribute === 'function' ? String(node.getAttribute('role') || '').trim().toLowerCase() : '';
        if (explicitRole === 'textbox' || explicitRole === 'searchbox' || explicitRole === 'combobox') {
          const ce = typeof node.getAttribute === 'function' ? node.getAttribute('contenteditable') : null;
          if (ce !== null && String(ce).trim().toLowerCase() === 'false') return false;
          return !ariaDisabled && !ariaReadOnly;
        }
        return false;
      }

      function isTextInputLike(node) {
        if (!node || !node.tagName) return false;
        const tag = String(node.tagName).toLowerCase();
        if (tag === 'textarea') return true;
        if (tag === 'input') {
          const type = String(node.type || (node.getAttribute && node.getAttribute('type')) || 'text').toLowerCase();
          return type !== 'file' && type !== 'hidden' && type !== 'button' && type !== 'submit' && type !== 'reset' && type !== 'checkbox' && type !== 'radio' && type !== 'image';
        }
        return false;
      }

      function findUniqueEditableInShadow(host) {
        if (!host || !host.shadowRoot || typeof host.shadowRoot.querySelectorAll !== 'function') return null;
        const candidates = [];
        const roots = [host.shadowRoot];
        for (let r = 0; r < roots.length && r < 16; r++) {
          const curRoot = roots[r];
          let all = [];
          try { all = Array.from(curRoot.querySelectorAll('*')); } catch {}
          for (let i = 0; i < all.length; i++) {
            const el = all[i];
            if (isEditableControl(el)) candidates.push(el);
            if (el && el.shadowRoot) roots.push(el.shadowRoot);
          }
        }
        return candidates.length === 1 ? candidates[0] : null;
      }

      function resolveTypingDelegation(el) {
        if (!el) return el;
        if (isEditableControl(el)) {
          if (isContentEditableNode(el)) {
            const ceRoot = contentEditableRootOf(el);
            if (ceRoot) return ceRoot;
          }
          return el;
        }
        if (el.tagName === 'LABEL') {
          const bound = labelTargetOf(el);
          if (bound && (isEditableControl(bound) || isTextInputLike(bound))) return bound;
        }
        if (el.shadowRoot) {
          const innerEditable = findUniqueEditableInShadow(el);
          if (innerEditable) return innerEditable;
        }
        return el;
      }

      function diagnoseNonActionable(el, forTyping) {
        const targetDesc = describeNode(el);
        const style = window.getComputedStyle ? window.getComputedStyle(el) : el.style || {};
        if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') <= 0) {
          return {
            reason: 'hidden',
            error: 'Target ' + targetDesc + ' is hidden (display: "' + style.display + '", visibility: "' + style.visibility + '", opacity: "' + style.opacity + '"); reveal or wait for the element to become visible, or call anti.inspect.snapshot',
            recovery: 'Wait for or open the container holding ' + targetDesc + ', or call anti.inspect.snapshot',
          };
        }
        if (el.disabled === true || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')) {
          return {
            reason: 'disabled',
            error: 'Target ' + targetDesc + ' is disabled; enable the control or complete prerequisite fields first',
            recovery: 'Enable ' + targetDesc + ' or satisfy prerequisite inputs before typing',
          };
        }
        if (forTyping && !req.force) {
          if (el.readOnly === true || (typeof el.getAttribute === 'function' && el.getAttribute('aria-readonly') === 'true')) {
            return {
              reason: 'readonly',
              error: 'Target ' + targetDesc + ' is readonly and cannot be edited; target an editable input/textarea/contenteditable element or call anti.inspect.snapshot',
              recovery: 'Target an editable input instead of readonly ' + targetDesc + ', or call anti.inspect.snapshot',
            };
          }
          if (!isEditableControl(el)) {
            return {
              reason: 'not-editable',
              error: 'Target ' + targetDesc + ' is not-editable; target an input, textarea, or contenteditable element (or call anti.inspect.snapshot to find the real field)',
              recovery: 'Pass a ref, selector, or locator for an editable input/textarea/contenteditable element, or call anti.inspect.snapshot',
            };
          }
        }
        return null;
      }

      function elementsFromPointDeep(cx, cy) {
        const out = [];
        const seen = new Set();
        const collectFromRoot = (root, x, y, depth) => {
          if (!root || depth > 6) return;
          let stack = [];
          try {
            if (typeof root.elementsFromPoint === 'function') {
              stack = root.elementsFromPoint(x, y) || [];
            } else if (typeof root.elementFromPoint === 'function') {
              const one = root.elementFromPoint(x, y);
              stack = one ? [one] : [];
            }
          } catch {}
          for (let i = 0; i < stack.length; i++) {
            const node = stack[i];
            if (!node || node.nodeType !== 1 || seen.has(node)) continue;
            seen.add(node);
            if (node.shadowRoot) {
              collectFromRoot(node.shadowRoot, x, y, depth + 1);
            }
            if (node.tagName === 'IFRAME') {
              try {
                if (node.contentDocument) {
                  const r = node.getBoundingClientRect();
                  collectFromRoot(node.contentDocument, x - r.left, y - r.top, depth + 1);
                }
              } catch {}
            }
            out.push(node);
          }
        };
        collectFromRoot(document, cx, cy, 0);
        return out;
      }

      // A pointer-addressed typing request names no element: resolve the editable element at
      // (req.x, req.y) first (piercing open shadow roots, labels, and floating placeholders) so
      // stale focus on another field cannot steal the input. Fall back to the focused editable
      // element only when the point hit a custom editor surface (e.g. a canvas/view-line whose
      // click handler focused a hidden textarea), and diagnose hidden/disabled/readonly/covered-by
      // specifically when nothing editable can take input.
      function editableNodeAtPoint() {
        const active = activeEditable();
        if (typeof req.x !== 'number' || typeof req.y !== 'number') {
          if (active) {
            const delegatedActive = resolveTypingDelegation(active);
            if (isEditableControl(delegatedActive)) return { element: delegatedActive, failure: null };
            const activeDiag = diagnoseNonActionable(delegatedActive, true);
            if (activeDiag && (activeDiag.reason === 'disabled' || activeDiag.reason === 'readonly')) {
              return { element: null, failure: activeDiag };
            }
          }
          return {
            element: null,
            failure: {
              reason: 'not-editable',
              error: 'Nothing editable has focus: click an input, textarea or contenteditable element first, or name the field with ref, selector or locator',
              recovery: 'Click an editable input/textarea/contenteditable element first, or pass ref, selector or locator',
            },
          };
        }
        const stack = elementsFromPointDeep(req.x, req.y);
        let topVisibleNode = null;
        let firstDisabledOrReadonly = null;
        let blockingForeignNode = null;

        for (let i = 0; i < stack.length; i++) {
          const node = stack[i];
          if (!node || node.nodeType !== 1) continue;
          let style = null;
          try { style = window.getComputedStyle ? window.getComputedStyle(node) : null; } catch {}
          if (style && (style.pointerEvents === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') <= 0)) {
            continue;
          }
          if (!topVisibleNode) topVisibleNode = node;

          // Check node itself and ancestor chain (e.g. span inside contenteditable)
          let candidate = null;
          let walk = node;
          for (let d = 0; walk && d < 6; d++) {
            if (isEditableControl(walk)) {
              candidate = isContentEditableNode(walk) ? (contentEditableRootOf(walk) || walk) : walk;
              break;
            }
            const labelNode = walk.tagName === 'LABEL' ? walk : null;
            if (labelNode) {
              const bound = labelTargetOf(labelNode);
              if (bound) {
                if (isEditableControl(bound)) { candidate = bound; break; }
                if (!firstDisabledOrReadonly && (bound.disabled === true || bound.readOnly === true || (bound.getAttribute && (bound.getAttribute('aria-disabled') === 'true' || bound.getAttribute('aria-readonly') === 'true')))) {
                  firstDisabledOrReadonly = bound;
                }
              }
            }
            if (walk.shadowRoot) {
              const shadowEditable = findUniqueEditableInShadow(walk);
              if (shadowEditable) { candidate = shadowEditable; break; }
            }
            if (!firstDisabledOrReadonly && (isTextInputLike(walk) || isContentEditableNode(walk))) {
              if (walk.disabled === true || walk.readOnly === true || (walk.getAttribute && (walk.getAttribute('aria-disabled') === 'true' || walk.getAttribute('aria-readonly') === 'true'))) {
                firstDisabledOrReadonly = walk;
              }
            }
            const root = walk.getRootNode && walk.getRootNode();
            walk = walk.parentElement || (root && root.host) || null;
          }

          if (candidate) {
            // If another visible element sat above this editable target, verify whether it is a harmless field decorator/label or a blocking foreign overlay
            if (blockingForeignNode && !composedContains(candidate, blockingForeignNode) && !composedContains(blockingForeignNode, candidate) && !isFieldDecoratorFor(blockingForeignNode, candidate)) {
              const blockerDesc = describeNode(blockingForeignNode);
              const occludedBy = summarizeOccludingNode(blockingForeignNode, 'foreign');
              const targetDesc = describeNode(candidate);
              return {
                element: null,
                failure: {
                  reason: 'covered-by',
                  obscuredBy: blockerDesc,
                  occludedBy,
                  target: targetDesc,
                  error: 'Target ' + targetDesc + ' at (' + req.x + ', ' + req.y + ') is covered-by ' + blockerDesc + '; close or dismiss the covering overlay first, or address the field directly with ref, selector or locator',
                  recovery: 'Dismiss ' + blockerDesc + ' first, or pass ref/selector/locator for ' + targetDesc,
                  nextCall: buildOcclusionNextCall(occludedBy),
                },
              };
            }
            return { element: candidate, failure: null };
          }

          if (!blockingForeignNode && node !== document.body && node !== document.documentElement) {
            blockingForeignNode = node;
          }
        }

        if (firstDisabledOrReadonly) {
          const diag = diagnoseNonActionable(firstDisabledOrReadonly, true);
          if (diag) return { element: null, failure: diag };
        }
        // Fallback for custom editors (e.g. Monaco/CodeMirror) where clicking the point focused a hidden input/textarea
        if (active) {
          const delegatedActive = resolveTypingDelegation(active);
          if (isEditableControl(delegatedActive)) return { element: delegatedActive, failure: null };
          const activeDiag = diagnoseNonActionable(delegatedActive, true);
          if (activeDiag && (activeDiag.reason === 'disabled' || activeDiag.reason === 'readonly')) {
            return { element: null, failure: activeDiag };
          }
        }
        const hitDesc = topVisibleNode ? describeNode(topVisibleNode) : '';
        return {
          element: null,
          failure: {
            reason: 'not-editable',
            ...(hitDesc ? { target: hitDesc } : {}),
            error: 'Nothing editable has focus at (' + req.x + ', ' + req.y + ')' + (hitDesc ? ' (hit ' + hitDesc + ', not-editable)' : '') + ': click an input, textarea or contenteditable element first, or name the field with ref, selector or locator',
            recovery: 'Click an input, textarea, or contenteditable element first, or pass ref, selector or locator',
          },
        };
      }

      // 3. Resolve target node with MutationObserver / rAF auto-wait (up to 1500ms for element to become connected AND actionable)
      const isTypingAction = req.action === 'type' || (req.action === 'focus' && req.forTyping === true);
      const needsTarget = Boolean(req.descriptor || req.selector);
      let targetElement = null;

      if (needsTarget) {
        const initial = resolveCandidate(true);
        if (initial.error) {
          return initial.error;
        }
        const initialEl = initial.element && isTypingAction ? resolveTypingDelegation(initial.element) : initial.element;

        targetElement = await new Promise((resolve) => {
          if (initialEl && isActionable(initialEl)) {
            resolve(initialEl);
            return;
          }

          let observer = null;
          let timeoutTimer = null;
          let rafHandle = null;

          const cleanup = () => {
            if (observer) {
              try { observer.disconnect(); } catch {}
              observer = null;
            }
            if (timeoutTimer) {
              clearTimeout(timeoutTimer);
              timeoutTimer = null;
            }
            if (rafHandle && typeof cancelAnimationFrame === 'function') {
              cancelAnimationFrame(rafHandle);
              rafHandle = null;
            }
          };

          const check = (allowReResolve) => {
            const res = resolveCandidate(allowReResolve);
            if (res.error) {
              cleanup();
              resolve(res);
              return true;
            }
            const resolvedEl = res.element && isTypingAction ? resolveTypingDelegation(res.element) : res.element;
            if (resolvedEl && isActionable(resolvedEl)) {
              cleanup();
              resolve(resolvedEl);
              return true;
            }
            return false;
          };

          if (typeof MutationObserver === 'function' && (document.documentElement || document.body)) {
            observer = new MutationObserver(() => {
              check(true);
            });
            try {
              observer.observe(document.documentElement || document.body, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['class', 'style', 'hidden', 'disabled', 'aria-hidden', 'open'],
              });
            } catch {}
          }

          const pollRaf = () => {
            if (!check(false)) {
              if (typeof requestAnimationFrame === 'function') {
                rafHandle = requestAnimationFrame(pollRaf);
              }
            }
          };
          if (typeof requestAnimationFrame === 'function') {
            rafHandle = requestAnimationFrame(pollRaf);
          }

          timeoutTimer = setTimeout(() => {
            cleanup();
            const finalRes = resolveCandidate(true);
            if (finalRes.error) {
              resolve(finalRes);
            } else {
              resolve(finalRes.element && isTypingAction ? resolveTypingDelegation(finalRes.element) : finalRes.element);
            }
          }, actionTimeoutMs);
        });

        if (targetElement && typeof targetElement === 'object' && 'error' in targetElement && targetElement.error) {
          return targetElement.error;
        }

        if (!targetElement) {
          if (req.ref) {
            return {
              ok: false,
              error: 'Semantic ref "' + req.ref + '" not found (element detached or DOM changed and fingerprint re-resolve matched nothing); call anti.inspect.snapshot to refresh refs',
              code: 'REF_NOT_FOUND',
              metadata: {
                ref: req.ref,
                actionTimeoutMs,
                reResolveAttempted: true,
                recovery: 'Call anti.inspect.snapshot to capture fresh @eN refs',
                nextCall: buildSnapshotNextCall(true, 'Refresh semantic refs after REF_NOT_FOUND'),
              },
            };
          }
          return {
            ok: false,
            error: req.selector
              ? 'Element not found for selector: "' + req.selector + '"; verify the selector or call anti.inspect.snapshot to inspect live elements'
              : 'Target element detached or not found along traversal path; call anti.inspect.snapshot to refresh refs',
            code: 'REF_NOT_FOUND',
            metadata: {
              ...(req.selector ? { selector: req.selector } : {}),
              actionTimeoutMs,
              recovery: 'Call anti.inspect.snapshot to capture fresh @eN refs or verify the selector',
              nextCall: buildSnapshotNextCall(true, 'Inspect live elements to verify selector or capture fresh refs'),
            },
          };
        }
      }

      // Typing addressed by a point, and the focus pre-flight a trusted type runs before it,
      // resolve through the field the click left focused instead of a selector. Nothing
      // editable under the point means the typed text has no destination, and saying so is
      // the only useful answer: pressing keys into an unknown element only pretends to work.
      if (!targetElement && isTypingAction && typeof req.x === 'number' && typeof req.y === 'number') {
        const resolvedPoint = editableNodeAtPoint();
        targetElement = resolvedPoint.element;
        if (!targetElement) {
          const failure = resolvedPoint.failure || {
            reason: 'not-editable',
            error: 'Nothing editable has focus at (' + req.x + ', ' + req.y + '): click an input, textarea or contenteditable element first, or name the field with ref, selector or locator',
            recovery: 'Click an editable input/textarea/contenteditable element first, or pass ref, selector or locator',
          };
          const fallbackNextCall = failure.nextCall || buildSnapshotNextCall(
            failure.reason === 'hidden' || failure.reason === 'disabled',
            failure.reason === 'covered-by'
              ? 'Dismiss covering element or locate field directly'
              : 'Inspect editable input/textarea/contenteditable refs before retrying'
          );
          return {
            ok: false,
            error: failure.error,
            code: 'ELEMENT_NOT_ACTIONABLE',
            metadata: {
              reason: failure.reason,
              ...(failure.target ? { target: failure.target } : {}),
              ...(failure.obscuredBy ? { obscuredBy: failure.obscuredBy } : {}),
              ...(failure.occludedBy ? { occludedBy: failure.occludedBy } : {}),
              recovery: failure.recovery,
              nextCall: fallbackNextCall,
            },
          };
        }
      }

      if (targetElement && isTypingAction) {
        targetElement = resolveTypingDelegation(targetElement);
      }

      // 4. Re-check URL immediately before irreversible event dispatch
      if (typeof req.documentUrl === 'string' && req.documentUrl.trim() && window.location.href !== req.documentUrl.trim()) {
        return {
          ok: false,
          error: 'Document URL mutated immediately before event dispatch: expected "' + req.documentUrl + '", current "' + window.location.href + '"',
          code: 'REF_DOCUMENT_MUTATED',
          metadata: {
            nextCall: buildSnapshotNextCall(false, 'Document URL changed; capture fresh refs on the current page'),
          },
        };
      }

      if (req.action === 'probe' && req.controlState === true) {
        if (!targetElement) {
          return {
            ok: false,
            error: 'Target element required for control state read',
            code: 'REF_NOT_FOUND',
            metadata: {
              nextCall: buildSnapshotNextCall(true, 'Capture fresh refs before reading control state'),
            },
          };
        }
        return { ok: true, executed: false, metadata: { controlState: readControlState(targetElement) } };
      }

      const yieldMacrotask = () => new Promise((resolve) => {
        if (typeof MessageChannel === 'function') {
          const ch = new MessageChannel();
          ch.port1.onmessage = () => {
            try { ch.port1.close(); } catch {}
            try { ch.port2.close(); } catch {}
            resolve(undefined);
          };
          ch.port2.postMessage(0);
        } else {
          Promise.resolve().then(() => resolve(undefined));
        }
      });

      // 5. Actionability, Visibility Pre-flight, and Post-Scroll Rect Calculation
      let computedRect = undefined;
      if (targetElement) {
        // Scrolling is opt-out: a caller taking before/after measurements (the
        // drag engine) must not have the page move between them.
        if (req.scrollIntoView !== false && typeof targetElement.scrollIntoView === 'function') {
          // A theme's scroll-behavior: smooth would animate this scroll, and the rect read on the
          // next line would still describe the pre-scroll position.
          targetElement.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        }

        const style = window.getComputedStyle ? window.getComputedStyle(targetElement) : targetElement.style || {};
        if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') <= 0) {
          const targetDesc = describeNode(targetElement);
          return {
            ok: false,
            error: 'Element ' + targetDesc + ' is hidden / not visible (display: "' + style.display + '", visibility: "' + style.visibility + '", opacity: "' + style.opacity + '"); reveal or wait for it, or call anti.inspect.snapshot',
            code: 'ELEMENT_NOT_VISIBLE',
            metadata: {
              reason: 'hidden',
              target: targetDesc,
              recovery: 'Reveal or open the container holding ' + targetDesc + ', or call anti.inspect.snapshot',
              nextCall: buildSnapshotNextCall(true, 'Element is hidden; inspect live visible controls or open its container'),
            },
          };
        }

        if (targetElement.disabled === true || (typeof targetElement.getAttribute === 'function' && targetElement.getAttribute('aria-disabled') === 'true')) {
          const targetDesc = describeNode(targetElement);
          return {
            ok: false,
            error: 'Element ' + targetDesc + ' is disabled; enable the control or complete prerequisite fields first',
            code: 'ELEMENT_DISABLED',
            metadata: {
              reason: 'disabled',
              target: targetDesc,
              recovery: 'Enable ' + targetDesc + ' or satisfy prerequisite inputs before interacting',
              nextCall: buildSnapshotNextCall(true, 'Control is disabled; inspect prerequisite fields first'),
            },
          };
        }

        if (isTypingAction && !req.force) {
          const typingDiag = diagnoseNonActionable(targetElement, true);
          if (typingDiag && (typingDiag.reason === 'readonly' || typingDiag.reason === 'not-editable')) {
            return {
              ok: false,
              error: typingDiag.error,
              code: 'ELEMENT_NOT_ACTIONABLE',
              metadata: {
                reason: typingDiag.reason,
                target: describeNode(targetElement),
                recovery: typingDiag.recovery,
                nextCall: buildSnapshotNextCall(false, 'Target is ' + typingDiag.reason + '; inspect editable input refs'),
              },
            };
          }
        }

        // Wait for motion to settle before computing the click anchor. Drift is
        // measured on the CENTER, not the corner: a scale-keyframe pulse leaves
        // (x, y) still while the center walks, so a corner anchor declares a
        // moving button stable. A running infinite animation can never settle,
        // so it relaxes the tolerance to 4px (harmonic oscillation of a pulse
        // badge) instead of spending the whole budget waiting for motion that
        // never stops. The budget is hard-bounded to 5 rAF frames (~83ms), and the
        // loop exits after two consecutive drift-free frames, so a static element
        // pays two frames. Asset/font readiness is not awaited here — the composed
        // settle barrier for visual parity lives in the capture path
        // (verification/capture-settle.ts), where a comparison actually needs it;
        // every agent action would otherwise pay that budget twice.
        const isHiddenSurface = typeof document !== 'undefined' && document.visibilityState === 'hidden';
        if (!req.force) {
          if (isHiddenSurface) {
            // Hidden/background renderers produce no compositor frames and clamp renderer
            // setTimeout() to 1 Hz (1000ms). Yield one unthrottled HTML macrotask instead of
            // burning a throttled timer floor waiting for frames that cannot arrive.
            await yieldMacrotask();
          } else {
            const infiniteMotion = hasRunningInfiniteAnimation(targetElement);
            const tolerance = infiniteMotion ? 4 : 2;
            const firstRect = targetElement.getBoundingClientRect();
            let prevX = firstRect.x + firstRect.width / 2;
            let prevY = firstRect.y + firstRect.height / 2;
            let consecutiveZeroDelta = 0;
            for (let frame = 0; frame < 5; frame++) {
              const frameGate = Promise.withResolvers();
              let rafFired = false;
              // The gate resolves on whichever comes first: the compositor's frame, or a 50ms floor
              // that stops a throttled surface from stalling the action (a 20fps minimum frame rate).
              // Which one won is the signal below — a timer-sourced gate means the compositor produced
              // no frame at all, so no later frame can describe motion either.
              if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(() => {
                  rafFired = true;
                  frameGate.resolve(undefined);
                });
              }
              const frameTimer = setTimeout(() => frameGate.resolve(undefined), 50);
              await frameGate.promise;
              clearTimeout(frameTimer);
              if (!targetElement.isConnected) break;
              if (!rafFired) {
                // Surface is throttled (backgrounded or occluded): frame-based drift cannot be
                // observed here, and paying the floor once per frame would cost more than the whole
                // actionability budget. One timer-paced measurement is all this context can produce.
                break;
              }
              const currentRect = targetElement.getBoundingClientRect();
              const centerX = currentRect.x + currentRect.width / 2;
              const centerY = currentRect.y + currentRect.height / 2;
              const delta = Math.hypot(prevX - centerX, prevY - centerY);
              prevX = centerX;
              prevY = centerY;
              if (delta <= tolerance) {
                consecutiveZeroDelta++;
                if (consecutiveZeroDelta >= 2) {
                  break;
                }
              } else {
                consecutiveZeroDelta = 0;
              }
            }
          }
        }
        // Re-validate post-settle invariants immediately before final rect computation & event dispatch
        if (typeof req.documentUrl === 'string' && req.documentUrl.trim() && window.location.href !== req.documentUrl.trim()) {
          return {
            ok: false,
            error: 'Document URL mutated during animation stabilization wait: expected "' + req.documentUrl + '", current "' + window.location.href + '"',
            code: 'REF_DOCUMENT_MUTATED',
            metadata: {
              nextCall: buildSnapshotNextCall(false, 'Document URL changed; capture fresh refs on the current page'),
            },
          };
        }

        if (!targetElement.isConnected) {
          return {
            ok: false,
            error: 'Target element detached from DOM during animation stabilization wait',
            code: 'REF_DETACHED',
            metadata: {
              nextCall: buildSnapshotNextCall(true, 'Target detached during stabilization; refresh semantic refs'),
            },
          };
        }

        if (!isActionable(targetElement)) {
          const diag = diagnoseNonActionable(targetElement, isTypingAction) || {
            reason: 'non-actionable',
            error: 'Target ' + describeNode(targetElement) + ' became non-actionable during animation stabilization wait; wait for the UI to settle or call anti.inspect.snapshot',
            recovery: 'Wait for the UI to settle and retry, or call anti.inspect.snapshot',
          };
          return {
            ok: false,
            error: diag.error,
            code: 'ELEMENT_NOT_ACTIONABLE',
            metadata: {
              reason: diag.reason,
              target: describeNode(targetElement),
              recovery: diag.recovery,
              nextCall: buildSnapshotNextCall(true, 'Target became non-actionable; inspect live controls before retrying'),
            },
          };
        }

        let rect = targetElement.getBoundingClientRect();
        // Smart Swatch Target Rect Redirection:
        // If target is an input (radio/checkbox) that has zero dimensions or is visually hidden,
        // redirect its bounding box to its associated visible <label> so CDP native mouse click
        // has a physical, interactive surface to hit!
        if (
          targetElement.tagName === 'INPUT' &&
          (targetElement.type === 'radio' || targetElement.type === 'checkbox') &&
          (rect.width <= 0 || rect.height <= 0)
        ) {
          let label = targetElement.closest ? targetElement.closest('label') : null;
          if (!label && targetElement.id && typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
            try {
              label = document.querySelector('label[for="' + CSS.escape(targetElement.id) + '"]');
            } catch {}
          }
          if (label) {
            const labelRect = label.getBoundingClientRect();
            if (labelRect.width > 0 && labelRect.height > 0) {
              rect = labelRect;
            }
          }
        }
        computedRect = {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          centerX: rect.x + rect.width / 2,
          centerY: rect.y + rect.height / 2,
        };

        // A trusted pointer gesture needs a box to land in. After the label redirect above, a box
        // with no area cannot be clicked or hovered by a pointer, and sampling its single center
        // point would misreport that as another element covering it. Typing is exempt: a zero-size
        // field still takes focus and text. So are force (the caller waived the actionability
        // checks) and a synthetic click or hover (trusted:false), which is dispatched on the
        // element itself and needs no pointer target.
        const emptyBox = !(computedRect.width > 0 && computedRect.height > 0);
        const syntheticDispatch = req.trusted === false && (req.action === 'click' || req.action === 'hover' || req.action === 'move');
        const pointerGesture = req.action === 'click' || req.action === 'hover' || req.action === 'move' || (req.action === 'focus' && req.forTyping !== true);
        if (pointerGesture && emptyBox && !req.force && !syntheticDispatch) {
          return {
            ok: false,
            error: 'Target ' + describeNode(targetElement) + ' has a zero-size box (' + Math.round(computedRect.width) + 'x' + Math.round(computedRect.height) + ' px), so no pointer gesture can reach it. Target a visible element that wraps or labels it, or use set_control for a checkbox / radio / switch.',
            code: 'TARGET_ZERO_SIZE',
            metadata: {
              width: computedRect.width,
              height: computedRect.height,
              target: describeNode(targetElement),
              recovery: 'Locate the visible label or wrapper (locator with role/name/text), or use set_control for a toggle',
              nextCall: buildSnapshotNextCall(false, 'Target has zero size; inspect visible wrapping label or control ref'),
            },
          };
        }

        // Occlusion gate: only requests that hand input to the page (or that
        // pre-flight such a hand-off, which is what 'focus' is used for) can be
        // stolen by a covering element. highlight/scroll/probe are observations
        // and must never be refused because a newsletter modal sits on top.
        const inputBearing = req.action === 'focus' || req.action === 'click' || req.action === 'type' || req.action === 'hover' || req.action === 'move';
        // A synthetic gesture or typing on an empty box needs focus, not a pointer hit-test.
        if (inputBearing && !req.force && !(emptyBox && (syntheticDispatch || isTypingAction))) {
          const deliveredAt = { x: computedRect.centerX, y: computedRect.centerY };
          if (samplePoints(computedRect).length === 0 && isTypingAction && req.scrollIntoView !== false && typeof targetElement.scrollIntoView === 'function') {
            targetElement.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const rescrolled = targetElement.getBoundingClientRect();
            computedRect = {
              x: rescrolled.x,
              y: rescrolled.y,
              width: rescrolled.width,
              height: rescrolled.height,
              centerX: rescrolled.x + rescrolled.width / 2,
              centerY: rescrolled.y + rescrolled.height / 2,
            };
            deliveredAt.x = computedRect.centerX;
            deliveredAt.y = computedRect.centerY;
          }
          if (samplePoints(computedRect).length === 0) {
            return {
              ok: false,
              error: 'Element is outside the viewport after scrolling it into view (rect ' + Math.round(computedRect.x) + ',' + Math.round(computedRect.y) + ' ' + Math.round(computedRect.width) + 'x' + Math.round(computedRect.height) + ' in a ' + (window.innerWidth || 0) + 'x' + (window.innerHeight || 0) + ' viewport); the page may still be scroll-locked',
              code: 'ELEMENT_OUT_OF_VIEWPORT',
              metadata: {
                target: describeNode(targetElement),
                nextCall: {
                  tool: 'anti.agent.cursor.scroll',
                  args: { ...tabArgs, ...(req.selector ? { selector: req.selector } : { deltaY: 320 }) },
                  note: 'Scroll the target into the viewport before retrying',
                },
              },
            };
          }
          let obstruction = null;
          for (const candidate of samplePoints(computedRect)) {
            const receiver = resolveInputReceiver(candidate.x, candidate.y);
            if (!receiver) {
              deliveredAt.x = candidate.x;
              deliveredAt.y = candidate.y;
              obstruction = null;
              break;
            }
            if (!obstruction) obstruction = { receiver: receiver, point: candidate };
          }
          if (obstruction) {
            // 1. Containment check FIRST on TARGET_OBSCURED:
            // If coveringNode contains targetElement (or relation === 'ancestor'),
            // targetElement is inside the overlay/modal/dialog itself.
            // Skip dismissal entirely and dispatch into the overlay.
            const isContained = obstruction.receiver.relation === 'ancestor' ||
              composedContains(obstruction.receiver.node, targetElement) ||
              (obstruction.receiver.node.contains && obstruction.receiver.node.contains(targetElement));

            if (isContained) {
              deliveredAt.x = obstruction.point.x;
              deliveredAt.y = obstruction.point.y;
              obstruction = null;
            }
          }

          if (obstruction) {
            // 2. Raycast auto-dismiss (target NOT contained):
            const noAutoDismiss = Boolean(req.noAutoDismiss || (typeof window !== 'undefined' && window.__antifanNoAutoDismiss));
            if (!noAutoDismiss) {
              const overlaySelector = '[aria-modal="true"], .modal, .popup, .cookie-banner, [class*="overlay"], [class*="backdrop"]';
              const covering = obstruction.receiver.node;
              let overlayEl = null;
              if (covering && covering.nodeType === 1) {
                if (covering.matches && covering.matches(overlaySelector)) {
                  overlayEl = covering;
                } else if (covering.closest) {
                  overlayEl = covering.closest(overlaySelector);
                }
              }

              if (overlayEl) {
                // Cap 2 attempts
                for (let attempt = 0; attempt < 2; attempt++) {
                  let mutationCount = 0;
                  let observer = null;
                  if (typeof MutationObserver === 'function') {
                    try {
                      observer = new MutationObserver((mutations) => {
                        mutationCount += mutations.length;
                      });
                      observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
                    } catch {}
                  }

                  let dismissControl = null;
                  const dismissSelectors = [
                    '[aria-label="Close" i]',
                    '[aria-label="close" i]',
                    '.modal-close',
                    '.close-btn',
                    'button:has(.fa-times)',
                    '[data-dismiss="modal"]',
                    '.close'
                  ];
                  for (const sel of dismissSelectors) {
                    try {
                      dismissControl = overlayEl.querySelector(sel);
                      if (dismissControl) break;
                    } catch {}
                  }

                  if (dismissControl) {
                    try {
                      dismissControl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
                      dismissControl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
                      dismissControl.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
                      if (typeof dismissControl.click === 'function') dismissControl.click();
                    } catch {}
                  } else {
                    const activeEl = document.activeElement;
                    const isEditableFocused = activeEl && (
                      activeEl.tagName === 'INPUT' ||
                      activeEl.tagName === 'TEXTAREA' ||
                      isContentEditableNode(activeEl)
                    );
                    if (!isEditableFocused) {
                      try {
                        const escEv = new KeyboardEvent('keydown', {
                          key: 'Escape',
                          code: 'Escape',
                          keyCode: 27,
                          which: 27,
                          bubbles: true,
                          cancelable: true,
                          view: window
                        });
                        document.dispatchEvent(escEv);
                        window.dispatchEvent(escEv);
                      } catch {}
                    }
                  }

                  await new Promise((r) => setTimeout(r, 150));

                  if (observer) {
                    try {
                      observer.disconnect();
                      // >5 DOM mutations/sec circuit breaker (150ms window with >= 5 mutations)
                      if (mutationCount >= 5) {
                        if (typeof window !== 'undefined') {
                          window.__antifanNoAutoDismiss = true;
                        }
                      }
                    } catch {}
                  }

                  let reObstructed = false;
                  for (const candidate of samplePoints(computedRect)) {
                    const receiver = resolveInputReceiver(candidate.x, candidate.y);
                    if (!receiver || receiver.relation === 'ancestor' || composedContains(receiver.node, targetElement)) {
                      deliveredAt.x = candidate.x;
                      deliveredAt.y = candidate.y;
                      obstruction = null;
                      reObstructed = false;
                      break;
                    }
                    reObstructed = true;
                    obstruction = { receiver, point: candidate };
                  }
                  if (!reObstructed) {
                    break;
                  }
                }
              }
            }
          }

          if (obstruction) {
            // 3. Deep-piercing dispatch for type + non-dismissible:
            // focus() + native value setter + beforeinput/input/change (or CDP Input.insertText after focus)
            // Programmatic typing never required pointer traversal.
            if (req.action === 'type' || (req.action === 'focus' && req.forTyping === true)) {
              deliveredAt.x = computedRect.centerX;
              deliveredAt.y = computedRect.centerY;
              obstruction = null;
            }
          }

          if (obstruction) {
            let receiverText = '';
            try {
              receiverText = String(obstruction.receiver.node.textContent || '').trim().slice(0, 80);
            } catch {}
            const occludedBy = summarizeOccludingNode(obstruction.receiver.node, obstruction.receiver.relation);
            return {
              ok: false,
              error: 'Target obscured by ' + describeNode(obstruction.receiver.node) + ' at every sampled point on ' + describeNode(targetElement) + '; refusing to dispatch input through a covering element. Repeating the same call fails the same way: address the control itself (locator {role, name} or a snapshot @ref) instead of a text node inside it, or close the covering layer first',
              code: 'TARGET_OBSCURED',
              metadata: {
                target: describeNode(targetElement),
                obscuredBy: describeNode(obstruction.receiver.node),
                obscuredByRelation: obstruction.receiver.relation,
                obscuredByText: receiverText,
                occludedBy,
                point: obstruction.point,
                forceAvailable: true,
                nextCall: buildOcclusionNextCall(occludedBy),
              },
            };
          }
          // Publish the point that was proven to accept input, so the trusted
          // CDP path clicks where the gate actually verified instead of guessing
          // the geometric center again. x/y/width/height remain the true element
          // box; a caller doing its own geometry (the drag engine) uses those.
          computedRect.centerX = deliveredAt.x;
          computedRect.centerY = deliveredAt.y;
        }
      }

      // 6. Synchronous DOM event dispatch
      if (req.action === 'click') {
        const isMobilePreset = Boolean(
          req.presetId && (
            req.presetId.startsWith('phone-') ||
            req.presetId.startsWith('iphone') ||
            req.presetId.startsWith('galaxy-') ||
            req.presetId.startsWith('tablet-') ||
            req.presetId.includes('mobile')
          )
        ) || (typeof window !== 'undefined' && window.innerWidth <= 768) ||
        (typeof navigator === 'object' && Number(navigator.maxTouchPoints || 0) > 0);

        function dispatchTouchSequence(target, cx, cy, elRect) {
          const width = elRect && typeof elRect.width === 'number' ? elRect.width : 0;
          const height = elRect && typeof elRect.height === 'number' ? elRect.height : 0;
          const dilatedWidth = Math.max(width, 44);
          const dilatedHeight = Math.max(height, 44);
          let prevented = false;

          if (typeof target.focus === 'function') {
            try { target.focus(); } catch {}
          }

          // 1. pointerover
          try {
            target.dispatchEvent(new PointerEvent('pointerover', {
              bubbles: true,
              cancelable: true,
              view: window,
              clientX: cx,
              clientY: cy,
              pointerId: 1,
              pointerType: 'touch',
              isPrimary: true,
              width: dilatedWidth,
              height: dilatedHeight,
            }));
          } catch {}

          // 2. pointerenter
          try {
            target.dispatchEvent(new PointerEvent('pointerenter', {
              bubbles: false,
              cancelable: false,
              view: window,
              clientX: cx,
              clientY: cy,
              pointerId: 1,
              pointerType: 'touch',
              isPrimary: true,
              width: dilatedWidth,
              height: dilatedHeight,
            }));
          } catch {}

          // 3. pointerdown(touch)
          try {
            const pDown = new PointerEvent('pointerdown', {
              bubbles: true,
              cancelable: true,
              view: window,
              clientX: cx,
              clientY: cy,
              pointerId: 1,
              pointerType: 'touch',
              isPrimary: true,
              buttons: 1,
              width: dilatedWidth,
              height: dilatedHeight,
            });
            if (!target.dispatchEvent(pDown)) prevented = true;
          } catch {}

          // 4. touchstart
          let touchObj = null;
          if (typeof Touch === 'function') {
            try {
              touchObj = new Touch({
                identifier: 1,
                target: target,
                clientX: cx,
                clientY: cy,
                pageX: cx + (window.scrollX || 0),
                pageY: cy + (window.scrollY || 0),
                radiusX: dilatedWidth / 2,
                radiusY: dilatedHeight / 2,
              });
            } catch {}
          }

          if (typeof TouchEvent === 'function') {
            try {
              const tStart = new TouchEvent('touchstart', {
                bubbles: true,
                cancelable: true,
                view: window,
                touches: touchObj ? [touchObj] : [],
                targetTouches: touchObj ? [touchObj] : [],
                changedTouches: touchObj ? [touchObj] : [],
              });
              if (!target.dispatchEvent(tStart)) prevented = true;
            } catch {}
          }

          // 5. touchend
          if (typeof TouchEvent === 'function') {
            try {
              const tEnd = new TouchEvent('touchend', {
                bubbles: true,
                cancelable: true,
                view: window,
                touches: [],
                targetTouches: [],
                changedTouches: touchObj ? [touchObj] : [],
              });
              if (!target.dispatchEvent(tEnd)) prevented = true;
            } catch {}
          }

          // 6. pointerup
          try {
            const pUp = new PointerEvent('pointerup', {
              bubbles: true,
              cancelable: true,
              view: window,
              clientX: cx,
              clientY: cy,
              pointerId: 1,
              pointerType: 'touch',
              isPrimary: true,
              buttons: 0,
              width: dilatedWidth,
              height: dilatedHeight,
            });
            if (!target.dispatchEvent(pUp)) prevented = true;
          } catch {}

          // 7. click (check defaultPrevented before click)
          if (!prevented) {
            try {
              target.dispatchEvent(new MouseEvent('click', {
                bubbles: true,
                cancelable: true,
                view: window,
                clientX: cx,
                clientY: cy,
              }));
            } catch {}
          }
        }

        if (targetElement) {
          if (isMobilePreset) {
            dispatchTouchSequence(targetElement, computedRect.centerX, computedRect.centerY, computedRect);
          } else {
            if (typeof targetElement.focus === 'function') {
              targetElement.focus();
            }
            targetElement.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
            targetElement.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
            targetElement.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
          }
          return { ok: true, executed: true, executionTier: 'isolated_synthetic', rect: computedRect };
        } else if (typeof req.x === 'number' && typeof req.y === 'number') {
          const elAtPoint = document.elementFromPoint ? document.elementFromPoint(req.x, req.y) : null;
          if (elAtPoint) {
            if (isMobilePreset) {
              dispatchTouchSequence(elAtPoint, req.x, req.y, { width: 0, height: 0 });
            } else {
              elAtPoint.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: req.x, clientY: req.y, view: window }));
              elAtPoint.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: req.x, clientY: req.y, view: window }));
              elAtPoint.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: req.x, clientY: req.y, view: window }));
            }
          }
          if (!elAtPoint) return { ok: false, error: 'No target at click coordinates', code: 'MISSING_TARGET' };
          return { ok: true, executed: true, executionTier: 'isolated_synthetic' };
        } else {
          return { ok: false, error: 'Click requires an element or coordinates', code: 'MISSING_TARGET' };
        }
      } else if (req.action === 'type') {
        if (!targetElement) {
          return { ok: false, error: 'Target element required for type action', code: 'REF_NOT_FOUND' };
        }
        if (typeof targetElement.focus === 'function') {
          targetElement.focus();
        }

        const isContentEditable = isContentEditableNode(targetElement);

        function setNativeValue(element, val) {
          let proto = Object.getPrototypeOf(element);
          let descriptor = null;
          while (proto) {
            descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
            if (descriptor && descriptor.set) break;
            proto = Object.getPrototypeOf(proto);
          }
          if (descriptor && descriptor.set) {
            descriptor.set.call(element, val);
          } else {
            element.value = val;
          }
        }

        const textToInsert = req.text || '';
        const currentVal = ('value' in targetElement) ? (targetElement.value || '') : (targetElement.textContent || '');
        const nextVal = req.clear ? textToInsert : (currentVal + textToInsert);

        try {
          targetElement.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            composed: true,
            data: textToInsert,
            inputType: 'insertText',
            view: window
          }));
        } catch {
          targetElement.dispatchEvent(new Event('beforeinput', { bubbles: true, cancelable: true, composed: true }));
        }

        if (isContentEditable) {
          if (req.clear) {
            targetElement.textContent = '';
          }
          if (textToInsert) {
            const sel = window.getSelection ? window.getSelection() : null;
            if (sel && sel.rangeCount > 0) {
              const range = sel.getRangeAt(0);
              range.deleteContents();
              const textNode = document.createTextNode(textToInsert);
              range.insertNode(textNode);
              range.setStartAfter(textNode);
              range.collapse(true);
              sel.removeAllRanges();
              sel.addRange(range);
            } else {
              targetElement.textContent = (targetElement.textContent || '') + textToInsert;
            }
          }
        } else if ('value' in targetElement) {
          setNativeValue(targetElement, nextVal);
        }

        try {
          targetElement.dispatchEvent(new InputEvent('input', {
            bubbles: true,
            cancelable: false,
            composed: true,
            data: textToInsert,
            inputType: 'insertText',
            view: window
          }));
        } catch {
          targetElement.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        }

        targetElement.dispatchEvent(new Event('change', { bubbles: true, cancelable: false, composed: true }));
        // The page gets one turn to revert the edit (a rich-text editor undoes DOM writes it did
        // not make, from a mutation observer or the next task) before the field is read back. On
        // hidden tabs Chromium clamps setTimeout() to 1 Hz (1000ms), so yield two unthrottled
        // MessageChannel macrotasks instead (which still flush microtasks, MutationObservers, and
        // framework schedulers).
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          await yieldMacrotask();
          await yieldMacrotask();
        } else {
          await new Promise((resolve) => setTimeout(resolve, 16));
        }
        const readBack = fieldReadBack(targetElement, textToInsert, Boolean(req.clear));
        return { ok: true, executed: true, executionTier: 'isolated_synthetic', rect: computedRect, verified: readBack.verified, ...(readBack.readBack !== undefined ? { readBack: readBack.readBack } : {}), ...(readBack.readBackTruncated ? { readBackTruncated: true } : {}) };
      } else if (req.action === 'hover' || req.action === 'move') {
        if (targetElement) {
          targetElement.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, view: window }));
          targetElement.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, view: window }));
          targetElement.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, view: window }));
          const hoverActive = Boolean(targetElement.matches && targetElement.matches(':hover'));
          return { ok: true, executed: true, executionTier: 'isolated_synthetic', hoverActive, rect: computedRect };
        } else if (typeof req.x === 'number' && typeof req.y === 'number') {
          const elAtPoint = document.elementFromPoint ? document.elementFromPoint(req.x, req.y) : null;
          if (elAtPoint) {
            elAtPoint.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: req.x, clientY: req.y, view: window }));
            elAtPoint.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: req.x, clientY: req.y, view: window }));
          }
          const hoverActive = Boolean(elAtPoint && elAtPoint.matches && elAtPoint.matches(':hover'));
          return { ok: true, executed: true, executionTier: 'isolated_synthetic', hoverActive };
        }
      } else if (req.action === 'scroll') {
        if (targetElement && typeof targetElement.scrollBy === 'function') {
          targetElement.scrollBy({ top: req.deltaY || 400, behavior: 'auto' });
        } else if (window.scrollBy) {
          window.scrollBy({ top: req.deltaY || 400, behavior: 'auto' });
        }
        return { ok: true, executed: true, executionTier: 'isolated_synthetic' };
      } else if (req.action === 'highlight') {
        if (targetElement) {
          const r = targetElement.getBoundingClientRect();
          let ov = document.getElementById('__antifan_agent_overlay__');
          if (!ov) {
            ov = document.createElement('div');
            ov.id = '__antifan_agent_overlay__';
            ov.setAttribute('style', 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;');
            (document.documentElement || document.body).appendChild(ov);
          }
          let hl = document.getElementById('__antifan_agent_highlight__');
          if (!hl) {
            hl = document.createElement('div');
            hl.id = '__antifan_agent_highlight__';
            ov.appendChild(hl);
          } else if (hl.parentElement !== ov) {
            ov.appendChild(hl);
          }
          const color = typeof req.color === 'string' && req.color ? req.color : '#00f0ff';
          hl.setAttribute('style', [
            'position:fixed',
            'left:' + Math.max(0, r.left - 3) + 'px',
            'top:' + Math.max(0, r.top - 3) + 'px',
            'width:' + (r.width + 6) + 'px',
            'height:' + (r.height + 6) + 'px',
            'border:2px solid ' + color,
            'background:rgba(0,240,255,0.12)',
            'border-radius:6px',
            'box-shadow:0 0 0 3px rgba(10,15,30,0.85), 0 0 24px ' + color,
            'pointer-events:none',
            'z-index:2147483645',
            'display:block',
            'opacity:1',
            'transition:opacity 0.35s ease'
          ].join(';'));
          if (window.__antifanIsolatedHighlightTimer) clearTimeout(window.__antifanIsolatedHighlightTimer);
          window.__antifanIsolatedHighlightTimer = setTimeout(function() {
            const box = document.getElementById('__antifan_agent_highlight__');
            if (box) {
              box.style.opacity = '0';
              setTimeout(function() {
                if (box && box.style.opacity === '0') box.style.display = 'none';
              }, 360);
            }
          }, 2500);
        }
        return { ok: true, executed: true, executionTier: 'isolated_synthetic', rect: computedRect };
      } else if (req.action === 'probe') {
        // Measurement only: no scroll, no dispatch, no occlusion gate. The drag
        // engine needs an element's true rect and value signature immediately
        // before and after a gesture, and reusing the mutating focus/click
        // pre-flight there would move the page between the two measurements and
        // re-arm the gate on the post-read.
        if (!targetElement) {
          return { ok: false, error: 'Target element required for probe action', code: 'REF_NOT_FOUND' };
        }
        return {
          ok: true,
          executed: false,
          rect: computedRect,
          metadata: {
            touchCapable: typeof navigator === 'object' && Number(navigator.maxTouchPoints || 0) > 0,
            valueSignature: readValueSignature(targetElement),
          },
        };
      } else if (req.action === 'focus') {
        if (!targetElement) {
          return { ok: false, error: 'Target element required for focus action', code: 'REF_NOT_FOUND' };
        }
        if (!req.skipFocus && typeof targetElement.focus === 'function') {
          targetElement.focus();
        }
        if (req.clear) {
          if (typeof targetElement.select === 'function') {
            targetElement.select();
          } else if (isContentEditableNode(targetElement)) {
            const range = document.createRange ? document.createRange() : null;
            if (range) {
              range.selectNodeContents(targetElement);
              const sel = window.getSelection ? window.getSelection() : null;
              if (sel) {
                sel.removeAllRanges();
                sel.addRange(range);
              }
            }
          }
        }
        return {
          ok: true,
          executed: true,
          executionTier: 'isolated_synthetic',
          rect: computedRect,
          metadata: {
            touchCapable: typeof navigator === 'object' && Number(navigator.maxTouchPoints || 0) > 0,
            // Slider/range controls expose their state through value or
            // aria-valuenow; capturing it at pre-flight time lets a caller prove
            // a gesture actually moved the control instead of assuming it did.
            valueSignature: readValueSignature(targetElement),
          },
        };
      }
      return { ok: false, error: 'Unsupported action: "' + req.action + '"', code: 'INVALID_ARGUMENT' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), code: 'EXECUTION_ERROR' };
    }
  })()`;
}

/** One element a locator matched (or nearly matched), with a selector that addresses it. */
export interface LocatorCandidate {
  index: number;
  tag: string;
  role: string;
  name: string;
  text: string;
  selector: string | null;
  rect: { x: number; y: number; width: number; height: number };
}

export type LocatorResolution =
  | { ok: true; selector: string; matchCount: number; index: number; candidate: LocatorCandidate }
  | { ok: false; code: 'LOCATOR_NOT_FOUND' | 'LOCATOR_AMBIGUOUS' | 'INVALID_SELECTOR'; error: string; matchCount: number; candidates: LocatorCandidate[]; truncated?: boolean };

/** Longest wait for a locator to match: matches the executor's own element auto-wait. */
export const LOCATOR_DEFAULT_WAIT_MS = 1_500;

/**
 * Resolves a locator against the live page (isolated world) and answers one element's selector, or
 * the candidates that make the locator unusable. Search covers the light DOM and open shadow
 * roots; elements without a rendered box are ignored, except native checkbox / radio inputs whose
 * box a theme commonly collapses behind a visible label.
 */
export function buildLocatorResolveScript(locator: ElementLocator, waitMs: number = LOCATOR_DEFAULT_WAIT_MS): string {
  const budget = Math.max(0, Math.min(10_000, Math.floor(waitMs)));
  return `(async () => {
    try {
      const loc = ${JSON.stringify(locator)};
      const budgetMs = ${budget};
      const MAX_NODES = 30000;
      const MAX_CANDIDATES = 8;
      const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
      const lower = (s) => norm(s).toLowerCase();
      const clip = (s, n) => { const t = norm(s); return t.length > n ? t.slice(0, n) + '...' : t; };
      const SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1, TITLE: 1, BASE: 1 };

      function implicitRole(el) {
        const explicit = String(el.getAttribute('role') || '').trim().toLowerCase().split(/\\s+/)[0];
        if (explicit) return explicit;
        const tag = el.tagName.toLowerCase();
        if (tag === 'a' || tag === 'area') return el.hasAttribute('href') ? 'link' : '';
        if (tag === 'button' || tag === 'summary') return 'button';
        if (tag === 'select') return (el.multiple || el.size > 1) ? 'listbox' : 'combobox';
        if (tag === 'textarea') return 'textbox';
        if (tag === 'option') return 'option';
        if (tag === 'img') return el.getAttribute('alt') === '' ? 'presentation' : 'img';
        if (/^h[1-6]$/.test(tag)) return 'heading';
        if (tag === 'nav') return 'navigation';
        if (tag === 'main') return 'main';
        if (tag === 'form') return 'form';
        if (tag === 'ul' || tag === 'ol') return 'list';
        if (tag === 'li') return 'listitem';
        if (tag === 'table') return 'table';
        if (tag === 'dialog') return 'dialog';
        if (tag === 'progress') return 'progressbar';
        if (tag === 'input') {
          const type = String(el.getAttribute('type') || 'text').toLowerCase();
          if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
          if (type === 'checkbox') return 'checkbox';
          if (type === 'radio') return 'radio';
          if (type === 'range') return 'slider';
          if (type === 'number') return 'spinbutton';
          if (type === 'search') return 'searchbox';
          if (type === 'hidden' || type === 'file' || type === 'color') return '';
          return 'textbox';
        }
        return '';
      }

      function nameOf(el) {
        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
          const root = el.getRootNode();
          const parts = labelledBy.split(/\\s+/).map((id) => {
            const node = root && typeof root.getElementById === 'function' ? root.getElementById(id) : document.getElementById(id);
            return node ? norm(node.textContent) : '';
          }).filter(Boolean);
          if (parts.length > 0) return parts.join(' ');
        }
        const ariaLabel = el.getAttribute('aria-label');
        if (ariaLabel && norm(ariaLabel)) return norm(ariaLabel);
        const tag = el.tagName.toLowerCase();
        if (tag === 'input' || tag === 'select' || tag === 'textarea') {
          try {
            if (el.labels && el.labels.length > 0) {
              const fromLabels = Array.from(el.labels).map((l) => norm(l.innerText || l.textContent)).filter(Boolean).join(' ');
              if (fromLabels) return fromLabels;
            }
          } catch {}
          const type = String(el.getAttribute('type') || '').toLowerCase();
          if (tag === 'input' && (type === 'button' || type === 'submit' || type === 'reset') && el.value) return norm(el.value);
          if (tag === 'input' && type === 'image' && el.getAttribute('alt')) return norm(el.getAttribute('alt'));
          const placeholder = el.getAttribute('placeholder');
          if (placeholder && norm(placeholder)) return norm(placeholder);
        }
        if (tag === 'img' && el.getAttribute('alt')) return norm(el.getAttribute('alt'));
        const content = norm(el.innerText || el.textContent);
        if (content) return content.length > 200 ? content.slice(0, 200) : content;
        const title = el.getAttribute('title');
        return title ? norm(title) : '';
      }

      function isCheckable(el) {
        return el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
      }

      function isRendered(el) {
        let style = null;
        try { style = window.getComputedStyle(el); } catch {}
        if (style && (style.display === 'none' || style.visibility === 'hidden')) return isCheckable(el);
        if (isCheckable(el)) return true;
        return typeof el.getClientRects === 'function' && el.getClientRects().length > 0;
      }

      function cssPath(el) {
        const root = el.getRootNode();
        const scope = root && root.nodeType === 11 ? root : document;
        const esc = (v) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') ? CSS.escape(String(v)) : String(v).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
        const addresses = (sel) => {
          try {
            const found = scope.querySelectorAll(sel);
            if (found.length !== 1 || found[0] !== el) return false;
            const lightFirst = document.querySelector(sel);
            return !lightFirst || lightFirst === el;
          } catch { return false; }
        };
        const tag = el.tagName.toLowerCase();
        if (el.id) {
          const byId = '#' + esc(el.id);
          if (addresses(byId)) return byId;
        }
        const attrs = ['data-testid', 'data-test', 'data-qa', 'name', 'aria-label'];
        for (let i = 0; i < attrs.length; i++) {
          const value = el.getAttribute(attrs[i]);
          if (value && value.length < 120) {
            const sel = tag + '[' + attrs[i] + '="' + value.replace(/["\\\\]/g, '\\\\$&') + '"]';
            if (addresses(sel)) return sel;
          }
        }
        const parts = [];
        let node = el;
        while (node && node.nodeType === 1) {
          let part = node.tagName.toLowerCase();
          const parent = node.parentElement;
          if (parent) {
            const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
            if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
          }
          parts.unshift(part);
          if (node === document.documentElement) break;
          node = parent;
        }
        const full = parts.join(' > ');
        return addresses(full) ? full : null;
      }

      function describe(el, index) {
        const rect = el.getBoundingClientRect();
        return {
          index: index,
          tag: el.tagName.toLowerCase(),
          role: implicitRole(el),
          name: clip(nameOf(el), 80),
          text: clip(el.innerText || el.textContent, 80),
          selector: cssPath(el),
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
        };
      }

      function scopeRoots() {
        if (!loc.within) return { roots: [document], error: null };
        let nodes;
        try { nodes = Array.from(document.querySelectorAll(loc.within)); }
        catch (e) { return { roots: [], error: 'Invalid within selector: ' + (e && e.message ? e.message : String(e)) }; }
        return { roots: nodes, error: nodes.length === 0 ? 'within selector matched nothing: ' + loc.within : null, empty: nodes.length === 0 };
      }

      function collect(roots) {
        const out = [];
        let visited = 0;
        let truncated = false;
        const stack = [];
        for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);
        while (stack.length > 0) {
          const node = stack.pop();
          if (!node) continue;
          if (node.nodeType === 1) {
            if (SKIP[node.tagName]) continue;
            visited++;
            if (visited > MAX_NODES) { truncated = true; break; }
            out.push(node);
          }
          const kids = [];
          if (node.nodeType === 1 && node.shadowRoot) kids.push(node.shadowRoot);
          const children = node.children || [];
          for (let i = 0; i < children.length; i++) kids.push(children[i]);
          for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
        }
        return { elements: out, truncated: truncated };
      }

      function matchAll() {
        const scope = scopeRoots();
        if (scope.error && scope.empty !== true) return { error: scope.error, invalid: true };
        if (scope.empty) return { matches: [], pool: [], all: [], truncated: false, scopeEmpty: scope.error };
        const gathered = collect(scope.roots);
        const rendered = gathered.elements.filter(isRendered);
        let pool = rendered;
        if (loc.role) {
          pool = pool.filter((el) => implicitRole(el) === loc.role && el.getAttribute('aria-hidden') !== 'true');
        }
        const rolePool = pool;
        if (loc.name) {
          const q = lower(loc.name);
          const named = pool.map((el) => ({ el: el, n: lower(nameOf(el)) }));
          const exact = named.filter((x) => x.n === q);
          const partial = named.filter((x) => x.n.includes(q));
          pool = (exact.length > 0 ? exact : partial).map((x) => x.el);
        }
        if (loc.text) {
          const q = lower(loc.text);
          const hits = pool.filter((el) => lower(el.innerText || el.textContent).includes(q));
          const hasHitInside = new Set();
          hits.forEach((el) => {
            let up = el.parentNode;
            while (up) {
              if (up.nodeType === 11 && up.host) { up = up.host; continue; }
              hasHitInside.add(up);
              up = up.parentNode;
            }
          });
          const smallest = hits.filter((el) => !hasHitInside.has(el));
          const exact = smallest.filter((el) => lower(el.innerText || el.textContent) === q);
          pool = exact.length > 0 ? exact : smallest;
        }
        return { matches: pool, pool: rolePool, all: rendered, truncated: gathered.truncated };
      }

      const deadline = Date.now() + budgetMs;
      let result = matchAll();
      while (!result.invalid && result.matches.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        result = matchAll();
      }
      if (result.invalid) {
        return { ok: false, code: 'INVALID_SELECTOR', error: result.error, matchCount: 0, candidates: [] };
      }
      const count = result.matches.length;
      const wantsNth = typeof loc.nth === 'number';
      if (count === 0 || (wantsNth && loc.nth >= count)) {
        const nearMisses = () => {
          if (count > 0) return result.matches;
          const base = loc.role ? result.pool : result.all.filter((el) => implicitRole(el) !== '');
          const words = lower(loc.name || loc.text || '').split(' ').filter((w) => w.length >= 3);
          let picked = words.length > 0 ? base.filter((el) => { const n = lower(nameOf(el)); return words.some((w) => n.includes(w)); }) : [];
          if (picked.length === 0 && loc.role) picked = base;
          return picked;
        };
        const sample = nearMisses().slice(0, MAX_CANDIDATES).map((el, i) => describe(el, i));
        const what = count === 0
          ? 'No element matches the locator ' + JSON.stringify(loc) + (result.scopeEmpty ? ' (' + result.scopeEmpty + ')' : '')
          : 'locator.nth=' + loc.nth + ' is out of range: only ' + count + ' element(s) match';
        return { ok: false, code: 'LOCATOR_NOT_FOUND', error: what, matchCount: count, candidates: sample, truncated: result.truncated === true };
      }
      if (!wantsNth && count > 1) {
        const sample = result.matches.slice(0, MAX_CANDIDATES).map((el, i) => describe(el, i));
        return { ok: false, code: 'LOCATOR_AMBIGUOUS', error: count + ' elements match the locator ' + JSON.stringify(loc) + '; add locator.nth (zero-based) or narrow it with role, name or within', matchCount: count, candidates: sample, truncated: result.truncated === true };
      }
      const index = wantsNth ? loc.nth : 0;
      const chosen = result.matches[index];
      const candidate = describe(chosen, index);
      if (!candidate.selector) {
        return { ok: false, code: 'LOCATOR_NOT_FOUND', error: 'The matched element cannot be addressed by a unique selector (' + candidate.tag + ' "' + candidate.name + '")', matchCount: count, candidates: [candidate] };
      }
      return { ok: true, selector: candidate.selector, matchCount: count, index: index, candidate: candidate };
    } catch (err) {
      return { ok: false, code: 'LOCATOR_NOT_FOUND', error: 'Locator resolution failed: ' + (err instanceof Error ? err.message : String(err)), matchCount: 0, candidates: [] };
    }
  })()`;
}

/** Narrows a raw isolated-world answer to a locator resolution; a malformed answer is a failed resolution. */
export function parseLocatorResolution(raw: unknown): LocatorResolution {
  const malformed: LocatorResolution = { ok: false, code: 'LOCATOR_NOT_FOUND', error: 'Locator resolution returned no usable answer', matchCount: 0, candidates: [] };
  if (!raw || typeof raw !== 'object') return malformed;
  const obj = raw as Record<string, unknown>;
  const candidates = Array.isArray(obj.candidates) ? (obj.candidates as LocatorCandidate[]) : [];
  if (obj.ok === true && typeof obj.selector === 'string' && obj.selector) {
    return {
      ok: true,
      selector: obj.selector,
      matchCount: typeof obj.matchCount === 'number' ? obj.matchCount : 1,
      index: typeof obj.index === 'number' ? obj.index : 0,
      candidate: obj.candidate as LocatorCandidate,
    };
  }
  const code = obj.code === 'LOCATOR_AMBIGUOUS' || obj.code === 'INVALID_SELECTOR' ? obj.code : 'LOCATOR_NOT_FOUND';
  return {
    ok: false,
    code,
    error: typeof obj.error === 'string' ? obj.error : malformed.error,
    matchCount: typeof obj.matchCount === 'number' ? obj.matchCount : 0,
    candidates,
    ...(obj.truncated === true ? { truncated: true } : {}),
  };
}
export interface CollectorScriptOptions {
  maxItems?: number;
  forceFresh?: boolean;
  cacheTtlMs?: number;
  /**
   * Opt-in reading of non-sensitive input/textarea/select values (`state.value`).
   * Defaults to `false` so the default collector never emits any `.value` read and cannot leak passwords or secret fields.
   */
  includeValues?: boolean;
}

export function buildIsolatedCollectorScript(
  nonce: string,
  expectedUrl: string,
  rootSelector?: string,
  viewportOnly?: boolean,
  options?: CollectorScriptOptions
): string {
  const nonceJson = JSON.stringify(nonce);
  const expectedUrlJson = JSON.stringify(expectedUrl);
  const rootSelectorJson = JSON.stringify(rootSelector || '');
  const isVpOnly = viewportOnly === true;
  const maxItemsVal =
    typeof options?.maxItems === 'number' && Number.isFinite(options.maxItems) && options.maxItems >= 1
      ? Math.min(150, Math.floor(options.maxItems))
      : 150;
  const forceFresh = options?.forceFresh === true;
  const includeValues = options?.includeValues === true;
  const cacheTtlMs =
    typeof options?.cacheTtlMs === 'number' && Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0
      ? Math.floor(options.cacheTtlMs)
      : 350;

  const secretAttrJson = JSON.stringify(SECRET_FIELD_ATTRIBUTE);
  const optionalValueReadSnippet = includeValues
    ? `
        const normType = (inputType || '').toLowerCase();
        const ac = (getAttr('autocomplete') || '').toLowerCase();
        const fieldHint = (getAttr('name') || '') + ' ' + (el.id || '');
        const isSensitive =
          hasAttr(${secretAttrJson}) ||
          normType === 'password' ||
          normType === 'hidden' ||
          normType === 'file' ||
          ac.includes('password') ||
          ac.includes('cc-') ||
          ac.includes('one-time-code') ||
          SENSITIVE_FIELD_RE.test(fieldHint);

        if (!isSensitive) {
          if (tag === 'select') {
            const opt = el.selectedOptions && el.selectedOptions[0];
            const selText = (opt && (opt.textContent || opt.value)) || el.value;
            if (typeof selText === 'string' && selText.trim()) {
              state.value = selText.trim().replace(/\\s+/g, ' ').slice(0, 48);
              hasAny = true;
            }
          } else if (
            (tag === 'input' &&
              normType !== 'checkbox' &&
              normType !== 'radio' &&
              normType !== 'submit' &&
              normType !== 'button' &&
              normType !== 'reset' &&
              normType !== 'image') ||
            tag === 'textarea'
          ) {
            const rawVal = typeof el.value === 'string' ? el.value : '';
            if (rawVal.trim()) {
              state.value = rawVal.trim().replace(/\\s+/g, ' ').slice(0, 48);
              hasAny = true;
            }
          }
        }`
    : '';

  return `(() => {
    try {
      const expectedNonce = ${nonceJson};
      const expectedDocUrl = ${expectedUrlJson};
      const targetRootSelector = ${rootSelectorJson};
      const isViewportOnly = ${isVpOnly ? 'true' : 'false'};
      if (window.innerWidth === 0 || window.innerHeight === 0) {
        return { ok: false, error: 'Snapshot requires a non-zero layout viewport' };
      }
      const MAX_ITEMS = ${maxItemsVal};
      const FORCE_FRESH = ${forceFresh ? 'true' : 'false'};
      const INCLUDE_VALUES = ${includeValues ? 'true' : 'false'};
      const CACHE_TTL_MS = ${cacheTtlMs};
      const MAX_DEPTH = 32;
      const MAX_SCAN_CANDIDATES = 800;
      const vpHeight = window.innerHeight || 900;
      const vpWidth = window.innerWidth || 1280;

      if (window.location.href !== expectedDocUrl) {
        return {
          ok: false,
          error: 'Document URL mismatch before collection: expected "' + expectedDocUrl + '", got "' + window.location.href + '"',
          code: 'REF_DOCUMENT_MUTATED'
        };
      }

      // Short-TTL in-world cache (350ms default), fail-closed: only active when MutationObserver tracks DOM mutations.
      const nowMs = (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
      const cacheKey = expectedDocUrl + '|' + targetRootSelector + '|' + (isViewportOnly ? '1' : '0') + '|' + (INCLUDE_VALUES ? '1' : '0') + '|' + MAX_ITEMS + '|' + (window.scrollX || 0) + ',' + (window.scrollY || 0) + '|' + vpWidth + 'x' + vpHeight;
      let cacheState = null;
      try {
        const g = typeof globalThis !== 'undefined' ? globalThis : window;
        if (g) {
          cacheState = g.__antifanSnapCacheState || null;
          if (!cacheState) {
            cacheState = { mutRev: 0, observerActive: false, entry: null };
            if (typeof MutationObserver === 'function' && document && document.documentElement) {
              try {
                const mo = new MutationObserver(() => { cacheState.mutRev++; });
                mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
                if (typeof document.addEventListener === 'function') {
                  const bump = () => { cacheState.mutRev++; };
                  document.addEventListener('input', bump, { capture: true, passive: true });
                  document.addEventListener('change', bump, { capture: true, passive: true });
                }
                cacheState.observerActive = true;
              } catch {}
            }
            g.__antifanSnapCacheState = cacheState;
          }
          if (
            !FORCE_FRESH &&
            CACHE_TTL_MS > 0 &&
            cacheState.observerActive &&
            cacheState.entry &&
            cacheState.entry.key === cacheKey &&
            cacheState.entry.mutRev === cacheState.mutRev &&
            (nowMs - cacheState.entry.ts) <= CACHE_TTL_MS
          ) {
            return {
              ok: true,
              nonce: expectedNonce,
              documentUrl: window.location.href,
              descriptors: cacheState.entry.descriptors,
              opaqueFrames: cacheState.entry.opaqueFrames,
              cacheHit: true
            };
          }
        }
      } catch {}

      const HINT_ATTRS = ['data-testid', 'data-test', 'data-qa', 'name', 'aria-label'];
      const scopeStats = new Map();
      function getScopeStats(scope) {
        let st = scopeStats.get(scope);
        if (!st) {
          st = { ids: new Map(), attrs: new Map(), preseededIds: false };
          scopeStats.set(scope, st);
        }
        return st;
      }

      function getCleanLabel(el) {
        if (!el) return '';
        const getAttr = (name) => typeof el.getAttribute === 'function' ? el.getAttribute(name) : null;
        const ariaLabel = getAttr('aria-label');
        if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim().slice(0, 60);
        const ariaLabelledBy = getAttr('aria-labelledby');
        if (ariaLabelledBy) {
          const lblEl = typeof document.getElementById === 'function' ? document.getElementById(ariaLabelledBy) : null;
          if (lblEl && lblEl.textContent && lblEl.textContent.trim()) return lblEl.textContent.trim().slice(0, 60);
        }
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
          const ph = getAttr('placeholder');
          if (ph && ph.trim()) return ph.trim().slice(0, 60);
          if (el.type === 'submit' || el.type === 'button') {
            const val = getAttr('value');
            if (val && val.trim()) return val.trim().slice(0, 60);
          }
        }
        const title = getAttr('title');
        if (title && title.trim()) return title.trim().slice(0, 60);
        const alt = getAttr('alt');
        if (alt && alt.trim()) return alt.trim().slice(0, 60);
        const isLeaf = typeof el.childElementCount === 'number'
          ? el.childElementCount === 0
          : (!el.children || el.children.length === 0);
        const txt = isLeaf ? (el.textContent || el.innerText) : (el.innerText || el.textContent);
        if (txt && txt.trim()) {
          return txt.trim().replace(/\\s+/g, ' ').slice(0, 60);
        }
        return '';
      }

      function getStorefrontMetadata(el) {
        let current = el;
        let sectionId = undefined;
        let productId = undefined;
        let blockId = undefined;
        let depth = 0;
        while (current && current !== document.body && current !== document.documentElement && depth < 8) {
          depth++;
          if (!sectionId && current.dataset) {
            sectionId = current.dataset.sectionId || current.getAttribute('data-section-id') || undefined;
          }
          if (!productId && current.dataset) {
            productId = current.dataset.productId || current.getAttribute('data-product-id') || undefined;
          }
          if (!blockId && current.dataset) {
            blockId = current.dataset.blockId || current.getAttribute('data-block-id') || undefined;
          }
          if (sectionId && productId && blockId) break;
          current = current.parentElement;
        }
        if (sectionId || productId || blockId) {
          return {
            sectionId: sectionId ? sectionId.slice(0, 80) : undefined,
            productId: productId ? productId.slice(0, 80) : undefined,
            blockId: blockId ? blockId.slice(0, 80) : undefined
          };
        }
        return undefined;
      }

      const SENSITIVE_FIELD_RE = /(?:^|[^a-z])(password|passwd|pwd|secret|otp|cvv|cvc|token)(?:$|[^a-z])/i;
      function getElementState(el, tag, inputType) {
        const getAttr = (name) => typeof el.getAttribute === 'function' ? el.getAttribute(name) : null;
        const hasAttr = (name) => typeof el.hasAttribute === 'function' ? el.hasAttribute(name) : false;
        const state = {};
        let hasAny = false;

        const ariaChecked = getAttr('aria-checked');
        if (ariaChecked === 'true') {
          state.checked = true;
          hasAny = true;
        } else if (ariaChecked !== 'false' && tag === 'input' && (inputType === 'checkbox' || inputType === 'radio') && el.checked === true) {
          state.checked = true;
          hasAny = true;
        }

        if (el.disabled === true || hasAttr('disabled') || getAttr('aria-disabled') === 'true') {
          state.disabled = true;
          hasAny = true;
        }

        const ariaExpanded = getAttr('aria-expanded');
        if (ariaExpanded === 'true') {
          state.expanded = true;
          hasAny = true;
        } else if (ariaExpanded === 'false') {
          state.expanded = false;
          hasAny = true;
        } else if (tag === 'summary' && el.parentElement && el.parentElement.tagName && el.parentElement.tagName.toLowerCase() === 'details') {
          state.expanded = el.parentElement.open === true || (typeof el.parentElement.hasAttribute === 'function' && el.parentElement.hasAttribute('open'));
          hasAny = true;
        }

        if (getAttr('aria-selected') === 'true' || el.selected === true) {
          state.selected = true;
          hasAny = true;
        }

        if (el.readOnly === true || hasAttr('readonly') || getAttr('aria-readonly') === 'true') {
          state.readonly = true;
          hasAny = true;
        }

        if (el.required === true || hasAttr('required') || getAttr('aria-required') === 'true') {
          state.required = true;
          hasAny = true;
        }
${optionalValueReadSnippet}

        return hasAny ? state : undefined;
      }

      const startNode = targetRootSelector ? document.querySelector(targetRootSelector) : document;
      if (!startNode) {
        return {
          ok: false,
          error: 'Root selector not found: "' + targetRootSelector + '"',
          code: 'SELECTOR_NOT_FOUND'
        };
      }

      // If scanning a scoped subtree, pre-seed document ID counts in a single O(N) pass (1 querySelectorAll max, not 900x)
      const rootScope = (startNode !== document && typeof startNode.getRootNode === 'function' && startNode.getRootNode() && startNode.getRootNode().nodeType === 11)
        ? startNode.getRootNode()
        : document;
      if (startNode !== document && typeof rootScope.querySelectorAll === 'function') {
        try {
          const st = getScopeStats(rootScope);
          const allIds = rootScope.querySelectorAll('[id]');
          for (let k = 0; k < allIds.length; k++) {
            const elId = allIds[k] && allIds[k].id;
            if (elId) st.ids.set(elId, (st.ids.get(elId) || 0) + 1);
          }
          st.preseededIds = true;
        } catch {}
      }

      // Paths are walked from the document by every resolver, so a scoped scan starts from the
      // root's own path: document > ... > root (through a shadow root when the root lives in one).
      const rootPath = [];
      if (startNode !== document) {
        for (let cur = startNode; cur && cur.parentNode; ) {
          const parent = cur.parentNode;
          const siblings = Array.from(parent.children || []);
          rootPath.unshift({ kind: 'dom', index: siblings.indexOf(cur), tag: cur.tagName.toLowerCase(), id: cur.id || undefined });
          if (parent === document) break;
          if (parent.nodeType === 11 && parent.host) {
            const host = parent.host;
            const hostSiblings = Array.from((host.parentNode && host.parentNode.children) || []);
            rootPath.unshift({ kind: 'shadow', index: hostSiblings.indexOf(host), tag: host.tagName.toLowerCase() });
            cur = host;
          } else {
            cur = parent;
          }
        }
      }

      // PHASE 1: Pure DOM walk — collect interactive candidates and build O(1) id/attr frequency Maps.
      // Zero getBoundingClientRect / getComputedStyle / innerText / querySelectorAll per interactive node!
      const candidates = [];
      const opaqueFrames = [];
      function scanNode(node, currentPath, depth, frameOffsetX, frameOffsetY, scope) {
        if (!node || depth > MAX_DEPTH) return;
        const st = getScopeStats(scope);
        const children = node.children;
        if (!children || !children.length) return;

        for (let i = 0; i < children.length; i++) {
          const child = children[i];
          if (!child || !(child instanceof Element)) continue;

          const tag = child.tagName.toLowerCase();
          const childId = child.id || '';

          if (childId && !st.preseededIds) {
            st.ids.set(childId, (st.ids.get(childId) || 0) + 1);
          }

          const getAttr = (name) => typeof child.getAttribute === 'function' ? child.getAttribute(name) : null;
          const hasAttr = (name) => typeof child.hasAttribute === 'function' ? child.hasAttribute(name) : false;

          for (let h = 0; h < HINT_ATTRS.length; h++) {
            const hv = getAttr(HINT_ATTRS[h]);
            if (hv && hv.length < 120) {
              const ak = tag + '\\0' + HINT_ATTRS[h] + '\\0' + hv;
              st.attrs.set(ak, (st.attrs.get(ak) || 0) + 1);
            }
          }

          const step = { kind: 'dom', index: i, tag, id: childId || undefined };
          const stepPath = currentPath.concat([step]);

          // Handle iframes
          if (tag === 'iframe') {
            let contentDoc;
            try { contentDoc = child.contentDocument; } catch { /* opaque origin */ }
            if (contentDoc) {
              const ifrRect = child.getBoundingClientRect();
              const ifrStep = { kind: 'iframe', index: i, tag: 'iframe', id: childId || undefined };
              scanNode(contentDoc, stepPath.concat([ifrStep]), depth + 1, frameOffsetX + ifrRect.left, frameOffsetY + ifrRect.top, contentDoc);
            } else if (opaqueFrames.length < 32) {
              let origin = 'opaque';
              try {
                const src = new URL(child.src, window.location.href);
                if (src.protocol === 'https:' || src.protocol === 'http:') origin = src.origin;
              } catch { /* omit malformed or private URLs */ }
              opaqueFrames.push(origin);
            }
            continue;
          }

          // Handle shadow roots
          if (child.shadowRoot) {
            try {
              const shadowStep = { kind: 'shadow', index: i, tag };
              scanNode(child.shadowRoot, stepPath.concat([shadowStep]), depth + 1, frameOffsetX, frameOffsetY, child.shadowRoot);
            } catch {}
          }

          const hasHiddenAttr = hasAttr('hidden');
          const hasDisplayNone = child.style && (child.style.display === 'none' || child.style.visibility === 'hidden');
          if (child.hidden || hasHiddenAttr || hasDisplayNone) continue;

          if (candidates.length < MAX_SCAN_CANDIDATES) {
            const role = getAttr('role') || '';
            const ceAttr = getAttr('contenteditable');
            const ceNorm = ceAttr !== null && ceAttr !== undefined ? String(ceAttr).trim().toLowerCase() : null;
            const isChildContentEditable = child.isContentEditable === true || ceNorm === '' || ceNorm === 'true' || ceNorm === 'plaintext-only';
            const isInteractive = (
              tag === 'button' ||
              (tag === 'a' && hasAttr('href')) ||
              tag === 'input' ||
              tag === 'select' ||
              tag === 'textarea' ||
              tag === 'summary' ||
              role === 'button' ||
              role === 'link' ||
              role === 'checkbox' ||
              role === 'radio' ||
              role === 'tab' ||
              role === 'menuitem' ||
              role === 'textbox' ||
              role === 'searchbox' ||
              role === 'combobox' ||
              isChildContentEditable ||
              hasAttr('onclick') ||
              (hasAttr('tabindex') && getAttr('tabindex') !== '-1')
            );

            if (isInteractive) {
              candidates.push({
                el: child,
                tag,
                role,
                isChildContentEditable,
                stepPath,
                frameOffsetX,
                frameOffsetY,
                scope
              });
            }
          }

          // Scan child subtree
          if (child.children && child.children.length > 0 && !child.shadowRoot) {
            scanNode(child, stepPath, depth + 1, frameOffsetX, frameOffsetY, scope);
          }
        }
      }

      scanNode(startNode, rootPath, 0, 0, 0, rootScope);

      // PHASE 2a: Batch geometry read (single contiguous layout read pass)
      const rectVisible = [];
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        const rect = c.el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          c.rect = rect;
          rectVisible.push(c);
        }
      }

      // PHASE 2b: Batch computed style read + visibility & viewport filtering
      const hasGetComputedStyle = typeof window.getComputedStyle === 'function';
      const visible = [];
      for (let i = 0; i < rectVisible.length; i++) {
        const c = rectVisible[i];
        const style = hasGetComputedStyle ? window.getComputedStyle(c.el) : null;
        if (style && (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') <= 0)) {
          continue;
        }
        const isStickyOrFixed = style && (style.position === 'fixed' || style.position === 'sticky');
        if (isViewportOnly && !isStickyOrFixed && !targetRootSelector) {
          if (c.rect.bottom < -200 || c.rect.top > vpHeight * 1.5) {
            continue;
          }
        }
        const r = c.rect;
        c.globalRect = {
          x: r.x + c.frameOffsetX,
          y: r.y + c.frameOffsetY,
          width: r.width,
          height: r.height,
          centerX: r.x + c.frameOffsetX + r.width / 2,
          centerY: r.y + c.frameOffsetY + r.height / 2
        };
        visible.push(c);
      }

      // Sort by viewport priority BEFORE label/metadata/state extraction so off-cap nodes cost zero extra work
      visible.sort((a, b) => {
        const aInVp = a.globalRect.centerY >= 0 && a.globalRect.centerY <= vpHeight && a.globalRect.centerX >= 0 && a.globalRect.centerX <= vpWidth;
        const bInVp = b.globalRect.centerY >= 0 && b.globalRect.centerY <= vpHeight && b.globalRect.centerX >= 0 && b.globalRect.centerX <= vpWidth;
        if (aInVp && !bInVp) return -1;
        if (!aInVp && bInVp) return 1;
        return a.globalRect.y - b.globalRect.y;
      });

      const capped = visible.slice(0, MAX_ITEMS);
      const escCss = (v) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
        ? CSS.escape(String(v))
        : String(v).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');

      // PHASE 3: Assemble final <= MAX_ITEMS descriptors with O(1) uniqueness checks & compact states
      const descriptors = [];
      for (let i = 0; i < capped.length; i++) {
        const c = capped[i];
        const child = c.el;
        const tag = c.tag;
        const role = c.role;
        const getAttr = (name) => typeof child.getAttribute === 'function' ? child.getAttribute(name) : null;
        const inputType = getAttr('type') || undefined;
        const childId = child.id || undefined;

        const label = getCleanLabel(child);
        const metadata = getStorefrontMetadata(child);
        const state = getElementState(child, tag, inputType);
        const classHint = typeof child.className === 'string' && child.className.trim() ? child.className.trim().slice(0, 50) : undefined;

        let stableSelector = undefined;
        try {
          const st = scopeStats.get(c.scope);
          if (childId && st && st.ids.get(childId) === 1) {
            const byId = '#' + escCss(childId);
            if (byId.length <= 200) stableSelector = byId;
          }
          if (!stableSelector && st) {
            for (let h = 0; h < HINT_ATTRS.length; h++) {
              const attrName = HINT_ATTRS[h];
              const val = getAttr(attrName);
              if (val && val.length < 120) {
                const ak = tag + '\\0' + attrName + '\\0' + val;
                if (st.attrs.get(ak) === 1) {
                  const sel = tag + '[' + attrName + '="' + val.replace(/["\\\\]/g, '\\\\$&') + '"]';
                  if (sel.length <= 200) {
                    stableSelector = sel;
                    break;
                  }
                }
              }
            }
          }
        } catch {}

        const desc = {
          path: c.stepPath,
          fingerprint: {
            tag,
            role: role || undefined,
            id: childId,
            name: getAttr('name') || undefined,
            type: inputType,
            classHint,
            selector: stableSelector
          },
          rect: c.globalRect,
          label,
          role: role || (c.isChildContentEditable ? 'textbox' : tag),
          type: inputType,
          id: childId,
          metadata
        };
        if (state) desc.state = state;
        descriptors.push(desc);
      }

      let finalDescriptors = descriptors;
      let payloadJson = JSON.stringify(finalDescriptors);
      while (finalDescriptors.length > 20 && payloadJson.length > 120000) {
        finalDescriptors = finalDescriptors.slice(0, Math.floor(finalDescriptors.length * 0.8));
        payloadJson = JSON.stringify(finalDescriptors);
      }

      if (cacheState && cacheState.observerActive && CACHE_TTL_MS > 0) {
        cacheState.entry = {
          key: cacheKey,
          ts: nowMs,
          mutRev: cacheState.mutRev,
          opaqueFrames,
          descriptors: finalDescriptors
        };
      }

      return {
        ok: true,
        nonce: expectedNonce,
        documentUrl: window.location.href,
        opaqueFrames,
        descriptors: finalDescriptors
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: 'COLLECTION_ERROR'
      };
    }
  })()`;
}
