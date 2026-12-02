/**
 * Structured, read-only browser extraction capability (`anti.browser.extract`).
 *
 * Replaces ad-hoc `anti.browser.evaluate` scripts for the dominant read patterns:
 *   - `fields`: declarative DOM selectors with attribute extraction (`text|html|value|href|src|<attr>`),
 *     `all` arrays and optional `within` scopes;
 *   - `list`: repeating item extraction (`itemSelector` + per-item `fields`);
 *   - `table`: HTML table extraction into header-keyed row objects;
 *   - `fetchJson`: same-origin GET JSON requests executed in page context with safe size bounds.
 *
 * Reuses the existing evaluate infrastructure (`browser.evalChecked`, tab binding, eval ceiling,
 * and serializer truncation checks) under a `read` policy without executing caller-supplied JS.
 */
import {
  BrowserTarget,
  CapabilityError,
  CapabilityRequestContext,
} from '../../shared/control-plane-contracts';
import type { CapabilityCatalogue } from './capability-catalogue';
import {
  BROWSER_EVAL_INVOCATION_BUDGET_MS,
  BROWSER_EVAL_MAX_TIMEOUT_MS,
  type BrowserControlPort,
  type CheckedEvalResult,
} from './browser-control-port';
// Namespace import: browser-capabilities imports this module at load, so the policy factory is
// resolved lazily inside the registration body, never at load time.
import * as browserCaps from './browser-capabilities';

export const EXTRACT_DEFAULT_MAX_BYTES = 64 * 1024;
export const EXTRACT_MIN_MAX_BYTES = 1024;
export const EXTRACT_MAX_ALLOWED_BYTES = 256 * 1024;

const MAX_FIELDS_COUNT = 64;
const MAX_FIELD_NAME_CHARS = 100;
const MAX_SELECTOR_CHARS = 500;
const MAX_ATTR_CHARS = 100;
const DEFAULT_FIELD_ALL_LIMIT = 200;
const MAX_FIELD_ALL_LIMIT = 1000;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;
const DEFAULT_TABLE_LIMIT = 200;
const MAX_TABLE_LIMIT = 1000;
const MAX_FETCH_URL_CHARS = 2048;
const MAX_FETCH_HEADERS = 16;
const MAX_FETCH_HEADER_CHARS = 512;
const DEFAULT_FETCH_TIMEOUT_MS = 12_000;
const MIN_FETCH_TIMEOUT_MS = 500;
const MAX_FETCH_TIMEOUT_MS = BROWSER_EVAL_MAX_TIMEOUT_MS - 1_000;
const MAX_RAW_FETCH_CAP_BYTES = 1024 * 1024;
const MAX_PER_VALUE_CHARS_CAP = 32_768;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_FETCH_HEADERS = new Set([
  'authorization',
  'cookie',
  'host',
  'origin',
  'referer',
  'content-length',
  'transfer-encoding',
  'connection',
]);

export interface NormalizedFieldSpec {
  selector: string;
  attr: string;
  all: boolean;
  within?: string;
  required: boolean;
  maxItems: number;
}

export interface NormalizedListSpec {
  itemSelector: string;
  within?: string;
  limit: number;
  fields: Record<string, NormalizedFieldSpec>;
}

export interface NormalizedTableSpec {
  selector: string;
  within?: string;
  limit: number;
}

export interface NormalizedFetchJsonSpec {
  url: string;
  method: 'GET';
  headers: Record<string, string>;
  timeoutMs: number;
  rawReadCapBytes: number;
}

export interface NormalizedExtractParams {
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
  fields?: Record<string, NormalizedFieldSpec>;
  list?: NormalizedListSpec;
  table?: NormalizedTableSpec;
  fetchJson?: NormalizedFetchJsonSpec;
  strict: boolean;
  maxBytes: number;
  timeoutMs?: number;
  maxValueChars: number;
}

export interface MissingSelectorEntry {
  target: string;
  selector: string;
  within?: string;
  reason: 'SELECTOR_NOT_FOUND';
}

export interface ExtractListResult {
  itemSelector: string;
  within?: string;
  totalCount: number;
  count: number;
  items: Array<Record<string, string | null | Array<string | null>>>;
  truncated?: boolean;
}

export interface ExtractTableResult {
  selector: string;
  within?: string;
  headers: string[];
  totalRows: number;
  rowCount: number;
  rows: Array<Record<string, string>>;
  truncated?: boolean;
}

export interface ExtractFetchJsonResult {
  ok: boolean;
  url: string;
  status: number;
  statusText?: string;
  contentType?: string;
  byteLength: number;
  data?: unknown;
  error?: string;
  preview?: string;
  truncated?: boolean;
  originalLength?: number;
  returnedLength?: number;
}

export interface ExtractResult {
  ok: true;
  url: string;
  fields?: Record<string, string | null | Array<string | null>>;
  list?: ExtractListResult;
  table?: ExtractTableResult;
  fetchJson?: ExtractFetchJsonResult;
  missingSelectors?: MissingSelectorEntry[];
  byteLength: number;
  maxBytes: number;
  truncated: boolean;
  truncatedReasons?: string[];
  surface?: { probeTimedOut: true };
  clamped?: true;
  requestedTimeoutMs?: number;
  timeoutMs?: number;
  message?: string;
}

interface RawPageExtractResponse {
  url?: string;
  fatalError?: {
    code: 'INVALID_SELECTOR' | 'SELECTOR_NOT_FOUND' | 'CROSS_ORIGIN_REFUSED' | 'INVALID_ARGUMENT';
    message: string;
    details?: Record<string, unknown>;
  };
  fields?: Record<string, string | null | Array<string | null>>;
  fieldsMatchedCount?: number;
  fieldsTotalCount?: number;
  list?: ExtractListResult;
  table?: ExtractTableResult;
  fetchJson?: ExtractFetchJsonResult;
  missingSelectors?: MissingSelectorEntry[];
  requiredMissingSelectors?: MissingSelectorEntry[];
  truncatedReasons?: string[];
}

const CAPABILITY_NAME = 'anti.browser.extract';

function invalid(message: string, details?: Record<string, unknown>): CapabilityError {
  return new CapabilityError('INVALID_ARGUMENT', `${CAPABILITY_NAME}: ${message}`, details);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireSelector(fieldPath: string, value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_SELECTOR_CHARS) {
    throw invalid(`${fieldPath} must be a non-empty CSS selector string (max ${MAX_SELECTOR_CHARS} chars)`);
  }
  return value.trim();
}

