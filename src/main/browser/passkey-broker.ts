/**
 * AntiFan Browser Desktop — Passkey broker
 *
 * Electron on Windows hands every WebAuthn request to Windows (Windows Hello or a USB key), so a
 * site asking for a passkey inside an AntiFan tab only gets the "Insert your security key" dialog.
 * The broker lets the owner answer such a request with a passkey AntiFan holds instead.
 *
 * The tab preload asks `begin` before every `navigator.credentials.create/get` that carries a
 * `publicKey` member, and reports `end` once the page's call settled. `begin` shows the owner a
 * prompt naming the site: nothing is created or used without that click, whoever drives the tab.
 * When the owner picks AntiFan, the broker turns on Chromium's virtual authenticator (CDP
 * `WebAuthn` domain) for that page only, seeds just the passkey the request may use, lets the
 * page's own call run against it, then reads the authenticator back and turns it off: a new
 * passkey goes into the vault, a used one records its signature counter. Requests the broker
 * cannot serve (insecure origin, mismatched RP ID, no encryption, a security-key-only create)
 * stay on the Windows path untouched.
 *
 * The page's debugger is attached when needed and left attached, as the other CDP users in the
 * app do: none of them counts references, so detaching could cut another one's session.
 *
 * Electron-free: the tab, its debugger, the IPC registrar and the prompts are injected.
 */
import * as crypto from 'node:crypto';
import { resolveSenderFrameOrigin, type IpcMainLike } from './local-credential-vault';
import {
  isBase64,
  parseAuthenticatorCredential,
  type AuthenticatorCredential,
  type PasskeyMeta,
  type PasskeyVault,
} from './passkey-vault';

/** What the tab preload sends with `begin`. Credential ids are base64. */
export interface PasskeyRequest {
  kind: 'create' | 'get';
  /** `rp.id` of a create, `rpId` of a get; null means the page's host. */
  rpId: string | null;
  userName: string;
  userDisplayName: string;
  /** Credentials a create must not duplicate. */
  excludeCredentials: string[];
  /** Credentials a get may use; empty means any passkey of the site (discoverable). */
  allowCredentials: string[];
  /** `authenticatorSelection.authenticatorAttachment` of a create. */
  attachment: string | null;
  /** The page's own timeout in ms. */
  timeout: number | null;
}

/** `begin`'s answer. `vault` carries the token `end` must echo and, for a get, the credential to request. */
export type PasskeyDecision =
  | { route: 'native' }
  | { route: 'cancel' }
  | { route: 'vault'; token: string; credentialId?: string };

type MessageListener = (event: unknown, method: string, params: unknown) => void;

/** The requesting page's DevTools protocol client: the slice of Electron's `webContents.debugger` the broker uses. */
export interface PasskeyDebugger {
  isAttached(): boolean;
  attach(protocolVersion?: string): void;
  sendCommand(method: string, commandParams?: object): Promise<unknown>;
  on(event: 'message', listener: MessageListener): unknown;
  on(event: 'detach', listener: () => void): unknown;
  removeListener(event: 'message', listener: MessageListener): unknown;
  removeListener(event: 'detach', listener: () => void): unknown;
}

/** The page a request came from. */
export interface PasskeyTarget {
  /** Identity of the page's webContents: one request at a time per key. */
  key: string;
  debugger: PasskeyDebugger;
  isDestroyed(): boolean;
  /** Calls `listener` when the requesting document goes away (navigation, crash, close); returns the unsubscribe. */
  onDocumentGone(listener: () => void): () => void;
  /** Handed to the prompts: the window presenting the page. */
  window: unknown;
}

export interface PasskeyPromptContext {
  window: unknown;
  origin: string;
  rpId: string;
  /** Aborts when the page gives up, navigates or times out; the prompt should then close. */
  signal: AbortSignal;
}

export type CreateChoice = 'vault' | 'native' | 'cancel';
export type GetChoice = { route: 'vault'; id: string } | { route: 'native' } | { route: 'cancel' };

