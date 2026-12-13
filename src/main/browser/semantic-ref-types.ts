/**
 * AntiFan Browser Desktop - Semantic Reference Types & Contracts
 * Main-owned, JSON-safe semantic descriptors and validation rules.
 */

import * as crypto from 'node:crypto';
import { CapabilityError, type CapabilityErrorCode } from '../../shared/control-plane-contracts';

export const ISOLATED_AGENT_WORLD_ID = 1004;
export const MAX_SNAPSHOT_DESCRIPTORS = 150;
export const MAX_LABEL_LENGTH = 60;
export const MAX_STATE_VALUE_LENGTH = 48;
export const MAX_TOTAL_SERIALIZED_BYTES = 512 * 1024; // 512 KB
export const MAX_TRAVERSAL_DEPTH = 32;
export const DEFAULT_SNAPSHOT_CACHE_TTL_MS = 350;
export type TraversalStepKind = 'dom' | 'shadow' | 'iframe';

export interface ElementStateInfo {
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  readonly?: boolean;
  required?: boolean;
  /** Current value for non-sensitive controls; never populated for password or sensitive inputs. */
  value?: string;
}

export interface SnapshotFormatOptions {
  /** Group repetitive sibling/section nodes while keeping every real @eN ref directly actionable. */
  compact?: boolean;
  /** Emit only additions (+), changes (~), and removals (-) relative to the previous snapshot. */
  diff?: boolean;
  /** Maximum number of items to include in the formatted output. */
  maxItems?: number;
}

export interface SnapshotDiffSummary {
  diffBase: 'previous' | 'none';
  baseSnapshotId?: string;
  added: number;
  changed: number;
  removed: number;
  unchanged: number;
  totalCurrent: number;
}

export interface SnapshotTransformResult {
  formattedText: string;
  diffSummary?: SnapshotDiffSummary;
  compacted?: boolean;
  totalCount: number;
  emittedCount: number;
}

export interface TraversalStep {
  kind: TraversalStepKind;
  index: number;
  id?: string;
  name?: string;
  tag?: string;
}

export interface ElementFingerprint {
  tag: string;
  role?: string;
  type?: string;
  id?: string;
  name?: string;
  classHint?: string;
  selector?: string;
}

export interface ElementGlobalRect {
  x: number;
  y: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
}

export interface StorefrontMetadata {
  sectionId?: string;
  productId?: string;
  blockId?: string;
  framePath?: string;
}

export interface RawElementDescriptor {
  path: TraversalStep[];
  fingerprint: ElementFingerprint;
  rect: ElementGlobalRect;
  label: string;
  role: string;
  type?: string;
  id?: string;
  metadata?: StorefrontMetadata;
  state?: ElementStateInfo;
}

export interface SemanticElementDescriptor extends RawElementDescriptor {
  ref: string;
  refIndex: number;
  documentUrl: string;
  nonce: string;
  sequence: number;
}
export interface SemanticSnapshotRecord {
  targetKey: string;
  tabId: string;
  paneId: string;
  browserEpoch: number;
  documentGeneration: number;
  documentUrl: string;
  snapshotId: string;
  sequence: number;
  nonce: string;
  createdAt: number;
  mutationRevision?: number;
  descriptors: Map<string, SemanticElementDescriptor>;
  formattedText: string;
}
export interface RendererActionRequest {
  action: 'click' | 'hover' | 'type' | 'scroll' | 'highlight' | 'move' | 'focus' | 'probe';
  ref?: string;
  selector?: string;
  x?: number;
  y?: number;
  text?: string;
  clear?: boolean;
  trusted?: boolean;
  /**
   * Escape hatch for the actionability gate. `force: true` skips the occlusion
   * hit-test and the animation-stability wait — the two checks a caller may
   * knowingly overrule (a hidden file input wrapped by a label, or a control
   * that never stops animating). It never skips DOM connectedness or the
   * document-URL mutation guards: dispatching into a detached element or across
   * a navigation is a defect, not a caller preference.
   */
  force?: boolean;
  /**
   * `false` suppresses the unconditional `scrollIntoView` that every action
   * performs. Set by callers that measure an element twice around a gesture
   * (the drag engine) and cannot have the page move between the two readings.
   */
  scrollIntoView?: boolean;
  label?: string;
  color?: string;
  deltaY?: number;
  nonce: string;
  documentUrl: string;
  descriptor?: RawElementDescriptor;
  noAutoDismiss?: boolean;
  presetId?: string;
  skipFocus?: boolean;
}

export type RendererActionResponse =
  | {
      ok: true;
      executed: boolean;
      rect?: ElementGlobalRect;
      executionTier?: 'cdp_trusted' | 'isolated_synthetic';
      hoverActive?: boolean;
      metadata?: Record<string, unknown>;
      /** Text entry only: whether the field holds the typed text after the page had a moment to revert it. `null` = not readable. */
      verified?: boolean | null;
      /** The field's content after typing (never set for a password input). */
      readBack?: string;
      readBackTruncated?: boolean;
    }
  | {
      ok: false;
      error: string;
      code?: CapabilityErrorCode;
      executionTier?: 'cdp_trusted' | 'isolated_synthetic';
      hoverActive?: boolean;
      metadata?: Record<string, unknown>;
    };

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function validateUuid(value: unknown, fieldName = 'nonce'): string {
  if (typeof value !== 'string' || !UUID_REGEX.test(value.trim())) {
    throw new CapabilityError('INVALID_ARGUMENT', `${fieldName} must be a valid UUID string`);
  }
  return value.trim();
}