function optionalSelector(fieldPath: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return requireSelector(fieldPath, value);
}

function optionalInt(fieldPath: string, value: unknown, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${fieldPath} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseFieldMap(
  fieldPath: string,
  raw: unknown,
): Record<string, NormalizedFieldSpec> {
  if (!isPlainObject(raw)) {
    throw invalid(`${fieldPath} must be an object mapping field names to selector specs`);
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    throw invalid(`${fieldPath} must declare at least one field`);
  }
  if (entries.length > MAX_FIELDS_COUNT) {
    throw invalid(`${fieldPath} exceeds the maximum of ${MAX_FIELDS_COUNT} fields`);
  }
  const out: Record<string, NormalizedFieldSpec> = {};
  for (const [key, value] of entries) {
    const name = key.trim();
    if (!name || name.length > MAX_FIELD_NAME_CHARS || FORBIDDEN_KEYS.has(name)) {
      throw invalid(`${fieldPath} has invalid field name ${JSON.stringify(key)}`);
    }
    const entryPath = `${fieldPath}.${name}`;
    if (typeof value === 'string') {
      out[name] = {
        selector: requireSelector(entryPath, value),
        attr: 'text',
        all: false,
        required: false,
        maxItems: DEFAULT_FIELD_ALL_LIMIT,
      };
      continue;
    }
    if (!isPlainObject(value)) {
      throw invalid(`${entryPath} must be a CSS selector string or { selector, attr?, all?, within?, required? }`);
    }
    const selector = requireSelector(`${entryPath}.selector`, value.selector);
    let attr = 'text';
    if (value.attr !== undefined) {
      if (typeof value.attr !== 'string' || !value.attr.trim() || value.attr.length > MAX_ATTR_CHARS) {
        throw invalid(`${entryPath}.attr must be a non-empty string (max ${MAX_ATTR_CHARS} chars)`);
      }
      attr = value.attr.trim();
    }
    if (value.all !== undefined && typeof value.all !== 'boolean') {
      throw invalid(`${entryPath}.all must be a boolean`);
    }
    if (value.required !== undefined && typeof value.required !== 'boolean') {
      throw invalid(`${entryPath}.required must be a boolean`);
    }
    const within = optionalSelector(`${entryPath}.within`, value.within);
    const maxItems = optionalInt(`${entryPath}.maxItems`, value.maxItems, 1, MAX_FIELD_ALL_LIMIT) ?? DEFAULT_FIELD_ALL_LIMIT;
    out[name] = {
      selector,
      attr,
      all: value.all === true,
      ...(within ? { within } : {}),
      required: value.required === true,
      maxItems,
    };
  }
  return out;
}

function parseListSpec(raw: unknown): NormalizedListSpec {
  if (!isPlainObject(raw)) {
    throw invalid('list must be an object { itemSelector, fields, within?, limit? }');
  }
  const itemSelector = requireSelector('list.itemSelector', raw.itemSelector);
  const within = optionalSelector('list.within', raw.within);
  const limit = optionalInt('list.limit', raw.limit, 1, MAX_LIST_LIMIT) ?? DEFAULT_LIST_LIMIT;
  const fields = parseFieldMap('list.fields', raw.fields);
  return {
    itemSelector,
    ...(within ? { within } : {}),
    limit,
    fields,
  };
}

function parseTableSpec(raw: unknown): NormalizedTableSpec {
  if (typeof raw === 'string') {
    return { selector: requireSelector('table', raw), limit: DEFAULT_TABLE_LIMIT };
  }
  if (!isPlainObject(raw)) {
    throw invalid('table must be a CSS selector string or { selector, within?, limit? }');
  }
  const selector = requireSelector('table.selector', raw.selector);
  const within = optionalSelector('table.within', raw.within);
  const limit = optionalInt('table.limit', raw.limit, 1, MAX_TABLE_LIMIT) ?? DEFAULT_TABLE_LIMIT;
  return {
    selector,
    ...(within ? { within } : {}),
    limit,
  };
}

function parseFetchJsonSpec(raw: unknown, maxBytes: number, evalTimeoutMs?: number): NormalizedFetchJsonSpec {
  if (!isPlainObject(raw)) {
    throw invalid('fetchJson must be an object { url, method?, headers?, timeoutMs? }');
  }
  if (typeof raw.url !== 'string' || !raw.url.trim() || raw.url.length > MAX_FETCH_URL_CHARS) {
    throw invalid(`fetchJson.url must be a non-empty string (max ${MAX_FETCH_URL_CHARS} chars)`);
  }
  const url = raw.url.trim();
  if (/[\r\n\0]/.test(url)) {
    throw invalid('fetchJson.url must not contain control characters');
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
  if (schemeMatch && schemeMatch[1]) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      throw invalid(`fetchJson.url scheme '${scheme}:' is not allowed; only http(s) or same-origin relative URLs are permitted`);
    }
  }
  if (raw.method !== undefined) {
    if (typeof raw.method !== 'string' || raw.method.trim().toUpperCase() !== 'GET') {
      throw invalid('fetchJson only supports GET (anti.browser.extract is read-only)');
    }
  }
  const headers: Record<string, string> = {};
  if (raw.headers !== undefined) {
    if (!isPlainObject(raw.headers)) {
      throw invalid('fetchJson.headers must be a plain object of string values');
    }
    const entries = Object.entries(raw.headers);
    if (entries.length > MAX_FETCH_HEADERS) {
      throw invalid(`fetchJson.headers exceeds the maximum of ${MAX_FETCH_HEADERS} headers`);
    }
    for (const [k, v] of entries) {
      const name = k.trim();
      const lower = name.toLowerCase();
      if (!name || name.length > MAX_FETCH_HEADER_CHARS || /[\r\n\0:]/.test(name)) {
        throw invalid(`fetchJson.headers has invalid header name ${JSON.stringify(k)}`);
      }
      if (FORBIDDEN_FETCH_HEADERS.has(lower) || lower.startsWith('proxy-') || lower.startsWith('sec-')) {
        throw invalid(`fetchJson.headers does not allow setting '${name}'`);
      }
      if (typeof v !== 'string' || v.length > MAX_FETCH_HEADER_CHARS || /[\r\n\0]/.test(v)) {
        throw invalid(`fetchJson.headers.${name} must be a string without control characters (max ${MAX_FETCH_HEADER_CHARS} chars)`);
      }
      headers[name] = v;
    }
  }
  const effectiveEvalCap = evalTimeoutMs !== undefined
    ? Math.max(MIN_FETCH_TIMEOUT_MS, Math.min(MAX_FETCH_TIMEOUT_MS, evalTimeoutMs - 500))
    : MAX_FETCH_TIMEOUT_MS;
  const defaultFetchTimeout = Math.min(DEFAULT_FETCH_TIMEOUT_MS, effectiveEvalCap);
  const timeoutMs = optionalInt('fetchJson.timeoutMs', raw.timeoutMs, MIN_FETCH_TIMEOUT_MS, MAX_FETCH_TIMEOUT_MS)
    ?? defaultFetchTimeout;
  const rawReadCapBytes = Math.min(MAX_RAW_FETCH_CAP_BYTES, Math.max(maxBytes * 4, 256 * 1024));
  return {
    url,
    method: 'GET',
    headers,
    timeoutMs: Math.min(timeoutMs, effectiveEvalCap),
    rawReadCapBytes,
  };
}

