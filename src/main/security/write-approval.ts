/**
 * Typed TypeScript facade over `scripts/lib/write-approval-core.cjs`.
 *
 * Ensures Electron main, capability dispatchers, and `scripts/antifan-approve-write.mjs`
 * share one atomic one-use write-approval implementation under `<dataRoot>/runtime/write-approvals/`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export type WriteApprovalIssuer = 'cli' | 'ui';
export type WriteApprovalStatus = 'active' | 'expired' | 'used' | 'revoked';
export type WriteApprovalMiss =
  | 'no-approval'
  | 'unreadable'
  | 'expired'
  | 'used'
  | 'revoked'
  | 'raced'
  | 'other-id'
  | 'other-project'
  | 'other-shop'
  | 'other-environment'
  | 'other-actor'
  | 'other-capability'
  | 'other-host'
  | 'other-path'
  | 'other-theme'
  | 'other-sheet';

export interface WriteApprovalUseEvent {
  at: number;
  actorId: string | null;
  capability: string | null;
  targetHost: string | null;
  targetPath: string | null;
  themeId: string | null;
  sheetId: string | null;
}

export interface WriteApprovalRecord {
  schema: string;
  approvalId: string;
  projectId: string;
  shopId: string;
  environment: string | null;
  actorId: string | null;
  capability: string | null;
  capabilities: string[];
  targetHost: string | null;
  targetPathPrefix: string | null;
  themeId: string | null;
  sheetId: string | null;
  reason: string | null;
  issuedAt: number;
  expiresAt: number;
  maxUses: number;
  usedCount: number;
  issuedBy: WriteApprovalIssuer;
  lastUsedAt?: number;
  revokedAt?: number;
  revokedReason?: string | null;
  uses?: WriteApprovalUseEvent[];
}

export interface ListedWriteApproval extends WriteApprovalRecord {
  status: WriteApprovalStatus;
  remainingMs: number;
  remainingUses: number;
  filePath: string;
}

export interface WriteApprovalStoreOptions {
  dataRoot?: string;
  dir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

export interface IssueWriteApprovalInput {
  projectId: string;
  shopId: string;
  environment?: string | null;
  actorId?: string | null;
  capability?: string | string[] | null;
  capabilities?: string[] | null;
  targetHost?: string | null;
  targetPathPrefix?: string | null;
  themeId?: string | number | null;
  sheetId?: string | null;
  reason?: string | null;
  minutes?: number;
  ttlMs?: number;
  maxUses?: number;
  uses?: number;
  issuedBy?: WriteApprovalIssuer;
  now?: number;
}

export interface WriteApprovalMatchRequest {
  approvalId?: string | null;
  projectId: string;
  shopId: string;
  environment?: string | null;
  actorId?: string | null;
  capability?: string | null;
  targetHost?: string | null;
  targetUrl?: string | null;
  targetPath?: string | null;
  themeId?: string | number | null;
  sheetId?: string | null;
}

export interface WriteApprovalMatchResult {
  matched: boolean;
  record: WriteApprovalRecord | null;
  filePath: string | null;
  miss: WriteApprovalMiss | null;
  nearestApprovalId: string | null;
}

export interface WriteApprovalConsumeResult {
  consumed: boolean;
  status: 'consumed' | 'none';
  approvalId: string | null;
  record: WriteApprovalRecord | null;
  usedPath: string | null;
  filePath: string | null;
  remainingUses: number;
  miss: WriteApprovalMiss | null;
  nearestApprovalId: string | null;
}

export interface WriteApprovalRevokeOptions extends WriteApprovalStoreOptions {
  reason?: string | null;
}

export interface WriteApprovalRevokeResult {
  revoked: boolean;
  status: 'revoked' | 'already-revoked' | 'already-used' | 'not-found' | 'invalid-id';
  approvalId: string;
  revokedAt: number | null;
  revokedPath: string | null;
}

export interface ListWriteApprovalsOptions extends WriteApprovalStoreOptions {
  projectId?: string | null;
  shopId?: string | null;
  includeAll?: boolean;
  includeExpired?: boolean;
  includeUsed?: boolean;
  includeRevoked?: boolean;
}

export interface PendingApprovalPreviewRequest {
  projectId?: string | null;
  shopId?: string | null;
  environment?: string | null;
  actorId?: string | null;
  capability?: string | null;
  targetHost?: string | null;
  targetUrl?: string | null;
  targetPath?: string | null;
  targetPathPrefix?: string | null;
  themeId?: string | number | null;
  sheetId?: string | null;
  reason?: string | null;
  minutes?: number;
  maxUses?: number;
  uses?: number;
}

export interface PendingApprovalScope {
  projectId: string | null;
  shopId: string | null;
  environment: string | null;
  actorId: string | null;
  capability: string | null;
  targetHost: string | null;
  targetPathPrefix: string | null;
  themeId: string | null;
  sheetId: string | null;
}

export interface PendingApprovalUiPayload {
  title: string;
  summary: string;
  scope: PendingApprovalScope;
  reason: string | null;
  suggestedTtlMinutes: number;
  suggestedMaxUses: number;
  cliCommand: string;
}

export interface PendingApprovalPreview {
  code: 'PROD_WRITE_CONFIRMATION_REQUIRED';
  summary: string;
  scope: PendingApprovalScope;
  reason: string | null;
  suggestedTtlMinutes: number;
  suggestedMaxUses: number;
  cliCommand: string;
  uiPayload: PendingApprovalUiPayload;
}

function resolveScriptsLib(fileName: string): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'scripts', 'lib', fileName);
    if (fs.existsSync(candidate)) return candidate;
    if (path.basename(dir) === 'app.asar.unpacked') {
      const asarCandidate = path.join(path.dirname(dir), 'app.asar', 'scripts', 'lib', fileName);
      if (fs.existsSync(asarCandidate)) return asarCandidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, '..', '..', '..', 'scripts', 'lib', fileName);
}

interface WriteApprovalCoreModule {
  WRITE_APPROVAL_SCHEMA: string;
  WRITE_APPROVAL_DIR_NAME: string;
  DEFAULT_TTL_MINUTES: number;
  DEFAULT_TTL_MS: number;
  MAX_TTL_MINUTES: number;
  MAX_TTL_MS: number;
  DEFAULT_MAX_USES: number;
  MAX_USES_LIMIT: number;
  CLOCK_SKEW_MS: number;
  MAX_SCANNED: number;
  APPROVAL_ID_RE: RegExp;
  CAPABILITY_GROUPS: Readonly<Record<string, readonly string[]>>;
  WRITE_APPROVAL_SELF_CODE: string;
  WRITE_APPROVAL_SELF_REASON: string;
  validateDataRootPath: (inputPath: string) => string;
  resolveDataRoot: (options?: string | WriteApprovalStoreOptions) => string;
  approvalsDirOf: (dataRootOrOptions?: string | WriteApprovalStoreOptions) => string;
  approvalFilePathOf: (dataRootOrOptions: string | WriteApprovalStoreOptions, approvalId: string) => string;
  normalizeTargetHost: (raw?: string | null) => string | null;
  normalizePathPrefix: (raw?: string | null) => string | null;
  capabilityMatches: (pattern: string, requested: string) => boolean;
  issueWriteApproval: (
    input: IssueWriteApprovalInput,
    options?: string | WriteApprovalStoreOptions,
  ) => WriteApprovalRecord;
  findMatchingApproval: (
    request: WriteApprovalMatchRequest,
    nowOrOptions?: number | WriteApprovalStoreOptions,
    maybeOptions?: WriteApprovalStoreOptions,
  ) => WriteApprovalMatchResult;
  consumeWriteApproval: (
    request: WriteApprovalMatchRequest,
    nowOrOptions?: number | WriteApprovalStoreOptions,
    maybeOptions?: WriteApprovalStoreOptions,
  ) => WriteApprovalConsumeResult;
  listWriteApprovals: (options?: string | ListWriteApprovalsOptions) => ListedWriteApproval[];
  revokeWriteApproval: (
    approvalId: string,
    options?: string | WriteApprovalRevokeOptions,
  ) => WriteApprovalRevokeResult;
  pendingApprovalPreview: (request?: PendingApprovalPreviewRequest) => PendingApprovalPreview;
  namesWriteApprovalStore: (text: string) => boolean;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const raw = require(resolveScriptsLib('write-approval-core.cjs')) as WriteApprovalCoreModule;

export const WRITE_APPROVAL_SCHEMA = raw.WRITE_APPROVAL_SCHEMA;
export const WRITE_APPROVAL_DIR_NAME = raw.WRITE_APPROVAL_DIR_NAME;
export const DEFAULT_TTL_MINUTES = raw.DEFAULT_TTL_MINUTES;
export const DEFAULT_TTL_MS = raw.DEFAULT_TTL_MS;
export const MAX_TTL_MINUTES = raw.MAX_TTL_MINUTES;
export const MAX_TTL_MS = raw.MAX_TTL_MS;
export const DEFAULT_MAX_USES = raw.DEFAULT_MAX_USES;
export const MAX_USES_LIMIT = raw.MAX_USES_LIMIT;
export const CLOCK_SKEW_MS = raw.CLOCK_SKEW_MS;
export const MAX_SCANNED = raw.MAX_SCANNED;
export const APPROVAL_ID_RE = raw.APPROVAL_ID_RE;
export const CAPABILITY_GROUPS = raw.CAPABILITY_GROUPS;
export const WRITE_APPROVAL_SELF_CODE = raw.WRITE_APPROVAL_SELF_CODE;
export const WRITE_APPROVAL_SELF_REASON = raw.WRITE_APPROVAL_SELF_REASON;

export const validateDataRootPath = raw.validateDataRootPath;
export const resolveDataRoot = raw.resolveDataRoot;
export const approvalsDirOf = raw.approvalsDirOf;
export const approvalFilePathOf = raw.approvalFilePathOf;
export const normalizeTargetHost = raw.normalizeTargetHost;
export const normalizePathPrefix = raw.normalizePathPrefix;
export const capabilityMatches = raw.capabilityMatches;
export const namesWriteApprovalStore = raw.namesWriteApprovalStore;
export const issueWriteApproval = raw.issueWriteApproval;
export const listWriteApprovals = raw.listWriteApprovals;
export const revokeWriteApproval = raw.revokeWriteApproval;
export const pendingApprovalPreview = raw.pendingApprovalPreview;

export function findMatchingApproval(
  request: WriteApprovalMatchRequest,
  now?: number,
  options?: WriteApprovalStoreOptions,
): WriteApprovalMatchResult;
export function findMatchingApproval(
  request: WriteApprovalMatchRequest,
  options: WriteApprovalStoreOptions,
): WriteApprovalMatchResult;
export function findMatchingApproval(
  request: WriteApprovalMatchRequest,
  nowOrOptions?: number | WriteApprovalStoreOptions,
  maybeOptions?: WriteApprovalStoreOptions,
): WriteApprovalMatchResult {
  return raw.findMatchingApproval(request, nowOrOptions, maybeOptions);
}

export function consumeWriteApproval(
  request: WriteApprovalMatchRequest,
  now?: number,
  options?: WriteApprovalStoreOptions,
): WriteApprovalConsumeResult;
export function consumeWriteApproval(
  request: WriteApprovalMatchRequest,
  options: WriteApprovalStoreOptions,
): WriteApprovalConsumeResult;
export function consumeWriteApproval(
  request: WriteApprovalMatchRequest,
  nowOrOptions?: number | WriteApprovalStoreOptions,
  maybeOptions?: WriteApprovalStoreOptions,
): WriteApprovalConsumeResult {
  return raw.consumeWriteApproval(request, nowOrOptions, maybeOptions);
}
