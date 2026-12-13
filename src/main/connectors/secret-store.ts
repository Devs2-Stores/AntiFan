import { lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { writeFileAtomicBestEffort } from '../bridge/atomic-temp-cleanup';

/**
 * Minimal Electron safeStorage-compatible interface so connector secret storage
 * stays Electron-free and unit-testable under plain Node while using Electron's
 * DPAPI-backed safeStorage in the app process.
 */
export interface ConnectorSafeStorage {
  isAsyncEncryptionAvailable?(): Promise<boolean>;
  encryptStringAsync?(plainText: string): Promise<Buffer>;
  decryptStringAsync?(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt?: boolean }>;
  isEncryptionAvailable?(): boolean;
  encryptString?(plainText: string): Buffer;
  decryptString?(encrypted: Buffer): string;
}

export class ConnectorSecretError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

interface EncryptedEnvelope {
  version: 1;
  key: string;
  updatedAt: number;
  ciphertext: string;
}

const SLOT_KEY_RE = /^[a-z0-9][a-z0-9_.:-]{0,95}$/;

export function isValidSecretSlotKey(key: string): boolean {
  return typeof key === 'string' && SLOT_KEY_RE.test(key) && !key.includes('..');
}

function fileNameForKey(key: string): string {
  if (!isValidSecretSlotKey(key)) throw new ConnectorSecretError('CONNECTOR_SECRET_KEY_INVALID');
  return `${key.replace(/[:.]/g, '__')}.enc.json`;
}

function assertNotSymlink(targetPath: string): void {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) throw new ConnectorSecretError('CONNECTOR_STORAGE_UNAVAILABLE');
  } catch (err) {
    if (err instanceof ConnectorSecretError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new ConnectorSecretError('CONNECTOR_STORAGE_UNAVAILABLE');
    }
  }
}

/**
 * Encrypted per-slot secret store backed by Electron safeStorage (DPAPI on Windows).
 *
 * Security invariants:
 * - Fail closed whenever safeStorage is absent or unavailable: never writes plaintext.
 * - Per-slot file separation under `<configDir>/connector-secrets/`.
 * - Atomic writes with no symlink traversal.
 * - Per-slot serialized mutex + monotonic generation counter so a disconnect/close
 *   races cleanly against an in-flight token refresh and never resurrects purged grants.
 */
export class ConnectorSecretStore {
  private readonly dir: string;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly generations = new Map<string, number>();
  private closed = false;

  constructor(configDir: string, private readonly safeStorage?: ConnectorSafeStorage) {
    this.dir = resolve(configDir, 'connector-secrets');
  }

  async isAvailable(): Promise<boolean> {
    if (this.closed || !this.safeStorage) return false;
    try {
      if (typeof this.safeStorage.isAsyncEncryptionAvailable === 'function') {
        return await this.safeStorage.isAsyncEncryptionAvailable();
      }
      if (typeof this.safeStorage.isEncryptionAvailable === 'function') {
        return this.safeStorage.isEncryptionAvailable();
      }
      return false;
    } catch {
      return false;
    }
  }

  private async encrypt(plainText: string): Promise<string> {
    if (!await this.isAvailable() || !this.safeStorage) {
      throw new ConnectorSecretError('CONNECTOR_STORAGE_UNAVAILABLE');
    }
    try {
      const buf = typeof this.safeStorage.encryptStringAsync === 'function'
        ? await this.safeStorage.encryptStringAsync(plainText)
        : this.safeStorage.encryptString!(plainText);
      if (!Buffer.isBuffer(buf) || buf.length === 0) {
        throw new ConnectorSecretError('CONNECTOR_STORAGE_UNAVAILABLE');
      }
      return buf.toString('base64');
    } catch (err) {
      if (err instanceof ConnectorSecretError) throw err;
      throw new ConnectorSecretError('CONNECTOR_STORAGE_UNAVAILABLE');
    }
  }

  private async decrypt(base64: string): Promise<{ plainText: string; shouldReEncrypt: boolean }> {
    if (!await this.isAvailable() || !this.safeStorage) {
      throw new ConnectorSecretError('CONNECTOR_STORAGE_UNAVAILABLE');
    }
    try {
      const buf = Buffer.from(base64, 'base64');
      if (!buf.length) throw new ConnectorSecretError('CONNECTOR_SECRET_CORRUPT');
      if (typeof this.safeStorage.decryptStringAsync === 'function') {
        const res = await this.safeStorage.decryptStringAsync(buf);
        return { plainText: res.result, shouldReEncrypt: Boolean(res.shouldReEncrypt) };
      }
      return { plainText: this.safeStorage.decryptString!(buf), shouldReEncrypt: false };
    } catch (err) {
      if (err instanceof ConnectorSecretError) throw err;
      throw new ConnectorSecretError('CONNECTOR_SECRET_CORRUPT');
    }
  }

  private filePath(slotKey: string): string {
    const file = resolve(this.dir, fileNameForKey(slotKey));
    const rel = relative(this.dir, file);
    if (!rel || rel.startsWith('..') || rel.includes('/') || rel.includes('\\')) {
      throw new ConnectorSecretError('CONNECTOR_SECRET_KEY_INVALID');
    }
    return file;
  }

