/**
 * AntiFan Browser Desktop — Image Frame Scanner
 *
 * Deterministic in-page measurements of how a loaded <img> sits in its frame:
 *  - image-crop:    object-fit: cover hides more than 8% of the picture (rendered box and source
 *                   aspect ratios disagree), so the shopper sees a cut-off product or face.
 *  - image-low-res: the browser draws the image file larger than its own pixels: the object-fit-aware
 *                   scale from file pixels to the content box, times devicePixelRatio (capped at
 *                   lowResMaxDpr), is at least lowResWarnUpscale (warning) or lowResCriticalUpscale
 *                   (critical). File pixels come from a decode of currentSrc, because naturalWidth
 *                   of a srcset/<picture> candidate is divided by its density descriptor.
 *  - image-distorted: object-fit: fill (the <img> default) draws the picture in a box whose aspect
 *                   ratio differs from the file's by more than 6%, so the picture is stretched or
 *                   squashed (logo squeezed by a flex-shrunk parent, width/height forced separately).
 *
 * Images that have not finished loading are counted in stats.imagesPending and not graded: a
 * missing natural size is a loading state, never a defect of the frame. A lazy placeholder (a tiny
 * or data: image whose real URL still sits in data-src/data-srcset) is pending too. Parked boxes
 * (closed drawers), visually hidden images and platform preview chrome are skipped. image-crop and
 * image-distorted report `warning`; image-low-res reports `critical` past the critical upscale.
 * Whether a finding may fail a run is the QA workflow profile's decision.
 */
import { PLATFORM_PREVIEW_CHROME } from '../platform-preview-chrome';

export const IMAGE_FRAME_RULE_IDS = ['image-crop', 'image-low-res', 'image-distorted', 'image-lcp-lazy', 'image-unsized'] as const;

export type ImageFrameRuleId = (typeof IMAGE_FRAME_RULE_IDS)[number];

export interface ImageFrameFinding {
  ruleId: ImageFrameRuleId;
  severity: 'warning' | 'critical';
  selector: string;
  details: string;
  rect?: { x: number; y: number; w: number; h: number };
  measured?: Record<string, unknown>;
  occurrences?: number;
}

export interface ImageFrameStats {
  imagesChecked: number;
  imagesPending: number;
  unloadedLazyImagesCount?: number;
  pendingBelowFoldCount?: number;
  pendingRatio?: number;
  durationMs: number;
  truncated: boolean;
  truncatedReasons: string[];
  measuredRules: string[];
  unmeasuredRules: string[];
}

export interface ImageFrameScanResult {
  measured: boolean;
  viewport: { width: number; height: number };
  findings: ImageFrameFinding[];
  stats: ImageFrameStats;
  error?: string;
}

export interface ImageFrameScanOptions {
  /** Restrict the scan to this subtree. */
  scopeSelector?: string;
  /**
   * Wait up to this long for in-scope images that are still loading before measuring (an overlay
   * that just opened starts its lazy images only now). 0 or absent: measure at once, synchronously.
   */
  awaitImagesMs?: number;
  /**
   * When true, flip native `loading="lazy"` images (and data-src lazy stubs) to eager and wait
   * up to `awaitImagesMs` (default 3500ms) for them to decode before grading, preventing false
   * passes on unloaded below-the-fold imagery.
   */
  warmLazy?: boolean;
}

export const IMAGE_FRAME_LIMITS = Object.freeze({
  maxImages: 1500,
  maxFindingsPerRule: 40,
  minBoxPx: 32,
  maxCropShare: 0.08,
  maxAspectDistortion: 0.06,
  /** image-low-res grades only content images whose larger content-box side is at least this wide (icons, avatars and thumbnails below it are out of scope). */
  lowResMinBoxPx: 120,
  /** Device pixels per file pixel at which an image reads soft: Lighthouse image-size-responsive fails a file under 75% of the needed size (1 / 0.75). */
  lowResWarnUpscale: 1.33,
  /** Each file pixel spread over three or more device pixels (1.75^2): visibly smeared; a 160px file in a 215x286 cover card reads 1.79x. */
  lowResCriticalUpscale: 1.75,
  /** Screens denser than this are not expected to get matching files (Lighthouse caps the expected density at 2 as well). */
  lowResMaxDpr: 2,
  /** Placeholder files (1x1 gifs, blur stubs) are at most this many pixels on their larger side. */
  placeholderMaxPx: 16,
});

