/**
 * AntiFan Browser Desktop — Visual Quality Scanner
 *
 * Deterministic, in-page measurements for defects the layout-integrity engine does not grade:
 *  - contrast-low:            text whose WCAG 2.x contrast against its effective background is
 *                             under AA (4.5:1, or 3:1 for large text). Text painted over images,
 *                             video, canvas or gradients is counted as indeterminate, never as a
 *                             violation, because its real backdrop is not a single colour.
 *  - contrast-low-hover:      the same grade in the :hover state, from the colour / background the
 *                             stylesheets declare under :hover (no real pointer is moved).
 *  - tap-target-tiny:         on mobile widths (<= 767px), controls whose hit area (pseudo-element
 *                             included) is under the QA minimum (24px by default). Inline
 *                             links inside running text are exempt.
 *  - control-label-inset/gap/clipped: rendered label fragments vs painted edges, same-row
 *                             neighbours and actual clipping ancestors. Not a WCAG padding rule.
 *  - stale-upcoming-date:     a single unambiguous past date advertised as an upcoming event.
 *  - redundant-divider, link-underline-overrun, heading-double-rule: competing horizontal
 *                             cues at a single boundary. Design review, not a conformance test.
 *  - floating-widget-overlap: small fixed-position widgets (chat bubbles, bells, back-to-top)
 *                             that paint over in-flow text or controls at the top of the page or
 *                             at the end of the page, the two rest positions a visitor lands on.
 *  - invisible-click-blocker: the same geometry, but the fixed layer paints nothing where it
 *                             sits on top (transparent wrapper box): the content looks clickable
 *                             yet the click lands on the invisible layer.
 *  - font-below-min:          rendered text under thresholds.minTextPx.
 *  - control-height-band:     same-role siblings in one parent with different heights.
 *  - wrapped-label:           a button/tab label that breaks onto more than one line.
 *  - icon-stroke-mismatch:    outline icons whose rendered stroke differs from the page's modal
 *                             stroke width.
 *  - overlay-fit:             an open fixed dialog/popup panel that extends past the viewport.
 *  - title-scale:             at <= 768px, h1-h4 outside thresholds.titleScale for their level; without
 *                             that range, same-level headings of different sections differing by more
 *                             than 2px.
 *  - input-height-band:       inputs/selects of one form differing in height by more than
 *                             thresholds.inputHeightBandPx (default 4).
 * The registry rules above read ONLY from `options.thresholds`; without it they are not run and are
 * reported in stats.unmeasuredRules. A control whose ::before/::after pseudo-element enlarges its
 * hit area is graded on that hit area (WCAG 2.5.8 spacing exception).
 *
 * Visually hidden text (sr-only clip patterns) and boxes parked off-canvas (closed drawers,
 * skip links above the document) are not graded: no visitor sees or taps them.
 *
 * Every rule reports `warning`. Whether a warning may fail a run is a policy decision owned by
 * the QA workflow profile, not by this scanner. The scan scrolls to measure the page end and
 * restores the original scroll position before returning.
 */

import { PLATFORM_PREVIEW_CHROME } from '../platform-preview-chrome';

export const VISUAL_QUALITY_RULE_IDS = [
  'contrast-low',
  'contrast-low-hover',
  'tap-target-tiny',
  'control-label-inset',
  'control-label-gap',
  'control-label-clipped',
  'stale-upcoming-date',
  'redundant-divider',
  'link-underline-overrun',
  'heading-double-rule',
  'floating-widget-overlap',
  'invisible-click-blocker',
  'font-below-min',
  'control-height-band',
  'wrapped-label',
  'squeezed-text',
  'icon-stroke-mismatch',
  'overlay-fit',
  'title-scale',
  'input-height-band',
  'vi-line-height-tight',
  'focus-outline-forbidden',
  'vi-font-fallback',
  'heading-scale-weak',
  'text-heavy-image-starved',
  'motion-lifeless-page',
  'transition-all-unsafe',
  'autoplay-no-pause',
  'mini-webgl-box',
  'currency-format-conflict',
  'mono-vi-label',
  'eyebrow-chip-repeat',
  'gradient-clipped-text',
  'grayscale-photo',
  'over-boxified',
  'sticky-anchor-occlusion',
  'blank-band',
  'input-ios-zoom',
  'mobile-card-float-icon',
  'placeholder-demo-data',
  'input-row-misaligned',
  'untranslated-form-error',
  'broken-interpolated-copy',
  'select-arrow-collision',
] as const;

export type VisualQualityRuleId = (typeof VISUAL_QUALITY_RULE_IDS)[number];

export interface VisualQualityThresholds {
  minTextPx: number;
  minTapHitPx: number;
  /** Allowed rendered font-size range [min, max] in px per heading level at <= 768px. */
  titleScale?: Record<'h1' | 'h2' | 'h3' | 'h4', [number, number]>;
  /** Largest allowed height difference in px between the inputs of one form (default 4). */
  inputHeightBandPx?: number;
}

export interface VisualQualityFinding {
  ruleId: VisualQualityRuleId;
  severity: 'warning';
  selector: string;
  details: string;
  rect?: { x: number; y: number; w: number; h: number };
  measured?: Record<string, unknown>;
  /** Elements collapsed into this finding because they share selector and measurements. */
  occurrences?: number;
}

export interface VisualQualityStats {
  textElementsChecked: number;
  contrastIndeterminate: number;
  controlsChecked: number;
  labelsChecked?: number;
  labelPairsChecked?: number;
  dividerPairsChecked?: number;
  floatingWidgets: number;
  scrollPositions: number;
  durationMs: number;
  truncated: boolean;
  truncatedReasons: string[];
  /** Rule ids evaluated in this scan. */
  measuredRules: string[];
  /** Rule ids that were not evaluated (missing thresholds, desktop width, skipped pass). */
  unmeasuredRules: string[];
  /** Timer-driven popups (toasts, pop-sale cards) that were hidden when the scan started. */
  timedWidgets?: { latent: number; appeared: number; waitedMs: number; selectors: string[] };
  /** Page-level content/visual/motion vitality telemetry (Owner #63 anti-text-wall metrics). */
  layoutVitality?: {
    sectionCount: number;
    textOnlySectionCount: number;
    maxTextOnlyRun: number;
    visualMediaCount: number;
    mediaAreaRatio: number;
    wordCount: number;
    transitionAllCount: number;
    revealOrKeyframeCount: number;
  };
}

export interface VisualQualityScanResult {
  measured: boolean;
  /** Set when the touch-width rules were read from a responsive-sweep width because the tab itself is wider than 767px. */
  mobileSweepWidth?: number;
  /** Actual widths graded in the responsive pass, not inferred from the requested breakpoints. */
  sweepWidths?: number[];
  viewport: { width: number; height: number };
  mobile: boolean;
  findings: VisualQualityFinding[];
  stats: VisualQualityStats;
  error?: string;
}

export interface VisualQualityScanOptions {
  /** Force mobile tap-target rules on/off; defaults to viewport width <= 767px. */
  mobile?: boolean;
  /** Check floating widgets only where the page is scrolled now (keeps the scan scroll-free). */
  skipPageEnd?: boolean;
  /** Skip the floating-widget pass entirely (scoped callers that only read contrast/tap rules). */
  skipFloating?: boolean;
  /** Restrict contrast and tap-target checks to this subtree. */
  scopeSelector?: string;
  /** Registry thresholds; the rules that read them only run when this is supplied. */
  thresholds?: VisualQualityThresholds;
  /**
   * How long the floating pass waits for a hidden timer-driven popup (toast, pop-sale card) to
   * show before grading it; 0 disables. Pages without such a popup never wait.
   */
  timedWidgetWaitMs?: number;
}

export const VISUAL_QUALITY_DEFAULT_TIMED_WIDGET_WAIT_MS = 9000;

/** Eval deadline for a scan built with these options: the base budget plus the popup wait. */
export function visualQualityEvalTimeoutMs(options: VisualQualityScanOptions = {}): number {
  return 20_000 + timedWidgetWaitOf(options);
}

function timedWidgetWaitOf(options: VisualQualityScanOptions): number {
  if (options.skipFloating === true || options.skipPageEnd === true) return 0;
  const v = options.timedWidgetWaitMs;
  if (v === undefined) return VISUAL_QUALITY_DEFAULT_TIMED_WIDGET_WAIT_MS;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > VISUAL_QUALITY_DEFAULT_TIMED_WIDGET_WAIT_MS) {
    throw new Error(`visual-quality timedWidgetWaitMs must be 0..${VISUAL_QUALITY_DEFAULT_TIMED_WIDGET_WAIT_MS} ms, the eval budget leaves no room for more (got ${JSON.stringify(v)})`);
  }
  return Math.round(v);
}

export const VISUAL_QUALITY_LIMITS = Object.freeze({
  maxTextElements: 2500,
  maxControls: 1500,
  maxFindingsPerRule: 40,
  minContrastNormal: 4.5,
  minContrastLarge: 3,
  tapMinimumPx: 24,
  labelInsetPx: 4,
  labelGapPx: 4,
  labelClipTolerancePx: 1,
  maxLabelChars: 96,
  maxDividerGapPx: 64,
  maxHeadingRuleGapPx: 16,
  minUnderlineRatio: 2,
  mobileMaxWidth: 767,
  floatingMaxViewportShare: 0.15,
  floatingMaxWidthShare: 0.7,
  overlapMinPx: 4,
  iconMaxPx: 64,
  iconMinPx: 8,
  iconStrokeTolerancePx: 0.3,
  heightMismatchTolerancePx: 1,
  viewportFitTolerancePx: 1,
  /** squeezed-text: a short label is only ever a defect when its one-line width stays under this cap; beyond it wrapping is normal copy. */
  squeezedMaxNaturalPx: 240,
  squeezedMaxChars: 60,
  maxSqueezedCandidates: 1500,
  nativeSelectArrowPx: 16,
  selectArrowTolerancePx: 2,
});
const THRESHOLD_KEYS = ['minTextPx', 'minTapHitPx'] as const;

function normalizeThresholds(value: VisualQualityThresholds | undefined): VisualQualityThresholds | null {
  if (value === undefined) return null;
  const out = {} as Record<string, number>;
  for (const key of THRESHOLD_KEYS) {
    const v = (value as unknown as Record<string, unknown> | null)?.[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
      throw new Error('visual-quality thresholds.' + key + ' must be a positive number (got ' + JSON.stringify(v) + ')');
    }
    out[key] = v;
  }
  const optionalScale = (value as unknown as Record<string, unknown> | null)?.titleScale;
  if (optionalScale !== undefined) {
    const scale = optionalScale as Record<string, unknown> | null;
    const normalized: Record<string, [number, number]> = {};
    for (const level of ['h1', 'h2', 'h3', 'h4']) {
      const range = scale ? scale[level] : undefined;
      if (!Array.isArray(range) || range.length !== 2 || !range.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0) || (range[0] as number) > (range[1] as number)) {
        throw new Error('visual-quality thresholds.titleScale.' + level + ' must be [min, max] positive numbers (got ' + JSON.stringify(range) + ')');
      }
      normalized[level] = [range[0] as number, range[1] as number];
    }
    out.titleScale = normalized as unknown as number;
  }
  const band = (value as unknown as Record<string, unknown> | null)?.inputHeightBandPx;
  if (band !== undefined) {
    if (typeof band !== 'number' || !Number.isFinite(band) || band <= 0) {
      throw new Error('visual-quality thresholds.inputHeightBandPx must be a positive number (got ' + JSON.stringify(band) + ')');
    }
    out.inputHeightBandPx = band;
  }
  return out as unknown as VisualQualityThresholds;
}