export function validateTargetVersions(target: {
  browserEpoch?: unknown;
  documentGeneration?: unknown;
  sequence?: unknown;
}): void {
  if (target.browserEpoch !== undefined) {
    if (!Number.isInteger(target.browserEpoch) || (target.browserEpoch as number) < 1) {
      throw new CapabilityError('INVALID_ARGUMENT', 'browserEpoch must be an integer >= 1');
    }
  }
  if (target.documentGeneration !== undefined) {
    if (!Number.isInteger(target.documentGeneration) || (target.documentGeneration as number) < 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'documentGeneration must be an integer >= 0');
    }
  }
  if (target.sequence !== undefined) {
    if (!Number.isInteger(target.sequence) || (target.sequence as number) < 1) {
      throw new CapabilityError('INVALID_ARGUMENT', 'sequence must be an integer >= 1');
    }
  }
}

export function generateCollectionNonce(): string {
  return crypto.randomUUID();
}

export function isSemanticRef(value: unknown): value is string {
  return typeof value === 'string' && /^@e[1-9]\d*$/.test(value);
}

export function parseSemanticRefIndex(ref: string): number {
  if (!isSemanticRef(ref)) {
    throw new CapabilityError('INVALID_ARGUMENT', `Invalid semantic ref format: "${ref}"`);
  }
  return parseInt(ref.slice(2), 10);
}

