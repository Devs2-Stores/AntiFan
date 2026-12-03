'use strict';
/**
 * Core write-approval token store for production / protected-target operations.
 *
 * Mirrors the one-use atomic file model of `src/omp-hooks/theme-push-approval.ts`,
 * generalized for AntiFan MCP & Desktop UI write confirmations:
 *   - Tokens live at `<dataRoot>/runtime/write-approvals/<approvalId>.json`, outside
 *     any project workspace root so `file.write` / workspace tools cannot forge them.
 *   - Every state change of a token (consume, revoke) runs under a per-approval lock file
 *     created with exclusive `wx`. A rename alone is not an exclusive claim on Windows: two
 *     processes renaming the same source both succeed, so a one-use token could be spent twice.
 *   - Pure Node built-ins (`node:crypto`, `node:fs`, `node:os`, `node:path`), free of
 *     Electron or app runtime imports so both `src/main/security/write-approval.ts`
 *     and `scripts/antifan-approve-write.mjs` share one implementation.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WRITE_APPROVAL_SCHEMA = 'antifan-write-approval/1';
const WRITE_APPROVAL_DIR_NAME = 'write-approvals';
const DEFAULT_TTL_MINUTES = 15;
const DEFAULT_TTL_MS = DEFAULT_TTL_MINUTES * 60_000;
const MAX_TTL_MINUTES = 60;
const MAX_TTL_MS = MAX_TTL_MINUTES * 60_000;
const DEFAULT_MAX_USES = 1;
const MAX_USES_LIMIT = 50;
const CLOCK_SKEW_MS = 60_000;
const MAX_SCANNED = 500;

const APPROVAL_ID_RE = /^appr_[A-Za-z0-9_-]{6,80}$/;
const ACTIVE_FILE_RE = /^(appr_[A-Za-z0-9_-]{6,80})\.json$/;
const USED_FILE_RE = /^(appr_[A-Za-z0-9_-]{6,80})\.used\.json$/;
const REVOKED_FILE_RE = /^(appr_[A-Za-z0-9_-]{6,80})\.revoked\.json$/;

const WRITE_APPROVAL_SELF_CODE = 'REFUSED_WRITE_APPROVAL_SELF';
const WRITE_APPROVAL_SELF_REASON =
  `${WRITE_APPROVAL_SELF_CODE}: an agent cannot create, modify, revoke, or forge a production write approval. ` +
  'Ask the owner to run scripts/antifan-approve-write.mjs or confirm in the AntiFan UI.';

const CAPABILITY_GROUPS = Object.freeze({
  '*': Object.freeze(['*']),
  all: Object.freeze(['*']),
  'browser-write': Object.freeze([
    'anti.agent.*',
    'browser.agent-*',
    'browser.upload-file',
    'browser.drop-files',
    'browser.keyboard-press',
    'anti.browser.navigate',
    'browser.navigate',
    'anti.browser.reload',
    'anti.browser.dialog',
    'anti.browser.tabs.create',
    'browser.open-tab',
    'anti.browser.tabs.close',
    'anti.browser.tabs.activate',
    'anti.browser.rebind_target',
    'anti.browser.set_automation_target',
    'anti.browser.set_viewport',
    'browser.set-device-preset',
    'anti.trace.interaction',
    'anti.media.freeze',
    'theme.style_override',
    'anti.qa.state_matrix',
    'anti.qa.variant_image_probe',
    'anti.qa.cart_contract',
    'anti.qa.batch_matrix',
    'anti.qa.menu_depth',
    'anti.layout.compare_candidates',
    'theme.cockpit_scan',
  ]),
  'browser-eval': Object.freeze([
    'anti.browser.evaluate',
    'browser.eval',
    'anti.inspect.eval',
    'anti.browser.evaluate_frame',
  ]),
  'sheet-write': Object.freeze([
    'anti.sheet.write_cell',
    'anti.sheet.write_range',
  ]),
  'theme-write': Object.freeze([
    'theme.transaction.*',
    'theme.qa_repair.*',
    'theme.qa_rollback',
    'anti.theme.await_cdn_sync',
    'anti.theme.export_clean',
    'file.write',
  ]),
  'device-write': Object.freeze([
    'device.open_safari',
    'device.navigate',
    'device.reload',
    'device.tap',
    'device.swipe',
    'device.type',
  ]),
  'local-write': Object.freeze([
    'file.write',
    'browser.dump_dom',
    'anti.browser.dump_dom',
    'anti.screenshot.*',
    'anti.reference.capture',
    'anti.perf.lighthouse',
    'theme.cockpit_*',
    'browser.promote-baseline',
    'anti.visual.promote_baseline',
    'anti.verification.*',
    'anti.diagnostics.*',
    'anti.telemetry.record_fallback',
  ]),
});

const MISS_RANK = Object.freeze({
  'no-approval': -1,
  unreadable: -1,
  'other-project': 0,
  'other-shop': 1,
  'other-environment': 2,
  'other-id': 3,
  'other-actor': 4,
  'other-host': 5,
  'other-path': 6,
  'other-theme': 7,
  'other-sheet': 8,
  'other-capability': 9,
  expired: 10,
  revoked: 11,
  used: 12,
  raced: 13,
});

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_RESERVED_SEGMENT_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

function readCleanString(value, maxLen = 300) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function readOptionalCleanString(value, fieldName, maxLen = 300) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`${fieldName} is invalid or exceeds ${maxLen} characters`);
  }
  return trimmed;
}

function readStrictTokenString(value, fieldName, maxLen = 200) {
  const clean = readOptionalCleanString(value, fieldName, maxLen);
  if (clean === null) return null;
  if (/\s/.test(clean)) {
    throw new Error(`${fieldName} must not contain whitespace`);
  }
  return clean;
}

function validateDataRootPath(inputPath) {
  const trimmed = typeof inputPath === 'string' ? inputPath.trim() : '';
  if (!trimmed) {
    throw new Error('Data root path cannot be empty');
  }
  const segments = trimmed.split(/[\\/]/).filter(Boolean);
  for (const seg of segments) {
    if (/^[a-zA-Z]:$/.test(seg)) continue;
    if (WINDOWS_RESERVED_SEGMENT_RE.test(seg)) {
      throw new Error(`Invalid data root path: segment '${seg}' is a reserved Windows device name`);
    }
  }
  return path.resolve(trimmed);
}

/**
 * Resolve AntiFan dataRoot identically to `StorageLocations.getDataRoot()` and `scripts/`.
 */
