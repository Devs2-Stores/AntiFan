import { timingSafeEqual } from 'node:crypto';

/**
 * Wire protocol of the live tab mirror: what the viewer page may send, and how each
 * message becomes a CDP Input command on the mirrored tab. Pure functions only, so the
 * mapping is testable without Electron.
 *
 * Pointer coordinates travel normalized (0..1 of the frame the viewer shows) and are
 * mapped back onto the frame's CSS viewport here, so the viewer never needs to know the
 * tab's real size.
 */

export type MirrorMouseButton = 'none' | 'left' | 'middle' | 'right';

export type MirrorClientMessage =
  | { t: 'viewport'; w: number; h: number; dpr: number }
  | { t: 'host'; key: string }
  | { t: 'tab'; id: string }
  | { t: 'close'; id: string }
  | { t: 'newtab'; url: string }
  | { t: 'nav'; url: string }
  | { t: 'back' }
  | { t: 'fwd' }
  | { t: 'reload' }
  | { t: 'show' }
  | { t: 'm'; e: 'move' | 'down' | 'up'; x: number; y: number; b: MirrorMouseButton; c: number; mod: number; bs: number }
  | { t: 'w'; x: number; y: number; dx: number; dy: number; mod: number }
  | { t: 'k'; e: 'down' | 'up'; key: string; code: string; kc: number; mod: number; loc: number; rep: boolean }
  | { t: 'text'; s: string };

/** CDP modifier bits: Alt=1, Ctrl=2, Meta=4, Shift=8. */
export const MOD_ALT = 1;
export const MOD_CTRL = 2;
export const MOD_META = 4;
export const MOD_SHIFT = 8;

const MAX_ID = 200;
const MAX_URL = 8192;
const MAX_TEXT = 4096;
const MAX_KEY = 64;
const MAX_VIEWPORT = 8192;
const MAX_WHEEL_DELTA = 10_000;

