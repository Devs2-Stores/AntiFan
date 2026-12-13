/**
 * Headless static denial guard for legacy private storage paths and session partitions
 * (`Partitions/for-me-owner*`, `persist:for-me-owner*`, `AntiFan/for-me`, `ANTIFAN_FOR_ME_DIR`).
 *
 * Pure path/partition predicates only: no UI, no lock-grant service, no project seeding.
 * Preserves fail-closed residual data denial after removing the legacy "For Me" UI surface.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CapabilityError } from '../../shared/control-plane-contracts';

export const LEGACY_PRIVATE_LOCK_CODE = 'FOR_ME_LOCKED';
export const LEGACY_PRIVATE_DIR_ENV = 'ANTIFAN_FOR_ME_DIR';
export const LEGACY_PRIVATE_PARTITION_RE = /^persist:for-me-owner(?:-[a-z0-9_-]+)?$/i;
export const LEGACY_PRIVATE_DIR_SEGMENT_RE = /^for-me-owner(?:-[a-z0-9_-]+)?$/i;
export const LEGACY_PRIVATE_COOKIE_JAR_RE = /^for-me(?:-owner(?:-[a-z0-9_-]+)?)?$/i;

const PARTITION_SEGMENT_RE = /(?:^|[\\/])partitions[\\/]for-me-owner(?:-[a-z0-9_-]+)?(?:[\\/]|$)/i;
const DEFAULT_FOR_ME_SUFFIX_RE = /(?:^|[\\/])antifan[\\/]for-me(?:[\\/]|$)/i;

function normalizePathSlashes(input: string): string {
  const normalized = input.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function realPathNearestAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cursor);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function resolveLegacyPrivateWorkspaceDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env[LEGACY_PRIVATE_DIR_ENV] === 'string' ? env[LEGACY_PRIVATE_DIR_ENV].trim() : '';
  if (override) {
    return path.resolve(override);
  }
  if (process.platform === 'win32') {
    const appData = typeof env.APPDATA === 'string' && env.APPDATA.trim()
      ? env.APPDATA.trim()
      : path.join(os.homedir(), 'AppData', 'Roaming');
    return path.resolve(path.join(appData, 'AntiFan', 'for-me'));
  }
  const configHome = typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : path.join(os.homedir(), '.config');
  return path.resolve(path.join(configHome, 'AntiFan', 'for-me'));
}

export function isLegacyPrivatePartitionName(partition: string | null | undefined): boolean {
  if (typeof partition !== 'string') return false;
  const trimmed = partition.trim();
  if (!trimmed) return false;
  return LEGACY_PRIVATE_PARTITION_RE.test(trimmed);
}

export function isLegacyPrivatePartitionDirName(entryName: string | null | undefined): boolean {
  if (typeof entryName !== 'string') return false;
  const trimmed = entryName.trim();
  if (!trimmed) return false;
  return LEGACY_PRIVATE_DIR_SEGMENT_RE.test(trimmed);
}

export function isLegacyPrivateCookieJar(cookieJar: string | null | undefined): boolean {
  if (typeof cookieJar !== 'string') return false;
  const trimmed = cookieJar.trim();
  if (!trimmed) return false;
  return LEGACY_PRIVATE_COOKIE_JAR_RE.test(trimmed) || isLegacyPrivatePartitionName(trimmed);
}

export function isLegacyPrivatePath(
  candidatePath: string | null | undefined,
  options: { forMeDir?: string; partitionsDir?: string; env?: NodeJS.ProcessEnv } = {},
): boolean {
  if (typeof candidatePath !== 'string') return false;
  const trimmed = candidatePath.trim();
  if (!trimmed) return false;

  const lexicalNorm = normalizePathSlashes(trimmed);
  const resolved = path.resolve(trimmed);
  const resolvedNorm = normalizePathSlashes(resolved);
  const realNorm = normalizePathSlashes(realPathNearestAncestor(resolved));
  const candidateVariants = [lexicalNorm, resolvedNorm, realNorm];

  for (const variant of candidateVariants) {
    if (PARTITION_SEGMENT_RE.test(variant) || DEFAULT_FOR_ME_SUFFIX_RE.test(variant)) {
      return true;
    }
  }

  const forMeDir = options.forMeDir ?? resolveLegacyPrivateWorkspaceDir(options.env);
  const forMeVariants = [
    normalizePathSlashes(path.resolve(forMeDir)),
    normalizePathSlashes(realPathNearestAncestor(forMeDir)),
  ];
  for (const root of forMeVariants) {
    if (!root) continue;
    for (const cand of candidateVariants) {
      if (cand === root || cand.startsWith(`${root}/`)) {
        return true;
      }
    }
  }

  if (options.partitionsDir) {
    const partitionsRootResolved = path.resolve(options.partitionsDir);
    const partitionsRoots = [
      normalizePathSlashes(partitionsRootResolved),
      normalizePathSlashes(realPathNearestAncestor(partitionsRootResolved)),
    ];
    for (const rootNorm of partitionsRoots) {
      if (!rootNorm) continue;
      for (const cand of candidateVariants) {
        if (!cand.startsWith(`${rootNorm}/`)) continue;
        const rel = cand.slice(rootNorm.length + 1);
        const firstSeg = rel.split('/')[0] || '';
        if (LEGACY_PRIVATE_DIR_SEGMENT_RE.test(firstSeg)) return true;
      }
    }
  }

  return false;
}

export function createLegacyPrivateLockedError(
  message = 'Legacy private storage path or session partition (AntiFan/for-me, Partitions/for-me-owner) is locked.',
  extra: Record<string, unknown> = {},
): CapabilityError {
  return new CapabilityError('POLICY_DENIED', message, {
    code: LEGACY_PRIVATE_LOCK_CODE,
    reasonCode: LEGACY_PRIVATE_LOCK_CODE,
    locked: true,
    ...extra,
  });
}

export function assertPathNotLegacyPrivate(
  candidatePath: string | null | undefined,
  options: { forMeDir?: string; partitionsDir?: string; env?: NodeJS.ProcessEnv } = {},
): void {
  if (isLegacyPrivatePath(candidatePath, options)) {
    throw createLegacyPrivateLockedError(
      'Access to legacy private path (AntiFan/for-me or Partitions/for-me-owner) is denied.',
    );
  }
}

export function assertPartitionNotLegacyPrivate(
  partitionOrJar: string | null | undefined,
  extra: Record<string, unknown> = {},
): void {
  if (isLegacyPrivatePartitionName(partitionOrJar) || isLegacyPrivateCookieJar(partitionOrJar)) {
    throw createLegacyPrivateLockedError(
      'Legacy private session partition "persist:for-me-owner" is reserved and denied.',
      extra,
    );
  }
}
