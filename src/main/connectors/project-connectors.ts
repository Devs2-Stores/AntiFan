import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFileAtomicBestEffort } from '../bridge/atomic-temp-cleanup';
import { CapabilityError } from '../../shared/control-plane-contracts';

type Provider = 'google' | 'github' | 'mcp';
type Args = Record<string, unknown>;
type Tool = { name: string; description: string; inputSchema: Args; write: boolean };
type Discovery = { account: string; tools: Tool[] };
type Binding = Discovery & { projectId: string; provider: Provider; endpoint?: string };
type Project = { projectId: string; name: string };
export interface ConnectorBackend {
  discover(provider: Provider, endpoint: string): Promise<Discovery>;
  call(binding: Binding, name: string, args: Args, checkGrant: () => void, signal?: AbortSignal): Promise<unknown>;
  approve(project: Project, binding: Binding, name: string, args: Args): Promise<boolean>;
}

function providerOf(value: unknown): Provider {
  if (value === 'google' || value === 'github' || value === 'mcp') return value;
  throw new CapabilityError('INVALID_ARGUMENT', 'Unknown connector provider');
}

function object(value: unknown): value is Args {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validBinding(b: unknown): b is Binding {
  return object(b) && typeof b.projectId === 'string' && typeof b.account === 'string' && !!b.account &&
    (b.provider === 'google' || b.provider === 'github' || (b.provider === 'mcp' && typeof b.endpoint === 'string')) &&
    Array.isArray(b.tools) && b.tools.every(t => object(t) && typeof t.name === 'string' && typeof t.write === 'boolean' &&
      typeof t.description === 'string' && object(t.inputSchema));
}

/** Only the trusted manager can edit grants. An agent never supplies the project, account or server. */
export class ProjectConnectors {
  private bindings?: Binding[];
  private readonly pending = new Map<string, { ticket: string; expires: number; binding: Binding }>();
  private editing = false;

  constructor(private readonly file: string, private readonly projects: () => Project[], private readonly backend: ConnectorBackend) {}

  private read(): Binding[] {
    if (!this.bindings) {
      try {
        const rows: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
        if (!Array.isArray(rows) || !rows.every(validBinding)) throw new Error('CONNECTOR_CONFIG_INVALID');
        this.bindings = rows;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('CONNECTOR_CONFIG_UNREADABLE');
        this.bindings = [];
      }
    }
    return this.bindings;
  }

  private project(projectId: unknown): Project {
    const row = this.projects().find(p => p.projectId === projectId);
    if (!row) throw new CapabilityError('POLICY_DENIED', 'Connector project unavailable');
    return row;
  }

  private async replace(projectId: string, provider: Provider, next?: Binding) {
    if (this.editing) throw new Error('CONNECTOR_EDIT_BUSY');
    this.editing = true;
    try {
      const rows = this.read().filter(b => b.projectId !== projectId || b.provider !== provider);
      if (next) rows.push(next);
      if (!await writeFileAtomicBestEffort(this.file, JSON.stringify(rows))) throw new Error('CONNECTOR_SAVE_FAILED');
      this.bindings = rows;
      this.pending.delete(`${projectId}:${provider}`);
    } finally { this.editing = false; }
  }

  async discover(projectId: string, provider: Provider, endpoint = '') {
    this.project(projectId);
    const key = `${projectId}:${provider}`;
    const binding: Binding = { projectId, provider, ...(provider === 'mcp' ? { endpoint } : {}), account: '', tools: [] };
    const draft = { ticket: randomUUID(), expires: Date.now() + 300_000, binding };
    this.pending.set(key, draft);
    const { account, tools } = await this.backend.discover(provider, endpoint);
    if (this.pending.get(key) !== draft) throw new Error('CONNECTOR_STALE');
    binding.account = account;
    binding.tools = tools;
    if (!validBinding(binding) || new Set(tools.map(t => t.name)).size !== tools.length) throw new Error('CONNECTOR_INVALID_CATALOGUE');
    return { ticket: draft.ticket, account, tools };
  }

  async save(projectId: string, provider: Provider, ticket: unknown, allowed: unknown) {
    this.project(projectId);
    const draft = this.pending.get(`${projectId}:${provider}`);
    if (!draft || draft.ticket !== ticket || draft.expires <= Date.now()) throw new Error('CONNECTOR_STALE');
    const tools = draft.binding.tools.filter(t => Array.isArray(allowed) && allowed.includes(t.name));
    if (!tools.length || !Array.isArray(allowed) || tools.length !== allowed.length) throw new Error('CONNECTOR_UNKNOWN_TOOL');
    await this.replace(projectId, provider, { ...draft.binding, tools });
  }

  async admin(request: unknown): Promise<unknown> {
    if (!object(request)) throw new Error('INVALID_ARGUMENT');
    if (request.op === 'projects') return this.projects();
    const { projectId } = this.project(request.projectId);
    if (request.op === 'status') return this.read().filter(b => b.projectId === projectId);
    const provider = providerOf(request.provider);
    if (request.op === 'discover') return this.discover(projectId, provider, typeof request.endpoint === 'string' ? request.endpoint : '');
    if (request.op === 'save') return this.save(projectId, provider, request.ticket, request.allowed);
    if (request.op === 'disconnect') return this.replace(projectId, provider);
    throw new Error('INVALID_ARGUMENT');
  }

  list(projectId: string) {
    this.project(projectId);
    return this.read().filter(b => b.projectId === projectId).flatMap(b => b.tools.map(t => ({
      provider: b.provider, ...t, write: t.write || b.provider === 'mcp',
    })));
  }

  async call(projectId: string, params: Args, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const project = this.project(projectId);
    const provider = providerOf(params.provider);
    const args = params.args === undefined ? {} : params.args;
    if (Object.keys(params).some(k => !['provider', 'tool', 'args'].includes(k)) || !object(args) || typeof params.tool !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', 'Use provider, tool and args only');
    }
    const binding = this.read().find(b => b.projectId === projectId && b.provider === provider);
    const tool = binding?.tools.find(t => t.name === params.tool);
    if (!binding || !tool) throw new CapabilityError('POLICY_DENIED', 'CONNECTOR_DENIED: tool not granted for this project');
    // Local servers control their own annotations. They cannot waive owner approval.
    if ((provider === 'mcp' || tool.write) && !await this.backend.approve(project, binding, tool.name, args)) {
      throw new CapabilityError('POLICY_DENIED', 'CONNECTOR_DENIED: owner did not approve');
    }
    const checkGrant = () => {
      signal?.throwIfAborted();
      this.project(projectId);
      if (this.editing || !this.read().includes(binding)) throw new CapabilityError('POLICY_DENIED', 'CONNECTOR_REVOKED');
    };
    checkGrant();
    const result = await this.backend.call(binding, tool.name, args, checkGrant, signal);
    checkGrant();
    return result;
  }
}
