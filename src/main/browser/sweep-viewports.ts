export interface SweepViewport {
  w: number;
  h: number;
}

export interface SweepBreakpoint {
  id: string;
  name: string;
  width: number;
  height: number;
  mobile: boolean;
  deviceScaleFactor?: number;
}

export const SWEEP_VIEWPORT_MAX_ENTRIES = 5;
export const SWEEP_VIEWPORT_MIN_PX = 200;
export const SWEEP_VIEWPORT_MAX_PX = 3000;

/** Standard widths with the heights the host sweep has always used; the single source for every QA width list. */
export const DEFAULT_SWEEP_BREAKPOINTS: readonly SweepBreakpoint[] = [
  { id: 'mobile-small', name: 'Mobile Small (320px)', width: 320, height: 568, deviceScaleFactor: 2, mobile: true },
  { id: 'mobile-standard', name: 'Mobile Standard (375px)', width: 375, height: 667, deviceScaleFactor: 2, mobile: true },
  { id: 'tablet-portrait', name: 'Tablet Portrait (768px)', width: 768, height: 1024, deviceScaleFactor: 2, mobile: false },
  { id: 'tablet-landscape', name: 'Tablet Landscape (1024px)', width: 1024, height: 768, deviceScaleFactor: 2, mobile: false },
  { id: 'desktop-laptop', name: 'Desktop Laptop (1440px)', width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
  { id: 'desktop-fhd', name: 'Desktop Full HD (1920px)', width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
  { id: 'desktop-qhd', name: 'Desktop QHD (2560px)', width: 2560, height: 1440, deviceScaleFactor: 1, mobile: false },
];

/**
 * Desktop widths where a header's menu, search and cart controls first run out of room (700-1300px):
 * the standard list jumps from 768 to 1024 to 1440 and misses a header that only breaks between them.
 * A dense-header sweep passes this list as `customBreakpoints`; the default sweep never includes it.
 */
export const HEADER_DENSE_BREAKPOINTS: readonly SweepBreakpoint[] = [700, 900, 1100, 1200, 1300].map((width) => ({
  id: `header-dense-${width}`,
  name: `Header Dense (${width}px)`,
  width,
  height: 900,
  deviceScaleFactor: 1,
  mobile: false,
}));

/**
 * Representative probe subset of {@link HEADER_DENSE_BREAKPOINTS} used by default under
 * build-strict when standard widths showed no header risk, covering the 900px and 1200px
 * header compression points while keeping the full 5-width sweep for explicit or risky cases.
 */
export const HEADER_DENSE_PROBE_BREAKPOINTS: readonly SweepBreakpoint[] = HEADER_DENSE_BREAKPOINTS.filter(
  (b) => b.width === 900 || b.width === 1200
);

/**
 * Picks which dense header-band widths to sweep. Explicit caller choice (`denseRequested`)
 * always wins; otherwise build-strict runs all five widths when standard widths signal header
 * risk and the two representative probe widths when the page looks clean.
 */
export function selectHeaderDenseBreakpoints(options: {
  denseRequested?: boolean;
  strict?: boolean;
  hasHeaderRisk?: boolean;
}): readonly SweepBreakpoint[] {
  if (options.denseRequested === false) return [];
  if (options.denseRequested === true) return HEADER_DENSE_BREAKPOINTS;
  if (options.strict === true) {
    return options.hasHeaderRisk === true ? HEADER_DENSE_BREAKPOINTS : HEADER_DENSE_PROBE_BREAKPOINTS;
  }
  return [];
}

/**
 * Short viewports where fixed headers, sticky bars and cookie banners eat most of the screen:
 * a landscape phone, a small laptop, and a phone with the keyboard open. A caller adds them
 * through `viewports`; no sweep includes them unasked.
 */
export const SHORT_HEIGHT_VIEWPORTS: readonly SweepViewport[] = [
  { w: 667, h: 375 },
  { w: 1366, h: 600 },
  { w: 375, h: 350 },
];

/** Validate a caller's `viewports` list and turn it into sweep breakpoints. Throws a plain Error naming the bad entry. */
export function viewportsToBreakpoints(viewports: unknown): SweepBreakpoint[] {
  if (!Array.isArray(viewports) || viewports.length === 0) {
    throw new Error('viewports must be a non-empty array of { w, h }');
  }
  if (viewports.length > SWEEP_VIEWPORT_MAX_ENTRIES) {
    throw new Error(`viewports cannot exceed ${SWEEP_VIEWPORT_MAX_ENTRIES} entries`);
  }
  const seen = new Set<string>();
  return viewports.map((entry, index) => {
    const v = entry as { w?: unknown; h?: unknown } | null;
    const w = v && typeof v === 'object' ? v.w : undefined;
    const h = v && typeof v === 'object' ? v.h : undefined;
    const inRange = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= SWEEP_VIEWPORT_MIN_PX && n <= SWEEP_VIEWPORT_MAX_PX;
    if (!inRange(w) || !inRange(h)) {
      throw new Error(`viewports[${index}] must be { w, h } with both between ${SWEEP_VIEWPORT_MIN_PX} and ${SWEEP_VIEWPORT_MAX_PX}`);
    }
    const width = Math.round(w);
    const height = Math.round(h);
    const key = `${width}x${height}`;
    if (seen.has(key)) throw new Error(`viewports[${index}] repeats ${key}`);
    seen.add(key);
    const mobile = width < 768;
    return {
      id: `vp-${key}`,
      name: `Viewport ${width}x${height}`,
      width,
      height,
      mobile,
      deviceScaleFactor: mobile ? 2 : 1,
    };
  });
}

/**
 * Breakpoints one sweep measures: the base list (the standard list unless the caller named its own)
 * followed by the caller's extra `viewports`. An extra that repeats a base width+height is dropped.
 */
export function resolveSweepBreakpoints(base: readonly SweepBreakpoint[] | undefined, viewports: unknown): SweepBreakpoint[] {
  const list: SweepBreakpoint[] = (base && base.length > 0 ? base : DEFAULT_SWEEP_BREAKPOINTS).map((b) => ({ ...b }));
  if (viewports === undefined || viewports === null) return list;
  const have = new Set(list.map((b) => `${b.width}x${b.height}`));
  for (const extra of viewportsToBreakpoints(viewports)) {
    if (!have.has(`${extra.width}x${extra.height}`)) list.push(extra);
  }
  return list;
}
