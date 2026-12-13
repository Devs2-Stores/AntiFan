// Core: local-first evidence/provenance store over node:sqlite.
// Invariants: no auto-promotion; claims always carry evidence anchors;
// restricted sources never leak into packs; conflicts stay unresolved.

import { DatabaseSync, type StatementSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DDL, MIGRATIONS, SCHEMA_VERSION, PLATFORM_BACKFILL_SQL, POST_SCHEMA_SQL, NAMESPACE_BACKFILL_SQL, CORE_NAMESPACES, CoreNamespace, KNOWN_PLATFORMS } from './schema.js';
import { buildFtsTerms, compileCoverageTerms, contentCoverage, contentCoverageCompiled, foldTerm, ftsExpression } from './terms.js';
import { defaultRedactionConfig, sanitizeJson, sanitizeText } from './privacy.js';
export { CORE_NAMESPACES, CoreNamespace };

const id = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 20);
const uuid = () => crypto.randomUUID();
const now = () => new Date().toISOString();

/**
 * Stamp written to `PRAGMA user_version` once a store has been fully prepared: DDL applied,
 * migrations run, backfills done and principles consolidated. It is derived from the text of
 * everything the preparation executes, so any schema or migration change yields a new stamp and
 * the next open prepares the store again. A store carrying the current stamp is opened without
 * a single write — every proxy and the desktop app open the same file, and the preparation
 * (a WAL commit plus a scan of every principle) used to cost several hundred ms per open.
 * Bump PREPARE_REV when the preparation itself changes in a way the SQL text does not show.
 */
const PREPARE_REV = 1;
const PREPARED_STAMP = (() => {
  const h = crypto.createHash('sha1');
  h.update(`${PREPARE_REV}|${SCHEMA_VERSION}|`);
  h.update(DDL);
  h.update(POST_SCHEMA_SQL);
  h.update(PLATFORM_BACKFILL_SQL);
  h.update(NAMESPACE_BACKFILL_SQL);
  h.update(JSON.stringify(MIGRATIONS));
  return (h.digest().readUInt32BE(0) & 0x7fffffff) || 1;
})();
// §3 Zero Silent Skip: an artifact is terminal only when it reached a real
// analyzed/excluded state. BLOCKED is terminal only with a recorded reason.
const TERMINAL_DISPOSITIONS = new Set(['ANALYZED_NO_CLAIM', 'ANALYZED_WITH_CLAIMS', 'EXCLUDED']);
const CONFLICT_CLASSIFICATIONS = new Set(['GENERAL_RULE', 'CONTEXTUAL_RULE', 'LEGACY_RULE', 'EXCEPTION', 'CONFLICTED', 'UNRESOLVED']);

/** Whitespace-insensitive statement key: the same sentence re-extracted from
 *  another unit differs only in spacing/line-wrap, never in what it asserts. */
const normalizeStatement = (s: unknown): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');

/** Gate-canonical principle key: trim + lowercase + collapse whitespace —
 *  identical to the predicate checkPhaseGate('principles') uses, so the hash
 *  column and the gate agree on identity by construction. */
const normalizePrinciple = (s: unknown): string => (typeof s === 'string' ? s.trim().toLowerCase().replace(/\s+/g, ' ') : '');
const principleHash = (statement: string): string => crypto.createHash('sha1').update(normalizePrinciple(statement)).digest('hex');
/** A principle's provenance as one flat list: `source`, then `derivedFrom`,
 *  which holds either a plain string or a JSON list (merges and
 *  consolidation write lists). Flattening both shapes keeps a re-merge from
 *  nesting a JSON blob inside the list. */
const principleAnchors = (source: string | null, derivedFrom: string | null): string[] => {
  const out: string[] = source ? [source] : [];
  if (derivedFrom) {
    try {
      const parsed: unknown = JSON.parse(derivedFrom);
      if (Array.isArray(parsed)) out.push(...parsed.filter((x): x is string => typeof x === 'string' && x !== ''));
      else if (typeof parsed === 'string') { if (parsed !== '') out.push(parsed); }
      else out.push(derivedFrom);
    } catch {
      out.push(derivedFrom);
    }
  }
  return out;
};
/** The one stored shape of `derivedFrom`: the de-duplicated anchor list,
 *  `source` included. Inserts, merges and consolidation all write this, so a
 *  row they produced is already what the next open's consolidation computes. */
const canonicalDerivedFrom = (anchors: string[]): string => JSON.stringify([...new Set(anchors)]);

// ---- closed vocabularies (CM-06) ------------------------------------------------
// `confidence` says how the fact was obtained, `authority` says who/what vouches
// for it. SQLite cannot CHECK an existing column, so the write paths validate.
export const CONFIDENCE_VALUES = ['observed', 'derived', 'inferred'] as const;
export type ClaimConfidence = (typeof CONFIDENCE_VALUES)[number];
export const AUTHORITY_VALUES = ['source-file', 'git-history', 'live-probe', 'adjudication', 'agent-inference', 'external-doc'] as const;
export type ClaimAuthority = (typeof AUTHORITY_VALUES)[number];
const OBSERVED_SOURCE_KINDS = new Set(['skill-md', 'doc-section', 'plan-doc', 'git-commit', 'git-log', 'filename-signal', 'extract/commerce-tools', 'manifest']);
export function assertConfidence(v: unknown): ClaimConfidence {
  if (typeof v === 'string' && (CONFIDENCE_VALUES as readonly string[]).includes(v)) return v as ClaimConfidence;
  throw new Error(`invalid confidence ${String(v)}; must be one of ${CONFIDENCE_VALUES.join('|')}`);
}
export function assertAuthority(v: unknown): ClaimAuthority {
  if (typeof v === 'string' && (AUTHORITY_VALUES as readonly string[]).includes(v)) return v as ClaimAuthority;
  throw new Error(`invalid authority ${String(v)}; must be one of ${AUTHORITY_VALUES.join('|')}`);
}
/** Lenient import path: legacy free text folds into the closed set ('HIGH' -> observed, anything else by source kind). */
export function confidenceForImport(raw: unknown, sourceKind: unknown): ClaimConfidence {
  if (typeof raw === 'string') {
    const v = raw.trim();
    if ((CONFIDENCE_VALUES as readonly string[]).includes(v)) return v as ClaimConfidence;
    if (v.toUpperCase() === 'HIGH') return 'observed';
  }
  return typeof sourceKind === 'string' && OBSERVED_SOURCE_KINDS.has(sourceKind) ? 'observed' : 'inferred';
}
export function authorityForSourceKind(sourceKind: unknown): ClaimAuthority {
  if (sourceKind === 'adjudication') return 'adjudication';
  if (sourceKind === 'git-commit' || sourceKind === 'git-log') return 'git-history';
  if (sourceKind === 'archetype-classification' || sourceKind === 'platform-inference') return 'agent-inference';
  return 'source-file';
}

// ---- reinforcement (CM-02) --------------------------------------------------------
// Reinforcement is earned by a verified outcome or receipt, never by bare
// injection (that would be rich-get-richer); injection only moves lastSeen.
const MAX_REINFORCEMENT_HISTORY = 10;
const REINFORCE_DECAY = 0.5;
export const REINFORCE_REASONS = ['outcome', 'receipt', 'manual'] as const;
const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);
const parseDays = (raw: unknown): string[] => {
  if (typeof raw !== 'string' || raw === '') return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
};
const envNumber = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

// ---- unknowns registry (CM-11) ----------------------------------------------------
export type UnknownErrorReason = 'not-found' | 'revision-conflict' | 'invalid-transition' | 'invalid-evidence' | 'invalid-relation' | 'invalid-input';
export class UnknownRegistryError extends Error {
  constructor(readonly reason: UnknownErrorReason, message: string) {
    super(`${reason}: ${message}`);
    this.name = 'UnknownRegistryError';
  }
}
export const UNKNOWN_STATUSES = ['open', 'investigating', 'blocked', 'contradicted', 'resolved'] as const;
export type UnknownStatus = (typeof UNKNOWN_STATUSES)[number];
export const UNKNOWN_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export type UnknownSeverity = (typeof UNKNOWN_SEVERITIES)[number];
const UNKNOWN_RELATIONS = ['depends-on', 'related-to', 'contradicts'] as const;
const UNKNOWN_DISPOSITIONS = ['verified', 'withdrawn', 'out-of-scope'] as const;
export interface UnknownResolution { disposition: (typeof UNKNOWN_DISPOSITIONS)[number]; rationale?: string; evidenceIds?: string[] }
export interface UnknownRelation { type: (typeof UNKNOWN_RELATIONS)[number]; unknownId: string }
export interface UnknownRecord {
  unknownId: string; domain: string; question: string; scopeKey: string | null; platform: string | null;
  status: UnknownStatus; severity: UnknownSeverity; requiredAuthority: string | null; requiredConfidence: string;
  supporting: string[]; contradicting: string[]; probes: Array<{ operation: string; rationale: string }>;
  relations: UnknownRelation[]; resolution: UnknownResolution | null; revision: number; createdAt: string; updatedAt: string;
}

// ---- layered retrieval (CM-10) -----------------------------------------------------
export type MemKind = 'claim' | 'candidate' | 'summary';
export interface IndexRow {
  id: string; kind: MemKind; title: string; score: number; platform: string | null; namespace: string | null;
  authority: string | null; evidenceCount: number; createdAt: string;
}
const INDEX_TITLE_MAX = 120;
const GET_MANY_DEFAULT = 50;
const MEM_PREFIX: Record<MemKind, string> = { claim: 'c:', candidate: 'k:', summary: 's:' };

export interface SessionSummaryInput {
  sessionId: string; segment?: number; projectRoot?: string; request?: string; investigated?: string;
  learned?: string; completed?: string; nextSteps?: string; notes?: string;
}

/**
 * Collapse claims that assert the same sentence, keeping the strongest row (the
 * input is already ranked) and recording how many copies it stands for. Namespace
 * is part of the key: the same words in PLATFORM_KNOWLEDGE and in
 * ANTIFAN_ENGINEERING are two different pieces of knowledge, and the corpus gate
 * counts a principle per namespace. Platforms are merged into the kept row
 * instead of splitting it, because the copies ARE the same assertion observed in
 * several contexts.
 */
function collapseDuplicateStatements<
  T extends { statement?: unknown; namespace?: unknown; unitId?: unknown; contextPlatform?: unknown },
>(claims: T[], limit: number): Array<T & { duplicateCount: number; alsoInUnitIds: string[]; contextPlatforms: string[] }> {
  const byKey = new Map<string, T & { duplicateCount: number; alsoInUnitIds: string[]; contextPlatforms: string[] }>();
  for (const claim of claims) {
    const key = `${typeof claim.namespace === 'string' ? claim.namespace : ''}|${normalizeStatement(claim.statement)}`;
    const kept = byKey.get(key);
    if (!kept) {
      byKey.set(key, Object.assign(claim, {
        duplicateCount: 1,
        alsoInUnitIds: typeof claim.unitId === 'string' ? [claim.unitId] : [],
        contextPlatforms: typeof claim.contextPlatform === 'string' ? [claim.contextPlatform] : [],
      }));
      continue;
    }
    kept.duplicateCount += 1;
    const unit = typeof claim.unitId === 'string' ? claim.unitId : null;
    if (unit && !kept.alsoInUnitIds.includes(unit) && kept.alsoInUnitIds.length < 8) kept.alsoInUnitIds.push(unit);
    const platform = typeof claim.contextPlatform === 'string' ? claim.contextPlatform : null;
    if (platform && !kept.contextPlatforms.includes(platform) && kept.contextPlatforms.length < 6) kept.contextPlatforms.push(platform);
  }
  return [...byKey.values()].slice(0, limit);
}


export interface QueryOpts {
  text?: string; platform?: string; unitId?: string; unitIds?: string[]; kind?: string; limit?: number; includeGlobal?: boolean; namespace?: CoreNamespace; scope?: string;
  /**
   * Directory names (`scratch`, `plans`) whose files must not back a claim: a claim is
   * dropped when it has evidence and EVERY anchor lives under such a directory. A claim
   * with no anchors, or with one anchor outside them, is kept.
   */
  excludeSourceDirs?: string[];
}
export interface PackOpts {
  task: string; platform?: string; unitIds?: string[]; limit?: number; sessionId?: string; includeGlobal?: boolean; namespace?: CoreNamespace; scope?: string; diagnostics?: boolean;
  /** Claims scoring below this (0..1) stay out of the pack; an empty pack is a valid answer. Default 0. */
  minScore?: number;
  excludeSourceDirs?: string[];
}
export interface PackDiagnostics {
  staleClaims: number;
  agingClaims: number;
  gapKinds: Array<{ platform: string; kind: string }>;
  /** PENDING candidates in the pack's scope: explicit units, else platform, else the whole store. */
  pendingCount: number;
  pendingTop: Array<{ candidateId: string; statement: string; createdAt: string; platform: string | null; caseTask: string | null }>;
  /** Age in days of the oldest PENDING candidate in scope (0 when none). */
  pendingOldestDays: number;
  /**
   * PENDING candidates across the whole store, ignoring the pack's scope. The
   * scoped count answers "does this task's domain owe a lesson"; this one
   * answers "is the learning loop stuck", which a scoped caller would never see.
   */
  storePendingCount: number;
  /** Age in days of the oldest PENDING candidate anywhere in the store (0 when none). */
  storePendingOldestDays: number;
  /** Store-wide debt is alert-worthy at >= ANTIFAN_CORE_PENDING_ALERT_COUNT (25) items AND oldest >= ANTIFAN_CORE_PENDING_ALERT_DAYS (3) days. */
  pendingAlert: boolean;
  /** true when no stale claims, no non-NONE gaps and no alert-worthy pending debt. Gates the bridge banner. */
  healthy: boolean;
}
export interface OutcomeInput {
  task: string; context?: string; outcome: string; verificationRef?: string; unitId?: string; platform?: string; namespace?: CoreNamespace;
  /** Packs this task consumed; links the case to the claims they actually injected (reuseMetric.outcomeLinked). */
  packIds?: string[];
  linkKind?: 'session' | 'leader-job' | 'manual';
  /** Distilled lesson; stored as the candidate statement instead of the mechanical `Outcome of ...` text. */
  lesson?: string;
  /** Candidate kind; default OUTCOME. A guidance kind is what the context bridge injects once promoted. */
  lessonKind?: LessonKind;
  /** Several lessons of one outcome: one case, one PENDING candidate each (overrides lesson/lessonKind). */
  lessons?: { kind: LessonKind; statement: string }[];
  projectRoot?: string;
}
/** Kinds a task outcome may be filed as; OUTCOME is a job record, the rest are reusable guidance. */
export const LESSON_KINDS = ['OUTCOME', 'RULE', 'WORKAROUND', 'FIX_PATTERN', 'RISK', 'PRINCIPLE', 'HIDDEN_REQUIREMENT'] as const;
export type LessonKind = (typeof LESSON_KINDS)[number];

// A regression check is a re-executable invariant over live store state.
// claim-status: claimId must hold `expect` ('LIVE' = not stale/revoked/superseded).
// case-present: claimId field carries a caseId that must still exist.
// query-hit: `text` query must return >= min rows (default 1), and when claimId
// is given that claim must be among the hits.
export interface RegressionCheck { kind: 'claim-status' | 'case-present' | 'query-hit'; claimId?: string; expect?: string; text?: string; platform?: string; min?: number; }

// Deterministic composite ranking weights (R4/R6). Positive weights sum to 1.0;
// unresolved conflicts SUBTRACT, never add. Frozen before measurement.
const RANK = { text: 0.25, evidence: 0.20, state: 0.15, platform: 0.15, namespace: 0.15, recency: 0.10, conflictPenalty: 0.10 } as const;
const TOP_SCORE_MIN_THRESHOLD = 0.30;
// Evidence anchors returned inline per claim. Ranking reads only
// min(count, 3) (claimScore) and count >= 1 (qualityCount), so a cap at or
// above 3 never changes a score; `evidenceCount` carries the true total. One
// boilerplate claim cited by hundreds of annotation files otherwise inlines
// every anchor — measured 736 rows / 176 KB in a single pack claim.
const INLINE_EVIDENCE_ANCHORS = 5;
// SQLite FTS5 bm25() returns a score <= 0 where MORE NEGATIVE is a BETTER match
// (`ORDER BY rank` ascending puts the best first). The text component runs the
// magnitude through q/(q+K) so it increases with match quality and saturates at
// 1. K is the half-saturation point, picked from the spread of bm25() values
// observed on this corpus (strong matches land near 8-16).
const BM25_HALF_SATURATION = 8;
// A row carrying no bm25 rank (rehydrated pack rows have no rank column) is
// neutral — the midpoint, not a perfect match. Scoring it as 1.0 made every
// rehydrated pack report a higher confidence than the same pack scored live.
const TEXT_NEUTRAL = 0.5;
const CONFIDENCE = { high: 0.60, medium: 0.40, low: 0.20 } as const;
// A claim is "quality" when it carries at least one evidence anchor and is not
// dragged below the noise floor by unresolved conflicts.
const QUALITY_MIN_SCORE = 0.30;
const MIN_QUALITY_CLAIMS = 2;
const STATE_SCORE: Record<string, number> = { PROMOTED: 1, ACTIVE: 0.8, OBSERVED: 0.6 };

/** Rows a list read returns when the caller names no `limit`. */
export const LIST_DEFAULT_LIMIT = 100;
/** Ceiling on one list page: platform_semantics alone holds 60k+ rows (25 MB). */
export const LIST_MAX_LIMIT = 1000;
/** Paging for the library list reads; the result stays a row array, newest first. */
export interface ListPage { limit?: number; offset?: number }
/**
 * Clamps a caller page into `LIMIT ? OFFSET ?` arguments. Unbounded list reads
 * shipped every row of the table to the agent, so a missing or oversized limit
 * is clamped instead of honoured; `offset` walks the rest.
 */
function pageArgs(page: ListPage | undefined, defaultLimit = LIST_DEFAULT_LIMIT): [number, number] {
  const rawLimit = Number(page?.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), LIST_MAX_LIMIT) : defaultLimit;
  const rawOffset = Number(page?.offset);
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
  return [limit, offset];
}
/**
 * How long a health report is reused while the store is unchanged. Health runs
 * seven gates plus corpus audit, decay and gap scans (~0.6 s warm); the bound
 * keeps the time-relative decay/temporal signals from going stale.
 */
const HEALTH_CACHE_MS = 10_000;
const SIMILAR_CANDIDATE_POOL = 5000;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_CACHE_SIZE_KIB = 16384;
const LIGHTWEIGHT_CACHE_SIZE_KIB = 4096;
const TEMP_CACHE_SIZE_KIB = 2048;
const WAL_TRUNCATE_THRESHOLD_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAINTENANCE_INTERVAL_MS = 5 * 60_000;
const INCREMENTAL_VACUUM_PAGES = 64;
const STMT_CACHE_MAX = 256;
const EVIDENCE_BATCH_CHUNK = 200;

export interface CoreOpenOpts {
  /** Open SQLite in read-only mode (also uses the lightweight 4 MiB page cache). */
  readOnly?: boolean;
  /** Use the lightweight 4 MiB page cache cap instead of 16 MiB. */
  lightweight?: boolean;
  /** Periodic idle storage maintenance interval on file-backed DBs (ms). 0 disables timer. Default 5 min. */
  maintenanceIntervalMs?: number;
  /** WAL size threshold (bytes) above which maintainStorage runs TRUNCATE checkpoint. Default 32 MiB. */
  walTruncateThresholdBytes?: number;
}

export interface StorageMaintenanceResult {
  skipped: boolean;
  reason?: 'closed' | 'memory' | 'readonly';
  walBytes: number;
  checkpointMode: 'none' | 'PASSIVE' | 'TRUNCATE';
  checkpointBusy?: number;
  checkpointLog?: number;
  checkpointCheckpointed?: number;
}
/**
 * Reuses the last result while the caller's key is unchanged and younger than
 * `ttlMs`; any key change recomputes. One slot: callers key on store state.
 */
function generationMemo<A, R>(compute: (arg: A) => R, ttlMs: number): (key: string, arg: A) => R {
  let last: { key: string; at: number; value: R } | null = null;
  return (key, arg) => {
    const now = Date.now();
    if (last && last.key === key && now - last.at < ttlMs) return last.value;
    const value = compute(arg);
    last = { key, at: now, value };
    return value;
  };
}

export class Core {
  private db: DatabaseSync;
  readonly dbPath: string;
  private readonly isMemory: boolean;
  private readonly readOnly: boolean;
  private readonly walTruncateThresholdBytes: number;
  private readonly redaction = defaultRedactionConfig();
  private stmtCache = new Map<string, StatementSync>();
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private restrictedArtifactsMemo: { gen: string; has: boolean } | null = null;

  /** The single privacy choke point: every write path routes free text through here before SQLite. */
  private clean<T>(value: T): T { return sanitizeJson(value, this.redaction); }

  /**
   * Cached prepared-statement lookup for static / low-cardinality SQL.
   * Dynamic SQL with variable-length IN lists must NOT pass through here.
   */
  private stmt(sql: string): StatementSync {
    const cached = this.stmtCache.get(sql);
    if (cached) return cached;
    const prepared = this.db.prepare(sql);
    if (this.stmtCache.size >= STMT_CACHE_MAX) {
      const oldest = this.stmtCache.keys().next().value;
      if (oldest !== undefined) this.stmtCache.delete(oldest);
    }
    this.stmtCache.set(sql, prepared);
    return prepared;
  }

  private prepareSql(sql: string, cacheable: boolean): StatementSync {
    return cacheable ? this.stmt(sql) : this.db.prepare(sql);
  }

