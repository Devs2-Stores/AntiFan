/**
 * Pure idle-tab discard policy, configuration parsing, password-gate tracking,
 * and bounded DOM dirty-form probe scripts.
 *
 * Kept free of Electron and filesystem I/O so tab selection and safety checks
 * stay unit-testable without launching a browser window.
 */
import { hibernationIdleMsForUrl } from './tab-hibernation';

// AntiFan keeps one Chromium view per open project tab; the owner asked for two minutes out
// of sight, where the memory is worth more than the 1-3s reload. The hidden project window's
// active tab uses the same clock from the moment the window went away.
export const DEFAULT_IDLE_DISCARD_MINUTES = 2;
export const DEFAULT_IDLE_DISCARD_MS = DEFAULT_IDLE_DISCARD_MINUTES * 60 * 1000;
export const MIN_IDLE_DISCARD_MINUTES = 1;
export const MAX_IDLE_DISCARD_MINUTES = 24 * 60;
export const DEFAULT_PASSWORD_GATE_GRACE_MS = 15 * 60 * 1000;

export const IDLE_DISCARD_ENV_KEY = 'ANTIFAN_IDLE_TAB_DISCARD_MINUTES';
export const IDLE_DISCARD_SETTING_KEY = 'idleTabDiscardMinutes';
export const LIVE_AGENT_IDLE_DISCARD_ENV_KEY = 'ANTIFAN_IDLE_DISCARD_LIVE_AGENT_MINUTES';
export const DEFAULT_LIVE_AGENT_IDLE_DISCARD_MINUTES = 0;

export interface IdleTabDiscardConfig {
  enabled: boolean;
  minutes: number;
  idleMs: number;
}

export interface IdleTabDiscardCandidate {
  id: string;
  url?: string;
  alreadyDiscarded?: boolean;
  isVisible?: boolean;
  isPersonalOwnerActive?: boolean;
  isPinned?: boolean;
  isLoading?: boolean;
  isPopup?: boolean;
  isPlayingMedia?: boolean;
  hasActiveRequest?: boolean;
  hasDirtyForm?: boolean;
  isAgentLocked?: boolean;
  isOwnerDead?: boolean;
  isLiveAgentOwned?: boolean;
  lastActiveAt?: number;
  lastAgentActivityAt?: number;
  passwordGateEnteredAt?: number;
}

export interface IdleTabDiscardContext {
  now?: number;
  idleMs?: number;
  liveAgentIdleMs?: number;
  enabled?: boolean;
  passwordGateGraceMs?: number;
}

export type IdleTabDiscardRefusal =
  | 'disabled'
  | 'already-discarded'
  | 'visible'
  | 'personal-owner-active'
  | 'pinned'
  | 'loading'
  | 'oauth-popup'
  | 'playing-media'
  | 'active-request'
  | 'agent-locked'
  | 'dirty-form'
  | 'recent-password-gate'
  | 'not-idle';

export type IdleTabDiscardDecision =
  | { discard: true; idleForMs: number }
  | { discard: false; reason: 'not-idle'; idleForMs: number; effectiveIdleMs: number }
  | { discard: false; reason: Exclude<IdleTabDiscardRefusal, 'not-idle'> };

const DISABLED_STRING_TOKENS = new Set(['0', 'off', 'false', 'disabled']);
const PASSWORD_GATE_PATH_RE = /(?:^|\/)password(?:\/|$)/i;

function clampMinutes(value: number): number {
  return Math.min(MAX_IDLE_DISCARD_MINUTES, Math.max(MIN_IDLE_DISCARD_MINUTES, value));
}

function positiveFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Parse an idle-discard duration in minutes. Returns `0` for explicit disable
 * values (`0`, `'0'`, `'off'`, `'false'`, `'disabled'`), a clamped number in
 * `[1, 1440]` for positive finite numbers, or `undefined` when invalid.
 */