export function parseExtractParams(raw: Record<string, unknown> | undefined): NormalizedExtractParams {
  const params = raw ?? {};
  if (params.tabId !== undefined && (typeof params.tabId !== 'string' || !params.tabId.trim())) {
    throw invalid('tabId must be a non-empty string when provided');
  }
  if (params.paneId !== undefined && params.paneId !== 'desktop' && params.paneId !== 'mobile') {
    throw invalid("paneId must be 'desktop' or 'mobile'");
  }
  if (params.strict !== undefined && typeof params.strict !== 'boolean') {
    throw invalid('strict must be a boolean');
  }
  const maxBytes = optionalInt('maxBytes', params.maxBytes, EXTRACT_MIN_MAX_BYTES, EXTRACT_MAX_ALLOWED_BYTES)
    ?? EXTRACT_DEFAULT_MAX_BYTES;
  let timeoutMs: number | undefined;
  if (params.timeoutMs !== undefined) {
    if (typeof params.timeoutMs !== 'number' || !Number.isFinite(params.timeoutMs) || params.timeoutMs <= 0) {
      throw invalid(`timeoutMs must be a positive finite number (max ${BROWSER_EVAL_MAX_TIMEOUT_MS})`);
    }
    timeoutMs = Math.round(params.timeoutMs);
  }

  const fields = params.fields !== undefined ? parseFieldMap('fields', params.fields) : undefined;
  const list = params.list !== undefined ? parseListSpec(params.list) : undefined;
  const table = params.table !== undefined ? parseTableSpec(params.table) : undefined;
  const fetchJson = params.fetchJson !== undefined ? parseFetchJsonSpec(params.fetchJson, maxBytes, timeoutMs) : undefined;

  if (!fields && !list && !table && !fetchJson) {
    throw invalid('provide at least one of fields, list, table, or fetchJson');
  }

  return {
    ...(typeof params.tabId === 'string' ? { tabId: params.tabId.trim() } : {}),
    ...(params.paneId ? { paneId: params.paneId } : {}),
    ...(fields ? { fields } : {}),
    ...(list ? { list } : {}),
    ...(table ? { table } : {}),
    ...(fetchJson ? { fetchJson } : {}),
    strict: params.strict === true,
    maxBytes,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    maxValueChars: Math.min(maxBytes, MAX_PER_VALUE_CHARS_CAP),
  };
}

/**
 * Serializes a validated extraction spec safely for inline embedding into the page-context IIFE.
 * Escapes U+2028/U+2029 so every JS engine parses it cleanly as a literal.
 */