  generation(slotKey: string): number {
    return this.generations.get(slotKey) ?? 0;
  }

  private bumpGeneration(slotKey: string): number {
    const next = this.generation(slotKey) + 1;
    this.generations.set(slotKey, next);
    return next;
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.closed = true;
    for (const key of this.generations.keys()) {
      this.generations.set(key, this.generation(key) + 1);
    }
  }

  /**
   * Serializes read-modify-write / refresh operations per slot so concurrent tool calls
   * cannot race on single-use rotating refresh tokens.
   */
  runSerialized<T>(slotKey: string, task: (gen: number) => Promise<T>): Promise<T> {
    if (!isValidSecretSlotKey(slotKey)) {
      return Promise.reject(new ConnectorSecretError('CONNECTOR_SECRET_KEY_INVALID'));
    }
    const previous = this.queues.get(slotKey) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
      if (this.closed) throw new ConnectorSecretError('CONNECTOR_STORE_CLOSED');
      return task(this.generation(slotKey));
    });
    const settled = run.catch(() => undefined).finally(() => {
      if (this.queues.get(slotKey) === settled) this.queues.delete(slotKey);
    });
    this.queues.set(slotKey, settled);
    return run;
  }

  async read<T>(slotKey: string): Promise<T | null> {
    if (this.closed) throw new ConnectorSecretError('CONNECTOR_STORE_CLOSED');
    const file = this.filePath(slotKey);
    assertNotSymlink(this.dir);
    assertNotSymlink(file);
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw new ConnectorSecretError('CONNECTOR_STORAGE_UNAVAILABLE');
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(raw);
    } catch {
      throw new ConnectorSecretError('CONNECTOR_SECRET_CORRUPT');
    }
    if (
      !envelope || typeof envelope !== 'object' || Array.isArray(envelope) ||
      (envelope as EncryptedEnvelope).version !== 1 ||
      (envelope as EncryptedEnvelope).key !== slotKey ||
      typeof (envelope as EncryptedEnvelope).ciphertext !== 'string'
    ) {
      throw new ConnectorSecretError('CONNECTOR_SECRET_CORRUPT');
    }
    const gen = this.generation(slotKey);
    const { plainText, shouldReEncrypt } = await this.decrypt((envelope as EncryptedEnvelope).ciphertext);
    let parsed: T;
    try {
      parsed = JSON.parse(plainText) as T;
    } catch {
      throw new ConnectorSecretError('CONNECTOR_SECRET_CORRUPT');
    }
    if (shouldReEncrypt && !this.closed && this.generation(slotKey) === gen) {
      try {
        await this.write(slotKey, parsed, gen);
      } catch {
        // Best-effort re-encryption; returning decrypted value remains safe.
      }
    }
    return parsed;
  }

  async write<T>(slotKey: string, value: T, expectedGeneration?: number): Promise<void> {
    if (this.closed) throw new ConnectorSecretError('CONNECTOR_STORE_CLOSED');
    if (expectedGeneration !== undefined && this.generation(slotKey) !== expectedGeneration) {
      throw new ConnectorSecretError('CONNECTOR_REVOKED');
    }
    const file = this.filePath(slotKey);
    assertNotSymlink(this.dir);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    assertNotSymlink(this.dir);
    assertNotSymlink(file);

    const serialized = JSON.stringify(value);
    const ciphertext = await this.encrypt(serialized);
    if (this.closed) throw new ConnectorSecretError('CONNECTOR_STORE_CLOSED');
    if (expectedGeneration !== undefined && this.generation(slotKey) !== expectedGeneration) {
      throw new ConnectorSecretError('CONNECTOR_REVOKED');
    }
    const envelope: EncryptedEnvelope = {
      version: 1,
      key: slotKey,
      updatedAt: Date.now(),
      ciphertext,
    };
    const ok = await writeFileAtomicBestEffort(file, JSON.stringify(envelope));
    if (!ok) throw new ConnectorSecretError('CONNECTOR_SAVE_FAILED');
  }

  /**
   * Immediately invalidates the slot's generation so any in-flight refresh refuses to
   * persist, then purges the encrypted file from disk.
   */
  async delete(slotKey: string): Promise<void> {
    if (!isValidSecretSlotKey(slotKey)) throw new ConnectorSecretError('CONNECTOR_SECRET_KEY_INVALID');
    this.bumpGeneration(slotKey);
    const previous = this.queues.get(slotKey) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => {
      const file = this.filePath(slotKey);
      assertNotSymlink(this.dir);
      assertNotSymlink(file);
      try {
        unlinkSync(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw new ConnectorSecretError('CONNECTOR_DELETE_FAILED');
        }
      }
    });
    const settled = run.catch(() => undefined).finally(() => {
      if (this.queues.get(slotKey) === settled) this.queues.delete(slotKey);
    });
    this.queues.set(slotKey, settled);
    await run;
  }

  /** Helper for tests/diagnostics: returns the per-slot file path without reading secrets. */
  pathFor(slotKey: string): string {
    return join(this.dir, fileNameForKey(slotKey));
  }
}