export interface PasskeyPrompts {
  confirmCreate(request: PasskeyPromptContext & { userName: string; userDisplayName: string }): Promise<CreateChoice>;
  /** `passkeys` are the ones this request can use, possibly none. */
  chooseForGet(request: PasskeyPromptContext & { passkeys: PasskeyMeta[] }): Promise<GetChoice>;
}

export type PasskeyVaultLike = Pick<
  PasskeyVault,
  'canStore' | 'list' | 'add' | 'authenticatorCredential' | 'authenticatorCredentialsFor' | 'recordUse'
>;

export interface PasskeyBrokerOptions {
  vault: PasskeyVaultLike;
  ipc: IpcMainLike;
  /** The tab page behind an IPC event, or null for any other sender. */
  resolveTarget(event: unknown): PasskeyTarget | null;
  /** The requesting top frame's origin; defaults to the fail-closed sender-frame resolver. */
  resolveOrigin?(event: unknown): string | null;
  prompts: PasskeyPrompts;
  /** Longest a vault session stays open waiting for the page's call to settle. */
  sessionTimeoutMs?: number;
  log?(event: string, fields?: Record<string, unknown>): void;
}

/** A platform passkey provider that verified the user: the owner's click in the prompt. */
export const VIRTUAL_AUTHENTICATOR = {
  protocol: 'ctap2',
  ctap2Version: 'ctap2_1',
  transport: 'internal',
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
} as const;

const NATIVE: PasskeyDecision = { route: 'native' };
const CANCEL: PasskeyDecision = { route: 'cancel' };
const MAX_CREDENTIAL_IDS = 64;
const DEFAULT_PROMPT_MS = 5 * 60_000;
const MIN_PROMPT_MS = 30_000;
const MAX_PROMPT_MS = 10 * 60_000;
const DEFAULT_SESSION_MS = 60_000;
/** Longest a request waits for the page's previous session to turn its authenticator off. */
const CLOSING_WAIT_MS = 5_000;

interface Site {
  origin: string;
  rpId: string;
}

interface Prompting {
  phase: 'prompting';
  abort: AbortController;
}

interface Session {
  phase: 'session';
  token: string;
  kind: 'create' | 'get';
  rpId: string;
  origin: string;
  target: PasskeyTarget;
  authenticatorId: string | null;
  /** Signature counter of each passkey seeded from the vault, as last recorded. */
  seeded: Map<string, number>;
  /** New passkeys of this session handed to the vault. */
  stored: Set<string>;
  release: () => void;
  closing: Promise<void> | null;
}

type VaultChoice = { route: 'vault'; seeds: AuthenticatorCredential[]; credentialId?: string };
type Choice = { route: 'native' } | { route: 'cancel' } | VaultChoice;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function text(value: unknown, max = 256): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/**
 * Page-supplied text as one plain line for the owner's dialogs: line breaks, control and bidi
 * characters would let a page forge extra lines or reorder what the owner reads.
 */
export function displayLine(value: string): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function credentialIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(isBase64).slice(0, MAX_CREDENTIAL_IDS) : [];
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function promptTimeout(hint: number | null): number {
  return hint === null ? DEFAULT_PROMPT_MS : Math.min(MAX_PROMPT_MS, Math.max(MIN_PROMPT_MS, hint));
}

/** Waits for `promise` to settle, at most `ms`. */
async function settledWithin(promise: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** The request the preload sent, or null when it is not one. */
export function parsePasskeyRequest(raw: unknown): PasskeyRequest | null {
  const r = asRecord(raw);
  if (!r || (r.kind !== 'create' && r.kind !== 'get')) return null;
  const rpId = text(r.rpId).trim().toLowerCase();
  return {
    kind: r.kind,
    rpId: rpId || null,
    userName: displayLine(text(r.userName)),
    userDisplayName: displayLine(text(r.userDisplayName)),
    excludeCredentials: credentialIds(r.excludeCredentials),
    allowCredentials: credentialIds(r.allowCredentials),
    attachment: typeof r.attachment === 'string' ? r.attachment : null,
    timeout: typeof r.timeout === 'number' && Number.isFinite(r.timeout) && r.timeout > 0 ? r.timeout : null,
  };
}

/**
 * The origin and RP ID a request may use, or null when WebAuthn would refuse it: the page must be
 * https (or localhost) on a domain name, and the RP ID its host or a parent domain of it.
 */
export function passkeySite(origin: string, requestedRpId: string | null): Site | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const localhost = host === 'localhost' || host.endsWith('.localhost');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localhost)) return null;
  if (/^[\d.]+$/.test(host) || host.startsWith('[')) return null;
  const rpId = requestedRpId ?? host;
  if (rpId !== host && !(rpId.includes('.') && host.endsWith(`.${rpId}`))) return null;
  return { origin: url.origin, rpId };
}

