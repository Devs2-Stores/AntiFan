/**
 * Local Automation Runner — JSON definitions store & bounded JSONL run history store.
 * Persists under `<AntiFan data root>/automations/`:
 *   - `automations.json`: atomic JSON file of automation definitions (mtime-cached in memory)
 *   - `runs.jsonl`: bounded ring-buffer JSON Lines log of execution records (atomic compaction)
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { StorageLocations } from '../config/storage-locations';
import {
  isOnceSchedule,
  parseTimestampInput,
  resolveScheduleForStorage,
  validateOneShotNotAfter,
  validateTimezone,
} from './schedule';
import {
  AUTOMATION_ID_RE,
  AUTOMATION_STORE_SCHEMA_VERSION,
  DEFAULT_AGY_AUTOMATION_MODEL,
  DEFAULT_AUTOMATION_TIMEOUT_SEC,
  DEFAULT_MAX_RUN_HISTORY_BYTES,
  DEFAULT_MAX_RUN_HISTORY_ENTRIES,
  VALID_ACTION_KINDS,
  VALID_AGENT_TURN_CLIS,
  type AgentTurnConfig,
  type AutomationActionKind,
  type AutomationDefinition,
  type AutomationRetryPolicy,
  type AutomationRunRecord,
  type AutomationRunStatus,
  type AutomationStoreFile,
  type CreateAutomationInput,
  type TerminalPromptTarget,
  type UpdateAutomationInput,
} from './types';

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 320];
const MAX_RETRY_MINUTES = 7 * 24 * 60;
const MAX_RETRY_ATTEMPTS = 50;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function renameWithRetry(tmpPath: string, targetPath: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (code && RENAME_RETRY_CODES.has(code) && delay !== undefined) {
        sleepSync(delay);
        continue;
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup of temp file
      }
      throw err;
    }
  }
}

async function renameWithRetryAsync(tmpPath: string, targetPath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.promises.rename(tmpPath, targetPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (code && RENAME_RETRY_CODES.has(code) && delay !== undefined) {
        await sleepAsync(delay);
        continue;
      }
      try {
        await fs.promises.unlink(tmpPath);
      } catch {
        // Best-effort cleanup of temp file
      }
      throw err;
    }
  }
}

function writeTextAtomic(filePath: string, payload: string): void {
  const target = path.resolve(filePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`,
  );
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  renameWithRetry(tmp, target);
}

async function writeTextAtomicAsync(filePath: string, payload: string): Promise<void> {
  const target = path.resolve(filePath);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`,
  );
  const handle = await fs.promises.open(tmp, 'w');
  try {
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await renameWithRetryAsync(tmp, target);
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function slugifyAutomationId(name: string): string {
  const ascii = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 56);
  return ascii || `auto-${crypto.randomUUID().slice(0, 8)}`;
}

function assertPositiveSeconds(value: number, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${fieldName} must be a positive number of seconds`);
  }
  return value;
}

function validateId(id: string): string {
  const trimmed = id.trim();
  if (!AUTOMATION_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid automation id "${id}": must start with alphanumeric and contain only [a-zA-Z0-9._-] (max 64 chars)`,
    );
  }
  return trimmed;
}

export function normalizeActionKind(raw: unknown): AutomationActionKind {
  if (raw === undefined || raw === null || raw === '') return 'shell';
  if (typeof raw !== 'string' || !VALID_ACTION_KINDS.has(raw as AutomationActionKind)) {
    throw new Error(`Invalid actionKind "${String(raw)}": expected shell | terminal-prompt | agent-turn`);
  }
  return raw as AutomationActionKind;
}

export function normalizeTerminalTarget(raw: unknown): TerminalPromptTarget | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('terminalTarget must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const result: TerminalPromptTarget = {};
  if (obj.sessionId !== undefined && obj.sessionId !== null && obj.sessionId !== '') {
    if (typeof obj.sessionId !== 'string') throw new Error('terminalTarget.sessionId must be a string');
    const trimmed = obj.sessionId.trim();
    if (trimmed) result.sessionId = trimmed;
  }
  if (obj.projectId !== undefined && obj.projectId !== null && obj.projectId !== '') {
    if (typeof obj.projectId !== 'string') throw new Error('terminalTarget.projectId must be a string');
    const trimmed = obj.projectId.trim();
    if (trimmed) result.projectId = trimmed;
  }
  if (obj.labelMatch !== undefined && obj.labelMatch !== null && obj.labelMatch !== '') {
    if (typeof obj.labelMatch !== 'string') throw new Error('terminalTarget.labelMatch must be a string');
    const trimmed = obj.labelMatch.trim();
    if (trimmed) result.labelMatch = trimmed;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export interface NormalizeAgentTurnOptions {
  /** Existing persisted agentTurn config when performing an update (allows safe normalization of unchanged stale AGY model during non-model edits). */
  existing?: AgentTurnConfig;
}