export function parseIdleTabDiscardMinutes(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return undefined;
    if (raw === 0) return 0;
    return clampMinutes(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return undefined;
    if (DISABLED_STRING_TOKENS.has(trimmed)) return 0;
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric < 0) return undefined;
    if (numeric === 0) return 0;
    return clampMinutes(numeric);
  }
  return undefined;
}

/**
 * Resolve effective idle-discard configuration. Precedence:
 * env override -> persisted setting -> defaultMinutes (15).
 */
export function resolveIdleTabDiscardConfig(options?: {
  envValue?: unknown;
  settingMinutes?: unknown;
  defaultMinutes?: number;
}): IdleTabDiscardConfig {
  const fromEnv = parseIdleTabDiscardMinutes(options?.envValue);
  const fromSetting = parseIdleTabDiscardMinutes(options?.settingMinutes);
  const fromDefault = parseIdleTabDiscardMinutes(options?.defaultMinutes);
  const minutes = fromEnv ?? fromSetting ?? fromDefault ?? DEFAULT_IDLE_DISCARD_MINUTES;
  if (minutes === 0) {
    return { enabled: false, minutes: 0, idleMs: 0 };
  }
  return {
    enabled: true,
    minutes,
    idleMs: Math.round(minutes * 60 * 1000),
  };
}

/**
 * Resolve optional idle threshold for tabs owned by live agents in unfocused windows.
 * Disabled (`0`) by default unless explicitly opted in.
 */
export function resolveLiveAgentIdleDiscardMs(envValue?: unknown): number {
  const parsed = parseIdleTabDiscardMinutes(envValue);
  if (parsed === undefined || parsed === 0) return 0;
  return Math.round(parsed * 60 * 1000);
}

function parseHttpUrl(raw: string | undefined): URL | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** True when `url` is an HTTP(S) storefront password-gate path (`/password`). */
export function isPasswordGateUrl(url: string | undefined): boolean {
  const parsed = parseHttpUrl(url);
  if (!parsed) return false;
  return PASSWORD_GATE_PATH_RE.test(parsed.pathname);
}

/** True when both URLs are HTTP(S) and share the exact same origin. */
export function sameUrlOrigin(a: string | undefined, b: string | undefined): boolean {
  const parsedA = parseHttpUrl(a);
  const parsedB = parseHttpUrl(b);
  if (!parsedA || !parsedB) return false;
  return parsedA.origin === parsedB.origin;
}

/**
 * True when navigation transitioned out of a `/password` gate onto a non-gate
 * page on the same origin (indicating the user/agent just unlocked the gate).
 */
export function didExitPasswordGate(previousUrl: string | undefined, nextUrl: string | undefined): boolean {
  return isPasswordGateUrl(previousUrl) && !isPasswordGateUrl(nextUrl) && sameUrlOrigin(previousUrl, nextUrl);
}

/**
 * Decide whether a single candidate tab may be discarded at `ctx.now`.
 */