export class PasskeyBroker {
  private readonly slots = new Map<string, Prompting | Session>();
  private readonly vault: PasskeyVaultLike;
  private readonly ipc: IpcMainLike;
  private readonly resolveTarget: (event: unknown) => PasskeyTarget | null;
  private readonly resolveOrigin: (event: unknown) => string | null;
  private readonly prompts: PasskeyPrompts;
  private readonly sessionTimeoutMs: number;
  private readonly log: (event: string, fields?: Record<string, unknown>) => void;

  public constructor(options: PasskeyBrokerOptions) {
    this.vault = options.vault;
    this.ipc = options.ipc;
    this.resolveTarget = options.resolveTarget;
    this.resolveOrigin = options.resolveOrigin ?? resolveSenderFrameOrigin;
    this.prompts = options.prompts;
    this.sessionTimeoutMs = options.sessionTimeoutMs ?? DEFAULT_SESSION_MS;
    this.log = options.log ?? (() => undefined);
  }

  public register(): void {
    // Literal channels, as the credential vault registers its own: the preload invokes these
    // strings directly and the IPC audit pairs each invoke with a literal receiver.
    this.ipc.removeHandler('antifan:passkey:begin');
    this.ipc.removeHandler('antifan:passkey:end');
    this.ipc.handle('antifan:passkey:begin', (event, raw) => this.begin(event, raw));
    this.ipc.handle('antifan:passkey:end', (event, raw) => this.end(event, raw));
  }

  /** Whether a prompt or a vault session is open for the page `key`. */
  public isBusy(key: string): boolean {
    return this.slots.has(key);
  }

  private async begin(event: unknown, raw: unknown): Promise<PasskeyDecision> {
    const request = parsePasskeyRequest(raw);
    if (!request) return NATIVE;
    const target = this.resolveTarget(event);
    const origin = target ? this.resolveOrigin(event) : null;
    const site = origin ? passkeySite(origin, request.rpId) : null;
    if (!target || !site) return NATIVE;
    // A create that asks for a roaming key (USB, phone) is Windows' to serve: AntiFan's passkeys are platform ones.
    if (request.kind === 'create' && request.attachment === 'cross-platform') return NATIVE;
    // A session still turning its authenticator off (the page just settled or navigated) is waited
    // for: its teardown would otherwise switch off the authenticator this request is about to use.
    // The wait is bounded, so a teardown stuck on an unresponsive debugger cancels this request
    // below instead of hanging the page.
    const previous = this.slots.get(target.key);
    if (previous?.phase === 'session' && previous.closing) await settledWithin(previous.closing, CLOSING_WAIT_MS);
    // One request per page at a time, as in a browser: a second concurrent call fails.
    if (this.slots.has(target.key)) return CANCEL;

    const prompting: Prompting = { phase: 'prompting', abort: new AbortController() };
    this.slots.set(target.key, prompting);
    const stopWatching = target.onDocumentGone(() => prompting.abort.abort());
    const timer = setTimeout(() => prompting.abort.abort(), promptTimeout(request.timeout));
    let choice: Choice;
    try {
      choice = await this.ask(target, request, site, prompting.abort.signal);
    } catch (err) {
      this.log('passkey.prompt-failed', { rpId: site.rpId, kind: request.kind, error: describe(err) });
      choice = { route: 'cancel' };
    } finally {
      clearTimeout(timer);
      stopWatching();
    }
    if (prompting.abort.signal.aborted || choice.route !== 'vault') {
      this.slots.delete(target.key);
      if (prompting.abort.signal.aborted) return CANCEL;
      return choice.route === 'native' ? NATIVE : CANCEL;
    }
    return this.open(target, request, site, choice);
  }