function extraArgsContainsModelOverride(extraArgs: readonly string[]): boolean {
  for (const raw of extraArgs) {
    const trimmed = raw.trim();
    if (
      trimmed === '--model' ||
      trimmed === '-m' ||
      trimmed.startsWith('--model=') ||
      trimmed.startsWith('-m=')
    ) {
      return true;
    }
  }
  return false;
}

export function normalizeAgentTurnConfig(
  raw: unknown,
  options: NormalizeAgentTurnOptions = {},
): AgentTurnConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('agentTurn configuration object is required for actionKind "agent-turn"');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.cli !== 'string' || !VALID_AGENT_TURN_CLIS.has(obj.cli as AgentTurnConfig['cli'])) {
    throw new Error('agentTurn.cli must be one of omp | agy | claude | codex');
  }
  const config: AgentTurnConfig = { cli: obj.cli as AgentTurnConfig['cli'] };

  if (obj.extraArgs !== undefined && obj.extraArgs !== null) {
    if (!Array.isArray(obj.extraArgs) || obj.extraArgs.some((a) => typeof a !== 'string')) {
      throw new Error('agentTurn.extraArgs must be an array of strings');
    }
    const cleaned = obj.extraArgs.map((a) => a.trim()).filter(Boolean);
    if (config.cli === 'agy' && extraArgsContainsModelOverride(cleaned)) {
      throw new Error(
        `agentTurn.extraArgs must not specify --model/-m for AGY automations (model is fixed to "${DEFAULT_AGY_AUTOMATION_MODEL}")`,
      );
    }
    if (cleaned.length > 0) config.extraArgs = cleaned;
  }

  if (obj.model !== undefined && obj.model !== null && obj.model !== '') {
    if (typeof obj.model !== 'string') throw new Error('agentTurn.model must be a string');
    if (obj.model.includes('\0')) throw new Error('agentTurn.model must not contain null bytes');
    const trimmed = obj.model.trim();
    if (trimmed) {
      if (/\s/.test(trimmed) || trimmed.startsWith('-')) {
        throw new Error(`Invalid agentTurn.model "${trimmed}": must be a plain model id without whitespace or flags`);
      }
      if (config.cli === 'agy') {
        if (trimmed === DEFAULT_AGY_AUTOMATION_MODEL) {
          config.model = DEFAULT_AGY_AUTOMATION_MODEL;
        } else if (options.existing?.cli === 'agy' && options.existing.model === trimmed) {
          // Editing non-model fields on a legacy AGY record where caller echoed back the unchanged
          // stale model (e.g. standalone UI edit form): normalize safely to exact gemini-4-neon-high.
          config.model = DEFAULT_AGY_AUTOMATION_MODEL;
        } else {
          throw new Error(
            `Invalid AGY model "${trimmed}": AGY automations must use exact model "${DEFAULT_AGY_AUTOMATION_MODEL}"`,
          );
        }
      } else {
        config.model = trimmed;
      }
    }
  }
  if (config.cli === 'agy' && !config.model) {
    config.model = DEFAULT_AGY_AUTOMATION_MODEL;
  }
  return config;
}