  constructor(dbPath: string, opts: CoreOpenOpts = {}) {
    this.dbPath = dbPath;
    this.isMemory = dbPath === ':memory:' || dbPath === '';
    this.readOnly = Boolean(opts.readOnly);
    this.walTruncateThresholdBytes = typeof opts.walTruncateThresholdBytes === 'number' && Number.isFinite(opts.walTruncateThresholdBytes) && opts.walTruncateThresholdBytes >= 0
      ? opts.walTruncateThresholdBytes
      : WAL_TRUNCATE_THRESHOLD_BYTES;
    if (!this.isMemory && !this.readOnly) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = this.readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
    const cacheKiB = (this.readOnly || opts.lightweight) ? LIGHTWEIGHT_CACHE_SIZE_KIB : DEFAULT_CACHE_SIZE_KIB;
    // Connection-level pragmas: applied on every open, including the stamped fast path,
    // without touching schema state or bumping data_version.
    this.db.exec(
      `PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;
PRAGMA cache_size = -${cacheKiB};
PRAGMA temp_store = FILE;
PRAGMA temp.cache_size = -${TEMP_CACHE_SIZE_KIB};`,
    );
    const intervalMs = opts.maintenanceIntervalMs === undefined ? DEFAULT_MAINTENANCE_INTERVAL_MS : opts.maintenanceIntervalMs;
    if (!this.isMemory && !this.readOnly && Number.isFinite(intervalMs) && intervalMs > 0) {
      this.maintenanceTimer = setInterval(() => {
        if (this.closed) return;
        try { this.maintainStorage(); } catch { /* best-effort idle maintenance */ }
      }, intervalMs);
      this.maintenanceTimer.unref?.();
    }
    if (this.readOnly) return;
    const stamped = this.db.prepare('PRAGMA user_version').get();
    if (Number(stamped?.user_version) === PREPARED_STAMP) return;
    this.db.exec(DDL);
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get() as { value: string } | undefined;
    let v = row ? parseInt(row.value, 10) : SCHEMA_VERSION;
    // Each step commits together with its own version bump. Applying the DDL
    // and then recording the version separately means an interruption between
    // them leaves a half-migrated schema whose version still names the previous
    // step — the replay then dies on `duplicate column name` and the store can
    // never be opened again. SQLite DDL is transactional, so one transaction per
    // step makes the upgrade all-or-nothing.
    const readVersion = () => {
      const r = this.db.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get() as { value: string } | undefined;
      return r ? parseInt(r.value, 10) : v;
    };
    for (const m of MIGRATIONS) {
      if (v !== m.from) continue;
      // The 13->14 fold rewrites confidence in place and cannot be undone: keep a
      // consistent sibling copy of the store first (never overwritten once present).
      if (m.to === 14) this.backupBeforeFold(m.to);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        // Another process may have advanced the schema while this one waited
        // for the write lock: re-read inside the transaction, never replay.
        const current = readVersion();
        if (current !== m.from) {
          this.db.exec('ROLLBACK');
          v = current;
          continue;
        }
        this.db.exec(m.sql);
        this.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run('schemaVersion', String(m.to));
        this.db.exec('COMMIT');
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* transaction already unwound by the failed statement */
        }
        throw err;
      }
      v = m.to;
    }
    this.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run('schemaVersion', String(v));
    this.db.exec(POST_SCHEMA_SQL);
    this.consolidatePrinciples();
    this.db.exec(`PRAGMA user_version = ${PREPARED_STAMP}`);
  }

  /** `<db>.pre-v<to>.bak` via VACUUM INTO (a consistent snapshot even under WAL); skipped when present. */
  private backupBeforeFold(to: number) {
    const target = `${this.dbPath}.pre-v${to}.bak`;
    if (fs.existsSync(target)) return;
    this.db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    console.error(`[super-core] pre-migration backup written: ${target}`);
  }

  /**
   * Non-blocking storage hygiene for file-backed stores: checkpoints WAL (PASSIVE
   * normally; zero-timeout TRUNCATE when `-wal` exceeds threshold, then restores
   * busy_timeout), reclaims incremental free pages, and shrinks SQLite page cache.
   */
  maintainStorage(opts?: { walTruncateThresholdBytes?: number }): StorageMaintenanceResult {
    if (this.closed) return { skipped: true, reason: 'closed', walBytes: 0, checkpointMode: 'none' };
    if (this.isMemory) return { skipped: true, reason: 'memory', walBytes: 0, checkpointMode: 'none' };
    if (this.readOnly) {
      this.db.exec('PRAGMA shrink_memory');
      return { skipped: true, reason: 'readonly', walBytes: 0, checkpointMode: 'none' };
    }
    const threshold = typeof opts?.walTruncateThresholdBytes === 'number' && Number.isFinite(opts.walTruncateThresholdBytes) && opts.walTruncateThresholdBytes >= 0
      ? opts.walTruncateThresholdBytes
      : this.walTruncateThresholdBytes;
    let walBytes = 0;
    try {
      walBytes = fs.statSync(`${this.dbPath}-wal`).size;
    } catch {
      walBytes = 0;
    }
    let checkpointMode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE';
    let cpRow: { busy?: number; log?: number; checkpointed?: number } | undefined;
    if (walBytes > threshold) {
      checkpointMode = 'TRUNCATE';
      this.db.exec('PRAGMA busy_timeout = 0');
      try {
        cpRow = this.stmt('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
      } catch {
        cpRow = { busy: 1 };
      } finally {
        this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
      }
    } else {
      cpRow = this.stmt('PRAGMA wal_checkpoint(PASSIVE)').get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
    }
    this.db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES})`);
    this.db.exec('PRAGMA shrink_memory');
    return {
      skipped: false,
      walBytes,
      checkpointMode,
      checkpointBusy: typeof cpRow?.busy === 'number' ? cpRow.busy : undefined,
      checkpointLog: typeof cpRow?.log === 'number' ? cpRow.log : undefined,
      checkpointCheckpointed: typeof cpRow?.checkpointed === 'number' ? cpRow.checkpointed : undefined,
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    this.stmtCache.clear();
    this.db.close();
  }

  /**
   * Backfill statementHash and collapse duplicate normalized statements.
   * Runs after every open: for each duplicate group keep the earliest row
   * that carries an anchor; fold every row's anchors (source + derivedFrom)
   * into the keeper's derivedFrom as a JSON list so per-unit provenance
   * survives dedupe — including provenance a prior merge already folded in.
   * Only rows whose hash or derivedFrom actually change are written, so a
   * clean store opens without a write transaction. Then create the UNIQUE
   * index — deferred to here because it can only exist once the table is clean.
   */
  private consolidatePrinciples() {
    type PrincipleRow = { principleId: string; statement: string; source: string | null; derivedFrom: string | null; statementHash: string | null };
    const rows = this.db.prepare('SELECT principleId, statement, source, derivedFrom, statementHash FROM principles ORDER BY createdAt ASC').all() as PrincipleRow[];
    const keep = new Map<string, { row: PrincipleRow; anchored: boolean; sources: string[] }>();
    const drop: string[] = [];
    for (const r of rows) {
      const h = principleHash(r.statement);
      const anchors = principleAnchors(r.source, r.derivedFrom);
      const cur = keep.get(h);
      if (!cur) {
        keep.set(h, { row: r, anchored: anchors.length > 0, sources: anchors });
        continue;
      }
      cur.sources.push(...anchors);
      // Prefer an anchored keeper; earliest createdAt wins on ties (rows
      // arrive in ascending order, so only replace when current is bare).
      if (!cur.anchored && anchors.length > 0) {
        drop.push(cur.row.principleId);
        cur.row = r;
        cur.anchored = true;
      } else {
        drop.push(r.principleId);
      }
    }
    const updates: Array<[string, string, string]> = [];
    for (const [h, k] of keep) {
      const derivedFrom = canonicalDerivedFrom(k.sources);
      if (k.row.statementHash !== h || k.row.derivedFrom !== derivedFrom) updates.push([h, derivedFrom, k.row.principleId]);
    }
    if (updates.length || drop.length) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const upd = this.db.prepare('UPDATE principles SET statementHash = ?, derivedFrom = ? WHERE principleId = ?');
        for (const u of updates) upd.run(...u);
        const del = this.db.prepare('DELETE FROM principles WHERE principleId = ?');
        for (const p of drop) del.run(p);
        this.db.exec('COMMIT');
      } catch (err) {
        try { this.db.exec('ROLLBACK'); } catch { /* unwound */ }
        throw err;
      }
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_principles_statementhash ON principles(statementHash)');
  }

  stats() {
    const row = this.stmt(
      `SELECT
        (SELECT COUNT(*) FROM artifacts) AS artifacts,
        (SELECT COUNT(*) FROM claims) AS claims,
        (SELECT COUNT(*) FROM evidence) AS evidence,
        (SELECT COUNT(*) FROM units) AS units,
        (SELECT COUNT(*) FROM skills) AS skills,
        (SELECT COUNT(*) FROM lineage) AS lineage,
        (SELECT COUNT(*) FROM conflicts) AS conflicts,
        (SELECT COUNT(*) FROM cases) AS cases,
        (SELECT COUNT(*) FROM candidates) AS candidates,
        (SELECT COUNT(*) FROM adjudications) AS adjudications,
        (SELECT COUNT(*) FROM releases) AS releases,
        (SELECT COUNT(*) FROM receipts) AS receipts,
        (SELECT COUNT(*) FROM packs) AS packs,
        (SELECT COUNT(*) FROM observations) AS observations,
        (SELECT COUNT(*) FROM experience_nodes) AS experienceNodes,
        (SELECT COUNT(*) FROM experience_edges) AS experienceEdges,
        (SELECT COUNT(*) FROM anti_patterns) AS antiPatterns,
        (SELECT COUNT(*) FROM workarounds) AS workarounds,
        (SELECT COUNT(*) FROM fix_patterns) AS fixPatterns,
        (SELECT COUNT(*) FROM corpus_audit) AS corpusAudits,
        (SELECT COUNT(*) FROM phase_gates) AS phaseGates,
        (SELECT COUNT(*) FROM regressions) AS regressions,
        (SELECT COUNT(*) FROM principles) AS principles,
        (SELECT COUNT(*) FROM hidden_requirements) AS hiddenRequirements,
        (SELECT COUNT(*) FROM commercial_intel) AS commercialIntel,
        (SELECT COUNT(*) FROM tool_intel) AS toolIntel,
        (SELECT COUNT(*) FROM archetypes) AS archetypes,
        (SELECT COUNT(*) FROM platform_semantics) AS platformSemantics,
        (SELECT COUNT(*) FROM practice_parity) AS practiceParity,
        (SELECT COUNT(*) FROM skill_versions) AS skillVersions`,
    ).get() as Record<string, number>;
    return {
      artifacts: Number(row.artifacts), claims: Number(row.claims), evidence: Number(row.evidence),
      units: Number(row.units), skills: Number(row.skills), lineage: Number(row.lineage),
      conflicts: Number(row.conflicts), cases: Number(row.cases), candidates: Number(row.candidates),
      adjudications: Number(row.adjudications), releases: Number(row.releases), receipts: Number(row.receipts),
      packs: Number(row.packs), observations: Number(row.observations),
      experienceNodes: Number(row.experienceNodes), experienceEdges: Number(row.experienceEdges),
      antiPatterns: Number(row.antiPatterns), workarounds: Number(row.workarounds), fixPatterns: Number(row.fixPatterns),
      corpusAudits: Number(row.corpusAudits), phaseGates: Number(row.phaseGates), regressions: Number(row.regressions),
      principles: Number(row.principles), hiddenRequirements: Number(row.hiddenRequirements),
      commercialIntel: Number(row.commercialIntel), toolIntel: Number(row.toolIntel),
      archetypes: Number(row.archetypes), platformSemantics: Number(row.platformSemantics),
      practiceParity: Number(row.practiceParity), skillVersions: Number(row.skillVersions),
    };
  }

  // ---- import --------------------------------------------------------------
  importScout(reportsDir: string) {
    const ins = {
      unit: this.stmt('INSERT OR REPLACE INTO units(unitId,rootId,relPath,kind,disposition,parentId,markers,dossierPath) VALUES (?,?,?,?,?,?,?,?)'),
      artifact: this.stmt('INSERT OR REPLACE INTO artifacts(entryId,unitId,rootId,relPath,absPath,type,size,mtime,sha256,contentPolicy,disposition,reason,coverage,observedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'),
      conflict: this.stmt(`INSERT INTO conflicts(id,kind,subject,positionsJson,state,classification,note,platform,unitId) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
          kind=excluded.kind, subject=excluded.subject, positionsJson=excluded.positionsJson,
          state=CASE WHEN conflicts.state='RESOLVED' THEN 'RESOLVED' ELSE excluded.state END,
          classification=COALESCE(conflicts.classification, excluded.classification),
          note=COALESCE(conflicts.note, excluded.note),
          platform=COALESCE(conflicts.platform, excluded.platform),
          unitId=COALESCE(conflicts.unitId, excluded.unitId)`),
      ftsDel: this.stmt('DELETE FROM claims_fts WHERE rowid = (SELECT rowid FROM claims WHERE claimId = ?)'),
      fts: this.stmt('INSERT INTO claims_fts(rowid,statement,kind,unitId,claimId) VALUES ((SELECT rowid FROM claims WHERE claimId=?),?,?,?,?)'),
      evidence: this.stmt('INSERT OR REPLACE INTO evidence(id,claimId,entryId,revision,path,anchor) VALUES (?,?,?,?,?,?)'),
      skill: this.stmt('INSERT OR REPLACE INTO skills(skillId,name,namespace,rootId,location,akDisposition,analysisState,unitId) VALUES (?,?,?,?,?,?,?,?)'),
      skillSurface: this.stmt('UPDATE skills SET surfaceJson = ? WHERE skillId = ?'),
      lineage: this.stmt('INSERT OR REPLACE INTO lineage(id,kind,subject,evidence,strength,membersJson) VALUES (?,?,?,?,?,?)'),
      // Upsert claims but never resurrect an operator-set terminal status
      // (REVOKED / SUPERSEDED / STALE_SOURCE_CHANGED) back to OBSERVED on re-import.
      claim: this.stmt(`INSERT INTO claims(claimId,unitId,statement,kind,status,extractorVersion,contextPlatform,contextVersion,createdAt,confidence,validFrom,validUntil,sourceKind,subject,namespace,authority) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(claimId) DO UPDATE SET
          unitId=excluded.unitId, statement=excluded.statement, kind=excluded.kind,
          extractorVersion=excluded.extractorVersion, contextPlatform=excluded.contextPlatform,
          contextVersion=excluded.contextVersion, confidence=excluded.confidence,
          validFrom=excluded.validFrom, validUntil=excluded.validUntil,
          sourceKind=excluded.sourceKind, subject=excluded.subject,
          namespace=COALESCE(excluded.namespace, claims.namespace),
          authority=COALESCE(excluded.authority, claims.authority),
          status=CASE WHEN claims.status IN ('REVOKED','SUPERSEDED','STALE_SOURCE_CHANGED','PROMOTED') THEN claims.status ELSE excluded.status END`),
      decision: this.stmt('INSERT OR REPLACE INTO decisions(decisionId,unitId,statement,context,alternatives,chosen,evidenceJson,problem,tradeoffs,outcome,confidence,platform,createdAt,namespace) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'),
      dependency: this.stmt('INSERT OR REPLACE INTO dependencies(id,fromUnitId,toUnitId,kind,evidenceJson) VALUES (?,?,?,?,?)'),
      principle: this.stmt('INSERT OR IGNORE INTO principles(principleId,statement,source,derivedFrom,status,createdAt,statementHash) VALUES (?,?,?,?,?,?,?)'),
    };
    let skippedLines = 0;
    let unanchoredPrinciples = 0;
    const jsonl = (f: string) => fs.existsSync(f)
      ? fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return this.clean(JSON.parse(l)); } catch { skippedLines++; return null; } }).filter(Boolean)
      : [];
    // Prepares the statement once and runs it per JSONL line; `row` lists the
    // bind values in the column order of `sql`.
    const loadJsonl = (file: string, sql: string, row: (l: Record<string, unknown>) => unknown[]) => {
      const stmt = this.stmt(sql);
      for (const l of jsonl(path.join(reportsDir, file))) stmt.run(...row(l) as never[]);
    };

    this.db.exec('BEGIN');
    try {
      // units + register
      const register = JSON.parse(fs.readFileSync(path.join(reportsDir, 'project-register.json'), 'utf8'));
      for (const u of register.units) {
        ins.unit.run(u.unitId, u.rootId, u.relPath, u.kind, u.disposition, u.parentId ?? null, JSON.stringify(u.markers ?? []), `reports/units/${u.unitId}/dossier.md`);
      }
      // skills
      const skills = JSON.parse(fs.readFileSync(path.join(reportsDir, 'skills-register.json'), 'utf8'));
      for (const s of skills.skills) {
        ins.skill.run(s.skillId, s.name, s.namespace ?? null, s.rootId, s.location, s.akDisposition, s.analysisState ?? null, s.unitId ?? null);
        if (s.surfaceJson !== undefined) {
          ins.skillSurface.run(JSON.stringify(s.surfaceJson ?? null), s.skillId);
        }
      }
      // lineage + conflicts. Conflict scope: explicit unitId/platform from the
      // ledger wins; otherwise unitId is derived when positionsJson resolves to
      // exactly one unit via skills. Platform is backfilled post-import once
      // claims exist (PLATFORM_BACKFILL_SQL).
      const skillUnit: Record<string, string> = {};
      for (const s of this.stmt('SELECT skillId, unitId FROM skills WHERE unitId IS NOT NULL').all() as Array<{ skillId: string; unitId: string }>) {
        skillUnit[s.skillId] = s.unitId;
      }
      for (const l of jsonl(path.join(reportsDir, 'lineage.jsonl'))) {
        ins.lineage.run(l.id, l.kind, l.name ?? l.base ?? l.sha256 ?? null, l.evidence ?? null, l.strength ?? null, JSON.stringify(l.units ?? l.locations ?? l.paths ?? []));
      }
      for (const c of jsonl(path.join(reportsDir, 'conflicts.jsonl'))) {
        const posUnits = new Set<string>();
        for (const p of (c.positions ?? []) as Array<{ skillId?: string }>) {
          const u = p?.skillId ? skillUnit[p.skillId] : undefined;
          if (u) posUnits.add(u);
        }
        const cUnit = c.unitId ?? (posUnits.size === 1 ? [...posUnits][0] : null);
        ins.conflict.run(c.id, c.kind, c.subject ?? null, JSON.stringify(c.positions ?? []), c.state ?? 'UNRESOLVED', c.classification ?? null, c.note ?? null, c.platform ?? null, cUnit);
      }
      // v4: new JSONL types
      loadJsonl('experience-nodes.jsonl', 'INSERT OR REPLACE INTO experience_nodes(nodeId,kind,refId,label,context,createdAt) VALUES (?,?,?,?,?,?)',
        (l) => [l.nodeId ?? `exp-${uuid()}`, l.kind, l.refId ?? null, l.label ?? null, l.context ?? null, l.createdAt ?? now()]);
      loadJsonl('experience-edges.jsonl', 'INSERT OR REPLACE INTO experience_edges(edgeId,fromNodeId,toNodeId,kind,evidence,createdAt) VALUES (?,?,?,?,?,?)',
        (l) => [l.edgeId ?? `edge-${uuid()}`, l.fromNodeId, l.toNodeId, l.kind, l.evidence ?? null, l.createdAt ?? now()]);
      loadJsonl('anti-patterns.jsonl', 'INSERT OR REPLACE INTO anti_patterns(patternId,name,whatNotToDo,symptoms,evidence,affectedPlatform,replacement,status,createdAt) VALUES (?,?,?,?,?,?,?,?,?)',
        (l) => [l.patternId ?? `ap-${uuid()}`, l.name, l.whatNotToDo ?? null, l.symptoms ?? null, l.evidence ?? null, l.affectedPlatform ?? null, l.replacement ?? null, l.status ?? 'OBSERVED', l.createdAt ?? now()]);
      loadJsonl('workarounds.jsonl', 'INSERT OR REPLACE INTO workarounds(workaroundId,problem,condition,solution,reason,platform,version,evidence,stillValid,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?)',
        (l) => [l.workaroundId ?? `wa-${uuid()}`, l.problem, l.condition ?? null, l.solution ?? null, l.reason ?? null, l.platform ?? null, l.version ?? null, l.evidence ?? null, l.stillValid ?? 1, l.createdAt ?? now()]);
      loadJsonl('fix-patterns.jsonl', 'INSERT OR REPLACE INTO fix_patterns(fixId,before,after,why,evidence,lesson,platform,createdAt) VALUES (?,?,?,?,?,?,?,?)',
        (l) => [l.fixId ?? `fix-${uuid()}`, l.before ?? null, l.after ?? null, l.why ?? null, l.evidence ?? null, l.lesson ?? null, l.platform ?? null, l.createdAt ?? now()]);
      for (const l of jsonl(path.join(reportsDir, 'principles.jsonl'))) {
        // Content-addressed insert: a repeat of the same normalized sentence
        // merges its provenance into the existing row instead of stacking a
        // duplicate. `changes > 0` means a new hash was written.
        const src = typeof l.source === 'string' && l.source.trim() !== '' ? l.source.trim() : null;
        const df = typeof l.derivedFrom === 'string' ? l.derivedFrom : Array.isArray(l.derivedFrom) ? JSON.stringify(l.derivedFrom) : null;
        // A line with no provenance would fail the `principles` gate; skip and
        // count it instead of aborting the whole import (same rule as recordPrinciple).
        if (principleAnchors(src, df).length === 0) { unanchoredPrinciples++; continue; }
        const res = ins.principle.run(l.principleId ?? `prin-${uuid()}`, l.statement, src, canonicalDerivedFrom(principleAnchors(src, df)), l.status ?? 'OBSERVED', l.createdAt ?? now(), principleHash(l.statement));
        if (res.changes === 0) {
          this.mergePrincipleProvenance(l.statement, src, df);
        }
      }
      loadJsonl('hidden-requirements.jsonl', 'INSERT OR REPLACE INTO hidden_requirements(reqId,task,explicitReq,inferredReq,likelihood,evidence,createdAt) VALUES (?,?,?,?,?,?,?)',
        (l) => [l.reqId ?? `req-${uuid()}`, l.task, l.explicitReq ?? null, l.inferredReq ?? null, l.likelihood ?? null, l.evidence ?? null, l.createdAt ?? now()]);
      loadJsonl('commercial-intel.jsonl', 'INSERT OR REPLACE INTO commercial_intel(intelId,taskType,quote,scope,estimate,actual,risk,revisionCount,createdAt) VALUES (?,?,?,?,?,?,?,?,?)',
        (l) => [l.intelId ?? `ci-${uuid()}`, l.taskType, l.quote ?? null, l.scope ?? null, l.estimate ?? null, l.actual ?? null, l.risk ?? null, l.revisionCount ?? null, l.createdAt ?? now()]);
      loadJsonl('tool-intel.jsonl', 'INSERT OR REPLACE INTO tool_intel(toolId,name,problemSolved,workflowStage,inputs,outputs,failureModes,timeSaved,maintenanceCost,roi,usageFrequency,status,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        (l) => [l.toolId ?? `tool-${uuid()}`, l.name, l.problemSolved ?? null, l.workflowStage ?? null, l.inputs ?? null, l.outputs ?? null, l.failureModes ?? null, l.timeSaved ?? null, l.maintenanceCost ?? null, l.roi ?? null, l.usageFrequency ?? null, l.status ?? 'OBSERVED', l.createdAt ?? now()]);
      loadJsonl('archetypes.jsonl', 'INSERT OR REPLACE INTO archetypes(archetypeId,name,platform,maturityLevel,evidenceJson,createdAt) VALUES (?,?,?,?,?,?)',
        (l) => [l.archetypeId ?? `arch-${uuid()}`, l.name, l.platform ?? null, l.maturityLevel ?? null, JSON.stringify(l.evidence ?? []), l.createdAt ?? now()]);
      loadJsonl('platform-semantics.jsonl', 'INSERT OR REPLACE INTO platform_semantics(semanticId,platform,semanticRole,propertyName,cssFact,semanticTruth,evidence,createdAt) VALUES (?,?,?,?,?,?,?,?)',
        (l) => [l.semanticId ?? `sem-${uuid()}`, l.platform, l.semanticRole, l.propertyName ?? null, l.cssFact ?? null, l.semanticTruth ?? null, l.evidence ?? null, l.createdAt ?? now()]);
      loadJsonl('practice-parity.jsonl', 'INSERT OR REPLACE INTO practice_parity(parityId,practice,declared,observed,gap,evidence,createdAt) VALUES (?,?,?,?,?,?,?)',
        (l) => [l.parityId ?? `pp-${uuid()}`, l.practice, l.declared ?? null, l.observed ?? null, l.gap ?? null, l.evidence ?? null, l.createdAt ?? now()]);
      loadJsonl('skill-versions.jsonl', 'INSERT OR REPLACE INTO skill_versions(versionId,skillId,version,failure,fix,production,createdAt) VALUES (?,?,?,?,?,?,?)',
        (l) => [l.versionId ?? `sv-${uuid()}`, l.skillId, l.version ?? null, l.failure ?? null, l.fix ?? null, l.production ?? null, l.createdAt ?? now()]);
      for (const d of jsonl(path.join(reportsDir, 'decisions.jsonl'))) {
        ins.decision.run(d.decisionId, d.unitId, d.statement, d.context ?? null, d.alternatives ?? null, d.chosen ?? null, JSON.stringify(d.evidence ?? []), d.problem ?? null, d.tradeoffs ?? null, d.outcome ?? null, d.confidence ?? null, d.platform ?? null, d.createdAt ?? now(), d.namespace ?? (d.platform ? 'PLATFORM_KNOWLEDGE' : null));
      }
      for (const d of jsonl(path.join(reportsDir, 'dependencies.jsonl'))) {
        ins.dependency.run(d.id, d.fromUnitId, d.toUnitId, d.kind ?? 'depends-on', JSON.stringify(d.evidence ?? []));
      }
      // per-unit ledgers + claims
      const unitsDir = path.join(reportsDir, 'units');
      const unitRoot: Record<string, string> = {};
      for (const u of register.units as Array<{ unitId: string; rootId: string }>) unitRoot[u.unitId] = u.rootId;
      if (fs.existsSync(unitsDir)) {
        for (const uid of fs.readdirSync(unitsDir)) {
          const ud = path.join(unitsDir, uid);
          if (!fs.statSync(ud).isDirectory()) continue;
          const unitIsAntifan = this.isAntifanInternalUnit(uid);
          for (const l of jsonl(path.join(ud, 'content-ledger.jsonl'))) {
            const disp = TERMINAL_DISPOSITIONS.has(l.disposition) || l.disposition === 'BLOCKED' ? l.disposition : 'BLOCKED';
            const reason = l.reason ?? (disp === 'BLOCKED' && l.disposition !== 'BLOCKED' ? `unrecognized disposition '${l.disposition}'` : null);
            ins.artifact.run(l.entryId, uid, unitRoot[uid] ?? 'work-root', l.relPath, l.path, 'file', l.size ?? null, l.mtime ?? null, l.sha256 ?? null, l.contentPolicy ?? 'ALLOWED', disp, reason, l.coverage ?? null, l.observedAt ?? now());
          }
          for (const file of ['claims.jsonl', 'deep-claims.jsonl']) {
            for (const c of jsonl(path.join(ud, file))) {
              const claimNs = c.namespace ?? (
                c.context?.platform ? 'PLATFORM_KNOWLEDGE' :
                (c.kind === 'PRINCIPLE' || c.sourceKind === 'principle') ? 'PERSONAL_PRACTICE' :
                unitIsAntifan ? 'ANTIFAN_ENGINEERING' :
                null
              );
              const claimAuthority = (AUTHORITY_VALUES as readonly string[]).includes(c.authority) ? c.authority : authorityForSourceKind(c.sourceKind);
              ins.claim.run(c.claimId, uid, c.statement, c.kind, c.status ?? 'OBSERVED', c.extractorVersion ?? null, c.context?.platform ?? null, c.context?.version ?? null, c.createdAt ?? now(), confidenceForImport(c.confidence, c.sourceKind), c.validFrom ?? null, c.validUntil ?? null, c.sourceKind ?? null, c.subject ?? null, claimNs, claimAuthority);
              for (const e of c.evidenceRefs ?? []) {
                ins.evidence.run(id(`${c.claimId}${e.entryId ?? e.anchor ?? ''}${e.anchor ?? ''}`), c.claimId, e.entryId ?? null, e.revision ?? null, e.path ?? null, e.anchor ?? null);
              }
              ins.ftsDel.run(c.claimId);
              ins.fts.run(c.claimId, c.statement, c.kind, uid, c.claimId);
            }
          }
        }
      }
      // Scope backfill AFTER claims exist: conflicts/cases/decisions derive
      // platform from their unit's unanimous claim platform, then from a single
      // known-platform keyword in their own text. Underivable stays NULL.
      this.db.exec(PLATFORM_BACKFILL_SQL);
      this.db.exec(NAMESPACE_BACKFILL_SQL);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return { ...this.stats(), skippedLines, unanchoredPrinciples };
  }

  // ---- platform policy (R1) ---------------------------------------------------
  // Explicit policy: when a platform is requested, untagged rows are EXCLUDED by
  // default. includeGlobal=true admits platform-agnostic rows. No platform
  // requested -> no platform constraint at all.
  private platformPredicate(column: string, opts: { platform?: string; includeGlobal?: boolean }, args: unknown[]): string {
    if (!opts.platform) return '1=1';
    args.push(opts.platform);
    return opts.includeGlobal ? `(${column} = ? OR ${column} IS NULL)` : `${column} = ?`;
  }

  // Unanimous platform of a unit's claims; null when absent or ambiguous.
  private unitPlatform(unitId?: string | null): string | null {
    if (!unitId) return null;
    const rows = this.stmt('SELECT DISTINCT contextPlatform AS p FROM claims WHERE unitId = ? AND contextPlatform IS NOT NULL').all(unitId) as Array<{ p: string }>;
    return rows.length === 1 ? rows[0].p : null;
  }

  // Batched unitPlatform: the unanimous claim platform of each unit (null when
  // absent or ambiguous). Falsy ids map to null; uses json_each so one cached
  // prepared statement serves any number of unit ids.
  private unitPlatforms(unitIds: Array<string | null | undefined>): Map<string, string | null> {
    const result = new Map<string, string | null>();
    const ids = [...new Set(unitIds.filter((u): u is string => !!u))];
    for (const u of ids) result.set(u, null);
    if (!ids.length) return result;
    const queryStmt = this.stmt(
      'SELECT DISTINCT unitId, contextPlatform AS p FROM claims WHERE contextPlatform IS NOT NULL AND unitId IN (SELECT value FROM json_each(?))',
    );
    const seen = new Map<string, string[]>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = queryStmt.all(JSON.stringify(chunk)) as Array<{ unitId: string; p: string }>;
      for (const r of rows) {
        const list = seen.get(r.unitId) ?? [];
        list.push(r.p);
        seen.set(r.unitId, list);
      }
    }
    for (const [u, list] of seen) result.set(u, list.length === 1 ? list[0] : null);
    return result;
  }

  /**
   * Units belonging to a project root. Unit relPaths are stored relative to the
   * ingest root, which the store does not record, and a caller knows its project
   * as an absolute path: `E:\Work\apps\AntiFan` must resolve to `apps/AntiFan`.
   * Paths are matched on components, never as string prefixes, so `apps/demo`
   * never answers for `apps/demo2`. A root nested inside a known project
   * (`…\apps\AntiFan\packages\super-core`) still belongs to that project, so the
   * enclosing unit wins first; only a root above every known unit falls back to
   * the longest component suffix that any unit sits under — which is what keeps
   * `…\apps\AntiFan` from resolving to a unit merely named
   * `antifan-dogfood-clone`. A root with no units under it resolves to null and
   * leaves retrieval store-wide.
   */
  resolveScope(scope: string): { key: string; unitIds: string[] } | null {
    const norm = (s: string) => s.toLowerCase().replace(/\\/g, '/').replace(/^[a-z]:/, '').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
    const components = norm(scope ?? '').split('/').filter(Boolean);
    if (!components.length) return null;
    const scopePath = `/${components.join('/')}/`;
    const units = (this.stmt('SELECT unitId, relPath FROM units').all() as Array<{ unitId: string; relPath: string | null }>)
      .map((u) => ({ unitId: u.unitId, rel: norm(u.relPath ?? '') }))
      .filter((u) => u.rel.length > 0);
    const under = (key: string) => units.filter((u) => u.rel === key || u.rel.startsWith(`${key}/`)).map((u) => u.unitId).sort();
    const enclosing = units
      .filter((u) => scopePath.includes(`/${u.rel}/`))
      .sort((a, b) => b.rel.length - a.rel.length)[0];
    if (enclosing) return { key: enclosing.rel, unitIds: under(enclosing.rel) };
    for (let n = components.length; n >= 1; n--) {
      const key = components.slice(-n).join('/');
      const unitIds = under(key);
      if (unitIds.length) return { key, unitIds };
    }
    return null;
  }

  // Unresolved conflicts visible under the given scope. unitIds widen the scope
  // (explicitly requested units always surface their conflicts); platform
  // applies the same untagged-excluded policy as query().
  private unresolvedConflictScope(opts: { platform?: string; unitIds?: string[]; includeGlobal?: boolean }) {
    const where: string[] = ["state = 'UNRESOLVED'"];
    const args: unknown[] = [];
    if (opts.unitIds?.length) {
      where.push(`(${this.platformPredicate('platform', opts, args)} OR unitId IN (SELECT value FROM json_each(?)))`);
      args.push(JSON.stringify(opts.unitIds));
    } else {
      where.push(this.platformPredicate('platform', opts, args));
    }
    return { where: where.join(' AND '), args };
  }

  // ---- deterministic composite scoring (R4/R6) --------------------------------
  private claimScore(
    c: Record<string, unknown>,
    opts: { platform?: string; conflictSubjects?: Set<string>; targetNamespace?: CoreNamespace | null },
    nowMs: number,
    dateCache?: Map<string, number>,
  ) {
    const ev = Array.isArray(c.evidence)
      ? c.evidence.length
      : (typeof c.evidenceCount === 'number' ? c.evidenceCount : 0);
    const evidenceScore = Math.min(ev, 3) / 3;
    const stateScore = STATE_SCORE[c.status as string] ?? 0.4;
    const platformScore = !opts.platform ? 0.5 : c.contextPlatform === opts.platform ? 1 : 0;
    let namespaceScore: number;
    if (!opts.targetNamespace) {
      namespaceScore = 0.5;
    } else if (c.namespace === opts.targetNamespace) {
      namespaceScore = 1.0;
    } else if (c.namespace && c.namespace !== opts.targetNamespace) {
      namespaceScore = 0.0;
    } else {
      namespaceScore = 0.3;
    }
    const createdStr = typeof c.createdAt === 'string' ? c.createdAt : '';
    let created = 0;
    if (createdStr) {
      const cached = dateCache?.get(createdStr);
      if (cached !== undefined) {
        created = cached;
      } else {
        created = Date.parse(createdStr) || 0;
        dateCache?.set(createdStr, created);
      }
    }
    const ageDays = created ? Math.max(0, (nowMs - created) / 86400_000) : 365;
    let recencyScore = 1 / (1 + ageDays / 180);
    if (c.reinforcementDates) {
      // Opt-in (ANTIFAN_CORE_REINFORCE_ALPHA > 0): outcome-verified reuse can lift a
      // claim above its age-decayed recency. alpha 0 keeps ranking identical to before.
      const alpha = envNumber('ANTIFAN_CORE_REINFORCE_ALPHA', 0);
      const days = parseDays(c.reinforcementDates);
      if (alpha > 0 && days.length) {
        const pow = (ageD: number) => Math.pow(Math.max(1, ageD), -REINFORCE_DECAY);
        const reinforcedSum = days.reduce((a, d) => a + pow((nowMs - (Date.parse(`${d}T00:00:00Z`) || nowMs)) / 86400_000), 0);
        const act = Math.log(1 + pow(ageDays) + alpha * reinforcedSum);
        recencyScore = Math.max(recencyScore, act / (act + 0.5));
      }
    }
    const rankMagnitude = typeof c.rank === 'number' && Number.isFinite(c.rank) ? Math.max(0, -c.rank) : null;
    const textScore = rankMagnitude === null ? TEXT_NEUTRAL : rankMagnitude / (rankMagnitude + BM25_HALF_SATURATION);
    const conflicted = c.subject != null && opts.conflictSubjects?.has(c.subject as string) ? 1 : 0;
    const score = RANK.text * textScore + RANK.evidence * evidenceScore + RANK.state * stateScore
      + RANK.platform * platformScore + RANK.namespace * namespaceScore + RANK.recency * recencyScore - RANK.conflictPenalty * conflicted;
    return Math.max(0, Math.min(1, score));
  }

  private scoreClaims(claims: Array<Record<string, unknown>>, opts: { platform?: string; conflictSubjects?: Set<string>; targetNamespace?: CoreNamespace | null }): Array<Record<string, unknown> & { score: number; namespace: CoreNamespace | null }> {
    const nowMs = Date.now();
    const dateCache = new Map<string, number>();
    const out = new Array<Record<string, unknown> & { score: number; namespace: CoreNamespace | null }>(claims.length);
    for (let i = 0; i < claims.length; i++) {
      const c = claims[i];
      c.namespace = (c.namespace as CoreNamespace | undefined) ?? null;
      c.score = this.claimScore(c, opts, nowMs, dateCache);
      out[i] = c as Record<string, unknown> & { score: number; namespace: CoreNamespace | null };
    }
    return out;
  }

  private packScore(claims: Array<Record<string, unknown> & { score?: number }>, conflictCount: number) {
    const top = claims.slice(0, 5);
    const mean = top.length ? top.reduce((a, c) => a + (c.score ?? 0), 0) / top.length : 0;
    return Math.max(0, Math.min(1, mean - RANK.conflictPenalty * Math.min(conflictCount, 3)));
  }

  private qualityCount(claims: Array<Record<string, unknown> & { score?: number }>) {
    return claims.filter((c) => (c.score ?? 0) >= QUALITY_MIN_SCORE && Array.isArray(c.evidence) && c.evidence.length >= 1).length;
  }

  private confidenceFor(score: number, quality: number) {
    if (quality < MIN_QUALITY_CLAIMS) return 'UNKNOWN';
    return score >= CONFIDENCE.high ? 'HIGH' : score >= CONFIDENCE.medium ? 'MEDIUM' : score >= CONFIDENCE.low ? 'LOW' : 'UNKNOWN';
  }

  inferQueryNamespace(opts: { namespace?: CoreNamespace; platform?: string; task?: string; text?: string }): CoreNamespace | null {
    if (opts.namespace) return opts.namespace;
    if (opts.platform) return 'PLATFORM_KNOWLEDGE';
    const text = ((opts.task ?? '') + ' ' + (opts.text ?? '')).toLowerCase();
    if (!text.trim()) return null;

    const hasPlatform = KNOWN_PLATFORMS.some((p) => text.includes(p))
      || /\b(storefront|liquid|theme|settings_schema|settings\.html|checkout|cart|catalog|variant|product)\b/.test(text);
    const hasEngineering = /\b(antifan|browser|electron|cdp|tab|mcp|rpc|bridge|daemon|terminal|runner|host|socket|session|worktree)\b/.test(text);
    const hasPractice = /\b(principle|mindset|invariant|guideline|ethic|habit|personal\s+practice)\b/.test(text);

    const count = (hasPlatform ? 1 : 0) + (hasEngineering ? 1 : 0) + (hasPractice ? 1 : 0);
    if (count !== 1) return null;

    if (hasPlatform) return 'PLATFORM_KNOWLEDGE';
    if (hasEngineering) return 'ANTIFAN_ENGINEERING';
    if (hasPractice) return 'PERSONAL_PRACTICE';
    return null;
  }

  private isAntifanInternalUnit(unitId?: string | null): boolean {
    if (!unitId) return false;
    if (unitId.includes('antifan') || unitId.startsWith('u-test') || unitId.startsWith('u-reuse') || unitId.startsWith('u-rank')) return true;
    const row = this.stmt('SELECT relPath, rootId, markers FROM units WHERE unitId = ?').get(unitId) as { relPath?: string; rootId?: string; markers?: string } | undefined;
    if (!row) return false;
    const rel = (row.relPath ?? '').toLowerCase();
    const root = (row.rootId ?? '').toLowerCase();
    const markers = (row.markers ?? '').toLowerCase();
    return rel.includes('antifan') || rel.startsWith('src') || rel.startsWith('packages') || rel.startsWith('apps')
      || root.includes('antifan') || markers.includes('antifan');
  }

  isNamespaceMismatchDominant(
    claims: Array<Record<string, unknown>>,
    targetNamespace?: CoreNamespace | null,
  ): boolean {
    if (!targetNamespace || claims.length === 0) return false;
    const tagged = claims.filter((c) => c.namespace != null);
    if (tagged.length === 0) return false;
    const matching = tagged.filter((c) => c.namespace === targetNamespace).length;
    const mismatch = tagged.length - matching;
    return matching === 0 || mismatch > matching;
  }

  private abstainReason(opts: { platform?: string; namespace?: string; mismatch?: boolean; lowScore?: boolean }) {
    if (opts.mismatch) return 'NAMESPACE_MISMATCH';
    if (opts.lowScore && !opts.platform) return 'LOW_CONFIDENCE';
    return opts.platform ? 'INSUFFICIENT_PLATFORM_EVIDENCE' : 'INSUFFICIENT_EVIDENCE';
  }

  // Generation-coherent check for whether ANY restricted artifact exists.
  // Re-verified automatically whenever this connection writes (total_changes)
  // or another connection commits (PRAGMA data_version), so blocked artifacts
  // are never missed while clean stores skip the per-claim NOT EXISTS join.
  private hasRestrictedArtifacts(): boolean {
    const gen = this.storeGeneration();
    if (this.restrictedArtifactsMemo && this.restrictedArtifactsMemo.gen === gen) {
      return this.restrictedArtifactsMemo.has;
    }
    const has = Boolean(this.stmt("SELECT 1 FROM artifacts WHERE contentPolicy != 'ALLOWED' LIMIT 1").get());
    this.restrictedArtifactsMemo = { gen, has };
    return has;
  }

  // Enforce the pack's 'eligible-content-only' scope: a claim is excluded when
  // any of its evidence anchors to an artifact whose contentPolicy is not
  // ALLOWED. Every retrieval surface must apply this — a path that skips it
  // returns BLOCKED content (secrets, credentials), which is exactly what the
  // policy exists to withhold.
  private eligibleContentPredicate(alias: string): string {
    if (!this.hasRestrictedArtifacts()) return '1=1';
    return `NOT EXISTS (SELECT 1 FROM evidence e JOIN artifacts a ON a.entryId = e.entryId
                   WHERE e.claimId = ${alias}.claimId AND a.contentPolicy != 'ALLOWED')`;
  }

  query(opts: QueryOpts) {
    return this.queryInternal(opts);
  }

  private queryInternal(
    opts: QueryOpts,
    internal?: {
      resolvedScope?: { key: string; unitIds: string[] } | null;
      conflictSubjects?: Set<string>;
      attachAnchors?: boolean;
    },
  ) {
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 200));
    const where: string[] = [
      "c.status NOT IN ('STALE_SOURCE_CHANGED','REVOKED','SUPERSEDED')",
      this.eligibleContentPredicate('c'),
    ];
    const args: unknown[] = [];
    where.push(this.platformPredicate('c.contextPlatform', opts, args));
    if (opts.unitId) { where.push('c.unitId = ?'); args.push(opts.unitId); }
    if (opts.unitIds?.length) {
      where.push('c.unitId IN (SELECT value FROM json_each(?))');
      args.push(JSON.stringify(opts.unitIds));
    }
    if (opts.kind) { where.push('c.kind = ?'); args.push(opts.kind); }
    const excludeDirs = (opts.excludeSourceDirs ?? []).filter((d) => /^[A-Za-z0-9._-]+$/.test(d));
    const cacheableSql = excludeDirs.length === 0;
    if (excludeDirs.length) {
      // Artifact relPaths use either separator; compare on a '/'-delimited form so a segment
      // match cannot hit a longer name ("plans-old") and `_`/`%` in a name are not wildcards.
      const segmentMatch = excludeDirs.map(() => "('/' || REPLACE(a1.relPath, char(92), '/') || '/') LIKE ? ESCAPE '!'").join(' OR ');
      where.push(`NOT (
        EXISTS (SELECT 1 FROM evidence e0 WHERE e0.claimId = c.claimId)
        AND NOT EXISTS (
          SELECT 1 FROM evidence e1 LEFT JOIN artifacts a1 ON a1.entryId = e1.entryId
          WHERE e1.claimId = c.claimId AND NOT (a1.entryId IS NOT NULL AND (${segmentMatch}))
        )
      )`);
      for (const d of excludeDirs) args.push(`%/${d.replace(/[!%_]/g, (ch) => `!${ch}`)}/%`);
    }
    // Project scope is a PREFERENCE, not a filter: claims from the caller's own
    // units fill the pool first, the rest of the store fills what is left, so a
    // project with thin evidence still gets cross-project knowledge instead of an
    // empty result. scopeTier carries that order through scoring and the final
    // sort — the SQL orders by it so in-scope rows cannot be crowded out of the
    // oversampled pool by higher-ranked out-of-scope rows.
    const scope = internal && 'resolvedScope' in internal
      ? internal.resolvedScope ?? null
      : (opts.scope ? this.resolveScope(opts.scope) : null);
    const scopeIds = scope?.unitIds ?? [];
    const scopeCol = scopeIds.length ? ', (CASE WHEN c.unitId IN (SELECT value FROM json_each(?)) THEN 0 ELSE 1 END) AS scopeTier' : '';
    const scopeArgs: unknown[] = scopeIds.length ? [JSON.stringify(scopeIds)] : [];
    const scopeOrder = scopeIds.length ? 'scopeTier, ' : '';
    // Over-fetch so the deterministic re-rank layer has candidates to order;
    // the visible window is still `limit`.
    const fetchN = Math.min(limit * 3, 600);
    let rows: Array<Record<string, unknown>>;
    // FTS5 treats - : ( ) " as syntax; quote each term. AND first for precision;
    // fall back to OR for recall when no claim contains every term.
    const terms = buildFtsTerms(opts.text ?? '');
    if (terms.length) {
      const ftsSql = `SELECT c.*, bm25(claims_fts) AS rank${scopeCol} FROM claims_fts f JOIN claims c ON c.claimId = f.claimId WHERE claims_fts MATCH ? AND ${where.join(' AND ')} ORDER BY ${scopeOrder}rank LIMIT ?`;
      const ftsStmt = this.prepareSql(ftsSql, cacheableSql);
      const andQ = ftsExpression(terms, 'AND');
      rows = ftsStmt.all(...scopeArgs as never[], andQ, ...args as never[], fetchN) as Array<Record<string, unknown>>;
      if (rows.length === 0 && terms.length > 1) {
        const orQ = ftsExpression(terms, 'OR');
        rows = ftsStmt.all(...scopeArgs as never[], orQ, ...args as never[], fetchN) as Array<Record<string, unknown>>;
      }
    } else if ((opts.text ?? '').trim().length) {
      // Text was given but it carries no content word: the request names nothing
      // to retrieve, and answering with the newest claims store-wide is how a
      // function-only prompt used to inject 200 irrelevant rows.
      rows = [];
    } else {
      const scanSql = `SELECT c.*${scopeCol} FROM claims c WHERE ${where.join(' AND ')} ORDER BY ${scopeOrder}c.createdAt DESC LIMIT ?`;
      rows = this.prepareSql(scanSql, cacheableSql).all(...scopeArgs as never[], ...args as never[], fetchN) as Array<Record<string, unknown>>;
    }
    if (rows.length === 0) return [];
    // Ranking reads only the evidence count (min(count, 3)), so count the whole
    // oversampled pool in one covering-index batch and load full inline anchors
    // only for the surviving top-N rows.
    this.attachEvidenceCounts(rows);
    const compiledTerms = compileCoverageTerms(terms);
    for (let i = 0; i < rows.length; i++) {
      rows[i].coverage = contentCoverageCompiled(rows[i].statement, compiledTerms);
    }
    let conflictSubjects = internal?.conflictSubjects;
    if (!conflictSubjects) {
      const scopeWhere = this.unresolvedConflictScope(opts);
      conflictSubjects = new Set(
        (this.stmt(`SELECT subject FROM conflicts WHERE ${scopeWhere.where}`).all(...scopeWhere.args as never[]) as Array<{ subject: string | null }>)
          .map((r) => r.subject).filter((s): s is string => s != null),
      );
    }
    const targetNamespace = opts.namespace ?? this.inferQueryNamespace(opts);
    const scored = this.scoreClaims(rows, { platform: opts.platform, conflictSubjects, targetNamespace });
    // Deterministic re-rank: the caller's own project first, then how much of the
    // request's content a claim carries, then composite score desc, BM25 asc,
    // claimId asc. Coverage outranks the composite because the composite weights
    // text at 0.25 and would otherwise let a claim matching one common token out
    // of a whole-store pool beat the claim that actually answers the request.
    scored.sort((a, b) =>
      (((a.scopeTier as number | undefined) ?? 1) - ((b.scopeTier as number | undefined) ?? 1))
      || (((b.coverage as number | undefined) ?? 0) - ((a.coverage as number | undefined) ?? 0))
      || (b.score - a.score)
      || (((a.rank as number | undefined) ?? 0) - ((b.rank as number | undefined) ?? 0))
      || String(a.claimId).localeCompare(String(b.claimId)));
    const top = scored.slice(0, limit);
    if (internal?.attachAnchors !== false) {
      this.attachEvidence(top, true);
    }
    return top as Array<Record<string, unknown> & { claimId: string; contextPlatform: string | null; namespace: CoreNamespace | null; evidence: unknown[]; evidenceCount: number; score: number }>;
  }

  private attachEvidenceCounts(rows: Array<Record<string, unknown>>) {
    if (!rows.length) return;
    const ids = [...new Set(rows.map((r) => String(r.claimId)))];
    const counts = new Map<string, number>();
    const countStmt = this.stmt(
      'SELECT claimId, COUNT(*) AS n FROM evidence WHERE claimId IN (SELECT value FROM json_each(?)) GROUP BY claimId',
    );
    for (let i = 0; i < ids.length; i += EVIDENCE_BATCH_CHUNK) {
      const chunk = ids.slice(i, i + EVIDENCE_BATCH_CHUNK);
      const res = countStmt.all(JSON.stringify(chunk)) as Array<{ claimId: string; n: number }>;
      for (let j = 0; j < res.length; j++) counts.set(res[j].claimId, Number(res[j].n));
    }
    for (let i = 0; i < rows.length; i++) {
      rows[i].evidenceCount = counts.get(String(rows[i].claimId)) ?? 0;
    }
  }

  private attachEvidence(rows: Array<Record<string, unknown>>, countsAlreadySet = false) {
    if (!rows.length) return;
    if (!countsAlreadySet) this.attachEvidenceCounts(rows);
    const lightIds: string[] = [];
    const heavyIds: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const claimId = String(r.claimId);
      const cnt = typeof r.evidenceCount === 'number' ? r.evidenceCount : 0;
      if (cnt <= 0) {
        r.evidence = [];
        r.evidenceCount = 0;
        continue;
      }
      if (seen.has(claimId)) continue;
      seen.add(claimId);
      if (cnt <= INLINE_EVIDENCE_ANCHORS) lightIds.push(claimId);
      else heavyIds.push(claimId);
    }
    const byClaim = new Map<string, Array<Record<string, unknown>>>();
    if (lightIds.length) {
      const batchStmt = this.stmt(
        'SELECT * FROM evidence WHERE claimId IN (SELECT value FROM json_each(?)) ORDER BY claimId, rowid',
      );
      for (let i = 0; i < lightIds.length; i += EVIDENCE_BATCH_CHUNK) {
        const chunk = lightIds.slice(i, i + EVIDENCE_BATCH_CHUNK);
        const evRows = batchStmt.all(JSON.stringify(chunk)) as Array<Record<string, unknown>>;
        for (let j = 0; j < evRows.length; j++) {
          const ev = evRows[j];
          const cid = String(ev.claimId);
          let list = byClaim.get(cid);
          if (!list) {
            list = [];
            byClaim.set(cid, list);
          }
          if (list.length < INLINE_EVIDENCE_ANCHORS) list.push(ev);
        }
      }
    }
    if (heavyIds.length) {
      // Heavy claims (>5 anchors, e.g. boilerplate cited by hundreds of files):
      // fetch only top INLINE_EVIDENCE_ANCHORS via index without materializing all rows.
      const topStmt = this.stmt('SELECT * FROM evidence WHERE claimId = ? ORDER BY rowid LIMIT ?');
      for (let i = 0; i < heavyIds.length; i++) {
        const cid = heavyIds[i];
        byClaim.set(cid, topStmt.all(cid, INLINE_EVIDENCE_ANCHORS) as Array<Record<string, unknown>>);
      }
    }
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const cnt = typeof r.evidenceCount === 'number' ? r.evidenceCount : 0;
      if (cnt > 0) {
        r.evidence = byClaim.get(String(r.claimId)) ?? [];
      }
    }
  }

  contextPack(opts: PackOpts) {
    const limit = Math.max(1, Math.min(opts.limit ?? 30, 200));
    // A statement re-extracted for every unit that carries it (a boilerplate rule
    // shared by N skills, a worktree copy of the same file) is N distinct claims:
    // claimId is sha1(unitId + statement), so nothing collapses it at write time.
    // A plain top-N query therefore fills the pack with copies of one fact. Ask
    // for an oversampled pool, collapse equal statements, then take N DISTINCT.
    const pool = Math.min(limit * 4, 200);
    const projectScope = opts.scope ? this.resolveScope(opts.scope) : null;
    const minScore = typeof opts.minScore === 'number' && Number.isFinite(opts.minScore) ? Math.max(0, Math.min(1, opts.minScore)) : 0;
    // Conflicts stay store-wide unless units are named explicitly: the conflict
    // list is a warning surface, and hiding a cross-project conflict is worse
    // than listing one from another project. Fetch once and reuse subjects in query().
    const conflictScope = this.unresolvedConflictScope(opts);
    const allConflicts = this.stmt(`SELECT * FROM conflicts WHERE ${conflictScope.where}`).all(...conflictScope.args as never[]) as Array<Record<string, unknown>>;
    const conflicts = allConflicts.slice(0, 50);
    const conflictSubjects = new Set(
      allConflicts.map((r) => r.subject).filter((s): s is string => typeof s === 'string'),
    );
    const raw = this.queryInternal(
      { text: opts.task, platform: opts.platform, unitIds: opts.unitIds, scope: opts.scope, includeGlobal: opts.includeGlobal, namespace: opts.namespace, excludeSourceDirs: opts.excludeSourceDirs, limit: pool },
      { resolvedScope: projectScope, conflictSubjects, attachAnchors: false },
    ).filter((c) => c.score >= minScore);
    const claims = collapseDuplicateStatements(raw, limit);
    this.attachEvidence(claims, true);
    // Unknowns = units with blocked/pending artifacts. Scoped to requested
    // units when given; platform-scoped via the unit's unanimous claim
    // platform when a platform is requested.
    const unknownArgs: unknown[] = [];
    let unknownSql = `SELECT unitId, COUNT(*) AS n FROM artifacts WHERE disposition IN ('BLOCKED','PENDING')`;
    const unknownUnits = opts.unitIds?.length ? opts.unitIds : projectScope?.unitIds;
    if (unknownUnits?.length) {
      unknownSql += ' AND unitId IN (SELECT value FROM json_each(?))';
      unknownArgs.push(JSON.stringify(unknownUnits));
    }
    unknownSql += ' GROUP BY unitId';
    let unknowns = this.stmt(unknownSql).all(...unknownArgs as never[]) as Array<{ unitId: string; n: number }>;
    if (opts.platform) {
      const platforms = this.unitPlatforms(unknowns.map((u) => u.unitId));
      unknowns = unknowns.filter((u) => {
        const p = platforms.get(u.unitId) ?? null;
        return p === opts.platform || (opts.includeGlobal && p === null);
      });
    }
    const release = this.stmt('SELECT releaseId, createdAt FROM releases ORDER BY createdAt DESC LIMIT 1').get() as { releaseId?: string; createdAt?: string } | undefined;
    // Pack identity (R3): deterministic packId over (taskHash, platform,
    // sessionId, scope). Same input in the same session returns the same packId
    // and refreshes claimIdsJson in place — no row spam. lastIssuedAt tracks the
    // write so a re-issued pack reads as the task's most recent injection;
    // createdAt stays the first-issue time. The project scope is part of the KEY
    // because the same task text in two projects is two different packs: without
    // it, a pack issued in one repo is re-issued verbatim in another, carrying
    // claims about a codebase the caller is not in. A pack issued with no scope
    // keeps the pre-scope identity, so existing rows are still reused.
    const cleanTask = this.clean(opts.task);
    const taskHash = id(cleanTask);
    const sessionId = opts.sessionId ?? '';
    const scopeKey = projectScope?.key ?? null;
    const packId = `pack-${id(`${taskHash}|${opts.platform ?? ''}|${sessionId}|${scopeKey ?? ''}`)}`;
    const issuedAt = now();
    this.stmt(`INSERT INTO packs(packId,task,platform,claimIdsJson,createdAt,taskHash,sessionId,lastIssuedAt,scopeKey) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(packId) DO UPDATE SET claimIdsJson=excluded.claimIdsJson, lastIssuedAt=excluded.lastIssuedAt`)
      .run(packId, cleanTask, opts.platform ?? null, JSON.stringify(claims.map((c) => c.claimId)), issuedAt, taskHash, sessionId, issuedAt, scopeKey);
    // Store hygiene rides the pack because the pack is the one caller that
    // already fires on every agent turn (before_agent_start bridge hook).
    // health(), decayCheck(), knowledgeGaps() and candidates() are otherwise
    // dedicated calls nobody makes. Opt-in so existing callers keep the small
    // payload; the bridge asks for it explicitly. Pure reads — diagnostics
    // never mutate and never adjudicate.
    let diagnostics: PackDiagnostics | null = null;
    if (opts.diagnostics) {
      // Decay and gaps stay scoped to THIS pack: an un-actionable
      // foreign-platform gap or stale claim must not flip healthy — that is the
      // permanent red-banner failure mode. The PENDING queue is the exception:
      // one human adjudicates it, so its store-wide size is reported next to
      // the scoped slice and gates `pendingAlert`.
      const diagUnits = opts.unitIds?.length ? opts.unitIds : projectScope?.unitIds;
      const decay = this.decayCounts({ platform: opts.platform, unitIds: diagUnits, includeGlobal: opts.includeGlobal });
      const gaps = this.knowledgeGaps({ platform: opts.platform });
      // PENDING candidates scoped like the conflict surface: explicit units
      // win, then platform (via the case's platform tag); with neither, the
      // whole queue counts. One query computes count, top-3 and oldest (first row).
      const pendingWhere: string[] = ["c.status = 'PENDING'"];
      const pendingArgs: unknown[] = [];
      const pendingUnits = opts.unitIds?.length ? opts.unitIds : projectScope?.unitIds;
      const pendingScoped = Boolean(pendingUnits?.length || opts.platform);
      if (pendingUnits?.length) {
        pendingWhere.push('cs.unitId IN (SELECT value FROM json_each(?))');
        pendingArgs.push(JSON.stringify(pendingUnits));
      } else if (opts.platform) {
        pendingWhere.push(opts.includeGlobal ? "(cs.platform = ? OR cs.platform IS NULL)" : 'cs.platform = ?');
        pendingArgs.push(opts.platform);
      }
      const pendingRows = this.stmt(
        `SELECT c.candidateId, c.statement, c.createdAt, cs.platform, cs.task AS caseTask,
                COUNT(*) OVER () AS totalCount
         FROM candidates c LEFT JOIN cases cs ON cs.caseId = c.caseId
         WHERE ${pendingWhere.join(' AND ')} ORDER BY c.createdAt ASC LIMIT 3`,
      ).all(...pendingArgs as never[]) as Array<{
        candidateId: string; statement: string; createdAt: string; platform: string | null; caseTask: string | null; totalCount: number;
      }>;
      const pendingTotal = pendingRows.length ? Number(pendingRows[0].totalCount) : 0;
      const pendingTop: PackDiagnostics['pendingTop'] = pendingRows.map((r) => ({
        candidateId: r.candidateId,
        statement: r.statement,
        createdAt: r.createdAt,
        platform: r.platform,
        caseTask: r.caseTask,
      }));
      const ageDays = (iso: string | null | undefined): number => {
        const ms = iso ? Date.parse(iso) : NaN;
        return Number.isFinite(ms) ? Math.max(0, Math.round(((Date.now() - ms) / 86400_000) * 10) / 10) : 0;
      };
      const pendingOldestDays = ageDays(pendingRows[0]?.createdAt);
      // The scoped count is silent about debt in another platform or project, so a
      // task-scoped pack can report healthy while the promotion gate stays red.
      // The alert is driven by the store-wide queue: the only thing adjudication
      // would have to drain.
      let storePendingCount: number;
      let storePendingOldestDays: number;
      if (!pendingScoped) {
        storePendingCount = pendingTotal;
        storePendingOldestDays = pendingOldestDays;
      } else {
        const storePending = this.stmt(
          "SELECT COUNT(*) AS n, MIN(createdAt) AS oldest FROM candidates WHERE status = 'PENDING'",
        ).get() as { n: number; oldest: string | null };
        storePendingCount = storePending.n;
        storePendingOldestDays = ageDays(storePending.oldest);
      }
      const pendingAlert = storePendingCount >= envNumber('ANTIFAN_CORE_PENDING_ALERT_COUNT', 25)
        && storePendingOldestDays >= envNumber('ANTIFAN_CORE_PENDING_ALERT_DAYS', 3);
      const gapKinds = (gaps.gaps as PackDiagnostics['gapKinds'])
        .filter((g) => g.kind !== 'NONE');
      diagnostics = {
        staleClaims: decay.staleCount,
        agingClaims: decay.agingCount,
        gapKinds,
        pendingCount: pendingTotal,
        pendingTop,
        pendingOldestDays,
        storePendingCount,
        storePendingOldestDays,
        pendingAlert,
        // healthy gates the banner: nothing stale, no gaps, no alert-worthy pending debt.
        healthy: decay.staleCount === 0 && gapKinds.length === 0 && !pendingAlert,
      };
    }
    const openUnknowns = this.openUnknownsFor(opts);
    return {
      packId,
      task: opts.task,
      platform: opts.platform ?? null,
      scopeKey,
      scopeUnitCount: projectScope ? projectScope.unitIds.length : null,
      release: release ?? null,
      permissionScope: 'eligible-content-only',
      claims,
      conflicts,
      unknowns,
      diagnostics,
      openUnknowns,
    };
  }

  receipt(opts: { task: string; packId?: string; recommendation: string; abstained?: boolean }) {
    let revisions: string[];
    let packPlatform: string | null = null;
    let injected: string[] = [];
    if (opts.packId) {
      const pack = this.stmt('SELECT * FROM packs WHERE packId = ?').get(opts.packId) as { claimIdsJson: string; platform: string | null } | undefined;
      if (!pack) throw new Error(`unknown packId ${opts.packId}`);
      packPlatform = pack.platform;
      const claimIds = JSON.parse(pack.claimIdsJson) as string[];
      injected = this.injectedClaimsForPacks([opts.packId]);
      revisions = claimIds.length
        ? (this.stmt('SELECT DISTINCT revision FROM evidence WHERE revision IS NOT NULL AND claimId IN (SELECT value FROM json_each(?))').all(JSON.stringify(claimIds)) as Array<{ revision: string }>).map((r) => r.revision)
        : [];
    } else {
      revisions = (this.stmt('SELECT DISTINCT revision FROM evidence WHERE revision IS NOT NULL').all() as Array<{ revision: string }>).map((r) => r.revision);
    }
    const receiptId = `rcpt-${uuid()}`;
    const task = this.clean(opts.task);
    const recommendation = this.clean(opts.recommendation);
    this.stmt('INSERT INTO receipts(receiptId,taskContext,packId,evidenceRevisions,recommendation,abstained,createdAt) VALUES (?,?,?,?,?,?,?)')
      .run(receiptId, task, opts.packId ?? null, JSON.stringify(revisions), recommendation, opts.abstained ? 1 : 0, now());
    // A substantiated receipt reinforces the claims the pack really injected; an
    // abstained one records WHAT was not known as an unknown (same identity as the
    // pack-time unknown, so the two link).
    let unknownId: string | null = null;
    if (opts.abstained) {
      if (task.trim()) unknownId = this.recordUnknown({ domain: 'abstained-pack', question: task.trim().slice(0, 500), platform: packPlatform ?? undefined }).unknownId;
    } else if (injected.length) {
      this.reinforce({ claimIds: injected, reason: 'receipt' });
    }
    return { receiptId, task, packId: opts.packId ?? null, evidenceRevisions: revisions, recommendation, abstained: Boolean(opts.abstained), unknownId, createdAt: now() };
  }

  // ---- learning ------------------------------------------------------------
  // ingestOutcome is the task-end producer: one transaction writes the raw
  // observation, the case, the PENDING candidate, and the experience-graph
  // trace linking all three. It NEVER writes a claim — promotion is the sole
  // responsibility of adjudicate().
  ingestOutcome(input: OutcomeInput) {
    const o = this.clean(input);
    const caseId = `case-${uuid()}`;
    // Every lesson of one outcome hangs off the same case; without `lessons` the outcome files one candidate.
    const fallback = typeof o.lesson === 'string' && o.lesson.trim() !== '' ? o.lesson.trim() : `Outcome of "${o.task}": ${o.outcome}`;
    const items = (Array.isArray(o.lessons) && o.lessons.length ? o.lessons : [{ kind: o.lessonKind ?? 'OUTCOME', statement: fallback }])
      .map((l) => ({ candidateId: `cand-${uuid()}`, kind: l?.kind, statement: typeof l?.statement === 'string' ? l.statement.trim() : '' }));
    for (const it of items) {
      if (!(LESSON_KINDS as readonly string[]).includes(it.kind)) throw new Error(`invalid lessonKind ${String(it.kind)}; must be one of ${LESSON_KINDS.join('|')}`);
      if (it.statement === '') throw new Error('lesson statement must be a non-empty string');
    }
    const candidateIds = items.map((it) => it.candidateId);
    const platform = o.platform ?? this.unitPlatform(o.unitId);
    const caseNs = o.namespace ?? (
      platform ? 'PLATFORM_KNOWLEDGE' :
      this.isAntifanInternalUnit(o.unitId) ? 'ANTIFAN_ENGINEERING' :
      this.inferQueryNamespace({ task: o.task, text: o.context }) ?? 'ANTIFAN_ENGINEERING'
    );
    const linkKind = o.linkKind ?? 'session';
    if (!['session', 'leader-job', 'manual'].includes(linkKind)) throw new Error(`invalid linkKind ${String(linkKind)}`);
    const packIds = [...new Set((Array.isArray(o.packIds) ? o.packIds : []).filter((p): p is string => typeof p === 'string' && p !== ''))];
    this.db.exec('BEGIN');
    try {
      this.stmt('INSERT INTO cases(caseId,task,context,outcome,verificationRef,unitId,platform,createdAt,namespace,projectRoot) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(caseId, o.task, o.context ?? null, o.outcome, o.verificationRef ?? null, o.unitId ?? null, platform, now(), caseNs, o.projectRoot ?? null);
      const { observationId } = this.writeObservation('ingestOutcome', 'TASK_OUTCOME',
        { task: o.task, outcome: o.outcome, caseId, candidateId: candidateIds[0], candidateIds, unitId: o.unitId ?? null, platform, verificationRef: o.verificationRef ?? null, packIds });
      const taskNode = this.writeExperienceNode('TASK', caseId, o.task, o.context ?? null);
      let verificationNode: string | null = null;
      if (o.verificationRef) {
        verificationNode = this.writeExperienceNode('VERIFICATION', o.verificationRef, `verification ${o.verificationRef}`, null);
        this.writeExperienceEdge(taskNode, verificationNode, 'VERIFIED_BY', observationId);
      }
      const insert = this.stmt('INSERT INTO candidates(candidateId,caseId,statement,kind,evidenceJson,status,createdAt) VALUES (?,?,?,?,?,?,?)');
      for (const it of items) {
        const lessonNode = this.writeExperienceNode('LESSON', it.candidateId, it.statement, null);
        this.writeExperienceEdge(taskNode, lessonNode, 'PRODUCED', observationId);
        if (verificationNode) this.writeExperienceEdge(lessonNode, verificationNode, 'SUPPORTED_BY', observationId);
        insert.run(it.candidateId, caseId, it.statement, it.kind, JSON.stringify({
          verificationRef: o.verificationRef ?? null,
          caseId,
          unitId: o.unitId ?? null,
          platform,
          observationId,
          taskNode,
          lessonNode,
          verificationNode,
        }), 'PENDING', now());
      }
      const link = this.stmt('INSERT OR IGNORE INTO outcome_pack_links(caseId,packId,link) VALUES (?,?,?)');
      for (const packId of packIds) link.run(caseId, packId, linkKind);
      // A verified outcome is the success signal that earns reinforcement for the claims its packs injected.
      if (packIds.length && o.verificationRef) this.applyReinforcement(this.injectedClaimsForPacks(packIds), utcDay());
      this.db.exec('COMMIT');
      return { caseId, candidateId: candidateIds[0], candidateIds, observationId, status: 'PENDING', packLinks: packIds.length };
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // Fold a duplicate case into another: its candidates, pack links and experience edges move to `intoCaseId`,
  // then its case row and TASK node go. Observations are an append-only audit log and stay untouched, so a moved
  // candidate keeps its observationId. Claims point at candidates, never cases, so promoted claims keep provenance.
  mergeCase(opts: { fromCaseId: string; intoCaseId: string }) {
    const { fromCaseId, intoCaseId } = opts ?? ({} as { fromCaseId: string; intoCaseId: string });
    if (typeof fromCaseId !== 'string' || typeof intoCaseId !== 'string' || !fromCaseId || !intoCaseId) throw new Error('mergeCase needs {"fromCaseId","intoCaseId"}');
    if (fromCaseId === intoCaseId) throw new Error('fromCaseId and intoCaseId are the same case');
    const has = this.stmt('SELECT 1 FROM cases WHERE caseId=?');
    for (const id of [fromCaseId, intoCaseId]) if (!has.get(id)) throw new Error(`case not found: ${id}`);
    const taskNodeOf = (id: string) => (this.stmt("SELECT nodeId FROM experience_nodes WHERE kind='TASK' AND refId=?").get(id) as { nodeId: string } | undefined)?.nodeId ?? null;
    const fromNode = taskNodeOf(fromCaseId);
    const intoNode = taskNodeOf(intoCaseId);
    this.db.exec('BEGIN');
    try {
      const rows = this.stmt('SELECT candidateId, evidenceJson FROM candidates WHERE caseId=?').all(fromCaseId) as { candidateId: string; evidenceJson: string | null }[];
      const upd = this.stmt('UPDATE candidates SET caseId=?, evidenceJson=? WHERE candidateId=?');
      for (const r of rows) {
        let ev: Record<string, unknown> | null = null;
        try { ev = r.evidenceJson ? JSON.parse(r.evidenceJson) : null; } catch { ev = null; }
        if (ev && typeof ev === 'object') { ev.caseId = intoCaseId; if (intoNode) ev.taskNode = intoNode; }
        upd.run(intoCaseId, ev ? JSON.stringify(ev) : r.evidenceJson, r.candidateId);
      }
      this.stmt('INSERT OR IGNORE INTO outcome_pack_links(caseId,packId,link) SELECT ?, packId, link FROM outcome_pack_links WHERE caseId=?').run(intoCaseId, fromCaseId);
      const links = Number(this.stmt('DELETE FROM outcome_pack_links WHERE caseId=?').run(fromCaseId).changes);
      let edges = 0;
      if (fromNode) {
        if (intoNode) {
          edges += Number(this.stmt('UPDATE experience_edges SET fromNodeId=? WHERE fromNodeId=?').run(intoNode, fromNode).changes);
          edges += Number(this.stmt('UPDATE experience_edges SET toNodeId=? WHERE toNodeId=?').run(intoNode, fromNode).changes);
        } else {
          this.stmt('UPDATE experience_nodes SET refId=? WHERE nodeId=?').run(intoCaseId, fromNode);
        }
        if (intoNode) this.stmt('DELETE FROM experience_nodes WHERE nodeId=?').run(fromNode);
      }
      this.stmt('DELETE FROM cases WHERE caseId=?').run(fromCaseId);
      this.db.exec('COMMIT');
      return { fromCaseId, intoCaseId, candidatesMoved: rows.length, packLinksMoved: links, edgesMoved: edges };
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // Raw observation producer. `observations` is append-only audit input to the
  // learning loop; ingestOutcome writes one per outcome, other producers use
  // this same path so the table never exists without a writer.
  recordObservation(opts: { source: string; kind: string; payload?: unknown }) {
    return this.writeObservation(opts.source, opts.kind, opts.payload ?? null);
  }

  private writeObservation(source: string, kind: string, payload: unknown) {
    const observationId = `obs-${uuid()}`;
    const stored = typeof payload === 'string'
      ? sanitizeText(payload, this.redaction).text
      : JSON.stringify(this.clean(payload ?? null));
    this.stmt('INSERT INTO observations(id,source,kind,payload,ingestedAt) VALUES (?,?,?,?,?)')
      .run(observationId, source, kind, stored, now());
    return { observationId };
  }

  adjudicate(opts: { candidateId: string; decision: 'PROMOTE' | 'REJECT' | 'SUPERSEDE'; authority: string; rationale?: string; scope?: 'production' | 'acceptance-test' }) {
    if (!['PROMOTE', 'REJECT', 'SUPERSEDE'].includes(opts.decision)) throw new Error(`invalid decision ${opts.decision}; must be PROMOTE|REJECT|SUPERSEDE`);
    // Adjudication is the only promotion path, so its authority is the
    // fail-closed boundary itself: an empty or missing authority must refuse
    // before the candidate lookup — a bad candidateId cannot launder a
    // verdict with no human behind it.
    if (typeof opts.authority !== 'string' || opts.authority.trim().length === 0)
      throw new Error('authority required — adjudication needs an explicit human authority');
    const scope = opts.scope ?? 'production';
    if (scope !== 'production' && scope !== 'acceptance-test') throw new Error(`invalid scope ${scope}`);
    const cand = this.stmt('SELECT * FROM candidates WHERE candidateId = ?').get(opts.candidateId) as { status: string } | undefined;
    if (!cand) throw new Error(`unknown candidate ${opts.candidateId}`);
    const adjId = `adj-${uuid()}`;
    this.db.exec('BEGIN');
    try {
      this.stmt('INSERT INTO adjudications(id,candidateId,decision,authority,rationale,at,scope) VALUES (?,?,?,?,?,?,?)')
        .run(adjId, opts.candidateId, opts.decision, opts.authority, opts.rationale == null ? null : this.clean(opts.rationale), now(), scope);
      const status = opts.decision === 'PROMOTE' ? 'PROMOTED' : opts.decision === 'REJECT' ? 'REJECTED' : 'SUPERSEDED';
      this.stmt('UPDATE candidates SET status = ? WHERE candidateId = ?').run(status, opts.candidateId);
      if (opts.decision === 'PROMOTE') {
        // Materialize the promoted outcome as a claim so query/contextPack/
        // recommend can see it; candidates alone are invisible to retrieval.
        const full = this.stmt('SELECT c.*, s.unitId AS caseUnitId, s.platform AS casePlatform, s.namespace AS caseNamespace, s.verificationRef AS caseVerificationRef FROM candidates c LEFT JOIN cases s ON s.caseId = c.caseId WHERE c.candidateId = ?')
          .get(opts.candidateId) as { statement: string; kind: string; evidenceJson: string | null; caseUnitId: string | null; casePlatform: string | null; caseNamespace: string | null; caseVerificationRef: string | null } | undefined;
        if (full) {
          const claimId = `claim-${opts.candidateId}`;
          const claimNs = full.caseNamespace ?? (full.casePlatform ? 'PLATFORM_KNOWLEDGE' : 'ANTIFAN_ENGINEERING');
          this.stmt(`INSERT INTO claims(claimId,unitId,statement,kind,status,extractorVersion,createdAt,confidence,sourceKind,subject,contextPlatform,namespace,authority)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(claimId) DO UPDATE SET statement=excluded.statement, status='PROMOTED', namespace=COALESCE(excluded.namespace, claims.namespace)`)
            .run(claimId, full.caseUnitId ?? 'learning-loop', full.statement, full.kind, 'PROMOTED', 'adjudication', now(), 'observed', 'adjudication', opts.candidateId, full.casePlatform ?? null, claimNs, 'adjudication');
          this.stmt('DELETE FROM claims_fts WHERE rowid = (SELECT rowid FROM claims WHERE claimId = ?)').run(claimId);
          this.stmt('INSERT INTO claims_fts(rowid,statement,kind,unitId,claimId) VALUES ((SELECT rowid FROM claims WHERE claimId=?),?,?,?,?)')
            .run(claimId, full.statement, full.kind, full.caseUnitId ?? 'learning-loop', claimId);
          this.stmt('INSERT OR REPLACE INTO evidence(id,claimId,entryId,revision,path,anchor) VALUES (?,?,?,?,?,?)')
            .run(id(`${claimId}${adjId}`), claimId, null, full.caseVerificationRef ?? null, null, `adjudication:${adjId}`);
        }
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return { adjudicationId: adjId, candidateId: opts.candidateId, decision: opts.decision, authority: opts.authority, scope };
  }

  // The read path for the adjudication queue: PENDING candidates were only
  // reachable out of band, so nothing could list what adjudicate() would act
  // on. Read-only; status defaults to PENDING because that is the queue.
  candidates(opts?: { status?: string; limit?: number; triage?: boolean }) {
    const where = opts?.status ? 'WHERE status = ?' : "WHERE status = 'PENDING'";
    const args = opts?.status ? [opts.status] : [];
    const limit = Math.max(1, Math.min(opts?.limit ?? 200, 1000));
    const rows = this.stmt(`SELECT * FROM candidates ${where} ORDER BY createdAt ASC LIMIT ?`).all(...args as never[], limit);
    return opts?.triage ? this.triageCandidates(rows as Array<Record<string, unknown>>) : rows;
  }

  // Advisory only: the recommendation never adjudicates anything. Duplicate
  // detection is by normalized statement within the returned page (earliest wins).
  private triageCandidates(rows: Array<Record<string, unknown>>) {
    const caseRef = this.stmt('SELECT verificationRef FROM cases WHERE caseId = ?');
    const isReceipt = this.stmt('SELECT 1 AS x FROM receipts WHERE receiptId = ?');
    const firstByKey = new Map<string, string>();
    return rows.map((r) => {
      const statement = String(r.statement ?? '');
      const ref = r.caseId ? (caseRef.get(String(r.caseId)) as { verificationRef: string | null } | undefined)?.verificationRef ?? null : null;
      const key = normalizeStatement(statement);
      const duplicateOf = firstByKey.get(key);
      if (!duplicateOf) firstByKey.set(key, String(r.candidateId));
      const created = Date.parse(String(r.createdAt ?? ''));
      const lesson = statement.includes('": ') ? statement.slice(statement.lastIndexOf('": ') + 3) : statement;
      const recommendation = duplicateOf ? 'SUPERSEDE-DUPLICATE' : lesson.trim().length < 8 ? 'REJECT-EMPTY' : 'PROMOTE-REVIEW';
      return {
        ...r,
        ageDays: Number.isFinite(created) ? Math.round(((Date.now() - created) / 86400_000) * 10) / 10 : null,
        hasVerification: ref !== null && ref !== '',
        verificationIsReceipt: ref ? Boolean(isReceipt.get(ref)) : false,
        duplicateOf: duplicateOf ?? null,
        lengthChars: statement.length,
        recommendation,
      };
    });
  }

  // Batch drain of the PENDING queue. authority stays mandatory and is checked
  // before ANY write, so a batch can never launder a verdict with no human behind
  // it; each item is its own transaction and one bad item cannot sink the rest.
  adjudicateBatch(o: { items: Array<{ candidateId: string; decision: 'PROMOTE' | 'REJECT' | 'SUPERSEDE'; rationale?: string }>; authority: string; scope?: 'production' | 'acceptance-test' }) {
    if (typeof o?.authority !== 'string' || o.authority.trim().length === 0)
      throw new Error('authority required — adjudication needs an explicit human authority');
    if (!Array.isArray(o.items)) throw new Error('adjudicateBatch requires items[]');
    let done = 0;
    const failed: Array<{ candidateId: string; error: string }> = [];
    for (const item of o.items) {
      try {
        this.adjudicate({ candidateId: item.candidateId, decision: item.decision, authority: o.authority, rationale: item.rationale, scope: o.scope });
        done++;
      } catch (e) {
        failed.push({ candidateId: String(item?.candidateId), error: e instanceof Error ? e.message : String(e) });
      }
    }
    return { done, failed };
  }

  // ---- releases / rollback ---------------------------------------------------
  snapshot(note?: string) {
    const releaseId = `rel-${uuid()}`;
    this.db.exec('BEGIN');
    try {
      this.stmt('INSERT INTO releases(releaseId,createdAt,note) VALUES (?,?,?)').run(releaseId, now(), note ?? null);
      this.stmt('INSERT INTO release_claims(releaseId,claimId,status) SELECT ?, claimId, status FROM claims').run(releaseId);
      this.stmt('INSERT INTO release_candidates(releaseId,candidateId,status) SELECT ?, candidateId, status FROM candidates').run(releaseId);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return { releaseId };
  }

  rollback(releaseId: string) {
    const rel = this.stmt('SELECT * FROM releases WHERE releaseId = ?').get(releaseId);
    if (!rel) throw new Error(`unknown release ${releaseId}`);
    this.db.exec('BEGIN');
    try {
      this.stmt('DELETE FROM claims_fts WHERE claimId NOT IN (SELECT claimId FROM release_claims WHERE releaseId = ?)').run(releaseId);
      this.stmt('DELETE FROM adjudications WHERE candidateId NOT IN (SELECT candidateId FROM release_candidates WHERE releaseId = ?)').run(releaseId);
      // Adjudications recorded AFTER the snapshot for candidates that existed at
      // snapshot time must also go — otherwise a rolled-back PENDING candidate
      // keeps the adjudication that promoted it.
      this.stmt(`DELETE FROM adjudications WHERE at > (SELECT createdAt FROM releases WHERE releaseId = ?)
        AND candidateId IN (SELECT candidateId FROM release_candidates WHERE releaseId = ?)`).run(releaseId, releaseId);
      // Claims materialized after the snapshot (e.g. by adjudicate PROMOTE) are
      // not in release_claims and must be removed, not just re-stated — a true
      // rollback restores the claim SET, not only claim statuses.
      this.stmt('DELETE FROM claims WHERE claimId NOT IN (SELECT claimId FROM release_claims WHERE releaseId = ?)').run(releaseId);
      this.stmt('UPDATE claims SET status = (SELECT status FROM release_claims WHERE release_claims.releaseId = ? AND release_claims.claimId = claims.claimId) WHERE claimId IN (SELECT claimId FROM release_claims WHERE releaseId = ?)').run(releaseId, releaseId);
      this.stmt('DELETE FROM candidates WHERE candidateId NOT IN (SELECT candidateId FROM release_candidates WHERE releaseId = ?)').run(releaseId);
      this.stmt('UPDATE candidates SET status = (SELECT status FROM release_candidates WHERE release_candidates.releaseId = ? AND release_candidates.candidateId = candidates.candidateId) WHERE candidateId IN (SELECT candidateId FROM release_candidates WHERE releaseId = ?)').run(releaseId, releaseId);
      this.stmt('DELETE FROM cases WHERE caseId NOT IN (SELECT caseId FROM candidates WHERE caseId IS NOT NULL)').run();
      // The v7 learning surfaces are append-only and timestamped, so nothing
      // recorded after the snapshot belongs to it. Restoring claims and
      // candidates alone would leave a rolled-back release's observations and
      // experience graph in place, still readable by later queries.
      const cutoff = '(SELECT createdAt FROM releases WHERE releaseId = ?)';
      this.stmt(`DELETE FROM experience_edges WHERE createdAt > ${cutoff}`).run(releaseId);
      this.stmt(`DELETE FROM experience_nodes WHERE createdAt > ${cutoff}`).run(releaseId);
      this.stmt('DELETE FROM observations WHERE ingestedAt > (SELECT createdAt FROM releases WHERE releaseId = ?)').run(releaseId);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return { releaseId, restored: true };
  }

  // ---- invalidation ----------------------------------------------------------
  invalidate(opts: { entryId?: string; path?: string }) {
    if (!opts.entryId && !opts.path) throw new Error('invalidate requires entryId or path');
    return { invalidated: this.markClaimsFromSource('STALE_SOURCE_CHANGED', opts) };
  }

  supersede(opts: { claimId: string; byClaimId: string; at?: string }) {
    const target = this.stmt('SELECT claimId FROM claims WHERE claimId = ?').get(opts.claimId);
    const source = this.stmt('SELECT claimId FROM claims WHERE claimId = ?').get(opts.byClaimId);
    if (!target || !source) throw new Error('supersede requires both claims to exist');
    this.db.exec('BEGIN');
    try {
      this.stmt("UPDATE claims SET status = 'SUPERSEDED', supersededBy = ? WHERE claimId = ?").run(opts.byClaimId, opts.claimId);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return { superseded: opts.claimId, by: opts.byClaimId };
  }

  domain(name: string) {
    const units = this.stmt(
      `SELECT DISTINCT u.* FROM units u WHERE u.kind = ?
       OR u.unitId IN (SELECT unitId FROM claims WHERE contextPlatform = ?)
       OR u.unitId IN (SELECT unitId FROM skills WHERE name LIKE ? OR namespace LIKE ?)
       OR u.relPath LIKE ?`,
    ).all(name, name, `%${name}%`, `%${name}%`, `%${name}%`) as Array<Record<string, unknown>>;
    const claims = this.stmt('SELECT * FROM claims WHERE contextPlatform = ? OR kind = ? OR subject = ? LIMIT 500').all(name, name, name) as Array<Record<string, unknown>>;
    const skills = this.stmt('SELECT * FROM skills WHERE akDisposition != ? AND (name LIKE ? OR namespace LIKE ? OR ? = ?)').all('EXCLUDED_AK_SKILL', `%${name}%`, `%${name}%`, name, '*');
    const gaps = this.stmt("SELECT unitId, COUNT(*) AS n FROM artifacts WHERE disposition IN ('BLOCKED','PENDING') GROUP BY unitId").all();
    return { domain: name, units, claims, eligibleSkills: skills, gaps, insufficientEvidence: claims.length === 0 && units.length === 0 };
  }

  recommend(opts: PackOpts) {
    const pack = this.contextPack(opts);
    const top = pack.claims.slice(0, 10);
    const quality = this.qualityCount(pack.claims);
    const targetNs = opts.namespace ?? this.inferQueryNamespace(opts);
    const firstClaim = pack.claims[0];
    const topScore = firstClaim && typeof firstClaim.score === 'number' ? firstClaim.score : 0;
    const mismatchDominates = this.isNamespaceMismatchDominant(pack.claims, targetNs);
    const lowTopScore = pack.claims.length > 0 && topScore < TOP_SCORE_MIN_THRESHOLD;
    const abstained = quality < MIN_QUALITY_CLAIMS || lowTopScore || mismatchDominates;
    const reasonCode = abstained
      ? (mismatchDominates
          ? 'NAMESPACE_MISMATCH'
          : (lowTopScore && !opts.platform)
            ? 'LOW_CONFIDENCE'
            : this.abstainReason(opts))
      : null;
    const receipt = this.receipt({
      task: opts.task,
      packId: pack.packId,
      recommendation: abstained ? `ABSTAIN: ${reasonCode}` : `see ${top.length} anchored claim(s)`,
      abstained,
    });
    return { pack, recommendation: receipt.recommendation, abstained, reasonCode, receiptId: receipt.receiptId, differences: pack.conflicts, risks: pack.unknowns };
  }

  revoke(opts: { entryId?: string; path?: string }) {
    if (!opts.entryId && !opts.path) throw new Error('revoke requires entryId or path');
    // permission revocation: claims from a restricted source become invisible.
    return { revoked: this.markClaimsFromSource('REVOKED', opts) };
  }

  // One statement for every claim whose evidence matches the entry, the artifact
  // path or the evidence path. Evidence with entryId NULL (git-derived claims,
  // files that never reached the content ledger) still matches on e.path. An
  // absent selector binds NULL, which matches nothing, so an entryId-only call
  // cannot match evidence whose path is empty.
  private markClaimsFromSource(status: string, opts: { entryId?: string; path?: string }): number {
    const res = this.stmt(
      `UPDATE claims SET status = ? WHERE claimId IN (
         SELECT claimId FROM evidence WHERE entryId = ?
         UNION SELECT claimId FROM evidence WHERE path = ?
         UNION SELECT e.claimId FROM evidence e JOIN artifacts a ON a.entryId = e.entryId WHERE a.absPath = ?
       )`,
    ).run(status, opts.entryId ?? null, opts.path ?? null, opts.path ?? null);
    return Number(res.changes);
  }

  // ---- v4: Experience Graph (§14) ------------------------------------------
  recordExperienceNode(opts: { kind: string; refId?: string; label?: string; context?: string }) {
    opts = this.clean(opts);
    return { nodeId: this.writeExperienceNode(opts.kind, opts.refId ?? null, opts.label ?? null, opts.context ?? null) };
  }

  private writeExperienceNode(kind: string, refId: string | null, label: string | null, context: string | null) {
    const nodeId = `exp-${uuid()}`;
    this.stmt('INSERT INTO experience_nodes(nodeId,kind,refId,label,context,createdAt) VALUES (?,?,?,?,?,?)')
      .run(nodeId, kind, refId, label, context, now());
    return nodeId;
  }

  recordExperienceEdge(opts: { fromNodeId: string; toNodeId: string; kind: string; evidence?: string }) {
    opts = this.clean(opts);
    return { edgeId: this.writeExperienceEdge(opts.fromNodeId, opts.toNodeId, opts.kind, opts.evidence ?? null) };
  }

  private writeExperienceEdge(fromNodeId: string, toNodeId: string, kind: string, evidence: string | null) {
    const edgeId = `edge-${uuid()}`;
    this.stmt('INSERT INTO experience_edges(edgeId,fromNodeId,toNodeId,kind,evidence,createdAt) VALUES (?,?,?,?,?,?)')
      .run(edgeId, fromNodeId, toNodeId, kind, evidence, now());
    return edgeId;
  }

  experienceChain(fromNodeId: string, depth = 10) {
    const visited = new Set<string>();
    const chain: Array<Record<string, unknown>> = [];
    const queue: Array<{ id: string; d: number }> = [{ id: fromNodeId, d: 0 }];
    const nodeStmt = this.stmt('SELECT * FROM experience_nodes WHERE nodeId = ?');
    const edgesStmt = this.stmt('SELECT * FROM experience_edges WHERE fromNodeId = ?');
    while (queue.length && chain.length < 200) {
      const { id: nid, d } = queue.shift()!;
      if (visited.has(nid) || d > depth) continue;
      visited.add(nid);
      const node = nodeStmt.get(nid) as Record<string, unknown> | undefined;
      if (!node) continue;
      const edges = edgesStmt.all(nid) as Array<Record<string, unknown>>;
      chain.push({ ...node, edges });
      for (const e of edges) queue.push({ id: e.toNodeId as string, d: d + 1 });
    }
    return chain;
  }

  // ---- v4: Anti-Pattern Library (§28) ----------------------------------------
  recordAntiPattern(opts: { name: string; whatNotToDo?: string; symptoms?: string; evidence?: string; affectedPlatform?: string; replacement?: string }) {
    opts = this.clean(opts);
    const patternId = `ap-${uuid()}`;
    this.stmt('INSERT INTO anti_patterns(patternId,name,whatNotToDo,symptoms,evidence,affectedPlatform,replacement,status,createdAt) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(patternId, opts.name, opts.whatNotToDo ?? null, opts.symptoms ?? null, opts.evidence ?? null, opts.affectedPlatform ?? null, opts.replacement ?? null, 'OBSERVED', now());
    return { patternId };
  }

  antiPatterns(opts?: { platform?: string; status?: string } & ListPage) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts?.platform) { where.push('affectedPlatform = ?'); args.push(opts.platform); }
    if (opts?.status) { where.push('status = ?'); args.push(opts.status); }
    const sql = `SELECT * FROM anti_patterns${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY createdAt DESC LIMIT ? OFFSET ?`;
    return this.stmt(sql).all(...args as never[], ...pageArgs(opts));
  }

  // ---- v4: Workaround Library (§29) ------------------------------------------
  recordWorkaround(opts: { problem: string; condition?: string; solution?: string; reason?: string; platform?: string; version?: string; evidence?: string }) {
    opts = this.clean(opts);
    const workaroundId = `wa-${uuid()}`;
    this.stmt('INSERT INTO workarounds(workaroundId,problem,condition,solution,reason,platform,version,evidence,stillValid,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(workaroundId, opts.problem, opts.condition ?? null, opts.solution ?? null, opts.reason ?? null, opts.platform ?? null, opts.version ?? null, opts.evidence ?? null, 1, now());
    return { workaroundId };
  }

  workarounds(opts?: { platform?: string; stillValid?: boolean } & ListPage) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts?.platform) { where.push('platform = ?'); args.push(opts.platform); }
    if (opts?.stillValid !== undefined) { where.push('stillValid = ?'); args.push(opts.stillValid ? 1 : 0); }
    const sql = `SELECT * FROM workarounds${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY createdAt DESC LIMIT ? OFFSET ?`;
    return this.stmt(sql).all(...args as never[], ...pageArgs(opts));
  }

  // ---- v4: Fix Patterns (§31) -------------------------------------------------
  recordFixPattern(opts: { before?: string; after?: string; why?: string; evidence?: string; lesson?: string; platform?: string }) {
    opts = this.clean(opts);
    const fixId = `fix-${uuid()}`;
    this.stmt('INSERT INTO fix_patterns(fixId,before,after,why,evidence,lesson,platform,createdAt) VALUES (?,?,?,?,?,?,?,?)')
      .run(fixId, opts.before ?? null, opts.after ?? null, opts.why ?? null, opts.evidence ?? null, opts.lesson ?? null, opts.platform ?? null, now());
    return { fixId };
  }

  fixPatterns(opts?: { platform?: string } & ListPage) {
    const where = opts?.platform ? 'WHERE platform = ?' : '';
    const args = opts?.platform ? [opts.platform] : [];
    return this.stmt(`SELECT * FROM fix_patterns ${where} ORDER BY createdAt DESC LIMIT ? OFFSET ?`).all(...args as never[], ...pageArgs(opts, 50));
  }

  // ---- v4: Case-Based Reasoning (§16) ----------------------------------------
  // Same platform policy as query() applied to ALL six collections: when a
  // platform is requested, untagged rows are excluded unless includeGlobal.
  findSimilar(opts: { task: string; platform?: string; limit?: number; includeGlobal?: boolean; namespace?: CoreNamespace }) {
    const limit = Math.max(1, Math.min(opts.limit ?? 10, 50));
    // Same term hygiene as query(): a function word must not be what makes a
    // case, decision, or claim "similar" to the task.
    const contentTerms = buildFtsTerms(opts.task);
    const terms = contentTerms.map((t) => `"${t.replace(/"/g, '""')}"*`);
    const orQ = terms.join(' OR ');
    const claimArgs: unknown[] = [];
    const claimPred = this.platformPredicate('c.contextPlatform', opts, claimArgs);
    const policyPred = this.eligibleContentPredicate('c');
    const claimNsPred = opts.namespace ? 'AND c.namespace = ?' : '';
    if (opts.namespace) claimArgs.push(opts.namespace);
    const claims = terms.length
      ? this.stmt(`SELECT c.*, bm25(claims_fts) AS rank FROM claims_fts f JOIN claims c ON c.claimId = f.claimId WHERE claims_fts MATCH ? AND c.status NOT IN ('STALE_SOURCE_CHANGED','REVOKED','SUPERSEDED') AND ${policyPred} AND ${claimPred} ${claimNsPred} ORDER BY rank LIMIT ?`).all(orQ, ...claimArgs as never[], limit)
      : [];
    const compiledTerms = compileCoverageTerms(contentTerms);
    const caseArgs: unknown[] = [];
    const casePred = this.platformPredicate('platform', opts, caseArgs);
    const caseNsPred = opts.namespace ? 'AND namespace = ?' : '';
    if (opts.namespace) caseArgs.push(opts.namespace);
    const cases = this.similarRows('cases', ['task', 'context'], opts.task, compiledTerms, `${casePred} ${caseNsPred}`, caseArgs, limit);
    const decArgs: unknown[] = [];
    const decPred = this.platformPredicate('platform', opts, decArgs);
    const decNsPred = opts.namespace ? 'AND namespace = ?' : '';
    if (opts.namespace) decArgs.push(opts.namespace);
    const decisions = this.similarRows('decisions', ['statement', 'context', 'chosen'], opts.task, compiledTerms, `${decPred} ${decNsPred}`, decArgs, limit);
    const apArgs: unknown[] = [];
    const apPred = this.platformPredicate('affectedPlatform', opts, apArgs);
    const antiPatterns = this.similarRows('anti_patterns', ['name', 'whatNotToDo', 'symptoms'], opts.task, compiledTerms, apPred, apArgs, limit);
    const waArgs: unknown[] = [];
    const waPred = this.platformPredicate('platform', opts, waArgs);
    const workarounds = this.similarRows('workarounds', ['problem', 'condition', 'solution'], opts.task, compiledTerms, waPred, waArgs, limit);
    const fpArgs: unknown[] = [];
    const fpPred = this.platformPredicate('platform', opts, fpArgs);
    const fixPatterns = this.similarRows('fix_patterns', ['before', 'after', 'lesson'], opts.task, compiledTerms, fpPred, fpArgs, limit);
    return { claims, cases, decisions, antiPatterns, workarounds, fixPatterns };
  }

  // Matching the whole request as one LIKE substring returned nothing for any
  // multi-word task. Scoring runs on folded text because SQLite LIKE does not
  // fold Vietnamese diacritics.
  private similarRows(table: string, columns: string[], task: string, compiledTerms: string[][], where: string, args: unknown[], limit: number): Array<Record<string, unknown>> {
    const pool = (this.stmt(`SELECT * FROM ${table} WHERE ${where} ORDER BY createdAt DESC LIMIT ?`)
      .all(...args as never[], SIMILAR_CANDIDATE_POOL) as Array<Record<string, unknown>>)
      .map((row, order) => ({ row, order, text: columns.map((c) => row[c]).filter((v) => typeof v === 'string').join('\n') }));
    if (compiledTerms.length === 0) {
      const needle = foldTerm((task ?? '').trim());
      return needle ? pool.filter((s) => foldTerm(s.text).includes(needle)).slice(0, limit).map((s) => s.row) : [];
    }
    const required = compiledTerms.length >= 3 ? 2 : 1;
    return pool
      .map((s) => ({ ...s, hit: contentCoverageCompiled(s.text, compiledTerms) }))
      .filter((s) => s.hit >= required)
      .sort((a, b) => b.hit - a.hit || a.order - b.order)
      .slice(0, limit)
      .map((s) => s.row);
  }

  // ---- v4: Uncertainty Engine (§37) ------------------------------------------
  classifyUncertainty(opts: { claimId?: string; task?: string; platform?: string }) {
    if (opts.claimId) {
      const claim = this.stmt('SELECT * FROM claims WHERE claimId = ?').get(opts.claimId) as Record<string, unknown> | undefined;
      if (!claim) return { level: 'UNKNOWN', reason: 'claim not found' };
      const conflicts = this.stmt("SELECT COUNT(*) AS n FROM conflicts WHERE state = 'UNRESOLVED' AND subject = ?").get((claim.subject as string) ?? '') as { n: number };
      if (conflicts.n > 0) return { level: 'CONFLICTED', reason: `${conflicts.n} unresolved conflict(s)` };
      const evidence = this.stmt('SELECT COUNT(*) AS n FROM evidence WHERE claimId = ?').get(opts.claimId) as { n: number };
      if (claim.status === 'PROMOTED' && evidence.n >= 2) return { level: 'STRONGLY_SUPPORTED', reason: `${evidence.n} evidence anchors` };
      if (claim.status === 'PROMOTED' || claim.status === 'ACTIVE') return { level: 'PROBABLE', reason: 'promoted/active with evidence' };
      return { level: 'UNKNOWN', reason: `status=${claim.status}` };
    }
    const claims = this.queryInternal({ text: opts.task ?? '', platform: opts.platform, limit: 5 }, { attachAnchors: false });
    if (claims.length === 0) return { level: 'UNKNOWN', reason: 'no matching claims' };
    const promoted = claims.filter((c) => c.status === 'PROMOTED').length;
    if (promoted >= 2) return { level: 'STRONGLY_SUPPORTED', reason: `${promoted} promoted claims` };
    if (claims.length >= 3) return { level: 'PROBABLE', reason: `${claims.length} claims` };
    return { level: 'UNKNOWN', reason: 'insufficient evidence' };
  }

  // ---- v4: Knowledge Decay (§36) ---------------------------------------------
  // Shared where/args for decayCheck (rows) and decayCounts (counts) so both
  // describe exactly the same scope.
  private decayScope(opts?: { staleDays?: number; platform?: string; unitIds?: string[]; includeGlobal?: boolean }) {
    const staleDays = opts?.staleDays ?? 90;
    const { cutoff, deferred } = this.decayCutoff(staleDays);
    // Diagnostics is a caller-scoped contract: when a platform or units are
    // given, decay outside that scope must not flip the pack's healthy gate —
    // un-actionable cross-platform debt is the alert-fatigue failure mode.
    const staleWhere: string[] = [
      "status NOT IN ('STALE_SOURCE_CHANGED','REVOKED','SUPERSEDED')",
      "(lastSeen IS NULL OR lastSeen < ?) AND createdAt < ?",
    ];
    if (deferred) staleWhere.push('0 = 1');
    const staleArgs: unknown[] = [cutoff, cutoff];
    const agingWhere: string[] = ['agingSince IS NOT NULL AND agingSince < ?'];
    const agingArgs: unknown[] = [cutoff];
    let scopeCond = '';
    const scopeArgs: unknown[] = [];
    if (opts?.unitIds?.length) {
      scopeCond = 'unitId IN (SELECT value FROM json_each(?))';
      const jsonUnits = JSON.stringify(opts.unitIds);
      scopeArgs.push(jsonUnits);
      staleWhere.push(scopeCond);
      staleArgs.push(jsonUnits);
      agingWhere.push(scopeCond);
      agingArgs.push(jsonUnits);
    } else if (opts?.platform) {
      // includeGlobal parity with pendingWhere: a platform-scoped pack still
      // sees platform-agnostic (NULL) claims when it opted into global content;
      // without the flag, NULL-platform decay stays out of scope.
      scopeCond = opts.includeGlobal
        ? '(contextPlatform = ? OR contextPlatform IS NULL)'
        : 'contextPlatform = ?';
      scopeArgs.push(opts.platform);
      staleWhere.push(scopeCond);
      staleArgs.push(opts.platform);
      agingWhere.push(scopeCond);
      agingArgs.push(opts.platform);
    }
    return { staleWhere, staleArgs, agingWhere, agingArgs, scopeCond, scopeArgs, cutoff, deferred };
  }

  decayCheck(opts?: { staleDays?: number; platform?: string; unitIds?: string[]; includeGlobal?: boolean }) {
    const { staleWhere, staleArgs, agingWhere, agingArgs, cutoff } = this.decayScope(opts);
    const stale = this.stmt(
      `SELECT claimId, statement, status, lastSeen, createdAt FROM claims
       WHERE ${staleWhere.join(' AND ')}`,
    ).all(...staleArgs as never[]);
    const aging = this.stmt(
      `SELECT claimId, statement, status, agingSince FROM claims
       WHERE ${agingWhere.join(' AND ')}`,
    ).all(...agingArgs as never[]);
    return { stale, aging, cutoff };
  }

  // Same scope as decayCheck, counts only: the pack diagnostics need two
  // numbers and must not materialise every decayed claim statement per turn.
  private decayCounts(opts?: { staleDays?: number; platform?: string; unitIds?: string[]; includeGlobal?: boolean }) {
    const { scopeCond, scopeArgs, cutoff, deferred } = this.decayScope(opts);
    const staleExpr = deferred
      ? '0'
      : "COALESCE(SUM(CASE WHEN status NOT IN ('STALE_SOURCE_CHANGED','REVOKED','SUPERSEDED') AND (lastSeen IS NULL OR lastSeen < ?) AND createdAt < ? THEN 1 ELSE 0 END), 0)";
    const sql = `SELECT ${staleExpr} AS staleCount, COALESCE(SUM(CASE WHEN agingSince IS NOT NULL AND agingSince < ? THEN 1 ELSE 0 END), 0) AS agingCount FROM claims${scopeCond ? ` WHERE ${scopeCond}` : ''}`;
    const args: unknown[] = deferred ? [cutoff, ...scopeArgs] : [cutoff, cutoff, cutoff, ...scopeArgs];
    const row = this.stmt(sql).get(...args as never[]) as { staleCount: number; agingCount: number };
    return { staleCount: Number(row.staleCount), agingCount: Number(row.agingCount) };
  }

  // `record: true` appends a `corpus_audit` row; every other call computes the
  // audit without persisting it. Recording is opt-in, never the default: the
  // MCP surface invokes this method with no options at all, so a record-by-
  // default posture would append a row on every read — the same defect class
  // as a health poll that grows the store. Only a real audit run should persist.
  corpusAudit(opts: { record?: boolean } = {}) {
    const s = this.stats();
    const disp = this.stmt('SELECT disposition, COUNT(*) AS n FROM artifacts GROUP BY disposition').all() as Array<{ disposition: string; n: number }>;
    const byDisp: Record<string, number> = {};
    for (const r of disp) byDisp[r.disposition] = r.n;
    const discovered = s.artifacts;
    const analyzed = (byDisp['ANALYZED_NO_CLAIM'] ?? 0) + (byDisp['ANALYZED_WITH_CLAIMS'] ?? 0);
    const extracted = byDisp['ANALYZED_WITH_CLAIMS'] ?? 0;
    const blocked = byDisp['BLOCKED'] ?? 0;
    const blockedReasonless = (this.stmt("SELECT COUNT(*) AS n FROM artifacts WHERE disposition = 'BLOCKED' AND (reason IS NULL OR reason = '')").get() as { n: number }).n;
    const pending = discovered - analyzed - (byDisp['EXCLUDED'] ?? 0) - blocked;
    const connected = (this.stmt('SELECT COUNT(DISTINCT entryId) AS n FROM evidence WHERE entryId IS NOT NULL').get() as { n: number }).n;
    const unresolved = (this.stmt("SELECT COUNT(*) AS n FROM conflicts WHERE state = 'UNRESOLVED'").get() as { n: number }).n;
    const rules = (this.stmt("SELECT COUNT(*) AS n FROM claims WHERE kind IN ('RULE','CONSTRAINT')").get() as { n: number }).n;
    // The blocked-reason histogram is the only surface that can print WHY the
    // blocked artifacts are blocked: the count alone was stored for every audit
    // while the reasons themselves had no read path. NULL/empty reasons are
    // bucketed as '(none)' so the histogram reconciles with `blocked`.
    const blockedReasons: Record<string, number> = {};
    for (const r of this.stmt("SELECT reason, COUNT(*) AS n FROM artifacts WHERE disposition = 'BLOCKED' GROUP BY reason").all() as Array<{ reason: string | null; n: number }>) {
      blockedReasons[r.reason && r.reason !== '' ? r.reason : '(none)'] = r.n;
    }
    // coveragePct = claim-yield: share of discovered artifacts that produced
    // claims. A corpus where most artifacts yield nothing reports a low number —
    // never masked as 100% (§3, §50).
    const coveragePct = discovered > 0 ? Math.round((extracted / discovered) * 1000) / 10 : 0;
    const processedPct = discovered > 0 ? Math.round(((analyzed + (byDisp['EXCLUDED'] ?? 0)) / discovered) * 1000) / 10 : 0;
    const reasonsJson = JSON.stringify({ byDisposition: byDisp, blockedReasonless, blockedReasons, pending });
    const auditId = `audit-${uuid()}`;
    const pendingCands = (this.stmt("SELECT COUNT(*) AS n FROM candidates WHERE status = 'PENDING'").get() as { n: number }).n;
    const recorded = opts.record === true;
    if (recorded) {
      this.stmt('INSERT INTO corpus_audit(auditId,artifactsDiscovered,artifactsRead,artifactsAnalyzed,artifactsClassified,artifactsConnected,artifactsExtracted,blocked,reasonsJson,unresolved,coveragePct,rulesGenerated,candidatesPending,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(auditId, discovered, analyzed, analyzed, analyzed, connected, extracted, blocked, reasonsJson, unresolved, coveragePct, rules, pendingCands, now());
    }
    return { auditId: recorded ? auditId : null, artifacts: discovered, claims: s.claims, analyzed, extracted, connected, blocked, blockedReasonless, blockedReasons, pending, unresolved, coveragePct, processedPct, candidatesPending: pendingCands };
  }

  // ---- v4: Knowledge-gap classification (R7, item 30) ---------------------------
  // Per-platform gap signal. Three distinct kinds, never collapsed into one
  // number: NO_EVIDENCE (never had claims), STALE (has claims, none fresh),
  // CONFLICTED (has claims + unresolved conflicts). NONE = covered.
  knowledgeGaps(opts?: { staleDays?: number; platform?: string }) {
    const staleDays = opts?.staleDays ?? 90;
    const { cutoff, deferred } = this.decayCutoff(staleDays);
    // While the decay epoch is inside the window every claim still counts as fresh ('' is below every timestamp).
    const freshCutoff = deferred ? '' : cutoff;
    const platforms = (this.stmt(
      `SELECT p FROM (
         SELECT contextPlatform AS p FROM claims WHERE contextPlatform IS NOT NULL
         UNION SELECT platform FROM conflicts WHERE platform IS NOT NULL
         UNION SELECT platform FROM cases WHERE platform IS NOT NULL
         UNION SELECT platform FROM decisions WHERE platform IS NOT NULL
         UNION SELECT affectedPlatform FROM anti_patterns WHERE affectedPlatform IS NOT NULL
         UNION SELECT platform FROM workarounds WHERE platform IS NOT NULL
         UNION SELECT platform FROM fix_patterns WHERE platform IS NOT NULL
         UNION SELECT platform FROM platform_semantics WHERE platform IS NOT NULL
       ) ORDER BY p`,
    ).all() as Array<{ p: string }>).map((r) => r.p);
    const scoped = opts?.platform;
    // One aggregate for every platform: active/fresh claim counts and unresolved
    // conflicts. A platform-scoped call narrows both arms to that platform.
    const stats = new Map<string, { active: number; fresh: number; unresolved: number }>();
    const aggregate = this.stmt(
      `SELECT p, SUM(active) AS active, SUM(fresh) AS fresh, SUM(unresolved) AS unresolved FROM (
         SELECT contextPlatform AS p, 1 AS active,
                CASE WHEN createdAt >= ? OR lastSeen >= ? THEN 1 ELSE 0 END AS fresh, 0 AS unresolved
         FROM claims
         WHERE contextPlatform IS NOT NULL AND status NOT IN ('STALE_SOURCE_CHANGED','REVOKED','SUPERSEDED')
         ${scoped ? 'AND contextPlatform = ?' : ''}
         UNION ALL
         SELECT platform AS p, 0, 0, 1 FROM conflicts
         WHERE state = 'UNRESOLVED' AND platform IS NOT NULL ${scoped ? 'AND platform = ?' : ''}
       ) GROUP BY p`,
    ).all(...(scoped ? [freshCutoff, freshCutoff, scoped, scoped] : [freshCutoff, freshCutoff]) as never[]) as Array<{ p: string; active: number; fresh: number; unresolved: number }>;
    for (const r of aggregate) stats.set(r.p, { active: Number(r.active), fresh: Number(r.fresh), unresolved: Number(r.unresolved) });
    const gaps = platforms
      // A platform-scoped pack reports only its own platform's gap; an
      // out-of-scope gap the caller cannot act on must not flip healthy.
      .filter((p) => !scoped || p === scoped)
      .map((platform) => {
      const { active, fresh, unresolved } = stats.get(platform) ?? { active: 0, fresh: 0, unresolved: 0 };
      const kind = active === 0 ? 'NO_EVIDENCE' : unresolved > 0 ? 'CONFLICTED' : fresh === 0 ? 'STALE' : 'NONE';
      return { platform, kind, activeClaims: active, freshClaims: fresh, unresolvedConflicts: unresolved };
    });
    return { staleDays, cutoff, gaps };
  }

  // ---- v4: Phase Gates (§51) ---------------------------------------------------
  // `record: true` persists a `phase_gates` row; every other call evaluates the
  // gate without writing. Recording is opt-in, never the default: the MCP
  // surface invokes this method with no options, so a record-by-default posture
  // appends a row on every read and the table fills with pseudo-phase rows.
  checkPhaseGate(phase: string, gate: string, opts: { record?: boolean } = {}) {
    const gateId = `gate-${uuid()}`;
    let passed = 0;
    let detail = '';
    if (gate === 'coverage') {
      // §3/§50: every artifact must hold a terminal disposition; BLOCKED counts
      // only with a recorded reason. Claim-yield is reported, not gated.
      const nonTerminal = (this.stmt(
        `SELECT COUNT(*) AS n FROM artifacts WHERE disposition NOT IN ('ANALYZED_NO_CLAIM','ANALYZED_WITH_CLAIMS','EXCLUDED','BLOCKED')
         OR (disposition = 'BLOCKED' AND (reason IS NULL OR reason = ''))`,
      ).get() as { n: number }).n;
      const total = (this.stmt('SELECT COUNT(*) AS n FROM artifacts').get() as { n: number }).n;
      passed = total > 0 && nonTerminal === 0 ? 1 : 0;
      detail = `${nonTerminal} artifacts non-terminal or BLOCKED without reason (of ${total})`;
    } else if (gate === 'evidence') {
      const noEvidence = this.stmt('SELECT COUNT(*) AS n FROM claims WHERE claimId NOT IN (SELECT DISTINCT claimId FROM evidence)').get() as { n: number };
      passed = noEvidence.n === 0 ? 1 : 0;
      detail = `${noEvidence.n} claims without evidence`;
    } else if (gate === 'conflict') {
      const unresolved = (this.stmt("SELECT COUNT(*) AS n FROM conflicts WHERE state = 'UNRESOLVED'").get() as { n: number }).n;
      passed = unresolved === 0 ? 1 : 0;
      detail = `${unresolved} unresolved conflicts`;
    } else if (gate === 'temporal') {
      const stale = (this.stmt("SELECT COUNT(*) AS n FROM claims WHERE status = 'STALE_SOURCE_CHANGED'").get() as { n: number }).n;
      passed = stale === 0 ? 1 : 0;
      detail = `${stale} stale claims`;
    } else if (gate === 'promotion') {
      const pending = (this.stmt("SELECT COUNT(*) AS n FROM candidates WHERE status = 'PENDING'").get() as { n: number }).n;
      passed = pending === 0 ? 1 : 0;
      detail = `${pending} pending candidates`;
    } else if (gate === 'regression') {
      const lastReg = this.stmt('SELECT replayResult, replayedAt FROM regressions ORDER BY createdAt DESC, rowid DESC LIMIT 1').get() as { replayResult?: string; replayedAt?: string } | undefined;
      // A verdict only counts when a replay produced it. replayResult without a
      // replayedAt is an asserted value, not an observed one, so it cannot open
      // the gate — the migration that withdrew legacy assertions makes this
      // branch unreachable for stored rows, and it stays as the guard for
      // anything that reaches the table another way.
      passed = lastReg?.replayResult === 'PASS' && lastReg.replayedAt != null ? 1 : 0;
      detail = !lastReg ? 'no regression run'
        : lastReg.replayResult == null ? 'last regression recorded but never replayed'
        : lastReg.replayedAt == null ? `last regression asserts ${lastReg.replayResult} with no replay — not adjudicated`
        : `last regression: ${lastReg.replayResult} at ${lastReg.replayedAt}`;
    } else if (gate === 'principles') {
      // Principles carry no evidence rows, so the claims' evidence gate cannot
      // see them. Their invariant is the pair a principle must hold to be
      // load-bearing: a unique normalized statement (dedupe) and an anchor
      // (source or derivedFrom). A corpus that stores the same principle ten
      // times, or a principle with no provenance, fails this gate — the same
      // fail-closed posture as `evidence`. statementHash is content-addressed
      // (sha1 of the normalized key below), so the duplicate check is an
      // indexed aggregate instead of an O(N) row scan; a NULL hash belongs to
      // a pre-v12 row and counts only against itself.
      const dupGroups = (this.stmt(
        `SELECT COUNT(*) AS n FROM (
           SELECT COALESCE(statementHash, 'legacy:' || principleId) AS h, COUNT(*) AS c
           FROM principles WHERE TRIM(statement) != ''
           GROUP BY h HAVING c > 1)`,
      ).get() as { n: number }).n;
      const dupRows = (this.stmt(
        `SELECT COALESCE(SUM(c - 1), 0) AS n FROM (
           SELECT COALESCE(statementHash, 'legacy:' || principleId) AS h, COUNT(*) AS c
           FROM principles WHERE TRIM(statement) != ''
           GROUP BY h HAVING c > 1)`,
      ).get() as { n: number }).n;
      const unanchored = (this.stmt(
        `SELECT COUNT(*) AS n FROM principles
         WHERE (source IS NULL OR source = '') AND (derivedFrom IS NULL OR derivedFrom = '' OR derivedFrom = '[]')`,
      ).get() as { n: number }).n;
      const total = (this.stmt('SELECT COUNT(*) AS n FROM principles').get() as { n: number }).n;
      passed = dupGroups === 0 && unanchored === 0 ? 1 : 0;
      detail = `${dupRows} duplicate normalized statement(s), ${unanchored} unanchored principle(s) (of ${total})`;
    } else {
      passed = 0;
      detail = `unknown gate '${gate}' — fail closed`;
    }
    const recorded = opts.record === true;
    if (recorded) {
      this.stmt('INSERT INTO phase_gates(gateId,phase,gate,passed,detail,checkedAt) VALUES (?,?,?,?,?,?)')
        .run(gateId, phase, gate, passed, detail, now());
    }
    return { gateId: recorded ? gateId : null, phase, gate, passed: Boolean(passed), detail };
  }

  // ---- Core Health -------------------------------------------------------------
  // One composition of the health signal, shared by the CLI and the MCP surface
  // so neither can drift into reporting a different status for the same store.
  // Read-only by construction: gate and audit evaluation is recorded nowhere
  // here, because a UI refresh or a client poll would otherwise write rows on
  // every open and grow the database from a read path.
  //
  // `status` is three-valued rather than a percentage. An empty store cannot
  // support a judgement, so it reports UNKNOWN instead of a flattering score,
  // and DEGRADED names every failing gate in a stable order — a single named
  // gate would mask whichever other gates failed alongside it.
  /**
   * Store generation: `data_version` moves on commits from other connections,
   * `total_changes()` on this connection's own writes. Equal generations mean
   * every gate input read the same rows.
   */
  private storeGeneration(): string {
    const dv = this.stmt('PRAGMA data_version').get();
    const tc = this.stmt('SELECT total_changes() AS n').get();
    const dataVersion = dv && 'data_version' in dv ? String(dv.data_version) : '?';
    const totalChanges = tc && 'n' in tc ? String(tc.n) : '?';
    return `${dataVersion}:${totalChanges}`;
  }

  private readonly healthMemo = generationMemo(
    (opts: { staleDays?: number }) => this.computeHealth(opts),
    HEALTH_CACHE_MS,
  );

  health(opts: { staleDays?: number } = {}) {
    return this.healthMemo(`${this.storeGeneration()}|${opts.staleDays ?? ''}`, opts);
  }

  private computeHealth(opts: { staleDays?: number }) {
    const gate = (name: string) => this.checkPhaseGate('health-surface', name, { record: false });
    const stats = this.stats();
    const audit = this.corpusAudit({ record: false });
    const gates: Record<string, { passed: boolean; detail: string }> = {
      coverage: gate('coverage'),
      evidence: gate('evidence'),
      conflict: gate('conflict'),
      temporal: gate('temporal'),
      promotion: gate('promotion'),
      regression: gate('regression'),
      principles: gate('principles'),
    };
    const empty = stats.artifacts === 0 && stats.claims === 0;
    const failedGates = Object.entries(gates).filter(([, g]) => !g.passed).map(([name]) => name);
    const status = empty ? 'UNKNOWN' : failedGates.length > 0 ? 'DEGRADED' : 'HEALTHY';
    const reasonCode = empty
      ? 'EMPTY_STORE'
      : failedGates.length > 0
        ? failedGates.map((name) => `GATE_${name.toUpperCase()}_FAILED`).join('+')
        : 'ALL_GATES_PASSED';
    return {
      status,
      reasonCode,
      failedGates,
      stats,
      audit,
      decay: this.decayHealth(opts.staleDays),
      gates,
      // The largest store signal reaches the health surface: per-platform gap
      // classification (NO_EVIDENCE / STALE / CONFLICTED / NONE) computed from
      // the same store, so a platform with zero claims is visible here instead
      // of only through a dedicated call nobody makes.
      knowledgeGaps: this.knowledgeGaps(opts.staleDays ? { staleDays: opts.staleDays } : undefined),
      // Uncertainty is scoped to a task or claim by construction. Classifying the
      // corpus-wide newest rows and presenting that as a health signal answers a
      // question nobody asked, so the missing scope is named instead.
      uncertainty: { level: 'UNKNOWN', reason: 'unscoped: uncertainty is per-task/claim, not corpus-wide' },
    };
  }

  // ---- Historical reuse --------------------------------------------------------
  // The reuse metric fixed by the plan: `found + injected + outcome-linked` — how
  // many prior claims a task could reuse, how many actually reached its context
  // pack, and how many of those were later tied to a recorded outcome.
  //
  // Read-only by construction. It measures the packs that were really written for
  // the task, rather than building a pack to measure: a metric that grows the
  // store on every call is the same defect as a health read that appends rows,
  // and it would also report a synthetic answer instead of what the task reused.
  reuseMetric(opts: { task: string; limit?: number }) {
    if (!opts?.task) throw new Error('reuseMetric requires a task');
    const foundRows = this.queryInternal({ text: opts.task, limit: opts.limit ?? 200 }, { attachAnchors: false }) as Array<{ claimId: string }>;
    const foundIds = foundRows.map((r) => r.claimId).sort();
    // "Latest" means last issued, not first created: the dedupe upsert refreshes
    // lastIssuedAt on every re-issue while createdAt stays put. COALESCE covers
    // rows written before the column existed; rowid and packId break same-millisecond
    // ties by real insert order and stable key so the pick stays deterministic.
    const packRow = this.stmt(
      'SELECT packId, claimIdsJson FROM packs WHERE task = ? ORDER BY COALESCE(lastIssuedAt, createdAt) DESC, rowid DESC, packId DESC LIMIT 1',
    ).get(opts.task) as { packId: string; claimIdsJson: string } | undefined;
    const injectedIds = packRow ? (JSON.parse(packRow.claimIdsJson) as string[]).slice().sort() : [];
    const injectedFlag: Record<string, true> = {};
    for (const id of injectedIds) injectedFlag[id] = true;
    const linkedFlag: Record<string, true> = {};
    if (packRow) {
      const linkRows = this.stmt(
        `SELECT p.claimIdsJson AS ids FROM cases c
         JOIN receipts r ON r.receiptId = c.verificationRef
         JOIN packs p ON p.packId = r.packId
         WHERE c.task = ? AND p.packId = ?`,
      ).all(opts.task, packRow.packId) as Array<{ ids: string }>;
      for (const row of linkRows) {
        for (const id of JSON.parse(row.ids) as string[]) if (injectedFlag[id]) linkedFlag[id] = true;
      }
      // Second witness: the case was explicitly linked to the pack it consumed, and
      // the claims that pack ACTUALLY injected (ledger) intersect what it returned.
      const injectedRows = this.stmt(
        `SELECT DISTINCT i.claimId AS claimId FROM cases c
         JOIN outcome_pack_links l ON l.caseId = c.caseId
         JOIN pack_injections i ON i.packId = l.packId
         WHERE c.task = ? AND l.packId = ?`,
      ).all(opts.task, packRow.packId) as Array<{ claimId: string }>;
      for (const row of injectedRows) if (injectedFlag[row.claimId]) linkedFlag[row.claimId] = true;
    }
    return {
      metric: 'found + injected + outcome-linked',
      task: opts.task,
      packId: packRow?.packId ?? null,
      found: { value: foundIds.length, claimIds: foundIds, witness: 'claims returned by the task query' },
      injected: { value: injectedIds.length, claimIds: injectedIds, witness: 'packs.claimIdsJson for the task\'s latest pack' },
      outcomeLinked: {
        value: Object.keys(linkedFlag).length,
        claimIds: Object.keys(linkedFlag).sort(),
        witness: 'cases.verificationRef -> receipts.receiptId -> receipts.packId -> packs.claimIdsJson; outcome_pack_links -> pack_injections',
      },
    };
  }

  // ---- conflict resolution ----------------------------------------------------
  resolveConflict(opts: { id: string; classification: string; note?: string; resolved?: boolean }) {
    if (!CONFLICT_CLASSIFICATIONS.has(opts.classification)) {
      throw new Error(`invalid classification ${opts.classification}; must be one of ${[...CONFLICT_CLASSIFICATIONS].join('|')}`);
    }
    const row = this.stmt('SELECT id FROM conflicts WHERE id = ?').get(opts.id);
    if (!row) throw new Error(`unknown conflict ${opts.id}`);
    const state = opts.resolved === false || opts.classification === 'UNRESOLVED' || opts.classification === 'CONFLICTED' ? 'UNRESOLVED' : 'RESOLVED';
    this.stmt('UPDATE conflicts SET state = ?, classification = ?, note = COALESCE(?, note) WHERE id = ?')
      .run(state, opts.classification, opts.note ?? null, opts.id);
    return { id: opts.id, state, classification: opts.classification };
  }

  // ---- v4: Core Regression (§46) -----------------------------------------------
  // recordRegression stores the regression DEFINITION only. replayResult is
  // never accepted from a caller — it is written exclusively by
  // replayRegression(), which re-executes the recorded checks against live
  // state. A regression with no replay has replayResult NULL and fails the
  // 'regression' phase gate closed.
  recordRegression(opts: { newKnowledge?: string; affectedRules?: string[]; affectedCases?: string[]; affectedRecommendations?: string[]; checks?: RegressionCheck[] }) {
    opts = this.clean(opts);
    if ('replayResult' in opts) {
      throw new Error('replayResult is produced by replayRegression(), never accepted at record time');
    }
    // Explicit checks augment — never replace — the checks derived from the
    // affected* declarations: recording an affected rule without checking it
    // would be a stored lie.
    const checks: RegressionCheck[] = [
      ...(opts.affectedRules ?? []).map((claimId): RegressionCheck => ({ kind: 'claim-status', claimId, expect: 'LIVE' })),
      ...(opts.affectedCases ?? []).map((claimId): RegressionCheck => ({ kind: 'case-present', claimId })),
      ...(opts.affectedRecommendations ?? []).map((text): RegressionCheck => ({ kind: 'query-hit', text, min: 1 })),
      ...(opts.checks ?? []),
    ];
    const regressionId = `reg-${uuid()}`;
    this.stmt('INSERT INTO regressions(regressionId,newKnowledge,affectedRulesJson,affectedCasesJson,affectedRecommendationsJson,checksJson,replayResult,replayedAt,createdAt) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(regressionId, opts.newKnowledge ?? null, JSON.stringify(opts.affectedRules ?? []), JSON.stringify(opts.affectedCases ?? []), JSON.stringify(opts.affectedRecommendations ?? []), JSON.stringify(checks), null, null, now());
    return { regressionId };
  }

  private runRegressionCheck(c: RegressionCheck): { kind: string; pass: boolean; detail: string } {
    if (c.kind === 'claim-status') {
      if (!c.claimId) return { kind: c.kind, pass: false, detail: 'check missing claimId' };
      const row = this.stmt('SELECT status FROM claims WHERE claimId = ?').get(c.claimId) as { status: string } | undefined;
      const expect = c.expect ?? 'LIVE';
      const pass = expect === 'LIVE'
        ? !!row && !['STALE_SOURCE_CHANGED', 'REVOKED', 'SUPERSEDED'].includes(row.status)
        : row?.status === expect;
      return { kind: c.kind, pass, detail: `claim ${c.claimId} status=${row?.status ?? 'MISSING'} expect=${expect}` };
    }
    if (c.kind === 'case-present') {
      if (!c.claimId) return { kind: c.kind, pass: false, detail: 'check missing caseId' };
      const row = this.stmt('SELECT caseId FROM cases WHERE caseId = ?').get(c.claimId);
      return { kind: c.kind, pass: !!row, detail: `case ${c.claimId} ${row ? 'present' : 'missing'}` };
    }
    if (c.kind === 'query-hit') {
      if (!c.text) return { kind: c.kind, pass: false, detail: 'check missing text' };
      const hits = this.queryInternal({ text: c.text, platform: c.platform, limit: 50 }, { attachAnchors: false });
      const min = typeof c.min === 'number' ? c.min : 1;
      const pass = hits.length >= min && (!c.claimId || hits.some((h) => h.claimId === c.claimId));
      return { kind: c.kind, pass, detail: `query '${c.text}' hits=${hits.length} min=${min}${c.claimId ? ` claimId=${c.claimId}` : ''}` };
    }
    return { kind: String(c.kind), pass: false, detail: 'unknown check kind' };
  }

  replayRegression(regressionId: string) {
    const reg = this.stmt('SELECT * FROM regressions WHERE regressionId = ?').get(regressionId) as { checksJson: string | null } | undefined;
    if (!reg) throw new Error(`unknown regression ${regressionId}`);
    const checks: RegressionCheck[] = reg.checksJson ? (JSON.parse(reg.checksJson) as RegressionCheck[]) : [];
    const results = checks.map((c) => this.runRegressionCheck(c));
    const replayResult = results.length > 0 && results.every((r) => r.pass) ? 'PASS' : 'FAIL';
    const replayedAt = now();
    this.stmt('UPDATE regressions SET replayResult = ?, replayedAt = ?, replayDetailJson = ? WHERE regressionId = ?')
      .run(replayResult, replayedAt, JSON.stringify(results), regressionId);
    return { regressionId, replayResult, replayedAt, checks: results };
  }


  // ---- v4: Principles (§23) -----------------------------------------------------
  recordPrinciple(opts: { statement: string; source?: string; derivedFrom?: string }) {
    opts = this.clean(opts);
    // A principle with no provenance can never be traced or merged later and
    // fails the `principles` phase gate, so refuse it here instead of storing it.
    const source = typeof opts.source === 'string' && opts.source.trim() !== '' ? opts.source.trim() : null;
    const derivedFrom = typeof opts.derivedFrom === 'string' && opts.derivedFrom.trim() !== '' ? opts.derivedFrom : null;
    const anchors = principleAnchors(source, derivedFrom);
    if (anchors.length === 0) {
      throw new Error('PRINCIPLE_PROVENANCE_REQUIRED: record_principle needs `source` (where the lesson came from, e.g. "leader-session:2026-11-03:user correction about <topic>") or `derivedFrom` (a JSON list of anchors); a principle without either is refused.');
    }
    const principleId = `prin-${uuid()}`;
    const res = this.stmt('INSERT OR IGNORE INTO principles(principleId,statement,source,derivedFrom,status,createdAt,statementHash) VALUES (?,?,?,?,?,?,?)')
      .run(principleId, opts.statement, source, canonicalDerivedFrom(anchors), 'OBSERVED', now(), principleHash(opts.statement));
    if (res.changes === 0) {
      const existing = this.mergePrincipleProvenance(opts.statement, source, derivedFrom);
      return { principleId: existing };
    }
    return { principleId };
  }

  /**
   * Fold a repeat observation into the keeper row: flatten the incoming
   * source/derivedFrom (either may already be a JSON list) and rewrite
   * derivedFrom as the canonical anchor list. Returns the keeper id.
   */
  private mergePrincipleProvenance(statement: string, source: string | null, derivedFrom: string | null) {
    const row = this.stmt('SELECT principleId, source, derivedFrom FROM principles WHERE statementHash = ?').get(principleHash(statement)) as { principleId: string; source: string | null; derivedFrom: string | null } | undefined;
    if (!row) return null;
    const incoming = principleAnchors(source, derivedFrom);
    if (incoming.length) {
      const nextSource = row.source || source;
      const merged = canonicalDerivedFrom([...principleAnchors(nextSource, row.derivedFrom), ...incoming]);
      if (merged !== row.derivedFrom || nextSource !== row.source) {
        this.stmt('UPDATE principles SET source = ?, derivedFrom = ? WHERE principleId = ?').run(nextSource, merged, row.principleId);
      }
    }
    return row.principleId;
  }

  principles(opts?: { status?: string } & ListPage) {
    const where = opts?.status ? 'WHERE status = ?' : '';
    const args = opts?.status ? [opts.status] : [];
    return this.stmt(`SELECT * FROM principles ${where} ORDER BY createdAt DESC LIMIT ? OFFSET ?`).all(...args as never[], ...pageArgs(opts));
  }

  // ---- v4: Hidden Requirements (§25) --------------------------------------------
  recordHiddenRequirement(opts: { task: string; explicitReq?: string; inferredReq?: string; likelihood?: string; evidence?: string }) {
    opts = this.clean(opts);
    const reqId = `req-${uuid()}`;
    this.stmt('INSERT INTO hidden_requirements(reqId,task,explicitReq,inferredReq,likelihood,evidence,createdAt) VALUES (?,?,?,?,?,?,?)')
      .run(reqId, opts.task, opts.explicitReq ?? null, opts.inferredReq ?? null, opts.likelihood ?? null, opts.evidence ?? null, now());
    return { reqId };
  }

  hiddenRequirements(opts?: { task?: string } & ListPage) {
    const where = opts?.task ? 'WHERE task LIKE ?' : '';
    const args = opts?.task ? [`%${opts.task}%`] : [];
    return this.stmt(`SELECT * FROM hidden_requirements ${where} ORDER BY createdAt DESC LIMIT ? OFFSET ?`).all(...args as never[], ...pageArgs(opts));
  }

  // ---- v4: Commercial Intelligence (§26) ----------------------------------------
  recordCommercial(opts: { taskType: string; quote?: number; scope?: string; estimate?: number; actual?: number; risk?: string; revisionCount?: number }) {
    opts = this.clean(opts);
    const intelId = `ci-${uuid()}`;
    this.stmt('INSERT INTO commercial_intel(intelId,taskType,quote,scope,estimate,actual,risk,revisionCount,createdAt) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(intelId, opts.taskType, opts.quote ?? null, opts.scope ?? null, opts.estimate ?? null, opts.actual ?? null, opts.risk ?? null, opts.revisionCount ?? null, now());
    return { intelId };
  }

  commercialIntel(opts?: { taskType?: string } & ListPage) {
    const where = opts?.taskType ? 'WHERE taskType = ?' : '';
    const args = opts?.taskType ? [opts.taskType] : [];
    return this.stmt(`SELECT * FROM commercial_intel ${where} ORDER BY createdAt DESC LIMIT ? OFFSET ?`).all(...args as never[], ...pageArgs(opts));
  }

  // ---- v4: Tool Intelligence (§27) -----------------------------------------------
  recordTool(opts: { name: string; problemSolved?: string; workflowStage?: string; inputs?: string; outputs?: string; failureModes?: string; timeSaved?: number; maintenanceCost?: number; roi?: number; usageFrequency?: string }) {
    opts = this.clean(opts);
    const toolId = `tool-${uuid()}`;
    this.stmt('INSERT INTO tool_intel(toolId,name,problemSolved,workflowStage,inputs,outputs,failureModes,timeSaved,maintenanceCost,roi,usageFrequency,status,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(toolId, opts.name, opts.problemSolved ?? null, opts.workflowStage ?? null, opts.inputs ?? null, opts.outputs ?? null, opts.failureModes ?? null, opts.timeSaved ?? null, opts.maintenanceCost ?? null, opts.roi ?? null, opts.usageFrequency ?? null, 'OBSERVED', now());
    return { toolId };
  }

  toolIntel(opts?: { status?: string } & ListPage) {
    const where = opts?.status ? 'WHERE status = ?' : '';
    const args = opts?.status ? [opts.status] : [];
    return this.stmt(`SELECT * FROM tool_intel ${where} ORDER BY createdAt DESC LIMIT ? OFFSET ?`).all(...args as never[], ...pageArgs(opts));
  }

  // ---- v4: Archetypes (§33) ------------------------------------------------------
  recordArchetype(opts: { name: string; platform?: string; maturityLevel?: number; evidence?: string[] }) {
    opts = this.clean(opts);
    const archetypeId = `arch-${uuid()}`;
    this.stmt('INSERT INTO archetypes(archetypeId,name,platform,maturityLevel,evidenceJson,createdAt) VALUES (?,?,?,?,?,?)')
      .run(archetypeId, opts.name, opts.platform ?? null, opts.maturityLevel ?? null, JSON.stringify(opts.evidence ?? []), now());
    return { archetypeId };
  }

  archetypes(opts?: { platform?: string } & ListPage) {
    const where = opts?.platform ? 'WHERE platform = ?' : '';
    const args = opts?.platform ? [opts.platform] : [];
    return this.stmt(`SELECT * FROM archetypes ${where} ORDER BY createdAt DESC LIMIT ? OFFSET ?`).all(...args as never[], ...pageArgs(opts));
  }

  // ---- v4: Platform Semantics (§12) -----------------------------------------------
  recordPlatformSemantic(opts: { platform: string; semanticRole: string; propertyName?: string; cssFact?: string; semanticTruth?: string; evidence?: string }) {
    opts = this.clean(opts);
    const semanticId = `sem-${uuid()}`;
    this.stmt('INSERT INTO platform_semantics(semanticId,platform,semanticRole,propertyName,cssFact,semanticTruth,evidence,createdAt) VALUES (?,?,?,?,?,?,?,?)')
      .run(semanticId, opts.platform, opts.semanticRole, opts.propertyName ?? null, opts.cssFact ?? null, opts.semanticTruth ?? null, opts.evidence ?? null, now());
    return { semanticId };
  }

  platformSemantics(opts?: { platform?: string; semanticRole?: string } & ListPage) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts?.platform) { where.push('platform = ?'); args.push(opts.platform); }
    if (opts?.semanticRole) { where.push('semanticRole = ?'); args.push(opts.semanticRole); }
    const sql = `SELECT * FROM platform_semantics${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY createdAt DESC LIMIT ? OFFSET ?`;
    return this.stmt(sql).all(...args as never[], ...pageArgs(opts));
  }

  // ---- v4: Practice Parity (§21) ---------------------------------------------------
  recordPracticeParity(opts: { practice: string; declared?: string; observed?: string; gap?: string; evidence?: string }) {
    opts = this.clean(opts);
    const parityId = `pp-${uuid()}`;
    this.stmt('INSERT INTO practice_parity(parityId,practice,declared,observed,gap,evidence,createdAt) VALUES (?,?,?,?,?,?,?)')
      .run(parityId, opts.practice, opts.declared ?? null, opts.observed ?? null, opts.gap ?? null, opts.evidence ?? null, now());
    return { parityId };
  }

  practiceParity(opts?: { practice?: string } & ListPage) {
    const where = opts?.practice ? 'WHERE practice LIKE ?' : '';
    const args = opts?.practice ? [`%${opts.practice}%`] : [];
    return this.stmt(`SELECT * FROM practice_parity ${where} ORDER BY createdAt DESC LIMIT ? OFFSET ?`).all(...args as never[], ...pageArgs(opts));
  }

  // ---- v4: Skill Genealogy (§22) ----------------------------------------------------
  recordSkillVersion(opts: { skillId: string; version?: string; failure?: string; fix?: string; production?: string }) {
    opts = this.clean(opts);
    const versionId = `sv-${uuid()}`;
    this.stmt('INSERT INTO skill_versions(versionId,skillId,version,failure,fix,production,createdAt) VALUES (?,?,?,?,?,?,?)')
      .run(versionId, opts.skillId, opts.version ?? null, opts.failure ?? null, opts.fix ?? null, opts.production ?? null, now());
    return { versionId };
  }

  skillGenealogy(opts: { skillId: string }) {
    return this.stmt('SELECT * FROM skill_versions WHERE skillId = ? ORDER BY createdAt ASC').all(opts.skillId);
  }

  // ---- v4: Enriched Context Pack (§39) -----------------------------------------------
  contextPackV2(opts: PackOpts) {
    const pack = this.contextPack(opts);
    const claims = pack.claims;
    const rules = claims.filter((c) => c.kind === 'RULE' || c.kind === 'CONSTRAINT');
    const targetNs = opts.namespace ?? this.inferQueryNamespace(opts);
    const similar = this.findSimilar({ task: opts.task, platform: opts.platform, includeGlobal: opts.includeGlobal, namespace: targetNs ?? undefined, limit: 10 });
    const uncertainty = this.classifyUncertainty({ task: opts.task, platform: opts.platform });
    const quality = this.qualityCount(claims);
    const score = this.packScore(claims, pack.conflicts.length);
    const firstClaim = claims[0];
    const topScore = firstClaim && typeof firstClaim.score === 'number' ? firstClaim.score : 0;
    const mismatchDominates = this.isNamespaceMismatchDominant(claims, targetNs);
    const lowTopScore = claims.length > 0 && topScore < TOP_SCORE_MIN_THRESHOLD;
    let confidence = this.confidenceFor(score, quality);
    if (lowTopScore || mismatchDominates) {
      confidence = 'UNKNOWN';
    }
    const abstained = confidence === 'UNKNOWN';
    if (abstained && opts.task.trim()) {
      // Sanitize BEFORE the cap so a cut cannot sever a <private> pair.
      this.recordUnknown({ domain: 'abstained-pack', question: this.clean(opts.task).trim().slice(0, 500), platform: opts.platform });
    }
    return {
      ...pack,
      rules,
      historicalCases: similar.cases,
      knownPitfalls: similar.antiPatterns,
      knownWorkarounds: similar.workarounds,
      recommendedPattern: similar.fixPatterns[0] ?? null,
      uncertainty,
      confidence,
      confidenceScore: abstained ? null : Math.round(score * 1000) / 1000,
      qualityClaims: quality,
      abstained,
      reasonCode: abstained
        ? (mismatchDominates
            ? 'NAMESPACE_MISMATCH'
            : (lowTopScore && !opts.platform)
              ? 'LOW_CONFIDENCE'
              : this.abstainReason(opts))
        : null,
    };
  }

  // ---- v4: Enriched Receipt (§40) -----------------------------------------------------
  receiptV2(opts: { task: string; packId?: string; recommendation: string; abstained?: boolean; platform?: string }) {
    const receipt = this.receipt(opts);
    const similar = this.findSimilar({ task: opts.task, platform: opts.platform, limit: 5 });
    const uncertainty = this.classifyUncertainty({ task: opts.task, platform: opts.platform });
    // R4: confidence derives from the pack's scored claims, not revision count.
    let confidence = 'UNKNOWN';
    let reasonCode: string | null = 'NO_PACK';
    if (opts.packId) {
      const pack = this.stmt('SELECT * FROM packs WHERE packId = ?').get(opts.packId) as { claimIdsJson: string; platform: string | null } | undefined;
      const claimIds = pack ? (JSON.parse(pack.claimIdsJson) as string[]) : [];
      const platform = opts.platform ?? pack?.platform ?? undefined;
      const scope = this.unresolvedConflictScope({ platform });
      const conflictRows = this.stmt(`SELECT subject FROM conflicts WHERE ${scope.where}`).all(...scope.args as never[]) as Array<{ subject: string | null }>;
      const conflictSubjects = new Set(conflictRows.map((r) => r.subject).filter((s): s is string => s != null));
      const conflictCount = conflictRows.length;
      const rows = claimIds.length
        ? (this.stmt('SELECT * FROM claims WHERE claimId IN (SELECT value FROM json_each(?))').all(JSON.stringify(claimIds)) as Array<Record<string, unknown>>)
        : [];
      this.attachEvidence(rows);
      const targetNs = opts.platform ? 'PLATFORM_KNOWLEDGE' : this.inferQueryNamespace({ platform, task: opts.task });
      const scored = this.scoreClaims(rows, { platform, conflictSubjects, targetNamespace: targetNs });
      const ranked = [...scored].sort((a, b) => (b.score - a.score) || String(a.claimId).localeCompare(String(b.claimId)));
      const quality = this.qualityCount(ranked);
      const firstClaim = ranked[0];
      const topScore = firstClaim && typeof firstClaim.score === 'number' ? firstClaim.score : 0;
      const mismatchDominates = this.isNamespaceMismatchDominant(ranked, targetNs);
      const lowTopScore = ranked.length > 0 && topScore < TOP_SCORE_MIN_THRESHOLD;
      if (lowTopScore || mismatchDominates) {
        confidence = 'UNKNOWN';
        reasonCode = mismatchDominates
          ? 'NAMESPACE_MISMATCH'
          : (lowTopScore && !platform)
            ? 'LOW_CONFIDENCE'
            : this.abstainReason({ platform });
      } else {
        confidence = this.confidenceFor(this.packScore(ranked, conflictCount), quality);
        reasonCode = confidence === 'UNKNOWN' ? this.abstainReason({ platform }) : null;
      }
    }
    return {
      ...receipt,
      why: similar.decisions.slice(0, 3),
      historicalCases: similar.cases.slice(0, 3),
      risks: similar.antiPatterns.slice(0, 3),
      alternatives: similar.fixPatterns.slice(0, 3),
      uncertainty,
      confidence,
      reasonCode,
    };
  }

  // ---- decay helpers (CM-02) ---------------------------------------------------------
  /**
   * A claim ages from max(createdAt, decayEpoch). decayEpoch is stamped once by
   * migration 12->13: until lastSeen/reinforcement data has had time to accrue,
   * nothing imported before the epoch counts as stale, which defers the
   * mass-staleness event to epoch + staleDays by an explicit, recorded decision.
   * `deferred` is true while the epoch itself is still inside the stale window.
   */
  private decayCutoff(staleDays: number): { cutoff: string; epoch: string | null; deferred: boolean } {
    const cutoff = new Date(Date.now() - staleDays * 86400_000).toISOString();
    const row = this.stmt("SELECT value FROM meta WHERE key = 'decayEpoch'").get() as { value: string } | undefined;
    const epoch = row?.value && Number.isFinite(Date.parse(row.value)) ? new Date(row.value).toISOString() : null;
    return { cutoff, epoch, deferred: epoch !== null && epoch >= cutoff };
  }

  private static readonly DECAY_SAMPLE = 20;

  // health() must never serialize every decayed claim: counts plus a bounded sample.
  private decayHealth(staleDays?: number) {
    const scopeOpts = staleDays ? { staleDays } : undefined;
    const { staleCount, agingCount } = this.decayCounts(scopeOpts);
    const { staleWhere, staleArgs, agingWhere, agingArgs, cutoff } = this.decayScope(scopeOpts);
    const stale = this.stmt(
      `SELECT claimId, substr(statement, 1, 200) AS statement, status, lastSeen, createdAt FROM claims WHERE ${staleWhere.join(' AND ')} LIMIT ?`,
    ).all(...staleArgs as never[], Core.DECAY_SAMPLE);
    const aging = this.stmt(
      `SELECT claimId, substr(statement, 1, 200) AS statement, status, agingSince FROM claims WHERE ${agingWhere.join(' AND ')} LIMIT ?`,
    ).all(...agingArgs as never[], Core.DECAY_SAMPLE);
    return { staleCount, agingCount, stale, aging, sampleLimit: Core.DECAY_SAMPLE, cutoff, decayEpoch: this.decayCutoff(staleDays ?? 90).epoch };
  }

  // ---- injection ledger (CM-01) ---------------------------------------------------------
  /** Records which claims a pack actually rendered; the only writer of lastSeen besides reinforce(). */
  markInjected(o: { packId: string; sessionId?: string; projectRoot?: string; claimIds: string[] }): { recorded: number } {
    if (!o || typeof o.packId !== 'string' || o.packId === '') throw new Error('markInjected requires packId');
    const ids = [...new Set((Array.isArray(o.claimIds) ? o.claimIds : []).filter((c): c is string => typeof c === 'string' && c !== ''))].slice(0, 200);
    if (!ids.length) return { recorded: 0 };
    const at = now();
    const exists = this.stmt('SELECT 1 AS x FROM claims WHERE claimId = ?');
    const ins = this.stmt('INSERT OR IGNORE INTO pack_injections(injectionId,packId,claimId,sessionId,projectRoot,rank,injectedAt) VALUES (?,?,?,?,?,?,?)');
    const seen = this.stmt('UPDATE claims SET lastSeen = ? WHERE claimId = ?');
    let recorded = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      ids.forEach((claimId, i) => {
        if (!exists.get(claimId)) return;
        const res = ins.run(id(`${o.packId}|${o.sessionId ?? ''}|${claimId}`), o.packId, claimId, o.sessionId ?? null, o.projectRoot ?? null, i + 1, at);
        recorded += Number(res.changes);
        seen.run(at, claimId);
      });
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return { recorded };
  }

  private injectedClaimsForPacks(packIds: string[]): string[] {
    if (!packIds.length) return [];
    return (this.stmt('SELECT DISTINCT claimId FROM pack_injections WHERE packId IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(packIds)) as Array<{ claimId: string }>).map((r) => r.claimId);
  }

  /** Success-triggered reinforcement: idempotent per UTC day, FIFO-capped history, also refreshes lastSeen. */
  reinforce(o: { claimIds: string[]; reason: 'outcome' | 'receipt' | 'manual'; day?: string }): { changed: number } {
    if (!(REINFORCE_REASONS as readonly string[]).includes(o?.reason)) throw new Error(`invalid reinforce reason ${String(o?.reason)}; must be ${REINFORCE_REASONS.join('|')}`);
    if (o.day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(o.day)) throw new Error(`invalid day ${o.day}; expected YYYY-MM-DD`);
    const ids = [...new Set((Array.isArray(o.claimIds) ? o.claimIds : []).filter((c): c is string => typeof c === 'string' && c !== ''))];
    if (!ids.length) return { changed: 0 };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.applyReinforcement(ids, o.day ?? utcDay());
      this.db.exec('COMMIT');
      return { changed };
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  private applyReinforcement(claimIds: string[], day: string): number {
    const sel = this.stmt('SELECT reinforcementDates FROM claims WHERE claimId = ?');
    const upd = this.stmt('UPDATE claims SET reinforcementDates = ?, lastReinforced = ?, lastSeen = ? WHERE claimId = ?');
    const at = now();
    let changed = 0;
    for (const claimId of claimIds) {
      const row = sel.get(claimId) as { reinforcementDates: string | null } | undefined;
      if (!row) continue;
      const days = parseDays(row.reinforcementDates);
      if (days.includes(day)) continue;
      days.push(day);
      upd.run(JSON.stringify(days.slice(-MAX_REINFORCEMENT_HISTORY)), day, at, claimId);
      changed++;
    }
    return changed;
  }

  // ---- unknowns registry (CM-11) --------------------------------------------------------
  private hydrateUnknown(r: Record<string, unknown>): UnknownRecord {
    const arr = (v: unknown): unknown[] => { try { const p: unknown = JSON.parse(String(v ?? '[]')); return Array.isArray(p) ? p : []; } catch { return []; } };
    return {
      unknownId: String(r.unknownId), domain: String(r.domain), question: String(r.question),
      scopeKey: (r.scopeKey as string | null) ?? null, platform: (r.platform as string | null) ?? null,
      status: r.status as UnknownStatus, severity: r.severity as UnknownSeverity,
      requiredAuthority: (r.requiredAuthority as string | null) ?? null, requiredConfidence: String(r.requiredConfidence),
      supporting: arr(r.supportingJson) as string[], contradicting: arr(r.contradictingJson) as string[],
      probes: arr(r.probesJson) as UnknownRecord['probes'], relations: arr(r.relationsJson) as UnknownRelation[],
      resolution: r.resolutionJson ? (JSON.parse(String(r.resolutionJson)) as UnknownResolution) : null,
      revision: Number(r.revision), createdAt: String(r.createdAt), updatedAt: String(r.updatedAt),
    };
  }

  /** Records a question the store could not answer. Identity = (domain, normalized question, scope): re-recording is a no-op. */
  recordUnknown(input: { domain: string; question: string; scope?: string; platform?: string; severity?: UnknownSeverity; requiredAuthority?: ClaimAuthority; requiredConfidence?: ClaimConfidence; probes?: Array<{ operation: string; rationale: string }> }) {
    const o = this.clean(input);
    if (typeof o.domain !== 'string' || o.domain.trim() === '') throw new UnknownRegistryError('invalid-input', 'domain required');
    if (typeof o.question !== 'string' || o.question.trim() === '') throw new UnknownRegistryError('invalid-input', 'question required');
    const severity = o.severity ?? 'medium';
    if (!(UNKNOWN_SEVERITIES as readonly string[]).includes(severity)) throw new UnknownRegistryError('invalid-input', `severity ${String(severity)}`);
    const requiredAuthority = o.requiredAuthority === undefined ? null : assertAuthority(o.requiredAuthority);
    const requiredConfidence = o.requiredConfidence === undefined ? 'observed' : assertConfidence(o.requiredConfidence);
    const scopeKey = typeof o.scope === 'string' && o.scope.trim() !== '' ? o.scope.trim() : null;
    const unknownId = `unk_${id(`${o.domain.trim().toLowerCase()}|${normalizeStatement(o.question).toLowerCase()}|${scopeKey ?? ''}`)}`;
    const existing = this.stmt('SELECT revision FROM unknowns WHERE unknownId = ?').get(unknownId) as { revision: number } | undefined;
    if (existing) return { unknownId, status: 'exists' as const, revision: Number(existing.revision) };
    const at = now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmt(`INSERT INTO unknowns(unknownId,domain,question,scopeKey,platform,status,severity,requiredAuthority,requiredConfidence,probesJson,revision,createdAt,updatedAt)
        VALUES (?,?,?,?,?,'open',?,?,?,?,1,?,?)`)
        .run(unknownId, o.domain.trim(), normalizeStatement(o.question), scopeKey, o.platform ?? null, severity, requiredAuthority, requiredConfidence, JSON.stringify(o.probes ?? []), at, at);
      this.snapshotUnknown(unknownId);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return { unknownId, status: 'created' as const, revision: 1 };
  }

  private snapshotUnknown(unknownId: string) {
    const row = this.stmt('SELECT * FROM unknowns WHERE unknownId = ?').get(unknownId) as Record<string, unknown>;
    this.stmt('INSERT OR REPLACE INTO unknown_revisions(unknownId,revision,snapshotJson,at) VALUES (?,?,?,?)')
      .run(unknownId, Number(row.revision), JSON.stringify(this.hydrateUnknown(row)), now());
  }

  /** Compare-and-swap update (expectedRevision) with the status-machine invariants of the registry. */
  updateUnknown(input: {
    unknownId: string; expectedRevision: number; status?: UnknownStatus; severity?: UnknownSeverity;
    supporting?: string[]; contradicting?: string[]; probes?: Array<{ operation: string; rationale: string }>;
    relations?: UnknownRelation[]; resolution?: UnknownResolution;
  }): UnknownRecord {
    const o = this.clean(input);
    const row = this.stmt('SELECT * FROM unknowns WHERE unknownId = ?').get(o.unknownId) as Record<string, unknown> | undefined;
    if (!row) throw new UnknownRegistryError('not-found', String(o.unknownId));
    const cur = this.hydrateUnknown(row);
    if (cur.revision !== o.expectedRevision) throw new UnknownRegistryError('revision-conflict', `expected ${String(o.expectedRevision)}, current ${cur.revision}`);
    const status = o.status ?? cur.status;
    if (!(UNKNOWN_STATUSES as readonly string[]).includes(status)) throw new UnknownRegistryError('invalid-input', `status ${String(status)}`);
    const severity = o.severity ?? cur.severity;
    if (!(UNKNOWN_SEVERITIES as readonly string[]).includes(severity)) throw new UnknownRegistryError('invalid-input', `severity ${String(severity)}`);
    const supporting = o.supporting ?? cur.supporting;
    const contradicting = o.contradicting ?? cur.contradicting;
    const relations = o.relations ?? cur.relations;
    const probes = o.probes ?? cur.probes;
    if (supporting.some((e) => contradicting.includes(e))) throw new UnknownRegistryError('invalid-evidence', 'an id cannot both support and contradict');
    if (status === 'contradicted' && contradicting.length === 0) throw new UnknownRegistryError('invalid-evidence', 'contradicted needs contradicting ids');
    for (const rel of relations) {
      if (!(UNKNOWN_RELATIONS as readonly string[]).includes(rel.type)) throw new UnknownRegistryError('invalid-relation', `type ${String(rel.type)}`);
      if (rel.unknownId === cur.unknownId) throw new UnknownRegistryError('invalid-relation', 'self-relation');
    }
    let resolution: UnknownResolution | null;
    if (status === 'resolved') {
      resolution = o.resolution ?? (cur.status === 'resolved' ? cur.resolution : null);
      if (!resolution) throw new UnknownRegistryError('invalid-transition', 'resolved requires a resolution');
      if (!(UNKNOWN_DISPOSITIONS as readonly string[]).includes(resolution.disposition)) throw new UnknownRegistryError('invalid-transition', `disposition ${String(resolution.disposition)}`);
      if (resolution.disposition === 'verified' && !(resolution.evidenceIds?.length)) throw new UnknownRegistryError('invalid-evidence', 'verified resolution needs evidenceIds');
    } else {
      if (o.resolution) throw new UnknownRegistryError('invalid-transition', `only a resolved unknown carries a resolution (status ${status})`);
      resolution = null;
    }
    const at = now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.stmt(`UPDATE unknowns SET status=?, severity=?, supportingJson=?, contradictingJson=?, probesJson=?, relationsJson=?, resolutionJson=?, revision=revision+1, updatedAt=?
        WHERE unknownId=? AND revision=?`)
        .run(status, severity, JSON.stringify(supporting), JSON.stringify(contradicting), JSON.stringify(probes), JSON.stringify(relations), resolution ? JSON.stringify(resolution) : null, at, cur.unknownId, cur.revision);
      if (Number(res.changes) !== 1) throw new UnknownRegistryError('revision-conflict', 'concurrent update');
      this.snapshotUnknown(cur.unknownId);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return this.hydrateUnknown(this.stmt('SELECT * FROM unknowns WHERE unknownId = ?').get(cur.unknownId) as Record<string, unknown>);
  }

  unknowns(opts?: { status?: UnknownStatus; platform?: string; scope?: string } & ListPage): UnknownRecord[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts?.status) { where.push('status = ?'); args.push(opts.status); }
    if (opts?.platform) { where.push('platform = ?'); args.push(opts.platform); }
    if (opts?.scope) { where.push('scopeKey = ?'); args.push(opts.scope); }
    const sql = `SELECT * FROM unknowns${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY updatedAt DESC, unknownId LIMIT ? OFFSET ?`;
    return (this.stmt(sql).all(...args as never[], ...pageArgs(opts)) as Array<Record<string, unknown>>).map((r) => this.hydrateUnknown(r));
  }

  /** Explicit expiry: open unknowns untouched for `days` (default 60) become withdrawn. Returns what it closed. */
  resolveStale(opts?: { days?: number }): { resolved: number; unknownIds: string[] } {
    const days = opts?.days ?? 60;
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString();
    const rows = this.stmt("SELECT unknownId, revision FROM unknowns WHERE status = 'open' AND updatedAt < ?").all(cutoff) as Array<{ unknownId: string; revision: number }>;
    const unknownIds: string[] = [];
    for (const r of rows) {
      this.updateUnknown({ unknownId: r.unknownId, expectedRevision: Number(r.revision), status: 'resolved', resolution: { disposition: 'withdrawn', rationale: `auto-expired: untouched ${days} days` } });
      unknownIds.push(r.unknownId);
    }
    return { resolved: unknownIds.length, unknownIds };
  }

  // Open questions relevant to this pack's task (at most 3). Platform policy matches the pack's.
  private openUnknownsFor(opts: { task: string; platform?: string; includeGlobal?: boolean }) {
    const terms = buildFtsTerms(opts.task ?? '');
    if (!terms.length) return [];
    const args: unknown[] = [];
    const platformSql = this.platformPredicate('platform', opts, args);
    const rows = this.stmt(`SELECT unknownId, question, severity, status FROM unknowns WHERE status IN ('open','blocked') AND ${platformSql} ORDER BY updatedAt DESC LIMIT 100`)
      .all(...args as never[]) as Array<{ unknownId: string; question: string; severity: string; status: string }>;
    if (!rows.length) return [];
    const compiledTerms = compileCoverageTerms(terms);
    const matched: Array<{ unknownId: string; question: string; severity: string; status: string }> = [];
    for (let i = 0; i < rows.length && matched.length < 3; i++) {
      if (contentCoverageCompiled(rows[i].question, compiledTerms) > 0) matched.push(rows[i]);
    }
    return matched;
  }

  // ---- session summaries (CM-13) ----------------------------------------------------------
  upsertSessionSummary(input: SessionSummaryInput): { summaryId: string } {
    const o = this.clean(input);
    if (typeof o.sessionId !== 'string' || o.sessionId === '') throw new Error('upsertSessionSummary requires sessionId');
    const segment = o.segment ?? 0;
    if (!Number.isInteger(segment) || segment < 0) throw new Error(`invalid segment ${String(o.segment)}`);
    const cap = (s: unknown) => (typeof s === 'string' && s.trim() !== '' ? s.trim().slice(0, 4000) : null);
    const summaryId = `sum-${id(`${o.sessionId}|${segment}`)}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Repeated upserts of the same (session, segment) refine one row; createdAt is the last write time.
      this.stmt(`INSERT INTO session_summaries(summaryId,sessionId,segment,projectRoot,request,investigated,learned,completed,nextSteps,notes,createdAt)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(sessionId, segment) DO UPDATE SET
          projectRoot=COALESCE(excluded.projectRoot, session_summaries.projectRoot),
          request=COALESCE(excluded.request, session_summaries.request),
          investigated=COALESCE(excluded.investigated, session_summaries.investigated),
          learned=COALESCE(excluded.learned, session_summaries.learned),
          completed=COALESCE(excluded.completed, session_summaries.completed),
          nextSteps=COALESCE(excluded.nextSteps, session_summaries.nextSteps),
          notes=COALESCE(excluded.notes, session_summaries.notes),
          createdAt=excluded.createdAt`)
        .run(summaryId, o.sessionId, segment, cap(o.projectRoot), cap(o.request), cap(o.investigated), cap(o.learned), cap(o.completed), cap(o.nextSteps), cap(o.notes), now());
      const row = this.stmt('SELECT request, learned, completed, nextSteps FROM session_summaries WHERE summaryId = ?').get(summaryId) as Record<string, string | null>;
      this.stmt('DELETE FROM session_summaries_fts WHERE summaryId = ?').run(summaryId);
      this.stmt('INSERT INTO session_summaries_fts(request,learned,completed,nextSteps,summaryId) VALUES (?,?,?,?,?)')
        .run(row.request ?? '', row.learned ?? '', row.completed ?? '', row.nextSteps ?? '', summaryId);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return { summaryId };
  }

  /** Newest summary (optionally for one project root, case-insensitive). Summaries are EPISODIC: unverified context, never claims. */
  lastSummary(opts?: { projectRoot?: string }): Record<string, unknown> | null {
    const where = opts?.projectRoot ? 'WHERE lower(projectRoot) = lower(?)' : '';
    const args = opts?.projectRoot ? [opts.projectRoot] : [];
    return (this.stmt(`SELECT * FROM session_summaries ${where} ORDER BY createdAt DESC, rowid DESC LIMIT 1`).get(...args as never[]) as Record<string, unknown> | undefined) ?? null;
  }

  // ---- layered retrieval (CM-10): index -> timeline -> getMany -------------------------------
  // Index first; fetch full bodies only for the ids you selected.
  searchIndex(o: { text: string; platform?: string; scope?: string; kinds?: MemKind[]; limit?: number }): IndexRow[] {
    const limit = Math.max(1, Math.min(Math.floor(Number(o?.limit ?? 20)) || 20, 100));
    const kinds = new Set<MemKind>(o?.kinds?.length ? o.kinds : ['claim', 'candidate', 'summary']);
    const terms = buildFtsTerms(o?.text ?? '');
    const compiledTerms = compileCoverageTerms(terms);
    const title = (s: unknown) => normalizeStatement(s).slice(0, INDEX_TITLE_MAX);
    const lists: Record<MemKind, IndexRow[]> = { claim: [], candidate: [], summary: [] };
    if (kinds.has('claim')) {
      lists.claim = this.queryInternal(
        { text: o.text, platform: o.platform, scope: o.scope, limit: Math.min(limit * 2, 200) },
        { attachAnchors: false },
      ).map((c) => ({
        id: `${MEM_PREFIX.claim}${c.claimId}`, kind: 'claim' as const, title: title(c.statement), score: c.score,
        platform: c.contextPlatform, namespace: c.namespace, authority: (c.authority as string | null) ?? null,
        evidenceCount: c.evidenceCount, createdAt: String(c.createdAt),
      }));
    }
    if (kinds.has('candidate') && terms.length) {
      const args: unknown[] = [];
      const platformSql = o.platform ? (args.push(o.platform), 'cs.platform = ?') : '1=1';
      const rows = this.stmt(
        `SELECT c.candidateId, c.statement, c.createdAt, cs.platform, cs.namespace FROM candidates c LEFT JOIN cases cs ON cs.caseId = c.caseId
         WHERE ${platformSql} ORDER BY c.createdAt DESC LIMIT 500`,
      ).all(...args as never[]) as Array<{ candidateId: string; statement: string; createdAt: string; platform: string | null; namespace: string | null }>;
      if (rows.length) {
        const matched: Array<{ r: typeof rows[number]; score: number }> = [];
        for (let i = 0; i < rows.length; i++) {
          const score = contentCoverageCompiled(rows[i].statement, compiledTerms);
          if (score > 0) matched.push({ r: rows[i], score });
        }
        matched.sort((a, b) => (b.score - a.score) || b.r.createdAt.localeCompare(a.r.createdAt) || a.r.candidateId.localeCompare(b.r.candidateId));
        lists.candidate = matched
          .slice(0, limit)
          .map(({ r, score }) => ({ id: `${MEM_PREFIX.candidate}${r.candidateId}`, kind: 'candidate' as const, title: title(r.statement), score, platform: r.platform, namespace: r.namespace, authority: null, evidenceCount: 0, createdAt: r.createdAt }));
      }
    }
    // Summaries carry no platform tag: under the platform policy they are excluded when one is requested.
    if (kinds.has('summary') && terms.length && !o.platform) {
      const summaryStmt = this.stmt(
        `SELECT s.summaryId, s.request, s.learned, s.completed, s.createdAt, bm25(session_summaries_fts) AS rank
         FROM session_summaries_fts f JOIN session_summaries s ON s.summaryId = f.summaryId
         WHERE session_summaries_fts MATCH ? ORDER BY rank LIMIT ?`,
      );
      let rows = summaryStmt.all(ftsExpression(terms, 'AND'), limit) as Array<{ summaryId: string; request: string | null; learned: string | null; completed: string | null; createdAt: string; rank: number }>;
      if (!rows.length && terms.length > 1) {
        rows = summaryStmt.all(ftsExpression(terms, 'OR'), limit) as Array<{ summaryId: string; request: string | null; learned: string | null; completed: string | null; createdAt: string; rank: number }>;
      }
      lists.summary = rows.map((r) => {
        const mag = Math.max(0, -r.rank);
        return { id: `${MEM_PREFIX.summary}${r.summaryId}`, kind: 'summary' as const, title: title(r.request || r.learned || r.completed), score: mag / (mag + BM25_HALF_SATURATION), platform: null, namespace: null, authority: null, evidenceCount: 0, createdAt: r.createdAt };
      });
    }
    // Per-kind round-robin so one kind cannot crowd the others out of the window.
    const order = (['claim', 'candidate', 'summary'] as MemKind[]).filter((k) => kinds.has(k));
    const out: IndexRow[] = [];
    for (let i = 0; out.length < limit; i++) {
      let any = false;
      for (const k of order) {
        const row = lists[k][i];
        if (!row) continue;
        out.push(row);
        any = true;
        if (out.length >= limit) break;
      }
      if (!any) break;
    }
    return out;
  }

  // Union of every addressable memory item, ordered by (createdAt, kind, id). Revoked/superseded and
  // blocked-content claims are excluded, exactly as in query().
  private memoryUnionSql(): string {
    return `SELECT 'claim' AS kind, claimId AS rid, createdAt, statement AS title, contextPlatform AS platform, namespace, authority,
              (SELECT COUNT(*) FROM evidence e WHERE e.claimId = claims.claimId) AS evidenceCount
            FROM claims WHERE status NOT IN ('STALE_SOURCE_CHANGED','REVOKED','SUPERSEDED') AND ${this.eligibleContentPredicate('claims')}
            UNION ALL
            SELECT 'candidate', c.candidateId, c.createdAt, c.statement, cs.platform, cs.namespace, NULL, 0
            FROM candidates c LEFT JOIN cases cs ON cs.caseId = c.caseId
            UNION ALL
            SELECT 'summary', summaryId, createdAt, COALESCE(request, learned, completed, ''), NULL, NULL, NULL, 0 FROM session_summaries`;
  }

  private toIndexRow(r: Record<string, unknown>): IndexRow {
    const kind = r.kind as MemKind;
    return {
      id: `${MEM_PREFIX[kind]}${String(r.rid)}`, kind, title: normalizeStatement(r.title).slice(0, INDEX_TITLE_MAX), score: 0,
      platform: (r.platform as string | null) ?? null, namespace: (r.namespace as string | null) ?? null,
      authority: (r.authority as string | null) ?? null, evidenceCount: Number(r.evidenceCount ?? 0), createdAt: String(r.createdAt),
    };
  }

  private parseMemId(raw: unknown): { kind: MemKind; rid: string } | null {
    if (typeof raw !== 'string') return null;
    for (const kind of Object.keys(MEM_PREFIX) as MemKind[]) {
      if (raw.startsWith(MEM_PREFIX[kind]) && raw.length > MEM_PREFIX[kind].length) return { kind, rid: raw.slice(MEM_PREFIX[kind].length) };
    }
    return null;
  }

  timeline(o: { anchorId: string; before?: number; after?: number }): IndexRow[] {
    const anchor = this.parseMemId(o?.anchorId);
    if (!anchor) return [];
    const union = this.memoryUnionSql();
    const a = this.stmt(`SELECT * FROM (${union}) WHERE kind = ? AND rid = ?`).get(anchor.kind, anchor.rid) as Record<string, unknown> | undefined;
    if (!a) return [];
    const clamp = (n: unknown, d: number) => Math.max(0, Math.min(Math.floor(Number(n ?? d)), 50) || 0);
    const before = this.stmt(`SELECT * FROM (${union}) WHERE (createdAt, kind, rid) < (?, ?, ?) ORDER BY createdAt DESC, kind DESC, rid DESC LIMIT ?`)
      .all(a.createdAt as string, a.kind as string, a.rid as string, clamp(o.before, 3)) as Array<Record<string, unknown>>;
    const after = this.stmt(`SELECT * FROM (${union}) WHERE (createdAt, kind, rid) > (?, ?, ?) ORDER BY createdAt ASC, kind ASC, rid ASC LIMIT ?`)
      .all(a.createdAt as string, a.kind as string, a.rid as string, clamp(o.after, 3)) as Array<Record<string, unknown>>;
    return [...before.reverse(), a, ...after].map((r) => this.toIndexRow(r));
  }

  /** Full bodies for selected ids. Unknown, malformed, revoked or content-blocked ids are silently skipped. */
  getMany(o: { ids: string[]; maxIds?: number }): Array<{ id: string; kind: MemKind; body: Record<string, unknown>; evidence: Array<{ path: string | null; anchor: string | null; revision: string | null }> }> {
    const max = Math.max(1, Math.min(Math.floor(Number(o?.maxIds ?? GET_MANY_DEFAULT)) || GET_MANY_DEFAULT, 200));
    const ids = [...new Set(Array.isArray(o?.ids) ? o.ids : [])].slice(0, max);
    const out: Array<{ id: string; kind: MemKind; body: Record<string, unknown>; evidence: Array<{ path: string | null; anchor: string | null; revision: string | null }> }> = [];
    const evidenceFor = this.stmt('SELECT path, anchor, revision FROM evidence WHERE claimId = ? ORDER BY rowid LIMIT 200');
    const claimFor = this.stmt(`SELECT * FROM claims c WHERE c.claimId = ? AND c.status NOT IN ('STALE_SOURCE_CHANGED','REVOKED','SUPERSEDED') AND ${this.eligibleContentPredicate('c')}`);
    const candFor = this.stmt(
      `SELECT c.*, cs.task AS caseTask, cs.outcome AS caseOutcome, cs.verificationRef AS caseVerificationRef, cs.platform AS casePlatform, cs.projectRoot AS caseProjectRoot
       FROM candidates c LEFT JOIN cases cs ON cs.caseId = c.caseId WHERE c.candidateId = ?`,
    );
    const summaryFor = this.stmt('SELECT * FROM session_summaries WHERE summaryId = ?');
    for (const raw of ids) {
      const p = this.parseMemId(raw);
      if (!p) continue;
      if (p.kind === 'claim') {
        const row = claimFor.get(p.rid) as Record<string, unknown> | undefined;
        if (row) out.push({ id: raw, kind: 'claim', body: row, evidence: evidenceFor.all(p.rid) as never });
      } else if (p.kind === 'candidate') {
        const row = candFor.get(p.rid) as Record<string, unknown> | undefined;
        if (row) out.push({ id: raw, kind: 'candidate', body: row, evidence: [] });
      } else {
        const row = summaryFor.get(p.rid) as Record<string, unknown> | undefined;
        if (row) out.push({ id: raw, kind: 'summary', body: row, evidence: [] });
      }
    }
    return out;
  }
}

export function openCore(dbPath: string, opts?: CoreOpenOpts) { return new Core(dbPath, opts); }
