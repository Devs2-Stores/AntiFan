/**
 * AntiFan Browser Desktop — Passkey vault
 *
 * Passkeys AntiFan holds for websites, on this machine only. Chromium's virtual authenticator
 * creates and uses each passkey on behalf of one tab for one request (see passkey-broker); this
 * store keeps what that authenticator needs to use it again. The private key is encrypted with
 * Electron `safeStorage` (DPAPI on Windows) before it reaches disk, and nothing is stored when
 * encryption is unavailable. The other fields are what the owner needs to pick an account.
 *
 * Electron-free like the password vault: `SafeStorageLike` is injected, so the store runs under
 * plain Node in tests while the app wires the real `safeStorage`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { SafeStorageLike } from './local-credential-vault';

/** One credential in the shape Chromium's `WebAuthn` domain reports and accepts. Binary fields are base64. */
export interface AuthenticatorCredential {
  credentialId: string;
  isResidentCredential: boolean;
  rpId?: string;
  privateKey: string;
  userHandle?: string;
  signCount: number;
  userName?: string;
  userDisplayName?: string;
  backupEligibility?: boolean;
  backupState?: boolean;
}

export interface PasskeyMeta {
  id: string;
  rpId: string;
  credentialId: string;
  userName: string;
  userDisplayName: string;
  /** Origin of the page that created the passkey, for display. */
  origin: string;
  signCount: number;
  createdAt: number;
  lastUsedAt: number | null;
}

interface PasskeyRecord extends PasskeyMeta {
  userHandle: string;
  resident: boolean;
  backupEligibility?: boolean;
  backupState?: boolean;
  /** base64(safeStorage.encryptStringAsync(base64 PKCS#8 private key)) */
  privateKeyEnc: string;
}

interface PasskeyStoreFile {
  version: 1;
  entries: PasskeyRecord[];
}