export function normalizeRetryPolicy(raw: unknown): AutomationRetryPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('retryPolicy must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.maxRetries !== 'number' ||
    !Number.isInteger(obj.maxRetries) ||
    obj.maxRetries < 0 ||
    obj.maxRetries > MAX_RETRY_ATTEMPTS
  ) {
    throw new Error(`retryPolicy.maxRetries must be an integer between 0 and ${MAX_RETRY_ATTEMPTS}`);
  }
  const policy: AutomationRetryPolicy = { maxRetries: obj.maxRetries };

  if (obj.delayMinutes !== undefined && obj.delayMinutes !== null) {
    if (
      typeof obj.delayMinutes !== 'number' ||
      !Number.isFinite(obj.delayMinutes) ||
      obj.delayMinutes <= 0 ||
      obj.delayMinutes > MAX_RETRY_MINUTES
    ) {
      throw new Error(`retryPolicy.delayMinutes must be a positive number <= ${MAX_RETRY_MINUTES}`);
    }
    policy.delayMinutes = obj.delayMinutes;
  }

  if (obj.backoffMinutes !== undefined && obj.backoffMinutes !== null) {
    if (!Array.isArray(obj.backoffMinutes) || obj.backoffMinutes.length > 20) {
      throw new Error('retryPolicy.backoffMinutes must be an array of up to 20 positive numbers');
    }
    const cleaned: number[] = [];
    for (const val of obj.backoffMinutes) {
      if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0 || val > MAX_RETRY_MINUTES) {
        throw new Error(`retryPolicy.backoffMinutes entries must be positive numbers <= ${MAX_RETRY_MINUTES}`);
      }
      cleaned.push(val);
    }
    if (cleaned.length > 0) policy.backoffMinutes = cleaned;
  }

  if (obj.retryOnPatterns !== undefined && obj.retryOnPatterns !== null) {
    if (!Array.isArray(obj.retryOnPatterns) || obj.retryOnPatterns.length > 30) {
      throw new Error('retryPolicy.retryOnPatterns must be an array of up to 30 non-empty strings');
    }
    const cleaned: string[] = [];
    for (const pat of obj.retryOnPatterns) {
      if (typeof pat !== 'string' || !pat.trim()) {
        throw new Error('retryPolicy.retryOnPatterns entries must be non-empty strings');
      }
      cleaned.push(pat.trim());
    }
    if (cleaned.length > 0) policy.retryOnPatterns = cleaned;
  }

  if (obj.deadlineIso !== undefined && obj.deadlineIso !== null && obj.deadlineIso !== '') {
    if (typeof obj.deadlineIso !== 'string') {
      throw new Error('retryPolicy.deadlineIso must be a valid timestamp string');
    }
    policy.deadlineIso = parseTimestampInput(obj.deadlineIso, 'retryPolicy.deadlineIso').toISOString();
  }

  return policy;
}

function cloneDefinition(def: AutomationDefinition): AutomationDefinition {
  return {
    ...def,
    ...(def.terminalTarget ? { terminalTarget: { ...def.terminalTarget } } : {}),
    ...(def.agentTurn
      ? {
          agentTurn: {
            ...def.agentTurn,
            ...(def.agentTurn.extraArgs ? { extraArgs: [...def.agentTurn.extraArgs] } : {}),
          },
        }
      : {}),
    ...(def.retryPolicy
      ? {
          retryPolicy: {
            ...def.retryPolicy,
            ...(def.retryPolicy.backoffMinutes ? { backoffMinutes: [...def.retryPolicy.backoffMinutes] } : {}),
            ...(def.retryPolicy.retryOnPatterns ? { retryOnPatterns: [...def.retryPolicy.retryOnPatterns] } : {}),
          },
        }
      : {}),
  };
}

export interface ListRunsOptions {
  automationId?: string;
  status?: AutomationRunStatus;
  limit?: number;
}

export interface AutomationStoreOptions {
  /** Max records kept in runs.jsonl ring-buffer (default: 500). */
  maxRunHistoryEntries?: number;
  /** Max byte budget for runs.jsonl before compaction (default: 2 MB). */
  maxRunHistoryBytes?: number;
}

