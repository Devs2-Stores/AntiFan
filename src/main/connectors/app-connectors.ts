import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeFileAtomicBestEffort } from '../bridge/atomic-temp-cleanup';
import { CapabilityError } from '../../shared/control-plane-contracts';
import { formatCloudflareAccountLabel, type CloudflareAccountChoice } from './cloudflare';

export type SingleSlotProvider = 'google' | 'github' | 'mcp' | 'context7';
export type MultiSlotProvider = 'gmail' | 'cloudflare';
export type Provider = SingleSlotProvider | MultiSlotProvider;

type Args = Record<string, unknown>;
export type ConnectorTool = { name: string; description: string; inputSchema: Args; write: boolean };
export type ConnectorDiscovery = {
  account: string;
  tools: ConnectorTool[];
  accountId?: string;
  accounts?: CloudflareAccountChoice[];
  needsAccountSelection?: boolean;
  authMode?: 'oauth-mcp' | 'api-token';
  secretPayload?: unknown;
};
export type ConnectorBinding = {
  provider: Provider;
  slot?: string;
  endpoint?: string;
  account: string;
  accountId?: string;
  authMode?: 'oauth-mcp' | 'api-token';
  label?: string;
  tools: ConnectorTool[];
};
type StoredGrant = ConnectorBinding | { provider: Provider; slot?: string; needsReconnect: true };

export interface DiscoverBackendOptions {
  slot?: string;
  signal?: AbortSignal;
  accountId?: string;
  authMode?: 'oauth-mcp' | 'api-token';
}

export interface ConnectorBackend {
  discover(provider: Provider, endpoint: string, options?: DiscoverBackendOptions): Promise<ConnectorDiscovery>;
  call(binding: ConnectorBinding, name: string, args: Args, checkGrant: () => void, signal?: AbortSignal): Promise<unknown>;
  approve(callerProjectId: string, binding: ConnectorBinding, name: string, args: Args): Promise<boolean>;
  saveSecret?(slotKey: string, payload: unknown): Promise<void>;
  readSecret?(slotKey: string): Promise<unknown>;
  deleteSecret?(slotKey: string): Promise<void>;
  probeCloudflareRestTools?(accountId: string, secretPayload: unknown, signal?: AbortSignal): Promise<ConnectorTool[]>;
  getMeta?(): Promise<Record<string, unknown>>;
  importGmailClient?(): Promise<unknown>;
  clearGmailClient?(): Promise<void>;
  importCloudflareToken?(signal?: AbortSignal): Promise<(ConnectorDiscovery & { cancelled?: false }) | { cancelled: true }>;
}

const SLOT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const LABEL_RE = /^[^\x00-\x1f\x7f]{1,48}$/;
const MAX_SLOTS_PER_PROVIDER = 4;

export function isMultiSlotProvider(provider: Provider): provider is MultiSlotProvider {
  return provider === 'gmail' || provider === 'cloudflare';
}

export function slotKeyOf(provider: Provider, slot?: string): string {
  if (!isMultiSlotProvider(provider)) return provider;
  if (!slot || !SLOT_RE.test(slot)) throw new CapabilityError('INVALID_ARGUMENT', 'Invalid connector slot');
  return `${provider}:${slot}`;
}

function providerOf(value: unknown): Provider {
  if (
    value === 'google' || value === 'github' || value === 'mcp' ||
    value === 'context7' || value === 'gmail' || value === 'cloudflare'
  ) {
    return value;
  }
  throw new CapabilityError('INVALID_ARGUMENT', 'Unknown connector provider');
}

function parseCallTarget(value: unknown): { provider: Provider; slot?: string } {
  if (typeof value !== 'string' || !value) {
    throw new CapabilityError('INVALID_ARGUMENT', 'Unknown connector provider');
  }
  const colon = value.indexOf(':');
  if (colon === -1) {
    return { provider: providerOf(value) };
  }
  const service = value.slice(0, colon);
  const slot = value.slice(colon + 1);
  if ((service !== 'gmail' && service !== 'cloudflare') || !SLOT_RE.test(slot)) {
    throw new CapabilityError('INVALID_ARGUMENT', 'Unknown connector provider');
  }
  return { provider: service, slot };
}

