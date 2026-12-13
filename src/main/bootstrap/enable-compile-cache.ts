/**
 * Portable V8 bytecode compile-cache bootstrap.
 * Imported as the very first statement of `src/main/index.ts` so every heavy
 * runtime module loaded afterwards benefits from cached V8 bytecode on cold start.
 */
import * as moduleApi from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { StorageLocations } from '../config/storage-locations';

export interface PortableCompileCacheResult {
  enabled: boolean;
  skipped?: boolean;
  directory?: string;
}

export function isCompileCacheTestRuntime(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): boolean {
  if (env.NODE_TEST_CONTEXT || env.VITEST || env.JEST_WORKER_ID || env.ANTIFAN_TEST_MODE === '1') {
    return true;
  }
  return argv.includes('--test');
}

export function resolvePortableCompileCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.NODE_COMPILE_CACHE?.trim();
  if (explicit) return explicit;
  const dataRoot = env.ANTIFAN_DATA_ROOT?.trim();
  if (dataRoot) return path.join(path.resolve(dataRoot), 'Profile-cache', 'node-compile-cache');
  try {
    const canonicalRoot = StorageLocations.getDataRoot();
    if (canonicalRoot) {
      return path.join(canonicalRoot, 'Profile-cache', 'node-compile-cache');
    }
  } catch {}
  return path.join(os.tmpdir(), 'antifan-node-compile-cache');
}

type EnableCompileCacheFn = (
  options?: string | { directory?: string; portable?: boolean },
) => { status?: number; directory?: string } | undefined;

export function enablePortableCompileCache(options?: {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  directory?: string;
  enableFn?: EnableCompileCacheFn;
}): PortableCompileCacheResult {
  const env = options?.env ?? process.env;
  const argv = options?.argv ?? process.argv;
  if (env.NODE_DISABLE_COMPILE_CACHE === '1' || isCompileCacheTestRuntime(env, argv)) {
    return { enabled: false, skipped: true };
  }
  const enableFn = options?.enableFn ?? (moduleApi as { enableCompileCache?: EnableCompileCacheFn }).enableCompileCache;
  if (typeof enableFn !== 'function') {
    return { enabled: false };
  }
  const directory = options?.directory ?? resolvePortableCompileCacheDir(env);
  try {
    const res = enableFn({ directory, portable: true });
    return { enabled: true, directory: res?.directory ?? directory };
  } catch {
    try {
      const res = enableFn(directory);
      return { enabled: true, directory: res?.directory ?? directory };
    } catch {
      return { enabled: false, directory };
    }
  }
}

enablePortableCompileCache();