const DOM_WRAP_ESCAPE_RE = /]]>|<\/storefront_untrusted_dom>|\[(?:SYSTEM|DEVELOPER|INSTRUCTION)\]/gi;
const PROMPT_INJECTION_RE = /(?:<\/storefront_untrusted_dom>|\[(?:SYSTEM|DEVELOPER|INSTRUCTION)\])/gi;
const CONTROL_OR_WS_RUN_RE = /[\x00-\x1F\x7F\s]+/g;
const ESCAPE_QUOTE_SLASH_RE = /[\\"]/g;
const NEEDS_LABEL_CLEAN_RE = /[\x00-\x1F\x7F<\[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]|\s{2}|^\s|\s$/;
const NEEDS_META_SANITIZE_RE = /[\x00-\x1F\x7F"\\<\[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]|\s{2}|^\s|\s$/;
const SENSITIVE_FIELD_RE = /(?:^|[^a-z])(password|passwd|pwd|secret|otp|cvv|cvc|token)(?:$|[^a-z])/i;

export function isSensitiveInputHint(type?: string, name?: string, id?: string): boolean {
  const normType = type ? type.toLowerCase().trim() : '';
  if (normType === 'password' || normType === 'hidden' || normType === 'file') return true;
  if (name && SENSITIVE_FIELD_RE.test(name)) return true;
  if (id && SENSITIVE_FIELD_RE.test(id)) return true;
  return false;
}

export function sanitizeDomTextForPrompt(text: string): string {
  if (!text) return '<storefront_untrusted_dom><![CDATA[]]></storefront_untrusted_dom>';
  const safeText = text.replace(DOM_WRAP_ESCAPE_RE, (m) => (m === ']]>' ? ']]]]><![CDATA[>' : ''));
  return `<storefront_untrusted_dom><![CDATA[${safeText}]]></storefront_untrusted_dom>`;
}

export function sanitizeLabel(rawLabel: string | undefined | null): string {
  if (!rawLabel) return '';
  let str = typeof rawLabel === 'string' ? rawLabel : String(rawLabel);
  if (!NEEDS_LABEL_CLEAN_RE.test(str)) {
    return str.length <= MAX_LABEL_LENGTH ? str : str.slice(0, MAX_LABEL_LENGTH);
  }
  if (str.indexOf('<') !== -1 || str.indexOf('[') !== -1) {
    str = str.replace(PROMPT_INJECTION_RE, '');
  }
  str = str.replace(CONTROL_OR_WS_RUN_RE, ' ').trim();
  return str.length <= MAX_LABEL_LENGTH ? str : str.slice(0, MAX_LABEL_LENGTH);
}

function sanitizeStateValue(rawValue: string | undefined | null): string {
  if (!rawValue) return '';
  let str = typeof rawValue === 'string' ? rawValue : String(rawValue);
  if (!NEEDS_LABEL_CLEAN_RE.test(str)) {
    return str.length <= MAX_STATE_VALUE_LENGTH ? str : str.slice(0, MAX_STATE_VALUE_LENGTH);
  }
  if (str.indexOf('<') !== -1 || str.indexOf('[') !== -1) {
    str = str.replace(PROMPT_INJECTION_RE, '');
  }
  str = str.replace(CONTROL_OR_WS_RUN_RE, ' ').trim();
  return str.length <= MAX_STATE_VALUE_LENGTH ? str : str.slice(0, MAX_STATE_VALUE_LENGTH);
}

function escapeSnapshotMetaString(value: string | undefined | null): string {
  if (!value) return '';
  let str = typeof value === 'string' ? value : String(value);
  if (!NEEDS_META_SANITIZE_RE.test(str)) return str;
  if (str.indexOf('<') !== -1 || str.indexOf('[') !== -1) {
    str = str.replace(PROMPT_INJECTION_RE, '');
  }
  str = str.replace(CONTROL_OR_WS_RUN_RE, ' ').trim();
  if (str.indexOf('\\') !== -1 || str.indexOf('"') !== -1) {
    str = str.replace(ESCAPE_QUOTE_SLASH_RE, (ch) => (ch === '\\' ? '\\\\' : '\\"'));
  }
  return str;
}

export function formatElementState(state: ElementStateInfo | undefined): string {
  if (!state) return '';
  let out = '';
  if (state.checked === true) out += 'checked';
  if (state.disabled === true) out += (out ? ', ' : '') + 'disabled';
  if (state.expanded === true) out += (out ? ', ' : '') + 'expanded';
  else if (state.expanded === false) out += (out ? ', ' : '') + 'collapsed';
  if (state.selected === true) out += (out ? ', ' : '') + 'selected';
  if (state.readonly === true) out += (out ? ', ' : '') + 'readonly';
  if (state.required === true) out += (out ? ', ' : '') + 'required';
  if (typeof state.value === 'string' && state.value.length > 0) {
    const safeVal = escapeSnapshotMetaString(state.value);
    if (safeVal) out += (out ? ', ' : '') + `val="${safeVal}"`;
  }
  return out ? `[${out}]` : '';
}

function formatDescriptorLine(desc: SemanticElementDescriptor): string {
  const rolePart = desc.type ? `${desc.role}:${desc.type}` : desc.role;
  const safeLabel = desc.label ? escapeSnapshotMetaString(desc.label) : '';
  let line = safeLabel ? `${desc.ref} [${rolePart}] "${safeLabel}"` : `${desc.ref} [${rolePart}]`;

  const md = desc.metadata;
  if (desc.id || md) {
    let metaStr = '';
    if (desc.id) metaStr = `id: "${escapeSnapshotMetaString(desc.id)}"`;
    if (md) {
      if (md.sectionId) metaStr += (metaStr ? ', ' : '') + `section: "${escapeSnapshotMetaString(md.sectionId)}"`;
      if (md.productId) metaStr += (metaStr ? ', ' : '') + `product: "${escapeSnapshotMetaString(md.productId)}"`;
      if (md.blockId) metaStr += (metaStr ? ', ' : '') + `block: "${escapeSnapshotMetaString(md.blockId)}"`;
      if (md.framePath) metaStr += (metaStr ? ', ' : '') + `frame: "${escapeSnapshotMetaString(md.framePath)}"`;
    }
    if (metaStr) line += ` (${metaStr})`;
  }

  const stateStr = formatElementState(desc.state);
  if (stateStr) line += ` ${stateStr}`;

  return line;
}

function clampMaxItems(maxItems: number | undefined): number | undefined {
  if (typeof maxItems !== 'number' || !Number.isFinite(maxItems)) return undefined;
  const floored = Math.floor(maxItems);
  if (floored < 1) return 1;
  return floored;
}

/**
 * Compact Playwright-MCP-style formatter:
 * - Groups elements by sectionId (emitting section header once instead of repeating section/block/id boilerplate)
 * - Collapses identical (role, label, state) siblings onto a single line while preserving every real @eN ref
 * - Packs distinct-label siblings of the same role in a section onto concise pipe-delimited lines
 */
function formatCompactSnapshot(descriptors: SemanticElementDescriptor[]): string {
  if (descriptors.length === 0) return '';

  const sectionOrder: string[] = [];
  const bySection = new Map<string, SemanticElementDescriptor[]>();
  for (let i = 0; i < descriptors.length; i++) {
    const desc = descriptors[i]!;
    const secKey = desc.metadata?.sectionId ? escapeSnapshotMetaString(desc.metadata.sectionId) : '';
    let bucket = bySection.get(secKey);
    if (!bucket) {
      bucket = [];
      bySection.set(secKey, bucket);
      sectionOrder.push(secKey);
    }
    bucket.push(desc);
  }

  const lines: string[] = [];
  const hasMultipleSections = sectionOrder.length > 1 || (sectionOrder.length === 1 && sectionOrder[0] !== '');

  for (let s = 0; s < sectionOrder.length; s++) {
    const secKey = sectionOrder[s]!;
    const items = bySection.get(secKey)!;
    if (hasMultipleSections && secKey) {
      lines.push(`# section "${secKey}" (${items.length})`);
    }

    // Group by rolePart preserving first-seen order within section
    const roleOrder: string[] = [];
    const byRole = new Map<string, SemanticElementDescriptor[]>();
    for (let i = 0; i < items.length; i++) {
      const desc = items[i]!;
      const rolePart = desc.type ? `${desc.role}:${desc.type}` : desc.role;
      let roleList = byRole.get(rolePart);
      if (!roleList) {
        roleList = [];
        byRole.set(rolePart, roleList);
        roleOrder.push(rolePart);
      }
      roleList.push(desc);
    }

    for (let r = 0; r < roleOrder.length; r++) {
      const rolePart = roleOrder[r]!;
      const roleItems = byRole.get(rolePart)!;

      // Sub-group identical (label, state, frame) within the same (section, role)
      const COMPACT_LABEL_MAX = 44;
      const dupOrder: string[] = [];
      const dupGroups = new Map<string, { label: string; stateStr: string; frameStr: string; refs: string[] }>();
      for (let i = 0; i < roleItems.length; i++) {
        const d = roleItems[i]!;
        let safeLabel = d.label ? escapeSnapshotMetaString(d.label) : '';
        if (safeLabel.length > COMPACT_LABEL_MAX) {
          // Avoid splitting an escape sequence like \" or \\
          let cut = COMPACT_LABEL_MAX - 1;
          if (safeLabel.charCodeAt(cut - 1) === 92) cut--;
          safeLabel = safeLabel.slice(0, cut).trimEnd() + '...';
        }
        const stateStr = formatElementState(d.state);
        const frameStr = d.metadata?.framePath ? escapeSnapshotMetaString(d.metadata.framePath) : '';
        const dupKey = `${safeLabel}\0${stateStr}\0${frameStr}`;
        let g = dupGroups.get(dupKey);
        if (!g) {
          g = { label: safeLabel, stateStr, frameStr, refs: [] };
          dupGroups.set(dupKey, g);
          dupOrder.push(dupKey);
        }
        g.refs.push(d.ref);
      }

      // Emit collapsed duplicate groups first, and pack singleton items of same role concisely
      const singletons: string[] = [];
      for (let k = 0; k < dupOrder.length; k++) {
        const g = dupGroups.get(dupOrder[k]!)!;
        const suffix = (g.frameStr ? ` (frame: "${g.frameStr}")` : '') + (g.stateStr ? ` ${g.stateStr}` : '');
        const labelPart = g.label ? ` "${g.label}"` : '';
        if (g.refs.length >= 2) {
          lines.push(`[${rolePart}]${labelPart}${suffix} x${g.refs.length}: ${g.refs.join(',')}`);
        } else {
          singletons.push(`${g.refs[0]}${labelPart}${suffix}`);
        }
      }

      if (singletons.length === 1) {
        lines.push(`[${rolePart}] ${singletons[0]}`);
      } else if (singletons.length > 1) {
        // Pack up to 4 singletons per line to remain scannable and token-dense
        const CHUNK = 4;
        for (let c = 0; c < singletons.length; c += CHUNK) {
          lines.push(`[${rolePart}] ${singletons.slice(c, c + CHUNK).join(' | ')}`);
        }
      }
    }
  }

  return lines.join('\n');
}

function buildElementIdentityKey(desc: Pick<SemanticElementDescriptor, 'fingerprint' | 'id' | 'path' | 'role' | 'type' | 'metadata' | 'label'>): string {
  const sel = desc.fingerprint?.selector;
  if (sel) return `sel:${sel}`;
  if (desc.id) return `id:${desc.id}|${desc.role}|${desc.type || ''}`;
  if (Array.isArray(desc.path) && desc.path.length > 0) {
    let p = '';
    for (let i = 0; i < desc.path.length; i++) {
      const s = desc.path[i]!;
      p += (i > 0 ? '/' : '') + s.kind[0] + s.index + (s.tag ? ':' + s.tag : '') + (s.id ? '#' + s.id : '');
    }
    return `path:${p}|${desc.role}|${desc.type || ''}`;
  }
  const md = desc.metadata;
  return `meta:${md?.sectionId || ''}|${md?.productId || ''}|${md?.blockId || ''}|${md?.framePath || ''}|${desc.role}|${desc.type || ''}|${desc.label}`;
}

function indexDescriptorsByIdentity(descriptors: SemanticElementDescriptor[]): Map<string, SemanticElementDescriptor> {
  const out = new Map<string, SemanticElementDescriptor>();
  const seenCounts = new Map<string, number>();
  for (let i = 0; i < descriptors.length; i++) {
    const desc = descriptors[i]!;
    const base = buildElementIdentityKey(desc);
    const n = seenCounts.get(base) || 0;
    seenCounts.set(base, n + 1);
    const uniqueKey = n === 0 ? base : `${base}#${n}`;
    out.set(uniqueKey, desc);
  }
  return out;
}

export function formatSemanticSnapshot(
  descriptors: SemanticElementDescriptor[],
  options?: SnapshotFormatOptions
): string {
  const cap = clampMaxItems(options?.maxItems);
  const sliced = cap !== undefined && descriptors.length > cap ? descriptors.slice(0, cap) : descriptors;
  const hiddenCount = descriptors.length - sliced.length;

  let body: string;
  if (options?.compact === true) {
    body = formatCompactSnapshot(sliced);
  } else {
    const len = sliced.length;
    const lines = new Array<string>(len);
    for (let i = 0; i < len; i++) {
      lines[i] = formatDescriptorLine(sliced[i]!);
    }
    body = lines.join('\n');
  }

  if (hiddenCount > 0) {
    const footer = `... (+${hiddenCount} more elements; pass maxItems or selector to inspect)`;
    return body ? `${body}\n${footer}` : footer;
  }
  return body;
}

export function formatSemanticSnapshotPrompt(
  descriptors: SemanticElementDescriptor[],
  options?: SnapshotFormatOptions
): string {
  const rawFormatted = formatSemanticSnapshot(descriptors, options);
  return sanitizeDomTextForPrompt(rawFormatted || '[No interactive elements found]');
}

export function formatSemanticSnapshotDiff(
  currentDescriptors: SemanticElementDescriptor[],
  previousDescriptors: SemanticElementDescriptor[] | null | undefined,
  options?: SnapshotFormatOptions & { baseSnapshotId?: string }
): { rawText: string; summary: SnapshotDiffSummary } {
  const totalCurrent = currentDescriptors.length;
  if (!previousDescriptors || previousDescriptors.length === 0) {
    const fallbackText = formatSemanticSnapshot(currentDescriptors, {
      compact: options?.compact,
      maxItems: options?.maxItems,
    });
    const header = `[diff: base=none, ${totalCurrent} elements]`;
    const rawText = fallbackText ? `${header}\n${fallbackText}` : header;
    return {
      rawText,
      summary: {
        diffBase: 'none',
        added: totalCurrent,
        changed: 0,
        removed: 0,
        unchanged: 0,
        totalCurrent,
      },
    };
  }

  const prevMap = indexDescriptorsByIdentity(previousDescriptors);
  const currMap = indexDescriptorsByIdentity(currentDescriptors);

  const addedDescs: SemanticElementDescriptor[] = [];
  const changedEntries: Array<{ curr: SemanticElementDescriptor; prev: SemanticElementDescriptor }> = [];
  const removedDescs: SemanticElementDescriptor[] = [];
  let unchanged = 0;

  for (const [key, curr] of currMap.entries()) {
    const prev = prevMap.get(key);
    if (!prev) {
      addedDescs.push(curr);
    } else if (
      prev.label === curr.label &&
      prev.role === curr.role &&
      prev.type === curr.type &&
      formatElementState(prev.state) === formatElementState(curr.state)
    ) {
      unchanged++;
    } else {
      changedEntries.push({ curr, prev });
    }
  }

  for (const [key, prev] of prevMap.entries()) {
    if (!currMap.has(key)) {
      removedDescs.push(prev);
    }
  }

  const added = addedDescs.length;
  const changed = changedEntries.length;
  const removed = removedDescs.length;
  const summary: SnapshotDiffSummary = {
    diffBase: 'previous',
    ...(options?.baseSnapshotId ? { baseSnapshotId: options.baseSnapshotId } : {}),
    added,
    changed,
    removed,
    unchanged,
    totalCurrent,
  };

  if (added === 0 && changed === 0 && removed === 0) {
    const header = `[diff: no changes (=${unchanged} unchanged)]`;
    return { rawText: header, summary };
  }

  const cap = clampMaxItems(options?.maxItems);
  const diffLines: string[] = [];
  const header = `[diff: +${added} ~${changed} -${removed}, =${unchanged} unchanged]`;
  diffLines.push(header);

  let emitted = 0;
  let omitted = 0;

  const formatCompactLine = (desc: SemanticElementDescriptor): string => {
    const rolePart = desc.type ? `${desc.role}:${desc.type}` : desc.role;
    const safeLabel = desc.label ? escapeSnapshotMetaString(desc.label) : '';
    const stateStr = formatElementState(desc.state);
    const secStr = desc.metadata?.sectionId ? ` (section: "${escapeSnapshotMetaString(desc.metadata.sectionId)}")` : '';
    return `${desc.ref} [${rolePart}]${safeLabel ? ` "${safeLabel}"` : ''}${secStr}${stateStr ? ` ${stateStr}` : ''}`;
  };

  for (let i = 0; i < addedDescs.length; i++) {
    if (cap !== undefined && emitted >= cap) {
      omitted++;
      continue;
    }
    const d = addedDescs[i]!;
    diffLines.push(`+ ${options?.compact ? formatCompactLine(d) : formatDescriptorLine(d)}`);
    emitted++;
  }

  for (let i = 0; i < changedEntries.length; i++) {
    if (cap !== undefined && emitted >= cap) {
      omitted++;
      continue;
    }
    const { curr } = changedEntries[i]!;
    diffLines.push(`~ ${options?.compact ? formatCompactLine(curr) : formatDescriptorLine(curr)}`);
    emitted++;
  }

  for (let i = 0; i < removedDescs.length; i++) {
    if (cap !== undefined && emitted >= cap) {
      omitted++;
      continue;
    }
    const prev = removedDescs[i]!;
    const rolePart = prev.type ? `${prev.role}:${prev.type}` : prev.role;
    const safeLabel = prev.label ? escapeSnapshotMetaString(prev.label) : '';
    diffLines.push(`- [${rolePart}]${safeLabel ? ` "${safeLabel}"` : ''} (was ${prev.ref})`);
    emitted++;
  }

  if (omitted > 0) {
    diffLines.push(`... (+${omitted} more diff entries; pass maxItems to view more)`);
  }

  return { rawText: diffLines.join('\n'), summary };
}

export function formatSemanticSnapshotDiffPrompt(
  currentDescriptors: SemanticElementDescriptor[],
  previousDescriptors: SemanticElementDescriptor[] | null | undefined,
  options?: SnapshotFormatOptions & { baseSnapshotId?: string }
): { formattedText: string; summary: SnapshotDiffSummary } {
  const { rawText, summary } = formatSemanticSnapshotDiff(currentDescriptors, previousDescriptors, options);
  return { formattedText: sanitizeDomTextForPrompt(rawText), summary };
}

const UNWRAP_CDATA_RE = /^<storefront_untrusted_dom><!\[CDATA\[([\s\S]*)\]\]><\/storefront_untrusted_dom>$/;
const SNAPSHOT_LINE_RE = /^(@e[1-9]\d*) \[([^:\]]+)(?::([^\]]+))?\](?: "((?:[^"\\]|\\.)*)")?(?: \(([^)]*)\))?(?: \[([^\]]*)\])?$/;