export class VisualQualityScanner {
  public static getBrowserScanScript(options: VisualQualityScanOptions = {}): string {
    const opts = JSON.stringify({
      mobile: typeof options.mobile === 'boolean' ? options.mobile : null,
      skipPageEnd: options.skipPageEnd === true,
      skipFloating: options.skipFloating === true,
      scopeSelector: typeof options.scopeSelector === 'string' && options.scopeSelector.trim() ? options.scopeSelector.trim() : null,
      thresholds: normalizeThresholds(options.thresholds),
      timedWidgetWaitMs: timedWidgetWaitOf(options),
    });
    const limits = JSON.stringify(VISUAL_QUALITY_LIMITS);
    const allRules = JSON.stringify(VISUAL_QUALITY_RULE_IDS);
    return `(() => {
  const OPTS = ${opts};
  const L = ${limits};
  const ALL_RULES = ${allRules};
  const started = Date.now();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const mobile = OPTS.mobile === null ? vw <= L.mobileMaxWidth : OPTS.mobile;
  const findings = [];
  const counts = {};
  const truncatedReasons = [];
  const stats = { textElementsChecked: 0, contrastIndeterminate: 0, controlsChecked: 0, labelsChecked: 0, labelPairsChecked: 0, dividerPairsChecked: 0, floatingWidgets: 0, scrollPositions: 0 };
  const TH = OPTS.thresholds;
  const measuredRules = ['contrast-low'];
  function markMeasured(id) { if (!measuredRules.includes(id)) measuredRules.push(id); }
  if (TH) ['font-below-min', 'control-height-band', 'wrapped-label', 'icon-stroke-mismatch', 'overlay-fit', 'title-scale', 'input-height-band'].forEach(markMeasured);
  function rulesReport() {
    return { measuredRules: measuredRules.slice(), unmeasuredRules: ALL_RULES.filter((id) => !measuredRules.includes(id)) };
  }
  const PREVIEW_CHROME = ${JSON.stringify(`${PLATFORM_PREVIEW_CHROME}, [data-antifan-override]`)};

  function isPreviewChrome(el) {
    try { return !!(el && el.closest && el.closest(PREVIEW_CHROME)); } catch (e) { return false; }
  }
  function selectorOf(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.getAttribute('id')) return '#' + el.getAttribute('id');
    let sel = el.tagName.toLowerCase();
    if (typeof el.className === 'string' && el.className.trim()) {
      const cls = el.className.trim().split(/\\s+/).filter((c) => c && !c.includes(':')).slice(0, 2);
      if (cls.length) sel += '.' + cls.join('.');
    }
    return sel;
  }
  function rectOf(r) {
    return { x: Math.round(r.left), y: Math.round(r.top + window.scrollY), w: Math.round(r.width), h: Math.round(r.height) };
  }
  // Findings with the same rule, selector and measurement collapse into one row with a count,
  // so twenty identical wishlist buttons read as one defect instead of twenty.
  const merged = new Map();
  function push(f, mergeKey) {
    if (mergeKey && merged.has(mergeKey)) { merged.get(mergeKey).occurrences += 1; return; }
    counts[f.ruleId] = (counts[f.ruleId] || 0) + 1;
    if (counts[f.ruleId] > L.maxFindingsPerRule) {
      const reason = f.ruleId + ' capped at ' + L.maxFindingsPerRule;
      if (!truncatedReasons.includes(reason)) truncatedReasons.push(reason);
      return;
    }
    f.occurrences = 1;
    findings.push(f);
    if (mergeKey) merged.set(mergeKey, f);
  }
  const styleCache = new Map();
  function csOf(el) {
    let c = styleCache.get(el);
    if (!c) { c = getComputedStyle(el); styleCache.set(el, c); }
    return c;
  }
  function rendered(el, r) {
    if (!r || r.width <= 0 || r.height <= 0) return false;
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    const cs = csOf(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0;
  }
  function ancestorOpacity(el) {
    let op = 1;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const v = parseFloat(csOf(cur).opacity);
      if (!isNaN(v)) op *= v;
    }
    return op;
  }
  function fading(el) {
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (!(parseFloat(csOf(cur).opacity) < 1) || typeof cur.getAnimations !== 'function') continue;
      if (cur.getAnimations().some((a) => a.playState === 'running' && (!a.timeline || typeof document.timeline === 'undefined' || a.timeline === document.timeline) && touchesOpacity(a))) return true;
    }
    return false;
  }
  function touchesOpacity(a) {
    if (typeof a.transitionProperty === 'string') return a.transitionProperty === 'opacity' || a.transitionProperty === 'all';
    try { return !!(a.effect && a.effect.getKeyframes().some((k) => 'opacity' in k)); } catch (e) { return false; }
  }
  function hiddenFromAt(el) {
    try { return !!el.closest('[aria-hidden="true"], [inert]'); } catch (e) { return false; }
  }
  // sr-only / visually-hidden patterns: 1px boxes, clip rect(0..1px), clip-path inset(50%+).
  function visuallyHidden(el, r) {
    if (r.width <= 1 || r.height <= 1) return true;
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++, cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      const clip = cs.clip || '';
      if (/^rect\\(/.test(clip)) {
        const nums = (clip.match(/-?[0-9.]+/g) || []).map(Number);
        if (nums.length === 4 && Math.abs(nums[2] - nums[0]) <= 1 && Math.abs(nums[1] - nums[3]) <= 1) return true;
      }
      const cp = cs.clipPath || '';
      const inset = cp.match(/^inset\\(\\s*([0-9.]+)%/);
      if (inset && parseFloat(inset[1]) >= 50) return true;
      const cr = cur.getBoundingClientRect();
      if ((cr.width <= 1 || cr.height <= 1) && cs.overflow !== 'visible') return true;
    }
    return false;
  }
  // Closed drawers slid out of view and skip links parked above the document.
  function offCanvas(r) {
    return r.right <= 0 || r.left >= vw || r.bottom + window.scrollY <= 0;
  }
  // Does the topmost element at a point paint anything between itself and the widget root?
  function paintsAt(hit, widget) {
    for (let cur = hit; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const tag = cur.tagName;
      if (tag === 'IMG' || tag === 'SVG' || tag === 'svg' || tag === 'CANVAS' || tag === 'VIDEO' || tag === 'IFRAME' || tag === 'PICTURE') return true;
      const cs = getComputedStyle(cur);
      const bg = parseColor(cs.backgroundColor);
      if (bg && bg.a > 0.02) return true;
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return true;
      if (cs.boxShadow && cs.boxShadow !== 'none') return true;
      if (parseFloat(cs.borderTopWidth) > 0 || parseFloat(cs.borderLeftWidth) > 0) {
        const bc = parseColor(cs.borderTopColor);
        if (bc && bc.a > 0.02) return true;
      }
      for (const n of cur.childNodes) if (n.nodeType === 3 && n.nodeValue.trim()) return true;
      if (cur === widget) break;
    }
    return false;
  }

  // ---- colour maths (sRGB, WCAG 2.x) ----
  const parsedColorCache = new Map();
  let colorCanvasCtx = null;
  function parseViaCanvas(s) {
    try {
      if (!colorCanvasCtx) {
        const c = document.createElement('canvas');
        c.width = 1; c.height = 1;
        colorCanvasCtx = c.getContext('2d', { willReadFrequently: true });
      }
      if (!colorCanvasCtx) return null;
      colorCanvasCtx.clearRect(0, 0, 1, 1);
      colorCanvasCtx.fillStyle = '#000';
      colorCanvasCtx.fillStyle = s;
      const normalized = colorCanvasCtx.fillStyle;
      if (normalized === '#000000' && !/^#0+|^rgb\\(\\s*0[,\\s]+0[,\\s]+0|^black$|^color\\(\\s*srgb\\s+0\\s+0\\s+0/i.test(s)) {
        // Test once against white to distinguish invalid color strings from real black.
        colorCanvasCtx.fillStyle = '#fff';
        colorCanvasCtx.fillStyle = s;
        if (colorCanvasCtx.fillStyle === '#ffffff') return null;
      }
      colorCanvasCtx.fillRect(0, 0, 1, 1);
      const d = colorCanvasCtx.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
    } catch (e) { return null; }
  }
  function parseColor(str) {
    if (!str || typeof str !== 'string') return null;
    const s = str.trim();
    if (parsedColorCache.has(s)) return parsedColorCache.get(s);
    let out = null;
    if (s === 'transparent') {
      out = { r: 0, g: 0, b: 0, a: 0 };
    } else {
      let m = s.match(/^color\\(\\s*srgb\\s+([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?)\\s+([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?)\\s+([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?)(?:\\s*\\/\\s*([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?%?))?\\s*\\)$/i);
      if (m) {
        out = {
          r: Math.max(0, Math.min(255, parseFloat(m[1]) * 255)),
          g: Math.max(0, Math.min(255, parseFloat(m[2]) * 255)),
          b: Math.max(0, Math.min(255, parseFloat(m[3]) * 255)),
          a: m[4] === undefined ? 1 : alphaOf(m[4]),
        };
      } else {
        m = s.match(/^rgba?\\(\\s*([0-9.]+)[,\\s]+([0-9.]+)[,\\s]+([0-9.]+)(?:[,\\/\\s]+([0-9.]+%?))?\\s*\\)$/i);
        if (m) {
          out = { r: parseFloat(m[1]), g: parseFloat(m[2]), b: parseFloat(m[3]), a: m[4] === undefined ? 1 : alphaOf(m[4]) };
        } else if (/^(?:oklch|oklab|lab|lch|hsla?|hwb|color)\\(/i.test(s)) {
          out = parseViaCanvas(s);
        }
      }
    }
    if (parsedColorCache.size < 4000) parsedColorCache.set(s, out);
    return out;
  }
  function alphaOf(v) { return v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v); }
  function isUnderlineGradient(cs) {
    const bi = cs.backgroundImage;
    if (!bi || bi === 'none' || bi.indexOf('url(') !== -1) return false;
    if (bi.indexOf('gradient(') === -1) return false;
    const rep = cs.backgroundRepeat || '';
    if (rep.indexOf('no-repeat') === -1) return false;
    const sz = (cs.backgroundSize || '').trim();
    if (!sz || sz === 'auto' || sz === 'cover' || sz === 'contain') return false;
    // Check each layer in background-size: underline gradients have height <= 4px or width 0.
    const layers = sz.split(',');
    for (const layer of layers) {
      const parts = layer.trim().split(/\\s+/);
      const wStr = parts[0] || '';
      const hStr = parts[1] || '';
      const wZero = /^0(?:px|%|em|rem)?$/.test(wStr);
      const hPx = /^([0-9.]+)px$/.exec(hStr);
      if (!wZero && !(hPx && parseFloat(hPx[1]) <= 4)) return false;
    }
    return true;
  }
  function blend(fg, bg) {
    const a = fg.a + bg.a * (1 - fg.a);
    if (a <= 0) return { r: 255, g: 255, b: 255, a: 1 };
    return { r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a, g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a, b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a, a: a };
  }
  function lum(c) {
    const ch = [c.r, c.g, c.b].map((v) => { const n = v / 255; return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4); });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  }
  function ratio(a, b) {
    const l1 = lum(a); const l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }
  function hex(c) {
    const h = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    return '#' + h(c.r) + h(c.g) + h(c.b);
  }
  // Effective backdrop from the ancestor chain. Tracks opaqueStop (for cards over hero media)
  // and translucent scrim layers (excluding document.body/html, so a transparent headline sitting
  // over a sibling <img> is never graded against body's solid white background).
  function backdropInfo(el) {
    const layers = [];
    const scrimLayers = [];
    let opaqueStop = null;
    let overBgImage = false;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const cs = csOf(cur);
      if (cs.backgroundImage && cs.backgroundImage !== 'none' && !isUnderlineGradient(cs)) {
        overBgImage = true;
        break;
      }
      const bg = parseColor(cs.backgroundColor);
      if (bg && bg.a > 0) {
        layers.push(bg);
        if (bg.a < 0.999 && cur !== document.body && cur !== document.documentElement) {
          scrimLayers.push(bg);
        }
        if (bg.a >= 0.999) { opaqueStop = cur; break; }
      }
    }
    let scrimAlpha = 0;
    for (const l of scrimLayers) scrimAlpha = l.a + scrimAlpha * (1 - l.a);
    if (overBgImage) {
      return { color: null, opaqueStop: null, layers: scrimLayers, scrimAlpha: scrimAlpha, overBgImage: true };
    }
    let acc = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) acc = blend(layers[i], acc);
    return { color: acc, opaqueStop: opaqueStop, layers: scrimLayers, scrimAlpha: scrimAlpha, overBgImage: false };
  }
  function worstCaseScrimRatio(fg, op, layers) {
    const bases = [{ r: 0, g: 0, b: 0, a: 1 }, { r: 255, g: 255, b: 255, a: 1 }];
    let worst = Infinity;
    let worstBg = bases[0];
    let worstFg = fg;
    for (const base of bases) {
      let bg = base;
      for (let i = layers.length - 1; i >= 0; i--) bg = blend(layers[i], bg);
      const ef = blend({ r: fg.r, g: fg.g, b: fg.b, a: fg.a * op }, bg);
      const rVal = ratio(ef, bg);
      if (rVal < worst) { worst = rVal; worstBg = bg; worstFg = ef; }
    }
    return { ratio: worst, fg: worstFg, bg: worstBg };
  }
  // Media and image-backed boxes that a text box can sit on without being their descendant
  // (absolutely positioned hero copy over an <img>, a caption over a <video>).
  const mediaRects = [];
  try {
    const media = document.querySelectorAll('img, picture, video, canvas, svg image, iframe');
    for (const m of media) {
      const r = m.getBoundingClientRect();
      if (r.width * r.height >= 400) mediaRects.push({ el: m, left: r.left + window.scrollX, top: r.top + window.scrollY, right: r.right + window.scrollX, bottom: r.bottom + window.scrollY });
    }
    const all = document.body ? document.body.getElementsByTagName('*') : [];
    for (let i = 0; i < all.length && i < 6000; i++) {
      const el = all[i];
      const ecs = csOf(el);
      const bi = ecs.backgroundImage;
      if (bi && bi !== 'none' && !isUnderlineGradient(ecs)) {
        const r = el.getBoundingClientRect();
        if (r.width * r.height >= 400) mediaRects.push({ el: el, left: r.left + window.scrollX, top: r.top + window.scrollY, right: r.right + window.scrollX, bottom: r.bottom + window.scrollY });
      }
    }
  } catch (e) {}
  function opaqueCardAboveMedia(el, r, opaqueStop, mediaEl) {
    if (!opaqueStop || opaqueStop === document.body || opaqueStop === document.documentElement) return false;
    if (opaqueStop === mediaEl || opaqueStop.contains(mediaEl)) return false;
    // Card is nested inside the hero/background-image wrapper: its own solid backdrop paints over it.
    if (mediaEl.contains(opaqueStop)) return true;
    // Check paint stacking order at element center when inside viewport.
    const vx = r.left + r.width / 2;
    const vy = r.top + r.height / 2;
    if (vx >= 0 && vx <= vw && vy >= 0 && vy <= vh && typeof document.elementsFromPoint === 'function') {
      try {
        const stack = document.elementsFromPoint(vx, vy);
        const stopIdx = stack.indexOf(opaqueStop);
        const mediaIdx = stack.indexOf(mediaEl);
        if (stopIdx !== -1 && (mediaIdx === -1 || stopIdx < mediaIdx)) return true;
      } catch (e) {}
    }
    // Fallback outside viewport: opaque positioned/higher-z-index card after media in DOM order.
    const ocs = csOf(opaqueStop);
    const mcs = csOf(mediaEl);
    const oz = parseInt(ocs.zIndex, 10) || 0;
    const mz = parseInt(mcs.zIndex, 10) || 0;
    if (oz > mz) return true;
    if (oz === mz && ocs.position !== 'static' && (mediaEl.compareDocumentPosition(opaqueStop) & Node.DOCUMENT_POSITION_FOLLOWING)) return true;
    return false;
  }
  function overMedia(el, r, opaqueStop) {
    const cx = r.left + r.width / 2 + window.scrollX;
    const cy = r.top + r.height / 2 + window.scrollY;
    for (const m of mediaRects) {
      if (m.el === el || el.contains(m.el)) continue;
      // Covers both positioned copy over a sibling <img> and text inside an image-backed box.
      if (cx >= m.left && cx <= m.right && cy >= m.top && cy <= m.bottom) {
        if (opaqueStop && opaqueCardAboveMedia(el, r, opaqueStop, m.el)) continue;
        return true;
      }
    }
    return false;
  }

  const scope = (() => {
    if (!OPTS.scopeSelector) return document.body || document.documentElement;
    try { return document.querySelector(OPTS.scopeSelector) || null; } catch (e) { return null; }
  })();
  if (!scope) {
    return { measured: false, viewport: { width: vw, height: vh }, mobile: mobile, findings: [], stats: Object.assign(stats, { durationMs: Date.now() - started, truncated: false, truncatedReasons: [] }, rulesReport()), error: 'SCOPE_NOT_FOUND' };
  }

  // Read direct text only, after the contrast walk's visibility checks. A container's
  // textContent also includes hidden error templates, scripts and other languages.
  markMeasured('untranslated-form-error');
  markMeasured('broken-interpolated-copy');
  const FORM_ERROR_COPY = /\\b(?:can(?:not|['’]t)\\s+be\\s+blank|has\\s+already\\s+been\\s+taken|is\\s+invalid|is\\s+too\\s+(?:short|long)\\s*\\((?:minimum|maximum)\\s+is\\b|doesn['’]t\\s+match\\s+confirmation)\\b/i;
  const COPY_GAP = /\\(\\s*đo(?:\\s*:\\s*|\\s+)\\)|\\b\\d+\\s*[–—]\\s*\\(/i;
  let inferredVietnamese;
  function checkVisibleCopy(el, first, r) {
    for (let n = first; n; n = n.nextSibling) {
      if (n.nodeType !== 3) continue;
      const gap = COPY_GAP.exec(n.nodeValue);
      const error = FORM_ERROR_COPY.exec(n.nodeValue);
      if (!gap && !error) continue;
      if (el.closest('code, pre, samp, kbd, svg, textarea, select, [contenteditable="true"]')) return;
      const sel = selectorOf(el);
      if (gap) {
        push({
          ruleId: 'broken-interpolated-copy', severity: 'warning', selector: sel,
          details: 'Missing measurement or range endpoint in "' + gap[0] + '" in ' + sel,
          rect: rectOf(r), measured: { matched: gap[0] },
        }, 'copy-gap|' + sel + '|' + gap[0]);
      }
      if (!error || !el.closest('form, [role="alert"], [aria-live="assertive"], [class*="error" i], [id*="error" i], .invalid-feedback, .alert-danger')) continue;
      const language = el.closest('[lang]');
      const lang = language && language.getAttribute('lang').trim();
      // Explicit language wins (including English islands on a Vietnamese storefront).
      // Only sample rendered copy on an otherwise plausible error with no language tag.
      if (!lang && inferredVietnamese === undefined) inferredVietnamese = /[ăđơưạ-ỹ]/i.test((document.body || scope).innerText || '');
      if (lang ? !/^vi(?:[-_]|$)/i.test(lang) : !inferredVietnamese) continue;
      push({
        ruleId: 'untranslated-form-error', severity: 'warning', selector: sel,
        details: 'English validation message "' + error[0] + '" in Vietnamese form ' + sel,
        rect: rectOf(r), measured: { matched: error[0], language: lang || 'vi' },
      }, 'form-error|' + sel + '|' + error[0]);
    }
  }

  // ---- contrast ----
  const seenText = new Set();
  let textCandidates = 0;
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.nodeValue && n.nodeValue.trim().length > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  let textNode;
  while ((textNode = walker.nextNode())) {
    const el = textNode.parentElement;
    if (!el || seenText.has(el)) continue;
    if (++textCandidates > L.maxTextElements) { truncatedReasons.push('contrast scan capped at ' + L.maxTextElements + ' text elements'); break; }
    const tag = el.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'OPTION') continue;
    if (isPreviewChrome(el) || hiddenFromAt(el)) continue;
    if (el.closest('button[disabled], input[disabled], [aria-disabled="true"], fieldset[disabled]')) continue;
    const r = el.getBoundingClientRect();
    if (!rendered(el, r) || visuallyHidden(el, r) || offCanvas(r)) continue;
    const op = ancestorOpacity(el);
    if (op < 0.05) continue;
    seenText.add(el);
    stats.textElementsChecked++;
    const cs = csOf(el);
    if (TH) {
      const fontPx = parseFloat(cs.fontSize);
      if (fontPx < TH.minTextPx) {
        const fsel = selectorOf(el);
        const fontRounded = Math.round(fontPx * 100) / 100;
        push({
          ruleId: 'font-below-min',
          severity: 'warning',
          selector: fsel,
          details: 'Text "' + textNode.nodeValue.trim().slice(0, 48) + '" in ' + fsel + ' is ' + fontRounded + 'px, below the ' + TH.minTextPx + 'px minimum',
          rect: rectOf(r),
          measured: { fontSizePx: fontRounded, minimumPx: TH.minTextPx },
        }, 'font|' + fsel + '|' + fontRounded);
      }
    }
    // The painted glyph colour: -webkit-text-fill-color wins over color (it computes to
    // currentcolor when unset).
    const fg = parseColor(cs.webkitTextFillColor || cs.color);
    if (!fg) continue;
    const binfo = backdropInfo(el);
    const onMedia = !binfo.color || overMedia(el, r, binfo.opaqueStop);
    const fs = parseFloat(cs.fontSize) || 16;
    const fw = parseInt(cs.fontWeight, 10) || 400;
    const large = fs >= 24 || (fs >= 18.66 && fw >= 700);
    const need = large ? L.minContrastLarge : L.minContrastNormal;
    // A transparent fill is gradient/image text (background-clip: text): the glyphs show the
    // background, which a flat-colour ratio cannot grade.
    if (fg.a < 0.05 || (op < 1 && fading(el))) { stats.contrastIndeterminate++; continue; }
    checkVisibleCopy(el, textNode, r);
    let effFg;
    let backdrop;
    let cr;
    if (onMedia) {
      if (binfo.scrimAlpha >= 0.45 && binfo.layers.length > 0) {
        const wc = worstCaseScrimRatio(fg, op, binfo.layers);
        cr = wc.ratio; effFg = wc.fg; backdrop = wc.bg;
      } else {
        stats.contrastIndeterminate++;
        continue;
      }
    } else {
      backdrop = binfo.color;
      effFg = blend({ r: fg.r, g: fg.g, b: fg.b, a: fg.a * op }, backdrop);
      cr = ratio(effFg, backdrop);
    }
    if (cr + 1e-9 < need) {
      const sel = selectorOf(el);
      const rounded = Math.round(cr * 100) / 100;
      push({
        ruleId: 'contrast-low',
        severity: 'warning',
        selector: sel,
        details: 'Text "' + textNode.nodeValue.trim().slice(0, 48) + '" in ' + sel + ' has contrast ' + rounded + ':1 (needs ' + need + ':1 for ' + Math.round(fs) + 'px/' + fw + ')',
        rect: rectOf(r),
        measured: { ratio: rounded, required: need, foreground: hex(effFg), background: hex(backdrop), fontSizePx: Math.round(fs * 10) / 10, fontWeight: fw, large: large },
      }, 'contrast|' + sel + '|' + hex(effFg) + '|' + hex(backdrop) + '|' + need);
    }
  }

  // ---- contrast in the :hover state ----
  // Real hover is not available to an in-page scan, so the declared :hover rules are read from the
  // stylesheets: each selector loses its :hover and is matched against the scope (an ancestor hover such
  // as .card:hover .btn becomes .card .btn), and the colour / background it declares replaces the
  // current one on the matched element. Text that inherits the colour, or sits on that background, is graded again.
  // A cross-origin sheet (a CDN-served theme) hides cssRules, so it is fetched and parsed into a constructed
  // sheet; one that cannot be fetched stays unread and the rule is then silent for it. A gradient or image
  // background and a media backdrop are indeterminate, never a violation.
  markMeasured('contrast-low-hover');
  markMeasured('focus-outline-forbidden');
  markMeasured('transition-all-unsafe');
  let stylesheetTransitionAllCount = 0;
  let stylesheetKeyframeCount = 0;
  let finalizeVitality = () => {};
  const splitSelectors = (selectorText) => {
    const out = [];
    let buf = '';
    let paren = 0;
    let bracket = 0;
    let quote = '';
    for (let i = 0; i < selectorText.length; i++) {
      const ch = selectorText[i];
      if (quote) {
        buf += ch;
        if (ch === quote && selectorText[i - 1] !== '\\\\') quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; buf += ch; continue; }
      if (ch === '(') paren++;
      else if (ch === ')' && paren > 0) paren--;
      else if (ch === '[') bracket++;
      else if (ch === ']' && bracket > 0) bracket--;
      if (ch === ',' && paren === 0 && bracket === 0) {
        if (buf.trim()) out.push(buf.trim());
        buf = '';
      } else {
        buf += ch;
      }
    }
    if (buf.trim()) out.push(buf.trim());
    return out;
  };
  const splitTopLevelSpaces = (val) => {
    const out = [];
    let buf = '';
    let paren = 0;
    for (let i = 0; i < val.length; i++) {
      const ch = val[i];
      if (ch === '(') paren++;
      else if (ch === ')' && paren > 0) paren--;
      if (/\\s/.test(ch) && paren === 0) {
        if (buf) { out.push(buf); buf = ''; }
      } else {
        buf += ch;
      }
    }
    if (buf) out.push(buf);
    return out;
  };
  const stripHover = (sel) => {
    // Handle :is(:hover, :focus-visible) / :where(...) without leaving dangling commas or empty parens.
    let s = sel.replace(/:(is|where|matches)\\(([^)]*)\\)/gi, (_, fn, inner) => {
      const parts = inner.split(',').map((p) => p.trim()).filter((p) => p && p.indexOf(':hover') !== -1);
      if (!parts.length) return ':' + fn + '(' + inner + ')';
      const cleaned = parts.map((p) => p.replace(/:hover\\b/g, '').trim()).filter(Boolean);
      return cleaned.length ? ':' + fn + '(' + cleaned.join(', ') + ')' : '';
    });
    s = s.replace(/:hover\\b/g, '').replace(/\\s{2,}/g, ' ').trim();
    return s || '*';
  };
  const stripFocusPseudo = (sel) => {
    let s = sel.replace(/:(is|where|matches)\\(([^)]*)\\)/gi, (_, fn, inner) => {
      const parts = inner.split(',').map((p) => p.trim()).filter(Boolean).map((p) => p.replace(/:focus(?:-visible|-within)?\\b/g, '').trim()).filter(Boolean);
      return parts.length ? ':' + fn + '(' + parts.join(', ') + ')' : '';
    });
    s = s.replace(/:focus(?:-visible|-within)?\\b/g, '').replace(/:hover\\b/g, '').replace(/\\s{2,}/g, ' ').trim();
    return s;
  };
  const hoverPass = () => {
  try {
    const hoverRules = [];
    const plainRules = [];
    const allAuthorStyleRules = [];
    const orderOf = new Map();
    const walkRules = (rules, depth) => {
      for (const rule of rules) {
        if (rule.type === 7) { stylesheetKeyframeCount++; continue; }
        if (hoverRules.length >= 3000) return;
        if (rule.type === 1 && rule.selectorText) {
          orderOf.set(rule, orderOf.size);
          if (allAuthorStyleRules.length < 10000) allAuthorStyleRules.push(rule);
          if (rule.selectorText.indexOf(':hover') !== -1) hoverRules.push(rule);
          else if (plainRules.length < 8000 && /(^|[^-])(color|background)/.test(rule.style.cssText)) {
            const txt = rule.style.cssText;
            plainRules.push({
              rule: rule,
              order: orderOf.get(rule),
              setsColor: /(^|[;\\s])color\\s*:/.test(txt),
              setsBg: /background(-color)?\\s*:/.test(txt),
              selectors: splitSelectors(rule.selectorText).map((ps) => ({ sel: ps, spec: spec(ps) })),
            });
          }
        } else if (rule.cssRules && depth < 4) {
          if (rule.type === 4 && rule.media && !window.matchMedia(rule.media.mediaText).matches) continue;
          walkRules(rule.cssRules, depth + 1);
        }
      }
    };
    // Specificity of one selector (:hover counts as a pseudo-class), enough to order two rules.
    const spec = (s) => {
      s = s.replace(/:where\\([^)]*\\)/g, '');
      const ids = (s.match(/#[\\w-]+/g) || []).length;
      const cls = (s.match(/\\.[\\w-]+|\\[[^\\]]*\\]|:(?!:)[\\w-]+/g) || []).length;
      const typ = (s.replace(/\\[[^\\]]*\\]|[#.:][\\w-]+(\\([^)]*\\))?/g, ' ').match(/(^|[\\s>+~])[a-z][\\w-]*/gi) || []).length;
      return ids * 10000 + cls * 100 + typ;
    };
    const rankHigher = (a, b) => !b || a[0] !== b[0] ? (!b || a[0] > b[0]) : (a[1] !== b[1] ? a[1] > b[1] : a[2] >= b[2]);
    // A non-hover rule that matches the element, sets the property and wins the cascade (higher
    // specificity, or equal and later) keeps its value while hovered: .chip.is-active over .chip:hover.
    let matchBudget = 60000;
    const beaten = (h, sel, hoverOrder, hoverImportant) => {
      const out = { color: false, bg: false };
      const hs = spec(sel);
      for (const pr of plainRules) {
        if (matchBudget <= 0) break;
        if ((out.color || !pr.setsColor) && (out.bg || !pr.setsBg)) continue;
        for (const ps of pr.selectors) {
          matchBudget--;
          let hit = false;
          try { hit = h.matches(ps.sel); } catch (e) { hit = false; }
          if (!hit) continue;
          if (pr.setsColor && !out.color) {
            const pImp = pr.rule.style.getPropertyPriority('color') === 'important' ? 1 : 0;
            if (pImp > hoverImportant.color || (pImp === hoverImportant.color && (ps.spec > hs || (ps.spec === hs && pr.order > hoverOrder)))) out.color = true;
          }
          if (pr.setsBg && !out.bg) {
            const pImp = (pr.rule.style.getPropertyPriority('background-color') === 'important' || pr.rule.style.getPropertyPriority('background') === 'important') ? 1 : 0;
            if (pImp > hoverImportant.bg || (pImp === hoverImportant.bg && (ps.spec > hs || (ps.spec === hs && pr.order > hoverOrder)))) out.bg = true;
          }
          break;
        }
      }
      return out;
    };
    const sheets = [];
    const unreadable = [];
    for (const sheet of Array.from(document.styleSheets)) {
      try { sheet.cssRules; sheets.push(sheet); } catch (e) { if (sheet.href) unreadable.push(sheet.href); }
    }
    const corsCache = (window.__antifanVqCorsSheets instanceof Map)
      ? window.__antifanVqCorsSheets
      : (window.__antifanVqCorsSheets = new Map());
    const unreadableSlice = unreadable.slice(0, 12);
    const missingHrefs = unreadableSlice.filter((href) => !corsCache.has(href));
    const applyHoverRules = () => {
      for (const href of unreadableSlice) {
        const built = corsCache.get(href);
        if (built) sheets.push(built);
      }
      for (const sheet of sheets) walkRules(sheet.cssRules, 0);
      // element -> { color, colorRank, bg, bgRank, bgUnknown, bgUnknownRank }
      const hoverOv = new Map();
      const colorCache = new Map();
      const VOID_TAGS = new Set(['INPUT', 'IMG', 'BR', 'HR', 'AREA', 'BASE', 'COL', 'EMBED', 'LINK', 'META', 'PARAM', 'SOURCE', 'TRACK', 'WBR']);
      let colorProbe = null;
      const resolveColor = (host, value) => {
        if (!value) return null;
        const dynamic = /var\\(|currentcolor/i.test(value);
        if (!dynamic && colorCache.has(value)) return colorCache.get(value);
        if (!colorProbe) {
          colorProbe = document.createElement('span');
          colorProbe.style.position = 'absolute';
          colorProbe.style.visibility = 'hidden';
          colorProbe.style.pointerEvents = 'none';
          colorProbe.style.width = '0';
          colorProbe.style.height = '0';
        }
        const mount = dynamic && host && host.nodeType === 1
          ? (VOID_TAGS.has(host.tagName) ? (host.parentElement || document.body || document.documentElement) : host)
          : (document.body || document.documentElement);
        if (colorProbe.parentNode !== mount) {
          try { mount.appendChild(colorProbe); } catch (e) { (document.body || document.documentElement).appendChild(colorProbe); }
        }
        colorProbe.style.color = '';
        colorProbe.style.color = value;
        const out = colorProbe.style.color ? getComputedStyle(colorProbe).color : null;
        if (!dynamic) colorCache.set(value, out);
        return out;
      };
      try {
        for (const rule of hoverRules) {
          const st = rule.style;
          const colorDecl = st.getPropertyValue('color');
          const bgColorDecl = st.getPropertyValue('background-color');
          const bgShortDecl = st.getPropertyValue('background');
          const bgDecl = bgColorDecl || bgShortDecl;
          if (!colorDecl && !bgDecl) continue;
          const colorImp = st.getPropertyPriority('color') === 'important' ? 1 : 0;
          const bgImp = (st.getPropertyPriority('background-color') === 'important' || st.getPropertyPriority('background') === 'important') ? 1 : 0;
          const ruleOrder = orderOf.get(rule);
          for (const sel of splitSelectors(rule.selectorText)) {
            if (sel.indexOf(':hover') === -1 || sel.indexOf('::') !== -1 || sel.indexOf(':before') !== -1 || sel.indexOf(':after') !== -1) continue;
            let matched;
            const querySel = stripHover(sel);
            try { matched = scope.querySelectorAll(querySel); } catch (e) { continue; }
            const selSpec = spec(sel);
            for (let mi = 0; mi < matched.length && mi < 400; mi++) {
              const h = matched[mi];
              const ov = hoverOv.get(h) || { color: null, colorRank: null, bg: null, bgRank: null, bgUnknown: false, bgUnknownRank: null };
              const lost = beaten(h, sel, ruleOrder, { color: colorImp, bg: bgImp });
              if (colorDecl && !lost.color && !h.style.getPropertyValue('color')) {
                const cRank = [colorImp, selSpec, ruleOrder];
                if (rankHigher(cRank, ov.colorRank)) {
                  const resCol = resolveColor(h, colorDecl.trim());
                  if (resCol) { ov.color = resCol; ov.colorRank = cRank; }
                }
              }
              if (bgDecl && !lost.bg && !h.style.getPropertyValue('background-color') && !h.style.getPropertyValue('background')) {
                const bRank = [bgImp, selSpec, ruleOrder];
                if (rankHigher(bRank, ov.bgRank) && rankHigher(bRank, ov.bgUnknownRank)) {
                  const bgv = bgDecl.trim();
                  if (bgv.indexOf('gradient') !== -1 || bgv.indexOf('url(') !== -1) {
                    const bgSize = st.getPropertyValue('background-size') || '';
                    const isThinUnderline = bgv.indexOf('url(') === -1 && /no-repeat/i.test(st.getPropertyValue('background-repeat') || bgv) && /\\b0(?:px|%)?\\b|\\b[1-4]px\\b/.test(bgSize);
                    if (!isThinUnderline) { ov.bgUnknown = true; ov.bgUnknownRank = bRank; }
                  } else {
                    const tokens = splitTopLevelSpaces(bgv);
                    let resolved = resolveColor(h, bgv);
                    if (!resolved) {
                      for (let ti = tokens.length - 1; ti >= 0; ti--) {
                        const candidate = resolveColor(h, tokens[ti]);
                        if (candidate) { resolved = candidate; break; }
                      }
                    }
                    if (resolved) { ov.bg = resolved; ov.bgRank = bRank; ov.bgUnknown = false; }
                  }
                }
              }
              hoverOv.set(h, ov);
            }
          }
        }
      } finally {
        if (colorProbe) colorProbe.remove();
      }
      // ---- focus-outline-forbidden & transition-all-unsafe (author stylesheets) ----
      const UNSAFE_TRANSITION_PROPS = /^(all|width|height|top|left|right|bottom|padding|padding-left|padding-right|padding-top|padding-bottom|margin|margin-left|margin-right|margin-top|margin-bottom)$/i;
      for (const rule of allAuthorStyleRules) {
        const st = rule.style;
        const selText = rule.selectorText || '';
        // 1) focus-outline-forbidden: forbid author CSS outline != none/0 and :focus* ring box-shadow.
        const outStyle = (st.getPropertyValue('outline-style') || '').trim().toLowerCase();
        const outWidth = parseFloat(st.getPropertyValue('outline-width') || '0');
        const outShort = (st.getPropertyValue('outline') || '').trim().toLowerCase();
        const hasVisibleOutline = (outStyle && outStyle !== 'none' && outStyle !== 'initial' && outStyle !== 'unset' && !(outWidth === 0 && st.getPropertyValue('outline-width')))
          || (outShort && outShort !== 'none' && outShort !== '0' && outShort !== '0px' && outShort.indexOf('none') === -1 && !/^0(?:px)?\\b/.test(outShort));
        const hasFocusSel = /:focus(?:-visible|-within)?\\b/i.test(selText);
        const focusShadow = hasFocusSel ? (st.getPropertyValue('box-shadow') || '').trim().toLowerCase() : '';
        const hasFocusShadowRing = Boolean(focusShadow && focusShadow !== 'none' && focusShadow !== 'initial' && focusShadow !== 'unset');
        if (hasVisibleOutline || hasFocusShadowRing) {
          for (const rawSel of splitSelectors(selText)) {
            if (!hasVisibleOutline && !/:focus(?:-visible|-within)?\\b/i.test(rawSel)) continue;
            const probeSel = stripFocusPseudo(rawSel);
            if (!probeSel || probeSel === '*' || probeSel.indexOf('::') !== -1) continue;
            let hitEl = null;
            try {
              const found = scope.querySelectorAll(probeSel);
              for (let fi = 0; fi < found.length && fi < 30; fi++) {
                if (!isPreviewChrome(found[fi]) && rendered(found[fi], found[fi].getBoundingClientRect())) { hitEl = found[fi]; break; }
              }
            } catch (e) { continue; }
            if (!hitEl) continue;
            const hr = hitEl.getBoundingClientRect();
            const hsel = selectorOf(hitEl);
            const reason = hasVisibleOutline ? ('outline: ' + (outShort || (outWidth + 'px ' + outStyle))) : ('focus box-shadow: ' + focusShadow.slice(0, 60));
            push({
              ruleId: 'focus-outline-forbidden',
              severity: 'warning',
              selector: hsel,
              details: 'Author CSS rule "' + rawSel.slice(0, 60) + '" declares forbidden ' + reason + ' (use border-color/background-color instead)',
              rect: rectOf(hr),
              measured: { ruleSelector: rawSel.slice(0, 80), declaration: reason },
            }, 'focus-outline|' + rawSel.slice(0, 80));
            break;
          }
        }
        // 2) transition-all-unsafe: detect author transition: all or layout-thrashing transition properties.
        const trProp = (st.getPropertyValue('transition-property') || '').trim();
        const trDur = (st.getPropertyValue('transition-duration') || '').trim();
        const trShort = (st.getPropertyValue('transition') || '').trim();
        if (trProp || (trShort && trShort !== 'none')) {
          const props = (trProp || trShort.split(',').map((seg) => seg.trim().split(/\\s+/)[0]).join(',')).split(',').map((p) => p.trim()).filter(Boolean);
          const durs = (trDur || '').split(',').map((d) => parseFloat(d) || 0);
          const hasPositiveDur = durs.some((d) => d > 0) || /[1-9]\\d*(?:\\.\\d+)?m?s\\b/i.test(trShort);
          const badProps = hasPositiveDur ? props.filter((p) => UNSAFE_TRANSITION_PROPS.test(p)) : [];
          if (badProps.length) {
            for (const rawSel of splitSelectors(selText)) {
              const probeSel = stripFocusPseudo(rawSel);
              if (!probeSel || probeSel === '*' || probeSel.indexOf('::') !== -1) continue;
              let hitEl = null;
              try {
                const found = scope.querySelectorAll(probeSel);
                for (let fi = 0; fi < found.length && fi < 20; fi++) {
                  if (!isPreviewChrome(found[fi]) && rendered(found[fi], found[fi].getBoundingClientRect())) { hitEl = found[fi]; break; }
                }
              } catch (e) { continue; }
              if (!hitEl) continue;
              stylesheetTransitionAllCount++;
              const hr = hitEl.getBoundingClientRect();
              const hsel = selectorOf(hitEl);
              push({
                ruleId: 'transition-all-unsafe',
                severity: 'warning',
                selector: hsel,
                details: 'Author CSS rule "' + rawSel.slice(0, 60) + '" transitions ' + badProps.join(', ') + ' (prefer GPU-only transform/opacity/color/border-color)',
                rect: rectOf(hr),
                measured: { ruleSelector: rawSel.slice(0, 80), properties: badProps },
              }, 'tr-unsafe|' + rawSel.slice(0, 80) + '|' + badProps.join(','));
              break;
            }
          }
        }
      }
      if (hoverOv.size) {
        const backdropHoverInfo = (el) => {
          const layers = [];
          let opaqueStop = null;
          let overBgImage = false;
          for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
            const ov = hoverOv.get(cur);
            const ccs = csOf(cur);
            if (ov && ov.bgUnknown) { overBgImage = true; break; }
            if (!(ov && ov.bg) && ccs.backgroundImage && ccs.backgroundImage !== 'none' && !isUnderlineGradient(ccs)) { overBgImage = true; break; }
            const bg = parseColor(ov && ov.bg ? ov.bg : ccs.backgroundColor);
            if (bg && bg.a > 0) {
              layers.push(bg);
              if (bg.a >= 0.999) { opaqueStop = cur; break; }
            }
          }
          if (overBgImage) return { color: null, opaqueStop: null };
          let acc = { r: 255, g: 255, b: 255, a: 1 };
          for (let i = layers.length - 1; i >= 0; i--) acc = blend(layers[i], acc);
          return { color: acc, opaqueStop: opaqueStop };
        };
        for (const el of seenText) {
          if (isPreviewChrome(el) || hiddenFromAt(el)) continue;
          if (el.closest('button[disabled], input[disabled], [aria-disabled="true"], fieldset[disabled]')) continue;
          let touched = false;
          for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) if (hoverOv.has(cur)) { touched = true; break; }
          if (!touched) continue;
          const r = el.getBoundingClientRect();
          if (!rendered(el, r) || visuallyHidden(el, r) || offCanvas(r)) continue;
          const op = ancestorOpacity(el);
          if (op < 0.05) continue;
          const cs = csOf(el);
          let fgStr = cs.webkitTextFillColor || cs.color;
          for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
            const ov = hoverOv.get(cur);
            if (ov && ov.color && (cur === el || csOf(cur).color === cs.color)) { fgStr = ov.color; break; }
            if (cur !== el && csOf(cur).color !== cs.color) break;
          }
          const fg = parseColor(fgStr);
          const binfo = backdropHoverInfo(el);
          const backdrop = binfo.color;
          if (!fg || !backdrop || overMedia(el, r, binfo.opaqueStop) || fg.a < 0.05 || (op < 1 && fading(el))) { stats.contrastIndeterminate++; continue; }
          const effFg = blend({ r: fg.r, g: fg.g, b: fg.b, a: fg.a * op }, backdrop);
          const cr = ratio(effFg, backdrop);
          const fs = parseFloat(cs.fontSize) || 16;
          const fw = parseInt(cs.fontWeight, 10) || 400;
          const large = fs >= 24 || (fs >= 18.66 && fw >= 700);
          const need = large ? L.minContrastLarge : L.minContrastNormal;
          if (cr + 1e-9 >= need) continue;
          const sel = selectorOf(el);
          const rounded = Math.round(cr * 100) / 100;
          const text = (el.textContent || '').trim().slice(0, 48);
          push({
            ruleId: 'contrast-low-hover',
            severity: 'warning',
            selector: sel,
            details: 'Text "' + text + '" in ' + sel + ' has contrast ' + rounded + ':1 on hover (needs ' + need + ':1 for ' + Math.round(fs) + 'px/' + fw + ')',
            rect: rectOf(r),
            measured: { ratio: rounded, required: need, foreground: hex(effFg), background: hex(backdrop), fontSizePx: Math.round(fs * 10) / 10, fontWeight: fw, large: large, state: 'hover' },
          }, 'contrast-hover|' + sel + '|' + hex(effFg) + '|' + hex(backdrop) + '|' + need);
        }
      }
    };
    if (!missingHrefs.length) {
      applyHoverRules();
      return null;
    }
    return Promise.all(missingHrefs.map(async (href) => {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 2500);
        const res = await fetch(href, { mode: 'cors', signal: ctl.signal });
        clearTimeout(timer);
        const css = res.ok ? await res.text() : '';
        if (css && css.length < 1500000) {
          const built = new CSSStyleSheet();
          built.replaceSync(css.replace(/@import[^;]*;/g, ''));
          corsCache.set(href, built);
          return;
        }
      } catch (e) { /* not fetchable: this sheet's :hover rules stay unread */ }
      corsCache.set(href, null);
    })).then(() => {
      try {
        applyHoverRules();
      } catch (e) {
        stats.contrastIndeterminate++;
        truncatedReasons.push('hover contrast scan failed: ' + (e && e.message));
      }
    });
  } catch (e) {
    stats.contrastIndeterminate++;
    truncatedReasons.push('hover contrast scan failed: ' + (e && e.message));
    return null;
  }
  };

  // ---- controls: tap targets (mobile widths) and registry control rules ----
  function unionRect(rects) {
    let left = Infinity; let top = Infinity; let right = -Infinity; let bottom = -Infinity;
    for (const q of rects) { left = Math.min(left, q.left); top = Math.min(top, q.top); right = Math.max(right, q.right); bottom = Math.max(bottom, q.bottom); }
    return { left: left, top: top, right: right, bottom: bottom, width: right - left, height: bottom - top };
  }
  function containingBlockOrigin(el, pseudoCs) {
    if (pseudoCs.position === 'fixed') return { left: 0, top: 0 };
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      if (getComputedStyle(node).position !== 'static') {
        const nr = node.getBoundingClientRect();
        return { left: nr.left + node.clientLeft, top: nr.top + node.clientTop };
      }
    }
    const root = document.documentElement.getBoundingClientRect();
    return { left: root.left, top: root.top };
  }
  // Absolutely positioned ::before/::after boxes are part of the control's hit area: a click on
  // them lands on the control.
  function pseudoRects(el) {
    const out = [];
    for (const name of ['::before', '::after']) {
      const pcs = getComputedStyle(el, name);
      if (!pcs.content || pcs.content === 'none' || pcs.content === 'normal' || pcs.display === 'none') continue;
      if (pcs.position !== 'absolute' && pcs.position !== 'fixed') continue;
      const pw = parseFloat(pcs.width); const ph = parseFloat(pcs.height);
      const pl = parseFloat(pcs.left); const pt = parseFloat(pcs.top);
      if (!(pw > 0) || !(ph > 0) || !isFinite(pl) || !isFinite(pt)) continue;
      const origin = containingBlockOrigin(el, pcs);
      const left = origin.left + pl + (parseFloat(pcs.marginLeft) || 0);
      const top = origin.top + pt + (parseFloat(pcs.marginTop) || 0);
      out.push({ left: left, top: top, right: left + pw, bottom: top + ph, width: pw, height: ph });
    }
    return out;
  }
  const CONTROL = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"]';
  // Range fragments measure the laid-out text, not the CSS padding or the span's box.
  // Trim collapsible whitespace and exclude non-painted descendants, including accessible names.
  const fragmentRange = document.createRange();
  function textRects(node) {
    const value = node.nodeValue;
    const start = value.search(/\\S/);
    if (start < 0) return [];
    fragmentRange.setStart(node, start);
    fragmentRange.setEnd(node, value.trimEnd().length);
    return fragmentRange.getClientRects();
  }
  function labelGeometry(el, box, cs) {
    if (!el.matches('button, [role="button"], [role="tab"], [role="radio"], [role="switch"], a[href], label')) return null;
    if (cs.writingMode !== 'horizontal-tb' || cs.display === 'inline' || box.height > 110) return null;
    const raw = (el.textContent || '').trim();
    if (raw.length < 2 || raw.length > L.maxLabelChars || el.querySelector('picture,video,canvas,h1,h2,h3,h4')) return null;
    const fragments = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    let label = '';
    let clipPx = 0;
    while ((node = walker.nextNode())) {
      const owner = node.parentElement;
      if (!node.nodeValue.trim() || owner.closest('svg,script,style,[inert],[aria-hidden="true"]')) continue;
      if (owner !== el && (!rendered(owner, owner.getBoundingClientRect()) || visuallyHidden(owner, owner.getBoundingClientRect()))) continue;
      const ink = parseColor(csOf(owner).webkitTextFillColor || csOf(owner).color);
      if (ink && ink.a < 0.05) continue;
      for (const q of textRects(node)) {
        if (q.width <= 0 || q.height <= 0) continue;
        fragments.push(q);
        for (let p = owner; p; p = p.parentElement) {
          const style = csOf(p);
          const clipX = style.overflowX === 'hidden' || style.overflowX === 'clip';
          const clipY = style.overflowY === 'hidden' || style.overflowY === 'clip';
          if ((clipX || clipY) && style.display !== 'inline') {
            const b = p === el ? box : p.getBoundingClientRect();
            if (clipX) clipPx = Math.max(clipPx, b.left - q.left, q.right - b.right);
            if (clipY) clipPx = Math.max(clipPx, b.top - q.top, q.bottom - b.bottom);
          }
          if (p === el) break;
        }
      }
      label += node.nodeValue;
    }
    label = label.trim().replace(/\\s+/g, ' ');
    if (!fragments.length || !/\\p{L}[\\p{L}\\p{N}]|\\p{N}{2}/u.test(label)) return null;
    stats.labelsChecked++;
    const sel = selectorOf(el);
    const extent = unionRect(fragments);
    const round = (n) => Math.round(n * 100) / 100;
    if (clipPx > L.labelClipTolerancePx) {
      push({ ruleId: 'control-label-clipped', severity: 'warning', selector: sel, rect: rectOf(box),
        details: 'Label "' + label + '" in ' + sel + ' extends ' + round(clipPx) + 'px beyond its clipping box',
        measured: { clippedPx: round(clipPx), label: label } }, 'clip-label|' + sel + '|' + label);
      return null;
    }
    const left = round(extent.left - box.left);
    const right = round(box.right - extent.right);
    if (Math.min(left, right) < L.labelInsetPx) {
      const bg = parseColor(cs.backgroundColor);
      const behind = bg && bg.a > 0.05 ? backdropInfo(el.parentElement).color : null;
      const fill = (bg && bg.a > 0.05 && (!behind || ratio(blend(bg, behind), behind) > 1.04)) || cs.backgroundImage !== 'none';
      const border = (side) => parseFloat(cs['border' + side + 'Width']) > 0 && (parseColor(cs['border' + side + 'Color'])?.a || 0) > 0.05;
      const inset = Math.min(fill || border('Left') ? left : Infinity, fill || border('Right') ? right : Infinity);
      if (inset < L.labelInsetPx) {
        push({ ruleId: 'control-label-inset', severity: 'warning', selector: sel, rect: rectOf(box),
          details: 'Label "' + label + '" in ' + sel + ' has ' + left + 'px left / ' + right + 'px right clearance to its painted box',
          measured: { leftPx: left, rightPx: right, minInsetPx: inset, minimumPx: L.labelInsetPx, label: label } },
          'inset|' + sel + '|' + label + '|' + left + '|' + right);
      }
    }
    if (extent.height > fragments[0].height * 1.5) return null;
    return { extent, label, box, sel };
  }
  function checkLabelPair(a, b) {
    const left = a.box.left <= b.box.left ? a : b;
    const right = left === a ? b : a;
    const x = left.extent;
    const y = right.extent;
    if (right.box.left < left.box.right - 1 || Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) < Math.min(x.height, y.height) / 2) return;
    stats.labelPairsChecked++;
    const gap = Math.round((y.left - x.right) * 100) / 100;
    if (gap >= L.labelGapPx) return;
    push({ ruleId: 'control-label-gap', severity: 'warning', selector: left.sel, rect: rectOf(unionRect([x, y])),
      details: 'Adjacent labels "' + left.label + '" and "' + right.label + '" are ' + gap + 'px apart',
      measured: { gapPx: gap, minimumPx: L.labelGapPx, peerSelector: right.sel, leftLabel: left.label, rightLabel: right.label } },
      'gap|' + left.sel + '|' + right.sel + '|' + left.label + '|' + right.label + '|' + gap);
  }
  // Distinguish separators from a grid of data, focus/tabs, meters and the edges of cards.
  // A decorative hairline is often aria-hidden: check paint, not the accessibility tree.
  const ruleExclusions = 'nav, table, form, details, summary, [role="navigation"], [role="tablist"], [role="menu"], [role="progressbar"], [role="meter"], [role="grid"], [role="slider"]';
  function ink(color) { return (parseColor(color)?.a || 0) >= 0.05; }
  function edgeStroke(cs, side) {
    const size = parseFloat(cs['border' + side + 'Width']);
    return size > 0 && size <= 3 && cs['border' + side + 'Style'] === 'solid' && ink(cs['border' + side + 'Color']);
  }
  const pendingDividers = [];
  function dividerEdge(el, side, probe = false) {
    const cs = csOf(el);
    if (cs.position === 'absolute' || cs.position === 'fixed' || cs.display === 'none') return null;
    const hairline = parseFloat(cs.height) <= 3 && !el.firstElementChild && !el.textContent.trim() &&
      (ink(cs.backgroundColor) || (el.tagName === 'HR' && (ink(cs.borderTopColor) || ink(cs.borderBottomColor))));
    if (!hairline && (!edgeStroke(cs, side) || edgeStroke(cs, 'Left') || edgeStroke(cs, 'Right'))) return null;
    const r = el.getBoundingClientRect();
    // A scaled-out rule is a candidate, never evidence. Probe only when a matching
    // painted edge exists; leave hover-only decoration unreported if it stays hidden.
    if (probe && hairline && !OPTS.skipPageEnd && !OPTS.skipFloating && r.height > 0 &&
        cs.transform !== 'none' && r.width + 3 < el.offsetWidth && el.offsetWidth >= 160 && !el.closest(ruleExclusions)) {
      const a = el.previousElementSibling && dividerEdge(el.previousElementSibling, 'Bottom');
      if (a && Math.abs(el.offsetWidth - a.width) <= 3 && r.top >= a.bottom && r.top - a.bottom <= L.maxDividerGapPx) {
        if (pendingDividers.length < 4) pendingDividers.push(el);
        else if (!truncatedReasons.includes('divider reveal limit')) truncatedReasons.push('divider reveal limit');
        return null;
      }
    }
    if (r.width < 160 || !rendered(el, r) || offCanvas(r) || isPreviewChrome(el) || ancestorOpacity(el) < 0.05 ||
        el.closest(ruleExclusions) || el.matches(CONTROL) || (hairline && r.height > 4)) return null;
    return r;
  }
  function reviewDivider(end, probe) {
    const start = end.previousElementSibling;
    if (!start) return;
    const b = dividerEdge(end, 'Top', probe);
    if (!b) return;
    const a = dividerEdge(start, 'Bottom');
    if (!a) return;
    stats.dividerPairsChecked++;
    const gap = b.top - a.bottom;
    if (gap < 0 || gap > L.maxDividerGapPx || Math.abs(a.left - b.left) > 3 || Math.abs(a.right - b.right) > 3) return;
    for (let n = start.nextSibling; n && n !== end; n = n.nextSibling) {
      if (n.nodeType === 3 && n.nodeValue.trim()) return;
    }
    const sel = selectorOf(start), next = selectorOf(end);
    push({ ruleId: 'redundant-divider', severity: 'warning', selector: sel,
      rect: rectOf({ left: a.left, top: a.bottom - 1, width: a.width, height: gap + 2 }),
      details: 'Aligned rules on ' + sel + ' and ' + next + ' enclose ' + Math.round(gap) + 'px with no intervening content. Keep one separator or use spacing.',
      measured: { nextSelector: next, gapPx: Math.round(gap), lineWidthPx: Math.round(a.width) } },
      'divider|' + sel + '|' + next + '|' + Math.round(gap));
  }
  {
    const nodes = scope.querySelectorAll('section, article, header, footer, main, div, hr, [role="separator"]');
    const limit = 4000;
    if (nodes.length > limit) truncatedReasons.push('divider scan capped at ' + limit + ' elements');
    for (let i = 0; i < nodes.length && i < limit; i++) reviewDivider(nodes[i], true);
    markMeasured('redundant-divider');
  }
  // CSS-generated underlines can stretch with a grid track even when the text stays short.
  // Only measure a visible horizontal line anchored to the link itself, not hover-only art.
  function linkStroke(el, cs, r) {
    if (edgeStroke(cs, 'Bottom') && !edgeStroke(cs, 'Left') && !edgeStroke(cs, 'Right')) {
      return { width: r.width, bottom: r.bottom, source: 'border-bottom' };
    }
    if (cs.position !== 'static') {
      for (const source of ['::after', '::before']) {
        const p = getComputedStyle(el, source);
        const h = parseFloat(p.height), bottom = parseFloat(p.bottom);
        if (p.content !== '""' || p.display === 'none' || p.visibility !== 'visible' || p.position !== 'absolute' ||
            !(h > 0 && h <= 3 && bottom >= -6 && bottom <= 8) || !ink(p.backgroundColor) || +p.opacity < 0.05) continue;
        const matrix = p.transform === 'none' ? null : new DOMMatrixReadOnly(p.transform);
        if (matrix && (!matrix.is2D || matrix.b || matrix.c || !matrix.d || matrix.f)) continue;
        const width = parseFloat(p.width) * (matrix ? Math.abs(matrix.a) : 1);
        if (width >= r.width * 0.8) return { width, bottom: r.bottom - bottom, source };
      }
    }
    if (cs.textDecorationLine.includes('underline') && ink(cs.textDecorationColor)) {
      return { width: 0, bottom: r.bottom, source: 'text-decoration' };
    }
    return null;
  }
  function reviewLink(el, cs, r, geometry) {
    const heading = el.closest('h1,h2,h3,h4,h5,h6,[role="heading"]');
    if ((!geometry && !heading) || el.closest(ruleExclusions) || el.matches('[role="button"],[role="tab"],[aria-expanded]') ||
        el.querySelector('svg,img,button,input') || r.height > 72 || ink(cs.backgroundColor)) return;
    const stroke = linkStroke(el, cs, r);
    if (!stroke) return;
    const sel = selectorOf(el);
    if (geometry && stroke.width >= geometry.extent.width * L.minUnderlineRatio && stroke.width - geometry.extent.width >= 96) {
      const line = Math.round(stroke.width), text = Math.round(geometry.extent.width);
      push({ ruleId: 'link-underline-overrun', severity: 'warning', selector: sel, rect: rectOf(r),
        details: 'Underline on "' + geometry.label + '" spans ' + line + 'px for ' + text + 'px of text. Underline only the label; keep the hit area.',
        measured: { label: geometry.label, lineWidthPx: line, textWidthPx: text, source: stroke.source } }, 'long-line|' + sel + '|' + line + '|' + text);
    }
    if (!heading || !scope.contains(heading) || el.getClientRects().length !== 1) return;
    for (const owner of [heading, heading.parentElement]) {
      if (!owner || !scope.contains(owner) || !edgeStroke(csOf(owner), 'Bottom')) continue;
      const outer = owner.getBoundingClientRect();
      const gap = outer.bottom - parseFloat(csOf(owner).borderBottomWidth) - stroke.bottom;
      if (gap < 1 || gap > L.maxHeadingRuleGapPx || outer.width < r.width - 1) continue;
      const parent = selectorOf(owner);
      push({ ruleId: 'heading-double-rule', severity: 'warning', selector: sel, rect: rectOf(outer),
        details: 'Heading link "' + el.innerText.trim().slice(0, 64) + '" is underlined ' + Math.round(gap) + 'px above the rule on ' + parent + '. Keep the link cue; simplify the row edge.',
        measured: { rowSelector: parent, gapPx: Math.round(gap), rowWidthPx: Math.round(outer.width), source: stroke.source } },
        'double-line|' + parent + '|' + sel + '|' + Math.round(gap));
      break;
    }
  }
  ['link-underline-overrun', 'heading-double-rule'].forEach(markMeasured);
  ['control-label-inset', 'control-label-gap', 'control-label-clipped'].forEach(markMeasured);
  const items = [];
  {
    const priorByGroup = new Map();
    const candidates = CONTROL + ', label';
    const descendants = scope.querySelectorAll(candidates);
    const controls = scope.matches(candidates) ? [scope, ...descendants] : descendants;
    for (let i = 0; i < controls.length; i++) {
      if (i >= L.maxControls) { truncatedReasons.push('control scan capped at ' + L.maxControls + ' controls'); break; }
      const el = controls[i];
      const isLabel = el.tagName === 'LABEL';
      if (isLabel && (!el.control || !/^(checkbox|radio)$/.test(el.control.type) || el.control.disabled)) continue;
      if (isPreviewChrome(el) || hiddenFromAt(el)) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const r = el.getBoundingClientRect();
      if (!rendered(el, r) || ancestorOpacity(el) < 0.05 || visuallyHidden(el, r) || offCanvas(r)) continue;
      // A radio/checkbox visually replaced by its label is sized by the label.
      if ((el.type === 'checkbox' || el.type === 'radio') && el.labels && el.labels.length) continue;
      const cs = csOf(el);
      // WCAG 2.5.8 inline exception: a link inside a sentence is constrained by line height.
      if (el.tagName === 'A' && cs.display === 'inline') {
        const block = el.parentElement;
        const ownText = (el.textContent || '').trim().length;
        const blockText = block ? (block.textContent || '').trim().length : 0;
        if (blockText > ownText + 10) continue;
      }
      stats.controlsChecked++;
      const geometry = labelGeometry(el, r, cs);
      if (el.tagName === 'A') reviewLink(el, cs, r, geometry);
      if (geometry) {
        const group = el.parentElement?.tagName === 'LI' ? el.parentElement.parentElement : el.parentElement;
        const previous = priorByGroup.get(group);
        if (previous) checkLabelPair(previous, geometry);
        priorByGroup.set(group, geometry);
      }
      if (!mobile && !TH) continue;
      const extra = pseudoRects(el);
      items.push({ el: el, box: r, hit: extra.length ? unionRect([r].concat(extra)) : r, extended: extra.length > 0 });
    }
  }
  if (mobile) {
    markMeasured('tap-target-tiny');
    const minimum = Math.max(L.tapMinimumPx, TH ? TH.minTapHitPx : 0);
    for (const it of items) {
      const g = it.hit;
      const w = Math.round(g.width * 10) / 10;
      const h = Math.round(g.height * 10) / 10;
      if (Math.min(w, h) >= minimum) continue;
      const sel = selectorOf(it.el);
      push({
        ruleId: 'tap-target-tiny',
        severity: 'warning',
        selector: sel,
        details: 'Tap target below the ' + minimum + 'px QA minimum: ' + sel + ' is ' + w + 'x' + h + 'px' + (it.extended ? ' (including its pseudo-element hit area)' : ''),
        rect: rectOf(g),
        measured: { width: w, height: h, minimumPx: minimum, pseudoHitArea: it.extended },
      }, 'tap|' + sel + '|' + Math.round(w) + 'x' + Math.round(h));
    }
  }

  if (TH) {
    // ---- control-height-band ----
    const groups = new Map();
    for (const it of items) {
      const tag = it.el.tagName;
      const role = it.el.getAttribute('role');
      const buttonLike = tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || role === 'button' || role === 'tab' || (tag === 'A' && getComputedStyle(it.el).display !== 'inline');
      const first = (typeof it.el.className === 'string' ? it.el.className : '').split(/\\s+/).filter(Boolean)[0];
      if (!buttonLike || !first || !it.el.parentElement) continue;
      const key = it.el.parentElement.tagName === 'LI' && it.el.parentElement.parentElement && (it.el.parentElement.parentElement.tagName === 'UL' || it.el.parentElement.parentElement.tagName === 'OL')
        ? it.el.parentElement.parentElement
        : it.el.parentElement;
      const perParent = groups.get(key) || new Map();
      const gkey = tag + '.' + first;
      const list = perParent.get(gkey) || [];
      list.push(it);
      perParent.set(gkey, list);
      groups.set(key, perParent);
    }
    groups.forEach((perParent) => perParent.forEach((list) => {
      if (list.length < 2) return;
      const tallest = Math.max.apply(null, list.map((x) => x.box.height));
      for (const x of list) {
        if (tallest - x.box.height > L.heightMismatchTolerancePx) {
          const sel = selectorOf(x.el);
          const own = Math.round(x.box.height * 10) / 10;
          const peer = Math.round(tallest * 10) / 10;
          push({
            ruleId: 'control-height-band',
            severity: 'warning',
            selector: sel,
            details: 'Control ' + sel + ' is ' + own + 'px tall but a same-role sibling is ' + peer + 'px',
            rect: rectOf(x.box),
            measured: { heightPx: own, siblingHeightPx: peer },
          }, 'band-sibling|' + sel + '|' + Math.round(x.box.height) + '|' + Math.round(tallest));
        }
      }
    }));

    // ---- wrapped-label ----
    function isAccordionTrigger(el) {
      if (!el || !el.tagName) return false;
      if (el.tagName === 'SUMMARY' || Boolean(el.closest('summary'))) return true;
      const isBtn = el.tagName === 'BUTTON' || el.getAttribute('role') === 'button';
      if (!isBtn) return false;
      if (!el.hasAttribute('aria-expanded') || !el.hasAttribute('aria-controls')) return false;
      return Boolean(el.closest('h1, h2, h3, h4, h5, h6, [role="heading"]'));
    }
    const LABEL = mobile
      ? 'button, [role="button"], [role="tab"], a[class*="btn"], a[class*="button"], a[class*="tab"]'
      : 'button, [role="button"], [role="tab"], a[class*="btn"], a[class*="button"], a[class*="tab"], header nav a';
    const labels = scope.querySelectorAll(LABEL);
    const labelRange = document.createRange();
    for (let i = 0; i < labels.length && i < L.maxControls; i++) {
      const el = labels[i];
      if (isPreviewChrome(el) || hiddenFromAt(el) || isAccordionTrigger(el)) continue;
      if (el.tagName === 'A' && !el.matches('a[class*="btn"], a[class*="button"], a[class*="tab"]') && el.closest('[class*="mega"], [class*="dropdown"], [class*="submenu"], [role="menu"]')) continue;
      const r = el.getBoundingClientRect();
      if (!rendered(el, r) || visuallyHidden(el, r) || offCanvas(r)) continue;
      const ws = getComputedStyle(el).whiteSpace;
      if (ws === 'nowrap' || ws === 'pre') continue;
      const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let worst = 1;
      let node;
      while ((node = tw.nextNode())) {
        if (!/\\S/.test(node.nodeValue)) continue;
        labelRange.selectNodeContents(node);
        const tops = [];
        for (const q of labelRange.getClientRects()) {
          if (q.height <= 0 || q.width <= 0) continue;
          if (!tops.some((t) => Math.abs(t - q.top) < q.height / 2)) tops.push(q.top);
        }
        worst = Math.max(worst, tops.length);
      }
      if (worst > 1) {
        const sel = selectorOf(el);
        const label = (el.textContent || '').trim().slice(0, 40);
        push({
          ruleId: 'wrapped-label',
          severity: 'warning',
          selector: sel,
          details: 'Label "' + label + '" of ' + sel + ' wraps onto ' + worst + ' lines',
          rect: rectOf(r),
          measured: { lines: worst, widthPx: Math.round(r.width) },
        }, 'wrap|' + sel + '|' + worst);
      }
    }

    // ---- icon-stroke-mismatch ----
    const icons = [];
    const svgs = scope.querySelectorAll('svg');
    for (let i = 0; i < svgs.length && i < L.maxControls; i++) {
      const svg = svgs[i];
      if (isPreviewChrome(svg)) continue;
      const sr = svg.getBoundingClientRect();
      if (!rendered(svg, sr)) continue;
      const vb = svg.viewBox && svg.viewBox.baseVal;
      if (!vb || !vb.width || sr.width > L.iconMaxPx || sr.width < L.iconMinPx) continue;
      let strokeWidth = null;
      const shapes = svg.querySelectorAll('path, circle, line, polyline, polygon, rect, ellipse');
      for (const shape of shapes) {
        const scs = getComputedStyle(shape);
        if (scs.stroke === 'none' || scs.stroke === 'transparent') continue;
        const fillColor = parseColor(scs.fill);
        if (scs.fill !== 'none' && (!fillColor || fillColor.a > 0.02)) continue;
        const sw = parseFloat(scs.strokeWidth);
        if (!(sw > 0)) continue;
        strokeWidth = sw;
        break;
      }
      if (strokeWidth === null) continue;
      icons.push({ el: svg, rect: sr, rendered: strokeWidth * (sr.width / vb.width) });
    }
    if (icons.length >= 2) {
      const tally = new Map();
      for (const ic of icons) {
        const k = Math.round(ic.rendered * 4) / 4;
        tally.set(k, (tally.get(k) || 0) + 1);
      }
      let modal = null;
      tally.forEach((count, k) => { if (modal === null || count > tally.get(modal)) modal = k; });
      for (const ic of icons) {
        if (Math.abs(ic.rendered - modal) > L.iconStrokeTolerancePx) {
          const sel = selectorOf(ic.el.closest('a, button') || ic.el);
          const own = Math.round(ic.rendered * 100) / 100;
          push({
            ruleId: 'icon-stroke-mismatch',
            severity: 'warning',
            selector: sel,
            details: 'Outline icon in ' + sel + ' renders a ' + own + 'px stroke; the page icon stroke is ' + modal + 'px',
            rect: rectOf(ic.rect),
            measured: { renderedStrokePx: own, modalStrokePx: modal },
          }, 'icon|' + sel + '|' + own);
        }
      }
    }

    // ---- overlay-fit: an open fixed panel must fit the viewport ----
    const POPUP_NAME = /modal|popup|popnoti|dialog|lightbox|newsletter|toast|snackbar|cookie|consent/i;
    const panels = [];
    const everything = scope.getElementsByTagName('*');
    for (let i = 0; i < everything.length && i < 8000; i++) {
      const el = everything[i];
      if (getComputedStyle(el).position !== 'fixed' || isPreviewChrome(el)) continue;
      const role = el.getAttribute('role');
      const named = POPUP_NAME.test(el.tagName + ' ' + (el.getAttribute('id') || '') + ' ' + (typeof el.className === 'string' ? el.className : ''));
      const semantic = role === 'dialog' || role === 'alertdialog' || el.getAttribute('aria-modal') === 'true' || (el.tagName === 'DIALOG' && el.open);
      if (!semantic && !named) continue;
      const pr = el.getBoundingClientRect();
      if (!rendered(el, pr) || pr.right <= 0 || pr.bottom <= 0 || pr.left >= vw || pr.top >= vh) continue;
      if (!(el.textContent || '').trim() && !el.querySelector('img, svg, button, a, input, select, textarea')) continue;
      panels.push({ el: el, rect: pr });
    }
    for (const p of panels) {
      if (panels.some((o) => o !== p && o.el.contains(p.el))) continue;
      const pr = p.rect;
      const tol = L.viewportFitTolerancePx;
      if (pr.top < -tol || pr.left < -tol || pr.bottom > vh + tol || pr.right > vw + tol) {
        const sel = selectorOf(p.el);
        push({
          ruleId: 'overlay-fit',
          severity: 'warning',
          selector: sel,
          details: 'Open panel ' + sel + ' is ' + Math.round(pr.width) + 'x' + Math.round(pr.height) + 'px at (' + Math.round(pr.left) + ', ' + Math.round(pr.top) + ') and extends past the ' + vw + 'x' + vh + ' viewport',
          rect: rectOf(pr),
          measured: { width: Math.round(pr.width), height: Math.round(pr.height), left: Math.round(pr.left), top: Math.round(pr.top), viewportWidth: vw, viewportHeight: vh },
        }, 'fit|' + sel + '|' + Math.round(pr.height));
      }
    }

    // ---- title-scale: heading sizes at touch widths ----
    if (vw <= 768) {
      const headingRows = [];
      for (const h of scope.querySelectorAll('h1, h2, h3, h4')) {
        if (isPreviewChrome(h) || hiddenFromAt(h)) continue;
        const hr = h.getBoundingClientRect();
        if (!rendered(h, hr) || visuallyHidden(h, hr) || offCanvas(hr) || !(h.textContent || '').trim()) continue;
        const landmark = h.closest('footer, header, [role="contentinfo"], [role="banner"]');
        const chrome = !!landmark && (landmark.matches('[role="contentinfo"], [role="banner"]') || !landmark.parentElement || !landmark.parentElement.closest('article, aside, main, nav, section, [role="main"]'));
        const px = parseFloat(getComputedStyle(h).fontSize);
        if (!(px > 0)) continue;
        const section = h.closest('section, [data-section-type], [id^="shopify-section"], [id^="section-"], .section');
        headingRows.push({ el: h, level: h.tagName.toLowerCase(), px: px, rect: hr, section: section, chrome: chrome });
      }
      if (TH.titleScale) {
        for (const row of headingRows) {
          const range = TH.titleScale[row.level];
          if (!range || (row.px >= range[0] - 0.01 && row.px <= range[1] + 0.01)) continue;
          const hsel = selectorOf(row.el);
          const own = Math.round(row.px * 10) / 10;
          push({
            ruleId: 'title-scale',
            severity: 'warning',
            selector: hsel,
            details: row.level.toUpperCase() + ' ' + hsel + ' is ' + own + 'px, outside the ' + range[0] + '-' + range[1] + 'px title scale at ' + vw + 'px viewport',
            rect: rectOf(row.rect),
            measured: { level: row.level, fontSizePx: own, minPx: range[0], maxPx: range[1] },
          }, 'title|' + hsel + '|' + own);
        }
      } else {
        for (const level of ['h1', 'h2', 'h3', 'h4']) {
          const rows = headingRows.filter((r) => r.level === level && !r.chrome);
          const bySection = new Map();
          for (const r of rows) if (!bySection.has(r.section)) bySection.set(r.section, r);
          if (bySection.size < 2) continue;
          const sizes = Array.from(bySection.values()).map((r) => r.px);
          if (Math.max.apply(null, sizes) - Math.min.apply(null, sizes) <= 2) continue;
          const tally = new Map();
          for (const s of sizes) { const k = Math.round(s * 2) / 2; tally.set(k, (tally.get(k) || 0) + 1); }
          let modal = null;
          tally.forEach((count, k) => { if (modal === null || count > tally.get(modal) || (count === tally.get(modal) && k > modal)) modal = k; });
          for (const r of bySection.values()) {
            if (Math.abs(r.px - modal) <= 2) continue;
            const hsel = selectorOf(r.el);
            const own = Math.round(r.px * 10) / 10;
            push({
              ruleId: 'title-scale',
              severity: 'warning',
              selector: hsel,
              details: level.toUpperCase() + ' ' + hsel + ' is ' + own + 'px while the same-level headings of other sections use ' + modal + 'px',
              rect: rectOf(r.rect),
              measured: { level: level, fontSizePx: own, modalPx: modal },
            }, 'title|' + hsel + '|' + own);
          }
        }
      }
    }

    // ---- input-height-band: fields of one form share one height ----
    const bandPx = TH.inputHeightBandPx || 4;
    const FIELD = 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]):not([type="image"]):not([type="file"]):not([type="range"]):not([type="color"]), select';
    for (const form of scope.querySelectorAll('form')) {
      if (isPreviewChrome(form)) continue;
      const fields = [];
      for (const f of form.querySelectorAll(FIELD)) {
        if (hiddenFromAt(f) || f.disabled) continue;
        const fr = f.getBoundingClientRect();
        if (!rendered(f, fr) || visuallyHidden(f, fr) || offCanvas(fr)) continue;
        fields.push({ el: f, rect: fr });
      }
      if (fields.length < 2) continue;
      const tallest = Math.max.apply(null, fields.map((f) => f.rect.height));
      for (const f of fields) {
        if (tallest - f.rect.height <= bandPx) continue;
        const fsel = selectorOf(f.el);
        const own = Math.round(f.rect.height * 10) / 10;
        push({
          ruleId: 'input-height-band',
          severity: 'warning',
          selector: fsel,
          details: 'Field ' + fsel + ' is ' + own + 'px tall but another field of the same form is ' + Math.round(tallest * 10) / 10 + 'px (allowed difference ' + bandPx + 'px)',
          rect: rectOf(f.rect),
          measured: { heightPx: own, tallestPx: Math.round(tallest * 10) / 10, bandPx: bandPx },
        }, 'input-band|' + fsel + '|' + Math.round(f.rect.height) + '|' + Math.round(tallest));
      }
    }
  }

  // ---- squeezed-text: a short label forced onto extra lines because its box is narrower ----
  // than the text itself. Unlike wrapped-label this covers non-interactive text (cart subtotal
  // rows, price labels, definition terms), and it never fires for long copy: the natural width
  // of a paragraph exceeds the cap, so ordinary wrapping text is never reported. Runs in every
  // scan (not threshold-gated) so overlay panel scans see it too.
  markMeasured('squeezed-text');
  const squeezeCanvas = document.createElement('canvas');
  const squeezeCtx = (squeezeCanvas.getContext && squeezeCanvas.getContext('2d')) || null;
  function labelWidth(text, cs) {
    const font = [cs.fontStyle, cs.fontVariant, cs.fontWeight, cs.fontSize + '/' + cs.lineHeight, cs.fontFamily].join(' ');
    try {
      squeezeCtx.font = font;
      const spacing = Math.max(0, parseFloat(cs.letterSpacing) || 0);
      return squeezeCtx.measureText(text).width + spacing * text.length;
    } catch (e) { return 0; }
  }
  if (squeezeCtx) {
    const SQ_SKIP_SELECTOR = 'script, style, noscript, template, svg, pre, code, kbd, samp, textarea, input, select, option, button, [role="button"], [role="tab"], a[class*="btn"], a[class*="button"], a[class*="tab"]';
    const sqRange = document.createRange();
    const sqAll = scope.getElementsByTagName('*');
    let sqChecked = 0;
    for (let i = 0; i < sqAll.length; i++) {
      if (sqChecked >= L.maxSqueezedCandidates) { truncatedReasons.push('squeezed-text scan capped at ' + L.maxSqueezedCandidates + ' candidates'); break; }
      const el = sqAll[i];
      if (isPreviewChrome(el) || hiddenFromAt(el)) continue;
      if (el.closest(SQ_SKIP_SELECTOR)) continue;
      // Text length first: it is the cheapest rejection and most elements never reach the style read.
      const text = (el.textContent || '').replace(/\\s+/g, ' ').trim();
      if (text.length < 2 || text.length > L.squeezedMaxChars) continue;
      // Stacked terms, descriptions and list rows are separate labels, not one wrapped string.
      if (el.children.length && Array.from(el.children).some((child) => !csOf(child).display.startsWith('inline'))) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'inline' || cs.display === 'none') continue;
      const ws = cs.whiteSpace;
      if (ws === 'nowrap' || ws === 'pre') continue;
      if (cs.wordBreak === 'break-all') continue;
      const r = el.getBoundingClientRect();
      if (!rendered(el, r) || visuallyHidden(el, r) || offCanvas(r)) continue;
      sqChecked++;
      // Count the lines the text actually occupies.
      const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let lines = 1;
      let node;
      while ((node = tw.nextNode())) {
        if (!/\\S/.test(node.nodeValue)) continue;
        sqRange.selectNodeContents(node);
        const tops = [];
        for (const q of sqRange.getClientRects()) {
          if (q.height <= 0 || q.width <= 0) continue;
          if (!tops.some((t) => Math.abs(t - q.top) < q.height / 2)) tops.push(q.top);
        }
        lines = Math.max(lines, tops.length);
      }
      if (lines < 2) continue;
      // Natural width: the advance width of the same text on one line, in the element's own font.
      const natural = labelWidth(text, cs);
      if (!(natural > 0) || natural > L.squeezedMaxNaturalPx) continue;
      const contentWidth = r.width - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0) - (parseFloat(cs.borderLeftWidth) || 0) - (parseFloat(cs.borderRightWidth) || 0);
      if (contentWidth >= natural - 2) continue;
      const sel = selectorOf(el);
      push({
        ruleId: 'squeezed-text',
        severity: 'warning',
        selector: sel,
        details: 'Short label "' + text.slice(0, 40) + '" of ' + sel + ' wraps onto ' + lines + ' lines: its box is ' + Math.round(contentWidth) + 'px wide but the text needs ' + Math.round(natural) + 'px on one line',
        rect: rectOf(r),
        measured: { lines: lines, widthPx: Math.round(contentWidth), naturalWidthPx: Math.round(natural) },
      }, 'squeeze|' + sel + '|' + Math.round(contentWidth));
    }
  }

  // Only the selected label is painted. A listbox or a select with its native
  // appearance removed has no arrow unless a small, end-aligned icon replaces it.
  markMeasured('select-arrow-collision');
  function selectArrowInset(cs, rtl) {
    if ((cs.appearance || cs.webkitAppearance) !== 'none') return L.nativeSelectArrowPx;
    if (!cs.backgroundImage.startsWith('url(') || cs.backgroundRepeat !== 'no-repeat') return 0;
    const size = /^([\\d.]+)px(?:\\s|$)/.exec(cs.backgroundSize);
    if (!size || !(Number(size[1]) > 0 && Number(size[1]) <= L.iconMaxPx)) return 0;
    const end = rtl ? /^([\\d.]+)px$|^0%$/ : /^calc\\(100% - ([\\d.]+)px\\)$|^100%$/;
    const pos = end.exec(cs.backgroundPositionX);
    return pos ? Number(size[1]) + Number(pos[1] || 0) : 0;
  }
  if (squeezeCtx) {
    const selects = scope.tagName === 'SELECT' ? [scope] : scope.querySelectorAll('select');
    for (let i = 0; i < selects.length; i++) {
      if (i >= L.maxControls) { truncatedReasons.push('select-arrow-collision scan capped at ' + L.maxControls + ' controls'); break; }
      const el = selects[i];
      if (el.multiple || el.size > 1 || el.selectedIndex < 0 || el.matches(':disabled, [aria-disabled="true"]')) continue;
      if (isPreviewChrome(el) || hiddenFromAt(el)) continue;
      const r = el.getBoundingClientRect();
      if (!rendered(el, r) || visuallyHidden(el, r) || offCanvas(r) || ancestorOpacity(el) < 0.05) continue;
      const cs = csOf(el);
      if (cs.textOverflow === 'ellipsis' || cs.writingMode !== 'horizontal-tb' || parseFloat(cs.textIndent) < 0) continue;
      const rtl = cs.direction === 'rtl';
      const arrow = selectArrowInset(cs, rtl);
      const endPadding = parseFloat(rtl ? cs.paddingLeft : cs.paddingRight) || 0;
      if (endPadding >= arrow) continue;
      const startPadding = parseFloat(rtl ? cs.paddingRight : cs.paddingLeft) || 0;
      const available = el.clientWidth - startPadding - (parseFloat(cs.textIndent) || 0) - arrow;
      let label = el.options[el.selectedIndex].label.trim();
      if (cs.textTransform === 'uppercase') label = label.toUpperCase();
      if (cs.textTransform === 'lowercase') label = label.toLowerCase();
      const natural = labelWidth(label, cs);
      if (!(natural > 0) || natural <= available + L.selectArrowTolerancePx) continue;
      const sel = selectorOf(el);
      push({
        ruleId: 'select-arrow-collision', severity: 'warning', selector: sel,
        details: 'Selected label in ' + sel + ' needs ' + Math.round(natural) + 'px but only ' + Math.round(available) + 'px remain before the arrow',
        rect: rectOf(r),
        measured: { textWidthPx: Math.round(natural), availablePx: Math.round(available), arrowInsetPx: arrow, paddingEndPx: endPadding },
      }, 'select-arrow|' + sel + '|' + Math.round(natural) + '|' + Math.round(available));
    }
  }

  // ---- Kaizen v2 advisory rules (threshold-independent, warning-only) ----
  markMeasured('vi-line-height-tight');
  markMeasured('vi-font-fallback');
  markMeasured('autoplay-no-pause');
  markMeasured('mini-webgl-box');
  markMeasured('currency-format-conflict');
  markMeasured('mono-vi-label');
  markMeasured('eyebrow-chip-repeat');
  markMeasured('gradient-clipped-text');
  markMeasured('grayscale-photo');
  markMeasured('over-boxified');
  markMeasured('placeholder-demo-data');
  markMeasured('input-row-misaligned');
  if (!OPTS.scopeSelector) {
    markMeasured('text-heavy-image-starved');
    markMeasured('motion-lifeless-page');
    markMeasured('sticky-anchor-occlusion');
    markMeasured('blank-band');
  }
  if (!mobile && vw >= 1024 && !OPTS.scopeSelector) markMeasured('heading-scale-weak');
  if (mobile) {
    markMeasured('input-ios-zoom');
    markMeasured('mobile-card-float-icon');
  }

  const VI_DIACRITIC_RE = /[ăâđêôơưĂÂĐÊÔƠƯáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/;
  const SYSTEM_FONT_RE = /^(system-ui|-apple-system|blinkmacsystemfont|segoe ui|arial|helvetica|helvetica neue|tahoma|verdana|georgia|times new roman|times|courier new|courier|sans-serif|serif|monospace|ui-sans-serif|ui-serif|ui-monospace|roboto)$/i;
  const PLACEHOLDER_RE = /(?:\\b[\\w.+-]+@example\\.(?:com|vn|org)\\b|\\b1900[\\s.-]?0000\\b|\\b0000[\\s.-]?000[\\s.-]?000\\b|\\blorem\\s+ipsum\\b)/i;
  let hasViTextOnPage = false;
  const currencyFormats = new Set();
  const monoViFound = [];
  const lineRange = document.createRange();

  markMeasured('stale-upcoming-date');
  const eventDate = /\\b(\\d{1,2})[/.\\-](\\d{1,2})[/.\\-](20\\d{2})\\b/;
  const upcoming = /(?:khai giảng|sự kiện|lịch học|chuyến đi|lịch khởi hành|hội thảo)\\s+(?:kế tiếp|tiếp theo|sắp tới)|(?:upcoming|next)\\s+(?:event|class|departure|cohort)\\b/i;
  function checkUpcomingDate(el, text, r) {
    const match = eventDate.exec(text);
    if (!match || el.closest('s, del, code, pre') || !/^vi\\b/i.test(el.closest('[lang]')?.lang || '')) return;
    const day = +match[1], month = +match[2], year = +match[3];
    const date = new Date(year, month - 1, day);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (date.getDate() !== day || date.getMonth() + 1 !== month || date >= today) return;
    for (let p = el, depth = 0; p && p !== document.body && depth < 5; p = p.parentElement, depth++) {
      if ((p.textContent || '').length > 1200) break;
      const copy = (p.innerText || '').replace(/\\s+/g, ' ').trim();
      if (copy.length > 360 || copy.match(new RegExp(eventDate.source, 'g'))?.length > 1) break;
      const cue = upcoming.exec(copy);
      if (cue && cue.index < copy.indexOf(match[0])) {
        const sel = selectorOf(el);
        push({ ruleId: 'stale-upcoming-date', severity: 'warning', selector: sel, rect: rectOf(r),
          details: '"' + cue[0] + '" advertises a past date: ' + match[0],
          measured: { cue: cue[0], date: match[0], daysPast: Math.round((today - date) / 86400000) } }, 'past|' + sel + '|' + match[0]);
        break;
      }
      if (p === scope || p.matches('article,section,li,tr')) break;
    }
  }

  for (const el of seenText) {
    let direct = '';
    for (const n of el.childNodes) if (n.nodeType === 3) direct += n.nodeValue;
    const rawTxt = direct.replace(/\\s+/g, ' ').trim();
    if (!rawTxt) continue;
    const cs = csOf(el);
    const r = el.getBoundingClientRect();
    checkUpcomingDate(el, rawTxt, r);
    const isVi = VI_DIACRITIC_RE.test(rawTxt);
    if (isVi) hasViTextOnPage = true;

    // 1) vi-line-height-tight: explicit line-height too tight for Vietnamese stacked diacritics.
    if (isVi && cs.lineHeight && cs.lineHeight !== 'normal') {
      const fs = parseFloat(cs.fontSize) || 16;
      const lhPx = parseFloat(cs.lineHeight);
      if (lhPx > 0 && fs > 0) {
        const lhRatio = lhPx / fs;
        const isHeading = /^H[1-6]$/.test(el.tagName) || fs >= 20;
        const needLh = isHeading ? 1.15 : 1.38;
        if (lhRatio + 0.005 < needLh) {
          // Count visual lines to avoid flagging single-line display metrics unless clipped.
          let lines = 1;
          try {
            const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            let tn;
            while ((tn = tw.nextNode())) {
              if (!/\\S/.test(tn.nodeValue)) continue;
              lineRange.selectNodeContents(tn);
              const tops = [];
              for (const q of lineRange.getClientRects()) {
                if (q.height <= 0 || q.width <= 0) continue;
                if (!tops.some((t) => Math.abs(t - q.top) < q.height / 2)) tops.push(q.top);
              }
              lines = Math.max(lines, tops.length);
            }
          } catch (e) {}
          const clippedSingle = lines === 1 && (cs.overflowY === 'hidden' || cs.overflowY === 'clip') && r.height < fs * 1.25;
          if (lines >= 2 || clippedSingle) {
            const sel = selectorOf(el);
            const rounded = Math.round(lhRatio * 100) / 100;
            push({
              ruleId: 'vi-line-height-tight',
              severity: 'warning',
              selector: sel,
              details: 'Vietnamese text "' + rawTxt.slice(0, 42) + '" in ' + sel + ' has line-height ' + rounded + ' (< ' + needLh + ') across ' + lines + ' line(s), risking diacritic clipping',
              rect: rectOf(r),
              measured: { lineHeightRatio: rounded, requiredMin: needLh, lines: lines, fontSizePx: Math.round(fs * 10) / 10 },
            }, 'vi-lh|' + sel + '|' + rounded);
          }
        }
      }
    }

    // 2) gradient-clipped-text
    const bgClip = (cs.webkitBackgroundClip || cs.backgroundClip || '').toLowerCase();
    const fillCol = parseColor(cs.webkitTextFillColor || cs.color);
    if (bgClip.indexOf('text') !== -1 && fillCol && fillCol.a < 0.05 && cs.backgroundImage && cs.backgroundImage.indexOf('gradient') !== -1) {
      const sel = selectorOf(el);
      push({
        ruleId: 'gradient-clipped-text',
        severity: 'warning',
        selector: sel,
        details: 'Gradient-clipped text "' + rawTxt.slice(0, 40) + '" in ' + sel + ' hurts legibility and reads as AI-slop styling',
        rect: rectOf(r),
        measured: { backgroundClip: bgClip },
      }, 'grad-text|' + sel);
    }

    // 3) mono-vi-label: monospace used for >= 3-word Vietnamese prose/labels outside code blocks.
    if (isVi && !el.closest('code, pre, kbd, samp') && /\\bmono(?:space)?\\b|jetbrains\\s*mono|fira\\s*code|ibm\\s*plex\\s*mono|space\\s*mono|source\\s*code\\s*pro|roboto\\s*mono/i.test(cs.fontFamily || '')) {
      const words = rawTxt.split(/\\s+/).filter((w) => /[a-zA-ZÀ-ỹ]/.test(w));
      if (words.length >= 3 && rawTxt.length >= 12) {
        monoViFound.push({ el: el, r: r, text: rawTxt, family: cs.fontFamily });
      }
    }

    // 4) currency-format-conflict
    if (/(?:\\d[\\d.,]*\\s*(?:₫|đ|VNĐ|VND)\\b|\\$\\s*\\d)/i.test(rawTxt)) {
      if (/\\d\\s*₫/.test(rawTxt)) currencyFormats.add('₫');
      if (/\\d\\s*đ(?:\\b|$)/i.test(rawTxt) && !/VNĐ/i.test(rawTxt)) currencyFormats.add('đ');
      if (/\\d\\s*VN[ĐD]\\b/i.test(rawTxt)) currencyFormats.add('VNĐ');
      if (/\\$\\s*\\d/.test(rawTxt)) currencyFormats.add('$');
    }

    // 5) placeholder-demo-data (AF-LIVE-08)
    const phMatch = PLACEHOLDER_RE.exec(rawTxt);
    if (phMatch && !el.closest('code, pre')) {
      const sel = selectorOf(el);
      push({
        ruleId: 'placeholder-demo-data',
        severity: 'warning',
        selector: sel,
        details: 'Live placeholder demo contact/copy "' + phMatch[0] + '" found in ' + sel,
        rect: rectOf(r),
        measured: { matched: phMatch[0] },
      }, 'placeholder|' + sel + '|' + phMatch[0].toLowerCase());
    }
  }

  for (let mi = 0; mi < monoViFound.length && mi < 10; mi++) {
    const it = monoViFound[mi];
    const sel = selectorOf(it.el);
    push({
      ruleId: 'mono-vi-label',
      severity: 'warning',
      selector: sel,
      details: 'Monospace font used on Vietnamese label "' + it.text.slice(0, 42) + '" in ' + sel,
      rect: rectOf(it.r),
      measured: { fontFamily: it.family.slice(0, 80) },
    }, 'mono-vi|' + sel);
  }
  if (currencyFormats.size >= 2) {
    const fmts = Array.from(currencyFormats);
    push({
      ruleId: 'currency-format-conflict',
      severity: 'warning',
      selector: 'body',
      details: 'Mixed currency formats on the same page: ' + fmts.join(' vs '),
      measured: { formats: fmts },
    }, 'currency|' + fmts.sort().join(','));
  }

  // ---- vi-font-fallback: check loaded author webfonts cover Vietnamese diacritics ----
  if (hasViTextOnPage && document.fonts && typeof document.fonts.forEach === 'function') {
    try {
      const usedFamilies = new Set();
      const sampleEls = [document.body, ...Array.from(scope.querySelectorAll('h1, h2, p')).slice(0, 12)];
      for (const se of sampleEls) {
        if (!se) continue;
        const primary = (csOf(se).fontFamily || '').split(',')[0].replace(/^["']|["']$/g, '').trim();
        if (primary && !SYSTEM_FONT_RE.test(primary)) usedFamilies.add(primary.toLowerCase());
      }
      if (usedFamilies.size) {
        const rangeCoversVi = (ur) => {
          if (!ur || ur === 'U+0-10FFFF') return true;
          const segs = ur.split(',');
          for (const seg of segs) {
            const m = /U\\+([0-9A-Fa-f]+)(?:-([0-9A-Fa-f]+))?/.exec(seg.trim());
            if (!m) continue;
            const lo = parseInt(m[1], 16);
            const hi = m[2] ? parseInt(m[2], 16) : lo;
            if ((0x1ec7 >= lo && 0x1ec7 <= hi) || (0x01b0 >= lo && 0x01b0 <= hi)) return true;
          }
          return false;
        };
        const faceStats = new Map();
        document.fonts.forEach((f) => {
          const fam = String(f.family || '').replace(/^["']|["']$/g, '').trim().toLowerCase();
          if (!usedFamilies.has(fam)) return;
          const entry = faceStats.get(fam) || { loaded: 0, loadedVi: 0, errored: 0 };
          if (f.status === 'loaded') {
            entry.loaded++;
            if (rangeCoversVi(f.unicodeRange)) entry.loadedVi++;
          } else if (f.status === 'error') {
            entry.errored++;
          }
          faceStats.set(fam, entry);
        });
        faceStats.forEach((st, fam) => {
          if ((st.loaded > 0 && st.loadedVi === 0) || (st.loaded === 0 && st.errored > 0)) {
            push({
              ruleId: 'vi-font-fallback',
              severity: 'warning',
              selector: 'body',
              details: 'Webfont "' + fam + '" lacks loaded Vietnamese glyph coverage (loaded=' + st.loaded + ', viFaces=' + st.loadedVi + ', errors=' + st.errored + ')',
              measured: { fontFamily: fam, loadedFaces: st.loaded, vietnameseFaces: st.loadedVi, errorFaces: st.errored },
            }, 'vi-font|' + fam);
          }
        });
      }
    } catch (e) {}
  }

  // ---- heading-scale-weak (desktop >= 1024px) ----
  if (!mobile && vw >= 1024 && !OPTS.scopeSelector) {
    const mainRoot = document.querySelector('main, [role="main"]') || document.body;
    const bodyFs = parseFloat(csOf(document.body || document.documentElement).fontSize) || 16;
    let maxH1 = 0; let h1El = null; let h1Rect = null;
    let maxH2 = 0;
    for (const h of mainRoot.querySelectorAll('h1, h2')) {
      if (isPreviewChrome(h) || hiddenFromAt(h)) continue;
      const hr = h.getBoundingClientRect();
      if (!rendered(h, hr) || visuallyHidden(h, hr) || offCanvas(hr) || !(h.textContent || '').trim()) continue;
      const fs = parseFloat(csOf(h).fontSize) || 0;
      if (h.tagName === 'H1' && fs > maxH1) { maxH1 = fs; h1El = h; h1Rect = hr; }
      if (h.tagName === 'H2' && fs > maxH2) maxH2 = fs;
    }
    if (h1El && maxH1 > 0) {
      const ratioToBody = maxH1 / bodyFs;
      if (ratioToBody < 1.5 || (maxH2 > 0 && maxH1 <= maxH2)) {
        const hsel = selectorOf(h1El);
        push({
          ruleId: 'heading-scale-weak',
          severity: 'warning',
          selector: hsel,
          details: 'Desktop H1 ' + hsel + ' (' + Math.round(maxH1) + 'px) has weak hierarchy vs body (' + Math.round(bodyFs) + 'px, ratio ' + (Math.round(ratioToBody * 100) / 100) + 'x)' + (maxH2 > 0 ? ' and H2 (' + Math.round(maxH2) + 'px)' : ''),
          rect: rectOf(h1Rect),
          measured: { h1Px: Math.round(maxH1 * 10) / 10, h2MaxPx: Math.round(maxH2 * 10) / 10, bodyPx: Math.round(bodyFs * 10) / 10, h1BodyRatio: Math.round(ratioToBody * 100) / 100 },
        }, 'h1-scale|' + hsel);
      }
    }
  }

  // ---- autoplay-no-pause & mini-webgl-box & grayscale-photo ----
  try {
    const heroEl = scope.querySelector('section[class*="hero"], [class*="hero-section"], main section:first-of-type, main > div > section:first-of-type');
    const heroRect = heroEl ? heroEl.getBoundingClientRect() : null;
    const heroArea = heroRect && heroRect.width > 0 && heroRect.height > 0 ? heroRect.width * heroRect.height : 0;
    const hasHeroPause = Boolean(document.querySelector('[data-hero-pause], [aria-label*="Tạm dừng"], [aria-label*="Pause" i]'));
    if (heroEl && heroArea >= 10000) {
      const autoplayMedia = heroEl.querySelector('video[autoplay], canvas, .swiper[data-autoplay], [data-autoplay="true"]');
      if (autoplayMedia && !hasHeroPause) {
        const mr = autoplayMedia.getBoundingClientRect();
        if (rendered(autoplayMedia, mr) && mr.width * mr.height >= 10000) {
          const msel = selectorOf(autoplayMedia);
          push({
            ruleId: 'autoplay-no-pause',
            severity: 'warning',
            selector: msel,
            details: 'Autoplaying hero media ' + msel + ' (' + Math.round(mr.width) + 'x' + Math.round(mr.height) + 'px) lacks a [data-hero-pause] control',
            rect: rectOf(mr),
            measured: { width: Math.round(mr.width), height: Math.round(mr.height) },
          }, 'autoplay-pause|' + msel);
        }
      }
      const heroCanvases = heroEl.querySelectorAll('canvas');
      for (const cv of heroCanvases) {
        const cvMeta = (cv.id + ' ' + (typeof cv.className === 'string' ? cv.className : '') + ' ' + (cv.getAttribute('aria-label') || '')).toLowerCase();
        if (/chart|graph|plot|sparkline|rechart|echart/.test(cvMeta) || cv.closest('[data-chart], [class*="chart"]')) continue;
        const cr = cv.getBoundingClientRect();
        if (!rendered(cv, cr) || cr.width * cr.height < 4000) continue;
        const share = (cr.width * cr.height) / heroArea;
        if (share < 0.4) {
          const csel = selectorOf(cv);
          push({
            ruleId: 'mini-webgl-box',
            severity: 'warning',
            selector: csel,
            details: 'Hero canvas ' + csel + ' occupies only ' + Math.round(share * 100) + '% (< 40%) of its hero section (mini WebGL box anti-pattern)',
            rect: rectOf(cr),
            measured: { canvasAreaPct: Math.round(share * 1000) / 10, heroAreaPx: Math.round(heroArea) },
          }, 'mini-webgl|' + csel);
        }
      }
    }
    const imgs = scope.querySelectorAll('img');
    for (let ii = 0; ii < imgs.length && ii < 300; ii++) {
      const img = imgs[ii];
      if (isPreviewChrome(img) || hiddenFromAt(img)) continue;
      if (img.closest('[class*="brand"], [class*="partner"], [class*="client"], [class*="logo"], footer')) continue;
      const ir = img.getBoundingClientRect();
      if (!rendered(img, ir) || ir.width < 120 || ir.height < 120) continue;
      const flt = csOf(img).filter || '';
      const gm = /grayscale\\(([0-9.]+)(%?)\\)/i.exec(flt);
      if (gm) {
        const val = gm[2] === '%' ? parseFloat(gm[1]) / 100 : parseFloat(gm[1]);
        if (val >= 0.7) {
          const isel = selectorOf(img);
          push({
            ruleId: 'grayscale-photo',
            severity: 'warning',
            selector: isel,
            details: 'Content photo ' + isel + ' (' + Math.round(ir.width) + 'x' + Math.round(ir.height) + 'px) applies ' + flt + ' (muted grayscale photo anti-pattern)',
            rect: rectOf(ir),
            measured: { filter: flt, grayscale: val },
          }, 'gray-photo|' + isel);
        }
      }
    }
  } catch (e) {}

  // ---- Page-level layout vitality, eyebrow-chip-repeat, over-boxified, blank-band, sticky-anchor-occlusion ----
  if (!OPTS.scopeSelector) {
    try {
      const mainRoot = document.querySelector('main, [role="main"]') || document.body;
      const pathname = (window.location && window.location.pathname || '').toLowerCase();
      const isArticleLike = Boolean(mainRoot.querySelector('article.article, .article-content, [itemtype*="Article"]'))
        || /\\/(blogs|articles)\\/|\\/pages\\/(chinh-sach|dieu-khoan|bao-mat|policy|terms)/.test(pathname);
      let sections = Array.from(mainRoot.querySelectorAll('section')).filter((s) => {
        if (isPreviewChrome(s) || hiddenFromAt(s)) return false;
        const sr = s.getBoundingClientRect();
        return rendered(s, sr) && sr.height >= 80 && !s.parentElement.closest('section');
      });
      if (sections.length < 2) {
        sections = Array.from(mainRoot.children).filter((s) => {
          if (isPreviewChrome(s) || hiddenFromAt(s)) return false;
          const sr = s.getBoundingClientRect();
          return rendered(s, sr) && sr.height >= 80;
        });
      }
      let textOnlySectionCount = 0;
      let curTextOnlyRun = 0;
      let maxTextOnlyRun = 0;
      let totalSectionArea = 0;
      let totalMediaArea = 0;
      let visualMediaCount = 0;
      let eyebrowStreak = 0;
      let maxEyebrowStreak = 0;
      let longTextCards = 0;
      let totalWords = 0;
      for (const sec of sections) {
        const sr = sec.getBoundingClientRect();
        const secArea = sr.width * sr.height;
        totalSectionArea += secArea;
        const secText = (sec.textContent || '').replace(/\\s+/g, ' ').trim();
        const secWords = secText ? secText.split(/\\s+/).length : 0;
        totalWords += secWords;

        let secMediaArea = 0;
        let secHasVisual = false;
        const secMedia = sec.querySelectorAll('img, picture, video, canvas, iframe');
        for (const m of secMedia) {
          const mr = m.getBoundingClientRect();
          if (rendered(m, mr) && mr.width >= 60 && mr.height >= 45) {
            secHasVisual = true;
            visualMediaCount++;
            secMediaArea += Math.min(secArea, mr.width * mr.height);
          }
        }
        const secSvgs = sec.querySelectorAll('svg');
        for (const sv of secSvgs) {
          const svr = sv.getBoundingClientRect();
          if (rendered(sv, svr) && svr.width >= 120 && svr.height >= 90) {
            secHasVisual = true;
            visualMediaCount++;
            secMediaArea += Math.min(secArea, svr.width * svr.height);
          }
        }
        // Check background-image url() on section or prominent media boxes inside section.
        if (!secHasVisual) {
          const secBg = csOf(sec).backgroundImage || '';
          if (secBg.indexOf('url(') !== -1) { secHasVisual = true; visualMediaCount++; secMediaArea += secArea * 0.5; }
        }
        totalMediaArea += Math.min(secArea, secMediaArea);

        // blank-band: tall visible section with neither text nor visual/form controls.
        if (sr.height >= 280 && secText.length < 8 && !secHasVisual && !sec.querySelector('svg, input, form, button, a[href]')) {
          const ssel = selectorOf(sec);
          push({
            ruleId: 'blank-band',
            severity: 'warning',
            selector: ssel,
            details: 'Visible section ' + ssel + ' is ' + Math.round(sr.height) + 'px tall but contains no text, media, or controls',
            rect: rectOf(sr),
            measured: { heightPx: Math.round(sr.height) },
          }, 'blank-band|' + ssel);
        }

        if (!secHasVisual && secWords >= 25) {
          textOnlySectionCount++;
          curTextOnlyRun++;
          if (curTextOnlyRun > maxTextOnlyRun) maxTextOnlyRun = curTextOnlyRun;
        } else {
          curTextOnlyRun = 0;
        }

        // eyebrow-chip-repeat: pill/chip eyebrow above H2 repeated across sections.
        const h2 = sec.querySelector('h2');
        let hasEyebrowChip = false;
        if (h2 && h2.previousElementSibling) {
          const prev = h2.previousElementSibling;
          const pcs = csOf(prev);
          const pr = prev.getBoundingClientRect();
          const rad = parseFloat(pcs.borderTopLeftRadius) || 0;
          const hasBgOrBorder = (parseColor(pcs.backgroundColor) && parseColor(pcs.backgroundColor).a > 0.05) || parseFloat(pcs.borderTopWidth) > 0;
          if (rendered(prev, pr) && pr.height <= 36 && pr.width <= 260 && rad >= 8 && hasBgOrBorder && (prev.textContent || '').trim().length <= 40) {
            hasEyebrowChip = true;
          }
        }
        if (hasEyebrowChip) { eyebrowStreak++; if (eyebrowStreak > maxEyebrowStreak) maxEyebrowStreak = eyebrowStreak; }
        else { eyebrowStreak = 0; }

        // Count text-only heavy cards and over-boxified grids inside this section.
        const cards = sec.querySelectorAll('article, [class*="card"], li');
        let boxedTextCards = 0;
        for (let ci = 0; ci < cards.length && ci < 40; ci++) {
          const card = cards[ci];
          const cr = card.getBoundingClientRect();
          if (!rendered(card, cr) || cr.width < 120 || cr.height < 80) continue;
          const hasImg = Boolean(card.querySelector('img, picture, video, canvas'));
          const cWords = ((card.textContent || '').trim().split(/\\s+/).filter(Boolean)).length;
          if (!hasImg && cWords >= 45) longTextCards++;
          const ccs = csOf(card);
          const hasBorder = parseFloat(ccs.borderTopWidth) > 0;
          const hasShadow = Boolean(ccs.boxShadow && ccs.boxShadow !== 'none');
          const rad = parseFloat(ccs.borderTopLeftRadius) || 0;
          if (!hasImg && hasBorder && hasShadow && rad >= 8) boxedTextCards++;
        }
        if (boxedTextCards >= 6) {
          const ssel = selectorOf(sec);
          push({
            ruleId: 'over-boxified',
            severity: 'warning',
            selector: ssel,
            details: 'Section ' + ssel + ' stacks ' + boxedTextCards + ' bordered+shadowed text-only cards (over-boxified AI template pattern)',
            rect: rectOf(sr),
            measured: { boxedCardCount: boxedTextCards },
          }, 'over-box|' + ssel);
        }
      }

      if (maxEyebrowStreak >= 4) {
        push({
          ruleId: 'eyebrow-chip-repeat',
          severity: 'warning',
          selector: 'main',
          details: maxEyebrowStreak + ' consecutive sections repeat the same pill/chip eyebrow pattern above H2',
          measured: { streak: maxEyebrowStreak },
        }, 'eyebrow-repeat|' + maxEyebrowStreak);
      }

      const mediaAreaRatio = totalSectionArea > 0 ? Math.round((totalMediaArea / totalSectionArea) * 1000) / 1000 : 0;
      let domRevealCount = 0;
      try {
        domRevealCount = document.querySelectorAll('[data-reveal], [data-aos], [data-animate], [class*="reveal"], [class*="animate-"]').length;
      } catch (e) {}

      // Defer final vitality & motion-lifeless-page grading until after hoverPass() has walked stylesheets.
      const vitalityState = {
        isArticleLike: isArticleLike,
        sectionCount: sections.length,
        textOnlySectionCount: textOnlySectionCount,
        maxTextOnlyRun: maxTextOnlyRun,
        visualMediaCount: visualMediaCount,
        mediaAreaRatio: mediaAreaRatio,
        wordCount: totalWords,
        longTextCards: longTextCards,
        domRevealCount: domRevealCount,
        mainRoot: mainRoot,
        finalized: false,
      };
      finalizeVitality = () => {
        if (vitalityState.finalized) return;
        vitalityState.finalized = true;
        const revealOrKeyframeCount = vitalityState.domRevealCount + stylesheetKeyframeCount;
        stats.layoutVitality = {
          sectionCount: vitalityState.sectionCount,
          textOnlySectionCount: vitalityState.textOnlySectionCount,
          maxTextOnlyRun: vitalityState.maxTextOnlyRun,
          visualMediaCount: vitalityState.visualMediaCount,
          mediaAreaRatio: vitalityState.mediaAreaRatio,
          wordCount: vitalityState.wordCount,
          transitionAllCount: stylesheetTransitionAllCount,
          revealOrKeyframeCount: revealOrKeyframeCount,
        };
        if (!vitalityState.isArticleLike && vitalityState.sectionCount >= 4 && vitalityState.wordCount >= 220) {
          if (vitalityState.maxTextOnlyRun >= 3 || vitalityState.mediaAreaRatio < 0.08 || vitalityState.longTextCards >= 3) {
            const reasons = [];
            if (vitalityState.maxTextOnlyRun >= 3) reasons.push(vitalityState.maxTextOnlyRun + ' consecutive text-only sections');
            if (vitalityState.mediaAreaRatio < 0.08) reasons.push('media area only ' + Math.round(vitalityState.mediaAreaRatio * 1000) / 10 + '% (< 8%)');
            if (vitalityState.longTextCards >= 3) reasons.push(vitalityState.longTextCards + ' text-only cards >= 45 words');
            push({
              ruleId: 'text-heavy-image-starved',
              severity: 'warning',
              selector: 'main',
              details: 'Landing page is text-heavy and image-starved: ' + reasons.join('; '),
              measured: { sectionCount: vitalityState.sectionCount, maxTextOnlyRun: vitalityState.maxTextOnlyRun, mediaAreaRatio: vitalityState.mediaAreaRatio, visualMediaCount: vitalityState.visualMediaCount, longTextCards: vitalityState.longTextCards, wordCount: vitalityState.wordCount },
            }, 'text-heavy|' + vitalityState.maxTextOnlyRun + '|' + Math.round(vitalityState.mediaAreaRatio * 100));
          }

          const interactiveSample = Array.from(vitalityState.mainRoot.querySelectorAll('a[href], button, [role="tab"], [class*="card"]')).slice(0, 60);
          let animatedCount = 0;
          let visibleInteractive = 0;
          for (const el of interactiveSample) {
            const er = el.getBoundingClientRect();
            if (!rendered(el, er)) continue;
            visibleInteractive++;
            const ecs = csOf(el);
            const td = parseFloat(ecs.transitionDuration) || 0;
            const ad = parseFloat(ecs.animationDuration) || 0;
            if (td > 0 || ad > 0) animatedCount++;
          }
          const animRatio = visibleInteractive > 0 ? animatedCount / visibleInteractive : 1;
          if (visibleInteractive >= 6 && animRatio < 0.15 && revealOrKeyframeCount === 0) {
            push({
              ruleId: 'motion-lifeless-page',
              severity: 'warning',
              selector: 'main',
              details: 'Landing page appears visually lifeless: only ' + Math.round(animRatio * 100) + '% of interactive/card elements declare transitions and 0 scroll-reveal/keyframe animations exist',
              measured: { animatedInteractiveRatio: Math.round(animRatio * 1000) / 1000, visibleInteractive: visibleInteractive, revealOrKeyframeCount: revealOrKeyframeCount },
            }, 'lifeless|' + Math.round(animRatio * 100));
          }
        }
      };

      // sticky-anchor-occlusion: sticky/fixed header >= 48px + in-page anchor targets without scroll-padding-top / scroll-margin-top.
      const header = document.querySelector('header, [role="banner"]');
      if (header) {
        const hcs = csOf(header);
        const hr = header.getBoundingClientRect();
        if ((hcs.position === 'sticky' || hcs.position === 'fixed') && rendered(header, hr) && hr.height >= 48 && hr.top <= 4) {
          const htmlPad = parseFloat(csOf(document.documentElement).scrollPaddingTop) || 0;
          if (htmlPad < hr.height - 4) {
            const anchors = document.querySelectorAll('a[href^="#"]');
            for (let ai = 0; ai < anchors.length && ai < 40; ai++) {
              const href = anchors[ai].getAttribute('href') || '';
              if (href.length < 2) continue;
              const target = document.getElementById(href.slice(1));
              if (!target || !rendered(target, target.getBoundingClientRect())) continue;
              const marginTop = parseFloat(csOf(target).scrollMarginTop) || 0;
              if (marginTop < hr.height - 4) {
                const tsel = selectorOf(target);
                push({
                  ruleId: 'sticky-anchor-occlusion',
                  severity: 'warning',
                  selector: tsel,
                  details: 'Anchor target ' + tsel + ' lacks scroll-padding-top / scroll-margin-top >= ' + Math.round(hr.height) + 'px for sticky header',
                  rect: rectOf(target.getBoundingClientRect()),
                  measured: { headerHeightPx: Math.round(hr.height), htmlScrollPaddingTopPx: Math.round(htmlPad), targetScrollMarginTopPx: Math.round(marginTop) },
                }, 'sticky-anchor|' + tsel);
                break;
              }
            }
          }
        }
      }
    } catch (e) {}
  }

  // ---- input-row-misaligned: side-by-side form fields on the same horizontal row whose tops drift > 6px ----
  try {
    const ROW_FIELD = 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]):not([type="image"]):not([type="file"]):not([type="range"]):not([type="color"]), select';
    for (const form of scope.querySelectorAll('form')) {
      if (isPreviewChrome(form)) continue;
      const fields = [];
      for (const f of form.querySelectorAll(ROW_FIELD)) {
        if (hiddenFromAt(f) || f.disabled) continue;
        const fr = f.getBoundingClientRect();
        if (!rendered(f, fr) || visuallyHidden(f, fr) || offCanvas(fr)) continue;
        fields.push({ el: f, rect: fr });
      }
      if (fields.length < 2) continue;
      for (let a = 0; a < fields.length; a++) {
        for (let b = a + 1; b < fields.length; b++) {
          const ra = fields[a].rect;
          const rb = fields[b].rect;
          // Side-by-side horizontally (no X overlap, vertical intervals still overlap so they belong to the same visual row).
          if (ra.right > rb.left + 2 && rb.right > ra.left + 2) continue;
          const yOverlap = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
          if (yOverlap < Math.min(ra.height, rb.height) * 0.25) continue;
          const dy = Math.abs(ra.top - rb.top);
          if (dy > 6) {
            const lower = ra.top > rb.top ? fields[a] : fields[b];
            const fsel = selectorOf(lower.el);
            push({
              ruleId: 'input-row-misaligned',
              severity: 'warning',
              selector: fsel,
              details: 'Side-by-side form field ' + fsel + ' sits ' + Math.round(dy) + 'px out of vertical alignment with its row peer (likely wrapped label)',
              rect: rectOf(lower.rect),
              measured: { topDeltaPx: Math.round(dy), heightPx: Math.round(lower.rect.height) },
            }, 'input-row|' + fsel + '|' + Math.round(dy));
          }
        }
      }
    }
  } catch (e) {}

  // ---- Mobile-only Kaizen checks: input-ios-zoom & mobile-card-float-icon ----
  if (mobile) {
    try {
      const inputs = scope.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]):not([type="range"]), select, textarea');
      for (let ii = 0; ii < inputs.length && ii < 200; ii++) {
        const inp = inputs[ii];
        if (isPreviewChrome(inp) || hiddenFromAt(inp) || inp.disabled) continue;
        const ir = inp.getBoundingClientRect();
        if (!rendered(inp, ir) || visuallyHidden(inp, ir) || offCanvas(ir)) continue;
        const fs = parseFloat(csOf(inp).fontSize) || 16;
        // Skip Chromium's unstyled default 13.3333px on bare fixture <input> elements without author typography.
        if (fs < 16 && Math.abs(fs - 13.3333) > 0.1) {
          const isel = selectorOf(inp);
          push({
            ruleId: 'input-ios-zoom',
            severity: 'warning',
            selector: isel,
            details: 'Mobile form input ' + isel + ' uses ' + (Math.round(fs * 10) / 10) + 'px font-size (< 16px triggers iOS Safari auto-zoom)',
            rect: rectOf(ir),
            measured: { fontSizePx: Math.round(fs * 10) / 10, minimumPx: 16 },
          }, 'ios-zoom|' + isel + '|' + Math.round(fs));
        }
      }
      // mobile-card-float-icon (BUG-CHUNG-026): floating action icon buttons pinned over card media on <= 767px.
      const cardMediaBtns = scope.querySelectorAll('[class*="card"] button, [class*="card"] a[class*="quick"], [class*="card"] a[class*="wish"], article button');
      for (let bi = 0; bi < cardMediaBtns.length && bi < 120; bi++) {
        const btn = cardMediaBtns[bi];
        if (isPreviewChrome(btn) || hiddenFromAt(btn)) continue;
        const bcs = csOf(btn);
        if (bcs.position !== 'absolute') continue;
        const br = btn.getBoundingClientRect();
        if (!rendered(btn, br) || br.width > 56 || br.height > 56 || br.width < 16) continue;
        const card = btn.closest('[class*="card"], article');
        const img = card ? card.querySelector('img') : null;
        if (!img) continue;
        const ir = img.getBoundingClientRect();
        if (!rendered(img, ir) || ir.width < 80 || ir.height < 80) continue;
        const ix = Math.min(br.right, ir.right) - Math.max(br.left, ir.left);
        const iy = Math.min(br.bottom, ir.bottom) - Math.max(br.top, ir.top);
        if (ix >= br.width * 0.5 && iy >= br.height * 0.5) {
          const bsel = selectorOf(btn);
          push({
            ruleId: 'mobile-card-float-icon',
            severity: 'warning',
            selector: bsel,
            details: 'Floating icon control ' + bsel + ' sits over card image on mobile (' + vw + 'px), obstructing media/tap target',
            rect: rectOf(br),
            measured: { width: Math.round(br.width), height: Math.round(br.height), viewportWidth: vw },
          }, 'card-float|' + bsel);
        }
      }
    } catch (e) {}
  }

  // ---- floating widgets over content ----
  function floatingWidgets() {
    const out = [];
    const seen = new Set();
    const all = document.body ? document.body.getElementsByTagName('*') : [];
    const addIfEligible = (el) => {
      if (!el || seen.has(el)) return;
      const r = el.getBoundingClientRect();
      if (!rendered(el, r) || ancestorOpacity(el) < 0.05) return;
      if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return;
      const share = (r.width * r.height) / (vw * vh);
      if (share > L.floatingMaxViewportShare || r.width > vw * L.floatingMaxWidthShare) return;
      seen.add(el);
      out.push(el);
    };
    for (let i = 0; i < all.length && i < 8000; i++) {
      const el = all[i];
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed') continue;
      if (isPreviewChrome(el) || hiddenFromAt(el)) continue;
      if (el.matches('dialog, [role="dialog"], [aria-modal="true"]')) continue;
      // Only the outermost fixed box counts; its fixed descendants move with it.
      let nested = false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (getComputedStyle(p).position === 'fixed') { nested = true; break; }
      }
      if (nested) continue;
      if (cs.pointerEvents === 'none') {
        // Wrapper containers like '.float-stack { position:fixed; pointer-events:none }' hold
        // interactive children with 'pointer-events:auto'; grade those visible children directly.
        const kids = el.querySelectorAll('a[href], button, [role="button"], [class*="float"], [class*="chat"], [class*="zalo"], [class*="back-to-top"], [class*="btt"]');
        for (let ki = 0; ki < kids.length && ki < 20; ki++) {
          const kid = kids[ki];
          if (getComputedStyle(kid).pointerEvents === 'none') continue;
          if (Array.from(seen).some((w) => w.contains(kid))) continue;
          addIfEligible(kid);
        }
        continue;
      }
      addIfEligible(el);
    }
    return out;
  }
  function contentUnder(widget, wr) {
    const hits = [];
    const nodes = document.querySelectorAll(CONTROL + ', img, h1,h2,h3,h4,h5,h6,p,li,span,label,strong,em,b,dt,dd,td,th,div');
    if (nodes.length > 6000 && !truncatedReasons.includes('widget scan capped at 6000 candidates')) truncatedReasons.push('widget scan capped at 6000 candidates');
    for (let i = 0; i < nodes.length && i < 6000; i++) {
      const el = nodes[i];
      if (widget.contains(el) || el.contains(widget) || isPreviewChrome(el) || hiddenFromAt(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.right <= wr.left || r.left >= wr.right || r.bottom <= wr.top || r.top >= wr.bottom) continue;
      if (!rendered(el, r) || visuallyHidden(el, r)) continue;
      const isImg = el.tagName === 'IMG';
      if (isImg && (r.width < 60 || r.height < 60)) continue;
      // An entire control is clickable, including its blank padding. A paragraph's trailing
      // whitespace isn't content. Test each actual line, never a union across a ragged edge.
      const isControl = el.matches(CONTROL);
      if (!isControl && el.closest(CONTROL)) continue;
      const fragments = [];
      let text = '';
      if (isControl || isImg) {
        fragments.push(r);
        text = el.innerText || el.getAttribute('aria-label') || el.getAttribute('alt') || '';
      } else {
        for (const n of el.childNodes) {
          if (n.nodeType !== 3 || !n.nodeValue.trim()) continue;
          text += n.nodeValue;
          for (const q of textRects(n)) fragments.push(q);
        }
      }
      for (const q of fragments) {
        const il = Math.max(wr.left, q.left, 0);
        const it = Math.max(wr.top, q.top, 0);
        const ix = Math.min(q.right, wr.right, vw) - il;
        const iy = Math.min(q.bottom, wr.bottom, vh) - it;
        if (ix < L.overlapMinPx || iy < L.overlapMinPx) continue;
        let hitTop = null;
        for (const fraction of [0.5, 0.2, 0.8]) {
          const stack = document.elementsFromPoint(il + ix * fraction, it + iy * fraction);
          if (stack[0] && widget.contains(stack[0]) && stack.some((item) => el.contains(item))) { hitTop = stack[0]; break; }
        }
        if (!hitTop) continue;
        hits.push({ el, text: text.trim(), isControl, ix, iy, paints: paintsAt(hitTop, widget) });
        break;
      }
    }
    return hits;
  }
  const startX = window.scrollX;
  const startY = window.scrollY;
  const html = document.documentElement;
  const priorBehavior = html.style.scrollBehavior;
  const maxY = Math.max(0, (document.scrollingElement || html).scrollHeight - vh);
  const positions = OPTS.skipFloating
    ? []
    : OPTS.skipPageEnd
      ? [startY]
      : maxY < 8
        ? [0]
        : maxY > vh * 1.5
          ? [0, Math.round(maxY * 0.5), maxY]
          : [0, maxY];
  if (positions.length) { markMeasured('floating-widget-overlap'); markMeasured('invisible-click-blocker'); }
  // A marketing popup (pop-sale, fake-order, social-proof, [data-auto-show]) that is fixed but
  // not painted yet is waiting for its timer. Interactive feedback toasts (role="status"/.toast)
  // only appear on user clicks and must NOT trigger a 9s idle wait on every route.
  const TIMED_NAME = /pop-?sale|pop-?noti|fake-?order|social-?proof/i;
  const latentTimedWidgets = () => {
    const out = [];
    const all = document.body ? document.body.getElementsByTagName('*') : [];
    for (let i = 0; i < all.length && i < 8000; i++) {
      const el = all[i];
      const cs = csOf(el);
      if (cs.position !== 'fixed' || isPreviewChrome(el)) continue;
      if (el.matches('dialog, [role="dialog"], [aria-modal="true"]')) continue;
      const name = el.tagName + ' ' + (el.getAttribute('id') || '') + ' ' + (typeof el.className === 'string' ? el.className : '');
      const isAutoShow = el.hasAttribute('data-auto-show');
      if (!isAutoShow && !TIMED_NAME.test(name)) continue;
      let nested = false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (csOf(p).position === 'fixed') { nested = true; break; }
      }
      if (nested || !(el.textContent || '').trim() && !el.querySelector('img, a, button')) continue;
      const box = el.getBoundingClientRect();
      if (box.width * box.height > 0 && (box.width * box.height > vw * vh * L.floatingMaxViewportShare || box.width > vw * L.floatingMaxWidthShare)) continue;
      if (!paintedNow(el)) out.push(el);
    }
    return out;
  };
  const paintedNow = (el) => {
    styleCache.clear();
    const r = el.getBoundingClientRect();
    return rendered(el, r) && ancestorOpacity(el) >= 0.05 && r.right > 0 && r.bottom > 0 && r.left < vw && r.top < vh;
  };
  const latent = positions.length > 1 && OPTS.timedWidgetWaitMs > 0 ? latentTimedWidgets() : [];
  if (latent.length) stats.timedWidgets = { latent: latent.length, appeared: 0, waitedMs: 0, selectors: latent.slice(0, 5).map(selectorOf) };
  const whereOf = (y) => (y === 0 ? 'page top' : y >= maxY ? 'page end' : 'scroll position ' + Math.round(y));
  const positionOf = (y) => (y === 0 ? 'top' : y >= maxY ? 'end' : 'current');
  const scanFloatingAt = (y) => {
    styleCache.clear();
    stats.scrollPositions++;
    const widgets = floatingWidgets();
    stats.floatingWidgets = Math.max(stats.floatingWidgets, widgets.length);
    for (const widget of widgets) {
      const wr = widget.getBoundingClientRect();
      const wsel = selectorOf(widget);
      for (const hit of contentUnder(widget, wr)) {
        const csel = selectorOf(hit.el);
        const where = whereOf(y);
        const covered = (hit.isControl ? 'control ' : hit.el.tagName === 'IMG' ? 'image ' : 'text ') + csel + (hit.text ? ' "' + hit.text.slice(0, 40) + '"' : '');
        const size = ' (' + Math.round(hit.ix) + 'x' + Math.round(hit.iy) + 'px)';
        push({
          ruleId: hit.paints ? 'floating-widget-overlap' : 'invisible-click-blocker',
          severity: 'warning',
          selector: wsel,
          details: hit.paints
            ? 'Floating widget ' + wsel + ' covers ' + covered + ' at ' + where + size
            : 'Transparent fixed layer ' + wsel + ' sits on top of ' + covered + ' at ' + where + size + ': the content is visible but clicks land on the invisible layer',
          rect: rectOf(wr),
          measured: { coveredSelector: csel, coveredText: hit.text.slice(0, 80), coveredIsControl: hit.isControl, overlapPx: { x: Math.round(hit.ix), y: Math.round(hit.iy) }, scrollPosition: positionOf(y), widgetPaintsAtPoint: hit.paints },
        }, 'float|' + wsel + '|' + csel + '|' + positionOf(y));
      }
    }
  };
  const restoreScroll = () => {
    if (window.scrollX !== startX || window.scrollY !== startY) window.scrollTo(startX, startY);
    html.style.scrollBehavior = priorBehavior;
  };
  const result = () => {
    try { finalizeVitality(); } catch (e) {}
    return {
      measured: true,
      viewport: { width: vw, height: vh },
      mobile: mobile,
      findings: findings,
      stats: Object.assign(stats, { durationMs: Date.now() - started, truncated: truncatedReasons.length > 0, truncatedReasons: truncatedReasons }, rulesReport()),
    };
  };
  if (!pendingDividers.length && !latent.length && !positions.some((y) => y !== window.scrollY)) {
    for (const y of positions) scanFloatingAt(y);
    const pendingHover = hoverPass();
    return pendingHover && typeof pendingHover.then === 'function' ? pendingHover.then(result) : result();
  }
  // A scroll reaches the page's IntersectionObserver and scroll handlers only on the following
  // frames, so a widget the page hides when the footer comes into view is still painted in the
  // task that scrolled. Two frames let it react; then any finite transition or animation on a
  // fixed layer (a toast sliding out, or in) runs to its end state before the widget is graded.
  // Both waits are bounded because background tabs throttle frames and timers.
  const frame = () => {
    const wait = Promise.withResolvers();
    requestAnimationFrame(() => wait.resolve());
    return wait.promise;
  };
  const delay = (ms) => {
    const wait = Promise.withResolvers();
    setTimeout(wait.resolve, ms);
    return wait.promise;
  };
  const inFixedLayer = (node) => {
    for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (getComputedStyle(cur).position === 'fixed') return true;
    }
    return false;
  };
  const fixedLayerMotion = () => {
    if (typeof document.getAnimations !== 'function') return [];
    return document.getAnimations().filter((a) => {
      if (a.playState !== 'running' || !a.effect || !a.effect.target) return false;
      // Ignore CSS Scroll-Driven Animations (ScrollTimeline / ViewTimeline) so progress bars do not stall settle.
      if (a.timeline && typeof document.timeline !== 'undefined' && a.timeline !== document.timeline) return false;
      const end = a.effect.getComputedTiming().endTime;
      return Number.isFinite(end) && inFixedLayer(a.effect.target);
    });
  };
  const settle = async () => {
    await Promise.race([frame().then(frame), delay(250)]);
    const motion = fixedLayerMotion();
    if (motion.length) await Promise.race([Promise.all(motion.map((a) => a.finished.catch(() => undefined))), delay(1000)]);
  };
  const awaitTimedWidget = async () => {
    // The first stop (one viewport down) arms popups that wait for a first scroll and stays clear
    // of the footer, which several themes use as the signal to put the popup away. A theme that
    // also keeps the popup hidden while it would cover content may never show it at one stop, so
    // the wait moves through a few stops before concluding the popup did not appear.
    const stops = [Math.min(maxY, vh), Math.round(maxY * 0.4), Math.round(maxY * 0.65), 0].filter((y, i, all) => all.indexOf(y) === i);
    const dwellMs = Math.max(1500, Math.floor(OPTS.timedWidgetWaitMs / stops.length));
    const t0 = Date.now();
    let at = -1;
    let shownAt = null;
    while (Date.now() - t0 < OPTS.timedWidgetWaitMs) {
      const next = Math.min(stops.length - 1, Math.floor((Date.now() - t0) / dwellMs));
      if (next !== at) {
        at = next;
        if (window.scrollY !== stops[at]) window.scrollTo(startX, stops[at]);
      }
      if (latent.some(paintedNow)) { shownAt = window.scrollY; break; }
      await delay(200);
    }
    stats.timedWidgets.waitedMs = Date.now() - t0;
    await settle();
    const shown = latent.filter(paintedNow);
    stats.timedWidgets.appeared = shown.length;
    if (!shown.length) {
      truncatedReasons.push('timed widget ' + stats.timedWidgets.selectors.join(', ') + ' stayed hidden for ' + OPTS.timedWidgetWaitMs + 'ms across ' + stops.length + ' scroll positions, so its overlap was not graded');
      return [];
    }
    return [shownAt === null ? window.scrollY : shownAt, ...stops.filter((y) => y !== 0)];
  };
  return (async () => {
    html.style.scrollBehavior = 'auto';
    try {
      await hoverPass();
      for (const line of pendingDividers) {
        if (!line.isConnected) continue;
        const r = line.getBoundingClientRect();
        // View timelines can be only partly drawn even *inside* the viewport. An
        // IntersectionObserver can also start a transition after the first paint.
        window.scrollTo(startX, Math.max(0, window.scrollY + r.top - vh / 3));
        // A background ViewTimeline can deliver its next frame a second later.
        // Wait for a real width, not a guessed transform or a fixed number of frames.
        const scrollDriven = line.getAnimations().some((a) => a.timeline && a.timeline !== document.timeline);
        const budget = scrollDriven ? 1250 : 350;
        const deadline = performance.now() + budget;
        const timeout = delay(budget);
        const target = line.offsetWidth;
        while (line.isConnected && line.getBoundingClientRect().width < target - 3) {
          if (performance.now() >= deadline) break;
          const motion = line.getAnimations().filter((a) => a.playState === 'running' &&
            a.timeline === document.timeline && Number.isFinite(a.effect?.getComputedTiming().endTime));
          if (motion.length) {
            await Promise.race([Promise.allSettled(motion.map((a) => a.finished)), delay(1000)]);
            break;
          }
          await Promise.race([frame(), timeout]);
        }
        if (!line.isConnected) continue;
        if (scrollDriven && line.getBoundingClientRect().width < target - 3) {
          truncatedReasons.push('scroll-driven divider did not fully reveal: ' + selectorOf(line));
        }
        reviewDivider(line, false);
      }
      const timedStops = latent.length ? await awaitTimedWidget() : [];
      const stops = [...timedStops, ...positions].filter((y, i, all) => all.indexOf(y) === i);
      for (const y of stops) {
        if (window.scrollY !== y) {
          window.scrollTo(startX, y);
          await settle();
        }
        scanFloatingAt(y);
      }
    } finally {
      restoreScroll();
    }
    return result();
  })();
})()`;
  }

  /** Shape guard for a value returned by the in-page script. */
  public static normalize(raw: unknown): VisualQualityScanResult {
    const empty: VisualQualityScanResult = {
      measured: false,
      viewport: { width: 0, height: 0 },
      mobile: false,
      findings: [],
      stats: { textElementsChecked: 0, contrastIndeterminate: 0, controlsChecked: 0, floatingWidgets: 0, scrollPositions: 0, durationMs: 0, truncated: false, truncatedReasons: [], measuredRules: [], unmeasuredRules: [] },
    };
    if (!raw || typeof raw !== 'object') return { ...empty, error: 'SCAN_RETURNED_NO_OBJECT' };
    const r = raw as Partial<VisualQualityScanResult>;
    if (r.measured !== true || !Array.isArray(r.findings) || !r.stats) {
      return { ...empty, ...(typeof r.error === 'string' ? { error: r.error } : { error: 'SCAN_SHAPE_INVALID' }) };
    }
    const stats = r.stats as VisualQualityStats;
    return { ...(r as VisualQualityScanResult), stats: { ...stats, measuredRules: stats.measuredRules ?? [], unmeasuredRules: stats.unmeasuredRules ?? [] } };
  }
}
