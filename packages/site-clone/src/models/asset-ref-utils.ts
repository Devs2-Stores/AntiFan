/**
 * Shared leaf helpers for asset reference classification, provenance-derived
 * naming, and header sanitization used by both `asset-harvester.ts` and
 * `asset-localizer.ts`.
 */
import { createHash } from 'node:crypto';

export function hashUrl(str: string): string {
  return createHash('sha256').update(str).digest('hex').slice(0, 8);
}

/**
 * A reference that targets a document-internal fragment rather than a network
 * subresource (SVG paint servers, anchors). Paint-server targets inside embedded
 * SVG data URIs arrive percent-encoded as `url(%23paint0_linear_1)`, so a bare
 * `#` prefix check is not sufficient — such tokens must never be localized.
 */
export function isInternalFragmentRef(ref: string): boolean {
  return ref.startsWith('#') || ref.startsWith('%23');
}

/**
 * A stem that carries no semantic content: generic download names, pure digits, or a
 * hash/timestamp fragment. Such names leak reference/CDN provenance into the theme, so
 * they are replaced by `asset-<hash of source url>` wherever a filename is derived from
 * a URL (harvested assets and CSS-discovered dependencies alike). Deriving the id from
 * provenance is deterministic; inventing a role name such as "hero-banner" would not be.
 */
export function isOpaqueAssetStem(stem: string): boolean {
  return (
    /^(?:images?|img|photos?|pics?|pictures?|downloads?|files?|assets?|untitled|unnamed|default|blob|tmp|temp|render|screenshot)$/i.test(stem) ||
    /^(?:[0-9]+|[0-9a-f]{8,})$/i.test(stem) ||
    /^[0-9a-f]{8,}[-_]/i.test(stem)
  );
}

/** Stable, provenance-derived filename stem for an asset whose own stem carries no meaning. */
export function stableAssetStem(sourceUrl: string): string {
  return `asset-${hashUrl(sourceUrl)}`;
}

const ALLOWED_HEADER_REGEX = /^(?:user-agent|accept|accept-language|sec-ch-ua(?:-(?:mobile|platform|platform-version|model|arch|bitness|full-version-list))?)$/i;

export function sanitizeRequestHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const clean: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
    const key = rawKey.trim().toLowerCase();
    if (!ALLOWED_HEADER_REGEX.test(key)) continue;

    const val = rawVal.trim();
    if (!val || val.length > 1024 || /[\r\n\0]/.test(val)) continue;

    clean[rawKey.trim()] = val;
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

export function computeHeaderFingerprint(headers?: Record<string, string>): string | undefined {
  const clean = sanitizeRequestHeaders(headers);
  if (!clean || Object.keys(clean).length === 0) return undefined;
  const sortedEntries = Object.entries(clean)
    .map(([k, v]) => [k.toLowerCase().trim(), String(v).trim()])
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify(sortedEntries)).digest('hex').slice(0, 8);
}
