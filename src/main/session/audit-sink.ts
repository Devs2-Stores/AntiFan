import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { McpAuditEvent } from '../../shared/control-plane-contracts';
import { redactCredentials } from '../diagnostics/redact-credentials';

export const DEFAULT_MCP_AUDIT_RETENTION_DAYS = 30;

const MS_PER_DAY = 86_400_000;
const AUDIT_FILE_NAME_PATTERN = /^mcp-audit-(\d{4})-(\d{2})-(\d{2})\.jsonl$/;
const MAX_PREPARED_DIR_CACHE = 128;
const MAX_TARGET_DEPTH = 4;
const MAX_TARGET_STRING_LEN = 256;

const SENSITIVE_KEY_EXACT = new Set([
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'csrftoken',
  'apikey',
  'secretkey',
  'privatekey',
  'publickey',
  'secret',
  'clientsecret',
  'attachmentsecret',
  'leasetoken',
  'password',
  'passwd',
  'pwd',
  'sig',
  'signature',
  'auth',
  'authorization',
  'authcode',
  'cookie',
  'cookies',
  'session',
  'sessionid',
  'sess',
  'jwt',
  'bearer',
  'credential',
  'credentials',
  'cred',
  'code',
  'oauthcode',
  'nonce',
  'otp',
  'pin',
  'hmac',
  'pairingcode',
  'text',
  'rawtext',
  'inputtext',
  'typedtext',
  'value',
  'content',
  'body',
  'script',
  'expression',
  'header',
  'headers',
  'fromenv',
]);

const SENSITIVE_KEY_SEGMENTS = new Set([
  'token',
  'key',
  'secret',
  'password',
  'passwd',
  'pwd',
  'sig',
  'signature',
  'auth',
  'authorization',
  'cookie',
  'cookies',
  'session',
  'sess',
  'jwt',
  'bearer',
  'credential',
  'credentials',
  'cred',
  'code',
  'nonce',
  'otp',
  'pin',
  'hmac',
  'text',
  'content',
  'body',
  'script',
  'expression',
  'header',
  'headers',
  'fromenv',
]);

const URL_HASH_SENSITIVE_PATTERN =
  /(?:^|[&#?/])(?:access_?token|refresh_?token|id_?token|auth_?token|token|secret|password|passwd|pwd|api_?key|key|sig|signature|auth|authorization|cookie|session|jwt|bearer|credential|code|otp|pin|hmac)=|\bBearer\s+|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/i;

const SENSITIVE_VALUE_PATTERN =
  /^(?:Bearer\s+\S+|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}|(?:shpat|shpss|shpca|ghp|gho|ghu|sk|pk|xox[baprs])_[A-Za-z0-9_-]{6,})/i;

const SAFE_TARGET_STRING_KEYS = new Set([
  'selector',
  'ref',
  'refId',
  'fromRef',
  'toRef',
  'refOrSelector',
  'tabId',
  'anchorTabId',
  'paneId',
  'path',
  'filePath',
  'relativePath',
  'targetPath',
  'saveTo',
  'outputPath',
  'sheetId',
  'spreadsheetId',
  'gid',
  'range',
  'cell',
  'themeId',
  'handle',
  'scope',
  'itemId',
  'page',
  'deviceId',
  'condition',
  'direction',
  'button',
  'preset',
  'mode',
  'reason',
  'artifactId',
  'baselineId',
  'name',
]);

const SAFE_TARGET_URL_KEYS = new Set(['url', 'targetUrl', 'expectUrl', 'href']);

const SAFE_TARGET_PRIMITIVE_KEYS = new Set([
  'row',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'deltaY',
  'done',
  'freeze',
  'bind',
  'all',
  'exerciseCart',
  'allowRemove',
  'autoSeed',
  'durationMs',
  'timeoutMs',
]);

const preparedAuditDirs = new Set<string>();
let auditWriteFailures = 0;

function isSensitiveParamName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  const normalized = trimmed.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  if (normalized.startsWith('x-amz-') || normalized.startsWith('x_amz_')) return true;
  const compact = normalized.replace(/[^a-z0-9]/g, '');
  if (SENSITIVE_KEY_EXACT.has(compact)) return true;
  const parts = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  return parts.some((part) => SENSITIVE_KEY_SEGMENTS.has(part));
}

function isSensitiveParamValue(value: string): boolean {
  return SENSITIVE_VALUE_PATTERN.test(value.trim());
}