function serializeSpecLiteral(spec: unknown): string {
  return JSON.stringify(spec).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/**
 * Builds the read-only in-page extraction script for a validated spec.
 * Pure JS (no Node imports, no caller code execution) so it runs identically in Electron
 * WebContents and in Node VM / stub-DOM tests.
 */
export function buildExtractScript(spec: NormalizedExtractParams): string {
  const payload = {
    fields: spec.fields ?? null,
    list: spec.list ?? null,
    table: spec.table ?? null,
    fetchJson: spec.fetchJson ?? null,
    maxValueChars: spec.maxValueChars,
  };
  return `(async (spec) => {
  const truncatedReasons = [];
  const markTruncated = (reason) => {
    if (!truncatedReasons.includes(reason)) truncatedReasons.push(reason);
  };
  const missingSelectors = [];
  const requiredMissingSelectors = [];
  const pageUrl = (typeof window !== 'undefined' && window.location && typeof window.location.href === 'string')
    ? window.location.href
    : '';
  const clipStr = (str) => {
    if (typeof str !== 'string') return str;
    if (str.length > spec.maxValueChars) {
      markTruncated('value-length');
      return str.slice(0, spec.maxValueChars);
    }
    return str;
  };
  const safeQueryOne = (root, selector, target) => {
    try {
      return { ok: true, el: root.querySelector(selector) };
    } catch (err) {
      return {
        ok: false,
        fatalError: {
          code: 'INVALID_SELECTOR',
          message: 'Invalid CSS selector ' + JSON.stringify(selector) + ' for ' + target + ': ' + (err && err.message ? err.message : String(err)),
          details: { target, selector },
        },
      };
    }
  };
  const safeQueryAll = (root, selector, target) => {
    try {
      return { ok: true, els: Array.from(root.querySelectorAll(selector)) };
    } catch (err) {
      return {
        ok: false,
        fatalError: {
          code: 'INVALID_SELECTOR',
          message: 'Invalid CSS selector ' + JSON.stringify(selector) + ' for ' + target + ': ' + (err && err.message ? err.message : String(err)),
          details: { target, selector },
        },
      };
    }
  };
  const readAttr = (el, attr) => {
    if (!el) return null;
    if (attr === 'text') {
      const raw = (typeof el.innerText === 'string' && el.innerText.length > 0)
        ? el.innerText
        : (typeof el.textContent === 'string' ? el.textContent : '');
      return clipStr(String(raw).trim());
    }
    if (attr === 'html') {
      return clipStr(typeof el.innerHTML === 'string' ? el.innerHTML : '');
    }
    if (attr === 'value') {
      if ('value' in el && el.value !== undefined && el.value !== null) {
        return clipStr(String(el.value));
      }
      const attrVal = typeof el.getAttribute === 'function' ? el.getAttribute('value') : null;
      return attrVal === null || attrVal === undefined ? null : clipStr(String(attrVal));
    }
    if (attr === 'href' || attr === 'src') {
      const rawAttr = typeof el.getAttribute === 'function' ? el.getAttribute(attr) : null;
      if (rawAttr === null || rawAttr === undefined) {
        return null;
      }
      const resolved = typeof el[attr] === 'string' && el[attr].length > 0 ? el[attr] : rawAttr;
      return clipStr(String(resolved));
    }
    const got = typeof el.getAttribute === 'function' ? el.getAttribute(attr) : null;
    return got === null || got === undefined ? null : clipStr(String(got));
  };
  const safeSet = (obj, key, value) => {
    Object.defineProperty(obj, key, { value, enumerable: true, configurable: true, writable: true });
  };
  const out = { url: pageUrl };

  if (spec.fields) {
    const fieldOut = {};
    const names = Object.keys(spec.fields);
    let matchedCount = 0;
    for (const name of names) {
      const def = spec.fields[name];
      const target = 'fields.' + name;
      let scope = document;
      if (def.within) {
        const sc = safeQueryOne(document, def.within, target + '.within');
        if (!sc.ok) return { url: pageUrl, fatalError: sc.fatalError };
        if (!sc.el) {
          const entry = { target, selector: def.selector, within: def.within, reason: 'SELECTOR_NOT_FOUND' };
          missingSelectors.push(entry);
          if (def.required) requiredMissingSelectors.push(entry);
          safeSet(fieldOut, name, def.all ? [] : null);
          continue;
        }
        scope = sc.el;
      }
      if (def.all) {
        const res = safeQueryAll(scope, def.selector, target);
        if (!res.ok) return { url: pageUrl, fatalError: res.fatalError };
        if (res.els.length === 0) {
          const entry = { target, selector: def.selector, ...(def.within ? { within: def.within } : {}), reason: 'SELECTOR_NOT_FOUND' };
          missingSelectors.push(entry);
          if (def.required) requiredMissingSelectors.push(entry);
          safeSet(fieldOut, name, []);
          continue;
        }
        matchedCount += 1;
        let els = res.els;
        if (els.length > def.maxItems) {
          markTruncated('field-all-limit');
          els = els.slice(0, def.maxItems);
        }
        safeSet(fieldOut, name, els.map((el) => readAttr(el, def.attr)));
      } else {
        const res = safeQueryOne(scope, def.selector, target);
        if (!res.ok) return { url: pageUrl, fatalError: res.fatalError };
        if (!res.el) {
          const entry = { target, selector: def.selector, ...(def.within ? { within: def.within } : {}), reason: 'SELECTOR_NOT_FOUND' };
          missingSelectors.push(entry);
          if (def.required) requiredMissingSelectors.push(entry);
          safeSet(fieldOut, name, null);
          continue;
        }
        matchedCount += 1;
        safeSet(fieldOut, name, readAttr(res.el, def.attr));
      }
    }
    out.fields = fieldOut;
    out.fieldsMatchedCount = matchedCount;
    out.fieldsTotalCount = names.length;
  }

  if (spec.list) {
    let scope = document;
    if (spec.list.within) {
      const sc = safeQueryOne(document, spec.list.within, 'list.within');
      if (!sc.ok) return { url: pageUrl, fatalError: sc.fatalError };
      if (!sc.el) {
        return {
          url: pageUrl,
          fatalError: {
            code: 'SELECTOR_NOT_FOUND',
            message: 'list.within selector ' + JSON.stringify(spec.list.within) + ' matched 0 elements',
            details: { target: 'list.within', selector: spec.list.within },
          },
        };
      }
      scope = sc.el;
    }
    const found = safeQueryAll(scope, spec.list.itemSelector, 'list.itemSelector');
    if (!found.ok) return { url: pageUrl, fatalError: found.fatalError };
    if (found.els.length === 0) {
      return {
        url: pageUrl,
        fatalError: {
          code: 'SELECTOR_NOT_FOUND',
          message: 'list.itemSelector ' + JSON.stringify(spec.list.itemSelector) + ' matched 0 elements',
          details: { target: 'list.itemSelector', selector: spec.list.itemSelector, ...(spec.list.within ? { within: spec.list.within } : {}) },
        },
      };
    }
    const totalCount = found.els.length;
    let slice = found.els;
    let listTruncated = false;
    if (slice.length > spec.list.limit) {
      slice = slice.slice(0, spec.list.limit);
      listTruncated = true;
      markTruncated('list-limit');
    }
    const fieldNames = Object.keys(spec.list.fields);
    const hitCounts = {};
    for (const fn of fieldNames) hitCounts[fn] = 0;
    const items = [];
    for (const itemEl of slice) {
      const row = {};
      for (const fn of fieldNames) {
        const def = spec.list.fields[fn];
        const target = 'list.fields.' + fn;
        let fieldScope = itemEl;
        if (def.within) {
          const sc = safeQueryOne(itemEl, def.within, target + '.within');
          if (!sc.ok) return { url: pageUrl, fatalError: sc.fatalError };
          if (!sc.el) {
            safeSet(row, fn, def.all ? [] : null);
            continue;
          }
          fieldScope = sc.el;
        }
        if (def.all) {
          const res = safeQueryAll(fieldScope, def.selector, target);
          if (!res.ok) return { url: pageUrl, fatalError: res.fatalError };
          if (res.els.length > 0) hitCounts[fn] += 1;
          let els = res.els;
          if (els.length > def.maxItems) {
            markTruncated('field-all-limit');
            els = els.slice(0, def.maxItems);
          }
          safeSet(row, fn, els.map((el) => readAttr(el, def.attr)));
        } else {
          const res = safeQueryOne(fieldScope, def.selector, target);
          if (!res.ok) return { url: pageUrl, fatalError: res.fatalError };
          if (!res.el) {
            safeSet(row, fn, null);
          } else {
            hitCounts[fn] += 1;
            safeSet(row, fn, readAttr(res.el, def.attr));
          }
        }
      }
      items.push(row);
    }
    for (const fn of fieldNames) {
      if (hitCounts[fn] === 0) {
        const def = spec.list.fields[fn];
        const entry = { target: 'list.fields.' + fn, selector: def.selector, ...(def.within ? { within: def.within } : {}), reason: 'SELECTOR_NOT_FOUND' };
        missingSelectors.push(entry);
        if (def.required) requiredMissingSelectors.push(entry);
      }
    }
    out.list = {
      itemSelector: spec.list.itemSelector,
      ...(spec.list.within ? { within: spec.list.within } : {}),
      totalCount,
      count: items.length,
      items,
      ...(listTruncated ? { truncated: true } : {}),
    };
  }

  if (spec.table) {
    let scope = document;
    if (spec.table.within) {
      const sc = safeQueryOne(document, spec.table.within, 'table.within');
      if (!sc.ok) return { url: pageUrl, fatalError: sc.fatalError };
      if (!sc.el) {
        return {
          url: pageUrl,
          fatalError: {
            code: 'SELECTOR_NOT_FOUND',
            message: 'table.within selector ' + JSON.stringify(spec.table.within) + ' matched 0 elements',
            details: { target: 'table.within', selector: spec.table.within },
          },
        };
      }
      scope = sc.el;
    }
    const found = safeQueryOne(scope, spec.table.selector, 'table');
    if (!found.ok) return { url: pageUrl, fatalError: found.fatalError };
    if (!found.el) {
      return {
        url: pageUrl,
        fatalError: {
          code: 'SELECTOR_NOT_FOUND',
          message: 'table selector ' + JSON.stringify(spec.table.selector) + ' matched 0 elements',
          details: { target: 'table', selector: spec.table.selector, ...(spec.table.within ? { within: spec.table.within } : {}) },
        },
      };
    }
    const tableEl = found.el;
    const cellText = (cell) => readAttr(cell, 'text') ?? '';
    const theadRows = Array.from(tableEl.querySelectorAll('thead tr'));
    const allRows = Array.from(tableEl.querySelectorAll('tr'));
    let headerRow = null;
    if (theadRows.length > 0) {
      headerRow = theadRows[theadRows.length - 1];
    } else if (allRows.length > 0) {
      const firstThRow = allRows.find((tr) => tr.querySelectorAll('th').length > 0);
      headerRow = firstThRow || allRows[0];
    }
    const rawHeaderCells = headerRow ? Array.from(headerRow.querySelectorAll('th, td')) : [];
    const seenHeaders = {};
    const headers = rawHeaderCells.map((cell, idx) => {
      let base = cellText(cell) || ('col_' + (idx + 1));
      if (base === '__proto__' || base === 'constructor' || base === 'prototype') {
        base = 'col_' + base;
      }
      const prev = seenHeaders[base] || 0;
      seenHeaders[base] = prev + 1;
      return prev === 0 ? base : (base + '_' + (prev + 1));
    });
    const tbodyRows = Array.from(tableEl.querySelectorAll('tbody tr'));
    const candidateRows = tbodyRows.length > 0
      ? tbodyRows.filter((tr) => tr !== headerRow)
      : allRows.filter((tr) => tr !== headerRow && !theadRows.includes(tr));
    const parsedRows = [];
    for (const tr of candidateRows) {
      const cells = Array.from(tr.querySelectorAll('td, th'));
      if (cells.length === 0) continue;
      const rowObj = {};
      for (let i = 0; i < cells.length; i++) {
        let key = headers[i] || ('col_' + (i + 1));
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') key = 'col_' + key;
        safeSet(rowObj, key, cellText(cells[i]));
      }
      parsedRows.push(rowObj);
    }
    const totalRows = parsedRows.length;
    let tableTruncated = false;
    let rows = parsedRows;
    if (rows.length > spec.table.limit) {
      rows = rows.slice(0, spec.table.limit);
      tableTruncated = true;
      markTruncated('table-limit');
    }
    out.table = {
      selector: spec.table.selector,
      ...(spec.table.within ? { within: spec.table.within } : {}),
      headers,
      totalRows,
      rowCount: rows.length,
      rows,
      ...(tableTruncated ? { truncated: true } : {}),
    };
  }

  if (spec.fetchJson) {
    const fj = spec.fetchJson;
    const pageOrigin = (typeof window !== 'undefined' && window.location && typeof window.location.origin === 'string')
      ? window.location.origin
      : '';
    let resolvedUrl;
    try {
      resolvedUrl = new URL(fj.url, pageUrl || undefined);
    } catch (err) {
      return {
        url: pageUrl,
        fatalError: {
          code: 'INVALID_ARGUMENT',
          message: 'fetchJson.url could not be resolved against page URL: ' + (err && err.message ? err.message : String(err)),
          details: { url: fj.url },
        },
      };
    }
    if ((resolvedUrl.protocol !== 'http:' && resolvedUrl.protocol !== 'https:') || !pageOrigin || resolvedUrl.origin !== pageOrigin) {
      return {
        url: pageUrl,
        fatalError: {
          code: 'CROSS_ORIGIN_REFUSED',
          message: 'fetchJson refused cross-origin URL ' + resolvedUrl.origin + ' (page origin is ' + (pageOrigin || 'unknown') + ')',
          details: { targetOrigin: resolvedUrl.origin, pageOrigin, url: resolvedUrl.href },
        },
      };
    }
    const headers = Object.assign({ Accept: 'application/json' }, fj.headers || {});
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => { try { controller.abort(); } catch {} }, fj.timeoutMs) : null;
    try {
      const res = await fetch(resolvedUrl.href, {
        method: 'GET',
        credentials: 'same-origin',
        redirect: 'follow',
        headers,
        ...(controller ? { signal: controller.signal } : {}),
      });
      const finalHref = typeof res.url === 'string' && res.url ? res.url : resolvedUrl.href;
      try {
        const finalParsed = new URL(finalHref, pageUrl || undefined);
        if (finalParsed.origin !== pageOrigin) {
          if (res.body && typeof res.body.cancel === 'function') { try { await res.body.cancel(); } catch {} }
          return {
            url: pageUrl,
            fatalError: {
              code: 'CROSS_ORIGIN_REFUSED',
              message: 'fetchJson redirect left page origin (' + finalParsed.origin + ' !== ' + pageOrigin + ')',
              details: { targetOrigin: finalParsed.origin, pageOrigin, url: finalParsed.href },
            },
          };
        }
      } catch {}
      const contentType = res.headers && typeof res.headers.get === 'function'
        ? (res.headers.get('content-type') || undefined)
        : undefined;
      let text = '';
      let byteLength = 0;
      let streamTruncated = false;
      if (res.body && typeof res.body.getReader === 'function' && typeof TextDecoder === 'function') {
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        while (true) {
          const step = await reader.read();
          if (step.done) break;
          const chunk = step.value;
          const chunkLen = chunk ? (chunk.byteLength || chunk.length || 0) : 0;
          if (byteLength + chunkLen > fj.rawReadCapBytes) {
            const allow = Math.max(0, fj.rawReadCapBytes - byteLength);
            if (allow > 0 && chunk && typeof chunk.subarray === 'function') {
              text += decoder.decode(chunk.subarray(0, allow), { stream: false });
            }
            byteLength += chunkLen;
            streamTruncated = true;
            try { await reader.cancel(); } catch {}
            break;
          }
          byteLength += chunkLen;
          text += decoder.decode(chunk, { stream: true });
        }
        if (!streamTruncated) text += decoder.decode();
      } else {
        const fullText = await res.text();
        byteLength = typeof TextEncoder === 'function'
          ? new TextEncoder().encode(fullText).length
          : fullText.length;
        if (byteLength > fj.rawReadCapBytes) {
          streamTruncated = true;
          text = fullText.slice(0, fj.rawReadCapBytes);
        } else {
          text = fullText;
        }
      }
      if (streamTruncated) {
        markTruncated('fetch-stream-cap');
        out.fetchJson = {
          ok: false,
          url: finalHref,
          status: res.status,
          ...(res.statusText ? { statusText: res.statusText } : {}),
          ...(contentType ? { contentType } : {}),
          byteLength,
          truncated: true,
          preview: text.slice(0, 512),
          error: 'Response exceeded raw read cap (' + fj.rawReadCapBytes + ' bytes) before JSON completed',
        };
      } else {
        let parsed;
        let parseOk = true;
        try {
          parsed = JSON.parse(text);
        } catch {
          parseOk = false;
        }
        if (!parseOk) {
          out.fetchJson = {
            ok: false,
            url: finalHref,
            status: res.status,
            ...(res.statusText ? { statusText: res.statusText } : {}),
            ...(contentType ? { contentType } : {}),
            byteLength,
            error: 'Response is not valid JSON',
            preview: text.slice(0, 300),
          };
        } else if (!res.ok) {
          out.fetchJson = {
            ok: false,
            url: finalHref,
            status: res.status,
            ...(res.statusText ? { statusText: res.statusText } : {}),
            ...(contentType ? { contentType } : {}),
            byteLength,
            data: parsed,
            error: 'HTTP ' + res.status + (res.statusText ? ' ' + res.statusText : ''),
          };
        } else {
          out.fetchJson = {
            ok: true,
            url: finalHref,
            status: res.status,
            ...(contentType ? { contentType } : {}),
            byteLength,
            data: parsed,
          };
        }
      }
    } catch (err) {
      const aborted = Boolean(controller && controller.signal && controller.signal.aborted);
      out.fetchJson = {
        ok: false,
        url: resolvedUrl.href,
        status: 0,
        byteLength: 0,
        error: aborted
          ? ('fetchJson timed out after ' + fj.timeoutMs + 'ms')
          : (err && err.message ? err.message : String(err)),
      };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  if (missingSelectors.length > 0) out.missingSelectors = missingSelectors;
  if (requiredMissingSelectors.length > 0) out.requiredMissingSelectors = requiredMissingSelectors;
  if (truncatedReasons.length > 0) out.truncatedReasons = truncatedReasons;
  return out;
})(${serializeSpecLiteral(payload)})`;
}

function utf8ByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

interface PruneLimits {
  maxStringChars: number;
  maxArrayItems: number;
  maxObjectKeys: number;
  maxDepth: number;
}

function pruneJsonValue(value: unknown, limits: PruneLimits, depth = 0): { value: unknown; changed: boolean } {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return { value, changed: false };
  }
  if (typeof value === 'string') {
    if (value.length > limits.maxStringChars) {
      return { value: value.slice(0, limits.maxStringChars), changed: true };
    }
    return { value, changed: false };
  }
  if (depth >= limits.maxDepth) {
    return {
      value: Array.isArray(value) ? `[Array(${value.length}) truncated]` : '[Object truncated]',
      changed: true,
    };
  }
  if (Array.isArray(value)) {
    const sliceLen = Math.min(value.length, limits.maxArrayItems);
    let changed = sliceLen < value.length;
    const next: unknown[] = [];
    for (let i = 0; i < sliceLen; i++) {
      const child = pruneJsonValue(value[i], limits, depth + 1);
      if (child.changed) changed = true;
      next.push(child.value);
    }
    return { value: next, changed };
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const keepLen = Math.min(entries.length, limits.maxObjectKeys);
    let changed = keepLen < entries.length;
    const next: Record<string, unknown> = {};
    for (let i = 0; i < keepLen; i++) {
      const entry = entries[i];
      if (!entry) continue;
      const [k, v] = entry;
      const child = pruneJsonValue(v, limits, depth + 1);
      if (child.changed) changed = true;
      Object.defineProperty(next, k, { value: child.value, enumerable: true, configurable: true, writable: true });
    }
    return { value: next, changed };
  }
  return { value: String(value), changed: true };
}