export interface PasskeyVaultOptions {
  safeStorage: SafeStorageLike;
  filePath: string;
  now?: () => number;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function isBase64(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length % 4 === 0 && BASE64.test(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A CDP `WebAuthn.Credential` as the authenticator reported it, or null when it is not a usable one. */
export function parseAuthenticatorCredential(value: unknown): AuthenticatorCredential | null {
  if (value === null || typeof value !== 'object') return null;
  const c = value as Record<string, unknown>;
  if (!isBase64(c.credentialId) || !isBase64(c.privateKey)) return null;
  return {
    credentialId: c.credentialId,
    isResidentCredential: c.isResidentCredential !== false,
    ...(typeof c.rpId === 'string' ? { rpId: c.rpId } : {}),
    privateKey: c.privateKey,
    ...(isBase64(c.userHandle) ? { userHandle: c.userHandle } : {}),
    signCount: typeof c.signCount === 'number' && Number.isFinite(c.signCount) && c.signCount > 0 ? c.signCount : 0,
    ...(typeof c.userName === 'string' ? { userName: c.userName } : {}),
    ...(typeof c.userDisplayName === 'string' ? { userDisplayName: c.userDisplayName } : {}),
    ...(typeof c.backupEligibility === 'boolean' ? { backupEligibility: c.backupEligibility } : {}),
    ...(typeof c.backupState === 'boolean' ? { backupState: c.backupState } : {}),
  };
}

function isStoredPasskey(value: unknown): value is PasskeyRecord {
  const r = value as Partial<PasskeyRecord> | null;
  return Boolean(
    r &&
      typeof r.id === 'string' &&
      typeof r.rpId === 'string' &&
      isBase64(r.credentialId) &&
      typeof r.privateKeyEnc === 'string' &&
      r.privateKeyEnc.length > 0 &&
      typeof r.signCount === 'number'
  );
}

export class PasskeyVault {
  private static instance: PasskeyVault | null = null;
  public static readonly DEFAULT_FILENAME = 'passkey-vault.json';

  private readonly safeStorage: SafeStorageLike;
  private readonly filePath: string;
  private readonly now: () => number;
  private records: PasskeyRecord[] = [];
  /** Set when a store it could not read could not be moved aside either: writing would destroy it. */
  private frozen = false;

  public constructor(options: PasskeyVaultOptions) {
    this.safeStorage = options.safeStorage;
    this.filePath = options.filePath;
    this.now = options.now ?? Date.now;
    this.load();
  }

  /** The app-wide vault: created once by the Electron bootstrap, read by the menu afterwards. */
  public static getInstance(options?: PasskeyVaultOptions): PasskeyVault {
    if (!PasskeyVault.instance) {
      if (!options) {
        throw new Error('[PasskeyVault] Instance not bootstrapped; pass options on first getInstance() call');
      }
      PasskeyVault.instance = new PasskeyVault(options);
    }
    return PasskeyVault.instance;
  }

  public static resetInstanceForTests(): void {
    PasskeyVault.instance = null;
  }

  public getFilePath(): string {
    return this.filePath;
  }

  /** True when the store file could be neither read nor moved aside: the vault holds nothing this run. */
  public isFrozen(): boolean {
    return this.frozen;
  }

  /** Whether a passkey can be kept: encryption works and the store file is safe to write. */
  public async canStore(): Promise<boolean> {
    return !this.frozen && (await this.safeStorage.isAsyncEncryptionAvailable());
  }

  /** Passkeys, most recently used first; `rpId` narrows to one relying party. */
  public list(rpId?: string): PasskeyMeta[] {
    const wanted = rpId?.toLowerCase();
    return this.records
      .filter((r) => !wanted || r.rpId === wanted)
      .sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt))
      .map((r) => this.toMeta(r));
  }

  /**
   * Stores a credential the virtual authenticator created. A passkey for the same account on the
   * same relying party replaces the earlier one, as a real authenticator overwrites a resident
   * credential with the same user handle. Returns null (and stores nothing) when the credential
   * is malformed or the vault cannot store it (see `canStore`).
   */
  public async add(credential: AuthenticatorCredential, origin: string): Promise<PasskeyMeta | null> {
    const rpId = text(credential.rpId).trim().toLowerCase();
    if (!rpId || !isBase64(credential.credentialId) || !isBase64(credential.privateKey)) return null;
    if (!(await this.canStore())) return null;
    const privateKeyEnc = (await this.safeStorage.encryptStringAsync(credential.privateKey)).toString('base64');
    const userHandle = isBase64(credential.userHandle) ? credential.userHandle : '';
    const now = this.now();
    const record: PasskeyRecord = {
      id: crypto.randomUUID(),
      rpId,
      credentialId: credential.credentialId,
      userHandle,
      userName: text(credential.userName),
      userDisplayName: text(credential.userDisplayName),
      origin,
      signCount: Number.isFinite(credential.signCount) && credential.signCount > 0 ? credential.signCount : 0,
      createdAt: now,
      lastUsedAt: null,
      resident: credential.isResidentCredential !== false,
      ...(typeof credential.backupEligibility === 'boolean' ? { backupEligibility: credential.backupEligibility } : {}),
      ...(typeof credential.backupState === 'boolean' ? { backupState: credential.backupState } : {}),
      privateKeyEnc,
    };
    this.records = this.records.filter(
      (r) => r.credentialId !== record.credentialId && !(userHandle && r.rpId === rpId && r.userHandle === userHandle)
    );
    this.records.push(record);
    this.persist();
    return this.toMeta(record);
  }

  /** The stored passkey in the shape `WebAuthn.addCredential` accepts, or null when it cannot be decrypted. */
  public async authenticatorCredential(id: string): Promise<AuthenticatorCredential | null> {
    const record = this.records.find((r) => r.id === id);
    return record ? this.decrypt(record) : null;
  }

  /** Stored passkeys of `rpId` whose credential id is in `credentialIds`, ready for `WebAuthn.addCredential`. */
  public async authenticatorCredentialsFor(rpId: string, credentialIds: readonly string[]): Promise<AuthenticatorCredential[]> {
    const wanted = new Set(credentialIds);
    const result: AuthenticatorCredential[] = [];
    for (const record of this.records) {
      if (record.rpId !== rpId.toLowerCase() || !wanted.has(record.credentialId)) continue;
      const credential = await this.decrypt(record);
      if (credential) result.push(credential);
    }
    return result;
  }

  /** Records a sign-in: the authenticator's new signature counter and the time. */
  public recordUse(credentialId: string, signCount: number): boolean {
    const record = this.records.find((r) => r.credentialId === credentialId);
    if (!record) return false;
    if (Number.isFinite(signCount) && signCount > record.signCount) record.signCount = signCount;
    record.lastUsedAt = this.now();
    this.persist();
    return true;
  }

  public remove(id: string): boolean {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.id !== id);
    if (this.records.length === before) return false;
    this.persist();
    return true;
  }