function scrubUrlFallback(raw: string): string {
  let working = raw;
  const hashIndex = working.indexOf('#');
  let fragment = '';
  if (hashIndex >= 0) {
    fragment = working.slice(hashIndex);
    working = working.slice(0, hashIndex);
    if (URL_HASH_SENSITIVE_PATTERN.test(fragment)) {
      fragment = '';
    }
  }

  const queryIndex = working.indexOf('?');
  if (queryIndex >= 0) {
    const base = working.slice(0, queryIndex);
    const rawQuery = working.slice(queryIndex + 1);
    const keptPairs: string[] = [];
    for (const pair of rawQuery.split('&')) {
      if (!pair) continue;
      const eqIndex = pair.indexOf('=');
      const rawKey = eqIndex >= 0 ? pair.slice(0, eqIndex) : pair;
      const rawVal = eqIndex >= 0 ? pair.slice(eqIndex + 1) : '';
      let decodedKey = rawKey;
      let decodedVal = rawVal;
      try {
        decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      } catch {}
      try {
        decodedVal = decodeURIComponent(rawVal.replace(/\+/g, ' '));
      } catch {}
      if (isSensitiveParamName(decodedKey) || isSensitiveParamValue(decodedVal)) {
        continue;
      }
      keptPairs.push(pair);
    }
    working = keptPairs.length > 0 ? `${base}?${keptPairs.join('&')}` : base;
  }

  return redactCredentials(`${working}${fragment}`);
}