/**
 * Binary-searches the largest prefix of `items` for which `apply(prefix)` keeps `envelope`
 * within `maxBytes`. Guarantees O(log N) serializations instead of linear popping.
 */
function fitPrefixToBudget<T>(
  items: T[],
  apply: (slice: T[]) => void,
  envelope: Record<string, unknown>,
  maxBytes: number,
): T[] {
  let lo = 0;
  let hi = items.length;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    apply(items.slice(0, mid));
    if (utf8ByteLength(envelope) <= maxBytes) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const kept = items.slice(0, best);
  apply(kept);
  return kept;
}

const PRUNE_STAGES: readonly PruneLimits[] = [
  { maxStringChars: 4096, maxArrayItems: 200, maxObjectKeys: 200, maxDepth: 8 },
  { maxStringChars: 1024, maxArrayItems: 100, maxObjectKeys: 100, maxDepth: 6 },
  { maxStringChars: 256, maxArrayItems: 40, maxObjectKeys: 50, maxDepth: 5 },
  { maxStringChars: 128, maxArrayItems: 15, maxObjectKeys: 25, maxDepth: 4 },
  { maxStringChars: 64, maxArrayItems: 5, maxObjectKeys: 12, maxDepth: 3 },
  { maxStringChars: 32, maxArrayItems: 2, maxObjectKeys: 6, maxDepth: 2 },
];