function unescapeMeta(value: string): string {
  return value.replace(/\\(["\\])/g, '$1');
}

function parseStateTokenString(raw: string): ElementStateInfo | undefined {
  if (!raw) return undefined;
  const state: ElementStateInfo = {};
  let hasAny = false;
  const valMatch = raw.match(/(?:^|,\s*)val="((?:[^"\\]|\\.)*)"/);
  if (valMatch) {
    state.value = unescapeMeta(valMatch[1] || '');
    hasAny = true;
  }
  const stripped = valMatch ? raw.replace(valMatch[0], '') : raw;
  for (const part of stripped.split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (token === 'checked') { state.checked = true; hasAny = true; }
    else if (token === 'disabled') { state.disabled = true; hasAny = true; }
    else if (token === 'expanded') { state.expanded = true; hasAny = true; }
    else if (token === 'collapsed') { state.expanded = false; hasAny = true; }
    else if (token === 'selected') { state.selected = true; hasAny = true; }
    else if (token === 'readonly') { state.readonly = true; hasAny = true; }
    else if (token === 'required') { state.required = true; hasAny = true; }
  }
  return hasAny ? state : undefined;
}

/**
 * Parses a canonical prompt-wrapped (or raw) snapshot string back into lightweight descriptors
 * for downstream diff/compact/maxItems transformation without altering registry state.
 */
export function parseFormattedSnapshot(snapshotText: string): SemanticElementDescriptor[] {
  if (!snapshotText || snapshotText.startsWith('[Semantic Snapshot Error:')) return [];
  const match = snapshotText.match(UNWRAP_CDATA_RE);
  const inner = match ? (match[1] || '').replace(/]]]]><!\[CDATA\[>/g, ']]>') : snapshotText;
  if (!inner.trim()) return [];
  const lines = inner.split('\n');
  const out: SemanticElementDescriptor[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = line.match(SNAPSHOT_LINE_RE);
    if (!m) continue;
    const ref = m[1]!;
    const role = m[2]!;
    const type = m[3] || undefined;
    const label = m[4] ? unescapeMeta(m[4]) : '';
    const metaRaw = m[5] || '';
    const stateRaw = m[6] || '';

    let id: string | undefined;
    let sectionId: string | undefined;
    let productId: string | undefined;
    let blockId: string | undefined;
    let framePath: string | undefined;

    if (metaRaw) {
      const pairRe = /(id|section|product|block|frame): "((?:[^"\\]|\\.)*)"/g;
      let pm: RegExpExecArray | null;
      while ((pm = pairRe.exec(metaRaw)) !== null) {
        const k = pm[1];
        const v = unescapeMeta(pm[2] || '');
        if (k === 'id') id = v;
        else if (k === 'section') sectionId = v;
        else if (k === 'product') productId = v;
        else if (k === 'block') blockId = v;
        else if (k === 'frame') framePath = v;
      }
    }

    const metadata: StorefrontMetadata | undefined =
      sectionId || productId || blockId || framePath
        ? { sectionId, productId, blockId, framePath }
        : undefined;
    const state = parseStateTokenString(stateRaw);

    out.push({
      ref,
      refIndex: parseInt(ref.slice(2), 10),
      documentUrl: '',
      nonce: '',
      sequence: 0,
      path: [],
      fingerprint: { tag: role, role, type, id },
      rect: { x: 0, y: 0, width: 0, height: 0, centerX: 0, centerY: 0 },
      label,
      role,
      type,
      id,
      metadata,
      ...(state ? { state } : {}),
    });
  }
  return out;
}

