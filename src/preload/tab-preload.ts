/**
 * AntiFan Browser Desktop — Tab Preload Script
 * Lightweight preload for JSON Viewer, tab utilities, and anti-detection consistency.
 */
import { contextBridge, ipcRenderer } from 'electron';

// 1. Browser Identity Baseline
(() => {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return;
  try {
    Object.defineProperty(navigator, 'webdriver', { get: () => false, configurable: true });
  } catch {}
})();

const isGoogleProperty = typeof window !== 'undefined' && (
  /(^|\.)(google\.(com?(\.[a-z]{2})?|[a-z]{2})|youtube\.com|googleapis\.com|gstatic\.com|1e100\.net|gvt1\.com)$/i.test(window.location.hostname || '')
);

if (!isGoogleProperty) {
// 2. Haravan Auto JSON Viewer (Tree View & Unicode Decoded - JSON endpoints only)
window.addEventListener('DOMContentLoaded', () => {
  try {
    // Only run on explicit JSON document endpoints or single <pre> raw responses
    const isJsonDoc =
      document.contentType === 'application/json' ||
      document.contentType === 'text/json' ||
      (document.body && document.body.children.length === 1 && document.body.children[0]?.tagName === 'PRE');
    if (!isJsonDoc) return;

    const rawEl = document.querySelector('pre') || document.body;
    const raw = rawEl ? (rawEl.textContent || '') : '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length < 2) return;

    let parsed: any = null;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { parsed = JSON.parse(trimmed); } catch {}
    }
    if (!parsed) return;
    if (document.getElementById('jvTree')) return;
    const esc = (s: any) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    const renderValue = (v: any): string => {
      if (v === null) return '<span class="jv-null">null</span>';
      if (typeof v === 'string') return '<span class="jv-str">"' + esc(v) + '"</span>';
      if (typeof v === 'number') return '<span class="jv-num">' + v + '</span>';
      if (typeof v === 'boolean') return '<span class="jv-bool">' + v + '</span>';
      return '';
    };

    const renderNode = (key: string | null, v: any, depth: number): string => {
      const keyHtml = key === null ? '' : '<span class="jv-key">"' + esc(key) + '"</span><span class="jv-br">: </span>';
      if (Array.isArray(v)) {
        if (v.length === 0) return '<div class="jv-node">' + keyHtml + '<span class="jv-br">[</span><span class="jv-br">]</span></div>';
        const children = v.map((item) => renderNode(null, item, depth + 1)).join('');
        return '<div class="jv-node"><span class="jv-toggle">▾</span>' + keyHtml + '<span class="jv-br">[</span> <span class="jv-badge">' + v.length + ' items</span></div><div class="jv-children">' + children + '</div><div class="jv-close"><span class="jv-br">]</span></div>';
      }
      if (v && typeof v === 'object') {
        const entries = Object.entries(v);
        if (entries.length === 0) return '<div class="jv-node">' + keyHtml + '<span class="jv-br">{</span><span class="jv-br">}</span></div>';
        const children = entries.map(([k, item]) => renderNode(k, item, depth + 1)).join('');
        return '<div class="jv-node"><span class="jv-toggle">▾</span>' + keyHtml + '<span class="jv-br">{</span> <span class="jv-badge">' + entries.length + ' keys</span></div><div class="jv-children">' + children + '</div><div class="jv-close"><span class="jv-br">}</span></div>';
      }
      return '<div class="jv-node">' + keyHtml + renderValue(v) + '</div>';
    };

    const style = document.createElement('style');
    style.textContent = `
      :root { --jv-bg:#121216; --jv-panel:#1a1a22; --jv-border:#2a2a36; --jv-muted:#94a3b8; --jv-text:#f1f5f9; --jv-str:#86efac; --jv-num:#fdba74; --jv-bool:#93c5fd; --jv-null:#94a3b8; --jv-key:#c084fc; --jv-br:#64748b; }
      * { box-sizing: border-box; }
      body { margin: 0; padding: 0; background: var(--jv-bg) !important; color: var(--jv-text) !important; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
      .jv-header { position: sticky; top: 0; z-index: 1000; display: flex; align-items: center; justify-content: space-between; padding: 8px 16px; background: var(--jv-panel); border-bottom: 1px solid var(--jv-border); font-size: 12px; }
      .jv-header-left { display: flex; align-items: center; gap: 10px; }
      .jv-header-title { font-weight: 600; color: #38bdf8; display: flex; align-items: center; gap: 6px; }
      .jv-header-actions { display: flex; align-items: center; gap: 6px; }
      .jv-btn { background: #272732; color: #cbd5e1; border: 1px solid var(--jv-border); border-radius: 4px; padding: 4px 10px; font-size: 11px; cursor: pointer; transition: all 0.12s ease; }
      .jv-btn:hover { background: #0284c7; color: #ffffff; border-color: #0284c7; }
      .jv-tree { padding: 16px 20px; font-family: ui-monospace, "Cascadia Code", Consolas, monospace; font-size: 12.5px; line-height: 1.6; white-space: normal; overflow-wrap: break-word; }
      .jv-node { padding: 1px 6px; border-radius: 4px; transition: background 0.1s ease; }
      .jv-node:hover { background: rgba(255, 255, 255, 0.05); }
      .jv-toggle { cursor: pointer; color: var(--jv-muted); user-select: none; display: inline-block; width: 16px; font-size: 11px; }
      .jv-toggle:hover { color: #ffffff; }
      .jv-key { color: var(--jv-key); font-weight: 500; }
      .jv-str { color: var(--jv-str); overflow-wrap: anywhere; }
      .jv-num { color: var(--jv-num); }
      .jv-bool { color: var(--jv-bool); font-weight: 600; }
      .jv-null { color: var(--jv-null); font-style: italic; opacity: 0.8; }
      .jv-br { color: var(--jv-br); }
      .jv-badge { font-size: 10px; color: #64748b; font-style: italic; margin-left: 6px; }
      .jv-children { padding-left: 20px; border-left: 1px solid rgba(100, 116, 139, 0.25); margin-left: 6px; }
      .jv-close { color: var(--jv-br); padding-left: 6px; }
      .jv-hidden { display: none; }
      .jv-raw-view { padding: 16px 20px; font-family: ui-monospace, Consolas, monospace; font-size: 12px; color: #cbd5e1; white-space: pre-wrap; word-break: break-word; display: none; }
    `;
    document.head.appendChild(style);

    const rawJsonFormatted = JSON.stringify(parsed, null, 2);
    document.body.innerHTML = `
      <div class="jv-header">
        <div class="jv-header-left">
          <span class="jv-header-title">⚡ Haravan JSON View</span>
          <span style="color:#64748b;font-size:11px;">(Auto Unicode Decoded)</span>
        </div>
        <div class="jv-header-actions">
          <button class="jv-btn" id="jvBtnCopy">📋 Copy JSON</button>
          <button class="jv-btn" id="jvBtnExpand">⇲ Expand All</button>
          <button class="jv-btn" id="jvBtnCollapse">⇱ Collapse All</button>
          <button class="jv-btn" id="jvBtnToggleRaw">{} Raw View</button>
        </div>
      </div>
      <div class="jv-tree" id="jvTree">${renderNode(null, parsed, 0)}</div>
      <div class="jv-raw-view" id="jvRaw">${esc(rawJsonFormatted)}</div>
    `;

    const tree = document.getElementById('jvTree');
    const rawView = document.getElementById('jvRaw');

    tree?.addEventListener('click', (e) => {
      const t = (e.target as HTMLElement).closest('.jv-toggle');
      if (!t) return;
      const n = t.closest('.jv-node');
      if (!n) return;
      const c = n.nextElementSibling;
      if (!c || !c.classList.contains('jv-children')) return;
      const hidden = c.classList.toggle('jv-hidden');
      t.textContent = hidden ? '▸' : '▾';
    });

    document.getElementById('jvBtnCopy')?.addEventListener('click', () => {
      navigator.clipboard.writeText(rawJsonFormatted);
      const btn = document.getElementById('jvBtnCopy');
      if (btn) {
        btn.textContent = '✓ Copied!';
        setTimeout(() => { btn.textContent = '📋 Copy JSON'; }, 1500);
      }
    });

    document.getElementById('jvBtnExpand')?.addEventListener('click', () => {
      tree?.querySelectorAll('.jv-children').forEach((el) => el.classList.remove('jv-hidden'));
      tree?.querySelectorAll('.jv-toggle').forEach((el) => { (el as HTMLElement).textContent = '▾'; });
    });

    document.getElementById('jvBtnCollapse')?.addEventListener('click', () => {
      tree?.querySelectorAll('.jv-children').forEach((el) => el.classList.add('jv-hidden'));
      tree?.querySelectorAll('.jv-toggle').forEach((el) => { (el as HTMLElement).textContent = '▸'; });
    });

    document.getElementById('jvBtnToggleRaw')?.addEventListener('click', () => {
      if (!rawView || !tree) return;
      const isRaw = rawView.style.display === 'block';
      rawView.style.display = isRaw ? 'none' : 'block';
      tree.style.display = isRaw ? 'block' : 'none';
      const toggleBtn = document.getElementById('jvBtnToggleRaw');
      if (toggleBtn) {
        toggleBtn.textContent = isRaw ? '{} Raw View' : '🌲 Tree View';
      }
    });
  } catch {}
});