/**
 * Enforces the UTF-8 byte ceiling on the serialized `ExtractResult` while keeping the JSON
 * structure valid. Updates `truncated`, `truncatedReasons`, and `byteLength` in place.
 */
export function truncateExtractResult(result: ExtractResult, maxBytes: number): ExtractResult {
  const reasons = new Set<string>(result.truncatedReasons ?? []);
  const stamp = (): number => {
    result.truncated = reasons.size > 0;
    if (reasons.size > 0) {
      result.truncatedReasons = [...reasons];
    } else {
      delete result.truncatedReasons;
    }
    result.maxBytes = maxBytes;
    result.byteLength = 0;
    let size = utf8ByteLength(result);
    for (let i = 0; i < 3 && result.byteLength !== size; i++) {
      result.byteLength = size;
      size = utf8ByteLength(result);
    }
    return size;
  };

  if (stamp() <= maxBytes) return result;

  reasons.add('max-bytes');
  result.truncated = true;
  result.truncatedReasons = [...reasons];
  // Reserve headroom for the byteLength digits and reason strings when sizing.
  const effectiveBudget = Math.max(256, maxBytes - 32);

  // 1. Preserve whole rows/items where possible using binary search on top-level collections.
  if (result.fetchJson && Array.isArray(result.fetchJson.data) && utf8ByteLength(result) > effectiveBudget) {
    const orig = result.fetchJson.data;
    const fj = result.fetchJson;
    fj.originalLength = orig.length;
    fj.truncated = true;
    const kept = fitPrefixToBudget(
      orig,
      (slice) => {
        fj.data = slice;
        fj.returnedLength = slice.length;
      },
      result as unknown as Record<string, unknown>,
      effectiveBudget,
    );
    fj.data = kept;
    fj.returnedLength = kept.length;
  }

  if (result.list && result.list.items.length > 0 && utf8ByteLength(result) > effectiveBudget) {
    const orig = result.list.items;
    const list = result.list;
    list.truncated = true;
    const kept = fitPrefixToBudget(
      orig,
      (slice) => {
        list.items = slice;
        list.count = slice.length;
      },
      result as unknown as Record<string, unknown>,
      effectiveBudget,
    );
    list.items = kept;
    list.count = kept.length;
  }

  if (result.table && result.table.rows.length > 0 && utf8ByteLength(result) > effectiveBudget) {
    const orig = result.table.rows;
    const table = result.table;
    table.truncated = true;
    const kept = fitPrefixToBudget(
      orig,
      (slice) => {
        table.rows = slice;
        table.rowCount = slice.length;
      },
      result as unknown as Record<string, unknown>,
      effectiveBudget,
    );
    table.rows = kept;
    table.rowCount = kept.length;
  }

  // 2. If still over budget (large nested fetchJson object or very long field strings), prune progressively.
  for (const stage of PRUNE_STAGES) {
    if (utf8ByteLength(result) <= effectiveBudget) break;
    if (result.fetchJson && result.fetchJson.data !== undefined) {
      const pruned = pruneJsonValue(result.fetchJson.data, stage);
      if (pruned.changed) {
        result.fetchJson.data = pruned.value;
        result.fetchJson.truncated = true;
      }
    }
    if (utf8ByteLength(result) <= effectiveBudget) break;
    if (result.fields) {
      const pruned = pruneJsonValue(result.fields, stage);
      if (pruned.changed) {
        result.fields = pruned.value as Record<string, string | null | Array<string | null>>;
      }
    }
    if (utf8ByteLength(result) <= effectiveBudget) break;
    if (result.list && result.list.items.length > 0) {
      const pruned = pruneJsonValue(result.list.items, stage);
      if (pruned.changed) {
        result.list.items = pruned.value as Array<Record<string, string | null | Array<string | null>>>;
        result.list.count = result.list.items.length;
        result.list.truncated = true;
      }
    }
    if (utf8ByteLength(result) <= effectiveBudget) break;
    if (result.table && result.table.rows.length > 0) {
      const pruned = pruneJsonValue(result.table.rows, stage);
      if (pruned.changed) {
        result.table.rows = pruned.value as Array<Record<string, string>>;
        result.table.rowCount = result.table.rows.length;
        result.table.truncated = true;
      }
    }
  }

  // 3. Final fallback if even aggressive pruning still exceeds maxBytes (e.g. huge flat keys at small maxBytes).
  if (utf8ByteLength(result) > maxBytes) {
    if (result.fetchJson && result.fetchJson.data !== undefined) {
      result.fetchJson.data = '[Truncated to fit maxBytes]';
      result.fetchJson.truncated = true;
    }
    if (utf8ByteLength(result) > maxBytes && result.list) {
      result.list.items = [];
      result.list.count = 0;
      result.list.truncated = true;
    }
    if (utf8ByteLength(result) > maxBytes && result.table) {
      result.table.rows = [];
      result.table.rowCount = 0;
      result.table.truncated = true;
    }
    if (utf8ByteLength(result) > maxBytes && result.fields) {
      for (const k of Object.keys(result.fields)) {
        const val = result.fields[k];
        if (typeof val === 'string' && val.length > 32) result.fields[k] = val.slice(0, 32);
        else if (Array.isArray(val) && val.length > 1) result.fields[k] = val.slice(0, 1);
      }
    }
    if (utf8ByteLength(result) > maxBytes && result.missingSelectors && result.missingSelectors.length > 0) {
      result.missingSelectors = fitPrefixToBudget(
        result.missingSelectors,
        (slice) => {
          result.missingSelectors = slice;
        },
        result as unknown as Record<string, unknown>,
        effectiveBudget,
      );
      if (result.missingSelectors.length === 0) {
        delete result.missingSelectors;
      }
    }
  }

  stamp();
  return result;
}