export interface CompactHistoryResult {
  kept: number;
  dropped: number;
}

interface DefinitionsCacheEntry {
  mtimeMs: number;
  size: number;
  automations: AutomationDefinition[];
}

export class AutomationStore {
  private readonly baseDir: string;
  private readonly definitionsPath: string;
  private readonly historyPath: string;
  private readonly maxRunHistoryEntries: number;
  private readonly maxRunHistoryBytes: number;
  private definitionsCache: DefinitionsCacheEntry | null = null;
  private appendsSinceCompact = 0;

  constructor(customDataRoot?: string, options: AutomationStoreOptions = {}) {
    const dataRoot = StorageLocations.getDataRoot(customDataRoot);
    this.baseDir = path.join(dataRoot, 'automations');
    this.definitionsPath = path.join(this.baseDir, 'automations.json');
    this.historyPath = path.join(this.baseDir, 'runs.jsonl');
    this.maxRunHistoryEntries = Math.max(
      1,
      Math.floor(options.maxRunHistoryEntries ?? DEFAULT_MAX_RUN_HISTORY_ENTRIES),
    );
    this.maxRunHistoryBytes = Math.max(
      1024,
      Math.floor(options.maxRunHistoryBytes ?? DEFAULT_MAX_RUN_HISTORY_BYTES),
    );
  }

  public getDir(): string {
    return this.baseDir;
  }

  public getDefinitionsPath(): string {
    return this.definitionsPath;
  }

  public getHistoryPath(): string {
    return this.historyPath;
  }

  public invalidateCache(): void {
    this.definitionsCache = null;
  }