function str(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function int(value: unknown, min: number, max: number, fallback: number): number {
  const n = finite(value);
  return n === null ? fallback : clamp(Math.trunc(n), min, max);
}

const BUTTONS: Record<string, true> = { none: true, left: true, middle: true, right: true };
const MOUSE_EVENTS: Record<string, true> = { move: true, down: true, up: true };

/** Parse one viewer message; anything malformed is dropped (null), never half-applied. */
export function parseClientMessage(raw: string): MirrorClientMessage | null {
  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  switch (m.t) {
    case 'viewport': {
      const w = finite(m.w);
      const h = finite(m.h);
      const dpr = finite(m.dpr);
      if (w === null || h === null || w < 1 || h < 1) return null;
      return {
        t: 'viewport',
        w: clamp(Math.round(w), 1, MAX_VIEWPORT),
        h: clamp(Math.round(h), 1, MAX_VIEWPORT),
        dpr: dpr === null ? 1 : clamp(dpr, 0.5, 4),
      };
    }
    case 'host': {
      const key = str(m.key, MAX_ID);
      return key ? { t: 'host', key } : null;
    }
    case 'tab':
    case 'close': {
      const id = str(m.id, MAX_ID);
      return id ? { t: m.t, id } : null;
    }
    case 'newtab': {
      const url = m.url === undefined || m.url === '' ? 'about:blank' : str(m.url, MAX_URL);
      return url ? { t: 'newtab', url } : null;
    }
    case 'nav': {
      const url = str(typeof m.url === 'string' ? m.url.trim() : m.url, MAX_URL);
      return url ? { t: 'nav', url } : null;
    }
    case 'back':
    case 'fwd':
    case 'reload':
    case 'show':
      return { t: m.t };
    case 'm': {
      const x = finite(m.x);
      const y = finite(m.y);
      if (x === null || y === null || typeof m.e !== 'string' || MOUSE_EVENTS[m.e] !== true) return null;
      const b = typeof m.b === 'string' && BUTTONS[m.b] === true ? (m.b as MirrorMouseButton) : 'none';
      return {
        t: 'm',
        e: m.e as 'move' | 'down' | 'up',
        x: clamp(x, 0, 1),
        y: clamp(y, 0, 1),
        b,
        c: int(m.c, 0, 3, 1),
        mod: int(m.mod, 0, 15, 0),
        bs: int(m.bs, 0, 31, 0),
      };
    }
    case 'w': {
      const x = finite(m.x);
      const y = finite(m.y);
      const dx = finite(m.dx);
      const dy = finite(m.dy);
      if (x === null || y === null || dx === null || dy === null) return null;
      return {
        t: 'w',
        x: clamp(x, 0, 1),
        y: clamp(y, 0, 1),
        dx: clamp(dx, -MAX_WHEEL_DELTA, MAX_WHEEL_DELTA),
        dy: clamp(dy, -MAX_WHEEL_DELTA, MAX_WHEEL_DELTA),
        mod: int(m.mod, 0, 15, 0),
      };
    }
    case 'k': {
      const key = str(m.key, MAX_KEY);
      if (!key || (m.e !== 'down' && m.e !== 'up')) return null;
      return {
        t: 'k',
        e: m.e,
        key,
        code: typeof m.code === 'string' && m.code.length <= MAX_KEY ? m.code : '',
        kc: int(m.kc, 0, 255, 0),
        mod: int(m.mod, 0, 15, 0),
        loc: int(m.loc, 0, 3, 0),
        rep: m.rep === true,
      };
    }
    case 'text': {
      const s = str(m.s, MAX_TEXT);
      return s ? { t: 'text', s } : null;
    }
    default:
      return null;
  }
}

/** Size of the last frame, in the tab's CSS viewport pixels (screencast metadata). */
export interface FrameSize {
  w: number;
  h: number;
}

const MOUSE_TYPES = { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased' } as const;

/**
 * `Input.dispatchMouseEvent` params. `inputScale` is the tab's emulation input scale
 * (1 unless a device preset rescales it), applied the same way agent clicks apply it.
 */
export function mouseEventParams(
  msg: Extract<MirrorClientMessage, { t: 'm' }>,
  frame: FrameSize,
  inputScale = 1
): Record<string, unknown> {
  const scale = inputScale > 0 ? inputScale : 1;
  return {
    type: MOUSE_TYPES[msg.e],
    x: msg.x * frame.w * scale,
    y: msg.y * frame.h * scale,
    button: msg.e === 'move' ? (msg.bs & 1 ? 'left' : msg.bs & 2 ? 'right' : msg.bs & 4 ? 'middle' : 'none') : msg.b,
    buttons: msg.bs,
    clickCount: msg.e === 'move' ? 0 : Math.max(1, msg.c),
    modifiers: msg.mod,
  };
}

export function wheelEventParams(
  msg: Extract<MirrorClientMessage, { t: 'w' }>,
  frame: FrameSize,
  inputScale = 1
): Record<string, unknown> {
  const scale = inputScale > 0 ? inputScale : 1;
  return {
    type: 'mouseWheel',
    x: msg.x * frame.w * scale,
    y: msg.y * frame.h * scale,
    deltaX: msg.dx,
    deltaY: msg.dy,
    modifiers: msg.mod,
  };
}

/**
 * Text a key produces, Puppeteer-style: Enter is "\r", a single printable character is
 * itself, and a chord with Ctrl/Alt/Meta produces none (it is a shortcut, not typing).
 * AltGr arrives as Ctrl+Alt on Windows and does type, so that pair keeps its character.
 */
export function keyText(key: string, modifiers: number): string {
  if (key === 'Enter') return '\r';
  if ([...key].length !== 1) return '';
  const chord = modifiers & (MOD_CTRL | MOD_ALT | MOD_META);
  const altGr = (modifiers & (MOD_CTRL | MOD_ALT)) === (MOD_CTRL | MOD_ALT) && !(modifiers & MOD_META);
  return chord && !altGr ? '' : key;
}

/** `Input.dispatchKeyEvent` params: keyDown with text types; rawKeyDown only presses. */
export function keyEventParams(msg: Extract<MirrorClientMessage, { t: 'k' }>): Record<string, unknown> {
  const text = msg.e === 'down' ? keyText(msg.key, msg.mod) : '';
  const params: Record<string, unknown> = {
    type: msg.e === 'up' ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown',
    modifiers: msg.mod,
    key: msg.key,
    code: msg.code,
    windowsVirtualKeyCode: msg.kc,
    location: msg.loc,
    autoRepeat: msg.rep,
  };
  if (text) {
    params.text = text;
    params.unmodifiedText = text;
  }
  return params;
}

/** Host header guard against DNS rebinding: only loopback names on our own port. */
export function isAllowedHostHeader(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`;
}

/** Origin guard for the WebSocket: the viewer page itself, served from our own port. */
export function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) return false;
  const o = origin.toLowerCase();
  return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}` || o === `http://[::1]:${port}`;
}

export function tokensEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

/** URL typed into the viewer's address bar: a bare host or search becomes a navigable URL. */
export function normalizeTypedUrl(input: string): string {
  const s = input.trim();
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s)) return s;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(s)) return `http://${s}`;
  if (!/\s/.test(s) && /^[^/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(s)) return `https://${s}`;
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}