export class ImageFrameScanner {
  public static getBrowserScanScript(options: ImageFrameScanOptions = {}): string {
    const scopeSelector = typeof options.scopeSelector === 'string' && options.scopeSelector.trim() ? options.scopeSelector.trim() : null;
    const opts = JSON.stringify({ scopeSelector });
    const limits = JSON.stringify(IMAGE_FRAME_LIMITS);
    const allRules = JSON.stringify(IMAGE_FRAME_RULE_IDS);
    const warmLazy = options.warmLazy === true;
    const awaitMs = typeof options.awaitImagesMs === 'number' && Number.isFinite(options.awaitImagesMs)
      ? Math.max(0, Math.min(5000, Math.round(options.awaitImagesMs)))
      : (warmLazy ? 3500 : 0);
    const scan = ImageFrameScanner.scanExpression(opts, limits, allRules);
    if (awaitMs === 0 && !warmLazy) return scan;
    return `(async () => {
  let root = document.body;
  try { if (${JSON.stringify(scopeSelector)}) root = document.querySelector(${JSON.stringify(scopeSelector)}); } catch (e) { root = null; }
  const imgs = root ? Array.from(root.querySelectorAll('img')) : [];
  if (${JSON.stringify(warmLazy)}) {
    for (const img of imgs) {
      try {
        if (img.loading === 'lazy' || img.getAttribute('loading') === 'lazy') {
          img.loading = 'eager';
          img.setAttribute('loading', 'eager');
        }
        if ((!img.currentSrc || img.naturalWidth === 0 || img.src.startsWith('data:')) && img.getAttribute('data-src')) {
          const ds = img.getAttribute('data-src');
          if (ds && !ds.startsWith('data:')) img.setAttribute('src', ds);
        }
      } catch (e) {}
    }
  }
  const loading = imgs.filter((img) => !img.complete || img.naturalWidth === 0);
  if (loading.length && ${awaitMs} > 0) await Promise.race([Promise.all(loading.map((img) => (typeof img.decode === 'function' ? img.decode() : Promise.resolve()).catch(() => undefined))), new Promise((resolve) => setTimeout(resolve, ${awaitMs}))]);
  return ${scan};
})()`;
  }