export function evaluateIdleTabDiscard(
  tab: IdleTabDiscardCandidate,
  ctx: IdleTabDiscardContext = {}
): IdleTabDiscardDecision {
  if (ctx.enabled === false || ctx.idleMs === 0) {
    return { discard: false, reason: 'disabled' };
  }
  if (tab.alreadyDiscarded === true) {
    return { discard: false, reason: 'already-discarded' };
  }
  if (tab.isVisible === true) {
    return { discard: false, reason: 'visible' };
  }
  if (tab.isPersonalOwnerActive === true) {
    return { discard: false, reason: 'personal-owner-active' };
  }
  if (tab.isPinned === true) {
    return { discard: false, reason: 'pinned' };
  }
  if (tab.isLoading === true) {
    return { discard: false, reason: 'loading' };
  }
  if (tab.isPopup === true) {
    return { discard: false, reason: 'oauth-popup' };
  }
  if (tab.isPlayingMedia === true) {
    return { discard: false, reason: 'playing-media' };
  }
  if (tab.hasActiveRequest === true) {
    return { discard: false, reason: 'active-request' };
  }
  const liveAgentIdleMs =
    typeof ctx.liveAgentIdleMs === 'number' && Number.isFinite(ctx.liveAgentIdleMs) && ctx.liveAgentIdleMs > 0
      ? ctx.liveAgentIdleMs
      : 0;
  const deferAgentLockForIdleCheck =
    tab.isAgentLocked === true && tab.isLiveAgentOwned === true && tab.isOwnerDead !== true && liveAgentIdleMs > 0;
  if (tab.isAgentLocked === true && !deferAgentLockForIdleCheck) {
    return { discard: false, reason: 'agent-locked' };
  }
  if (tab.hasDirtyForm === true) {
    return { discard: false, reason: 'dirty-form' };
  }

  const now = typeof ctx.now === 'number' && Number.isFinite(ctx.now) ? ctx.now : Date.now();
  const gateAt = positiveFinite(tab.passwordGateEnteredAt);
  const graceMs = typeof ctx.passwordGateGraceMs === 'number' && Number.isFinite(ctx.passwordGateGraceMs) && ctx.passwordGateGraceMs >= 0
    ? ctx.passwordGateGraceMs
    : DEFAULT_PASSWORD_GATE_GRACE_MS;
  if (gateAt > 0 && now - gateAt < graceMs) {
    return { discard: false, reason: 'recent-password-gate' };
  }

  const baseIdleMs = typeof ctx.idleMs === 'number' && Number.isFinite(ctx.idleMs) && ctx.idleMs > 0
    ? ctx.idleMs
    : DEFAULT_IDLE_DISCARD_MS;
  const effectiveIdleMs = hibernationIdleMsForUrl(tab.url, baseIdleMs);
  const lastUsedAt = Math.max(positiveFinite(tab.lastActiveAt), positiveFinite(tab.lastAgentActivityAt));
  const idleForMs = Math.max(0, now - lastUsedAt);
  if (tab.isOwnerDead === true) {
    return { discard: true, idleForMs };
  }
  const requiredIdleMs = deferAgentLockForIdleCheck ? Math.max(effectiveIdleMs, liveAgentIdleMs) : effectiveIdleMs;
  if (idleForMs < requiredIdleMs) {
    return { discard: false, reason: 'not-idle', idleForMs, effectiveIdleMs: requiredIdleMs };
  }

  return { discard: true, idleForMs };
}

/**
 * Select eligible tabs to discard, ordered from longest-idle to shortest-idle
 * while preserving original order on ties.
 */
export function selectIdleTabsToDiscard(
  candidates: readonly IdleTabDiscardCandidate[],
  ctx: IdleTabDiscardContext = {}
): string[] {
  const eligible: Array<{ id: string; idleForMs: number; index: number }> = [];
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const decision = evaluateIdleTabDiscard(candidate, ctx);
    if (decision.discard) {
      eligible.push({ id: candidate.id, idleForMs: decision.idleForMs, index: i });
    }
  }
  eligible.sort((a, b) => {
    if (b.idleForMs !== a.idleForMs) return b.idleForMs - a.idleForMs;
    return a.index - b.index;
  });
  return eligible.map((entry) => entry.id);
}