function resolveDataRoot(options = {}) {
  if (typeof options === 'string') {
    return validateDataRootPath(options);
  }
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof opts.dataRoot === 'string' && opts.dataRoot.trim()) {
    return validateDataRootPath(opts.dataRoot);
  }
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  if (typeof env.ANTIFAN_DATA_ROOT === 'string' && env.ANTIFAN_DATA_ROOT.trim()) {
    return validateDataRootPath(env.ANTIFAN_DATA_ROOT);
  }
  if (typeof env.ANTIFAN_CONFIG_DIR === 'string' && env.ANTIFAN_CONFIG_DIR.trim()) {
    return path.dirname(validateDataRootPath(env.ANTIFAN_CONFIG_DIR));
  }

  const candidateRoots = [
    path.join('E:', 'Work', '.antifan-data'),
    path.join('E:', '.antifan-data'),
    path.join('D:', 'Work', '.antifan-data'),
  ];
  for (const candidate of candidateRoots) {
    if (fs.existsSync(candidate)) {
      return path.resolve(candidate);
    }
  }
  for (const candidate of candidateRoots) {
    if (fs.existsSync(path.dirname(candidate))) {
      return path.resolve(candidate);
    }
  }

  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const antiFanData = path.join(appData, 'AntiFan', 'data');
    const legacyData = path.join(appData, 'antifan-browser-desktop', 'data');
    const fallback = fs.existsSync(legacyData) && !fs.existsSync(antiFanData) ? legacyData : antiFanData;
    return path.resolve(fallback);
  }

  const home = os.homedir();
  if (home && fs.existsSync(home)) {
    return path.resolve(path.join(home, '.antifan-data'));
  }
  return path.resolve(path.join(os.tmpdir(), '.antifan-data'));
}

function approvalsDirOf(dataRootOrOptions = {}) {
  if (
    dataRootOrOptions &&
    typeof dataRootOrOptions === 'object' &&
    typeof dataRootOrOptions.dir === 'string' &&
    dataRootOrOptions.dir.trim()
  ) {
    return validateDataRootPath(dataRootOrOptions.dir);
  }
  return path.join(resolveDataRoot(dataRootOrOptions), 'runtime', WRITE_APPROVAL_DIR_NAME);
}

function approvalFilePathOf(dataRootOrOptions, approvalId) {
  if (typeof approvalId !== 'string' || !APPROVAL_ID_RE.test(approvalId)) {
    throw new Error(`Invalid approvalId: ${String(approvalId)}`);
  }
  return path.join(approvalsDirOf(dataRootOrOptions), `${approvalId}.json`);
}

function normalizeTargetHost(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) return null;
  const candidate = trimmed.includes('://') ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) return null;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host) return null;
    return parsed.port ? `${host}:${parsed.port}` : host;
  } catch {
    return null;
  }
}