  private async ask(target: PasskeyTarget, request: PasskeyRequest, site: Site, signal: AbortSignal): Promise<Choice> {
    if (!(await this.vault.canStore())) {
      this.log('passkey.store-unavailable', { rpId: site.rpId, kind: request.kind });
      return { route: 'native' };
    }
    const context: PasskeyPromptContext = { window: target.window, origin: site.origin, rpId: site.rpId, signal };
    if (request.kind === 'create') {
      const choice = await this.prompts.confirmCreate({
        ...context,
        userName: request.userName,
        userDisplayName: request.userDisplayName,
      });
      if (choice !== 'vault') return { route: choice };
      // Passkeys AntiFan already holds that the page lists as taken make the authenticator refuse
      // the duplicate (InvalidStateError), as the page asked.
      return { route: 'vault', seeds: await this.vault.authenticatorCredentialsFor(site.rpId, request.excludeCredentials) };
    }
    const allowed = new Set(request.allowCredentials);
    const passkeys = this.vault.list(site.rpId).filter((p) => allowed.size === 0 || allowed.has(p.credentialId));
    const choice = await this.prompts.chooseForGet({ ...context, passkeys });
    if (choice.route !== 'vault') return choice;
    const chosen = passkeys.find((p) => p.id === choice.id);
    const credential = chosen ? await this.vault.authenticatorCredential(chosen.id) : null;
    if (!credential) {
      this.log('passkey.unavailable', { rpId: site.rpId });
      return { route: 'cancel' };
    }
    return { route: 'vault', seeds: [credential], credentialId: credential.credentialId };
  }