/**
 * Applies opt-in diff / compact / maxItems transforms to a canonical formatted snapshot string.
 * When none of diff/compact/maxItems is set, returns the input unchanged.
 */
export function transformFormattedSnapshot(
  currentFormatted: string,
  previousFormatted: string | null | undefined,
  options?: SnapshotFormatOptions
): SnapshotTransformResult {
  const hasDiff = options?.diff === true;
  const hasCompact = options?.compact === true;
  const cap = clampMaxItems(options?.maxItems);

  if (!currentFormatted) {
    return { formattedText: currentFormatted, totalCount: 0, emittedCount: 0 };
  }

  const currentDescs = parseFormattedSnapshot(currentFormatted);
  if (!hasDiff && !hasCompact && cap === undefined) {
    return {
      formattedText: currentFormatted,
      totalCount: currentDescs.length,
      emittedCount: currentDescs.length,
    };
  }
  const frameNotes = currentFormatted.match(/^\[iframe cross-origin src=[^\r\n\]]+ — use anti\.browser\.evaluate_frame\]/gm);
  const withFrameNotes = (text: string) => frameNotes
    ? text.replace(']]></storefront_untrusted_dom>', `\n${frameNotes.join('\n')}]]></storefront_untrusted_dom>`)
    : text;

  if (hasDiff) {
    const prevDescs = previousFormatted ? parseFormattedSnapshot(previousFormatted) : null;
    const { formattedText, summary } = formatSemanticSnapshotDiffPrompt(currentDescs, prevDescs, {
      compact: hasCompact,
      maxItems: cap,
    });
    const emittedCount = summary.diffBase === 'none'
      ? Math.min(currentDescs.length, cap ?? currentDescs.length)
      : Math.min(summary.added + summary.changed + summary.removed, cap ?? (summary.added + summary.changed + summary.removed));
    return {
      formattedText: withFrameNotes(formattedText),
      diffSummary: summary,
      ...(hasCompact ? { compacted: true } : {}),
      totalCount: currentDescs.length,
      emittedCount,
    };
  }

  const formattedText = formatSemanticSnapshotPrompt(currentDescs, {
    compact: hasCompact,
    maxItems: cap,
  });
  return {
    formattedText: withFrameNotes(formattedText),
    ...(hasCompact ? { compacted: true } : {}),
    totalCount: currentDescs.length,
    emittedCount: cap !== undefined ? Math.min(currentDescs.length, cap) : currentDescs.length,
  };
}

