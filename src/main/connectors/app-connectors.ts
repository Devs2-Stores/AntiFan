import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeFileAtomicBestEffort } from '../bridge/atomic-temp-cleanup';
import { CapabilityError } from '../../shared/control-plane-contracts';

type Provider = 'google' | 'github' | 'mcp';
type Args = Record<string, unknown>;
type Tool = { name: string; description: string; inputSchema: Args; write: boolean };
type Discovery = { account: string; tools: Tool[] };
type Binding = Discovery & { provider: Provider; endpoint?: string };
type StoredGrant = Binding | { provider: Provider; needsReconnect: true };
export interface ConnectorBackend {
  discover(provider: Provider, endpoint: string): Promise<Discovery>;
  call(binding: Binding, name: string, args: Args, checkGrant: () => void, signal?: AbortSignal): Promise<unknown>;
  approve(callerProjectId: string, binding: Binding, name: string, args: Args): Promise<boolean>;
}

function providerOf(value: unknown): Provider {
  if (value === 'google' || value === 'github' || value === 'mcp') return value;
  throw new CapabilityError('INVALID_ARGUMENT', 'Unknown connector provider');
}

function object(value: unknown): value is Args {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validBinding(b: unknown): b is Binding {
  return object(b) && !('needsReconnect' in b) && typeof b.account === 'string' && !!b.account &&
    (b.provider === 'google' || b.provider === 'github' || (b.provider === 'mcp' && typeof b.endpoint === 'string')) &&
    Array.isArray(b.tools) && b.tools.every(t => object(t) && typeof t.name === 'string' && typeof t.write === 'boolean' &&
      typeof t.description === 'string' && object(t.inputSchema));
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
  const grants = new Map<Provider, StoredGrant>();
  for (const row of rows) {
    if (!object(row)) throw new Error('CONNECTOR_CONFIG_INVALID');
    const provider = providerOf(row.provider);
    if (!legacy) {
      if (grants.has(provider) || 'projectId' in row) throw new Error('CONNECTOR_CONFIG_INVALID');
      if (row.needsReconnect === true) grants.set(provider, {provider, needsReconnect:true});
      else if (validBinding(row)) grants.set(provider, row);
      else throw new Error('CONNECTOR_CONFIG_INVALID');
      continue;
    }
    const { projectId, ...grant } = row;
    if (typeof projectId !== 'string' || !validBinding(grant)) throw new Error('CONNECTOR_CONFIG_INVALID');
    // A single grant or identical copies are unambiguous. Never choose between
    // accounts, switch local servers or union different tool selections silently.
    const previous = grants.get(provider);
    grants.set(provider, previous && !isDeepStrictEqual(previous, grant) ? {provider, needsReconnect:true} : grant);
  }
  return [...grants.values()];
}

/** One grant per provider for this app profile. Only the trusted manager edits it. */
export class AppConnectors {
  private readonly file: string;
  private bindings?: StoredGrant[];
  private readonly pending = new Map<Provider, { ticket: string; expires: number; binding: Binding }>();
  private editing?: Provider;

  constructor(private readonly configDir: string, private readonly backend: ConnectorBackend) {
    this.file = join(configDir, 'app-connectors.json');
  }

  private read(): StoredGrant[] {
    // Nothing is written on a read. After the first edit even [] is authoritative:
    // disconnecting the last provider cannot resurrect its old project grants.
    return this.bindings ??= loadGrants(this.file) ?? loadGrants(join(this.configDir, 'project-connectors.json'), true) ?? [];
  }

  private async replace(provider: Provider, next?: Binding) {
    if (this.editing) throw new Error('CONNECTOR_EDIT_BUSY');
    this.editing = provider;
    try {
      const rows = this.read().filter(b => b.provider !== provider);
      if (next) rows.push(next);
      if (!await writeFileAtomicBestEffort(this.file, JSON.stringify(rows))) throw new Error('CONNECTOR_SAVE_FAILED');
      this.bindings = rows;
      this.pending.delete(provider);
    } finally { this.editing = undefined; }
  }

  async discover(provider: Provider, endpoint = '') {
    const binding: Binding = { provider, ...(provider === 'mcp' ? { endpoint } : {}), account: '', tools: [] };
    const draft = { ticket: randomUUID(), expires: Date.now() + 300_000, binding };
    this.pending.set(provider, draft);
    const { account, tools } = await this.backend.discover(provider, endpoint);
    if (this.pending.get(provider) !== draft) throw new Error('CONNECTOR_STALE');
    binding.account = account;
    binding.tools = tools;
    if (!validBinding(binding) || new Set(tools.map(t => t.name)).size !== tools.length) throw new Error('CONNECTOR_INVALID_CATALOGUE');
    return { ticket: draft.ticket, account, tools };
  }

  async save(provider: Provider, ticket: unknown, allowed: unknown) {
    const draft = this.pending.get(provider);
    if (!draft || draft.ticket !== ticket || draft.expires <= Date.now()) throw new Error('CONNECTOR_STALE');
    const tools = draft.binding.tools.filter(t => Array.isArray(allowed) && allowed.includes(t.name));
    if (!tools.length || !Array.isArray(allowed) || tools.length !== allowed.length) throw new Error('CONNECTOR_UNKNOWN_TOOL');
    await this.replace(provider, { ...draft.binding, tools });
  }

  async admin(request: unknown): Promise<unknown> {
    if (!object(request) || 'projectId' in request) throw new Error('INVALID_ARGUMENT');
    if (request.op === 'status') return this.read();
    const provider = providerOf(request.provider);
    if (request.op === 'discover') return this.discover(provider, typeof request.endpoint === 'string' ? request.endpoint : '');
    if (request.op === 'save') return this.save(provider, request.ticket, request.allowed);
    if (request.op === 'disconnect') return this.replace(provider);
    throw new Error('INVALID_ARGUMENT');
  }

  list() {
    return this.read().flatMap(b => 'needsReconnect' in b ? [] : b.tools.map(t => ({
      provider: b.provider, ...t, write: t.write || b.provider === 'mcp',
    })));
  }

  async call(callerProjectId: string, params: Args, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const provider = providerOf(params.provider);
    const args = params.args === undefined ? {} : params.args;
    if (Object.keys(params).some(k => !['provider', 'tool', 'args'].includes(k)) || !object(args) || typeof params.tool !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', 'Use provider, tool and args only');
    }
    const binding = this.read().find((b): b is Binding => b.provider === provider && !('needsReconnect' in b));
    const tool = binding?.tools.find(t => t.name === params.tool);
    if (!binding || !tool) throw new CapabilityError('POLICY_DENIED', 'CONNECTOR_DENIED: tool not granted in this app');
    // Local servers control their own annotations. They cannot waive owner approval.
    if ((provider === 'mcp' || tool.write) && !await this.backend.approve(callerProjectId, binding, tool.name, args)) {
      throw new CapabilityError('POLICY_DENIED', 'CONNECTOR_DENIED: owner did not approve');
    }
    const checkGrant = () => {
      signal?.throwIfAborted();
      if (this.editing === provider || !this.read().includes(binding)) throw new CapabilityError('POLICY_DENIED', 'CONNECTOR_REVOKED');
    };
    checkGrant();
    const result = await this.backend.call(binding, tool.name, args, checkGrant, signal);
    checkGrant();
    return result;
  }
}