export function finalizeExtractResponse(
  checked: CheckedEvalResult,
  spec: NormalizedExtractParams,
): ExtractResult {
  if (!isPlainObject(checked.value)) {
    throw new CapabilityError('EXECUTION_ERROR', `${CAPABILITY_NAME}: page extractor returned a non-object result`);
  }
  const raw = checked.value as RawPageExtractResponse;
  if (raw.fatalError) {
    const code = raw.fatalError.code === 'CROSS_ORIGIN_REFUSED'
      ? 'POLICY_DENIED'
      : raw.fatalError.code;
    throw new CapabilityError(
      code,
      `${CAPABILITY_NAME}: ${raw.fatalError.message}`,
      { ...(raw.fatalError.details ?? {}), ...(raw.fatalError.code === 'CROSS_ORIGIN_REFUSED' ? { reason: 'CROSS_ORIGIN_REFUSED' } : {}) },
    );
  }

  const missingSelectors = Array.isArray(raw.missingSelectors) ? raw.missingSelectors : [];
  const requiredMissing = Array.isArray(raw.requiredMissingSelectors) ? raw.requiredMissingSelectors : [];

  const firstRequiredMissing = requiredMissing[0];
  if (firstRequiredMissing) {
    throw new CapabilityError(
      'SELECTOR_NOT_FOUND',
      `${CAPABILITY_NAME}: required selector ${JSON.stringify(firstRequiredMissing.selector)} for '${firstRequiredMissing.target}' matched 0 elements`,
      { missingSelectors: requiredMissing },
    );
  }
  if (spec.strict && missingSelectors.length > 0) {
    const names = missingSelectors.map((m) => `${m.target} (${m.selector})`).join(', ');
    throw new CapabilityError(
      'SELECTOR_NOT_FOUND',
      `${CAPABILITY_NAME}: strict mode failed because ${missingSelectors.length} selector(s) matched 0 elements: ${names}`,
      { missingSelectors },
    );
  }
  // If `fields` was requested and NOT A SINGLE field matched, fail loudly rather than returning an all-null map.
  if (
    spec.fields
    && typeof raw.fieldsTotalCount === 'number'
    && raw.fieldsTotalCount > 0
    && raw.fieldsMatchedCount === 0
  ) {
    const names = missingSelectors.map((m) => `${m.target} (${m.selector})`).join(', ');
    throw new CapabilityError(
      'SELECTOR_NOT_FOUND',
      `${CAPABILITY_NAME}: all ${raw.fieldsTotalCount} field selector(s) matched 0 elements: ${names}`,
      { missingSelectors },
    );
  }

  const reasons = new Set<string>(Array.isArray(raw.truncatedReasons) ? raw.truncatedReasons : []);
  if (checked.truncated) {
    for (const r of checked.truncatedReasons) reasons.add(r);
  }

  const result: ExtractResult = {
    ok: true,
    url: typeof raw.url === 'string' ? raw.url : '',
    ...(raw.fields !== undefined ? { fields: raw.fields } : {}),
    ...(raw.list !== undefined ? { list: raw.list } : {}),
    ...(raw.table !== undefined ? { table: raw.table } : {}),
    ...(raw.fetchJson !== undefined ? { fetchJson: raw.fetchJson } : {}),
    ...(missingSelectors.length > 0 ? { missingSelectors } : {}),
    byteLength: 0,
    maxBytes: spec.maxBytes,
    truncated: reasons.size > 0,
    ...(reasons.size > 0 ? { truncatedReasons: [...reasons] } : {}),
    ...(checked.surface ? { surface: checked.surface } : {}),
    ...(checked.clampedTimeout
      ? {
          clamped: true as const,
          requestedTimeoutMs: checked.clampedTimeout.requestedTimeoutMs,
          timeoutMs: checked.clampedTimeout.appliedTimeoutMs,
          message: `timeoutMs ${checked.clampedTimeout.requestedTimeoutMs} exceeds this capability's ${checked.clampedTimeout.appliedTimeoutMs}ms ceiling and was clamped`,
        }
      : {}),
  };

  return truncateExtractResult(result, spec.maxBytes);
}