function object(value: unknown): value is Args {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizedIdentity(binding: Pick<ConnectorBinding, 'provider' | 'account' | 'accountId'>): string {
  if (binding.provider === 'cloudflare' && binding.accountId) {
    return binding.accountId.trim().toLowerCase();
  }
  return binding.account.trim().toLowerCase();
}

function validBinding(b: unknown): b is ConnectorBinding {
  if (!object(b) || 'needsReconnect' in b || typeof b.account !== 'string' || !b.account) return false;
  if (
    b.provider !== 'google' && b.provider !== 'github' && b.provider !== 'mcp' &&
    b.provider !== 'context7' && b.provider !== 'gmail' && b.provider !== 'cloudflare'
  ) {
    return false;
  }
  if (b.provider === 'mcp' && typeof b.endpoint !== 'string') return false;
  if (b.provider !== 'mcp' && 'endpoint' in b && b.endpoint !== undefined) return false;
  if (isMultiSlotProvider(b.provider)) {
    if (typeof b.slot !== 'string' || !SLOT_RE.test(b.slot)) return false;
  } else if ('slot' in b && b.slot !== undefined) {
    return false;
  }
  if ('label' in b && b.label !== undefined && (typeof b.label !== 'string' || !LABEL_RE.test(b.label))) {
    return false;
  }
  if ('accountId' in b && b.accountId !== undefined && (typeof b.accountId !== 'string' || !/^[a-f0-9]{32}$/i.test(b.accountId))) {
    return false;
  }
  if ('authMode' in b && b.authMode !== undefined && b.authMode !== 'oauth-mcp' && b.authMode !== 'api-token') {
    return false;
  }
  return Array.isArray(b.tools) && b.tools.every(
    t => object(t) && typeof t.name === 'string' && typeof t.write === 'boolean' &&
      typeof t.description === 'string' && object(t.inputSchema),
  );
}

function loadGrants(file: string, legacy = false): StoredGrant[] | undefined {
  let rows: unknown;
  try {
    rows = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('CONNECTOR_CONFIG_UNREADABLE');
  }
  if (!Array.isArray(rows)) throw new Error('CONNECTOR_CONFIG_INVALID');
  const grants = new Map<string, StoredGrant>();
  const identitiesByProvider = new Map<MultiSlotProvider, Set<string>>();
  for (const row of rows) {
    if (!object(row)) throw new Error('CONNECTOR_CONFIG_INVALID');
    const provider = providerOf(row.provider);
    if (!legacy) {
      if ('projectId' in row) throw new Error('CONNECTOR_CONFIG_INVALID');
      if (row.needsReconnect === true) {
        const key = isMultiSlotProvider(provider)
          ? slotKeyOf(provider, typeof row.slot === 'string' ? row.slot : undefined)
          : provider;
        if (grants.has(key)) throw new Error('CONNECTOR_CONFIG_INVALID');
        grants.set(key, isMultiSlotProvider(provider)
          ? { provider, slot: row.slot as string, needsReconnect: true }
          : { provider, needsReconnect: true });
      } else if (validBinding(row)) {
        const key = slotKeyOf(row.provider, row.slot);
        if (grants.has(key)) throw new Error('CONNECTOR_CONFIG_INVALID');
        if (isMultiSlotProvider(row.provider)) {
          const seen = identitiesByProvider.get(row.provider) ?? new Set<string>();
          const norm = normalizedIdentity(row);
          if (seen.has(norm)) throw new Error('CONNECTOR_CONFIG_INVALID');
          seen.add(norm);
          identitiesByProvider.set(row.provider, seen);
        }
        grants.set(key, row);
      } else {
        throw new Error('CONNECTOR_CONFIG_INVALID');
      }
      continue;
    }
    const { projectId, ...grant } = row;
    if (typeof projectId !== 'string' || !validBinding(grant)) throw new Error('CONNECTOR_CONFIG_INVALID');
    // A single grant or identical copies are unambiguous. Never choose between
    // accounts, switch local servers or union different tool selections silently.
    const key = slotKeyOf(grant.provider, grant.slot);
    const previous = grants.get(key);
    grants.set(key, previous && !isDeepStrictEqual(previous, grant) ? { provider, needsReconnect: true } : grant);
  }
  return [...grants.values()];
}

interface PendingDraft {
  ticket: string;
  expires: number;
  binding: ConnectorBinding;
  baseTools?: ConnectorTool[];
  secretPayload?: unknown;
  accounts?: CloudflareAccountChoice[];
  needsAccountSelection?: boolean;
  abort: AbortController;
}

/** App-wide connector grants (legacy single-slot + multi-slot Gmail/Cloudflare + Context7). Only the trusted manager edits it. */
export class AppConnectors {
  private readonly file: string;
  private bindings?: StoredGrant[];
  private readonly pending = new Map<string, PendingDraft>();
  private editing?: string;

  constructor(private readonly configDir: string, private readonly backend: ConnectorBackend) {
    this.file = join(configDir, 'app-connectors.json');
  }

  private read(): StoredGrant[] {
    // Nothing is written on a read. After the first edit even [] is authoritative:
    // disconnecting the last provider cannot resurrect its old project grants.
    return this.bindings ??= loadGrants(this.file) ?? loadGrants(join(this.configDir, 'project-connectors.json'), true) ?? [];
  }

  private allocateSlot(provider: MultiSlotProvider, requested?: unknown): string {
    if (typeof requested === 'string' && requested.trim()) {
      const clean = requested.trim().toLowerCase();
      if (!SLOT_RE.test(clean)) throw new CapabilityError('INVALID_ARGUMENT', 'Invalid connector slot');
      const existingSlots = this.read().filter(b => b.provider === provider).map(b => b.slot);
      if (!existingSlots.includes(clean) && existingSlots.length >= MAX_SLOTS_PER_PROVIDER) {
        throw new Error('CONNECTOR_SLOT_LIMIT');
      }
      return clean;
    }
    const used = new Set(this.read().filter(b => b.provider === provider).map(b => b.slot));
    for (let i = 1; i <= MAX_SLOTS_PER_PROVIDER; i++) {
      const candidate = `s${i}`;
      if (!used.has(candidate)) return candidate;
    }
    throw new Error('CONNECTOR_SLOT_LIMIT');
  }

  private async replace(slotKey: string, next?: ConnectorBinding, secretPayload?: unknown) {
    if (this.editing) throw new Error('CONNECTOR_EDIT_BUSY');
    this.editing = slotKey;
    try {
      const currentRows = this.read();
      if (next && isMultiSlotProvider(next.provider)) {
        const nextNorm = normalizedIdentity(next);
        const duplicate = currentRows.find(
          b => !('needsReconnect' in b) && b.provider === next.provider && b.slot !== next.slot && normalizedIdentity(b) === nextNorm,
        );
        if (duplicate) throw new Error('CONNECTOR_DUPLICATE_ACCOUNT');
      }

      const hadExistingBinding = currentRows.some(b => slotKeyOf(b.provider, b.slot) === slotKey);
      let hadPreviousSecret = false;
      let previousSecret: unknown;
      let wroteSecret = false;
      if (next && secretPayload !== undefined && this.backend.saveSecret) {
        if (this.backend.readSecret) {
          try {
            const loaded = await this.backend.readSecret(slotKey);
            if (loaded !== null && loaded !== undefined) {
              hadPreviousSecret = true;
              previousSecret = loaded;
            }
          } catch {
            // Best-effort snapshot for rollback; never block saving over an unreadable old secret.
          }
        }
        await this.backend.saveSecret(slotKey, secretPayload);
        wroteSecret = true;
      }

      const rows = currentRows.filter(b => slotKeyOf(b.provider, b.slot) !== slotKey);
      if (next) rows.push(next);
      if (!await writeFileAtomicBestEffort(this.file, JSON.stringify(rows))) {
        if (wroteSecret) {
          if (hadPreviousSecret && this.backend.saveSecret) {
            await this.backend.saveSecret(slotKey, previousSecret).catch(() => undefined);
          } else if (!hadExistingBinding && this.backend.deleteSecret) {
            await this.backend.deleteSecret(slotKey).catch(() => undefined);
          }
        }
        throw new Error('CONNECTOR_SAVE_FAILED');
      }
      this.bindings = rows;
      const existingDraft = this.pending.get(slotKey);
      if (existingDraft) {
        existingDraft.abort.abort();
        this.pending.delete(slotKey);
      }
      if (!next && this.backend.deleteSecret) {
        await this.backend.deleteSecret(slotKey);
      }
    } finally {
      this.editing = undefined;
    }
  }

  async discover(
    provider: Provider,
    endpoint = '',
    options: { slot?: string; accountId?: string; authMode?: 'oauth-mcp' | 'api-token'; label?: string } = {},
  ) {
    const slot = isMultiSlotProvider(provider) ? this.allocateSlot(provider, options.slot) : undefined;
    const key = slotKeyOf(provider, slot);
    const previous = this.pending.get(key);
    if (previous) {
      previous.abort.abort();
      this.pending.delete(key);
    }

    const abort = new AbortController();
    const cleanLabel = typeof options.label === 'string' && LABEL_RE.test(options.label.trim())
      ? options.label.trim()
      : undefined;
    const binding: ConnectorBinding = {
      provider,
      ...(slot ? { slot } : {}),
      ...(provider === 'mcp' ? { endpoint } : {}),
      ...(cleanLabel ? { label: cleanLabel } : {}),
      account: '',
      tools: [],
    };
    const draft: PendingDraft = { ticket: randomUUID(), expires: Date.now() + 300_000, binding, abort };
    this.pending.set(key, draft);

    let discovered: ConnectorDiscovery;
    try {
      discovered = await this.backend.discover(provider, endpoint, {
        slot,
        signal: abort.signal,
        accountId: options.accountId,
        authMode: options.authMode,
      });
    } catch (error) {
      if (this.pending.get(key) === draft) this.pending.delete(key);
      throw error;
    }

    if (this.pending.get(key) !== draft) throw new Error('CONNECTOR_STALE');
    binding.account = discovered.account;
    binding.tools = discovered.tools;
    draft.baseTools = discovered.tools.slice();
    if (discovered.accountId) binding.accountId = discovered.accountId;
    if (discovered.authMode) binding.authMode = discovered.authMode;
    draft.secretPayload = discovered.secretPayload;
    draft.accounts = discovered.accounts;
    draft.needsAccountSelection = discovered.needsAccountSelection;

    if (!validBinding(binding) || new Set(discovered.tools.map(t => t.name)).size !== discovered.tools.length) {
      this.pending.delete(key);
      throw new Error('CONNECTOR_INVALID_CATALOGUE');
    }
    return {
      ticket: draft.ticket,
      ...(slot ? { slot } : {}),
      account: discovered.account,
      ...(discovered.accountId ? { accountId: discovered.accountId } : {}),
      ...(discovered.accounts ? { accounts: discovered.accounts } : {}),
      ...(discovered.needsAccountSelection ? { needsAccountSelection: true } : {}),
      ...(discovered.authMode ? { authMode: discovered.authMode } : {}),
      tools: discovered.tools,
    };
  }

  async importCloudflareToken(options: { slot?: string; label?: string } = {}) {
    if (!this.backend.importCloudflareToken) throw new Error('INVALID_ARGUMENT');
    const slot = this.allocateSlot('cloudflare', options.slot);
    const key = slotKeyOf('cloudflare', slot);
    const previous = this.pending.get(key);
    if (previous) {
      previous.abort.abort();
      this.pending.delete(key);
    }
    const abort = new AbortController();
    const cleanLabel = typeof options.label === 'string' && LABEL_RE.test(options.label.trim())
      ? options.label.trim()
      : undefined;
    const binding: ConnectorBinding = {
      provider: 'cloudflare',
      slot,
      ...(cleanLabel ? { label: cleanLabel } : {}),
      account: '',
      tools: [],
    };
    const draft: PendingDraft = { ticket: randomUUID(), expires: Date.now() + 300_000, binding, abort };
    this.pending.set(key, draft);

    let result: (ConnectorDiscovery & { cancelled?: false }) | { cancelled: true };
    try {
      result = await this.backend.importCloudflareToken(abort.signal);
    } catch (error) {
      if (this.pending.get(key) === draft) this.pending.delete(key);
      throw error;
    }

    if ('cancelled' in result && result.cancelled) {
      if (this.pending.get(key) === draft) this.pending.delete(key);
      return { cancelled: true as const };
    }
    if (this.pending.get(key) !== draft) throw new Error('CONNECTOR_STALE');
    const discovered = result as ConnectorDiscovery;
    binding.account = discovered.account;
    binding.tools = discovered.tools;
    draft.baseTools = discovered.tools.slice();
    if (discovered.accountId) binding.accountId = discovered.accountId;
    if (discovered.authMode) binding.authMode = discovered.authMode;
    draft.secretPayload = discovered.secretPayload;
    draft.accounts = discovered.accounts;
    draft.needsAccountSelection = discovered.needsAccountSelection;
    if (!validBinding(binding)) {
      this.pending.delete(key);
      throw new Error('CONNECTOR_INVALID_CATALOGUE');
    }
    return {
      ticket: draft.ticket,
      slot,
      account: discovered.account,
      ...(discovered.accountId ? { accountId: discovered.accountId } : {}),
      ...(discovered.accounts ? { accounts: discovered.accounts } : {}),
      ...(discovered.needsAccountSelection ? { needsAccountSelection: true } : {}),
      ...(discovered.authMode ? { authMode: discovered.authMode } : {}),
      tools: discovered.tools,
    };
  }

  async selectCloudflareAccount(slot: string, ticket: unknown, accountId: unknown) {
    const key = slotKeyOf('cloudflare', slot);
    const draft = this.pending.get(key);
    if (!draft || draft.ticket !== ticket || draft.expires <= Date.now()) throw new Error('CONNECTOR_STALE');
    if (typeof accountId !== 'string' || !draft.accounts?.length) throw new Error('INVALID_ARGUMENT');
    const chosen = draft.accounts.find(a => a.id.toLowerCase() === accountId.trim().toLowerCase());
    if (!chosen) throw new Error('CLOUDFLARE_ACCOUNT_INVALID');

    const nextTools = (draft.baseTools ?? draft.binding.tools).slice();
    if (draft.binding.authMode === 'oauth-mcp' && this.backend.probeCloudflareRestTools) {
      const restTools = await this.backend
        .probeCloudflareRestTools(chosen.id, draft.secretPayload, draft.abort.signal)
        .catch(() => [] as ConnectorTool[]);
      if (this.pending.get(key) !== draft || draft.ticket !== ticket || draft.expires <= Date.now()) {
        throw new Error('CONNECTOR_STALE');
      }
      const seen = new Set(nextTools.map(t => t.name));
      for (const tool of restTools) {
        if (!seen.has(tool.name)) {
          seen.add(tool.name);
          nextTools.push(tool);
        }
      }
    }

    const formatted = formatCloudflareAccountLabel(chosen.name, chosen.id);
    draft.binding.accountId = chosen.id;
    draft.binding.account = formatted;
    draft.binding.tools = nextTools;
    draft.needsAccountSelection = false;
    if (draft.secretPayload && typeof draft.secretPayload === 'object') {
      (draft.secretPayload as Record<string, unknown>).accountId = chosen.id;
      (draft.secretPayload as Record<string, unknown>).account = formatted;
    }
    return {
      slot,
      account: formatted,
      accountId: chosen.id,
      needsAccountSelection: false,
      tools: draft.binding.tools,
    };
  }

  cancelDiscover(provider: Provider, slot?: string): void {
    if (isMultiSlotProvider(provider) && !slot) {
      const prefix = `${provider}:`;
      for (const [key, draft] of this.pending.entries()) {
        if (key.startsWith(prefix)) {
          draft.abort.abort();
          this.pending.delete(key);
        }
      }
      return;
    }
    const key = slotKeyOf(provider, slot);
    const draft = this.pending.get(key);
    if (draft) {
      draft.abort.abort();
      this.pending.delete(key);
    }
  }

  async save(
    provider: Provider,
    ticket: unknown,
    allowed: unknown,
    options: { slot?: string; label?: string } = {},
  ) {
    const key = slotKeyOf(provider, options.slot);
    const draft = this.pending.get(key);
    if (!draft || draft.ticket !== ticket || draft.expires <= Date.now()) throw new Error('CONNECTOR_STALE');
    if (draft.needsAccountSelection) throw new Error('CLOUDFLARE_ACCOUNT_SELECTION_REQUIRED');
    const tools = draft.binding.tools.filter(t => Array.isArray(allowed) && allowed.includes(t.name));
    if (!tools.length || !Array.isArray(allowed) || tools.length !== allowed.length) throw new Error('CONNECTOR_UNKNOWN_TOOL');
    const cleanLabel = typeof options.label === 'string' && LABEL_RE.test(options.label.trim())
      ? options.label.trim()
      : draft.binding.label;
    const nextBinding: ConnectorBinding = {
      ...draft.binding,
      ...(cleanLabel ? { label: cleanLabel } : {}),
      tools,
    };
    await this.replace(key, nextBinding, draft.secretPayload);
  }

  async disconnect(provider: Provider, slot?: string) {
    const key = slotKeyOf(provider, slot);
    await this.replace(key);
  }

  async admin(request: unknown): Promise<unknown> {
    if (!object(request) || 'projectId' in request) throw new Error('INVALID_ARGUMENT');
    if (request.op === 'status') return this.read();
    if (request.op === 'meta') {
      return this.backend.getMeta ? await this.backend.getMeta() : {};
    }
    if (request.op === 'importGmailClient') {
      if (!this.backend.importGmailClient) throw new Error('INVALID_ARGUMENT');
      return this.backend.importGmailClient();
    }
    if (request.op === 'clearGmailClient') {
      if (!this.backend.clearGmailClient) throw new Error('INVALID_ARGUMENT');
      await this.backend.clearGmailClient();
      return { cleared: true };
    }
    if (request.op === 'importCloudflareToken') {
      return this.importCloudflareToken({
        slot: typeof request.slot === 'string' ? request.slot : undefined,
        label: typeof request.label === 'string' ? request.label : undefined,
      });
    }
    if (request.op === 'selectCloudflareAccount') {
      if (typeof request.slot !== 'string') throw new Error('INVALID_ARGUMENT');
      return this.selectCloudflareAccount(request.slot, request.ticket, request.accountId);
    }

    const provider = providerOf(request.provider);
    const slot = typeof request.slot === 'string' ? request.slot : undefined;
    if (request.op === 'discover') {
      return this.discover(provider, typeof request.endpoint === 'string' ? request.endpoint : '', {
        slot,
        accountId: typeof request.accountId === 'string' ? request.accountId : undefined,
        authMode: request.authMode === 'oauth-mcp' || request.authMode === 'api-token' ? request.authMode : undefined,
        label: typeof request.label === 'string' ? request.label : undefined,
      });
    }
    if (request.op === 'cancelDiscover') {
      this.cancelDiscover(provider, slot);
      return { cancelled: true };
    }
    if (request.op === 'save') {
      return this.save(provider, request.ticket, request.allowed, {
        slot,
        label: typeof request.label === 'string' ? request.label : undefined,
      });
    }
    if (request.op === 'disconnect') {
      return this.disconnect(provider, slot);
    }
    throw new Error('INVALID_ARGUMENT');
  }

  list() {
    return this.read().flatMap(b => {
      if ('needsReconnect' in b) return [];
      const target = slotKeyOf(b.provider, b.slot);
      return b.tools.map(t => (
        isMultiSlotProvider(b.provider)
          ? {
            provider: target,
            service: b.provider,
            slot: b.slot,
            account: b.account,
            ...(b.label ? { label: b.label } : {}),
            ...t,
            write: t.write,
          }
          : {
            provider: b.provider,
            ...t,
            write: t.write || b.provider === 'mcp',
          }
      ));
    });
  }

  async call(callerProjectId: string, params: Args, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const target = parseCallTarget(params.provider);
    const args = params.args === undefined ? {} : params.args;
    if (Object.keys(params).some(k => !['provider', 'tool', 'args'].includes(k)) || !object(args) || typeof params.tool !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', 'Use provider, tool and args only');
    }

    const activeBindings = this.read().filter((b): b is ConnectorBinding => !('needsReconnect' in b));
    let binding: ConnectorBinding | undefined;
    if (isMultiSlotProvider(target.provider)) {
      if (target.slot) {
        binding = activeBindings.find(b => b.provider === target.provider && b.slot === target.slot);
      } else {
        const matches = activeBindings.filter(b => b.provider === target.provider);
        if (matches.length > 1) {
          throw new CapabilityError(
            'POLICY_DENIED',
            `CONNECTOR_AMBIGUOUS_SLOT: multiple ${target.provider} accounts connected; specify provider as "${target.provider}:<slot>"`,
          );
        }
        binding = matches[0];
      }
    } else {
      binding = activeBindings.find(b => b.provider === target.provider);
    }

    const tool = binding?.tools.find(t => t.name === params.tool);
    if (!binding || !tool) throw new CapabilityError('POLICY_DENIED', 'CONNECTOR_DENIED: tool not granted in this app');

    // Local servers control their own annotations. They cannot waive owner approval.
    if ((binding.provider === 'mcp' || tool.write) && !await this.backend.approve(callerProjectId, binding, tool.name, args)) {
      throw new CapabilityError('POLICY_DENIED', 'CONNECTOR_DENIED: owner did not approve');
    }

    const slotKey = slotKeyOf(binding.provider, binding.slot);
    const checkGrant = () => {
      signal?.throwIfAborted();
      if (this.editing === slotKey || !this.read().includes(binding)) {
        throw new CapabilityError('POLICY_DENIED', 'CONNECTOR_REVOKED');
      }
    };
    checkGrant();
    const result = await this.backend.call(binding, tool.name, args, checkGrant, signal);
    checkGrant();
    return result;
  }
}
