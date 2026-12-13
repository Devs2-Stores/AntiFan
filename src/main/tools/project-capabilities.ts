/**
 * Read-only project discovery capabilities exposed to MCP clients (`anti.project.list`).
 */
import { CapabilityError } from '../../shared/control-plane-contracts';
import type { CapabilityCatalogue } from './capability-catalogue';
import type { BrowserControlPort } from './browser-control-port';
import type { ProjectListQuery } from '../project/project-routing';
import { createLegacyPrivateLockedError, isLegacyPrivatePath } from '../security/legacy-private-partition-guard';
// Circular edge (browser-capabilities registers this module): resolved lazily inside the registration body.
import * as browserCaps from './browser-capabilities';

const CAPABILITY_NAME = 'anti.project.list';

function parseProjectListQuery(raw: unknown): ProjectListQuery {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CapabilityError('INVALID_ARGUMENT', `${CAPABILITY_NAME}: arguments must be an object`);
  }
  const input = raw as Record<string, unknown>;
  const out: ProjectListQuery = {};

  if (input.query !== undefined) {
    if (typeof input.query !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', `${CAPABILITY_NAME}: query must be a string`);
    }
    const trimmed = input.query.trim();
    if (trimmed) out.query = trimmed;
  }
  if (input.workspacePath !== undefined) {
    if (typeof input.workspacePath !== 'string' || !input.workspacePath.trim()) {
      throw new CapabilityError('INVALID_ARGUMENT', `${CAPABILITY_NAME}: workspacePath must be a non-empty string`);
    }
    out.workspacePath = input.workspacePath.trim();
  }
  if (input.shopHost !== undefined) {
    if (typeof input.shopHost !== 'string' || !input.shopHost.trim()) {
      throw new CapabilityError('INVALID_ARGUMENT', `${CAPABILITY_NAME}: shopHost must be a non-empty string`);
    }
    out.shopHost = input.shopHost.trim();
  }
  if (input.includeUnregistered !== undefined) {
    if (typeof input.includeUnregistered !== 'boolean') {
      throw new CapabilityError('INVALID_ARGUMENT', `${CAPABILITY_NAME}: includeUnregistered must be a boolean`);
    }
    out.includeUnregistered = input.includeUnregistered;
  }

  return out;
}

export function registerProjectCapabilities(
  catalogue: CapabilityCatalogue,
  browser: BrowserControlPort,
  _getWorkspaceRoot?: () => string,
): void {
  catalogue.register({
    name: CAPABILITY_NAME,
    description: 'List AntiFan projects and match by workspacePath or shopHost.',
    risk: 'read',
    requiresBrowserTarget: false,
    policy: browserCaps.makeBrowserPolicy({
      effect: 'read',
      risk: 'read',
      requiresBrowserTarget: false,
      lane: 'unbounded',
    }),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Filter projects by name or path substring' },
        workspacePath: { type: 'string', description: 'Workspace path to match owning project' },
        shopHost: { type: 'string', description: 'Shop domain/host to match unique shop binding' },
        includeUnregistered: { type: 'boolean', description: 'Include capsules without a projectId' },
      },
    },
    execute: (params: Record<string, unknown> | undefined) => {
      const parsed = parseProjectListQuery(params);
      if (parsed.workspacePath && isLegacyPrivatePath(parsed.workspacePath)) {
        throw createLegacyPrivateLockedError('Legacy private storage path (AntiFan/for-me, Partitions/for-me-owner) is locked.', { requiresOwnerUiApproval: false });
      }
      return browser.listProjects(parsed);
    },
  });
}