// 3. Google Chrome Parity: Ctrl + Mouse Wheel Zoom
window.addEventListener(
  'wheel',
  (e: WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const isZoomIn = e.deltaY < 0;
      try {
        ipcRenderer.send('antifan:tab-wheel-zoom', { isZoomIn });
      } catch {}
    }
  },
  { passive: false }
);
// 4. Web AI Real-time Streaming & Response State Detector (Scoped strictly to AI chat services)
(() => {
  if (typeof window === 'undefined') return;

  const AI_CHAT_HOSTS = /chatgpt\.com|chat\.openai\.com|claude\.ai|gemini\.google\.com|deepseek\.com|perplexity\.ai|poe\.com|grok\.com|x\.ai|qwen\.ai|tongyi\.aliyun\.com|openwebui|localhost:20128/i;
  const host = (window.location.hostname || '') + ':' + (window.location.port || '');
  if (!AI_CHAT_HOSTS.test(host)) return;

  let currentAiState: 'idle' | 'streaming' | 'completed' = 'idle';
  let idleResetTimer: any = null;
  let checkThrottleTimer: any = null;

  const STREAMING_SELECTORS = [
    'button[data-testid="stop-button"]',
    'button[aria-label="Stop streaming"]',
    'button[aria-label="Stop generating"]',
    '.result-streaming',
    '[data-testid="fruitjuice-send-button"] [data-state="streaming"]',
    // Claude.ai
    'button[aria-label="Stop Response"]',
    'button[aria-label="Stop response"]',
    'button[aria-label="Stop Output"]',
    'button[data-testid="stop-button"]',
    '.font-claude-message [data-is-streaming="true"]',
    // Google Gemini
    'button[aria-label*="Stop" i]',
    'button[aria-label*="Dừng" i]',
    'mat-icon[fonticon="stop"]',
    '.spark-streaming',
    // DeepSeek
    'div.ds-button--primary[aria-label*="Stop" i]',
    'button.stop-btn',
    '.ds-markdown--streaming',
    '.ds-icon-button--stop',
    // Perplexity, Poe, Grok, Qwen, 9Router, generic
    'button[aria-label*="Stop generating" i]',
    'button[title*="Stop generating" i]',
    'button[aria-label*="Stop generation" i]',
    '.ai-streaming',
    '.is-generating',
  ];

  const checkAiStreaming = () => {
    if (typeof document === 'undefined' || !document.body) return;
    
    let isStreaming = false;
    for (const sel of STREAMING_SELECTORS) {
      try {
        const el = document.querySelector(sel);
        if (el && (el.clientWidth > 0 || el.clientHeight > 0 || (el as HTMLElement).offsetParent !== null || el.classList.contains('result-streaming') || el.classList.contains('ds-markdown--streaming'))) {
          isStreaming = true;
          break;
        }
      } catch {}
    }

    if (isStreaming) {
      if (idleResetTimer) {
        clearTimeout(idleResetTimer);
        idleResetTimer = null;
      }
      if (currentAiState !== 'streaming') {
        currentAiState = 'streaming';
        try {
          ipcRenderer.send('antifan:tab-ai-state', { aiState: 'streaming' });
        } catch {}
      }
    } else {
      if (currentAiState === 'streaming') {
        currentAiState = 'completed';
        try {
          ipcRenderer.send('antifan:tab-ai-state', { aiState: 'completed' });
        } catch {}

        // Reset to idle after 6 seconds of completion
        if (idleResetTimer) clearTimeout(idleResetTimer);
        idleResetTimer = setTimeout(() => {
          if (currentAiState === 'completed') {
            currentAiState = 'idle';
            try {
              ipcRenderer.send('antifan:tab-ai-state', { aiState: 'idle' });
            } catch {}
          }
        }, 6000);
      }
    }
  };

  const scheduleCheck = () => {
    // MutationObserver callbacks are not timer-throttled on hidden pages, but the state
    // badge this feeds is invisible there — queue nothing while hidden and reconcile once
    // when the page becomes visible again.
    if (checkThrottleTimer || document.visibilityState === 'hidden') return;
    checkThrottleTimer = setTimeout(() => {
      checkThrottleTimer = null;
      if (document.visibilityState === 'hidden') return;
      checkAiStreaming();
    }, 200);
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleCheck();
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      scheduleCheck();
      try {
        const observer = new MutationObserver(() => scheduleCheck());
        observer.observe(document.body || document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-state', 'aria-label', 'disabled'] });
      } catch {}
    });
  } else {
    scheduleCheck();
    try {
      const observer = new MutationObserver(() => scheduleCheck());
      observer.observe(document.body || document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-state', 'aria-label', 'disabled'] });
    } catch {}
  }
})();
// 5. Theme Error Sentinel (Haravan, Shopify, Sapo Liquid & Server Errors)
(() => {
  if (typeof window !== 'undefined') {
    const host = (window.location.hostname || '').toLowerCase();
    const isExcludedDomain = /facebook\.com|fbcdn\.net|messenger\.com|instagram\.com|threads\.net|google\.com|youtube\.com|gstatic\.com|github\.com|twitter\.com|x\.com|apple\.com|microsoft\.com|chatgpt\.com|claude\.ai/i.test(host);
    if (isExcludedDomain) return;
  }

  let reportedError: string | null = null;

  const ERROR_SIGNATURES = [
    { pattern: /\bThemeSyntaxError\b/i, name: 'ThemeSyntaxError (Lỗi cú pháp Liquid)' },
    { pattern: /\bLiquid error:\b/i, name: 'Liquid Error (Lỗi render Liquid)' },
    { pattern: /\bLiquid syntax error\b/i, name: 'Liquid Syntax Error' },
    { pattern: /\bTemplate missing:\b/i, name: 'Template Missing (Thiếu file template)' },
    { pattern: /\bLayout\s+["'].*?["']\s+is missing\b/i, name: 'Layout Missing (Thiếu layout)' },
    { pattern: /\bSection\s+["'].*?["']\s+does not exist\b/i, name: 'Section Missing' },
    { pattern: /\b500 Internal Server Error\b/i, name: '500 Internal Server Error' },
    { pattern: /\bHaravan::TemplateError\b/i, name: 'Haravan Template Error' },
  ];

  const SKIP_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
  const readBoundedDocumentText = (root: Node | null, maxChars: number): string => {
    if (!root) return '';
    if (typeof document.createTreeWalker !== 'function') {
      return (root.textContent || '').slice(0, maxChars);
    }
    const walker = document.createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node: Node): number {
          if (node.nodeType === 1) {
            return SKIP_TEXT_TAGS.has((node as Element).tagName)
              ? NodeFilter.FILTER_REJECT
              : NodeFilter.FILTER_SKIP;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      },
    );
    let out = '';
    let remaining = maxChars;
    let current: Node | null;
      while (remaining > 0 && (current = walker.nextNode())) {
        const text = current.nodeValue;
        if (!text) continue;
        if (out.length > 0 && !/\s$/.test(out) && !/^\s/.test(text)) {
          out += ' ';
          remaining -= 1;
          if (remaining <= 0) break;
        }
        if (text.length <= remaining) {
          out += text;
          remaining -= text.length;
        } else {
          out += text.slice(0, remaining);
          remaining = 0;
        }
      }
    return out;
  };

  const checkThemeError = () => {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const pageTitle = document.title || '';
    const bodyText = readBoundedDocumentText(document.body, 15000);
    const combined = `${pageTitle}\n${bodyText}`;

    let detected: string | null = null;
    for (const sig of ERROR_SIGNATURES) {
      if (sig.pattern.test(combined)) {
        detected = sig.name;
        break;
      }
    }

    if (detected !== reportedError) {
      reportedError = detected;
      try {
        ipcRenderer.send('antifan:tab-theme-error', { themeError: reportedError });
      } catch {}
    }
  };

  let errorCheckTimer: number | NodeJS.Timeout | null = null;
  const scheduleErrorCheck = () => {
    // A single trailing timer: every mutation batch used to queue another scan, and each
    // scan reads document.body.innerText, which forces layout over the whole page. While
    // hidden the report is unobservable, so scans are skipped and reconciled on visible.
    if (errorCheckTimer !== null || document.visibilityState === 'hidden') return;
    errorCheckTimer = setTimeout(() => {
      errorCheckTimer = null;
      if (document.visibilityState === 'hidden') return;
      checkThemeError();
    }, 500);
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleErrorCheck();
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleErrorCheck);
    window.addEventListener('load', scheduleErrorCheck);
  } else {
    scheduleErrorCheck();
  }

  try {
    const errorObserver = new MutationObserver(() => scheduleErrorCheck());
    // Same document-start reason as the mutation report below: the parser has not created
    // `documentElement` yet when this preload runs, and observing null only produces the throw
    // the catch swallows. A Document target with `subtree` covers the tree as it is built.
    errorObserver.observe(document, { childList: true, subtree: true });
  } catch {}
})();

// 6. Passive Scroll Position Tracker for State & Restart Restoration
(() => {
  let scrollThrottle: number | NodeJS.Timeout | null = null;
  window.addEventListener(
    'scroll',
    () => {
      if (scrollThrottle) return;
      scrollThrottle = setTimeout(() => {
        scrollThrottle = null;
        try {
          ipcRenderer.send('antifan:tab:scroll-changed', {
            scrollX: Math.round(window.scrollX || window.pageXOffset || 0),
            scrollY: Math.round(window.scrollY || window.pageYOffset || 0),
          });
        } catch {}
      }, 200);
    },
    { passive: true }
  );
})();

// 7. Authoritative Client-Side DOM Mutation Tracker for Verification Freshness
(() => {
  let mutationDebounceTimer: NodeJS.Timeout | null = null;
  let dirtyWhileHidden = false;
  // First accepted mutation of the debounce window, e.g. `body.page + div#cart.is-open` (a node
  // added under body) or `header.site-header @class`. The host keeps the last few per tab so an
  // INCONCLUSIVE compare can name which element kept the document moving.
  const MUTATION_SAMPLE_MAX_CHARS = 120;
  let pendingSample: string | null = null;
  const describeNode = (node: Node | null): string => {
    const el = node && node.nodeType === 1 ? (node as Element) : node ? node.parentElement : null;
    if (!el) return '#document';
    const className = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).join('.') : '';
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${className ? `.${className}` : ''}`;
  };
  const describeMutation = (m: MutationRecord): string => {
    let text = describeNode(m.target);
    if (m.type === 'childList') {
      const added = Array.from(m.addedNodes).find((n) => n.nodeType === 1);
      const removed = Array.from(m.removedNodes).find((n) => n.nodeType === 1);
      if (added) text += ` + ${describeNode(added)}`;
      else if (removed) text += ` - ${describeNode(removed)}`;
    } else if (m.attributeName) {
      text += ` @${m.attributeName}`;
    }
    return text.length > MUTATION_SAMPLE_MAX_CHARS ? text.slice(0, MUTATION_SAMPLE_MAX_CHARS) : text;
  };
  const flushMutation = () => {
    mutationDebounceTimer = null;
    const sample = pendingSample;
    pendingSample = null;
    if (document.visibilityState === 'hidden') {
      dirtyWhileHidden = true;
      return;
    }
    try {
      ipcRenderer.send('antifan:dom-mutation', { sample });
    } catch {}
  };
  const notifyMutation = (sample: string) => {
    if (document.visibilityState === 'hidden') {
      dirtyWhileHidden = true;
      return;
    }
    if (pendingSample === null) pendingSample = sample;
    if (!mutationDebounceTimer) mutationDebounceTimer = setTimeout(flushMutation, 150);
  };

  // Carousels and progress bars rewrite these every frame; counting them kept the
  // document generation climbing so every ref went TARGET_STALE. Any other inline
  // property (display, visibility, opacity, size...) still invalidates freshness.
  const VOLATILE_STYLE_PROPERTY = /^(?:--|transform$|translate$|rotate$|scale$|transition|animation|will-change$)/;
  const styleDeclarations = (text: string | null): Map<string, string> => {
    const declarations = new Map<string, string>();
    if (!text) return declarations;
    for (const part of text.split(';')) {
      const colon = part.indexOf(':');
      if (colon <= 0) continue;
      declarations.set(part.slice(0, colon).trim().toLowerCase(), part.slice(colon + 1).trim());
    }
    return declarations;
  };
  const isVolatileStyleChange = (mutation: MutationRecord): boolean => {
    const target = mutation.target as Element;
    const before = styleDeclarations(mutation.oldValue);
    const after = styleDeclarations(typeof target.getAttribute === 'function' ? target.getAttribute('style') : null);
    for (const property of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(property) !== after.get(property) && !VOLATILE_STYLE_PROPERTY.test(property)) return false;
    }
    return true;
  };

  const ANTIFAN_OWNED_ID = /^__antifan/;
  const isAntifanOwned = (node: Node | null): boolean => {
    for (let cur: Node | null = node; cur; cur = cur.parentNode) {
      if (cur.nodeType === 1 && ANTIFAN_OWNED_ID.test((cur as Element).id || '')) return true;
    }
    return false;
  };
  const tokenSet = (value: string | null): string =>
    (value || '').split(/\s+/).filter(Boolean).sort().join(' ');
  const isNoOpAttributeWrite = (mutation: MutationRecord): boolean => {
    const target = mutation.target as Element;
    if (typeof target.getAttribute !== 'function' || !mutation.attributeName) return false;
    const current = target.getAttribute(mutation.attributeName);
    if (mutation.attributeName === 'class') return tokenSet(mutation.oldValue) === tokenSet(current);
    return mutation.oldValue === current;
  };
  // A live countdown rewrites its digits every second by design. That is the page ticking, not the
  // document changing under a capture, so a mutation inside one never advances the revision. The
  // region list is a superset of DEFAULT_DOM_QUIET_IGNORE in capture-settle.ts (the sandboxed
  // preload cannot import it) plus the ARIA live-timer role, the storefront widgets the compare
  // masks (DEFAULT_STOREFRONT_WIDGETS in browser-control-port.ts: a masked region cannot change
  // compared pixels) and transient toasts / social-proof pop-ups. A test pins the parity.
  const VOLATILE_REGION = [
    '[role="timer"]', '[data-countdown]', '[data-timer]', '.timer', '.countdown',
    '[data-live-visitor]', '.live-views', '.marquee',
    '.grecaptcha-badge', 'iframe[src*="recaptcha"]', '[data-counter]', '[data-qa-volatile]',
    '#haravan-notification', '[id*="haravan-notification"]', '#fake-order-popup', '[id*="fake-order"]',
    '#notice-cart', '[id*="notice-cart"]',
    '.zalo-chat-widget', '[class*="zalo-chat"]', '.chat-widget', '[class*="chat-widget"]', '[id*="chat-widget"]',
    '#toast-container', '.toast', '[class*="pop-sale"]',
  ].join(', ');
  const isInsideVolatileRegion = (node: Node | null): boolean => {
    const el = node && node.nodeType === 1 ? (node as Element) : node ? node.parentElement : null;
    try {
      return !!el && el.closest(VOLATILE_REGION) !== null;
    } catch {
      return false;
    }
  };
  const isVolatileWrapper = (node: Node): boolean => {
    if (node.nodeType !== 1 || node === document.body || node === document.documentElement) return false;
    const el = node as Element;
    if (el.id || el.classList.length || !el.childElementCount) return false;
    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 8 || (child.nodeType === 3 && !child.nodeValue?.trim())) continue;
      if (!isInsideVolatileRegion(child) && !isVolatileWrapper(child)) return false;
    }
    return true;
  };
  const isMeaningfulMutation = (m: MutationRecord): boolean => {
    if (isAntifanOwned(m.target) || isInsideVolatileRegion(m.target)) return false;
    if (m.type === 'childList') {
      const nodes = [...Array.from(m.addedNodes), ...Array.from(m.removedNodes)];
      return nodes.length === 0 || !nodes.every(n => isAntifanOwned(n) || isInsideVolatileRegion(n) || isVolatileWrapper(n));
    }
    if (m.type !== 'attributes') return true;
    if (isVolatileWrapper(m.target)) return false;
    if (m.attributeName === 'style') return !isVolatileStyleChange(m);
    return !isNoOpAttributeWrite(m);
  };

  const OWNED_DOM_WRITE_BEGIN_EVENT = '__antifan:owned-dom-write-begin';
  const OWNED_DOM_WRITE_END_EVENT = '__antifan:owned-dom-write-end';
  const OWNED_DOM_WRITE_TOKEN_TTL_MS = 30_000;
  const MAX_ACTIVE_OWNED_TOKENS = 16;

  try {
    let ownedDomWriteDepth = 0;
    const activeOwnedTokens = new Map<string, { cleanup: () => void; expiresAt: number }>();
    const pruneExpiredOwnedTokens = (now: number) => {
      for (const [tok, entry] of activeOwnedTokens.entries()) {
        if (now > entry.expiresAt) entry.cleanup();
      }
      while (activeOwnedTokens.size >= MAX_ACTIVE_OWNED_TOKENS) {
        const oldest = activeOwnedTokens.keys().next().value;
        if (!oldest) break;
        activeOwnedTokens.get(oldest)?.cleanup();
      }
    };
    const processRecords = (mutations: MutationRecord[]) => {
      if (!mutations.length) return;
      if (document.visibilityState === 'hidden') {
        // A hidden tab often only sees our own screenshot guard being added and removed.
        if (!dirtyWhileHidden) dirtyWhileHidden = mutations.some(isMeaningfulMutation);
        return;
      }
      const first = mutations.find(isMeaningfulMutation);
      if (first) {
        notifyMutation(describeMutation(first));
      }
    };
    const observer = new MutationObserver((mutations) => {
      if (ownedDomWriteDepth > 0) return;
      processRecords(mutations);
    });
    const grantOwnedToken = (rawToken: unknown) => {
      if (typeof rawToken !== 'string') return;
      const token = rawToken.trim();
      if (!token || token.length > 128) return;
      const now = Date.now();
      pruneExpiredOwnedTokens(now);
      activeOwnedTokens.get(token)?.cleanup();
      const beginName = `${OWNED_DOM_WRITE_BEGIN_EVENT}:${token}`;
      const endName = `${OWNED_DOM_WRITE_END_EVENT}:${token}`;
      const expiresAt = now + OWNED_DOM_WRITE_TOKEN_TTL_MS;
      let beginConsumed = false;
      let active = true;
      const cleanup = () => {
        if (!active) return;
        active = false;
        activeOwnedTokens.delete(token);
        document.removeEventListener(beginName, onBegin);
        document.removeEventListener(endName, onEnd);
      };
      const onBegin = () => {
        if (!active || beginConsumed) return;
        if (Date.now() > expiresAt) {
          cleanup();
          return;
        }
        beginConsumed = true;
        // Preserve any real page mutations queued before our synchronous owned write.
        if (ownedDomWriteDepth === 0) processRecords(observer.takeRecords());
        ownedDomWriteDepth += 1;
        // Fail closed: an unmatched begin must never silence the observer past this turn.
        queueMicrotask(() => {
          ownedDomWriteDepth = 0;
          cleanup();
        });
      };
      const onEnd = () => {
        if (!active || !beginConsumed) return;
        if (ownedDomWriteDepth > 0) {
          // Discard only the records produced synchronously inside our owned write.
          observer.takeRecords();
          ownedDomWriteDepth -= 1;
        }
        // Single-use token: immediately burn after its bracket closes so it cannot be replayed.
        cleanup();
      };
      document.addEventListener(beginName, onBegin);
      document.addEventListener(endName, onEnd);
      activeOwnedTokens.set(token, { cleanup, expiresAt });
    };
    const revokeOwnedToken = (rawToken: unknown) => {
      if (typeof rawToken !== 'string') return;
      const entry = activeOwnedTokens.get(rawToken.trim());
      if (entry) entry.cleanup();
    };
    if (typeof ipcRenderer.on === 'function') {
      ipcRenderer.on('antifan:owned-dom-write:control', (_ev, raw: unknown) => {
        const msg = raw && typeof raw === 'object' ? (raw as { action?: unknown; token?: unknown; tokens?: unknown; requestId?: unknown }) : null;
        if (!msg) return;
        const list = Array.isArray(msg.tokens) ? msg.tokens : msg.token !== undefined ? [msg.token] : [];
        if (msg.action === 'grant') {
          for (const tok of list) grantOwnedToken(tok);
        } else if (msg.action === 'revoke') {
          for (const tok of list) revokeOwnedToken(tok);
          if (activeOwnedTokens.size === 0) ownedDomWriteDepth = 0;
        }
        if (typeof msg.requestId === 'string' && msg.requestId) {
          try {
            ipcRenderer.send('antifan:owned-dom-write:ack', { requestId: msg.requestId, ok: true });
          } catch {}
        }
      });
      ipcRenderer.on('antifan:dom-mutation:flush', (_ev, raw: unknown) => {
        const msg = raw && typeof raw === 'object' ? (raw as { requestId?: unknown }) : null;
        if (ownedDomWriteDepth === 0) processRecords(observer.takeRecords());
        let flushed = false;
        if (mutationDebounceTimer) {
          clearTimeout(mutationDebounceTimer);
          flushMutation();
          flushed = true;
        }
        if (msg && typeof msg.requestId === 'string' && msg.requestId) {
          try {
            ipcRenderer.send('antifan:dom-mutation:flush-ack', { requestId: msg.requestId, flushed });
          } catch {}
        }
      });
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && dirtyWhileHidden) {
        dirtyWhileHidden = false;
        // A newly attached pane can be sampled before the normal 150 ms debounce expires.
        if (mutationDebounceTimer) clearTimeout(mutationDebounceTimer);
        pendingSample ??= '#document';
        flushMutation();
      }
    });
    // `document` is the only valid target at document start: this preload runs before the parser
    // has created `documentElement`, and `observe(null)` throws while the `catch` below swallows
    // it — which silently disabled this report in every page. A Document target with `subtree`
    // covers the whole tree, including the `html` element the parser inserts after this line.
    observer.observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ['class', 'style', 'open', 'aria-expanded', 'aria-hidden'],
    });
  } catch {}
})();
}

// 8. Local Password Vault — Autofill + Form-Submit Capture (100% local, safeStorage-backed, no extension)
(() => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (location.protocol !== 'https:' && location.protocol !== 'http:') return;

  const findUsernameInput = (scope: Document | HTMLFormElement): HTMLInputElement | null => {
    const inputs = Array.from(scope.querySelectorAll<HTMLInputElement>('input'));
    const passwordIndex = inputs.findIndex((input) => input.type === 'password');
    if (passwordIndex === -1) return null;
    const candidates = [...inputs.slice(0, passwordIndex).reverse(), ...inputs.slice(passwordIndex + 1)];
    for (const input of candidates) {
      const type = (input.type || 'text').toLowerCase();
      const semantics = `${input.name || ''} ${input.id || ''} ${input.autocomplete || ''}`.toLowerCase();
      if (type === 'email') return input;
      if ((type === 'text' || type === 'tel') && /user|email|login|account|phone/.test(semantics)) return input;
    }
    return null;
  };

  const captureFromForm = (form: HTMLFormElement): void => {
    try {
      const passwordInput = Array.from(form.querySelectorAll<HTMLInputElement>('input')).find((input) => input.type === 'password');
      if (!passwordInput || !passwordInput.value) return;
      const usernameInput = findUsernameInput(form);
      const username = usernameInput && usernameInput.value ? usernameInput.value.trim() : '';
      // Send the frame's own origin as a cross-check: the main process still
      // derives the authoritative origin from the sender frame and REJECTS
      // (ORIGIN_MISMATCH) if the renderer-supplied value disagrees — page JS
      // can never direct where the password is stored.
      void ipcRenderer.invoke('antifan:password:save', {
        username,
        password: passwordInput.value,
        origin: window.location.origin || undefined,
      });
    } catch {}
  };

  const setupCapture = (): void => {
    const forms = Array.from(document.forms || []);
    for (const form of forms) {
      if (form.dataset.antifanPwHooked === '1') continue;
      if (!form.querySelector('input[type="password"]')) continue;
      form.dataset.antifanPwHooked = '1';
      form.addEventListener('submit', (event) => captureFromForm(event.target as HTMLFormElement), { capture: true });
    }
  };

  let captureDirtyWhileHidden = false;
  let autofillPendingWhileHidden = false;

  const findEmptyVisiblePasswordInputs = (): HTMLInputElement[] =>
    Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]'))
      .filter((input) => !input.value && input.offsetParent !== null);

  const attemptAutofill = (): void => {
    if (document.visibilityState === 'hidden') {
      autofillPendingWhileHidden = true;
      return;
    }
    if (findEmptyVisiblePasswordInputs().length !== 1) return;
    void (async () => {
      try {
        // Origin is derived by the main process from the sender frame — the
        // renderer cannot request another site's decrypted credential.
        const credentials = (await ipcRenderer.invoke(
          'antifan:password:get-for-origin'
        )) as Array<{ id: string; origin: string; username: string; password: string }>;
        if (!Array.isArray(credentials) || credentials.length === 0) return;
        const passwordInputs = findEmptyVisiblePasswordInputs();
        if (passwordInputs.length !== 1) return;
        const passwordInput = passwordInputs[0];
        const credential = credentials[0];
        if (!passwordInput || !credential) return;
        const usernameInput = passwordInput.form ? findUsernameInput(passwordInput.form) : null;
        if (usernameInput && !usernameInput.value) {
          usernameInput.value = credential.username;
        }
        passwordInput.value = credential.password;
        try {
          usernameInput?.dispatchEvent(new Event('input', { bubbles: true }));
          passwordInput.dispatchEvent(new Event('input', { bubbles: true }));
        } catch {}
      } catch {}
    })();
  };

  const onReady = (): void => {
    if (document.visibilityState === 'hidden') {
      captureDirtyWhileHidden = true;
      autofillPendingWhileHidden = true;
      return;
    }
    setupCapture();
    attemptAutofill();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onReady, { once: true });
  } else {
    onReady();
  }
  window.addEventListener('load', () => {
    if (document.visibilityState === 'hidden') {
      captureDirtyWhileHidden = true;
      autofillPendingWhileHidden = true;
      return;
    }
    setupCapture();
    setTimeout(attemptAutofill, 800);
  });
  // Re-hook dynamically injected forms (SPA login overlays). Trailing debounce: a mutation
  // burst schedules one pass instead of walking document.forms per batch.
  let spawnCheckTimer: number | NodeJS.Timeout | null = null;
  const scheduleCaptureSetup = () => {
    if (document.visibilityState === 'hidden') {
      captureDirtyWhileHidden = true;
      autofillPendingWhileHidden = true;
      return;
    }
    if (spawnCheckTimer !== null) return;
    spawnCheckTimer = setTimeout(() => {
      spawnCheckTimer = null;
      if (document.visibilityState === 'hidden') {
        captureDirtyWhileHidden = true;
        return;
      }
      setupCapture();
    }, 400);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (captureDirtyWhileHidden) {
      captureDirtyWhileHidden = false;
      scheduleCaptureSetup();
    }
    if (autofillPendingWhileHidden) {
      autofillPendingWhileHidden = false;
      attemptAutofill();
    }
  });
  try {
    const spawnObserver = new MutationObserver(() => scheduleCaptureSetup());
    // `document` for the same document-start reason: `documentElement` may not exist yet, and
    // an observe(null) throw here is swallowed, leaving overlays injected later unhooked.
    spawnObserver.observe(document, { childList: true, subtree: true });
  } catch {}
})();

// 9. Passkeys — AntiFan answers WebAuthn requests the owner routes to it (see main passkey-broker)
// Electron on Windows hands every passkey request to Windows, which only offers Windows Hello or a
// USB key. The page-world wrapper below asks main first; main shows the owner a native prompt and,
// when the owner picks an AntiFan passkey, serves the page's own call from a virtual authenticator.
// Skipped on Google properties, whose sign-in pages check for tampered browser APIs.
(() => {
  if (isGoogleProperty || typeof window === 'undefined') return;
  if (location.protocol !== 'https:' && location.protocol !== 'http:') return;
  const begin = (request: unknown): Promise<unknown> => ipcRenderer.invoke('antifan:passkey:begin', request);
  const end = (message: unknown): Promise<unknown> => ipcRenderer.invoke('antifan:passkey:end', message);
  try {
    // executeInMainWorld runs a self-contained function in the page world and hands it `begin` and
    // `end` as arguments: they stay in its closure, so the page never gets a global to call.
    contextBridge.executeInMainWorld({ func: installPasskeyShim, args: [begin, end] });
  } catch {}
})();

/**
 * Runs in the page's main world, serialised by `executeInMainWorld`: it must not reference
 * anything outside its own body. Wraps `navigator.credentials.create/get` for `publicKey`
 * requests and reports AntiFan as a platform authenticator.
 */
function installPasskeyShim(
  beginFn: (request: unknown) => Promise<unknown>,
  endFn: (message: unknown) => Promise<unknown>
): void {
  type Decision = { route?: unknown; token?: unknown; credentialId?: unknown } | null | undefined;
  type CredentialDescriptor = { id?: unknown } | null | undefined;
  type PublicKeyOptions = {
    rp?: { id?: unknown } | null;
    rpId?: unknown;
    user?: { name?: unknown; displayName?: unknown } | null;
    excludeCredentials?: unknown;
    allowCredentials?: unknown;
    authenticatorSelection?: { authenticatorAttachment?: unknown } | null;
    timeout?: unknown;
  };
  type RequestOptions = { publicKey?: unknown; mediation?: unknown; signal?: AbortSignal | null };
  type Method = (...args: unknown[]) => unknown;

  const Container = window.CredentialsContainer;
  if (!Container || !Container.prototype || typeof Container.prototype.get !== 'function') return;
  const proto = Container.prototype as unknown as { get: Method; create: Method };
  // Captured before page scripts run: the native methods return native promises, and a page that
  // replaces `Promise` (zone.js, polyfills) must not change what the wrapper hands back.
  const NativePromise = Promise;

  const toB64 = (value: unknown): string | null => {
    let bytes: Uint8Array | null = null;
    if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
    else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (!bytes || bytes.length === 0) return null;
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i] as number);
    return btoa(binary);
  };
  const fromB64 = (value: string): Uint8Array => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  const ids = (list: unknown): string[] =>
    Array.isArray(list)
      ? list.map((c: CredentialDescriptor) => (c ? toB64(c.id) : null)).filter((id): id is string => id !== null)
      : [];
  const str = (value: unknown): string => (typeof value === 'string' ? value : '');
  const summarize = (kind: 'create' | 'get', pk: PublicKeyOptions): Record<string, unknown> => ({
    kind,
    rpId: kind === 'create' ? (pk.rp && str(pk.rp.id)) || null : str(pk.rpId) || null,
    userName: kind === 'create' && pk.user ? str(pk.user.name) : '',
    userDisplayName: kind === 'create' && pk.user ? str(pk.user.displayName) : '',
    excludeCredentials: kind === 'create' ? ids(pk.excludeCredentials) : [],
    allowCredentials: kind === 'get' ? ids(pk.allowCredentials) : [],
    attachment: kind === 'create' && pk.authenticatorSelection ? str(pk.authenticatorSelection.authenticatorAttachment) || null : null,
    timeout: typeof pk.timeout === 'number' ? pk.timeout : null,
  });
  const notAllowed = (): DOMException =>
    new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError');
  const ignore = (): void => undefined;

  // The request the virtual authenticator answers: a create never asks it for attestation (a
  // virtual one is meaningless to the site), and a get without a credential list names the
  // passkey the owner picked, which the authenticator needs to answer without its own picker.
  const vaultOptions = (kind: 'create' | 'get', options: RequestOptions, pk: PublicKeyOptions, decision: Decision): RequestOptions => {
    if (kind === 'create') return { ...options, publicKey: { ...pk, attestation: 'none' } };
    const listed = Array.isArray(pk.allowCredentials) && pk.allowCredentials.length > 0;
    if (listed || !decision || typeof decision.credentialId !== 'string') return options;
    return { ...options, publicKey: { ...pk, allowCredentials: [{ type: 'public-key', id: fromB64(decision.credentialId) }] } };
  };

  const wrap = (kind: 'create' | 'get', native: Method): Method =>
    new Proxy(native, {
      apply(target, thisArg, args: unknown[]) {
        const options = args[0] as RequestOptions | null | undefined;
        const pk = options && typeof options === 'object' ? (options.publicKey as PublicKeyOptions | undefined) : undefined;
        const signal = options ? options.signal : null;
        // Passkey autofill (conditional mediation) waits in the background; an aborted request fails at once.
        if (!options || !pk || typeof pk !== 'object' || options.mediation === 'conditional' || (signal && signal.aborted)) {
          return Reflect.apply(target, thisArg, args);
        }
        let request: Record<string, unknown>;
        try {
          request = summarize(kind, pk);
        } catch {
          return Reflect.apply(target, thisArg, args);
        }
        const callNative = (callArgs: unknown[]): unknown => {
          try {
            return Reflect.apply(target, thisArg, callArgs);
          } catch (err) {
            return NativePromise.reject(err);
          }
        };
        const { promise, resolve, reject } = NativePromise.withResolvers<unknown>();
        let answered = false;
        const onAbort = (): void => {
          if (answered) return;
          answered = true;
          reject(signal && signal.reason !== undefined ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'));
          NativePromise.resolve(endFn({ cancel: true })).catch(ignore);
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        NativePromise.resolve(beginFn(request)).then(
          (raw) => {
            if (signal) signal.removeEventListener('abort', onAbort);
            const decision = raw as Decision;
            const route = decision ? decision.route : undefined;
            const token = decision && typeof decision.token === 'string' ? decision.token : null;
            if (answered) {
              // The page gave up while the owner chose; a session that opened anyway is closed.
              if (route === 'vault' && token) NativePromise.resolve(endFn({ token })).catch(ignore);
              return;
            }
            answered = true;
            if (route === 'cancel') {
              reject(notAllowed());
              return;
            }
            if (route !== 'vault' || !token) {
              resolve(callNative(args));
              return;
            }
            const pending = callNative([vaultOptions(kind, options, pk, decision)]);
            const done = (): void => {
              NativePromise.resolve(endFn({ token })).catch(ignore);
            };
            NativePromise.resolve(pending).then(done, done);
            resolve(pending);
          },
          () => {
            // Main did not answer: Windows serves the request, as it did before AntiFan held passkeys.
            if (signal) signal.removeEventListener('abort', onAbort);
            if (answered) return;
            answered = true;
            resolve(callNative(args));
          }
        );
        return promise;
      },
    });

  proto.get = wrap('get', proto.get);
  proto.create = wrap('create', proto.create);

  // Sites offer passkey creation only to browsers with a platform authenticator; AntiFan is one.
  const PKC = window.PublicKeyCredential as unknown as Record<string, Method | undefined> | undefined;
  if (!PKC) return;
  const uvpaa = PKC.isUserVerifyingPlatformAuthenticatorAvailable;
  if (typeof uvpaa === 'function') {
    PKC.isUserVerifyingPlatformAuthenticatorAvailable = new Proxy(uvpaa, { apply: () => NativePromise.resolve(true) });
  }
  const capabilities = PKC.getClientCapabilities;
  if (typeof capabilities === 'function') {
    PKC.getClientCapabilities = new Proxy(capabilities, {
      apply: (target, thisArg, args: unknown[]) =>
        NativePromise.resolve(Reflect.apply(target, thisArg, args)).then((caps) => ({
          ...(caps && typeof caps === 'object' ? caps : {}),
          userVerifyingPlatformAuthenticator: true,
          passkeyPlatformAuthenticator: true,
        })),
    });
  }
}

// (Scroll position and theme errors are reported by this preload directly via
// ipcRenderer in the listeners above. No privileged object is exposed to the
// page main world: external content running with contextIsolation: true must
// never see an antifanTab/antifan* global — Phase 5 deleted the dead bridge. The
// passkey shim's IPC functions live only in the closure executeInMainWorld runs.)