export function validateRawDescriptor(raw: unknown, index: number): RawElementDescriptor {
  if (!raw || typeof raw !== 'object') {
    throw new CapabilityError('INVALID_ARGUMENT', `Raw descriptor at index ${index} is not an object`);
  }
  const item = raw as Partial<RawElementDescriptor>;

  if (!Array.isArray(item.path) || item.path.length === 0 || item.path.length > MAX_TRAVERSAL_DEPTH) {
    throw new CapabilityError('INVALID_ARGUMENT', `Raw descriptor at index ${index} has invalid traversal path`);
  }

  for (let sIdx = 0; sIdx < item.path.length; sIdx++) {
    const step = item.path[sIdx];
    if (!step || typeof step !== 'object' || !['dom', 'shadow', 'iframe'].includes(step.kind) || !Number.isInteger(step.index) || step.index < 0) {
      throw new CapabilityError('INVALID_ARGUMENT', `Raw descriptor at index ${index} has invalid path step at index ${sIdx}`);
    }
    if (step.id !== undefined && typeof step.id !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', `Raw descriptor at index ${index} step id must be a string`);
    }
    if (step.name !== undefined && typeof step.name !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', `Raw descriptor at index ${index} step name must be a string`);
    }
    if (step.tag !== undefined && typeof step.tag !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', `Raw descriptor at index ${index} step tag must be a string`);
    }
  }

  if (!item.fingerprint || typeof item.fingerprint !== 'object' || typeof item.fingerprint.tag !== 'string' || !item.fingerprint.tag.trim()) {
    throw new CapabilityError('INVALID_ARGUMENT', `Raw descriptor at index ${index} has invalid fingerprint`);
  }

  if (
    !item.rect ||
    typeof item.rect !== 'object' ||
    !Number.isFinite(item.rect.x) ||
    !Number.isFinite(item.rect.y) ||
    !Number.isFinite(item.rect.width) ||
    !Number.isFinite(item.rect.height) ||
    item.rect.width < 0 ||
    item.rect.height < 0
  ) {
    throw new CapabilityError('INVALID_ARGUMENT', `Raw descriptor at index ${index} has invalid or non-finite rect`);
  }

  const validatedType = item.type ? String(item.type).trim() : undefined;
  const validatedId = item.id ? String(item.id).trim() : undefined;
  const validatedName = item.fingerprint.name ? String(item.fingerprint.name).trim() : undefined;

  let validatedState: ElementStateInfo | undefined;
  if (item.state && typeof item.state === 'object' && !Array.isArray(item.state)) {
    const rawState = item.state as Record<string, unknown>;
    const st: ElementStateInfo = {};
    let hasState = false;
    if (rawState.checked === true) { st.checked = true; hasState = true; }
    if (rawState.disabled === true) { st.disabled = true; hasState = true; }
    if (typeof rawState.expanded === 'boolean') { st.expanded = rawState.expanded; hasState = true; }
    if (rawState.selected === true) { st.selected = true; hasState = true; }
    if (rawState.readonly === true) { st.readonly = true; hasState = true; }
    if (rawState.required === true) { st.required = true; hasState = true; }
    if (
      typeof rawState.value === 'string' &&
      rawState.value.length > 0 &&
      !isSensitiveInputHint(validatedType || item.fingerprint.type, validatedName, validatedId || item.fingerprint.id)
    ) {
      const cleanVal = sanitizeStateValue(rawState.value);
      if (cleanVal) {
        st.value = cleanVal;
        hasState = true;
      }
    }
    if (hasState) validatedState = st;
  }

  return {
    path: item.path,
    fingerprint: {
      tag: String(item.fingerprint.tag).toLowerCase().trim(),
      role: item.fingerprint.role ? String(item.fingerprint.role).trim() : undefined,
      type: item.fingerprint.type ? String(item.fingerprint.type).trim() : undefined,
      id: item.fingerprint.id ? String(item.fingerprint.id).trim() : undefined,
      name: validatedName,
      classHint: item.fingerprint.classHint ? String(item.fingerprint.classHint).slice(0, 100) : undefined,
      selector: item.fingerprint.selector ? String(item.fingerprint.selector).trim().slice(0, 300) : undefined,
    },
    rect: {
      x: Number(item.rect.x),
      y: Number(item.rect.y),
      width: Number(item.rect.width),
      height: Number(item.rect.height),
      centerX: Number.isFinite(item.rect.centerX) ? Number(item.rect.centerX) : Number(item.rect.x) + Number(item.rect.width) / 2,
      centerY: Number.isFinite(item.rect.centerY) ? Number(item.rect.centerY) : Number(item.rect.y) + Number(item.rect.height) / 2,
    },
    label: sanitizeLabel(item.label),
    role: String(item.role || item.fingerprint.tag).toLowerCase().trim(),
    type: validatedType,
    id: validatedId,
    metadata: item.metadata
      ? {
          sectionId: item.metadata.sectionId ? String(item.metadata.sectionId).trim() : undefined,
          productId: item.metadata.productId ? String(item.metadata.productId).trim() : undefined,
          blockId: item.metadata.blockId ? String(item.metadata.blockId).trim() : undefined,
          framePath: item.metadata.framePath ? String(item.metadata.framePath).trim() : undefined,
        }
      : undefined,
    ...(validatedState ? { state: validatedState } : {}),
  };
}

