/**
 * AntiFan Browser Desktop — Double-Escape Scanner
 * Detects merchant-visible text whose HTML entities were escaped a second (or third)
 * time: `G&#243;i` / `&amp;` rendering literally instead of the intended characters.
 * At the DOM level a residual entity in a text node is exact evidence — the parser has
 * already decoded every real entity, so whatever still looks like `&#NNN;` or `&amp;`
 * came from over-escaped source. The raw-HTML fallback only reports `&amp;`-prefixed
 * chains (`&amp;#NNN;`, `&amp;amp;`, `&amp;lt;`, …) because a single `&amp;` or `&#NNN;`
 * in source is legitimate escaping.
 */

export interface DoubleEscapeFinding {
  type: 'rendered_text' | 'html_source';
  message: string;
  selector?: string;
  snippet?: string;
}

export interface DoubleEscapeScanResult {
  hasGarbledText: boolean;
  findings: DoubleEscapeFinding[];
  scannedElementsCount: number;
}

const MAX_FINDINGS = 25;
const NAMED_ENTITIES = 'lt|gt|quot|apos|nbsp|copy|reg|trade|hellip|ndash|mdash|lsquo|rsquo|ldquo|rdquo';
const ENTITY_BODY = `(?:#\\d{1,8};|#x[0-9a-fA-F]{1,6};|(?:amp;)+|(?:${NAMED_ENTITIES});)`;
const EXCLUDED_TAGS = 'pre|code|textarea|select|script|style|noscript|template';
const VOID_TAGS: Record<string, true> = {
  area: true, base: true, br: true, col: true, embed: true, hr: true, img: true,
  input: true, link: true, meta: true, param: true, source: true, track: true, wbr: true,
};

/**
 * Innermost element still open at `index`, judged on the masked HTML (comments and
 * code-bearing blocks blanked), so stray `<`/`>` inside script text cannot skew the stack.
 */
function deriveContextSelector(masked: string, index: number): string {
  const prefix = masked.slice(Math.max(0, index - 40000), index);
  const stack: Array<{ tag: string; attrs: string }> = [];
  const tagRe = /<(\/?)([a-z][a-z0-9-]*)\b([^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(prefix)) !== null) {
    const rawTag = m[2];
    if (!rawTag) continue;
    const tag = rawTag.toLowerCase();
    const attrs = m[3] || '';
    if (m[1] === '/') {
      for (let i = stack.length - 1; i >= 0; i--) {
        const open = stack[i];
        if (open && open.tag === tag) {
          stack.length = i;
          break;
        }
      }
    } else if (!VOID_TAGS[tag] && !attrs.endsWith('/')) {
      stack.push({ tag, attrs });
    }
  }
  const inner = stack[stack.length - 1];
  if (!inner) return '';
  const idMatch = inner.attrs.match(/\bid\s*=\s*["']([^"']+)["']/i);
  const classMatch = inner.attrs.match(/\bclass\s*=\s*["']([^"']+)["']/i);
  if (idMatch && idMatch[1]) return `${inner.tag}#${idMatch[1].trim().split(/\s+/)[0]}`;
  if (classMatch && classMatch[1]) return `${inner.tag}.${classMatch[1].trim().split(/\s+/).slice(0, 2).join('.')}`;
  return inner.tag;
}

export class DoubleEscapeScanner {
  /**
   * Browser injection script to scan live DOM text nodes for residual entity markup.
   * Wrapped in self-executing IIFE for isolated evaluation (RT-01 mitigation).
   */
  public static getBrowserScanScript(): string {
    return `(() => {
      const EXCLUDED_SELECTORS = '${EXCLUDED_TAGS.split('|').join(', ')}';
      const PATTERN = /&${ENTITY_BODY}/gi;

      const findings = [];
      let scanned = 0;

      const walker = document.createTreeWalker(
        document.body || document.documentElement,
        NodeFilter.SHOW_TEXT,
        {
          acceptNode: (node) => {
            const parent = node.parentElement;
            if (!parent) return NodeFilter.FILTER_REJECT;
            if (parent.closest(EXCLUDED_SELECTORS)) return NodeFilter.FILTER_REJECT;
            const text = node.textContent || '';
            if (text.indexOf('&') === -1) return NodeFilter.FILTER_SKIP;
            return NodeFilter.FILTER_ACCEPT;
          }
        }
      );

      const selectorOf = (el) => {
        if (!el) return '';
        let selector = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
        const id = typeof el.id === 'string' && el.id ? el.id : (el.getAttribute ? el.getAttribute('id') || '' : '');
        if (id) return selector + '#' + id;
        const cls = el.className && typeof el.className === 'string' ? el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
        return cls ? selector + '.' + cls : selector;
      };

      let currentNode = walker.nextNode();
      while (currentNode) {
        scanned++;
        const text = currentNode.textContent || '';
        PATTERN.lastIndex = 0;
        const match = PATTERN.exec(text);
        if (match) {
          const visible = text.replace(/\\s+/g, ' ').trim();
          findings.push({
            type: 'rendered_text',
            message: 'Over-escaped text renders "' + match[0] + '" literally: ' + visible.substring(0, 120),
            selector: selectorOf(currentNode.parentElement) || undefined,
            snippet: visible.substring(0, 150)
          });
          if (findings.length >= ${MAX_FINDINGS}) break;
        }
        currentNode = walker.nextNode();
      }

      return {
        hasGarbledText: findings.length > 0,
        findings: findings,
        scannedElementsCount: scanned
      };
    })()`;
  }

  /**
   * Static scan of the raw HTML source: reports only `&amp;`-prefixed entity chains,
   * which decode to residual entity markup in the rendered text.
   */
  public static scanHtmlString(html: string): DoubleEscapeScanResult {
    if (!html || typeof html !== 'string') {
      return { hasGarbledText: false, findings: [], scannedElementsCount: 0 };
    }

    // Blank out (length-preserving) comments and code-bearing blocks so match offsets stay
    // aligned with the original string for selector/snippet extraction.
    let masked = html.replace(/<!--[\s\S]*?-->/g, (m) => ' '.repeat(m.length));
    masked = masked.replace(
      new RegExp(`<(${EXCLUDED_TAGS})\\b[^>]*>[\\s\\S]*?<\\/\\1>`, 'gi'),
      (m) => ' '.repeat(m.length)
    );

    const sourcePattern = new RegExp(`&amp;(?:amp;)*${ENTITY_BODY}`, 'gi');
    const findings: DoubleEscapeFinding[] = [];
    let scanned = 0;
    let match: RegExpExecArray | null;
    while ((match = sourcePattern.exec(masked)) !== null) {
      scanned++;
      const index = match.index;
      if (html.lastIndexOf('<', index) > html.lastIndexOf('>', index)) {
        continue; // inside a tag or attribute value
      }

      const selector = deriveContextSelector(masked, index);

      const sample = match[0];
      if (findings.some((f) => f.selector === selector && f.message.includes(`"${sample}"`))) {
        continue;
      }

      const snippet = html
        .slice(Math.max(0, index - 60), index + sample.length + 60)
        .replace(/\s+/g, ' ')
        .trim();
      findings.push({
        type: 'html_source',
        message: `Over-escaped source renders "${sample}" as literal entity markup: ${snippet.substring(0, 120)}`,
        selector: selector || undefined,
        snippet: snippet.substring(0, 150),
      });
      if (findings.length >= MAX_FINDINGS) break;
    }

    return { hasGarbledText: findings.length > 0, findings, scannedElementsCount: scanned };
  }
}