function stableCanonicalJson(value: unknown, seen: WeakSet<object>): string {
  if (value === null || value === undefined) return 'null';
  const kind = typeof value;
  if (kind === 'boolean' || kind === 'number') {
    return typeof value === 'number' && !Number.isFinite(value) ? 'null' : JSON.stringify(value);
  }
  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'bigint') return JSON.stringify(value.toString());
  if (kind === 'function' || kind === 'symbol') return 'null';
  if (typeof value !== 'object') return 'null';

  const obj = value as object;
  if (seen.has(obj)) return '"[Circular]"';
  seen.add(obj);
  try {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? 'null' : JSON.stringify(value.toISOString());
    }
    if (Array.isArray(value)) {
      const items = value.map((item) => (item === undefined ? 'null' : stableCanonicalJson(item, seen)));
      return `[${items.join(',')}]`;
    }
    const maybeToJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === 'function') {
      try {
        const converted = (maybeToJson as () => unknown).call(value);
        if (converted !== value) {
          return stableCanonicalJson(converted, seen);
        }
      } catch {
        return '"[Unserializable]"';
      }
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    const entries: string[] = [];
    for (const key of keys) {
      const fieldVal = record[key];
      if (typeof fieldVal === 'function' || typeof fieldVal === 'symbol') continue;
      entries.push(`${JSON.stringify(key)}:${stableCanonicalJson(fieldVal, seen)}`);
    }
    return `{${entries.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

function sanitizeSafeString(raw: string): string {
  const scrubbed = redactCredentials(raw);
  return scrubbed.length > MAX_TARGET_STRING_LEN ? `${scrubbed.slice(0, MAX_TARGET_STRING_LEN)}...` : scrubbed;
}

function sanitizeUnknownTargetValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value.trim())) {
      return redactAuditTarget(value.trim());
    }
    return sanitizeSafeString(value);
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (depth >= MAX_TARGET_DEPTH || typeof value !== 'object') return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (const item of value.slice(0, 16)) {
        const sanitized = sanitizeUnknownTargetValue(item, depth + 1, seen);
        if (sanitized !== undefined) items.push(sanitized);
      }
      return items;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (isSensitiveParamName(key)) continue;
      const rawField = (value as Record<string, unknown>)[key];
      if (SAFE_TARGET_URL_KEYS.has(key) && typeof rawField === 'string') {
        const redactedUrl = redactAuditTarget(rawField);
        if (redactedUrl) out[key] = redactedUrl;
        continue;
      }
      const sanitized = sanitizeUnknownTargetValue(rawField, depth + 1, seen);
      if (sanitized !== undefined) out[key] = sanitized;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } finally {
    seen.delete(value);
  }
}

function sanitizeActor(actor: McpAuditEvent['actor'] | undefined): McpAuditEvent['actor'] {
  if (!actor || typeof actor !== 'object') return {};
  const clean: McpAuditEvent['actor'] = {};
  if (typeof actor.clientClass === 'string' && actor.clientClass.trim()) {
    clean.clientClass = sanitizeSafeString(actor.clientClass.trim());
  }
  if (typeof actor.actorId === 'string' && actor.actorId.trim()) {
    clean.actorId = sanitizeSafeString(actor.actorId.trim());
  }
  if (typeof actor.taskId === 'string' && actor.taskId.trim()) {
    clean.taskId = sanitizeSafeString(actor.taskId.trim());
  }
  if (typeof actor.dispatchId === 'string' && actor.dispatchId.trim()) {
    clean.dispatchId = sanitizeSafeString(actor.dispatchId.trim());
  }
  if (typeof actor.role === 'string' && actor.role.trim()) {
    clean.role = sanitizeSafeString(actor.role.trim());
  }
  if (typeof actor.ownerPid === 'number' && Number.isFinite(actor.ownerPid)) {
    clean.ownerPid = actor.ownerPid;
  }
  if (actor.originTerminalSessionId === null) {
    clean.originTerminalSessionId = null;
  } else if (typeof actor.originTerminalSessionId === 'string' && actor.originTerminalSessionId.trim()) {
    clean.originTerminalSessionId = sanitizeSafeString(actor.originTerminalSessionId.trim());
  }
  return clean;
}

function sanitizeIdentity(identity: McpAuditEvent['identity'] | undefined): McpAuditEvent['identity'] {
  if (!identity || typeof identity !== 'object') return {};
  const clean: McpAuditEvent['identity'] = {};
  if (typeof identity.projectId === 'string' && identity.projectId.trim()) {
    clean.projectId = identity.projectId.trim();
  }
  if (typeof identity.workspaceId === 'string' && identity.workspaceId.trim()) {
    clean.workspaceId = identity.workspaceId.trim();
  }
  if (typeof identity.shopId === 'string' && identity.shopId.trim()) {
    clean.shopId = sanitizeSafeString(identity.shopId.trim());
  }
  if (identity.environment === 'dev' || identity.environment === 'staging' || identity.environment === 'production') {
    clean.environment = identity.environment;
  }
  return clean;
}

function sanitizeAction(action: McpAuditEvent['action'] | undefined): McpAuditEvent['action'] {
  if (!action || typeof action !== 'object') return {};
  const clean: McpAuditEvent['action'] = {};
  if (typeof action.capability === 'string' && action.capability.trim()) {
    clean.capability = action.capability.trim();
  }
  if (typeof action.risk === 'string' && action.risk.trim()) {
    clean.risk = action.risk.trim();
  }
  if (typeof action.grant === 'string' && action.grant.trim()) {
    clean.grant = action.grant.trim();
  }
  if (typeof action.tabId === 'string' && action.tabId.trim()) {
    clean.tabId = action.tabId.trim();
  }
  const redactedUrl = typeof action.targetUrl === 'string' ? redactAuditTarget(action.targetUrl) : undefined;
  if (redactedUrl && redactedUrl.trim()) {
    clean.targetUrl = redactedUrl;
  }
  const explicitDomain = typeof action.targetDomain === 'string' && action.targetDomain.trim()
    ? action.targetDomain.trim().toLowerCase()
    : undefined;
  const resolvedDomain = explicitDomain ?? extractAuditDomain(redactedUrl);
  if (resolvedDomain) {
    clean.targetDomain = resolvedDomain;
  }
  if (typeof action.paramDigest === 'string' && action.paramDigest.trim()) {
    clean.paramDigest = action.paramDigest.trim();
  }
  if (action.redactedTarget && typeof action.redactedTarget === 'object') {
    const sanitizedTarget = sanitizeUnknownTargetValue(action.redactedTarget, 0, new WeakSet<object>());
    if (sanitizedTarget && typeof sanitizedTarget === 'object' && !Array.isArray(sanitizedTarget)) {
      clean.redactedTarget = sanitizedTarget as Record<string, unknown>;
    }
  }
  return clean;
}

function normalizeAuditTimestamp(rawTs: string | undefined): { ts: string; utcDate: Date } {
  if (typeof rawTs === 'string' && rawTs.trim().length > 0) {
    const parsed = new Date(rawTs.trim());
    if (!Number.isNaN(parsed.getTime())) {
      return { ts: rawTs.trim(), utcDate: parsed };
    }
  }
  const now = new Date();
  return { ts: now.toISOString(), utcDate: now };
}

function ensureAuditDirSync(dir: string): void {
  if (preparedAuditDirs.has(dir)) return;
  fs.mkdirSync(dir, { recursive: true });
  if (preparedAuditDirs.size >= MAX_PREPARED_DIR_CACHE) {
    preparedAuditDirs.clear();
  }
  preparedAuditDirs.add(dir);
}

/**
 * Resolves the effective audit retention window in days (`override` > `ANTIFAN_MCP_AUDIT_RETENTION_DAYS` > 30).
 */
export function resolveMcpAuditRetentionDays(
  override?: number,
  env: Record<string, string | undefined> = process.env
): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
    return Math.floor(override);
  }
  const rawEnv = env?.ANTIFAN_MCP_AUDIT_RETENTION_DAYS;
  if (typeof rawEnv === 'string' && rawEnv.trim().length > 0) {
    const parsed = Number(rawEnv.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_MCP_AUDIT_RETENTION_DAYS;
}

/**
 * Resolves `<dataRoot>/control-plane-v2/audit`.
 * If `dataRoot` already points at the `control-plane-v2` directory (as passed by `ControlPlaneRuntime`
 * and `InvocationLedger` via `StorageLocations.getControlPlaneDir()`), appends `audit` without duplicating
 * `control-plane-v2`.
 */
export function mcpAuditDir(dataRoot: string): string {
  const trimmed = dataRoot.replace(/[\\/]+$/, '') || dataRoot;
  if (path.basename(trimmed).toLowerCase() === 'control-plane-v2') {
    return path.join(trimmed, 'audit');
  }
  return path.join(dataRoot, 'control-plane-v2', 'audit');
}

/**
 * Computes the UTC daily JSONL path `<auditDir>/mcp-audit-YYYY-MM-DD.jsonl` for an event timestamp.
 */
export function mcpAuditFilePath(dataRoot: string, tsOrDate: string | Date): string {
  let utcDate: Date;
  if (tsOrDate instanceof Date) {
    utcDate = Number.isNaN(tsOrDate.getTime()) ? new Date() : tsOrDate;
  } else {
    utcDate = normalizeAuditTimestamp(tsOrDate).utcDate;
  }
  const utcDay = utcDate.toISOString().slice(0, 10);
  return path.join(mcpAuditDir(dataRoot), `mcp-audit-${utcDay}.jsonl`);
}

/**
 * Strips credentials, userinfo, sensitive query parameters (`token`, `access_token`, `key`,
 * `secret`, `password`, `sig`, etc.) and sensitive URL fragments from a URL before audit persistence.
 */
export function redactAuditTarget(url: string): string;
export function redactAuditTarget(url: string | undefined): string | undefined;
export function redactAuditTarget(url: string | undefined): string | undefined {
  if (typeof url !== 'string') return undefined;
  const trimmed = url.trim();
  if (!trimmed) return '';

  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    for (const key of Array.from(parsed.searchParams.keys())) {
      const vals = parsed.searchParams.getAll(key);
      if (isSensitiveParamName(key) || vals.some((val) => isSensitiveParamValue(val))) {
        parsed.searchParams.delete(key);
      }
    }
    if (parsed.hash && URL_HASH_SENSITIVE_PATTERN.test(parsed.hash)) {
      parsed.hash = '';
    }
    return redactCredentials(parsed.toString());
  } catch {
    return scrubUrlFallback(trimmed);
  }
}

/**
 * Extracts lowercase hostname from a URL string; returns `undefined` if missing or unparseable.
 */
export function extractAuditDomain(rawUrl: string | undefined): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.hostname ? parsed.hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Computes `sha256:<hex>` over a stable, cycle-safe JSON representation of capability parameters.
 */
export function paramDigest(params: unknown): string {
  const normalized = params === undefined ? {} : params;
  const serialized = stableCanonicalJson(normalized, new WeakSet<object>());
  const hex = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
  return `sha256:${hex}`;
}

/**
 * Extracts only allowlisted non-secret locator/target metadata from capability parameters.
 * Never copies `text`, `secret`, `fromEnv`, `attachmentSecret`, `cookie`, `authorization`, or code/content.
 */
export function buildRedactedAuditTarget(params: unknown): Record<string, unknown> | undefined {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return undefined;
  }
  const record = params as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const key of Object.keys(record)) {
    const value = record[key];
    if (value === undefined || value === null) continue;
    if (SAFE_TARGET_URL_KEYS.has(key) && typeof value === 'string') {
      const redacted = redactAuditTarget(value);
      if (redacted && redacted.trim()) {
        out[key] = redacted;
      }
      continue;
    }
    if (SAFE_TARGET_STRING_KEYS.has(key) && typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) {
        out[key] = sanitizeSafeString(trimmed);
      }
      continue;
    }
    if (SAFE_TARGET_PRIMITIVE_KEYS.has(key)) {
      if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
        out[key] = value;
      }
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Returns the cumulative count of swallowed audit sink write failures in this process.
 */
export function getMcpAuditWriteFailures(): number {
  return auditWriteFailures;
}

interface PreparedAuditWrite {
  dir: string;
  filePath: string;
  line: string;
}

interface PendingAuditEntry extends PreparedAuditWrite {
  resolve: () => void;
}

const pendingAsyncAuditQueue: PendingAuditEntry[] = [];
let asyncAuditDrainPromise: Promise<void> | null = null;

function prepareMcpAuditWrite(dataRoot: string, event: McpAuditEvent): PreparedAuditWrite | undefined {
  if (typeof dataRoot !== 'string' || dataRoot.trim().length === 0 || !event || typeof event !== 'object') {
    return undefined;
  }
  const { ts, utcDate } = normalizeAuditTimestamp(event.ts);
  const sanitizedEvent: McpAuditEvent = {
    ts,
    kind: event.kind,
    ...(typeof event.invocationId === 'string' && event.invocationId.trim()
      ? { invocationId: event.invocationId.trim() }
      : {}),
    ...(typeof event.attachmentId === 'string' && event.attachmentId.trim()
      ? { attachmentId: event.attachmentId.trim() }
      : {}),
    actor: sanitizeActor(event.actor),
    identity: sanitizeIdentity(event.identity),
    action: sanitizeAction(event.action),
    ...(event.approvalId === null
      ? { approvalId: null }
      : typeof event.approvalId === 'string' && event.approvalId.trim()
        ? { approvalId: event.approvalId.trim() }
        : {}),
    outcome: event.outcome,
    ...(event.wouldDeny === true ? { wouldDeny: true } : {}),
    ...(event.errorCode === null
      ? { errorCode: null }
      : typeof event.errorCode === 'string' && event.errorCode.trim()
        ? { errorCode: sanitizeSafeString(event.errorCode.trim()) }
        : {}),
    ...(typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
      ? { durationMs: Math.max(0, Math.round(event.durationMs)) }
      : {}),
  };

  return {
    dir: mcpAuditDir(dataRoot),
    filePath: mcpAuditFilePath(dataRoot, utcDate),
    line: `${JSON.stringify(sanitizedEvent)}\n`,
  };
}

async function ensureAuditDirAsync(dir: string): Promise<void> {
  if (preparedAuditDirs.has(dir)) return;
  await fs.promises.mkdir(dir, { recursive: true });
  if (preparedAuditDirs.size >= MAX_PREPARED_DIR_CACHE) {
    preparedAuditDirs.clear();
  }
  preparedAuditDirs.add(dir);
}

async function drainAsyncAuditQueue(): Promise<void> {
  while (pendingAsyncAuditQueue.length > 0) {
    const first = pendingAsyncAuditQueue[0]!;
    const batch: PendingAuditEntry[] = [pendingAsyncAuditQueue.shift()!];
    while (pendingAsyncAuditQueue.length > 0 && pendingAsyncAuditQueue[0]!.filePath === first.filePath) {
      batch.push(pendingAsyncAuditQueue.shift()!);
    }
    const payload = batch.map((entry) => entry.line).join('');
    try {
      await ensureAuditDirAsync(first.dir);
      try {
        await fs.promises.appendFile(first.filePath, payload, 'utf8');
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') {
          preparedAuditDirs.delete(first.dir);
          await ensureAuditDirAsync(first.dir);
          await fs.promises.appendFile(first.filePath, payload, 'utf8');
        } else {
          throw err;
        }
      }
    } catch {
      auditWriteFailures += batch.length;
    } finally {
      for (const entry of batch) {
        entry.resolve();
      }
    }
  }
}

function scheduleAsyncAuditDrain(): void {
  if (asyncAuditDrainPromise) return;
  asyncAuditDrainPromise = Promise.resolve()
    .then(() => drainAsyncAuditQueue())
    .finally(() => {
      asyncAuditDrainPromise = null;
      if (pendingAsyncAuditQueue.length > 0) {
        scheduleAsyncAuditDrain();
      }
    });
}

/**
 * Asynchronously enqueues one sanitized JSONL audit event onto a FIFO ordered batch writer.
 * Consecutive queued events targeting the same file are coalesced into a single `fs.promises.appendFile`
 * call without blocking the main/MCP hot path. Never throws or rejects.
 */
export function enqueueMcpAuditEvent(dataRoot: string, event: McpAuditEvent): Promise<void> {
  let prepared: PreparedAuditWrite | undefined;
  try {
    prepared = prepareMcpAuditWrite(dataRoot, event);
  } catch {
    auditWriteFailures += 1;
    return Promise.resolve();
  }
  if (!prepared) return Promise.resolve();

  return new Promise<void>((resolve) => {
    pendingAsyncAuditQueue.push({ ...prepared!, resolve });
    scheduleAsyncAuditDrain();
  });
}

/**
 * Returns the number of queued async MCP audit events not yet written to disk.
 */
export function getPendingMcpAuditCount(): number {
  return pendingAsyncAuditQueue.length;
}

/**
 * Waits until all queued async MCP audit events have been written to disk.
 */
export async function flushMcpAuditEvents(): Promise<void> {
  while (asyncAuditDrainPromise || pendingAsyncAuditQueue.length > 0) {
    if (asyncAuditDrainPromise) {
      await asyncAuditDrainPromise;
    } else {
      await drainAsyncAuditQueue();
    }
  }
}

/**
 * Synchronously appends one sanitized JSONL line to `<auditDir>/mcp-audit-YYYY-MM-DD.jsonl`
 * using the UTC date of `event.ts`. Never throws; write errors increment the internal failure counter.
 */
export function appendMcpAuditEvent(dataRoot: string, event: McpAuditEvent): void {
  try {
    const prepared = prepareMcpAuditWrite(dataRoot, event);
    if (!prepared) return;

    ensureAuditDirSync(prepared.dir);
    try {
      fs.appendFileSync(prepared.filePath, prepared.line, 'utf8');
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        preparedAuditDirs.delete(prepared.dir);
        ensureAuditDirSync(prepared.dir);
        fs.appendFileSync(prepared.filePath, prepared.line, 'utf8');
      } else {
        throw err;
      }
    }
  } catch {
    auditWriteFailures += 1;
  }
}

/**
 * Deletes `mcp-audit-YYYY-MM-DD.jsonl` files strictly older than `retentionDays` UTC days
 * relative to `now`. Only touches regular files matching the exact audit filename pattern.
 */
export function pruneMcpAudit(
  dataRoot: string,
  retentionDays: number = DEFAULT_MCP_AUDIT_RETENTION_DAYS,
  now: Date = new Date()
): string[] {
  const removed: string[] = [];
  try {
    if (typeof dataRoot !== 'string' || dataRoot.trim().length === 0) return removed;
    const dir = mcpAuditDir(dataRoot);
    if (!fs.existsSync(dir)) return removed;

    const effectiveRetentionDays = resolveMcpAuditRetentionDays(retentionDays);
    const effectiveNow = Number.isNaN(now.getTime()) ? new Date() : now;
    const nowUtcDayMs = Date.UTC(
      effectiveNow.getUTCFullYear(),
      effectiveNow.getUTCMonth(),
      effectiveNow.getUTCDate()
    );

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = AUDIT_FILE_NAME_PATTERN.exec(entry.name);
      if (!match) continue;

      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const parsedDate = new Date(Date.UTC(year, month - 1, day));
      if (
        parsedDate.getUTCFullYear() !== year ||
        parsedDate.getUTCMonth() !== month - 1 ||
        parsedDate.getUTCDate() !== day
      ) {
        continue;
      }

      const ageDays = (nowUtcDayMs - parsedDate.getTime()) / MS_PER_DAY;
      if (ageDays > effectiveRetentionDays) {
        const fullPath = path.join(dir, entry.name);
        try {
          fs.unlinkSync(fullPath);
          removed.push(fullPath);
        } catch {}
      }
    }
    removed.sort();
  } catch {}
  return removed;
}