export function validateCollectionEnvelope(
  envelope: unknown,
  expectedNonce: string,
  expectedUrl: string
): RawElementDescriptor[] {
  const validExpectedNonce = validateUuid(expectedNonce, 'expectedNonce');

  if (!envelope || typeof envelope !== 'object') {
    throw new CapabilityError('INVALID_ARGUMENT', 'Isolated collection returned non-object envelope');
  }

  const env = envelope as Record<string, unknown>;
  if (env.ok !== true) {
    const errorMessage = typeof env.error === 'string' ? env.error : 'Isolated collection failed';
    throw new CapabilityError('REF_NOT_FOUND', errorMessage);
  }

  const validReceivedNonce = validateUuid(env.nonce, 'envelope.nonce');
  if (validReceivedNonce !== validExpectedNonce) {
    throw new CapabilityError('REF_STALE', `Collection nonce mismatch: expected "${validExpectedNonce}", received "${validReceivedNonce}"`);
  }

  if (typeof env.documentUrl !== 'string' || !env.documentUrl.trim() || env.documentUrl !== expectedUrl) {
    throw new CapabilityError('REF_STALE', `Collection documentUrl mismatch: expected "${expectedUrl}", received "${env.documentUrl}"`);
  }

  if (!Array.isArray(env.descriptors)) {
    throw new CapabilityError('INVALID_ARGUMENT', 'Collection descriptors must be an array');
  }

  if (env.descriptors.length > MAX_SNAPSHOT_DESCRIPTORS) {
    throw new CapabilityError('ARTIFACT_TOO_LARGE', `Collection exceeds maximum snapshot descriptors cap (${MAX_SNAPSHOT_DESCRIPTORS})`);
  }

  // Byte-size enforcement before mapping
  const serialized = JSON.stringify(env.descriptors);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_TOTAL_SERIALIZED_BYTES) {
    throw new CapabilityError(
      'ARTIFACT_TOO_LARGE',
      `Collection descriptors payload (${Buffer.byteLength(serialized, 'utf8')} bytes) exceeds limit (${MAX_TOTAL_SERIALIZED_BYTES} bytes)`
    );
  }

  return env.descriptors.map((desc, idx) => validateRawDescriptor(desc, idx));
}

const MAX_TEXT_LENGTH = 10_000;
const MAX_SELECTOR_LENGTH = 1_000;