  public clear(): number {
    const removed = this.records.length;
    if (removed > 0) {
      this.records = [];
      this.persist();
    }
    return removed;
  }

  private async decrypt(record: PasskeyRecord): Promise<AuthenticatorCredential | null> {
    try {
      if (!(await this.safeStorage.isAsyncEncryptionAvailable())) return null;
      const { result: privateKey } = await this.safeStorage.decryptStringAsync(Buffer.from(record.privateKeyEnc, 'base64'));
      if (!isBase64(privateKey)) return null;
      return {
        credentialId: record.credentialId,
        isResidentCredential: record.resident,
        rpId: record.rpId,
        privateKey,
        ...(record.userHandle ? { userHandle: record.userHandle } : {}),
        signCount: record.signCount,
        userName: record.userName,
        userDisplayName: record.userDisplayName,
        ...(typeof record.backupEligibility === 'boolean' ? { backupEligibility: record.backupEligibility } : {}),
        ...(typeof record.backupState === 'boolean' ? { backupState: record.backupState } : {}),
      };
    } catch (err) {
      console.warn(`[PasskeyVault] Failed to decrypt passkey ${record.id}:`, err);
      return null;
    }
  }

  private toMeta(record: PasskeyRecord): PasskeyMeta {
    return {
      id: record.id,
      rpId: record.rpId,
      credentialId: record.credentialId,
      userName: record.userName,
      userDisplayName: record.userDisplayName,
      origin: record.origin,
      signCount: record.signCount,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
    };
  }

  private load(): void {
    let parsed: Partial<PasskeyStoreFile> | null;
    try {
      if (!fs.existsSync(this.filePath)) return;
      parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<PasskeyStoreFile> | null;
    } catch (err) {
      this.setAsideOrFreeze(err);
      return;
    }
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      // A newer format or a hand edit: whatever wrote it may still read it.
      this.setAsideOrFreeze(new Error('unrecognised passkey store format'));
      return;
    }
    const records = parsed.entries.filter(isStoredPasskey);
    const unreadable = parsed.entries.length - records.length;
    // The store keeps the readable passkeys; the original, unreadable entries included, is set aside.
    if (unreadable > 0 && !this.setAsideOrFreeze(new Error(`${unreadable} unreadable passkey entries`))) return;
    this.records = records;
    if (unreadable === 0) return;
    try {
      this.persist();
    } catch (err) {
      console.warn('[PasskeyVault] Failed to rewrite the passkey store:', err);
    }
  }

  /**
   * Moves the store file aside, never overwriting it: the keys in it may still be recoverable.
   * When it cannot be moved, the vault stays empty and stores nothing until the next start.
   */
  private setAsideOrFreeze(reason: unknown): boolean {
    const backupPath = `${this.filePath}.corrupt-${this.now()}`;
    try {
      fs.renameSync(this.filePath, backupPath);
      console.warn(`[PasskeyVault] Passkey store set aside to ${backupPath}:`, reason);
      return true;
    } catch (err) {
      this.frozen = true;
      console.warn('[PasskeyVault] Passkey store unreadable and not movable; storing nothing until restart:', reason, err);
      return false;
    }
  }

  private persist(): void {
    if (this.frozen) throw new Error('passkey store was unreadable and could not be set aside; not overwriting it');
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const store: PasskeyStoreFile = { version: 1, entries: this.records };
    const tmpFile = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmpFile, this.filePath);
  }
}