function normalizePathPrefix(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) return null;
  const qIdx = trimmed.search(/[?#]/);
  if (qIdx >= 0) trimmed = trimmed.slice(0, qIdx);
  if (!trimmed) return null;
  if (!trimmed.startsWith('/')) trimmed = `/${trimmed}`;
  trimmed = trimmed.replace(/\/{2,}/g, '/');
  if (trimmed.length > 1) {
    trimmed = trimmed.replace(/\/+$/, '') || '/';
  }
  return trimmed;
}

function pathMatchesPrefix(requestPath, prefix) {
  if (!requestPath || !prefix) return false;
  if (prefix === '/') return requestPath.startsWith('/');
  return requestPath === prefix || requestPath.startsWith(`${prefix}/`);
}

function capabilityMatches(pattern, requested, visited = new Set()) {
  if (typeof pattern !== 'string' || typeof requested !== 'string') return false;
  const pat = pattern.trim();
  const req = requested.trim();
  if (!pat || !req) return false;
  if (pat === '*' || pat === 'all') return true;
  if (pat === req) return true;
  if (Object.hasOwn(CAPABILITY_GROUPS, pat)) {
    if (visited.has(pat)) return false;
    visited.add(pat);
    for (const member of CAPABILITY_GROUPS[pat]) {
      if (capabilityMatches(member, req, visited)) return true;
    }
    return false;
  }
  if (pat.endsWith('*')) {
    return req.startsWith(pat.slice(0, -1));
  }
  return false;
}

function normalizeCapabilitiesInput(capability, capabilities) {
  const rawItems = [];
  const pushItem = (item) => {
    if (item === undefined || item === null) return;
    if (Array.isArray(item)) {
      for (const entry of item) pushItem(entry);
      return;
    }
    if (typeof item !== 'string') {
      throw new Error('capability/capabilities must be strings');
    }
    for (const part of item.split(',')) {
      const clean = part.trim();
      if (!clean) continue;
      if (clean.length > 120 || CONTROL_CHAR_RE.test(clean) || /\s/.test(clean)) {
        throw new Error(`Invalid capability pattern: ${JSON.stringify(clean)}`);
      }
      rawItems.push(clean);
    }
  };
  pushItem(capability);
  pushItem(capabilities);
  return [...new Set(rawItems)];
}

function normalizeOptionsAndNow(nowOrOptions, maybeOptions) {
  if (typeof nowOrOptions === 'number') {
    if (!Number.isFinite(nowOrOptions)) {
      throw new Error('now must be a finite epoch millisecond number');
    }
    const opts = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
    return { now: nowOrOptions, options: opts };
  }
  const opts = nowOrOptions && typeof nowOrOptions === 'object' ? nowOrOptions : {};
  const now = opts.now !== undefined ? opts.now : Date.now();
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    throw new Error('now must be a finite epoch millisecond number');
  }
  return { now, options: opts };
}

function extractTargetFromRequest(request) {
  const req = request && typeof request === 'object' ? request : {};
  let urlParsed = null;
  if (typeof req.targetUrl === 'string' && req.targetUrl.trim()) {
    try {
      urlParsed = new URL(req.targetUrl.trim());
    } catch {
      urlParsed = null;
    }
  }
  const targetHost =
    normalizeTargetHost(req.targetHost) ??
    (urlParsed ? normalizeTargetHost(urlParsed.href) : null);
  const targetPath =
    normalizePathPrefix(req.targetPath) ??
    (urlParsed ? normalizePathPrefix(urlParsed.pathname) : null);

  return { targetHost, targetPath };
}