  private readStoreFile(): AutomationStoreFile {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.definitionsPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        this.definitionsCache = null;
        return { schemaVersion: AUTOMATION_STORE_SCHEMA_VERSION, automations: [] };
      }
      throw err;
    }

    if (
      this.definitionsCache &&
      this.definitionsCache.mtimeMs === stat.mtimeMs &&
      this.definitionsCache.size === stat.size
    ) {
      return {
        schemaVersion: AUTOMATION_STORE_SCHEMA_VERSION,
        automations: this.definitionsCache.automations.map(cloneDefinition),
      };
    }

    const raw = fs.readFileSync(this.definitionsPath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `Failed to parse automations store at ${this.definitionsPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as AutomationStoreFile).automations)) {
      throw new Error(`Invalid automations store shape at ${this.definitionsPath}`);
    }
    const automations = (parsed as AutomationStoreFile).automations;
    this.definitionsCache = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      automations: automations.map(cloneDefinition),
    };
    return {
      schemaVersion: AUTOMATION_STORE_SCHEMA_VERSION,
      automations: automations.map(cloneDefinition),
    };
  }

  private writeStoreFile(store: AutomationStoreFile): void {
    writeJsonAtomic(this.definitionsPath, store);
    try {
      const stat = fs.statSync(this.definitionsPath);
      this.definitionsCache = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        automations: store.automations.map(cloneDefinition),
      };
    } catch {
      this.definitionsCache = null;
    }
  }

  public list(): AutomationDefinition[] {
    return this.readStoreFile().automations;
  }

  public get(id: string): AutomationDefinition | null {
    const trimmed = id.trim();
    return this.list().find((item) => item.id === trimmed) ?? null;
  }

  public create(input: CreateAutomationInput, now: Date = new Date()): AutomationDefinition {
    const name = (input.name ?? '').trim();
    if (!name) throw new Error('Automation name is required');

    const actionKind = normalizeActionKind(input.actionKind);
    const command = (input.command ?? '').trim();
    const prompt = input.prompt?.trim() ? input.prompt.trim() : undefined;

    if (actionKind === 'shell' && !command) {
      throw new Error('Automation command is required');
    }
    if ((actionKind === 'terminal-prompt' || actionKind === 'agent-turn') && !prompt) {
      throw new Error(`Automation prompt is required for actionKind "${actionKind}"`);
    }

    const terminalTarget = normalizeTerminalTarget(input.terminalTarget);
    const agentTurn =
      actionKind === 'agent-turn'
        ? normalizeAgentTurnConfig(input.agentTurn)
        : input.agentTurn !== undefined
          ? normalizeAgentTurnConfig(input.agentTurn)
          : undefined;

    const rawSchedule = (input.schedule ?? '').trim();
    const schedule = resolveScheduleForStorage(rawSchedule, now);
    const timezone = input.timezone?.trim() ? validateTimezone(input.timezone) : undefined;

    const timeout =
      input.timeout === undefined
        ? DEFAULT_AUTOMATION_TIMEOUT_SEC
        : assertPositiveSeconds(input.timeout, 'timeout');

    const precheck = input.precheck?.trim() ? input.precheck.trim() : undefined;
    const precheckTimeout =
      input.precheckTimeout === undefined
        ? undefined
        : assertPositiveSeconds(input.precheckTimeout, 'precheckTimeout');
    const cwd = input.cwd?.trim() ? input.cwd.trim() : undefined;
    const notAfter = input.notAfter?.trim()
      ? parseTimestampInput(input.notAfter, 'notAfter').toISOString()
      : undefined;
    const autoDisableOnSuccess =
      input.autoDisableOnSuccess !== undefined
        ? Boolean(input.autoDisableOnSuccess)
        : isOnceSchedule(schedule)
          ? true
          : undefined;
    const retryPolicy = input.retryPolicy !== undefined ? normalizeRetryPolicy(input.retryPolicy) : undefined;
    const enabled = input.enabled ?? true;

    validateOneShotNotAfter(schedule, notAfter, now, {
      enabled,
      requireFutureIfEnabled: true,
      allowLegacyEqual: false,
    });

    const store = this.readStoreFile();
    const existingIds = new Set(store.automations.map((a) => a.id));

    let id: string;
    if (input.id !== undefined && input.id.trim() !== '') {
      id = validateId(input.id);
      if (existingIds.has(id)) {
        throw new Error(`Automation with id "${id}" already exists`);
      }
    } else {
      const baseSlug = slugifyAutomationId(name);
      id = baseSlug;
      let suffix = 2;
      while (existingIds.has(id)) {
        id = `${baseSlug.slice(0, 58)}-${suffix}`;
        suffix += 1;
      }
    }

    const isoNow = now.toISOString();
    const record: AutomationDefinition = {
      id,
      name,
      schedule,
      ...(timezone ? { timezone } : {}),
      ...(input.actionKind !== undefined ? { actionKind } : {}),
      command,
      ...(prompt ? { prompt } : {}),
      ...(terminalTarget ? { terminalTarget } : {}),
      ...(agentTurn ? { agentTurn } : {}),
      ...(cwd ? { cwd } : {}),
      ...(precheck ? { precheck } : {}),
      ...(precheckTimeout !== undefined ? { precheckTimeout } : {}),
      timeout,
      ...(notAfter ? { notAfter } : {}),
      ...(autoDisableOnSuccess !== undefined ? { autoDisableOnSuccess } : {}),
      ...(retryPolicy ? { retryPolicy } : {}),
      enabled,
      ...(enabled ? { enabledAt: isoNow } : {}),
      createdAt: isoNow,
      updatedAt: isoNow,
    };

    store.automations.push(record);
    this.writeStoreFile(store);
    return cloneDefinition(record);
  }

  public update(id: string, patch: UpdateAutomationInput, now: Date = new Date()): AutomationDefinition {
    const store = this.readStoreFile();
    const idx = store.automations.findIndex((item) => item.id === id.trim());
    if (idx === -1) {
      throw new Error(`Automation "${id}" not found`);
    }

    const current = store.automations[idx] as AutomationDefinition;
    const next: AutomationDefinition = cloneDefinition(current);

    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (!trimmed) throw new Error('Automation name cannot be empty');
      next.name = trimmed;
    }

    if (patch.schedule !== undefined) {
      const resolved = resolveScheduleForStorage(patch.schedule, now);
      next.schedule = resolved;
      if (isOnceSchedule(resolved) && next.autoDisableOnSuccess === undefined && patch.autoDisableOnSuccess === undefined) {
        next.autoDisableOnSuccess = true;
      }
    }

    if (patch.timezone === null) {
      delete next.timezone;
    } else if (patch.timezone !== undefined) {
      const trimmed = patch.timezone.trim();
      if (trimmed) next.timezone = validateTimezone(trimmed);
      else delete next.timezone;
    }

    if (patch.actionKind !== undefined) {
      next.actionKind = normalizeActionKind(patch.actionKind);
    }

    if (patch.command !== undefined) {
      const trimmed = patch.command.trim();
      const effectiveKind = next.actionKind ?? 'shell';
      if (effectiveKind === 'shell' && !trimmed) {
        throw new Error('Automation command cannot be empty');
      }
      next.command = trimmed;
    }

    if (patch.prompt === null) {
      delete next.prompt;
    } else if (patch.prompt !== undefined) {
      const trimmed = patch.prompt.trim();
      if (trimmed) next.prompt = trimmed;
      else delete next.prompt;
    }

    if (patch.terminalTarget === null) {
      delete next.terminalTarget;
    } else if (patch.terminalTarget !== undefined) {
      const normalized = normalizeTerminalTarget(patch.terminalTarget);
      if (normalized) next.terminalTarget = normalized;
      else delete next.terminalTarget;
    }

    if (patch.agentTurn === null) {
      delete next.agentTurn;
    } else if (patch.agentTurn !== undefined) {
      next.agentTurn = normalizeAgentTurnConfig(patch.agentTurn, { existing: current.agentTurn });
    }

    // Cross-field validation after applying actionKind / command / prompt / agentTurn patches
    const finalKind = next.actionKind ?? 'shell';
    if (finalKind === 'shell' && !next.command.trim()) {
      throw new Error('Automation command cannot be empty for actionKind "shell"');
    }
    if ((finalKind === 'terminal-prompt' || finalKind === 'agent-turn') && !next.prompt?.trim()) {
      throw new Error(`Automation prompt is required for actionKind "${finalKind}"`);
    }
    if (finalKind === 'agent-turn' && !next.agentTurn) {
      throw new Error('agentTurn configuration is required for actionKind "agent-turn"');
    }

    if (patch.cwd === null) {
      delete next.cwd;
    } else if (patch.cwd !== undefined) {
      const trimmed = patch.cwd.trim();
      if (trimmed) next.cwd = trimmed;
      else delete next.cwd;
    }

    if (patch.precheck === null) {
      delete next.precheck;
    } else if (patch.precheck !== undefined) {
      const trimmed = patch.precheck.trim();
      if (trimmed) next.precheck = trimmed;
      else delete next.precheck;
    }

    if (patch.precheckTimeout === null) {
      delete next.precheckTimeout;
    } else if (patch.precheckTimeout !== undefined) {
      next.precheckTimeout = assertPositiveSeconds(patch.precheckTimeout, 'precheckTimeout');
    }

    if (patch.timeout !== undefined) {
      next.timeout = assertPositiveSeconds(patch.timeout, 'timeout');
    }

    if (patch.notAfter === null) {
      delete next.notAfter;
    } else if (patch.notAfter !== undefined) {
      const trimmed = patch.notAfter.trim();
      if (trimmed) next.notAfter = parseTimestampInput(trimmed, 'notAfter').toISOString();
      else delete next.notAfter;
    }

    if (patch.autoDisableOnSuccess === null) {
      delete next.autoDisableOnSuccess;
    } else if (patch.autoDisableOnSuccess !== undefined) {
      next.autoDisableOnSuccess = Boolean(patch.autoDisableOnSuccess);
    }

    if (patch.retryPolicy === null) {
      delete next.retryPolicy;
    } else if (patch.retryPolicy !== undefined) {
      next.retryPolicy = normalizeRetryPolicy(patch.retryPolicy);
    }

    if (patch.nextRetryAt === null) {
      delete next.nextRetryAt;
    } else if (patch.nextRetryAt !== undefined) {
      const trimmed = patch.nextRetryAt.trim();
      if (trimmed) next.nextRetryAt = parseTimestampInput(trimmed, 'nextRetryAt').toISOString();
      else delete next.nextRetryAt;
    }

    if (patch.retryCount === null) {
      delete next.retryCount;
    } else if (patch.retryCount !== undefined) {
      if (typeof patch.retryCount !== 'number' || !Number.isInteger(patch.retryCount) || patch.retryCount < 0) {
        throw new Error('retryCount must be a non-negative integer');
      }
      if (patch.retryCount === 0) delete next.retryCount;
      else next.retryCount = patch.retryCount;
    }

    if (patch.enabled !== undefined) {
      next.enabled = Boolean(patch.enabled);
    }

    const scheduleChanged = patch.schedule !== undefined;
    const notAfterChanged = patch.notAfter !== undefined;
    const enablingNow = patch.enabled === true && !current.enabled;
    if (scheduleChanged || notAfterChanged || enablingNow) {
      validateOneShotNotAfter(next.schedule, next.notAfter, now, {
        enabled: next.enabled,
        requireFutureIfEnabled: enablingNow || (next.enabled && (scheduleChanged || notAfterChanged)),
        allowLegacyEqual: !(scheduleChanged || notAfterChanged),
      });
    }

    const isoNow = now.toISOString();
    if (enablingNow || (next.enabled && (scheduleChanged || patch.timezone !== undefined))) {
      next.enabledAt = isoNow;
    } else if (patch.enabled === false) {
      delete next.enabledAt;
    }

    next.updatedAt = isoNow;
    store.automations[idx] = next;
    this.writeStoreFile(store);
    return cloneDefinition(next);
  }

  public remove(id: string): boolean {
    const store = this.readStoreFile();
    const before = store.automations.length;
    store.automations = store.automations.filter((item) => item.id !== id.trim());
    if (store.automations.length === before) {
      return false;
    }
    this.writeStoreFile(store);
    return true;
  }

  private maybeCompactRunHistory(): void {
    this.appendsSinceCompact += 1;
    const compactSlack =
      this.maxRunHistoryEntries <= 50 ? 1 : Math.max(10, Math.min(100, Math.floor(this.maxRunHistoryEntries * 0.2)));
    let sizeExceeded = false;
    try {
      const stat = fs.statSync(this.historyPath);
      sizeExceeded = stat.size > this.maxRunHistoryBytes;
    } catch {
      return;
    }
    if (sizeExceeded || this.appendsSinceCompact >= compactSlack) {
      this.appendsSinceCompact = 0;
      this.compactRunHistory();
    }
  }

  public appendRun(record: AutomationRunRecord): void {
    fs.mkdirSync(this.baseDir, { recursive: true });
    fs.appendFileSync(this.historyPath, `${JSON.stringify(record)}\n`, 'utf8');
    this.maybeCompactRunHistory();
  }

  /**
   * Non-blocking variant of `appendRun` for main-thread callers that prefer async I/O.
   */
  public async appendRunAsync(record: AutomationRunRecord): Promise<void> {
    await fs.promises.mkdir(this.baseDir, { recursive: true });
    await fs.promises.appendFile(this.historyPath, `${JSON.stringify(record)}\n`, 'utf8');
    this.appendsSinceCompact += 1;
    const compactSlack =
      this.maxRunHistoryEntries <= 50 ? 1 : Math.max(10, Math.min(100, Math.floor(this.maxRunHistoryEntries * 0.2)));
    let sizeExceeded = false;
    try {
      const stat = await fs.promises.stat(this.historyPath);
      sizeExceeded = stat.size > this.maxRunHistoryBytes;
    } catch {
      return;
    }
    if (sizeExceeded || this.appendsSinceCompact >= compactSlack) {
      this.appendsSinceCompact = 0;
      await this.compactRunHistoryAsync();
    }
  }

  private buildCompactedHistoryPayload(content: string): { payload: string; kept: number; dropped: number } | null {
    const rawLines = content.split(/\r?\n/);
    const validLines: string[] = [];
    for (const rawLine of rawLines) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as AutomationRunRecord;
        if (parsed && typeof parsed === 'object' && typeof parsed.automationId === 'string') {
          validLines.push(line);
        }
      } catch {
        // Drop corrupted trailing/partial lines during compaction
      }
    }

    const totalBytes = Buffer.byteLength(content, 'utf8');
    if (validLines.length <= this.maxRunHistoryEntries && totalBytes <= this.maxRunHistoryBytes) {
      return null;
    }

    const keptReversed: string[] = [];
    let bytes = 0;
    for (let i = validLines.length - 1; i >= 0 && keptReversed.length < this.maxRunHistoryEntries; i -= 1) {
      const line = validLines[i] as string;
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      if (keptReversed.length > 0 && bytes + lineBytes > this.maxRunHistoryBytes) {
        break;
      }
      keptReversed.push(line);
      bytes += lineBytes;
    }
    keptReversed.reverse();
    const payload = keptReversed.length > 0 ? `${keptReversed.join('\n')}\n` : '';
    return {
      payload,
      kept: keptReversed.length,
      dropped: Math.max(0, validLines.length - keptReversed.length),
    };
  }

  /**
   * Trims `runs.jsonl` atomically to stay within the configured ring-buffer limits
   * (`maxRunHistoryEntries` and `maxRunHistoryBytes`).
   */
  public compactRunHistory(): CompactHistoryResult {
    if (!fs.existsSync(this.historyPath)) {
      return { kept: 0, dropped: 0 };
    }
    const content = fs.readFileSync(this.historyPath, 'utf8');
    const result = this.buildCompactedHistoryPayload(content);
    if (!result) {
      const count = content.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
      return { kept: count, dropped: 0 };
    }
    writeTextAtomic(this.historyPath, result.payload);
    return { kept: result.kept, dropped: result.dropped };
  }

  /**
   * Non-blocking atomic compaction of `runs.jsonl` using `fs.promises`.
   */
  public async compactRunHistoryAsync(): Promise<CompactHistoryResult> {
    let content: string;
    try {
      content = await fs.promises.readFile(this.historyPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { kept: 0, dropped: 0 };
      }
      throw err;
    }
    const result = this.buildCompactedHistoryPayload(content);
    if (!result) {
      const count = content.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
      return { kept: count, dropped: 0 };
    }
    await writeTextAtomicAsync(this.historyPath, result.payload);
    return { kept: result.kept, dropped: result.dropped };
  }

  /**
   * Reads run history from JSONL, newest first.
   * Skips blank lines and any trailing corrupted line caused by an abrupt crash.
   */
  public listRuns(options: ListRunsOptions = {}): AutomationRunRecord[] {
    if (options.limit !== undefined && options.limit <= 0) {
      return [];
    }
    if (!fs.existsSync(this.historyPath)) {
      return [];
    }
    const content = fs.readFileSync(this.historyPath, 'utf8');
    const lines = content.split(/\r?\n/);
    const matches: AutomationRunRecord[] = [];
    const limit = options.limit;

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = (lines[i] ?? '').trim();
      if (!line) continue;
      let parsed: AutomationRunRecord;
      try {
        parsed = JSON.parse(line) as AutomationRunRecord;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || typeof parsed.automationId !== 'string') {
        continue;
      }
      if (options.automationId && parsed.automationId !== options.automationId) {
        continue;
      }
      if (options.status && parsed.status !== options.status) {
        continue;
      }
      matches.push(parsed);
      if (limit !== undefined && matches.length >= limit) {
        break;
      }
    }

    return matches;
  }

  public getLatestRunsByAutomation(): Map<string, AutomationRunRecord> {
    const map = new Map<string, AutomationRunRecord>();
    for (const run of this.listRuns()) {
      if (!map.has(run.automationId)) {
        map.set(run.automationId, run);
      }
    }
    return map;
  }
}