  private async open(target: PasskeyTarget, request: PasskeyRequest, site: Site, choice: VaultChoice): Promise<PasskeyDecision> {
    const dbg = target.debugger;
    const session: Session = {
      phase: 'session',
      token: crypto.randomUUID(),
      kind: request.kind,
      rpId: site.rpId,
      origin: site.origin,
      target,
      authenticatorId: null,
      seeded: new Map(),
      stored: new Set(),
      release: () => undefined,
      closing: null,
    };
    this.slots.set(target.key, session);
    const onMessage: MessageListener = (_event, method, params) => this.onAuthenticatorEvent(session, method, params);
    const onDetach = (): void => void this.close(session, 'detached');
    dbg.on('message', onMessage);
    dbg.on('detach', onDetach);
    const stopWatching = target.onDocumentGone(() => void this.close(session, 'document-gone'));
    const timer = setTimeout(() => void this.close(session, 'timeout'), this.sessionTimeoutMs);
    session.release = () => {
      clearTimeout(timer);
      stopWatching();
      dbg.removeListener('message', onMessage);
      dbg.removeListener('detach', onDetach);
    };
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
      await dbg.sendCommand('WebAuthn.enable', { enableUI: false });
      const authenticatorId = asRecord(
        await dbg.sendCommand('WebAuthn.addVirtualAuthenticator', { options: VIRTUAL_AUTHENTICATOR })
      )?.authenticatorId;
      if (typeof authenticatorId !== 'string') throw new Error('addVirtualAuthenticator returned no authenticatorId');
      session.authenticatorId = authenticatorId;
      for (const credential of choice.seeds) {
        session.seeded.set(credential.credentialId, credential.signCount);
        await dbg.sendCommand('WebAuthn.addCredential', { authenticatorId, credential });
      }
    } catch (err) {
      this.log('passkey.session-failed', { rpId: site.rpId, kind: request.kind, error: describe(err) });
      await this.close(session, 'failed');
      return CANCEL;
    }
    // A navigation, close or detach during the setup above has already closed the session.
    if (session.closing) return CANCEL;
    this.log('passkey.session-open', { rpId: site.rpId, kind: request.kind });
    return { route: 'vault', token: session.token, ...(choice.credentialId ? { credentialId: choice.credentialId } : {}) };
  }

  private onAuthenticatorEvent(session: Session, method: string, params: unknown): void {
    if (method !== 'WebAuthn.credentialAdded' && method !== 'WebAuthn.credentialAsserted') return;
    const event = asRecord(params);
    if (!event || event.authenticatorId !== session.authenticatorId) return;
    // Kept as soon as the authenticator reports it: a debugger detached before the read-back
    // would otherwise lose a passkey the site has already registered.
    void this.keep(session, event.credential);
  }

  /** Records what the authenticator holds: a new passkey of a create, or the counter of a seeded one. */
  private async keep(session: Session, raw: unknown): Promise<void> {
    const fields = asRecord(raw);
    if (!fields || !isBase64(fields.credentialId)) return;
    const credentialId = fields.credentialId;
    const lastCount = session.seeded.get(credentialId);
    if (lastCount !== undefined) {
      const signCount = fields.signCount;
      if (typeof signCount !== 'number' || signCount <= lastCount) return;
      try {
        this.vault.recordUse(credentialId, signCount);
        session.seeded.set(credentialId, signCount);
        this.log('passkey.used', { rpId: session.rpId });
      } catch (err) {
        // Left for the read-back at teardown to try once more.
        this.log('passkey.store-failed', { rpId: session.rpId, error: describe(err) });
      }
      return;
    }
    if (session.kind !== 'create' || session.stored.has(credentialId)) return;
    const credential = parseAuthenticatorCredential(raw);
    if (!credential || (credential.rpId && credential.rpId.toLowerCase() !== session.rpId)) {
      this.log('passkey.store-failed', { rpId: session.rpId, error: 'unusable credential' });
      return;
    }
    session.stored.add(credentialId);
    try {
      const stored = await this.vault.add({ ...credential, rpId: session.rpId }, session.origin);
      if (!stored) throw new Error('vault refused the credential');
      this.log('passkey.created', { rpId: session.rpId });
    } catch (err) {
      // Left for the read-back at teardown to try once more.
      session.stored.delete(credentialId);
      this.log('passkey.store-failed', { rpId: session.rpId, error: describe(err) });
    }
  }

  private close(session: Session, reason: string): Promise<void> {
    if (!session.closing) session.closing = this.teardown(session, reason);
    return session.closing;
  }

  private async teardown(session: Session, reason: string): Promise<void> {
    session.release();
    const { target } = session;
    const dbg = target.debugger;
    const live = (): boolean => !target.isDestroyed() && dbg.isAttached();
    try {
      if (session.authenticatorId && live()) {
        // The read-back is authoritative: events may still be in flight when the page settles.
        const credentials = asRecord(
          await dbg.sendCommand('WebAuthn.getCredentials', { authenticatorId: session.authenticatorId })
        )?.credentials;
        for (const credential of Array.isArray(credentials) ? credentials : []) {
          await this.keep(session, credential);
        }
        await dbg.sendCommand('WebAuthn.removeVirtualAuthenticator', { authenticatorId: session.authenticatorId });
      }
    } catch (err) {
      this.log('passkey.teardown-failed', { rpId: session.rpId, step: 'authenticator', error: describe(err) });
    }
    try {
      if (live()) await dbg.sendCommand('WebAuthn.disable');
    } catch (err) {
      this.log('passkey.teardown-failed', { rpId: session.rpId, step: 'disable', error: describe(err) });
    }
    if (this.slots.get(target.key) === session) this.slots.delete(target.key);
    this.log('passkey.session-closed', { rpId: session.rpId, kind: session.kind, reason });
  }

  private async end(event: unknown, raw: unknown): Promise<boolean> {
    const target = this.resolveTarget(event);
    const slot = target ? this.slots.get(target.key) : undefined;
    const message = asRecord(raw);
    if (!slot || !message) return false;
    if (slot.phase === 'prompting') {
      // The page gave up while the owner was still choosing: close the prompt.
      if (message.cancel !== true) return false;
      slot.abort.abort();
      return true;
    }
    if (typeof message.token !== 'string' || message.token !== slot.token) return false;
    await this.close(slot, 'settled');
    return true;
  }
}
