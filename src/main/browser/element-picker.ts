/**
 * AntiFan Browser Desktop — Element Picker & Compact Inline Comment / Multi-Select Modal
 * 100% Parity with Antigravity Browser Element Annotation & Multi-Add Pipeline.
 */


/**
 * One "Gửi tới" option in the annotation target select. `value` is a terminal
 * session id, or the literal 'auto' resolver entry (route by site URL).
 * `disabled` marks a parked (sleeping/exited) terminal: shown for visibility,
 * never a deliverable target.
 */
export interface AnnotationTargetOption {
  value: string;
  label: string;
  selected: boolean;
  disabled?: boolean;
}

/**
 * Grouped annotation target menu: 'auto' plus folder-less sessions as flat
 * options (first-seen order), then one optgroup per canonical folder (groups
 * ordered by first appearance of each folder). Sessions whose projection lacks
 * `folderKey` degrade to the flat list, so the select stays a single ungrouped
 * menu when folder fields are absent.
 */
export interface AnnotationTargetMenu {
  /** Resolved select value: the tab's own persisted choice, else 'auto'. */
  selectedValue: string;
  /** Flat options: 'auto' first, then sessions without a folderKey. */
  options: AnnotationTargetOption[];
  groups: Array<{ label: string; options: AnnotationTargetOption[] }>;
  /** Running, non-split rows — the only values a pick may legitimately dispatch to. */
  deliverableCount: number;
}

/**
 * Builds the "Gửi tới" select menu from SessionSummary-like rows. Pure and
 * self-contained on purpose: the same declaration is unit-tested in Node and
 * injected into the page by interpolating `buildAnnotationTargetMenu.toString()`
 * into ELEMENT_PICKER_SCRIPT, so the body must never reference module scope.
 * `requestedId` is the tab's own persisted choice; a stale or absent value
 * resolves to 'auto' — no other selection memory exists.
 */