function writeJsonAtomicSync(filePath, value) {
  const target = path.resolve(filePath);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  const tmp = path.join(
    dir,
    `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  );
  const fd = fs.openSync(tmp, 'w');
  let closed = false;
  try {
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    closed = true;
    fs.renameSync(tmp, target);
  } catch (err) {
    if (!closed) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  return target;
}

function cloneRecord(record) {
  return {
    ...record,
    capabilities: [...record.capabilities],
    ...(Array.isArray(record.uses) ? { uses: record.uses.map((u) => ({ ...u })) } : {}),
  };
}

function issueWriteApproval(input, options = {}) {
  if (!input || typeof input !== 'object') {
    throw new Error('issueWriteApproval requires an input object');
  }
  const opts = typeof options === 'string' ? { dataRoot: options } : (options || {});
  const projectId = readStrictTokenString(input.projectId, 'projectId', 200);
  if (!projectId) throw new Error('projectId is required');
  const shopId = readStrictTokenString(input.shopId, 'shopId', 200);
  if (!shopId) throw new Error('shopId is required');

  const environment = readStrictTokenString(input.environment, 'environment', 64);
  const actorId = readStrictTokenString(input.actorId, 'actorId', 200);
  const capabilities = normalizeCapabilitiesInput(input.capability, input.capabilities);
  const capability = capabilities.length === 1 ? capabilities[0] : null;

  let targetHost = null;
  if (input.targetHost !== undefined && input.targetHost !== null && String(input.targetHost).trim() !== '') {
    targetHost = normalizeTargetHost(String(input.targetHost));
    if (!targetHost) {
      throw new Error(`Invalid targetHost: ${JSON.stringify(input.targetHost)}`);
    }
  }

  let targetPathPrefix = null;
  if (
    input.targetPathPrefix !== undefined &&
    input.targetPathPrefix !== null &&
    String(input.targetPathPrefix).trim() !== ''
  ) {
    targetPathPrefix = normalizePathPrefix(String(input.targetPathPrefix));
    if (!targetPathPrefix) {
      throw new Error(`Invalid targetPathPrefix: ${JSON.stringify(input.targetPathPrefix)}`);
    }
  }

  const themeRaw = input.themeId === undefined || input.themeId === null ? null : String(input.themeId);
  const themeId = readStrictTokenString(themeRaw, 'themeId', 100);
  const sheetId = readStrictTokenString(input.sheetId, 'sheetId', 200);
  const reason = readOptionalCleanString(input.reason, 'reason', 500);

  const issuedBy = input.issuedBy === undefined ? 'cli' : input.issuedBy;
  if (issuedBy !== 'cli' && issuedBy !== 'ui') {
    throw new Error(`issuedBy must be 'cli' or 'ui', got ${JSON.stringify(issuedBy)}`);
  }

  let ttlMs = DEFAULT_TTL_MS;
  if (input.ttlMs !== undefined && input.ttlMs !== null) {
    if (typeof input.ttlMs !== 'number' || !Number.isFinite(input.ttlMs) || input.ttlMs <= 0 || input.ttlMs > MAX_TTL_MS) {
      throw new Error(`ttlMs must be > 0 and <= ${MAX_TTL_MS}`);
    }
    ttlMs = Math.round(input.ttlMs);
  } else if (input.minutes !== undefined && input.minutes !== null) {
    const minutes = Number(input.minutes);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_TTL_MINUTES) {
      throw new Error(`minutes must be > 0 and <= ${MAX_TTL_MINUTES}`);
    }
    ttlMs = Math.round(minutes * 60_000);
    if (ttlMs <= 0 || ttlMs > MAX_TTL_MS) {
      throw new Error(`minutes must yield 1..${MAX_TTL_MS} ms`);
    }
  }

  const maxUsesRaw = input.maxUses !== undefined ? input.maxUses : input.uses;
  const maxUses = maxUsesRaw === undefined || maxUsesRaw === null ? DEFAULT_MAX_USES : Number(maxUsesRaw);
  if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > MAX_USES_LIMIT) {
    throw new Error(`maxUses must be an integer between 1 and ${MAX_USES_LIMIT}`);
  }

  const now = opts.now !== undefined ? opts.now : input.now !== undefined ? input.now : Date.now();
  if (typeof now !== 'number' || !Number.isFinite(now) || now <= 0) {
    throw new Error('now must be a positive finite timestamp');
  }

  const stamp = new Date(now).toISOString().replace(/\D/g, '').slice(0, 14);
  const approvalId = `appr_${stamp}_${crypto.randomBytes(6).toString('hex')}`;
  const dir = approvalsDirOf(opts);
  const filePath = path.join(dir, `${approvalId}.json`);

  const record = {
    schema: WRITE_APPROVAL_SCHEMA,
    approvalId,
    projectId,
    shopId,
    environment,
    actorId,
    capability,
    capabilities,
    targetHost,
    targetPathPrefix,
    themeId,
    sheetId,
    reason,
    issuedAt: now,
    expiresAt: now + ttlMs,
    maxUses,
    usedCount: 0,
    issuedBy,
  };

  writeJsonAtomicSync(filePath, record);
  return cloneRecord(record);
}

function readApprovalRecord(filePath, expectedId) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const r = parsed;
  if (r.schema !== WRITE_APPROVAL_SCHEMA) return null;

  const approvalId = readCleanString(r.approvalId, 120);
  if (!approvalId || !APPROVAL_ID_RE.test(approvalId)) return null;
  if (expectedId && approvalId !== expectedId) return null;

  const projectId = readCleanString(r.projectId, 200);
  const shopId = readCleanString(r.shopId, 200);
  if (!projectId || !shopId || /\s/.test(projectId) || /\s/.test(shopId)) return null;

  const readOpt = (val, maxLen = 200) => {
    if (val === undefined || val === null) return null;
    return readCleanString(val, maxLen);
  };
  const invalidNonNull = (val) => val !== undefined && val !== null && readCleanString(val, 500) === null;

  if (
    invalidNonNull(r.environment) ||
    invalidNonNull(r.actorId) ||
    invalidNonNull(r.capability) ||
    invalidNonNull(r.targetHost) ||
    invalidNonNull(r.targetPathPrefix) ||
    invalidNonNull(r.themeId) ||
    invalidNonNull(r.sheetId) ||
    invalidNonNull(r.reason)
  ) {
    return null;
  }

  if (!Array.isArray(r.capabilities)) return null;
  const capabilities = [];
  for (const cap of r.capabilities) {
    const clean = readCleanString(cap, 120);
    if (!clean || /\s/.test(clean)) return null;
    capabilities.push(clean);
  }

  const { issuedAt, expiresAt, maxUses, usedCount, issuedBy } = r;
  if (typeof issuedAt !== 'number' || typeof expiresAt !== 'number') return null;
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt)) return null;
  if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_TTL_MS) return null;
  if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > MAX_USES_LIMIT) return null;
  if (!Number.isInteger(usedCount) || usedCount < 0 || usedCount > maxUses) return null;
  if (issuedBy !== 'cli' && issuedBy !== 'ui') return null;

  let targetHost = readOpt(r.targetHost, 200);
  if (targetHost !== null) {
    targetHost = normalizeTargetHost(targetHost);
    if (targetHost === null) return null;
  }
  let targetPathPrefix = readOpt(r.targetPathPrefix, 300);
  if (targetPathPrefix !== null) {
    targetPathPrefix = normalizePathPrefix(targetPathPrefix);
    if (targetPathPrefix === null) return null;
  }

  const record = {
    schema: WRITE_APPROVAL_SCHEMA,
    approvalId,
    projectId,
    shopId,
    environment: readOpt(r.environment, 64),
    actorId: readOpt(r.actorId, 200),
    capability: readOpt(r.capability, 120),
    capabilities,
    targetHost,
    targetPathPrefix,
    themeId: readOpt(r.themeId, 100),
    sheetId: readOpt(r.sheetId, 200),
    reason: readOpt(r.reason, 500),
    issuedAt,
    expiresAt,
    maxUses,
    usedCount,
    issuedBy,
  };

  if (typeof r.lastUsedAt === 'number' && Number.isFinite(r.lastUsedAt)) {
    record.lastUsedAt = r.lastUsedAt;
  }
  if (typeof r.revokedAt === 'number' && Number.isFinite(r.revokedAt)) {
    record.revokedAt = r.revokedAt;
    record.revokedReason = readOpt(r.revokedReason, 500);
  }
  if (Array.isArray(r.uses)) {
    record.uses = r.uses.filter((u) => u && typeof u === 'object');
  }
  return record;
}

function evaluateScopeMismatch(record, request) {
  const reqProject = readCleanString(request.projectId, 200);
  if (!reqProject || record.projectId !== reqProject) return 'other-project';

  const reqShop = readCleanString(request.shopId, 200);
  if (!reqShop || record.shopId !== reqShop) return 'other-shop';

  if (record.environment !== null) {
    const reqEnv = readCleanString(request.environment, 64);
    if (!reqEnv || record.environment !== reqEnv) return 'other-environment';
  }

  if (request.approvalId !== undefined && request.approvalId !== null) {
    const reqId = readCleanString(request.approvalId, 120);
    if (!reqId || record.approvalId !== reqId) return 'other-id';
  }

  if (record.actorId !== null) {
    const reqActor = readCleanString(request.actorId, 200);
    if (!reqActor || record.actorId !== reqActor) return 'other-actor';
  }

  const { targetHost: reqHost, targetPath: reqPath } = extractTargetFromRequest(request);
  if (record.targetHost !== null) {
    if (!reqHost || record.targetHost !== reqHost) return 'other-host';
  }
  if (record.targetPathPrefix !== null) {
    if (!reqPath || !pathMatchesPrefix(reqPath, record.targetPathPrefix)) return 'other-path';
  }

  if (record.themeId !== null) {
    const reqTheme =
      request.themeId === undefined || request.themeId === null
        ? null
        : readCleanString(String(request.themeId), 100);
    if (!reqTheme || record.themeId !== reqTheme) return 'other-theme';
  }

  if (record.sheetId !== null) {
    const reqSheet = readCleanString(request.sheetId, 200);
    if (!reqSheet || record.sheetId !== reqSheet) return 'other-sheet';
  }

  if (record.capabilities.length > 0) {
    const reqCap = readCleanString(request.capability, 120);
    if (!reqCap || !record.capabilities.some((pattern) => capabilityMatches(pattern, reqCap))) {
      return 'other-capability';
    }
  }

  return null;
}

function evaluateRecordMismatch(record, request, now) {
  const scopeMiss = evaluateScopeMismatch(record, request);
  if (scopeMiss !== null) return scopeMiss;
  if (typeof record.revokedAt === 'number') return 'revoked';
  if (record.usedCount >= record.maxUses) return 'used';
  if (record.expiresAt <= now || record.issuedAt > now + CLOCK_SKEW_MS) return 'expired';
  return null;
}

function recordSpecificity(record) {
  let score = 0;
  if (record.actorId !== null) score += 1;
  if (record.capabilities.length > 0) score += 1;
  if (record.targetHost !== null) score += 1;
  if (record.targetPathPrefix !== null) score += 1;
  if (record.themeId !== null) score += 1;
  if (record.sheetId !== null) score += 1;
  if (record.environment !== null) score += 1;
  return score;
}

function scanCandidates(request, now, options) {
  const dir = approvalsDirOf(options);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    const missing = err && err.code === 'ENOENT';
    return {
      dir,
      candidates: [],
      nearest: missing ? 'no-approval' : 'unreadable',
      nearestApprovalId: null,
    };
  }

  let nearest = 'no-approval';
  let nearestApprovalId = null;
  const note = (miss, approvalId) => {
    if (MISS_RANK[miss] > MISS_RANK[nearest]) {
      nearest = miss;
      nearestApprovalId = approvalId ?? null;
    }
  };

  const candidates = [];
  let scanned = 0;
  const sortedNames = [...names].sort();
  for (const name of sortedNames) {
    const activeMatch = ACTIVE_FILE_RE.exec(name);
    const usedMatch = activeMatch ? null : USED_FILE_RE.exec(name);
    const revokedMatch = activeMatch || usedMatch ? null : REVOKED_FILE_RE.exec(name);
    const id = activeMatch?.[1] ?? usedMatch?.[1] ?? revokedMatch?.[1];
    if (!id) continue;

    scanned += 1;
    if (scanned > MAX_SCANNED) break;

    const filePath = path.join(dir, name);
    const record = readApprovalRecord(filePath, id);
    if (!record) continue;

    if (usedMatch) {
      if (evaluateScopeMismatch(record, request) === null) note('used', record.approvalId);
      continue;
    }
    if (revokedMatch) {
      if (evaluateScopeMismatch(record, request) === null) note('revoked', record.approvalId);
      continue;
    }

    const miss = evaluateRecordMismatch(record, request, now);
    if (miss !== null) {
      note(miss, record.approvalId);
      continue;
    }
    candidates.push({ record, filePath, specificity: recordSpecificity(record) });
  }

  candidates.sort((a, b) => {
    if (b.specificity !== a.specificity) return b.specificity - a.specificity;
    if (a.record.expiresAt !== b.record.expiresAt) return a.record.expiresAt - b.record.expiresAt;
    if (a.record.issuedAt !== b.record.issuedAt) return a.record.issuedAt - b.record.issuedAt;
    return a.record.approvalId.localeCompare(b.record.approvalId);
  });

  return { dir, candidates, nearest, nearestApprovalId };
}

function findMatchingApproval(request, nowOrOptions, maybeOptions) {
  const { now, options } = normalizeOptionsAndNow(nowOrOptions, maybeOptions);
  const req = request && typeof request === 'object' ? request : {};
  const scan = scanCandidates(req, now, options);
  const first = scan.candidates[0];
  if (!first) {
    return {
      matched: false,
      record: null,
      filePath: null,
      miss: scan.nearest,
      nearestApprovalId: scan.nearestApprovalId,
    };
  }
  return {
    matched: true,
    record: cloneRecord(first.record),
    filePath: first.filePath,
    miss: null,
    nearestApprovalId: null,
  };
}

function buildUseEvent(request, now) {
  const { targetHost, targetPath } = extractTargetFromRequest(request);
  return {
    at: now,
    actorId: readCleanString(request.actorId, 200),
    capability: readCleanString(request.capability, 120),
    targetHost,
    targetPath,
    themeId: request.themeId == null ? null : readCleanString(String(request.themeId), 100),
    sheetId: readCleanString(request.sheetId, 200),
  };
}

function isRaceError(err) {
  const code = err && err.code;
  return code === 'ENOENT' || code === 'EEXIST' || RETRYABLE_FS_CODES.has(code);
}

const LOCK_WAIT_MS = 2_000;
const LOCK_POLL_MS = 10;
const lockSleepCell = new Int32Array(new SharedArrayBuffer(4));

/**
 * Take the per-approval lock `.<approvalId>.lock`, waiting up to LOCK_WAIT_MS for a holder to
 * finish (holders keep it for a few file operations). Returns the lock path, or null when it
 * stays held: a lock left by a crashed process is never broken, so that approval fails closed
 * until it expires and the owner issues a new one.
 */
function acquireApprovalLock(dir, approvalId) {
  const lockPath = path.join(dir, `.${approvalId}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lockPath, 'wx'));
      return lockPath;
    } catch (err) {
      if (!isRaceError(err)) throw err;
    }
    if (Date.now() >= deadline) return null;
    Atomics.wait(lockSleepCell, 0, 0, LOCK_POLL_MS);
  }
}

function releaseApprovalLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // A lock that cannot be removed keeps its approval closed: the stricter outcome.
  }
}

function consumeWriteApproval(request, nowOrOptions, maybeOptions) {
  const { now, options } = normalizeOptionsAndNow(nowOrOptions, maybeOptions);
  const req = request && typeof request === 'object' ? request : {};
  const scan = scanCandidates(req, now, options);

  let nearest = scan.nearest;
  let nearestApprovalId = scan.nearestApprovalId;
  const note = (miss, approvalId) => {
    if (MISS_RANK[miss] > MISS_RANK[nearest]) {
      nearest = miss;
      nearestApprovalId = approvalId ?? null;
    }
  };

  for (const candidate of scan.candidates) {
    const { record, filePath } = candidate;
    const usedPath = path.join(scan.dir, `${record.approvalId}.used.json`);
    const lockPath = acquireApprovalLock(scan.dir, record.approvalId);
    if (lockPath === null) {
      note('raced', record.approvalId);
      continue;
    }
    try {
      // Re-read under the lock: another process may have spent or revoked it since the scan.
      const fresh = readApprovalRecord(filePath, record.approvalId);
      if (!fresh) {
        note(fs.existsSync(filePath) ? 'unreadable' : 'raced', record.approvalId);
        continue;
      }
      const freshMiss = evaluateRecordMismatch(fresh, req, now);
      if (freshMiss !== null) {
        note(freshMiss, fresh.approvalId);
        continue;
      }

      const updated = {
        ...fresh,
        usedCount: fresh.usedCount + 1,
        lastUsedAt: now,
        uses: [...(Array.isArray(fresh.uses) ? fresh.uses : []), buildUseEvent(req, now)],
      };
      const exhausted = updated.usedCount >= updated.maxUses;
      if (exhausted) {
        // The rename spends the token; the rewrite after it only adds the use to the audit trail.
        fs.renameSync(filePath, usedPath);
        try {
          writeJsonAtomicSync(usedPath, updated);
        } catch {
          // The rename already spent it.
        }
      } else {
        writeJsonAtomicSync(filePath, updated);
      }
      return {
        consumed: true,
        status: 'consumed',
        approvalId: updated.approvalId,
        record: cloneRecord(updated),
        usedPath: exhausted ? usedPath : null,
        filePath: exhausted ? usedPath : filePath,
        remainingUses: updated.maxUses - updated.usedCount,
        miss: null,
        nearestApprovalId: null,
      };
    } finally {
      releaseApprovalLock(lockPath);
    }
  }

  return {
    consumed: false,
    status: 'none',
    approvalId: null,
    record: null,
    usedPath: null,
    filePath: null,
    remainingUses: 0,
    miss: nearest,
    nearestApprovalId,
  };
}