export function validateActionRequest(request: unknown): RendererActionRequest {
  if (!request || typeof request !== 'object') {
    throw new CapabilityError('INVALID_ARGUMENT', 'RendererActionRequest must be an object');
  }
  const req = request as Partial<RendererActionRequest>;
  const validActions = ['click', 'hover', 'type', 'scroll', 'highlight', 'move', 'focus', 'probe'];
  if (!req.action || !validActions.includes(req.action)) {
    throw new CapabilityError('INVALID_ARGUMENT', `Invalid action: "${req.action}"`);
  }
  const validNonce = validateUuid(req.nonce, 'RendererActionRequest nonce');
  if (typeof req.documentUrl !== 'string' || !req.documentUrl.trim()) {
    throw new CapabilityError('INVALID_ARGUMENT', 'RendererActionRequest requires valid documentUrl');
  }
  if (req.ref !== undefined && !isSemanticRef(req.ref)) {
    throw new CapabilityError('INVALID_ARGUMENT', `Invalid ref: "${req.ref}"`);
  }
  if (req.x !== undefined && !Number.isFinite(req.x)) {
    throw new CapabilityError('INVALID_ARGUMENT', 'x coordinate must be a finite number');
  }
  if (req.y !== undefined && !Number.isFinite(req.y)) {
    throw new CapabilityError('INVALID_ARGUMENT', 'y coordinate must be a finite number');
  }
  if (req.deltaY !== undefined && !Number.isFinite(req.deltaY)) {
    throw new CapabilityError('INVALID_ARGUMENT', 'deltaY must be a finite number');
  }
  if (req.text !== undefined) {
    if (typeof req.text !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', 'text payload must be a string');
    }
    if (req.text.length > MAX_TEXT_LENGTH) {
      throw new CapabilityError('ARTIFACT_TOO_LARGE', `text payload exceeds maximum length of ${MAX_TEXT_LENGTH}`);
    }
  }
  if (req.selector !== undefined) {
    if (typeof req.selector !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', 'selector must be a string');
    }
    if (req.selector.length > MAX_SELECTOR_LENGTH) {
      throw new CapabilityError('ARTIFACT_TOO_LARGE', `selector exceeds maximum length of ${MAX_SELECTOR_LENGTH}`);
    }
  }

  if (req.action === 'type' && typeof req.text !== 'string') {
    throw new CapabilityError('INVALID_ARGUMENT', 'type action requires text string payload');
  }

  const hasTarget = Boolean(
    req.ref ||
      (typeof req.selector === 'string' && req.selector.trim()) ||
      (Number.isFinite(req.x) && Number.isFinite(req.y))
  );

  if (!hasTarget && req.action !== 'scroll') {
    throw new CapabilityError('INVALID_ARGUMENT', `${req.action} action requires ref, selector, or (x, y) target`);
  }

  return {
    action: req.action,
    ref: req.ref,
    selector: typeof req.selector === 'string' ? req.selector.trim() : undefined,
    x: typeof req.x === 'number' ? req.x : undefined,
    y: typeof req.y === 'number' ? req.y : undefined,
    text: typeof req.text === 'string' ? req.text : undefined,
    clear: req.clear !== undefined ? Boolean(req.clear) : undefined,
    trusted: req.trusted !== undefined ? Boolean(req.trusted) : undefined,
    force: req.force !== undefined ? Boolean(req.force) : undefined,
    scrollIntoView: req.scrollIntoView !== undefined ? Boolean(req.scrollIntoView) : undefined,
    label: typeof req.label === 'string' ? sanitizeLabel(req.label) : undefined,
    deltaY: typeof req.deltaY === 'number' ? req.deltaY : undefined,
    nonce: validNonce,
    documentUrl: req.documentUrl.trim(),
    descriptor: req.descriptor ? validateRawDescriptor(req.descriptor, 0) : undefined,
  };
}

export function validateActionResponse(response: unknown): RendererActionResponse {
  if (!response || typeof response !== 'object') {
    throw new CapabilityError('INVALID_ARGUMENT', 'RendererActionResponse must be an object');
  }
  const res = response as Record<string, unknown>;

  if (typeof res.ok !== 'boolean') {
    throw new CapabilityError('INVALID_ARGUMENT', 'RendererActionResponse ok field must be a boolean');
  }

  if (res.ok === true) {
    if (typeof res.executed !== 'boolean') {
      throw new CapabilityError('INVALID_ARGUMENT', 'RendererActionResponse executed field must be a boolean');
    }

    let validatedRect: ElementGlobalRect | undefined;
    if (res.rect !== undefined) {
      if (!res.rect || typeof res.rect !== 'object') {
        throw new CapabilityError('INVALID_ARGUMENT', 'RendererActionResponse rect must be an object');
      }
      const r = res.rect as Record<string, unknown>;
      if (
        !Number.isFinite(r.x) ||
        !Number.isFinite(r.y) ||
        !Number.isFinite(r.width) ||
        !Number.isFinite(r.height) ||
        (r.width as number) < 0 ||
        (r.height as number) < 0
      ) {
        throw new CapabilityError('INVALID_ARGUMENT', 'RendererActionResponse rect has invalid or non-finite coordinates');
      }
      validatedRect = {
        x: Number(r.x),
        y: Number(r.y),
        width: Number(r.width),
        height: Number(r.height),
        centerX: Number.isFinite(r.centerX) ? Number(r.centerX) : Number(r.x) + Number(r.width) / 2,
        centerY: Number.isFinite(r.centerY) ? Number(r.centerY) : Number(r.y) + Number(r.height) / 2,
      };
    }

    return {
      ok: true,
      executed: res.executed,
      rect: validatedRect,
      executionTier: res.executionTier === 'cdp_trusted' || res.executionTier === 'isolated_synthetic' ? res.executionTier : undefined,
      hoverActive: typeof res.hoverActive === 'boolean' ? res.hoverActive : undefined,
      metadata: res.metadata && typeof res.metadata === 'object' ? (res.metadata as Record<string, unknown>) : undefined,
      ...(typeof res.verified === 'boolean' || res.verified === null ? { verified: res.verified } : {}),
      ...(typeof res.readBack === 'string' ? { readBack: res.readBack } : {}),
      ...(res.readBackTruncated === true ? { readBackTruncated: true } : {}),
    };
  }

  if (typeof res.error !== 'string' || !res.error.trim()) {
    throw new CapabilityError('INVALID_ARGUMENT', 'RendererActionResponse error field must be a non-empty string when ok is false');
  }

  return {
    ok: false,
    error: res.error.trim(),
    // Boundary assertion, not a check: the isolated script is ours and every code it emits is a member
    // of the shared vocabulary, so a non-empty string is trusted as one. A foreign code would pass
    // through unchanged (as it did before this field was typed), which is why the empty case is the only
    // one treated as "no code".
    code: typeof res.code === 'string' && res.code.trim() ? (res.code.trim() as CapabilityErrorCode) : undefined,
    executionTier: res.executionTier === 'cdp_trusted' || res.executionTier === 'isolated_synthetic' ? res.executionTier : undefined,
    metadata: res.metadata && typeof res.metadata === 'object' ? (res.metadata as Record<string, unknown>) : undefined,
  };
}