export function buildAnnotationTargetMenu(sessions: unknown, requestedId: unknown): AnnotationTargetMenu {
  interface TargetRow {
    id: string;
    name?: string;
    displayLabel?: string;
    folderKey?: string;
    folderLabel?: string;
    state?: string;
  }
  const pickRow = (row: unknown): TargetRow | undefined => {
    if (!row || typeof row !== 'object') return undefined;
    // Probed field-by-field: untrusted payload rows narrow to unknown members.
    const rec = row as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id : '';
    if (!id) return undefined;
    return {
      id,
      name: typeof rec.name === 'string' ? rec.name : undefined,
      displayLabel: typeof rec.displayLabel === 'string' ? rec.displayLabel : undefined,
      folderKey: typeof rec.folderKey === 'string' ? rec.folderKey : undefined,
      folderLabel: typeof rec.folderLabel === 'string' ? rec.folderLabel : undefined,
      state: typeof rec.state === 'string' ? rec.state : undefined,
    };
  };
  const list: TargetRow[] = [];
  if (Array.isArray(sessions)) {
    for (const row of sessions) {
      const parsed = pickRow(row);
      if (parsed) list.push(parsed);
    }
  }
  // Selection validity is judged on running rows only: parked or dead rows stay
  // visible (disabled below) but can never be a remembered or dispatchable
  // target — a row without a live shell can only respawn a bare prompt, which
  // is exactly where a queued prompt used to vanish.
  const deliverableIds = list.filter((s) => s.state === undefined || s.state === 'running').map((s) => s.id);
  const selected = typeof requestedId === 'string' && requestedId && (requestedId === 'auto' || deliverableIds.includes(requestedId))
    ? requestedId
    : 'auto';
  const options: AnnotationTargetOption[] = [
    { value: 'auto', label: 'Tự động (theo site URL)', selected: selected === 'auto' },
  ];
  const groups: Array<{ label: string; options: AnnotationTargetOption[] }> = [];
  const groupIndex = new Map<string, { label: string; options: AnnotationTargetOption[] }>();
  for (const s of list) {
    const dormant = s.state !== undefined && s.state !== 'running';
    const option: AnnotationTargetOption = {
      value: s.id,
      // A non-running row names its own state: 💤 parked, ✕ dead. The marker is
      // why the menu is honest — an all-parked list must not look like a live
      // target set, and a row that cannot receive must not look selectable.
      label: (s.displayLabel || s.name || s.id) + (dormant ? (s.state === 'sleeping' ? ' 💤' : ' ✕') : ''),
      selected: !dormant && s.id === selected,
      ...(dormant ? { disabled: true } : {}),
    };
    if (!s.folderKey) {
      options.push(option);
      continue;
    }
    let group = groupIndex.get(s.folderKey);
    if (!group) {
      group = { label: s.folderLabel || s.folderKey, options: [] };
      groupIndex.set(s.folderKey, group);
      groups.push(group);
    }
    group.options.push(option);
  }
  return { selectedValue: selected, options, groups, deliverableCount: deliverableIds.length };
}
export const ELEMENT_PICKER_SCRIPT = `(() => {
  if (window.__antifanPickerActive) return;
  window.__antifanPickerActive = true;

  const OVERLAY_ID = 'antifan-inspect-overlay';
  const BADGE_ID = 'antifan-inspect-badge';
  const MODAL_ID = 'antifan-comment-modal';
  const MULTI_BAR_ID = 'antifan-multi-dock';
  const PIN_CLASS = 'antifan-element-pin';

  let pickedList = [];
  let isMultiMode = false;
  let currentTarget = null;
  let isModalOpen = false;
  let isSubmitting = false;
  let hoverRafId = null;
  let lastHoverEl = null;
  let lastHoverRect = null;
  let pendingHoverEvent = null;
  let lastClickTime = 0;

  const cleanup = () => {
    if (hoverRafId !== null) {
      cancelAnimationFrame(hoverRafId);
      hoverRafId = null;
    }
    pendingHoverEvent = null;
    lastHoverEl = null;
    lastHoverRect = null;

    window.removeEventListener('pointermove', onHover, true);
    window.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('pointerup', onPointerUp, true);
    window.removeEventListener('touchmove', onTouchMove, true);
    window.removeEventListener('touchstart', onTouchStart, true);
    window.removeEventListener('touchend', onTouchEnd, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKey, true);

    document.querySelectorAll('#' + MODAL_ID + ', #' + OVERLAY_ID + ', #' + BADGE_ID + ', #' + MULTI_BAR_ID + ', .' + PIN_CLASS).forEach((el) => {
      try { el.remove(); } catch {}
    });

    if (document.documentElement) document.documentElement.style.cursor = '';
    window.__antifanPickerActive = false;
    isModalOpen = false;
    isSubmitting = false;
  };
  window.__antifanPickerCleanup = cleanup;
  const publishPick = (data) => {
    cleanup();
    window.__antifanPick = data;
    try {
      window.dispatchEvent(new CustomEvent('antifan-pick-event', { detail: data }));
    } catch {}
  };
  const prevent = (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (e && e.stopPropagation) e.stopPropagation();
  };

  const isInteractiveUiEvent = (e) => {
    if (!e) return false;
    const modal = document.getElementById(MODAL_ID);
    const multiDock = document.getElementById(MULTI_BAR_ID);
    const path = (e.composedPath && typeof e.composedPath === 'function') ? e.composedPath() : [];
    if (modal && (modal === e.target || modal.contains(e.target) || path.includes(modal))) return true;
    if (multiDock && (multiDock === e.target || multiDock.contains(e.target) || path.includes(multiDock))) return true;
    if (e.target && e.target.nodeType === 1) {
      const el = e.target;
      if (el.id === MODAL_ID || el.id === MULTI_BAR_ID || (el.closest && (el.closest('#' + MODAL_ID) || el.closest('#' + MULTI_BAR_ID)))) {
        return true;
      }
    }
    return false;
  };

  const onKey = (e) => {
    if (e.key === 'Escape') {
      prevent(e);
      const modal = document.getElementById(MODAL_ID);
      if (modal) {
        try { if (typeof modal.close === 'function') modal.close(); } catch {}
        modal.remove();
      }
      isModalOpen = false;
      publishPick({ canceled: true });
    }
  };
  const getDomAncestry = (el) => {
    const parts = [];
    let curr = el;
    while (curr && curr.nodeType === 1 && parts.length < 6) {
      let name = curr.tagName.toLowerCase();
      if (curr.id) name += '#' + curr.id;
      else if (curr.className && typeof curr.className === 'string') {
        const c = curr.className.trim().split(/\\s+/).filter(Boolean)[0];
        if (c) name += '.' + c;
      }
      parts.unshift(name);
      curr = curr.parentElement;
    }
    return parts.join(' > ');
  };

  const getXPath = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) return '//*[@id="' + el.id + '"]';
    const parts = [];
    while (el && el.nodeType === 1) {
      let idx = 1;
      let sibling = el.previousSibling;
      while (sibling) {
        if (sibling.nodeType === 1 && sibling.tagName === el.tagName) idx++;
        sibling = sibling.previousSibling;
      }
      parts.unshift(el.tagName.toLowerCase() + '[' + idx + ']');
      el = el.parentNode;
    }
    return '/' + parts.join('/');
  };
  const escapeCSSString = (s) => {
    return String(s)
      .replace(/\\\\/g, '\\\\\\\\')
      .replace(/"/g, '\\\\"')
      .replace(/\\n/g, '\\\\n')
      .replace(/\\r/g, '\\\\r');
  };

  const computeRelativeSubselector = (ownerEl, targetEl) => {
    if (!ownerEl || !targetEl || ownerEl === targetEl) {
      return { subselector: '', stability: 'stable', isStructuralFallback: false };
    }

    // 1. Check clean class on targetEl
    const cleanClasses = Array.from(targetEl.classList || []).filter(
      (c) =>
        typeof c === 'string' &&
        !c.startsWith('antifan-') &&
        !c.includes('slick-') &&
        !c.includes('swiper-') &&
        !c.includes('active') &&
        !c.includes('hover') &&
        !/^[0-9]/.test(c)
    );

    for (const cls of cleanClasses) {
      const classSel = '.' + CSS.escape(cls);
      try {
        const matches = ownerEl.querySelectorAll(classSel);
        if (matches.length === 1 && matches[0] === targetEl) {
          return { subselector: classSel, stability: 'stable', isStructuralFallback: false };
        }
      } catch {}
    }

    // 2. Check semantic attributes on targetEl
    const subAttrs = ['setting-id', 'name', 'type', 'role', 'aria-label'];
    for (const attr of subAttrs) {
      const val = targetEl.getAttribute(attr);
      if (val && typeof val === 'string' && val.length < 80) {
        const attrSel = '[' + attr + '="' + escapeCSSString(val) + '"]';
        try {
          const matches = ownerEl.querySelectorAll(attrSel);
          if (matches.length === 1 && matches[0] === targetEl) {
            return { subselector: attrSel, stability: 'stable', isStructuralFallback: false };
          }
        } catch {}
      }
    }

    // 3. Fallback: Structural path with nth-of-type (EXPLICITLY UNSTABLE)
    const pathParts = [];
    let curr = targetEl;
    while (curr && curr !== ownerEl && curr.parentElement && pathParts.length < 6) {
      const parent = curr.parentElement;
      const tag = curr.tagName.toLowerCase();
      const siblings = Array.from(parent.children).filter((s) => s.tagName.toLowerCase() === tag);
      if (siblings.length === 1) {
        pathParts.unshift(tag);
      } else {
        const idx = siblings.indexOf(curr) + 1;
        pathParts.unshift(tag + ':nth-of-type(' + idx + ')');
      }
      curr = parent;
    }

    return {
      subselector: pathParts.join(' > '),
      stability: 'unstable-structural-fallback',
      isStructuralFallback: true,
    };
  };

  const resolveRobustElementIdentity = (el) => {
    if (!el || el.nodeType !== 1) {
      return {
        primarySelector: '',
        isUnique: false,
        isClone: false,
        isLoopItem: false,
        indexStability: 'stable',
      };
    }

    // 1. Ancestor-aware Clone Detection
    const cloneAncestor = el.closest
      ? el.closest('.slick-cloned, .swiper-slide-duplicate, [data-cloned="true"]')
      : null;
    const isClone = Boolean(cloneAncestor);

    // 2. Section Scope
    const closestSec = el.closest
      ? el.closest('section[id^="shopify-section-"], section[id^="haravan-section-"], [data-section-id], [data-section-type], section, main')
      : null;

    let sectionSelector = '';
    let sectionId = undefined;
    if (closestSec) {
      if (closestSec.id) {
        sectionSelector = '#' + CSS.escape(closestSec.id);
        sectionId = closestSec.id;
      } else if (closestSec.getAttribute('data-section-id')) {
        const secAttr = closestSec.getAttribute('data-section-id');
        sectionSelector = '[data-section-id="' + escapeCSSString(secAttr) + '"]';
        sectionId = secAttr;
      }
    }

    // 3. Find Keyed Owner Element
    const candidateAttrs = ['data-product-id', 'data-handle', 'data-variant-id', 'setting-id', 'data-block-id', 'name'];
    let keyedOwner = undefined;
    let ownerKeyAttr = undefined;
    let ownerKeyValue = undefined;

    let curr = el;
    while (curr && curr !== closestSec && curr !== document.body) {
      for (const attr of candidateAttrs) {
        const val = curr.getAttribute ? curr.getAttribute(attr) : null;
        if (val && typeof val === 'string' && val.length < 100) {
          keyedOwner = curr;
          ownerKeyAttr = attr;
          ownerKeyValue = val;
          break;
        }
      }
      if (keyedOwner) break;
      curr = curr.parentElement;
    }

    // 4. Compute Subselector
    const subResult = keyedOwner
      ? computeRelativeSubselector(keyedOwner, el)
      : { subselector: '', stability: 'stable', isStructuralFallback: false };
    const ownerQuery = keyedOwner ? '[' + ownerKeyAttr + '="' + escapeCSSString(ownerKeyValue) + '"]' : '';
    const composedParts = [sectionSelector, ownerQuery, subResult.subselector].filter(Boolean);
    const composedSelector = composedParts.join(' ').trim();

    // 6. Strict Non-Clone Canonical Evidence Resolution via candidate.closest(cloneSelector) === null
    let canonicalEvidence = {
      isClone: isClone,
      ownerKey: ownerKeyAttr,
      ownerValue: ownerKeyValue,
      relativeSubSelector: subResult.subselector,
      canonicalMatchCount: 0,
      canonicalFound: false,
      isUniqueCanonicalTarget: false,
    };

    if (keyedOwner && ownerKeyAttr && ownerKeyValue) {
      const ownerCandidateQuery = [sectionSelector, '[' + ownerKeyAttr + '="' + escapeCSSString(ownerKeyValue) + '"]'].filter(Boolean).join(' ').trim();
      try {
        const allCandidateOwners = Array.from(document.querySelectorAll(ownerCandidateQuery));
        const nonCloneOwners = allCandidateOwners.filter(
          (cand) => cand.closest('.slick-cloned, .swiper-slide-duplicate, [data-cloned="true"]') === null
        );

        if (nonCloneOwners.length === 1) {
          const canonicalOwner = nonCloneOwners[0];
          if (subResult.subselector) {
            const canonicalTargets = Array.from(canonicalOwner.querySelectorAll(subResult.subselector));
            if (canonicalTargets.length === 1) {
              canonicalEvidence.canonicalFound = true;
              canonicalEvidence.isUniqueCanonicalTarget = true;
            } else if (canonicalTargets.length > 1) {
              canonicalEvidence.canonicalFound = true;
              canonicalEvidence.isUniqueCanonicalTarget = false;
              canonicalEvidence.canonicalTargetCount = canonicalTargets.length;
            }
          } else {
            canonicalEvidence.canonicalFound = true;
            canonicalEvidence.isUniqueCanonicalTarget = true;
          }
        }
      } catch {}
    }

    // 7. Uniqueness & Match Metrics
    let isUnique = false;
    let matchCount = 1;
    let captureTimeDomIndex = undefined;

    if (composedSelector) {
      try {
        const allMatches = Array.from(document.querySelectorAll(composedSelector));
        const realMatches = allMatches.filter(
          (m) => m.closest('.slick-cloned, .swiper-slide-duplicate, [data-cloned="true"]') === null
        );

        matchCount = realMatches.length;
        isUnique = realMatches.length === 1;

        const idx = realMatches.indexOf(el);
        if (idx >= 0) captureTimeDomIndex = idx;
      } catch {}
    }

    return {
      primarySelector: composedSelector || getDomAncestry(el),
      relativeSubpath: subResult.subselector,
      relativeSubpathStability: subResult.stability,
      isStructuralFallback: subResult.isStructuralFallback,
      keyedOwnerAttr: ownerKeyAttr,
      keyedOwnerValue: ownerKeyValue,
      isUnique: isUnique,
      matchCount: matchCount,
      captureTimeDomIndex: captureTimeDomIndex,
      isClone: isClone,
      canonicalEvidence: canonicalEvidence,
      isLoopItem: matchCount > 1,
      indexStability: (matchCount > 1 || subResult.isStructuralFallback) ? 'unstable-on-rerender' : 'stable',
      sectionId: sectionId,
      businessKeys: ownerKeyAttr ? { [ownerKeyAttr]: ownerKeyValue } : {},
    };
  };

  const extractSourceHints = (el) => {
    const signals = [];
    let detectedFramework = 'unknown';
    let frameworkConfidence = 'low';
    let suggestedFile = undefined;
    let suggestedLine = undefined;
    let suggestedComponent = undefined;

    if (!el || el.nodeType !== 1) {
      return { framework: 'unknown', confidence: 'low', signals: [] };
    }

    // 1. Explicit Liquid Theme Section Marker (Shopify / Haravan)
    const closestSec = el.closest ? el.closest('section[id^="shopify-section-"], section[id^="haravan-section-"], [data-section-id], [data-section-type]') : null;
    if (closestSec) {
      const isExplicitTheme = /^shopify-section-|^haravan-section-/.test(closestSec.id || '');
      const secId = closestSec.getAttribute('data-section-id') || closestSec.id;
      const secType = closestSec.getAttribute('data-section-type');

      signals.push({
        type: 'liquid-section',
        name: 'sectionId',
        value: String(secId || '').slice(0, 100),
        confidence: isExplicitTheme ? 'high' : 'medium',
      });

      if (secType) {
        signals.push({
          type: 'liquid-section',
          name: 'sectionType',
          value: String(secType).slice(0, 100),
          confidence: isExplicitTheme ? 'high' : 'medium',
        });
      }

      if (isExplicitTheme) {
        detectedFramework = 'liquid';
        frameworkConfidence = 'high';
      }
    }
    // 2. Strict Numeric Validation for sourceLine
    const rawLine = (el.getAttribute('data-source-line') || '').trim();
    if (/^\\d+$/.test(rawLine)) {
      const parsedLine = Number(rawLine);
      if (Number.isInteger(parsedLine) && parsedLine > 0 && parsedLine <= 1000000) {
        suggestedLine = parsedLine;
        signals.push({ type: 'build-attribute', name: 'data-source-line', value: String(parsedLine), confidence: 'medium' });
      }
    }

    // 3. Build-time and Locator Attributes (Astro / Vite / Next.js / LocatorJS)
    const astroFile = el.getAttribute('data-astro-source-file') || el.closest('[data-astro-source-file]')?.getAttribute('data-astro-source-file');
    if (astroFile && typeof astroFile === 'string') {
      suggestedFile = astroFile.slice(0, 300);
      detectedFramework = 'astro';
      frameworkConfidence = 'high';
      signals.push({ type: 'build-attribute', name: 'data-astro-source-file', value: suggestedFile, confidence: 'high' });
    }

    const srcFile = el.getAttribute('data-source-file') || el.getAttribute('data-locatorjs-id') || el.closest('[data-source-file]')?.getAttribute('data-source-file');
    if (srcFile && typeof srcFile === 'string' && !suggestedFile) {
      suggestedFile = srcFile.slice(0, 300);
      signals.push({ type: 'build-attribute', name: 'data-source-file', value: suggestedFile, confidence: 'medium' });
    }

    const sourceLoc = el.getAttribute('data-source-loc') || el.closest('[data-source-loc]')?.getAttribute('data-source-loc');
    if (sourceLoc && typeof sourceLoc === 'string') {
      const locParts = sourceLoc.split(':');
      if (locParts.length >= 2) {
        if (!suggestedFile) suggestedFile = locParts[0]?.slice(0, 300);
        if (!suggestedLine && /^\\d+$/.test(locParts[1] || '')) suggestedLine = Number(locParts[1]);
        signals.push({ type: 'build-attribute', name: 'data-source-loc', value: sourceLoc.slice(0, 300), confidence: 'high' });
      }
    }

    const compName = el.getAttribute('data-component') || el.getAttribute('data-component-name') || el.closest('[data-component]')?.getAttribute('data-component');
    if (compName && typeof compName === 'string') {
      suggestedComponent = compName.slice(0, 100);
      signals.push({ type: 'dom-attribute', name: 'data-component', value: suggestedComponent, confidence: 'medium' });
    }

    // 4. React Fiber & Debug Source Detection
    try {
      const fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      if (fiberKey && el[fiberKey]) {
        if (detectedFramework === 'unknown') {
          detectedFramework = 'react';
          frameworkConfidence = 'medium';
        }
        let curr = el[fiberKey];
        let depth = 0;
        while (curr && depth < 10) {
          if (curr._debugSource && !suggestedFile) {
            if (curr._debugSource.fileName) suggestedFile = String(curr._debugSource.fileName).slice(0, 300);
            if (curr._debugSource.lineNumber) suggestedLine = Number(curr._debugSource.lineNumber);
            frameworkConfidence = 'high';
            signals.push({ type: 'react-debug-source', name: '_debugSource', value: suggestedFile + ':' + suggestedLine, confidence: 'high' });
          }
          if (curr._debugOwner?.type?.name && !suggestedComponent) {
            suggestedComponent = String(curr._debugOwner.type.name).slice(0, 100);
            signals.push({ type: 'react-debug-owner', name: 'componentName', value: suggestedComponent, confidence: 'high' });
          } else if (typeof curr.type === 'function' && curr.type.name && !suggestedComponent) {
            suggestedComponent = String(curr.type.name).slice(0, 100);
            signals.push({ type: 'react-fiber', name: 'componentName', value: suggestedComponent, confidence: 'medium' });
          }
          curr = curr.return;
          depth++;
        }
      }
    } catch {}

    const getAttrNames = (target) => {
      if (!target || !target.attributes) return [];
      if (typeof target.attributes[Symbol.iterator] === 'function' || Array.isArray(target.attributes)) {
        return Array.from(target.attributes).map((a) => (typeof a === 'string' ? a : (a && a.name) || ''));
      }
      return Object.keys(target.attributes);
    };
    const attrNames = getAttrNames(el);

    // 5. Vue Framework Detection (__vue__, __vnode, data-v-*)
    try {
      const isVue = el.__vue__ || el.__vnode || Object.keys(el).some((k) => k.startsWith('__vueParentComponent'));
      const hasVueScopedAttr = attrNames.some((name) => typeof name === 'string' && /^data-v-[a-f0-9]+$/i.test(name));
      if (isVue || hasVueScopedAttr) {
        if (detectedFramework === 'unknown') {
          detectedFramework = 'vue';
          frameworkConfidence = hasVueScopedAttr ? 'high' : 'medium';
        }
        signals.push({ type: 'vue-component', name: 'vueSignal', value: hasVueScopedAttr ? 'scoped-css' : 'vnode', confidence: 'medium' });
      }
    } catch {}

    // 6. Svelte Framework Detection (class="svelte-*", data-svelte-*)
    try {
      const classNames = typeof el.className === 'string' ? el.className : '';
      const isSvelteClass = /svelte-[a-z0-9]+/i.test(classNames);
      const hasSvelteAttr = attrNames.some((name) => typeof name === 'string' && name.startsWith('data-svelte-'));
      if (isSvelteClass || hasSvelteAttr) {
        if (detectedFramework === 'unknown') {
          detectedFramework = 'svelte';
          frameworkConfidence = 'high';
        }
        signals.push({ type: 'svelte-component', name: 'svelteSignal', value: isSvelteClass ? 'scoped-class' : 'data-svelte', confidence: 'high' });
      }
    } catch {}
    return {
      framework: detectedFramework,
      confidence: frameworkConfidence,
      suggestedFile: suggestedFile,
      suggestedLine: suggestedLine,
      suggestedComponent: suggestedComponent,
      signals: signals,
    };
  };

  const extractBoxModel = (el, computed, rect) => {
    const parse = (v) => parseFloat(v) || 0;
    const mt = parse(computed.marginTop), mr = parse(computed.marginRight), mb = parse(computed.marginBottom), ml = parse(computed.marginLeft);
    const pt = parse(computed.paddingTop), pr = parse(computed.paddingRight), pb = parse(computed.paddingBottom), pl = parse(computed.paddingLeft);
    const bt = parse(computed.borderTopWidth), br = parse(computed.borderRightWidth), bb = parse(computed.borderBottomWidth), bl = parse(computed.borderLeftWidth);

    return {
      boxSizing: computed.boxSizing || 'border-box',
      margin: { top: mt, right: mr, bottom: mb, left: ml },
      padding: { top: pt, right: pr, bottom: pb, left: pl },
      border: { top: bt, right: br, bottom: bb, left: bl },
      content: {
        width: Math.max(0, Math.round(rect.width - (pl + pr + bl + br))),
        height: Math.max(0, Math.round(rect.height - (pt + pb + bt + bb))),
      },
    };
  };

  const extractParentLayout = (el) => {
    const parent = el.parentElement;
    if (!parent || parent === document.documentElement) return undefined;
    try {
      const pComp = window.getComputedStyle(parent);
      const display = pComp.display || 'block';
      return {
        tag: parent.tagName.toLowerCase(),
        parentTag: parent.tagName.toLowerCase(),
        selector: parent.id ? '#' + parent.id : (parent.className && typeof parent.className === 'string' ? '.' + parent.className.trim().split(/\\s+/)[0] : parent.tagName.toLowerCase()),
        display: display,
        flexDirection: display.includes('flex') ? pComp.flexDirection : undefined,
        justifyContent: display.includes('flex') ? pComp.justifyContent : undefined,
        alignItems: display.includes('flex') ? pComp.alignItems : undefined,
        gap: (display.includes('flex') || display.includes('grid')) ? pComp.gap : undefined,
        gridTemplateColumns: display.includes('grid') ? pComp.gridTemplateColumns : undefined,
      };
    } catch {
      return undefined;
    }
  };

  const extractSiblingSemantics = (el) => {
    const parent = el.parentElement;
    if (!parent) return [];
    const siblings = Array.from(parent.children).slice(0, 6);
    return siblings.map((sib) => ({
      tag: sib.tagName.toLowerCase(),
      role: sib.getAttribute('role') || undefined,
      textSnippet: (sib.textContent || '').trim().slice(0, 50),
      isTarget: sib === el,
    }));
  };

  const overlay = document.createElement('div');
  overlay.id = OVERLAY_ID;
  overlay.style.cssText = 'position:fixed !important;pointer-events:none !important;z-index:2147483646 !important;box-sizing:border-box !important;border:2px solid #087ff5 !important;background-color:rgba(8,127,245,0.15) !important;display:none;transition:none !important;';

  const badge = document.createElement('div');
  badge.id = BADGE_ID;
  badge.style.cssText = 'position:fixed !important;pointer-events:none !important;z-index:2147483647 !important;box-sizing:border-box !important;background:#090d16 !important;color:#38bdf8 !important;border:1px solid rgba(56,189,248,0.5) !important;border-radius:4px !important;padding:2px 6px !important;font:11px/14px monospace !important;box-shadow:0 4px 12px rgba(0,0,0,0.5) !important;display:none;white-space:nowrap !important;';

  const container = document.documentElement || document.body;
  if (container) {
    container.appendChild(overlay);
    container.appendChild(badge);
  }
  const updateMultiDock = () => {
    let dock = document.getElementById(MULTI_BAR_ID);
    if (pickedList.length === 0) {
      if (dock) dock.remove();
      return;
    }
    if (!dock) {
      dock = document.createElement('div');
      dock.id = MULTI_BAR_ID;
      dock.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:2147483647;background:rgba(18,24,38,0.95);border:1px solid #38bdf8;border-radius:24px;padding:6px 14px;box-shadow:0 8px 30px rgba(0,0,0,0.6);display:flex;align-items:center;gap:12px;color:#fff;font-family:-apple-system,sans-serif;font-size:12px;backdrop-filter:blur(8px);';
      document.body.appendChild(dock);
    }
    dock.innerHTML = '<span style="font-weight:600;color:#38bdf8;">✨ ' + pickedList.length + ' element' + (pickedList.length > 1 ? 's' : '') + ' selected</span><div style="display:flex;align-items:center;gap:6px;"><button id="btnMultiSubmit" style="background:#087ff5;border:none;color:#fff;border-radius:14px;padding:4px 12px;font-size:11px;font-weight:600;cursor:pointer;" title="Gửi và thực thi ngay">Send All ↑</button><button id="btnMultiCancel" style="background:transparent;border:none;color:#94a3b8;font-size:11px;cursor:pointer;">Cancel</button></div>';

    const submitMulti = () => {
      if (pickedList.length > 0) {
        const first = pickedList[0];
        const combinedComment = '/queue ' + pickedList.map((p, idx) => '[' + (idx + 1) + '] ' + p.selector + ': ' + (p.userComment ? p.userComment.replace(/^(\\s*\\/queue\\b\\s*)+/gi, '') : 'Check this element')).join('\\n\\n');
        publishPick(Object.assign({}, first, {
          userComment: combinedComment,
          multiItems: pickedList,
        }));
      } else {
        cleanup();
      }
    };

    const multiSubmitBtn = dock.querySelector('#btnMultiSubmit');
    if (multiSubmitBtn) multiSubmitBtn.onclick = () => submitMulti();

    dock.querySelector('#btnMultiCancel').onclick = () => {
      publishPick({ canceled: true });
    };
  };
  const isExcludedNode = (node) => {
    if (!node || node.nodeType !== 1) return true;
    if (node.id === OVERLAY_ID || node.id === BADGE_ID || node.id === MULTI_BAR_ID) return true;
    if (node.id === MODAL_ID || node.closest?.('#' + MODAL_ID) || node.closest?.('#' + MULTI_BAR_ID)) return true;
    return false;
  };

  const getBlockingSurfaceContainer = (node) => {
    if (!node || node.nodeType !== 1) return null;
    const dialog = node.closest?.('dialog, [role="dialog"], [role="modal"], [aria-modal="true"]');
    if (dialog && !isExcludedNode(dialog)) return dialog;

    let curr = node;
    while (curr && curr !== document.body && curr !== document.documentElement) {
      if (isExcludedNode(curr)) {
        curr = curr.parentElement;
        continue;
      }
      const cls = (typeof curr.className === 'string' ? curr.className : '').toLowerCase();
      const id = (typeof curr.id === 'string' ? curr.id : '').toLowerCase();
      const isDrawerOrModal = (
        cls.includes('drawer') || cls.includes('modal') || cls.includes('offcanvas') ||
        cls.includes('off-canvas') || cls.includes('popup') || cls.includes('sheet') ||
        cls.includes('flyout') || cls.includes('backdrop') || cls.includes('sidebar-filter') ||
        cls.includes('filter-drawer') || cls.includes('cart-drawer') || cls.includes('menu-drawer') ||
        id.includes('drawer') || id.includes('modal') || id.includes('popup') || id.includes('offcanvas')
      );
      if (isDrawerOrModal) return curr;

      try {
        const style = window.getComputedStyle ? window.getComputedStyle(curr) : curr.style;
        if (style) {
          const pos = style.position;
          if (pos === 'fixed' || pos === 'sticky') {
            const zIdx = parseInt(style.zIndex, 10);
            if (!isNaN(zIdx) && zIdx > 0) return curr;
          }
        }
      } catch {}

      curr = curr.parentElement;
    }
    return null;
  };

  const isPermittedStackHit = (candidate, topHit, blockingContainer) => {
    if (!candidate || isExcludedNode(candidate)) return false;
    if (!topHit) return true;
    if (candidate === topHit) return true;

    if (blockingContainer) {
      return blockingContainer.contains(candidate);
    }

    if (getBlockingSurfaceContainer(candidate)) {
      return false;
    }

    if (topHit.contains(candidate)) return true;

    let p = topHit.parentElement;
    let depth = 0;
    while (p && p !== document.body && p !== document.documentElement && depth < 5) {
      if (p.contains(candidate)) {
        const rTop = topHit.getBoundingClientRect();
        const rCand = candidate.getBoundingClientRect();
        const intersects = !(
          rCand.right < rTop.left ||
          rCand.left > rTop.right ||
          rCand.bottom < rTop.top ||
          rCand.top > rTop.bottom
        );
        if (intersects) return true;
      }
      p = p.parentElement;
      depth++;
    }
    return false;
  };

  const resolveElementFromEvent = (e) => {
    let clientX = e.clientX;
    let clientY = e.clientY;
    if ((clientX === undefined || clientY === undefined) && e.touches && e.touches.length > 0) {
      clientX = e.touches[0].clientX;
      clientY = e.touches[0].clientY;
    } else if ((clientX === undefined || clientY === undefined) && e.changedTouches && e.changedTouches.length > 0) {
      clientX = e.changedTouches[0].clientX;
      clientY = e.changedTouches[0].clientY;
    }

    let el = null;
    if (typeof clientX === 'number' && typeof clientY === 'number') {
      try {
        let topHit = null;
        if (document.elementFromPoint) {
          const hit = document.elementFromPoint(clientX, clientY);
          if (hit && !isExcludedNode(hit)) topHit = hit;
        }
        if (!topHit && document.elementsFromPoint) {
          const hits = document.elementsFromPoint(clientX, clientY);
          for (let i = 0; i < hits.length; i++) {
            if (hits[i] && !isExcludedNode(hits[i])) {
              topHit = hits[i];
              break;
            }
          }
        }

        const blockingContainer = topHit ? getBlockingSurfaceContainer(topHit) : null;

        // 1. Dilation Ring for micro-targets (dots, pagination bullets, nav arrows, small buttons)
        const probeOffsets = [
          [0, 0], [0, -6], [0, 6], [-6, 0], [6, 0],
          [-6, -6], [6, -6], [-6, 6], [6, 6],
          [0, -12], [0, 12], [-12, 0], [12, 0]
        ];
        for (let oIdx = 0; oIdx < probeOffsets.length; oIdx++) {
          const px = clientX + probeOffsets[oIdx][0];
          const py = clientY + probeOffsets[oIdx][1];
          if (px < 0 || py < 0 || px > window.innerWidth || py > window.innerHeight) continue;
          const hits = (document.elementsFromPoint && typeof document.elementsFromPoint === 'function')
            ? document.elementsFromPoint(px, py)
            : [document.elementFromPoint(px, py)];
          for (let hIdx = 0; hIdx < hits.length; hIdx++) {
            const h = hits[hIdx];
            if (!h || h.nodeType !== 1) continue;
            if (isExcludedNode(h)) continue;
            if (!isPermittedStackHit(h, topHit, blockingContainer)) continue;
            const cls = (typeof h.className === 'string' ? h.className : '').toLowerCase();
            const r = h.getBoundingClientRect();
            const isMicroClassHit = (
              cls.includes('dot') || cls.includes('bullet') || cls.includes('pagination') ||
              cls.includes('arrow') || cls.includes('nav-') || cls.includes('swiper-button') ||
              cls.includes('slick-arrow') || cls.includes('owl-dot') || cls.includes('owl-prev') || cls.includes('owl-next')
            );
            const isMicroTarget = (
              (isMicroClassHit && r.width > 0 && r.width <= 64 && r.height > 0 && r.height <= 64) ||
              (r.width > 0 && r.width <= 48 && r.height > 0 && r.height <= 48 && (h.tagName === 'BUTTON' || h.tagName === 'A' || h.getAttribute('role') === 'button'))
            );
            if (isMicroTarget && r.width > 0 && r.height > 0) {
              el = h;
              break;
            }
          }
          if (el) break;
        }

        // 2. Multi-layer stack piercing: prioritize slide items, images or media within component boundary
        if (!el && document.elementsFromPoint && typeof document.elementsFromPoint === 'function') {
          const stack = document.elementsFromPoint(clientX, clientY);
          for (let sIdx = 0; sIdx < stack.length; sIdx++) {
            const node = stack[sIdx];
            if (!node || node.nodeType !== 1) continue;
            if (isExcludedNode(node)) continue;
            if (!isPermittedStackHit(node, topHit, blockingContainer)) continue;
            const cls = (typeof node.className === 'string' ? node.className : '').toLowerCase();
            const isSlideItem = cls.includes('item') || cls.includes('slide') || cls.includes('swiper-slide') || cls.includes('slick-slide');
            const isLeafMedia = node.tagName === 'IMG' || node.tagName === 'VIDEO' || node.tagName === 'PICTURE' || node.tagName === 'SVG';
            if (isSlideItem || isLeafMedia) {
              el = node;
              break;
            }
          }
        }

        // 3. Fallback to standard topHit
        if (!el) {
          el = topHit;
        }
      } catch {}
    }
    if (!el) {
      const path = (e.composedPath && typeof e.composedPath === 'function') ? e.composedPath() : [];
      for (let i = 0; i < path.length; i++) {
        const node = path[i];
        if (node && node.nodeType === 1) {
          if (isExcludedNode(node)) continue;
          el = node;
          break;
        }
      }
    }

    if (!el && e.target && e.target.nodeType === 1 && !isExcludedNode(e.target)) {
      el = e.target;
    }

    if (el && isExcludedNode(el)) {
      return null;
    }
    return el;
  };

  const updateHoverImmediate = (el) => {
    if (!el || isModalOpen || isSubmitting) {
      if (overlay) overlay.style.display = 'none';
      if (badge) badge.style.display = 'none';
      currentTarget = null;
      lastHoverEl = null;
      lastHoverRect = null;
      return;
    }

    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return;

    if (
      el === lastHoverEl &&
      lastHoverRect &&
      Math.abs(r.left - lastHoverRect.left) < 0.5 &&
      Math.abs(r.top - lastHoverRect.top) < 0.5 &&
      Math.abs(r.width - lastHoverRect.width) < 0.5 &&
      Math.abs(r.height - lastHoverRect.height) < 0.5
    ) {
      return;
    }

    currentTarget = el;
    lastHoverEl = el;
    lastHoverRect = { left: r.left, top: r.top, width: r.width, height: r.height };

    overlay.style.display = 'block';
    overlay.style.top = r.top + 'px';
    overlay.style.left = r.left + 'px';
    overlay.style.width = r.width + 'px';
    overlay.style.height = r.height + 'px';

    let tag = el.tagName ? el.tagName.toLowerCase() : 'div';
    if (el.id) tag += '#' + el.id;
    else if (el.className && typeof el.className === 'string') {
      const cls = el.className.trim().split(/\\s+/).filter(Boolean)[0];
      if (cls && !cls.includes(':')) tag += '.' + cls;
    }
    badge.textContent = tag + ' (' + Math.round(r.width) + '×' + Math.round(r.height) + ')';
    badge.style.display = 'block';
    badge.style.top = Math.max(2, r.top - 22) + 'px';
    badge.style.left = Math.max(2, r.left) + 'px';
  };

  const onHover = (e) => {
    if (isModalOpen || isSubmitting) return;
    pendingHoverEvent = e;
    if (hoverRafId !== null) return;
    hoverRafId = requestAnimationFrame(() => {
      hoverRafId = null;
      if (!pendingHoverEvent || isModalOpen || isSubmitting) return;
      const ev = pendingHoverEvent;
      pendingHoverEvent = null;
      const el = resolveElementFromEvent(ev);
      updateHoverImmediate(el);
    });
  };

  // Same declaration as the exported buildAnnotationTargetMenu in this module —
  // the template interpolates its .toString() so page and tests share one builder.
  ${buildAnnotationTargetMenu.toString()}

  const showCommentModal = (el) => {
    if (isModalOpen) return;
    isModalOpen = true;

    document.querySelectorAll('#' + MODAL_ID).forEach((m) => {
      try { m.remove(); } catch {}
    });

    overlay.style.display = 'block';
    badge.style.display = 'none';
    let selectorName = (el.tagName ? el.tagName.toLowerCase() : '') || 'element';
    if (el.id) {
      selectorName += '#' + el.id;
    } else if (el.className) {
      const rawClass = typeof el.className === 'string' ? el.className : (el.className && typeof el.className.baseVal === 'string' ? el.className.baseVal : '');
      const cls = rawClass.trim().split(/\s+/).filter(Boolean)[0];
      if (cls && !cls.includes(':')) selectorName += '.' + cls;
    }

    // Use the browser top layer so storefront focus traps (Fancybox, Bootstrap,
    // Shopify theme modals, etc.) cannot cover or steal focus from annotation UI.
    const modal = document.createElement(typeof HTMLDialogElement === 'function' ? 'dialog' : 'div');
    modal.id = MODAL_ID;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    // Compact on phones (92vw), scales with viewport on large screens (cap 420px).
    modal.style.cssText = 'position:fixed;z-index:2147483647;inset:auto;box-sizing:border-box;background:rgba(11,17,27,0.96);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);color:#e2e8f0;border:1px solid rgba(56,189,248,0.28);border-radius:12px;padding:12px 14px;box-shadow:0 20px 48px rgba(0,0,0,0.7),0 0 0 1px rgba(255,255,255,0.06),0 0 24px rgba(14,165,233,0.12);width:min(94vw,420px);max-height:calc(100vh - 20px);overflow:hidden;margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:12px;display:flex;flex-direction:column;gap:8px;';
    // Page CSS such as button{background:#fff !important} beats non-important inline styles, and
    // the modal mutates many inline properties at runtime (chip colors, top/left, display). So
    // every inline declaration inside the modal is re-asserted as !important after each mutation
    // pass; setting a property through element.style later simply replaces it and is hardened again.
    const hardenInline = (root) => {
      const els = [root].concat(Array.from(root.querySelectorAll('*')));
      const STYLESHEET_OWNED = /^(background|border|box-shadow|color)/;
      els.forEach((node) => {
        const st = node.style;
        if (!st) return;
        // Close/Copy/Send get their look (and :hover) from the stylesheet; an inline !important
        // would outrank those :hover rules.
        const owned = node.id === 'btnModalClose' || node.id === 'btnModalCopy' || node.id === 'btnModalSend';
        for (let i = 0; i < st.length; i++) {
          const prop = st[i];
          if (owned && STYLESHEET_OWNED.test(prop)) continue;
          if (st.getPropertyPriority(prop) !== 'important') st.setProperty(prop, st.getPropertyValue(prop), 'important');
        }
      });
    };

    const r = el.getBoundingClientRect();
    const targetParent = document.body || document.documentElement;
    const header = document.createElement('div');
    header.id = 'antifanModalHeader';
    header.className = 'antifan-modal-header';
    header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:8px;border-bottom:1px solid rgba(255,255,255,0.08);width:100%;box-sizing:border-box;';
    const escapedSelector = selectorName.replace(/"/g, '&quot;');
    header.innerHTML = '<div class="antifan-modal-title-wrap" style="display:flex;align-items:center;gap:6px;min-width:0;flex:1;"><span style="display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:4px;background:rgba(56,189,248,0.15);color:#38bdf8;font-size:10px;font-family:monospace;font-weight:700;flex-shrink:0;">&lt;/&gt;</span><span class="antifan-selector-badge" style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:11.5px;font-weight:600;color:#38bdf8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1;line-height:1.3;" title="' + escapedSelector + '">' + selectorName + '</span></div><button type="button" id="btnModalClose" style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);color:#94a3b8;font-size:11px;cursor:pointer;padding:2px 6px;display:flex;align-items:center;gap:4px;border-radius:4px;transition:all 0.15s ease;flex-shrink:0;" title="Hủy (Esc)"><kbd style="font-size:9.5px;color:#71717a;font-family:inherit;">Esc</kbd><span style="font-weight:bold;color:#ef4444;font-size:10px;">✕</span></button>';
    const closeBtn = header.querySelector('#btnModalClose');
    if (closeBtn) {
      closeBtn.onclick = (e) => {
        if (isSubmitting) return;
        prevent(e);
        cleanupModalListeners();
        try { if (typeof modal.close === 'function') modal.close(); } catch {}
        modal.remove();
        isModalOpen = false;
        if (pickedList.length === 0) {
          publishPick({ canceled: true });
        }
      };
    }
    const termContext = window.__antifanTerminalContext || { sessions: [], selectedSessionId: '' };
    const rememberedSessionId = typeof termContext.annotationSessionId === 'string' && termContext.annotationSessionId
      ? termContext.annotationSessionId
      : '';
    const termRow = document.createElement('div');
    termRow.id = 'antifanModalTermRow';
    termRow.className = 'antifan-term-row';
    termRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;background:rgba(15,23,42,0.6);border:1px solid rgba(255,255,255,0.07);border-radius:7px;padding:4px 8px;font-size:11px;box-sizing:border-box;';
    const termLabel = document.createElement('div');
    termLabel.style.cssText = 'display:flex;align-items:center;gap:4px;color:#94a3b8;flex-shrink:0;';
    termLabel.innerHTML = '<span style="font-size:11px;">🎯</span><span style="font-weight:600;color:#cbd5e1;font-size:11px;">Gửi tới:</span>';

    const termSelect = document.createElement('select');
    termSelect.id = 'antifanTerminalSelect';
    termSelect.style.cssText = 'flex:1;min-width:0;background:rgba(2,6,23,0.8);color:#38bdf8;border:1px solid rgba(56,189,248,0.25);border-radius:5px;padding:3px 6px;font-size:11px;font-weight:500;outline:none;cursor:pointer;text-overflow:ellipsis;';

    const orcaTarget = typeof termContext.orcaTarget === 'string' ? termContext.orcaTarget.trim() : '';
    let hasSendTarget = false;
    let hasRunningTerminal = false;
    if (termContext.sessions && termContext.sessions.length > 0) {
      const targetMenu = buildAnnotationTargetMenu(termContext.sessions, rememberedSessionId);
      const preferredSessionId = targetMenu.selectedValue;
      hasRunningTerminal = targetMenu.deliverableCount > 0;
      hasSendTarget = hasRunningTerminal || Boolean(orcaTarget);

      const appendItem = (host, item) => {
        const opt = document.createElement('option');
        opt.value = item.value;
        opt.selected = item.selected;
        if (item.disabled) opt.disabled = true;
        opt.textContent = item.label;
        host.appendChild(opt);
      };
      targetMenu.options.forEach((item) => appendItem(termSelect, item));
      targetMenu.groups.forEach((group) => {
        const optgroup = document.createElement('optgroup');
        optgroup.label = group.label;
        group.options.forEach((item) => appendItem(optgroup, item));
        termSelect.appendChild(optgroup);
      });
      termSelect.value = preferredSessionId;
      termContext.annotationSessionId = preferredSessionId;
      termSelect.addEventListener('change', () => {
        const selectedSessionId = termSelect.value || 'auto';
        termContext.annotationSessionId = selectedSessionId;
        window.__antifanTerminalContext = window.__antifanTerminalContext || {};
        window.__antifanTerminalContext.annotationSessionId = selectedSessionId;
      });
    } else {
      // Zero base sessions in this window's scope: name the real state instead
      // of promising an "Active" terminal that does not exist — a send from
      // here resolves nothing and would silently drop the pick.
      const opt = document.createElement('option');
      opt.value = '';
      if (orcaTarget) {
        opt.textContent = 'Orca: ' + orcaTarget;
        hasSendTarget = true;
      } else {
        opt.textContent = 'Không có terminal — cấu hình đích Orca hoặc mở terminal';
      }
      termSelect.appendChild(opt);
    }

    termRow.appendChild(termLabel);
    termRow.appendChild(termSelect);
    // Quick Action Chips row for skill routing
    const chipRow = document.createElement('div');
    chipRow.id = 'antifanChipRow';
    chipRow.style.cssText = 'display:flex;align-items:center;gap:6px;padding:1px 0;width:100%;box-sizing:border-box;';

    const VALID_MODES = ['direct', 'fast', 'core'];

    let initialMode = 'direct';
    if (typeof termContext.annotationMode === 'string' && VALID_MODES.includes(termContext.annotationMode)) {
      initialMode = termContext.annotationMode;
    } else {
      try {
        const storedMode = localStorage.getItem('antifan_annotation_mode');
        if (storedMode && VALID_MODES.includes(storedMode)) initialMode = storedMode;
      } catch {}
    }

    let activeActionChip = null;
    const QUEUE_PREFIX = '/queue ';
    const DIRECT_TAG = '[⚡Direct-Edit]';
    const CORE_TAG = '[🧠Core-Context]';
    const SUPER_FAST_TAG = '[🚀Super-Fast]';

    const actionChips = [
      { id: 'direct', mode: 'direct', label: '⚡ Direct Edit', tag: DIRECT_TAG, title: 'Sửa trực tiếp, bỏ qua tra Core context (anti-direct) — mặc định bật' },
      { id: 'fast', mode: 'fast', label: '🚀 Super-Fast', tag: SUPER_FAST_TAG, title: 'Chỉ sửa file trong theme: không shell, không browser/MCP — chế độ nhanh nhất' },
      { id: 'core', mode: 'core', label: '🧠 Core Context', tag: CORE_TAG, title: 'Tra Core context (claims + history)' },
    ];

    // Core input kept for accessibility & test backward compatibility
    const coreTick = document.createElement('label');
    coreTick.id = 'antifanCoreTick';
    coreTick.style.cssText = 'display:none;';
    const coreTickInput = document.createElement('input');
    coreTickInput.type = 'checkbox';
    coreTickInput.id = 'antifanCoreTickInput';
    coreTickInput.checked = initialMode === 'core';
    coreTick.appendChild(coreTickInput);

    const chipButtons = {};
    const MODE_TAGS = { direct: DIRECT_TAG, core: CORE_TAG, fast: SUPER_FAST_TAG };
    let mode = initialMode;
    const persistAnnotationPrefs = (nextMode) => {
      window.__antifanTerminalContext = window.__antifanTerminalContext || {};
      window.__antifanTerminalContext.annotationMode = nextMode;
      delete window.__antifanTerminalContext.annotationActionChip;
      try { localStorage.setItem('antifan_annotation_mode', nextMode); } catch {}
      try { localStorage.removeItem('antifan_annotation_action_chip'); } catch {}
    };
    const setMode = (next) => {
      mode = next;
      coreTickInput.checked = next === 'core';
      persistAnnotationPrefs(mode);
    };
    const applyChipState = () => {
      actionChips.forEach((c) => {
        const btn = chipButtons[c.id];
        if (!btn) return;
        const isOn = mode === c.mode;
        if (isOn) {
          if (c.id === 'fast') {
            btn.style.background = 'rgba(249,115,22,0.18)';
            btn.style.color = '#fb923c';
            btn.style.borderColor = 'rgba(249,115,22,0.55)';
            btn.style.boxShadow = '0 0 10px rgba(249,115,22,0.15)';
          } else if (c.id === 'core') {
            btn.style.background = 'rgba(168,85,247,0.18)';
            btn.style.color = '#c084fc';
            btn.style.borderColor = 'rgba(168,85,247,0.55)';
            btn.style.boxShadow = '0 0 10px rgba(168,85,247,0.15)';
          } else {
            btn.style.background = 'rgba(14,165,233,0.18)';
            btn.style.color = '#38bdf8';
            btn.style.borderColor = 'rgba(56,189,248,0.55)';
            btn.style.boxShadow = '0 0 10px rgba(56,189,248,0.15)';
          }
          btn.style.fontWeight = '600';
        } else {
          btn.style.background = 'rgba(15,23,42,0.6)';
          btn.style.color = '#94a3b8';
          btn.style.borderColor = 'rgba(255,255,255,0.08)';
          btn.style.boxShadow = 'none';
          btn.style.fontWeight = '500';
        }
      });
      coreTickInput.checked = mode === 'core';
      hardenInline(modal);
    };
    const stripManagedTags = () => {
      let body = textarea.value.replace(/^(\\s*\\/queue\\b\\s*)+/gi, '');
      actionChips.forEach((c) => {
        body = body.split(c.tag).join('');
      });
      // Also strip legacy action tags if present
      body = body.split('[🎨Theme-Fix]').join('').split('[🚀PageSpeed]').join('');
      return body.replace(/\\s+/g, ' ').trim();
    };
    const buildUserComment = (bodyOverride) => {
      const body = bodyOverride === undefined ? stripManagedTags() : String(bodyOverride).trim();
      const tag = MODE_TAGS[mode] || DIRECT_TAG;
      return QUEUE_PREFIX + tag + ' ' + body;
    };
    const syncPromptTags = () => {
      textarea.value = buildUserComment();
      applyChipState();
    };

    actionChips.forEach((c) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'antifanChip-' + c.id;
      btn.textContent = c.label;
      btn.title = c.title;
      btn.style.cssText = 'flex:1;display:inline-flex;align-items:center;justify-content:center;gap:4px;background:rgba(15,23,42,0.6);color:#94a3b8;border:1px solid rgba(255,255,255,0.08);border-radius:7px;padding:5px 8px;font-size:11px;font-weight:500;cursor:pointer;white-space:nowrap;transition:all 0.18s ease;text-align:center;box-sizing:border-box;';
      chipButtons[c.id] = btn;

      btn.onclick = (e) => {
        if (e) {
          e.stopPropagation();
          e.preventDefault();
        }
        if (c.id === 'direct') {
          // Direct keeps its two-mode toggle so a second click flips to Core and back
          setMode(mode === 'direct' ? 'core' : 'direct');
        } else if (c.id === 'core') {
          setMode(mode === 'core' ? 'direct' : 'core');
        } else {
          setMode(c.mode);
        }
        syncPromptTags();
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      };
      chipRow.appendChild(btn);
    });
    coreTickInput.onchange = () => {
      setMode(coreTickInput.checked ? 'core' : 'direct');
      syncPromptTags();
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    };
    chipRow.appendChild(coreTick);
    const textarea = document.createElement('textarea');
    textarea.placeholder = 'Mô tả / yêu cầu sửa...';
    textarea.style.cssText = 'width:100%;height:62px;min-height:62px;max-height:180px;background:rgba(2,6,23,0.85);border:1px solid rgba(56,189,248,0.22);border-radius:7px;color:#f8fafc;padding:8px 10px;font-size:12px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;outline:none;resize:none;box-sizing:border-box;line-height:1.45;overflow-y:auto;transition:border-color 0.15s ease,box-shadow 0.15s ease;scrollbar-width:thin;';
    textarea.onfocus = () => {
      textarea.style.borderColor = '#38bdf8';
      textarea.style.boxShadow = '0 0 0 2px rgba(56,189,248,0.2)';
    };
    textarea.onblur = () => {
      textarea.style.borderColor = 'rgba(56,189,248,0.22)';
      textarea.style.boxShadow = 'none';
    };
    let repositionModal = () => {};
    const attachedImages = [];
    const previewContainer = document.createElement('div');
    previewContainer.style.cssText = 'display:none;flex-wrap:wrap;gap:6px;padding:4px 0;max-height:100px;overflow-y:auto;';

    const renderPreviews = () => {
      previewContainer.innerHTML = '';
      if (attachedImages.length === 0) {
        previewContainer.style.display = 'none';
        return;
      }
      previewContainer.style.display = 'flex';
      attachedImages.forEach((img, idx) => {
        const item = document.createElement('div');
        item.className = 'antifan-preview-item';
        item.style.cssText = 'position:relative;width:46px;height:46px;border-radius:4px;border:1px solid #38bdf8;overflow:hidden;background:#0f172a;flex-shrink:0;';
        item.innerHTML = '<img src="' + img.dataUrl + '" style="width:100%;height:100%;object-fit:cover;" title="' + (img.name || 'Ảnh') + '" /><button type="button" class="antifan-preview-del" style="position:absolute;top:1px;right:1px;background:rgba(0,0,0,0.7);color:#ef4444;border:none;border-radius:50%;width:14px;height:14px;font:bold 9px sans-serif;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0;">✕</button>';
        const delBtn = item.querySelector('button');
        if (delBtn) {
          delBtn.onclick = (e) => {
            e.stopPropagation();
            attachedImages.splice(idx, 1);
            renderPreviews();
          };
        }
        previewContainer.appendChild(item);
      });
      repositionModal();
    };

    const addImage = (name, dataUrl) => {
      if (!dataUrl) return;
      attachedImages.push({ name: name || ('image_' + (attachedImages.length + 1) + '.png'), dataUrl: dataUrl });
      renderPreviews();
      if (statusMsg.style.display !== 'none') statusMsg.style.display = 'none';
    };

    const statusMsg = document.createElement('div');
    statusMsg.id = 'statusMsg';
    statusMsg.style.cssText = 'display:none;color:#ef4444;font-size:10.5px;padding-top:2px;line-height:1.2;font-weight:500;';

    // Footer is deliberately bare: image attach lives on clipboard paste / drag-drop,
    // so the modal stays compact on small screens. Copy Prompt publishes the same
    // artifacts but leaves the terminal untouched.
    const footer = document.createElement('div');
    footer.id = 'antifanModalFooter';
    footer.className = 'antifan-modal-footer';
    footer.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:2px;';
    footer.innerHTML = '<span style="font-size:10px;color:#64748b;display:flex;align-items:center;gap:3px;" title="Dán ảnh trực tiếp từ clipboard"><span>📎</span><span>Dán ảnh (Ctrl+V)</span></span><div style="display:flex;align-items:center;gap:6px;"><button id="btnModalCopy" type="button" style="background:rgba(15,23,42,0.85);border:1px solid rgba(255,255,255,0.1);color:#cbd5e1;border-radius:6px;padding:5px 11px;font-size:11px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px;transition:all 0.15s ease;" title="Copy prompt đầy đủ (kèm annotation + ảnh) và không gửi vào terminal">📋 Copy Prompt</button><button id="btnModalSend" type="button" style="background:linear-gradient(135deg,#0284c7 0%,#0369a1 100%);border:1px solid rgba(56,189,248,0.5);color:#ffffff;border-radius:6px;padding:5px 14px;font-size:11px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px;box-shadow:0 2px 8px rgba(2,132,199,0.35);transition:all 0.15s ease;" title="Gửi và thực thi ngay">Gửi ↑</button></div>';
    const modalStyle = document.createElement('style');
    modalStyle.textContent = '#' + MODAL_ID + ',#' + MODAL_ID + ' *{box-sizing:border-box !important;text-shadow:none !important;letter-spacing:normal !important;text-transform:none !important;}#' + MODAL_ID + ' div{margin:0 !important;padding:0 !important;border:none !important;background:transparent !important;min-height:0 !important;height:auto !important;}#' + MODAL_ID + ' .antifan-modal-header{display:flex !important;flex-direction:row !important;align-items:center !important;justify-content:space-between !important;gap:8px !important;padding-bottom:8px !important;border-bottom:1px solid rgba(255,255,255,0.08) !important;width:100% !important;box-sizing:border-box !important;}#' + MODAL_ID + ' .antifan-modal-title-wrap{display:flex !important;flex-direction:row !important;align-items:center !important;gap:6px !important;min-width:0 !important;flex:1 1 auto !important;}#' + MODAL_ID + ' .antifan-selector-badge{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace !important;font-size:11.5px !important;font-weight:600 !important;color:#38bdf8 !important;overflow:hidden !important;text-overflow:ellipsis !important;white-space:nowrap !important;min-width:0 !important;flex:1 1 auto !important;line-height:1.3 !important;}#' + MODAL_ID + ' #btnModalClose{background:rgba(255,255,255,0.05) !important;border:1px solid rgba(255,255,255,0.1) !important;color:#94a3b8 !important;font-size:11px !important;cursor:pointer !important;padding:2px 7px !important;display:inline-flex !important;flex-direction:row !important;align-items:center !important;gap:4px !important;border-radius:4px !important;transition:all 0.15s ease !important;flex-shrink:0 !important;}#' + MODAL_ID + ' #btnModalClose:hover{background:rgba(239,68,68,0.18) !important;border-color:rgba(239,68,68,0.35) !important;color:#f87171 !important;}#' + MODAL_ID + ' .antifan-term-row{display:flex !important;flex-direction:row !important;align-items:center !important;justify-content:space-between !important;gap:6px !important;background:rgba(15,23,42,0.6) !important;border:1px solid rgba(255,255,255,0.07) !important;border-radius:7px !important;padding:4px 8px !important;font-size:11px !important;box-sizing:border-box !important;width:100% !important;}#' + MODAL_ID + ' #antifanChipRow{display:flex !important;flex-direction:row !important;align-items:center !important;gap:6px !important;padding:1px 0 !important;width:100% !important;box-sizing:border-box !important;}#' + MODAL_ID + ' #antifanChipRow button{flex:1 1 0 !important;display:inline-flex !important;flex-direction:row !important;align-items:center !important;justify-content:center !important;gap:4px !important;border-radius:7px !important;padding:5px 8px !important;font-size:11px !important;cursor:pointer !important;white-space:nowrap !important;transition:all 0.18s ease !important;text-align:center !important;box-sizing:border-box !important;min-width:0 !important;}#' + MODAL_ID + ' textarea{width:100% !important;min-height:62px !important;max-height:180px !important;background:rgba(2,6,23,0.85) !important;border:1px solid rgba(56,189,248,0.22) !important;border-radius:7px !important;color:#f8fafc !important;padding:8px 10px !important;font-size:12px !important;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif !important;outline:none !important;resize:none !important;box-sizing:border-box !important;line-height:1.45 !important;overflow-y:auto !important;transition:border-color 0.15s ease,box-shadow 0.15s ease !important;scrollbar-width:thin !important;}#' + MODAL_ID + ' textarea:focus{border-color:#38bdf8 !important;box-shadow:0 0 0 2px rgba(56,189,248,0.2) !important;}#' + MODAL_ID + ' .antifan-modal-footer{display:flex !important;flex-direction:row !important;align-items:center !important;justify-content:space-between !important;gap:8px !important;padding-top:2px !important;width:100% !important;box-sizing:border-box !important;}#' + MODAL_ID + ' button{text-transform:none !important;letter-spacing:normal !important;margin:0 !important;line-height:1.3 !important;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif !important;}#' + MODAL_ID + ' select{margin:0 !important;line-height:1.3 !important;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif !important;}#' + MODAL_ID + ' #btnModalCopy:hover{background:rgba(30,41,59,0.9) !important;color:#f8fafc !important;}#' + MODAL_ID + ' #btnModalSend:hover{filter:brightness(1.1) !important;box-shadow:0 4px 14px rgba(2,132,199,0.5) !important;}';
    // Page-CSS isolation for the pieces the inline cssText cannot defend: the dialog root, the
    // "Gửi tới" select and its option/optgroup popup. A storefront rule like
    // select{color:#000;background:#fff !important} or dialog{...} otherwise wins over the
    // inline declarations above. Properties that scripts mutate inline (top/left, border-color,
    // display, background/color of chips, opacity) are intentionally absent here: an !important
    // rule would freeze them.
    modalStyle.textContent += '#' + MODAL_ID + '{position:fixed !important;z-index:2147483647 !important;display:flex !important;flex-direction:column !important;gap:8px !important;box-sizing:border-box !important;margin:0 !important;padding:12px 14px !important;width:min(94vw,420px) !important;min-width:0 !important;max-width:none !important;max-height:calc(100vh - 20px) !important;overflow:hidden !important;background:rgba(11,17,27,0.96) !important;color:#e2e8f0 !important;color-scheme:dark !important;border-radius:12px !important;transform:none !important;filter:none !important;opacity:1 !important;visibility:visible !important;font:12px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif !important;text-align:left !important;}'
      + '#' + MODAL_ID + ' select{flex:1 1 0 !important;min-width:0 !important;width:auto !important;max-width:100% !important;height:auto !important;min-height:0 !important;box-sizing:border-box !important;color-scheme:dark !important;background-color:rgba(2,6,23,0.9) !important;color:#38bdf8 !important;border:1px solid rgba(56,189,248,0.25) !important;border-radius:5px !important;padding:3px 6px !important;font-size:11px !important;font-weight:500 !important;text-overflow:ellipsis !important;}'
      + '#' + MODAL_ID + ' option,#' + MODAL_ID + ' optgroup{background-color:#0f172a !important;color:#e2e8f0 !important;font-style:normal !important;}'
      + '#' + MODAL_ID + ' optgroup{color:#94a3b8 !important;font-weight:600 !important;}'
      + '#' + MODAL_ID + ' option:disabled{color:#64748b !important;}'
      + '#' + MODAL_ID + ' button{width:auto !important;min-width:0 !important;min-height:0 !important;height:auto !important;max-width:none !important;}'
      + '#' + MODAL_ID + ' textarea{display:block !important;margin:0 !important;}'
      + '#' + MODAL_ID + ' *{font-family:inherit !important;}'
      + '#' + MODAL_ID + ' #btnModalCopy{background:rgba(15,23,42,0.85) !important;color:#cbd5e1 !important;border:1px solid rgba(255,255,255,0.1) !important;}'
      + '#' + MODAL_ID + ' #btnModalSend{background:linear-gradient(135deg,#0284c7 0%,#0369a1 100%) !important;color:#ffffff !important;border:1px solid rgba(56,189,248,0.5) !important;box-shadow:0 2px 8px rgba(2,132,199,0.35) !important;}'
      // The blanket div/button resets above would otherwise flatten the attachment thumbnail
      // (border, background, height) and resize its 14px delete button.
      + '#' + MODAL_ID + ' .antifan-preview-item{width:46px !important;height:46px !important;border:1px solid #38bdf8 !important;background:#0f172a !important;border-radius:4px !important;}'
      + '#' + MODAL_ID + ' .antifan-preview-del{width:14px !important;height:14px !important;min-width:14px !important;min-height:14px !important;padding:0 !important;}';
    modal.appendChild(modalStyle);
    modal.appendChild(header);
    modal.appendChild(termRow);
    modal.appendChild(chipRow);
    modal.appendChild(textarea);
    modal.appendChild(previewContainer);
    modal.appendChild(statusMsg);
    modal.appendChild(footer);
    targetParent.appendChild(modal);
    // Stable placement: resolve placement once on modal open so typing or resizing
    // never causes erratic flipping ('lệch lung tung') between top and bottom.
    let initialPlacement = null;
    repositionModal = () => {
      const modalW = modal.offsetWidth || 340;
      const modalH = modal.offsetHeight || 210;
      const vpW = window.innerWidth || document.documentElement.clientWidth || 400;
      const vpH = window.innerHeight || document.documentElement.clientHeight || 600;

      if (!initialPlacement) {
        const spaceBelow = vpH - (r.bottom + 6);
        const spaceAbove = r.top - 6;
        if (spaceBelow < modalH + 12 && spaceAbove > spaceBelow) {
          initialPlacement = 'above';
        } else {
          initialPlacement = 'below';
        }
      }

      let top;
      if (initialPlacement === 'above') {
        top = r.top - modalH - 6;
        if (top < 12) top = 12;
      } else {
        top = r.bottom + 6;
        if (top + modalH > vpH - 12) {
          top = Math.max(12, vpH - modalH - 12);
        }
      }

      let left = r.left;
      if (left + modalW > vpW - 12) {
        left = Math.max(12, vpW - modalW - 12);
      }
      left = Math.max(12, left);

      modal.style.top = top + 'px';
      modal.style.left = left + 'px';
      hardenInline(modal);
    };

    repositionModal();
    if (typeof modal.showModal === 'function') {
      try { modal.showModal(); } catch {}
    }
    // Default prompt: queued to the agent (/queue) in Direct Edit mode, so the
    // user only types the actual request and Core stays untraced until ticked.
    syncPromptTags();
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    const textareaAutoGrow = () => {
      textarea.style.height = 'auto';
      const scrollH = textarea.scrollHeight;
      const targetH = Math.max(62, Math.min(180, scrollH));
      textarea.style.height = targetH + 'px';
      repositionModal();
    };
    textareaAutoGrow();
    textarea.addEventListener('input', textareaAutoGrow);

    // Helper function to process any image blob or file
    const processImageFile = (fileOrBlob, defaultName) => {
      if (!fileOrBlob) return;
      const reader = new FileReader();
      reader.onload = (e) => {
        if (e.target && typeof e.target.result === 'string') {
          addImage(fileOrBlob.name || defaultName || ('image_' + (attachedImages.length + 1) + '.png'), e.target.result);
        }
      };
      reader.readAsDataURL(fileOrBlob);
    };

    // Robust Clipboard Paste Handler (handles items, files, and HTML img tags)
    const handlePasteData = (clipboardData, ev) => {
      if (!clipboardData) return false;
      let handled = false;

      // 1. Check clipboard items (blobs / images / files)
      const items = clipboardData.items;
      if (items && items.length > 0) {
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (item.type && item.type.startsWith('image/')) {
            const blob = item.getAsFile();
            if (blob) {
              processImageFile(blob, 'pasted_image_' + (attachedImages.length + 1) + '.png');
              handled = true;
              break;
            }
          } else if (item.kind === 'file') {
            const file = item.getAsFile();
            if (file && (file.type.startsWith('image/') || /\\.(png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i.test(file.name))) {
              processImageFile(file, file.name);
              handled = true;
              break;
            }
          }
        }
      }

      // 2. Check clipboard files ONLY if not already handled by items
      if (!handled) {
        const files = clipboardData.files;
        if (files && files.length > 0) {
          for (let i = 0; i < files.length; i++) {
            const file = files[i];
            if (file && (file.type.startsWith('image/') || /\\.(png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i.test(file.name))) {
              processImageFile(file, file.name);
              handled = true;
              break;
            }
          }
        }
      }

      // 3. Check HTML content for embedded <img> data URLs
      if (!handled) {
        const html = clipboardData.getData('text/html');
        if (html) {
          const match = html.match(/<img[^>]+src=["'](data:image\\/[^"']+)["']/i);
          if (match && match[1]) {
            addImage('pasted_image_' + (attachedImages.length + 1) + '.png', match[1]);
            handled = true;
          }
        }
      }

      if (handled && ev) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      return handled;
    };

    const onGlobalPaste = (ev) => {
      if (!isModalOpen) return;
      const cb = ev.clipboardData || window.clipboardData;
      handlePasteData(cb, ev);
    };

    // Global keydown handler for modal: Escape dismiss
    const onGlobalKeyDown = (ev) => {
      if (!isModalOpen) return;
      if (ev.key === 'Escape') {
        prevent(ev);
        cleanupModalListeners();
        try { if (typeof modal.close === 'function') modal.close(); } catch {}
        modal.remove();
        isModalOpen = false;
        if (pickedList.length === 0) {
          publishPick({ canceled: true });
        }
        return;
      }
    };

    window.addEventListener('paste', onGlobalPaste, true);
    window.addEventListener('keydown', onGlobalKeyDown, true);

    let cleanupModalListeners = () => {
      window.removeEventListener('paste', onGlobalPaste, true);
      window.removeEventListener('keydown', onGlobalKeyDown, true);
    };
    if (typeof modal.addEventListener === 'function') {
      modal.addEventListener('cancel', (ev) => {
        ev.preventDefault();
        cleanupModalListeners();
        try { if (typeof modal.close === 'function') modal.close(); } catch {}
        modal.remove();
        isModalOpen = false;
        if (pickedList.length === 0) {
          publishPick({ canceled: true });
        }
      });
    }
    // Theme focus traps may attempt to reclaim focus while their modal is open.
    // Keep the annotation editor interactive until it is explicitly closed.
    const onAnnotationFocusIn = (ev) => {
      if (!isModalOpen || !modal.isConnected) return;
      const target = ev && ev.target;
      if (target && modal.contains(target)) return;
      if (ev) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      setTimeout(() => {
        if (isModalOpen && modal.isConnected && !modal.contains(document.activeElement)) textarea.focus();
      }, 0);
    };
    window.addEventListener('focusin', onAnnotationFocusIn, true);
    window.addEventListener('resize', repositionModal);
    const previousCleanupModalListeners = cleanupModalListeners;
    cleanupModalListeners = () => {
      previousCleanupModalListeners();
      window.removeEventListener('focusin', onAnnotationFocusIn, true);
      window.removeEventListener('resize', repositionModal);
    };

    // Drag & Drop image files onto modal
    modal.addEventListener('dragover', (e) => { e.preventDefault(); modal.style.borderColor = '#38bdf8'; });
    modal.addEventListener('dragleave', () => { modal.style.borderColor = '#2c6d98'; });
    modal.addEventListener('drop', (e) => {
      e.preventDefault();
      modal.style.borderColor = '#2c6d98';
      if (e.dataTransfer && e.dataTransfer.files) {
        Array.from(e.dataTransfer.files).forEach((file) => {
          if (file.type && (file.type.startsWith('image/') || /\\.(png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i.test(file.name))) {
            processImageFile(file, file.name);
          }
        });
      }
    });

    const doSubmit = (options) => {
      if (isSubmitting) return;
      const copyOnly = !!(options && options.copyOnly);
      // Keyboard submit shares this path with the button: a send without any
      // running target is silently dropped downstream, so refuse it here.
      // Copy Prompt stays allowed — it is the documented escape when nothing
      // live can receive the pick.
      if (!copyOnly && !hasSendTarget) return;
      // The textarea carries the mode tags; re-derive the prompt from chip state
      // so a cleared textarea (/queue + tags only) is still validated as empty
      // instead of shipping a body-less tagged comment.
      let promptBody = stripManagedTags();
      let bodyHasContent = promptBody.length > 0;
      if (!bodyHasContent && attachedImages.length === 0) {
        statusMsg.textContent = 'Vui lòng nhập mô tả hoặc đính kèm ảnh trước khi gửi.';
        statusMsg.style.display = 'block';
        textarea.focus();
        return;
      }
      if (!bodyHasContent && attachedImages.length > 0) {
        promptBody = 'Kiểm tra phần tử này theo ảnh đính kèm.';
      }
      const userComment = buildUserComment(promptBody);
      statusMsg.style.display = 'none';

      isSubmitting = true;
      textarea.disabled = true;
      const submitBtn = modal.querySelector('#btnModalSend');
      const copyBtn = modal.querySelector('#btnModalCopy');
      const activeBtn = copyOnly ? copyBtn : submitBtn;
      if (activeBtn) {
        activeBtn.disabled = true;
        activeBtn.textContent = copyOnly ? 'Đang copy...' : 'Đang gửi...';
        activeBtn.style.opacity = '0.6';
        activeBtn.style.cursor = 'default';
      }
      if (copyOnly && submitBtn) submitBtn.disabled = true;
      if (!copyOnly && copyBtn) copyBtn.disabled = true;
      cleanupModalListeners();
      try {
        // 1. Re-measure fresh rect on submit to eliminate any scroll/layout drift
        const freshRect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
        const computed = window.getComputedStyle ? window.getComputedStyle(el) : {};

        const pruneOuterHtml = (html) => {
          if (!html || typeof html !== 'string') return '';
          let res = html.replace(/d="[^"]{60,}"/gi, 'd="[svg-path-data]"');
          res = res.replace(/src="data:image\\/[^;]+;base64,[^"]{60,}"/gi, 'src="data:[image-base64]"');
          return res.slice(0, 8000);
        };

        let liquidContext = {};
        try {
          const closestSec = el.closest ? el.closest('[data-section-id], [data-section-type], section[id^="shopify-section-"], section[id^="haravan-section-"], [id^="shopify-section-"]') : null;
          liquidContext = {
            sectionId: closestSec ? (closestSec.getAttribute('data-section-id') || closestSec.id) : undefined,
            sectionType: closestSec ? closestSec.getAttribute('data-section-type') : undefined,
            productId: el.getAttribute ? (el.getAttribute('data-product-id') || el.closest('[data-product-id]')?.getAttribute('data-product-id')) : undefined,
            variantId: el.getAttribute ? (el.getAttribute('data-variant-id') || el.closest('[data-variant-id]')?.getAttribute('data-variant-id')) : undefined,
            settingId: el.getAttribute ? (el.getAttribute('setting-id') || el.closest('[setting-id]')?.getAttribute('setting-id')) : undefined,
          };
        } catch {}

        const styles = {
          fontFamily: computed.fontFamily || '',
          fontSize: computed.fontSize || '',
          fontWeight: computed.fontWeight || '',
          color: computed.color || '',
          backgroundColor: computed.backgroundColor || '',
          display: computed.display || '',
          position: computed.position || '',
          padding: computed.padding || '',
          margin: computed.margin || '',
          width: computed.width || '',
          height: computed.height || '',
        };

        const robustIdentity = resolveRobustElementIdentity(el);
        const sourceHints = extractSourceHints(el);
        const boxModel = extractBoxModel(el, computed, freshRect);
        const parentLayout = extractParentLayout(el);
        const siblingSemantics = extractSiblingSemantics(el);

        const pickedAttributes = {};
        try {
          const rawNames = typeof el.getAttributeNames === 'function'
            ? el.getAttributeNames()
            : (el.attributes && (typeof el.attributes[Symbol.iterator] === 'function' || Array.isArray(el.attributes)))
              ? Array.from(el.attributes).map((a) => (typeof a === 'string' ? a : (a && a.name) || ''))
              : (el.attributes ? Object.keys(el.attributes) : []);
          for (const rawName of rawNames) {
            if (Object.keys(pickedAttributes).length >= 20) break;
            if (!rawName || typeof rawName !== 'string') continue;
            const name = rawName.toLowerCase();
            if (name !== 'id' && name !== 'class' && !name.startsWith('data-')) continue;
            const val = el.getAttribute ? el.getAttribute(rawName) : (el.attributes ? el.attributes[rawName] : null);
            if (val !== null && val !== undefined) {
              pickedAttributes[name] = String(val).slice(0, 200);
            }
          }
          if (!pickedAttributes.id && el.id && Object.keys(pickedAttributes).length < 20) {
            pickedAttributes.id = String(el.id).slice(0, 200);
          }
          if (!pickedAttributes.class && el.classList && el.classList.length > 0 && Object.keys(pickedAttributes).length < 20) {
            pickedAttributes.class = Array.from(el.classList).join(' ').slice(0, 200);
          }
        } catch {}

        const pickedItem = {
          tag: (el.tagName || 'div').toLowerCase(),
          tagName: (el.tagName || 'div').toLowerCase(),
          id: el.id || undefined,
          classes: Array.from(el.classList || []),
          attributes: pickedAttributes,
          textSnippet: (el.textContent || '').trim().slice(0, 120),
          textContent: (el.textContent || '').trim().slice(0, 1500),
          xpath: getXPath(el),
          selector: robustIdentity.primarySelector,
          isUnique: robustIdentity.isUnique,
          matchCount: robustIdentity.matchCount,
          captureTimeDomIndex: robustIdentity.captureTimeDomIndex,
          isClone: robustIdentity.isClone,
          canonicalEvidence: robustIdentity.canonicalEvidence,
          relativeSubpath: robustIdentity.relativeSubpath,
          relativeSubpathStability: robustIdentity.relativeSubpathStability,
          isLoopItem: robustIdentity.isLoopItem,
          indexStability: robustIdentity.indexStability,
          sourceHints: sourceHints,
          boxModel: boxModel,
          parentLayout: parentLayout,
          siblingSemantics: siblingSemantics,
          domAncestry: getDomAncestry(el),
          dimensions: Math.round(freshRect.width) + ' x ' + Math.round(freshRect.height) + ' px',
          outerHTML: pruneOuterHtml(el.outerHTML || ''),
          liquidContext: liquidContext,
          computedStyles: styles,
          userComment: userComment,
          targetSessionId: (() => {
            const chosen = termSelect ? termSelect.value : (termContext.selectedSessionId || undefined);
            if (chosen && window.__antifanTerminalContext) {
              window.__antifanTerminalContext.annotationSessionId = chosen;
            }
            return chosen;
          })(),
          mode: mode,
          actionChip: activeActionChip || undefined,
          copyOnly: copyOnly || undefined,
          attachedImages: attachedImages.slice(0, 6),
          rect: {
            x: Math.round(freshRect.left + window.scrollX),
            y: Math.round(freshRect.top + window.scrollY),
            width: Math.round(freshRect.width),
            height: Math.round(freshRect.height),
          },
          clientRect: {
            x: Math.round(freshRect.left),
            y: Math.round(freshRect.top),
            width: Math.round(freshRect.width),
            height: Math.round(freshRect.height),
          },
          position: {
            x: Math.round(freshRect.left),
            y: Math.round(freshRect.top),
            width: Math.round(freshRect.width),
            height: Math.round(freshRect.height),
            scrollX: Math.round(window.scrollX || window.pageXOffset || 0),
            scrollY: Math.round(window.scrollY || window.pageYOffset || 0),
          },
          viewport: {
            width: window.innerWidth || document.documentElement.clientWidth || 0,
            height: window.innerHeight || document.documentElement.clientHeight || 0,
            devicePixelRatio: window.devicePixelRatio || 1,
            scrollX: Math.round(window.scrollX || window.pageXOffset || 0),
            scrollY: Math.round(window.scrollY || window.pageYOffset || 0),
            screenWidth: window.screen ? window.screen.width : 0,
            screenHeight: window.screen ? window.screen.height : 0,
            colorDepth: window.screen ? window.screen.colorDepth : 24,
            orientation: window.screen?.orientation?.type || (window.innerWidth > window.innerHeight ? 'landscape-primary' : 'portrait-primary'),
            userAgent: navigator.userAgent,
          },
          interactionState: {
            hovered: false,
            focused: document.activeElement === el,
            disabled: !!(el.disabled || (el.getAttribute && el.getAttribute('disabled'))),
            ariaExpanded: el.getAttribute ? el.getAttribute('aria-expanded') : null,
            ariaSelected: el.getAttribute ? el.getAttribute('aria-selected') : null,
            ariaChecked: el.getAttribute ? el.getAttribute('aria-checked') : null,
            visibility: computed.visibility || '',
            display: computed.display || '',
            opacity: computed.opacity || '',
            zIndex: computed.zIndex || '',
          },
          accessibilitySnapshot: {
            role: (el.getAttribute && el.getAttribute('role')) || (el.tagName || '').toLowerCase(),
            ariaLabel: (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || undefined,
            ariaDescribedBy: (el.getAttribute && el.getAttribute('aria-describedby')) || undefined,
            tabIndex: el.tabIndex || 0,
            disabled: !!(el.disabled || (el.getAttribute && el.getAttribute('disabled'))),
          },
          timestamp: Date.now(),
        };

        if (isMultiMode) {
          pickedList.push(pickedItem);
          const pin = document.createElement('div');
          pin.className = PIN_CLASS;
          pin.style.cssText = 'position:fixed;z-index:2147483645;background:#087ff5;color:#fff;border-radius:50%;width:20px;height:20px;display:flex;align-items:center;justify-content:center;font:bold 11px sans-serif;box-shadow:0 2px 6px rgba(0,0,0,0.5);pointer-events:none;';
          pin.textContent = String(pickedList.length);
          pin.style.top = Math.max(0, freshRect.top - 10) + 'px';
          pin.style.left = Math.max(0, freshRect.left - 10) + 'px';
          (document.documentElement || document.body).appendChild(pin);
          cleanupModalListeners();
          try { modal.remove(); } catch {}
          isModalOpen = false;
          isSubmitting = false;
          updateMultiDock();
        } else {
          const publishNow = () => {
            cleanupModalListeners();
            try { modal.remove(); } catch {}
            publishPick(pickedItem);
          };
          // Copy Prompt must resolve its clipboard write before the host replaces
          // the text with the full prompt (artifact paths included), so the
          // complete prompt is always the last value written.
          if (copyOnly && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(userComment).then(publishNow, publishNow);
          } else {
            publishNow();
          }
        }
      } catch (err) {
        console.error('[antifan-inspect] doSubmit error:', err);
        try {
          cleanupModalListeners();
          try { modal.remove(); } catch {}
          publishPick({
            selector: el.tagName ? el.tagName.toLowerCase() : 'div',
            userComment: userComment,
            targetSessionId: termSelect ? termSelect.value : undefined,
            attachedImages: attachedImages.slice(0, 6),
            timestamp: Date.now(),
            mode: mode,
            actionChip: activeActionChip || undefined,
            copyOnly: copyOnly || undefined,
          });
        } catch {}
      }
    };

    const copyPromptBtn = modal.querySelector('#btnModalCopy');
    if (copyPromptBtn) {
      copyPromptBtn.onclick = (ev) => {
        if (ev) {
          ev.preventDefault();
          ev.stopPropagation();
        }
        doSubmit({ copyOnly: true });
      };
      copyPromptBtn.onpointerdown = (ev) => {
        if (ev) ev.stopPropagation();
      };
    }
    const sendBtn = modal.querySelector('#btnModalSend');
    if (sendBtn) {
      // No live target means every send resolves to the same silent dispatch
      // skip — disable the affordance instead of letting it pretend to connect.
      if (!hasSendTarget) {
        sendBtn.disabled = true;
        sendBtn.style.opacity = '0.45';
        sendBtn.style.cursor = 'not-allowed';
        sendBtn.title = 'Không có terminal đang chạy và chưa cấu hình đích Orca — hãy cấu hình đích Orca cho dự án hoặc dùng Copy Prompt';
        statusMsg.textContent = 'Không có terminal AntiFan đang chạy và dự án chưa cấu hình đích Orca. Hãy cấu hình đích Orca cho dự án hoặc dùng Copy Prompt.';
        statusMsg.style.display = 'block';
      } else if (!hasRunningTerminal && orcaTarget) {
        sendBtn.title = 'Gửi qua Orca tới ' + orcaTarget;
      }
      sendBtn.onclick = (ev) => {
        if (ev) {
          ev.preventDefault();
          ev.stopPropagation();
        }
        if (!hasSendTarget) return;
        doSubmit();
      };
      sendBtn.onpointerdown = (ev) => {
        if (ev) ev.stopPropagation();
      };
    }
    textarea.onkeydown = (ev) => {
      if (ev.isComposing || isSubmitting) return;
      if (ev.key === 'Enter' && (ev.shiftKey || ev.altKey)) {
        ev.preventDefault();
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        const val = textarea.value;
        textarea.value = val.substring(0, start) + '\\n' + val.substring(end);
        textarea.selectionStart = textarea.selectionEnd = start + 1;
        textareaAutoGrow();
      } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        doSubmit();
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        doSubmit();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        if (isSubmitting) return;
        cleanupModalListeners();
        try { if (typeof modal.close === 'function') modal.close(); } catch {}
        modal.remove();
        isModalOpen = false;
        if (pickedList.length === 0) {
          publishPick({ canceled: true });
        }
      }
    };
  };
  const onClick = (e) => {
    if (isInteractiveUiEvent(e)) {
      return;
    }
    prevent(e);
    if (isModalOpen || isSubmitting) return;

    const now = Date.now();
    if (now - lastClickTime < 250) return;
    lastClickTime = now;

    let el = resolveElementFromEvent(e);
    if (!el) {
      const path = (e.composedPath && typeof e.composedPath === 'function') ? e.composedPath() : [];
      for (let i = 0; i < path.length; i++) {
        const node = path[i];
        if (node && node.nodeType === 1) {
          if (isExcludedNode(node)) continue;
          el = node;
          break;
        }
      }
    }
    if (!el && e.target && e.target.nodeType === 1 && !isExcludedNode(e.target)) {
      el = e.target;
    }
    if (!el) el = document.body;
    currentTarget = el;
    showCommentModal(el);
  };

  const onPointerDown = (e) => {
    if (isInteractiveUiEvent(e) || isModalOpen || isSubmitting) return;
    const el = resolveElementFromEvent(e);
    if (el) currentTarget = el;
  };

  const onPointerUp = (e) => {
    if (isInteractiveUiEvent(e) || isModalOpen || isSubmitting) return;
    if (e.pointerType === 'touch' || e.pointerType === 'pen') {
      const el = resolveElementFromEvent(e);
      if (el) {
        currentTarget = el;
        onClick(e);
      }
    }
  };

  const onTouchStart = (e) => {
    if (isInteractiveUiEvent(e) || isModalOpen || isSubmitting) return;
    onHover(e);
  };

  const onTouchMove = (e) => {
    if (isInteractiveUiEvent(e) || isModalOpen || isSubmitting) return;
    onHover(e);
  };

  const onTouchEnd = (e) => {
    if (isInteractiveUiEvent(e) || isModalOpen || isSubmitting) return;
    const el = resolveElementFromEvent(e);
    if (el) {
      currentTarget = el;
      onClick(e);
    }
  };

  window.addEventListener('pointermove', onHover, true);
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('touchmove', onTouchMove, { capture: true, passive: true });
  window.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
  window.addEventListener('touchend', onTouchEnd, true);
  window.addEventListener('click', onClick, true);
  window.addEventListener('keydown', onKey, true);
  if (document.documentElement) document.documentElement.style.cursor = 'crosshair';
})();`;

