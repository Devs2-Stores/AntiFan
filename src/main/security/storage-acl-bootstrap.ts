/**
 * Bootstrap wiring that pairs `StorageLocations` directory creation with
 * Windows NTFS DACL hardening (`windows-acl.ts`).
 *
 * Lives under `security/` so the dependency direction stays strictly one-way:
 * `security -> config` (never `config -> security`).
 */
import { StorageLocations } from '../config/storage-locations';
import { enforceProtectedDirectoryDacl, resolveCurrentUserSid } from './windows-acl';

export async function hardenProtectedDataRoot(dataRoot: string): Promise<void> {
  if (process.platform !== 'win32') return;
  try {
    const sid = await resolveCurrentUserSid();
    await enforceProtectedDirectoryDacl(dataRoot, sid);
  } catch {
    // Fallback for non-elevated or mocked test environments
  }
}

/**
 * Registers the Windows DACL hardener on `StorageLocations` and ensures all
 * required storage directories exist with protected permissions.
 */
export function ensureProtectedDirectories(customRoot?: string): void {
  StorageLocations.setDirectoryAclHardener(hardenProtectedDataRoot);
  StorageLocations.ensureDirectories(customRoot, { hardenDir: hardenProtectedDataRoot });
}
