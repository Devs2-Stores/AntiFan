/**
 * Local Automation Runner — JSON definitions store & JSONL run history store.
 * Persists under `<AntiFan data root>/automations/`:
 *   - `automations.json`: atomic JSON file of automation definitions
 *   - `runs.jsonl`: append-only JSON Lines log of execution records
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { StorageLocations } from '../config/storage-locations';
import { parseSchedule } from './schedule';
import {
  AUTOMATION_ID_RE,
  AUTOMATION_STORE_SCHEMA_VERSION,
  DEFAULT_AUTOMATION_TIMEOUT_SEC,
  type AutomationDefinition,
  type AutomationRunRecord,
  type AutomationRunStatus,
  type AutomationStoreFile,
  type CreateAutomationInput,
  type UpdateAutomationInput,
} from './types';

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 320];

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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

function writeJsonAtomic(filePath: string, value: unknown): void {
  const target = path.resolve(filePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const payload = `${JSON.stringify(value, null, 2)}\n`;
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

export interface ListRunsOptions {
  automationId?: string;
  status?: AutomationRunStatus;
  limit?: number;
}

export class AutomationStore {
  private readonly baseDir: string;
  private readonly definitionsPath: string;
  private readonly historyPath: string;

  constructor(customDataRoot?: string) {
    const dataRoot = StorageLocations.getDataRoot(customDataRoot);
    this.baseDir = path.join(dataRoot, 'automations');
    this.definitionsPath = path.join(this.baseDir, 'automations.json');
    this.historyPath = path.join(this.baseDir, 'runs.jsonl');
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

  private readStoreFile(): AutomationStoreFile {
    if (!fs.existsSync(this.definitionsPath)) {
      return { schemaVersion: AUTOMATION_STORE_SCHEMA_VERSION, automations: [] };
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
    return {
      schemaVersion: AUTOMATION_STORE_SCHEMA_VERSION,
      automations: (parsed as AutomationStoreFile).automations,
    };
  }

  private writeStoreFile(store: AutomationStoreFile): void {
    writeJsonAtomic(this.definitionsPath, store);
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

    const command = (input.command ?? '').trim();
    if (!command) throw new Error('Automation command is required');

    const schedule = (input.schedule ?? '').trim();
    parseSchedule(schedule); // throws with clear error if invalid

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
    const enabled = input.enabled ?? true;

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
      command,
      ...(cwd ? { cwd } : {}),
      ...(precheck ? { precheck } : {}),
      ...(precheckTimeout !== undefined ? { precheckTimeout } : {}),
      timeout,
      enabled,
      createdAt: isoNow,
      updatedAt: isoNow,
    };

    store.automations.push(record);
    this.writeStoreFile(store);
    return record;
  }

  public update(id: string, patch: UpdateAutomationInput, now: Date = new Date()): AutomationDefinition {
    const store = this.readStoreFile();
    const idx = store.automations.findIndex((item) => item.id === id.trim());
    if (idx === -1) {
      throw new Error(`Automation "${id}" not found`);
    }

    const current = store.automations[idx] as AutomationDefinition;
    const next: AutomationDefinition = { ...current };

    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (!trimmed) throw new Error('Automation name cannot be empty');
      next.name = trimmed;
    }

    if (patch.schedule !== undefined) {
      const trimmed = patch.schedule.trim();
      parseSchedule(trimmed);
      next.schedule = trimmed;
    }

    if (patch.command !== undefined) {
      const trimmed = patch.command.trim();
      if (!trimmed) throw new Error('Automation command cannot be empty');
      next.command = trimmed;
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

    if (patch.enabled !== undefined) {
      next.enabled = Boolean(patch.enabled);
    }

    next.updatedAt = now.toISOString();
    store.automations[idx] = next;
    this.writeStoreFile(store);
    return next;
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

  public appendRun(record: AutomationRunRecord): void {
    fs.mkdirSync(this.baseDir, { recursive: true });
    fs.appendFileSync(this.historyPath, `${JSON.stringify(record)}\n`, 'utf8');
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