const DIRTY_FORM_CHECK_BODY = `(() => {
  const checkDoc = (doc, maxControls) => {
    try {
      if (!doc || typeof doc.querySelectorAll !== 'function') return false;
      const active = doc.activeElement;
      const ceAttr = active && typeof active.getAttribute === 'function' && active.hasAttribute('contenteditable')
        ? String(active.getAttribute('contenteditable') || '').toLowerCase()
        : null;
      const isEditable = Boolean(
        active && (
          active.isContentEditable === true ||
          ceAttr === '' ||
          ceAttr === 'true' ||
          ceAttr === 'plaintext-only'
        )
      );
      if (isEditable) {
        const text = String(active.textContent || '').trim();
        if (text.length > 0) return true;
      }
      const controls = doc.querySelectorAll('input, textarea, select');
      const limit = Math.min(controls.length, maxControls);
      for (let i = 0; i < limit; i++) {
        const el = controls[i];
        if (!el || el.disabled || el.readOnly) continue;
        const tag = String(el.tagName || '').toLowerCase();
        if (tag === 'textarea') {
          if (String(el.value || '') !== String(el.defaultValue || '')) return true;
          continue;
        }
        if (tag === 'select') {
          const opts = el.options;
          if (opts) {
            for (let j = 0; j < opts.length; j++) {
              const opt = opts[j];
              if (opt && Boolean(opt.selected) !== Boolean(opt.defaultSelected)) return true;
            }
          }
          continue;
        }
        if (tag === 'input') {
          const type = String(el.type || 'text').toLowerCase();
          if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'reset' || type === 'image') {
            continue;
          }
          if (type === 'checkbox' || type === 'radio') {
            if (Boolean(el.checked) !== Boolean(el.defaultChecked)) return true;
          } else if (type === 'file') {
            if (el.files && el.files.length > 0) return true;
          } else if (String(el.value || '') !== String(el.defaultValue || '')) {
            return true;
          }
        }
      }
      const media = doc.querySelectorAll('video, audio');
      const mediaLimit = Math.min(media.length, 64);
      for (let i = 0; i < mediaLimit; i++) {
        const el = media[i];
        if (!el) continue;
        if (el.paused === false && el.ended !== true && (el.readyState || 0) >= 2) return true;
      }
      const progresses = doc.querySelectorAll('progress, [role="progressbar"]');
      const progressLimit = Math.min(progresses.length, 64);
      for (let i = 0; i < progressLimit; i++) {
        const el = progresses[i];
        if (!el || el.offsetParent === null) continue;
        const tag = String(el.tagName || '').toLowerCase();
        if (tag === 'progress') {
          const val = Number(el.value);
          const max = Number(el.max);
          if (!el.hasAttribute('value') || !Number.isFinite(val) || (Number.isFinite(max) && max > 0 && val > 0 && val < max)) {
            return true;
          }
        } else {
          const rawNow = el.getAttribute('aria-valuenow');
          if (rawNow === null) return true;
          const nowVal = Number(rawNow);
          const minVal = Number(el.getAttribute('aria-valuemin') || 0);
          const maxVal = Number(el.getAttribute('aria-valuemax') || 100);
          if (Number.isFinite(nowVal) && (!Number.isFinite(maxVal) || (nowVal > (Number.isFinite(minVal) ? minVal : 0) && nowVal < maxVal))) {
            return true;
          }
        }
      }
    } catch {}
    return false;
  };
  if (checkDoc(document, 500)) return true;
  try {
    const frames = document.querySelectorAll('iframe');
    const frameLimit = Math.min(frames.length, 8);
    for (let i = 0; i < frameLimit; i++) {
      try {
        const frameDoc = frames[i] && frames[i].contentDocument;
        if (frameDoc && checkDoc(frameDoc, 200)) return true;
      } catch {}
    }
  } catch {}
  return false;
})()`;

/** Bounded, side-effect-free page script detecting unsaved user form edits. */
export const DIRTY_FORM_PROBE_SCRIPT = DIRTY_FORM_CHECK_BODY;

/**
 * Single-roundtrip snapshot script capturing scroll position and dirty-form state.
 * Includes `scrollX` so legacy executeJavaScript test doubles match directly.
 */
export const DISCARD_SNAPSHOT_SCRIPT = `(() => ({ x: window.scrollX || 0, y: window.scrollY || 0, dirtyForm: ${DIRTY_FORM_CHECK_BODY} }))()`;