function classifyFileRecordStatus(record, kind, now) {
  if (kind === 'revoked' || typeof record.revokedAt === 'number') return 'revoked';
  if (kind === 'used' || record.usedCount >= record.maxUses) return 'used';
  if (record.expiresAt <= now || record.issuedAt > now + CLOCK_SKEW_MS) return 'expired';
  return 'active';
}

function listWriteApprovals(options = {}) {
  const opts = typeof options === 'string' ? { dataRoot: options } : (options || {});
  const now = opts.now !== undefined ? opts.now : Date.now();
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    throw new Error('now must be a finite epoch millisecond number');
  }
  const dir = approvalsDirOf(opts);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }

  const includeAll = opts.includeAll === true;
  const includeExpired = includeAll || opts.includeExpired === true;
  const includeUsed = includeAll || opts.includeUsed === true;
  const includeRevoked = includeAll || opts.includeRevoked === true;
  const filterProject = readCleanString(opts.projectId, 200);
  const filterShop = readCleanString(opts.shopId, 200);

  const items = [];
  for (const name of [...names].sort()) {
    const activeMatch = ACTIVE_FILE_RE.exec(name);
    const usedMatch = activeMatch ? null : USED_FILE_RE.exec(name);
    const revokedMatch = activeMatch || usedMatch ? null : REVOKED_FILE_RE.exec(name);
    const kind = activeMatch ? 'active' : usedMatch ? 'used' : revokedMatch ? 'revoked' : null;
    const id = activeMatch?.[1] ?? usedMatch?.[1] ?? revokedMatch?.[1];
    if (!kind || !id) continue;

    const filePath = path.join(dir, name);
    const record = readApprovalRecord(filePath, id);
    if (!record) continue;
    if (filterProject && record.projectId !== filterProject) continue;
    if (filterShop && record.shopId !== filterShop) continue;

    const status = classifyFileRecordStatus(record, kind, now);
    if (status === 'expired' && !includeExpired) continue;
    if (status === 'used' && !includeUsed) continue;
    if (status === 'revoked' && !includeRevoked) continue;

    items.push({
      ...cloneRecord(record),
      status,
      remainingMs: status === 'active' ? Math.max(0, record.expiresAt - now) : 0,
      remainingUses: status === 'active' ? Math.max(0, record.maxUses - record.usedCount) : 0,
      filePath,
    });
  }

  items.sort((a, b) => {
    if (a.status === 'active' && b.status !== 'active') return -1;
    if (a.status !== 'active' && b.status === 'active') return 1;
    if (a.status === 'active') {
      if (a.expiresAt !== b.expiresAt) return a.expiresAt - b.expiresAt;
      return a.issuedAt - b.issuedAt;
    }
    return b.issuedAt - a.issuedAt;
  });

  return items;
}