export const EXTRACT_ANY_OF_FORMS = [
  { required: ['fields'] },
  { required: ['list'] },
  { required: ['table'] },
  { required: ['fetchJson'] },
];

export function registerExtractCapabilities(
  catalogue: CapabilityCatalogue,
  browser: BrowserControlPort,
): void {
  catalogue.register({
    name: CAPABILITY_NAME,
    description:
      'Read-only structured DOM and same-origin GET JSON extraction without writing JS. Accepts declarative fields ({selector, attr?, all?, within?, required?}), repeating list ({itemSelector, fields, within?, limit?}), HTML table (selector or {selector, within?, limit?}), and/or same-origin fetchJson ({url, headers?, timeoutMs?}). Bounds output to maxBytes with truncation reporting and throws SELECTOR_NOT_FOUND when targets match 0 elements.',
    risk: 'read',
    requiresBrowserTarget: true,
    policy: browserCaps.makeBrowserPolicy({
      effect: 'read',
      risk: 'read',
      requiresBrowserTarget: true,
      lane: 'short-passive',
      timeoutMs: BROWSER_EVAL_INVOCATION_BUDGET_MS,
    }),
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        paneId: { type: 'string', enum: ['desktop', 'mobile'] },
        fields: {
          type: 'object',
          description: 'Map name -> selector string or {selector, attr? (text|html|value|href|src|<attr>), all?, within?, required?}',
        },
        list: {
          type: 'object',
          description: 'Repeating items: {itemSelector, fields, within?, limit?}',
        },
        table: {
          type: ['string', 'object'],
          description: 'Table selector or {selector, within?, limit?} -> header-keyed row objects',
        },
        fetchJson: {
          type: 'object',
          description: 'Same-origin GET JSON fetch in page context: {url, headers?, timeoutMs?}',
        },
        strict: {
          type: 'boolean',
          description: 'Fail with SELECTOR_NOT_FOUND if any declared field matches 0 elements',
        },
        maxBytes: {
          type: 'number',
          description: `Max UTF-8 result bytes (${EXTRACT_MIN_MAX_BYTES}-${EXTRACT_MAX_ALLOWED_BYTES}, default ${EXTRACT_DEFAULT_MAX_BYTES})`,
        },
        timeoutMs: {
          type: 'number',
          description: `In-page ms (default 15000, max ${BROWSER_EVAL_MAX_TIMEOUT_MS})`,
        },
      },
      anyOf: EXTRACT_ANY_OF_FORMS,
    },
    execute: async (params: Record<string, unknown>, context: CapabilityRequestContext) => {
      const spec = parseExtractParams(params);
      const script = buildExtractScript(spec);
      const checked = await browser.evalChecked(
        context.browserTarget as BrowserTarget,
        script,
        spec.tabId,
        spec.paneId,
        {
          requireRenderSurface: false,
          ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
        },
      );
      return finalizeExtractResponse(checked, spec);
    },
  });
}