export interface RelativeSubselectorResult {
  subselector: string;
  stability: 'stable' | 'unstable-structural-fallback';
  isStructuralFallback: boolean;
}

export const escapeCSS = (s: string): string => {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(s);
  }
  return String(s).replace(/([!"#$%&'()*+,.\/:;<=>?@[\\\]^`{|}~])/g, '\\$1');
};

export const escapeCSSString = (s: string): string => {
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
};
export function normalizeAnnotationPrompt(userComment: string): string {
  const promptBody = (userComment || '').replace(/^(\s*\/queue\b\s*)+/gi, '').trim();
  return promptBody ? `/queue ${promptBody}` : '';
}

export function computeRelativeSubselectorTS(ownerEl: any, targetEl: any): RelativeSubselectorResult {
  if (!ownerEl || !targetEl || ownerEl === targetEl) {
    return { subselector: '', stability: 'stable', isStructuralFallback: false };
  }

  const cleanClasses: string[] = Array.from(targetEl.classList || [])
    .filter(
      (c: any): c is string =>
        typeof c === 'string' &&
        !c.startsWith('antifan-') &&
        !c.includes('slick-') &&
        !c.includes('swiper-') &&
        !c.includes('active') &&
        !c.includes('hover') &&
        !/^[0-9]/.test(c)
    );

  for (const cls of cleanClasses) {
    const classSel = '.' + escapeCSS(cls);
    try {
      const matches = ownerEl.querySelectorAll(classSel);
      if (matches.length === 1 && matches[0] === targetEl) {
        return { subselector: classSel, stability: 'stable', isStructuralFallback: false };
      }
    } catch {}
  }

  const subAttrs = ['setting-id', 'name', 'type', 'role', 'aria-label'];
  for (const attr of subAttrs) {
    const val = targetEl.getAttribute ? targetEl.getAttribute(attr) : null;
    if (val && typeof val === 'string' && val.length < 80) {
      const attrSel = '[' + attr + '="' + escapeCSSString(val) + '"]';
      try {
        const matches = ownerEl.querySelectorAll(attrSel);
        if (matches.length === 1 && matches[0] === targetEl) {
          return { subselector: attrSel, stability: 'stable', isStructuralFallback: false };
        }
      } catch {}
    }
  }

  const pathParts: string[] = [];
  let curr = targetEl;
  while (curr && curr !== ownerEl && curr.parentElement && pathParts.length < 6) {
    const parent = curr.parentElement;
    const tag = curr.tagName.toLowerCase();
    const siblings = Array.from(parent.children || []).filter((s: any) => s.tagName.toLowerCase() === tag);
    if (siblings.length === 1) {
      pathParts.unshift(tag);
    } else {
      const idx = siblings.indexOf(curr) + 1;
      pathParts.unshift(tag + ':nth-of-type(' + idx + ')');
    }
    curr = parent;
  }

  return {
    subselector: pathParts.join(' > '),
    stability: 'unstable-structural-fallback',
    isStructuralFallback: true,
  };
}

export function resolveRobustElementIdentityTS(el: any, rootDocument?: any): any {
  if (!el || el.nodeType !== 1) {
    return { primarySelector: '', isUnique: false, isClone: false, isLoopItem: false, indexStability: 'stable' };
  }
  const doc = rootDocument || (typeof document !== 'undefined' ? document : null);
  const cloneAncestor = el.closest ? el.closest('.slick-cloned, .swiper-slide-duplicate, [data-cloned="true"]') : null;
  const isClone = Boolean(cloneAncestor);

  const closestSec = el.closest
    ? el.closest('section[id^="shopify-section-"], section[id^="haravan-section-"], [data-section-id], [data-section-type], section, main')
    : null;

  let sectionSelector = '';
  let sectionId = undefined;
  if (closestSec) {
    if (closestSec.id) {
      sectionSelector = '#' + escapeCSS(closestSec.id);
      sectionId = closestSec.id;
    } else if (closestSec.getAttribute && closestSec.getAttribute('data-section-id')) {
      const secAttr = closestSec.getAttribute('data-section-id');
      sectionSelector = '[data-section-id="' + escapeCSSString(secAttr) + '"]';
    }
  }

  const candidateAttrs = ['data-product-id', 'data-handle', 'data-variant-id', 'setting-id', 'data-block-id', 'name'];
  let keyedOwner: any = undefined;
  let ownerKeyAttr: string | undefined = undefined;
  let ownerKeyValue: string | undefined = undefined;

  let curr = el;
  while (curr && curr !== closestSec && curr !== (doc?.body)) {
    for (const attr of candidateAttrs) {
      const val = curr.getAttribute ? curr.getAttribute(attr) : null;
      if (val && typeof val === 'string' && val.length < 100) {
        keyedOwner = curr;
        ownerKeyAttr = attr;
        ownerKeyValue = val;
        break;
      }
    }
    if (keyedOwner) break;
    curr = curr.parentElement;
  }

  const subResult = keyedOwner
    ? computeRelativeSubselectorTS(keyedOwner, el)
    : { subselector: '', stability: 'stable' as const, isStructuralFallback: false };
  const ownerQuery = keyedOwner ? '[' + ownerKeyAttr + '="' + escapeCSSString(ownerKeyValue!) + '"]' : '';
  const composedParts = [sectionSelector, ownerQuery, subResult.subselector].filter(Boolean);
  const composedSelector = composedParts.join(' ').trim();

  const canonicalEvidence: any = {
    isClone,
    ownerKey: ownerKeyAttr,
    ownerValue: ownerKeyValue,
    relativeSubSelector: subResult.subselector,
    canonicalMatchCount: 0,
    canonicalFound: false,
    isUniqueCanonicalTarget: false,
  };

  if (keyedOwner && ownerKeyAttr && ownerKeyValue && doc) {
    const ownerCandidateQuery = [sectionSelector, '[' + ownerKeyAttr + '="' + escapeCSSString(ownerKeyValue) + '"]'].filter(Boolean).join(' ').trim();
    try {
      const allCandidateOwners = Array.from(doc.querySelectorAll(ownerCandidateQuery));
      const nonCloneOwners = allCandidateOwners.filter(
        (cand: any) => cand.closest('.slick-cloned, .swiper-slide-duplicate, [data-cloned="true"]') === null
      );
      canonicalEvidence.canonicalMatchCount = nonCloneOwners.length;

      if (nonCloneOwners.length === 1) {
        const canonicalOwner: any = nonCloneOwners[0];
        if (subResult.subselector) {
          const canonicalTargets = Array.from(canonicalOwner.querySelectorAll(subResult.subselector));
          if (canonicalTargets.length === 1) {
            canonicalEvidence.canonicalFound = true;
            canonicalEvidence.isUniqueCanonicalTarget = true;
          } else if (canonicalTargets.length > 1) {
            canonicalEvidence.canonicalFound = true;
            canonicalEvidence.isUniqueCanonicalTarget = false;
            canonicalEvidence.canonicalTargetCount = canonicalTargets.length;
          }
        } else {
          canonicalEvidence.canonicalFound = true;
          canonicalEvidence.isUniqueCanonicalTarget = true;
        }
      }
    } catch {}
  }

  let isUnique = false;
  let matchCount = 1;
  let captureTimeDomIndex = undefined;

  if (composedSelector && doc) {
    try {
      const allMatches = Array.from(doc.querySelectorAll(composedSelector));
      const realMatches = allMatches.filter(
        (m: any) => m.closest('.slick-cloned, .swiper-slide-duplicate, [data-cloned="true"]') === null
      );

      matchCount = realMatches.length;
      isUnique = realMatches.length === 1;

      const idx = realMatches.indexOf(el);
      if (idx >= 0) captureTimeDomIndex = idx;
    } catch {}
  }

  return {
    primarySelector: composedSelector,
    relativeSubpath: subResult.subselector,
    relativeSubpathStability: subResult.stability,
    isStructuralFallback: subResult.isStructuralFallback,
    keyedOwnerAttr: ownerKeyAttr,
    keyedOwnerValue: ownerKeyValue,
    isUnique,
    matchCount,
    captureTimeDomIndex,
    isClone,
    canonicalEvidence,
    isLoopItem: matchCount > 1,
    indexStability: (matchCount > 1 || subResult.isStructuralFallback) ? 'unstable-on-rerender' : 'stable',
    sectionId,
  };
}

export function extractSourceHintsTS(el: any): any {
  const signals: any[] = [];
  let detectedFramework = 'unknown';
  let frameworkConfidence = 'low';
  let suggestedFile = undefined;
  let suggestedLine = undefined;
  let suggestedComponent = undefined;

  if (!el || el.nodeType !== 1) {
    return { framework: 'unknown', confidence: 'low', signals: [] };
  }

  // 1. Liquid section
  const closestSec = el.closest ? el.closest('section[id^="shopify-section-"], section[id^="haravan-section-"], [data-section-id], [data-section-type]') : null;
  if (closestSec) {
    const isExplicitTheme = /^shopify-section-|^haravan-section-/.test(closestSec.id || '');
    const secId = closestSec.getAttribute('data-section-id') || closestSec.id;
    const secType = closestSec.getAttribute('data-section-type');

    signals.push({
      type: 'liquid-section',
      name: 'sectionId',
      value: String(secId || '').slice(0, 100),
      confidence: isExplicitTheme ? 'high' : 'medium',
    });

    if (secType) {
      signals.push({
        type: 'liquid-section',
        name: 'sectionType',
        value: String(secType).slice(0, 100),
        confidence: isExplicitTheme ? 'high' : 'medium',
      });
    }

    if (isExplicitTheme) {
      detectedFramework = 'liquid';
      frameworkConfidence = 'high';
    }
  }

  // 2. Strict Numeric Validation for sourceLine
  const rawLine = (el.getAttribute('data-source-line') || '').trim();
  if (/^\d+$/.test(rawLine)) {
    const parsedLine = Number(rawLine);
    if (Number.isInteger(parsedLine) && parsedLine > 0 && parsedLine <= 1000000) {
      suggestedLine = parsedLine;
      signals.push({ type: 'build-attribute', name: 'data-source-line', value: String(parsedLine), confidence: 'medium' });
    }
  }

  // 3. Build-time attributes (Astro / LocatorJS / Vite / Next.js)
  const astroFile = el.getAttribute('data-astro-source-file') || el.closest('[data-astro-source-file]')?.getAttribute('data-astro-source-file');
  if (astroFile && typeof astroFile === 'string') {
    suggestedFile = astroFile.slice(0, 300);
    detectedFramework = 'astro';
    frameworkConfidence = 'high';
    signals.push({ type: 'build-attribute', name: 'data-astro-source-file', value: suggestedFile, confidence: 'high' });
  }

  const srcFile = el.getAttribute('data-source-file') || el.getAttribute('data-locatorjs-id') || el.closest('[data-source-file]')?.getAttribute('data-source-file');
  if (srcFile && typeof srcFile === 'string' && !suggestedFile) {
    suggestedFile = srcFile.slice(0, 300);
    signals.push({ type: 'build-attribute', name: 'data-source-file', value: suggestedFile, confidence: 'medium' });
  }

  const sourceLoc = el.getAttribute('data-source-loc') || el.closest('[data-source-loc]')?.getAttribute('data-source-loc');
  if (sourceLoc && typeof sourceLoc === 'string') {
    const locParts = sourceLoc.split(':');
    if (locParts.length >= 2) {
      if (!suggestedFile) suggestedFile = locParts[0]?.slice(0, 300);
      if (!suggestedLine && /^\d+$/.test(locParts[1] || '')) suggestedLine = Number(locParts[1]);
      signals.push({ type: 'build-attribute', name: 'data-source-loc', value: sourceLoc.slice(0, 300), confidence: 'high' });
    }
  }

  const compName = el.getAttribute('data-component') || el.getAttribute('data-component-name') || el.closest('[data-component]')?.getAttribute('data-component');
  if (compName && typeof compName === 'string') {
    suggestedComponent = compName.slice(0, 100);
    signals.push({ type: 'dom-attribute', name: 'data-component', value: suggestedComponent, confidence: 'medium' });
  }

  // 4. React Fiber & Debug Source
  try {
    const fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    if (fiberKey && el[fiberKey]) {
      if (detectedFramework === 'unknown') {
        detectedFramework = 'react';
        frameworkConfidence = 'medium';
      }
      let curr = el[fiberKey];
      let depth = 0;
      while (curr && depth < 10) {
        if (curr._debugSource && !suggestedFile) {
          if (curr._debugSource.fileName) suggestedFile = String(curr._debugSource.fileName).slice(0, 300);
          if (curr._debugSource.lineNumber) suggestedLine = Number(curr._debugSource.lineNumber);
          frameworkConfidence = 'high';
          signals.push({ type: 'react-debug-source', name: '_debugSource', value: `${suggestedFile}:${suggestedLine}`, confidence: 'high' });
        }
        if (curr._debugOwner?.type?.name && !suggestedComponent) {
          suggestedComponent = String(curr._debugOwner.type.name).slice(0, 100);
          signals.push({ type: 'react-debug-owner', name: 'componentName', value: suggestedComponent, confidence: 'high' });
        } else if (typeof curr.type === 'function' && curr.type.name && !suggestedComponent) {
          suggestedComponent = String(curr.type.name).slice(0, 100);
          signals.push({ type: 'react-fiber', name: 'componentName', value: suggestedComponent, confidence: 'medium' });
        }
        curr = curr.return;
        depth++;
      }
    }
  } catch {}

  const getAttrNames = (target: any) => {
    if (!target || !target.attributes) return [];
    if (typeof target.attributes[Symbol.iterator] === 'function' || Array.isArray(target.attributes)) {
      return Array.from(target.attributes).map((a: any) => (typeof a === 'string' ? a : (a && a.name) || ''));
    }
    return Object.keys(target.attributes);
  };
  const attrNames = getAttrNames(el);

  // 5. Vue Framework
  try {
    const isVue = el.__vue__ || el.__vnode || Object.keys(el).some((k) => k.startsWith('__vueParentComponent'));
    const hasVueScopedAttr = attrNames.some((name: string) => typeof name === 'string' && /^data-v-[a-f0-9]+$/i.test(name));
    if (isVue || hasVueScopedAttr) {
      if (detectedFramework === 'unknown') {
        detectedFramework = 'vue';
        frameworkConfidence = hasVueScopedAttr ? 'high' : 'medium';
      }
      signals.push({ type: 'vue-component', name: 'vueSignal', value: hasVueScopedAttr ? 'scoped-css' : 'vnode', confidence: 'medium' });
    }
  } catch {}

  // 6. Svelte Framework
  try {
    const classNames = typeof el.className === 'string' ? el.className : '';
    const isSvelteClass = /svelte-[a-z0-9]+/i.test(classNames);
    const hasSvelteAttr = attrNames.some((name: string) => typeof name === 'string' && name.startsWith('data-svelte-'));
    if (isSvelteClass || hasSvelteAttr) {
      if (detectedFramework === 'unknown') {
        detectedFramework = 'svelte';
        frameworkConfidence = 'high';
      }
      signals.push({ type: 'svelte-component', name: 'svelteSignal', value: isSvelteClass ? 'scoped-class' : 'data-svelte', confidence: 'high' });
    }
  } catch {}

  return {
    framework: detectedFramework,
    confidence: frameworkConfidence,
    suggestedFile,
    suggestedLine,
    suggestedComponent,
    signals,
  };
}