function revokeWriteApproval(approvalId, options = {}) {
  const cleanId = typeof approvalId === 'string' ? approvalId.trim() : '';
  if (!APPROVAL_ID_RE.test(cleanId)) {
    return {
      revoked: false,
      status: 'invalid-id',
      approvalId: cleanId,
      revokedAt: null,
      revokedPath: null,
    };
  }
  const opts = typeof options === 'string' ? { dataRoot: options } : (options || {});
  const now = opts.now !== undefined ? opts.now : Date.now();
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    throw new Error('now must be a finite epoch millisecond number');
  }
  const reason = readOptionalCleanString(opts.reason, 'reason', 500);
  const dir = approvalsDirOf(opts);
  const activePath = path.join(dir, `${cleanId}.json`);
  const usedPath = path.join(dir, `${cleanId}.used.json`);
  const revokedPath = path.join(dir, `${cleanId}.revoked.json`);

  if (!fs.existsSync(dir)) {
    return { revoked: false, status: 'not-found', approvalId: cleanId, revokedAt: null, revokedPath: null };
  }
  const lockPath = acquireApprovalLock(dir, cleanId);
  if (lockPath === null) {
    throw new Error(`write approval ${cleanId} is locked by another process; retry the revoke`);
  }
  try {
    fs.renameSync(activePath, revokedPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      if (fs.existsSync(revokedPath)) {
        return { revoked: false, status: 'already-revoked', approvalId: cleanId, revokedAt: null, revokedPath };
      }
      if (fs.existsSync(usedPath)) {
        return { revoked: false, status: 'already-used', approvalId: cleanId, revokedAt: null, revokedPath: null };
      }
      return { revoked: false, status: 'not-found', approvalId: cleanId, revokedAt: null, revokedPath: null };
    }
    throw err;
  } finally {
    releaseApprovalLock(lockPath);
  }

  const existing = readApprovalRecord(revokedPath, cleanId);
  if (existing) {
    const updated = {
      ...existing,
      revokedAt: now,
      revokedReason: reason,
    };
    try {
      fs.writeFileSync(revokedPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    } catch {
      // Rename already revoked the active token.
    }
  }

  return {
    revoked: true,
    status: 'revoked',
    approvalId: cleanId,
    revokedAt: now,
    revokedPath,
  };
}