  private static scanExpression(opts: string, limits: string, allRules: string): string {
    return `(() => {
  const OPTS = ${opts};
  const L = ${limits};
  const ALL_RULES = ${allRules};
  const started = Date.now();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const PREVIEW_CHROME = ${JSON.stringify(`${PLATFORM_PREVIEW_CHROME}, [data-antifan-override]`)};
  const findings = [];
  const counts = {};
  const truncatedReasons = [];
  const stats = { imagesChecked: 0, imagesPending: 0, unloadedLazyImagesCount: 0, pendingBelowFoldCount: 0, pendingRatio: 0 };
  const merged = new Map();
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
  function rendered(el, r) {
    if (!r || r.width <= 0 || r.height <= 0) return false;
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0;
  }
  function visuallyHidden(r) { return r.width <= 1 || r.height <= 1; }
  function offCanvas(r) { return r.right <= 0 || r.left >= vw || r.bottom + window.scrollY <= 0; }
  const DPR = window.devicePixelRatio || 1;
  const GRADE_DPR = Math.min(DPR, L.lowResMaxDpr);
  // Haravan CDN size suffixes and the larger side each one serves (never past the original file).
  const CDN_SIZES = [['pico', 16], ['icon', 32], ['thumb', 50], ['small', 100], ['compact', 160], ['medium', 240], ['large', 480], ['grande', 600], ['1024x1024', 1024], ['2048x2048', 2048]];
  let unsizedResponsive = 0;
  function absUrl(u) { try { return new URL(u, location.href).href; } catch (e) { return u; } }
  // A lazy loader's stand-in (1x1 gif, data: stub, blur preview) is a loading state, not the image.
  function lazyPlaceholder(img, src, nw, nh) {
    if (Math.max(nw, nh) <= L.placeholderMaxPx) return true;
    const lazySrc = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original') || img.getAttribute('data-srcset');
    if (!lazySrc) return false;
    if (src.startsWith('data:')) return true;
    const cls = typeof img.className === 'string' ? img.className : '';
    const first = lazySrc.trim().split(/[\\s,]+/)[0];
    return /(?:^|\\s)lazy(?:load|loading)?(?:\\s|$)/.test(cls) && !/lazyloaded|is-loaded/.test(cls) && !!first && absUrl(first) !== src;
  }
  // naturalWidth of a srcset or <picture> candidate is divided by its density descriptor, so the
  // file's own pixels are read from a decode of currentSrc (served synchronously from the memory cache).
  function filePixels(img, src, nw, nh) {
    const responsive = img.hasAttribute('srcset') || (img.parentElement && img.parentElement.tagName === 'PICTURE');
    if (!responsive) return { w: nw, h: nh, from: 'natural' };
    try {
      const probe = new Image();
      if (img.crossOrigin) probe.crossOrigin = img.crossOrigin;
      probe.src = src;
      if (probe.complete && probe.naturalWidth > 0 && probe.naturalHeight > 0) return { w: probe.naturalWidth, h: probe.naturalHeight, from: 'decoded' };
    } catch (e) {}
    return null;
  }
  function sizeHint(img, src, fw, fh, needW, needLong) {
    const m = /_(pico|icon|thumb|small|compact|medium|large|grande|1024x1024|2048x2048|master)\\.(?:jpe?g|png|gif|webp|avif)(?:[?#]|$)/i.exec(src);
    if (m) {
      const key = m[1].toLowerCase();
      const hit = CDN_SIZES.find((s) => s[0] === key);
      if (!hit || Math.max(fw, fh) < hit[1] * 0.95) return 'the source file itself is only ' + fw + 'x' + fh + 'px (the CDN serves the original when it is smaller than _' + key + '); upload a larger original';
      const next = CDN_SIZES.find((s) => s[1] >= needLong);
      return '_' + key + ' (' + hit[1] + 'px) is too small for this box; use ' + (next ? '_' + next[0] : '_2048x2048') + ' or a srcset with a >= ' + needW + 'w candidate';
    }
    const asked = /_(\\d{2,4})x\\d*(?:@\\dx)?\\.(?:jpe?g|png|gif|webp|avif)(?:[?#]|$)/i.exec(src) || /[?&]width=(\\d{2,4})(?:&|$)/i.exec(src);
    if (asked) return 'the URL asks for ' + asked[1] + 'px; ask for >= ' + needW + 'px or add a srcset';
    return img.hasAttribute('srcset') ? 'no srcset candidate reaches ' + needW + 'px for this box' : 'no srcset; serve a >= ' + needW + 'px wide file or add a srcset';
  }
  const scope = (() => {
    if (!OPTS.scopeSelector) return document.body || document.documentElement;
    try { return document.querySelector(OPTS.scopeSelector) || null; } catch (e) { return null; }
  })();
  const report = () => ({ measuredRules: ALL_RULES.slice(), unmeasuredRules: [] });
  if (!scope) {
    return { measured: false, viewport: { width: vw, height: vh }, findings: [], stats: Object.assign(stats, { durationMs: Date.now() - started, truncated: false, truncatedReasons: [], measuredRules: [], unmeasuredRules: ALL_RULES.slice() }), error: 'SCOPE_NOT_FOUND' };
  }
  const images = scope.querySelectorAll('img');
  for (let i = 0; i < images.length; i++) {
    if (i >= L.maxImages) { truncatedReasons.push('image scan capped at ' + L.maxImages + ' images'); break; }
    const img = images[i];
    try {
      if (img.closest(PREVIEW_CHROME) || img.closest('[aria-hidden="true"]')) continue;
      const r = img.getBoundingClientRect();
      if (!rendered(img, r) || visuallyHidden(r) || offCanvas(r)) continue;
      if (r.width < L.minBoxPx || r.height < L.minBoxPx) continue;
      const nw = img.naturalWidth;
      const nh = img.naturalHeight;
      const isLazyAttr = img.loading === 'lazy' || img.getAttribute('loading') === 'lazy' || Boolean(img.getAttribute('data-src') || img.getAttribute('data-lazy-src'));
      if (!img.complete || !(nw > 0) || !(nh > 0)) {
        stats.imagesPending++;
        if (isLazyAttr) stats.unloadedLazyImagesCount++;
        if (r.top >= vh) stats.pendingBelowFoldCount++;
        continue;
      }
      const src = String(img.currentSrc || img.src || '');
      if (/\\.svg(?:[?#]|$)/i.test(src) || src.startsWith('data:image/svg')) continue;
      if (lazyPlaceholder(img, src, nw, nh)) {
        stats.imagesPending++;
        stats.unloadedLazyImagesCount++;
        if (r.top >= vh) stats.pendingBelowFoldCount++;
        continue;
      }
      stats.imagesChecked++;
      const cs = getComputedStyle(img);
      const sel = selectorOf(img);
      // image-lcp-lazy: large above-the-fold hero/LCP image marked loading="lazy" hurts LCP.
      if ((img.loading === 'lazy' || img.getAttribute('loading') === 'lazy') && r.top >= 0 && r.top < vh * 0.85 && r.width * r.height >= 40000) {
        push({
          ruleId: 'image-lcp-lazy',
          severity: 'warning',
          selector: sel,
          details: 'Above-the-fold image ' + sel + ' (' + Math.round(r.width) + 'x' + Math.round(r.height) + 'px) uses loading="lazy", delaying LCP',
          rect: rectOf(r),
          measured: { width: Math.round(r.width), height: Math.round(r.height), topPx: Math.round(r.top) },
        }, 'lcp-lazy|' + sel);
      }
      // image-unsized: large content image on live HTTP pages missing explicit width/height and aspect-ratio (CLS risk).
      if (/^https?:/i.test(location.protocol || '') && !img.hasAttribute('width') && !img.hasAttribute('height') && (!cs.aspectRatio || cs.aspectRatio === 'auto') && r.width >= 240 && r.height >= 160 && cs.position !== 'absolute' && cs.position !== 'fixed') {
        push({
          ruleId: 'image-unsized',
          severity: 'warning',
          selector: sel,
          details: 'Image ' + sel + ' (' + Math.round(r.width) + 'x' + Math.round(r.height) + 'px) omits HTML width/height attributes and CSS aspect-ratio (CLS risk)',
          rect: rectOf(r),
          measured: { width: Math.round(r.width), height: Math.round(r.height), naturalWidth: nw, naturalHeight: nh },
        }, 'unsized|' + sel);
      }
      const cw = r.width - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0) - (parseFloat(cs.borderLeftWidth) || 0) - (parseFloat(cs.borderRightWidth) || 0);
      const ch = r.height - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0) - (parseFloat(cs.borderTopWidth) || 0) - (parseFloat(cs.borderBottomWidth) || 0);
      if (cs.objectFit === 'fill') {
        if (cw >= L.minBoxPx && ch >= L.minBoxPx) {
          const natRatio = nw / nh;
          const boxRatio = cw / ch;
          const skew = Math.max(boxRatio / natRatio, natRatio / boxRatio) - 1;
          if (skew > L.maxAspectDistortion) {
            const pct = Math.round(skew * 1000) / 10;
            push({
              ruleId: 'image-distorted',
              severity: 'warning',
              selector: sel,
              details: 'Image ' + sel + ' (' + nw + 'x' + nh + ', ' + Math.round(natRatio * 100) / 100 + ':1) is drawn in a ' + Math.round(cw) + 'x' + Math.round(ch) + 'px box (' + Math.round(boxRatio * 100) / 100 + ':1), stretched by ' + pct + '% with object-fit: fill',
              rect: rectOf(r),
              measured: { distortionPct: pct, naturalRatio: Math.round(natRatio * 1000) / 1000, boxRatio: Math.round(boxRatio * 1000) / 1000, naturalWidth: nw, naturalHeight: nh, boxWidth: Math.round(cw), boxHeight: Math.round(ch), maxPct: L.maxAspectDistortion * 100 },
            }, 'distort|' + sel + '|' + nw + 'x' + nh + '|' + Math.round(cw) + 'x' + Math.round(ch));
          }
        }
      }
      if (cs.objectFit === 'cover') {
        const scale = Math.max(r.width / nw, r.height / nh);
        const shownShare = Math.min(1, (r.width * r.height) / (scale * scale * nw * nh));
        const crop = 1 - shownShare;
        if (crop > L.maxCropShare) {
          const pct = Math.round(crop * 1000) / 10;
          push({
            ruleId: 'image-crop',
            severity: 'warning',
            selector: sel,
            details: 'Image ' + sel + ' (' + nw + 'x' + nh + ') is cropped by ' + pct + '% to fill its ' + Math.round(r.width) + 'x' + Math.round(r.height) + 'px frame with object-fit: cover',
            rect: rectOf(r),
            measured: { cropSharePct: pct, naturalWidth: nw, naturalHeight: nh, boxWidth: Math.round(r.width), boxHeight: Math.round(r.height), maxSharePct: L.maxCropShare * 100 },
          }, 'crop|' + sel + '|' + nw + 'x' + nh + '|' + Math.round(r.width) + 'x' + Math.round(r.height));
        }
      }
      if (Math.max(cw, ch) >= L.lowResMinBoxPx && cs.imageRendering !== 'pixelated' && cs.imageRendering !== 'crisp-edges' && !/^(?:presentation|none)$/i.test(img.getAttribute('role') || '')) {
        const file = filePixels(img, src, nw, nh);
        if (!file) {
          unsizedResponsive++;
        } else {
          const fw = file.w;
          const fh = file.h;
          const fit = cs.objectFit;
          const fillScale = Math.max(cw / fw, ch / fh);
          const containScale = Math.min(cw / fw, ch / fh);
          const scale = fit === 'cover' ? fillScale : fit === 'contain' ? containScale : fit === 'none' ? nw / fw : fit === 'scale-down' ? Math.min(nw / fw, containScale) : fillScale;
          const up = scale * GRADE_DPR;
          if (up >= L.lowResWarnUpscale) {
            const upR = Math.round(up * 100) / 100;
            const needW = Math.ceil(fw * up);
            const needLong = Math.ceil(Math.max(fw, fh) * up);
            const hint = sizeHint(img, src, fw, fh, needW, needLong);
            const shownSrc = src.startsWith('data:') ? src.slice(0, 32) + '...' : src.slice(0, 240);
            push({
              ruleId: 'image-low-res',
              severity: up >= L.lowResCriticalUpscale ? 'critical' : 'warning',
              selector: sel,
              details: 'Image ' + sel + ' is drawn ' + upR + 'x larger than its file: ' + fw + 'x' + fh + 'px fills a ' + Math.round(cw) + 'x' + Math.round(ch) + 'px box (object-fit: ' + fit + ') at DPR ' + Math.round(GRADE_DPR * 100) / 100 + ' and needs a >= ' + needW + 'px wide file; ' + hint + ' [' + shownSrc + ']',
              rect: rectOf(r),
              measured: { upscale: upR, fileWidth: fw, fileHeight: fh, fileSizeFrom: file.from, boxWidth: Math.round(cw), boxHeight: Math.round(ch), objectFit: fit, dpr: DPR, gradedDpr: GRADE_DPR, neededWidth: needW, warnAt: L.lowResWarnUpscale, criticalAt: L.lowResCriticalUpscale, src: shownSrc, hint: hint },
            }, 'lowres|' + sel + '|' + fw + 'x' + fh + '|' + Math.round(cw) + 'x' + Math.round(ch));
          }
        }
      }
    } catch (e) {}
  }
  const totalConsidered = stats.imagesChecked + stats.imagesPending;
  stats.pendingRatio = totalConsidered > 0 ? Math.round((stats.imagesPending / totalConsidered) * 1000) / 1000 : 0;
  if (unsizedResponsive > 0) truncatedReasons.push('image-low-res: ' + unsizedResponsive + ' responsive image(s) not graded because the file size of currentSrc could not be read');
  return {
    measured: true,
    viewport: { width: vw, height: vh },
    findings: findings,
    stats: Object.assign(stats, { durationMs: Date.now() - started, truncated: truncatedReasons.length > 0, truncatedReasons: truncatedReasons }, report()),
  };
})()`;
  }

  /** Shape guard for a value returned by the in-page script. */
  public static normalize(raw: unknown): ImageFrameScanResult {
    const empty: ImageFrameScanResult = {
      measured: false,
      viewport: { width: 0, height: 0 },
      findings: [],
      stats: { imagesChecked: 0, imagesPending: 0, durationMs: 0, truncated: false, truncatedReasons: [], measuredRules: [], unmeasuredRules: [...IMAGE_FRAME_RULE_IDS] },
    };
    if (!raw || typeof raw !== 'object') return { ...empty, error: 'SCAN_RETURNED_NO_OBJECT' };
    const r = raw as Partial<ImageFrameScanResult>;
    if (r.measured !== true || !Array.isArray(r.findings) || !r.stats) {
      return { ...empty, error: typeof r.error === 'string' ? r.error : 'SCAN_SHAPE_INVALID' };
    }
    const stats = r.stats as ImageFrameStats;
    return { ...(r as ImageFrameScanResult), stats: { ...stats, measuredRules: stats.measuredRules ?? [], unmeasuredRules: stats.unmeasuredRules ?? [] } };
  }
}