function quoteCliArg(value) {
  const str = String(value);
  if (/^[A-Za-z0-9_.:/@*+-]+$/.test(str)) return str;
  return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function pendingApprovalPreview(request = {}) {
  const req = request && typeof request === 'object' ? request : {};
  const projectId = readCleanString(req.projectId, 200);
  const shopId = readCleanString(req.shopId, 200);
  const environment = readCleanString(req.environment, 64);
  const actorId = readCleanString(req.actorId, 200);
  const capability = readCleanString(req.capability, 120);
  const { targetHost, targetPath } = extractTargetFromRequest(req);
  const targetPathPrefix =
    normalizePathPrefix(req.targetPathPrefix) ??
    targetPath;
  const themeId = req.themeId == null ? null : readCleanString(String(req.themeId), 100);
  const sheetId = readCleanString(req.sheetId, 200);
  const reason = readCleanString(req.reason, 500);

  const minutesRaw = req.minutes !== undefined ? Number(req.minutes) : DEFAULT_TTL_MINUTES;
  const suggestedTtlMinutes =
    Number.isFinite(minutesRaw) && minutesRaw > 0 && minutesRaw <= MAX_TTL_MINUTES
      ? minutesRaw
      : DEFAULT_TTL_MINUTES;
  const usesRaw = req.maxUses !== undefined ? Number(req.maxUses) : req.uses !== undefined ? Number(req.uses) : DEFAULT_MAX_USES;
  const suggestedMaxUses =
    Number.isInteger(usesRaw) && usesRaw >= 1 && usesRaw <= MAX_USES_LIMIT
      ? usesRaw
      : DEFAULT_MAX_USES;

  const args = [
    'node',
    'scripts/antifan-approve-write.mjs',
    'issue',
    '--project',
    quoteCliArg(projectId || '<projectId>'),
    '--shop',
    quoteCliArg(shopId || '<shopId>'),
  ];
  if (capability) args.push('--capability', quoteCliArg(capability));
  if (targetHost) args.push('--host', quoteCliArg(targetHost));
  if (targetPathPrefix) args.push('--path-prefix', quoteCliArg(targetPathPrefix));
  if (themeId) args.push('--theme', quoteCliArg(themeId));
  if (sheetId) args.push('--sheet', quoteCliArg(sheetId));
  if (actorId) args.push('--actor', quoteCliArg(actorId));
  if (environment) args.push('--environment', quoteCliArg(environment));
  if (reason) args.push('--reason', quoteCliArg(reason));
  args.push('--minutes', String(suggestedTtlMinutes), '--uses', String(suggestedMaxUses));

  const cliCommand = args.join(' ');
  const parts = [
    `project=${projectId || '<missing>'}`,
    `shop=${shopId || '<missing>'}`,
    `capability=${capability || '*'}`,
  ];
  if (environment) parts.push(`env=${environment}`);
  if (targetHost) parts.push(`host=${targetHost}`);
  if (targetPathPrefix) parts.push(`path=${targetPathPrefix}`);
  if (themeId) parts.push(`theme=${themeId}`);
  if (sheetId) parts.push(`sheet=${sheetId}`);
  if (actorId) parts.push(`actor=${actorId}`);

  const summary = `Production write requires owner approval (${parts.join(', ')})`;
  const scope = {
    projectId,
    shopId,
    environment,
    actorId,
    capability,
    targetHost,
    targetPathPrefix,
    themeId,
    sheetId,
  };

  return {
    code: 'PROD_WRITE_CONFIRMATION_REQUIRED',
    summary,
    scope,
    reason,
    suggestedTtlMinutes,
    suggestedMaxUses,
    cliCommand,
    uiPayload: {
      title: 'Duyệt thao tác ghi Production',
      summary,
      scope,
      reason,
      suggestedTtlMinutes,
      suggestedMaxUses,
      cliCommand,
    },
  };
}

const WRITE_APPROVAL_STORE_RE = /write-approvals/i;
const WRITE_APPROVAL_CLI_RE = /antifan-approve-write/i;

/**
 * True when `text` (a shell command, eval snippet, or file path) references the
 * write-approvals store or CLI script. Reused by OMP hooks to block self-approval.
 */
function namesWriteApprovalStore(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  const plain = text.replace(/["'`^]/g, '');
  return [text, plain].some(
    (candidate) =>
      WRITE_APPROVAL_STORE_RE.test(candidate) || WRITE_APPROVAL_CLI_RE.test(candidate),
  );
}

module.exports = {
  WRITE_APPROVAL_SCHEMA,
  WRITE_APPROVAL_DIR_NAME,
  DEFAULT_TTL_MINUTES,
  DEFAULT_TTL_MS,
  MAX_TTL_MINUTES,
  MAX_TTL_MS,
  DEFAULT_MAX_USES,
  MAX_USES_LIMIT,
  CLOCK_SKEW_MS,
  MAX_SCANNED,
  APPROVAL_ID_RE,
  CAPABILITY_GROUPS,
  WRITE_APPROVAL_SELF_CODE,
  WRITE_APPROVAL_SELF_REASON,
  validateDataRootPath,
  resolveDataRoot,
  approvalsDirOf,
  approvalFilePathOf,
  normalizeTargetHost,
  normalizePathPrefix,
  capabilityMatches,
  issueWriteApproval,
  findMatchingApproval,
  consumeWriteApproval,
  listWriteApprovals,
  revokeWriteApproval,
  pendingApprovalPreview,
  namesWriteApprovalStore,
};
