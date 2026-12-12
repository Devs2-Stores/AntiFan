/**
 * AntiFan Browser Desktop — Bridge Server (Extension & IDE Companion)
 * Fast, authenticated local WebSocket RPC server bridging between IDE Extension / Agent and Chromium Desktop.
 * Includes Mobile Remote Companion Web App, Live Viewport streaming, and Terminal RPC.
 */
import { app, session } from 'electron';
import { WebSocketServer, WebSocket } from 'ws';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { StorageLocations } from '../config/storage-locations';
import * as crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isBenchmarkEnabled, recordBenchmark } from '../benchmark/telemetry';
import { NativeTabHost } from '../browser/native-tab-host';
import { TerminalManager, DEFAULT_TERMINAL_CAPSULE_ID, agentTerminalOwnerKey, type SessionSummary } from '../browser/terminal-manager';
import { parseOwnerKey } from '../project/project-context';
import { renderMobileRemoteHtml } from './mobile-remote-html';
import { generateQrSvg } from './qr-generator';
import {
  AntiFanBridgeStatus,
  BridgeRequestPayload,
  BridgeResponsePayload,
  BridgeEventPayload,
  AntiFanPickedElement,
  AntiFanTab,
  BridgeFailureRecord,
  BridgeHealthState,
} from '../../shared/contracts';
import {
  BRIDGE_FAILURE_RECENCY_MS,
  BRIDGE_HEALTH_HEARTBEAT_MS,
  emitBridgeHealthChanged,
} from './bridge-health';
import { CapabilityTransportAdapter, describeRelayedFailure } from '../tools/capability-transport';
import { resolveHomeBaseTerminal, isLiveSplitOf, liveSplitParentOf } from '../tools/terminal-capabilities';
import {
  CapabilityRequestContext,
  CapabilityError,
  CONTROL_PLANE_DEFAULT_PROJECT_ID,
  BrowserTarget,
  RuntimeLease,
  ArtifactRef,
  ClientInvocationIntent,
  McpAuditEvent,
  ShopEnvironment,
  buildProjectIdentityRequiredMessage,
  effectiveShopEnvironment,
  makeControlPlaneId,
  normalizeAuditDataRoot,
  parseShopId,
  resolveP0IdentityMode,
  hashSecret,
  verifySecret,
  PERSONAL_OWNER_LOCK_CODE,
  PERSONAL_OWNER_PARTITION,
  PERSONAL_OWNER_PROJECT_ID,
  PERSONAL_OWNER_PROJECT_NAME,
  isPersonalOwnerCapsuleId,
  isPersonalOwnerProjectId,
  isPersonalOwnerWorkspaceId,
} from '../../shared/control-plane-contracts';
import { AttachmentRegistry, type PageCloseAdmission } from '../run/attachment-registry';
import { SessionCapabilityFilter, isCapabilityNamePermitted } from '../tools/capability-catalogue';
import { enforceProtectedDirectoryDacl, resolveCurrentUserSid, applyProtectedPathsDacl } from '../security/windows-acl';
import {
  PersonalOwnerLockService,
  enforceAgentCapabilityAccess,
  isPersonalOwnerPartitionName,
  isPersonalOwnerPath,
  resolveCanonicalHostTabId,
  resolveTabDisplayHintFromHost,
  resolveTabOwnershipFromHost,
} from '../security/personal-owner-lock';
import { ControlPlaneRuntime } from '../control-plane/control-plane-runtime';
import {
  ATOMIC_TEMP_STALE_MAX_AGE_MS,
  cleanupStaleAtomicTempFiles,
} from './atomic-temp-cleanup';

export { ATOMIC_TEMP_STALE_MAX_AGE_MS, cleanupStaleAtomicTempFiles };
import { PROJECT_SHOP_BINDINGS_FILE, ProjectShopBindingStore } from '../project/project-registry';
import { enqueueMcpAuditEvent } from '../session/audit-sink';
import { deriveCapsulePartition, isCookieJarSession, isPersonalOwnerPartition, isPersonalOwnerSession } from '../browser/browser-session-partition';
import { extensionCookieImportSetDetails, type ExtensionCookieInput } from '../browser/chrome-profile-sync';
import { isGoogleFamilyHost, isIdentityCookie } from '../../shared/identity-cookie-patterns';
import { injectedScriptStore } from '../browser/scripts/injected-script-store.js';
import { redactCredentials } from '../diagnostics/redact-credentials';
import { recordLifecycleEvent } from '../diagnostics/main-lifecycle-log';
export const OFFICIAL_COMPANION_EXTENSION_ID = 'khjcaadjohoclofjkkfblkbfbpmjjedp';

/**
 * Least-privilege receiver allowlist for companion-extension cookie import.
 *
 * This is the receiver boundary: a cookie whose domain is not covered here is
 * dropped before it reaches the Electron jar, even when the companion extension
 * was explicitly scoped to send it. It must therefore cover every profile the
 * extension can extract (`SCOPE_PROFILES` in `src/extension/domain-scoper.ts`),
 * or the sync silently no-ops while `/api/cookies/import` still answers 200 —
 * the exact failure that hid every Google login from AntiFan.
 *
 * Kept hand-maintained on purpose: this is a security boundary, so widening the
 * grant from the sender's declared scope must stay an explicit, reviewable
 * change rather than an automatic derivation.
 * `test/main/extension-companion-pipeline.test.ts` fails if the two lists drift.
 */
export const DEFAULT_EXTENSION_ALLOWED_DOMAINS: string[] = [
  // Extension profile `google` — accounts, YouTube, Google-served assets.
  // `accounts.google.com` is covered by the `google.com` suffix rule.
  'google.com',
  'youtube.com',
  'googleusercontent.com',
  'gstatic.com',
  'google.com.vn',
  // Extension profile `ecommerce` plus the CDN hosts those storefronts serve.
  'haravan.com',
  'myharavan.com',
  'hstatic.net',
  'sapo.vn',
  'mysapo.net',
  'mysapo.vn',
  'bizwebvietnam.net',
  'bizweb.vn',
  'dktcdn.net',
  'myshopify.com',
  'shopifycloud.com',
];

export interface ExtensionSessionGrant {
  grantToken: string;
  targetPartitionId: string;
  capabilities: ['session.cookies.import'];
  allowedDomains: string[];
  expiresAt: number;
  revoked?: boolean;
}

export interface PairingRecord {
  codeHash: string;
  clientClass: 'mcp' | 'mobile';
  clientId?: string;
  requestedGrantCeiling?: string;
  ttlMs: number;
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
  consumedAt?: number;
  revoked: boolean;
  attemptBudget: number;
  failedAttempts: number;
}

export interface MobileSessionGrant {
  grantToken: string;
  sessionId: string;
  clientClass: 'mobile';
  clientId?: string;
  issuedAt: number;
  expiresAt: number;
  revoked: boolean;
  allowedScopes: string[];
}

export async function applyProtectedPathsDaclBridge(paths: string[]): Promise<void> {
  if (process.platform !== 'win32') return;
  await applyProtectedPathsDacl(paths);
}

/**
 * Windows discovery records are space-padded to this fixed size so a heartbeat
 * refresh is one same-size write at offset 0 into the already-protected file:
 * no truncation window, no new file object, no DACL re-apply. JSON.parse accepts
 * the trailing whitespace. A payload that outgrows it falls back to the full
 * DACL'd atomic write on every publish.
 */
const DISCOVERY_RECORD_BYTES = 4096;

function discoveryRecordContent(info: Record<string, unknown>): string {
  const json = JSON.stringify(info, null, 2);
  if (process.platform !== 'win32') return json;
  const bytes = Buffer.byteLength(json, 'utf8');
  return bytes < DISCOVERY_RECORD_BYTES ? json + ' '.repeat(DISCOVERY_RECORD_BYTES - bytes) : json;
}

export function isAuthorizedCompanionOrigin(rawOrigin: string): boolean {
  if (!rawOrigin || typeof rawOrigin !== 'string') return false;
  if (!rawOrigin.startsWith('chrome-extension://')) return false;
  const extId = rawOrigin.replace('chrome-extension://', '').replace(/\/.*$/, '').trim().toLowerCase();
  return extId === OFFICIAL_COMPANION_EXTENSION_ID;
}
// Slow-client bounds. A WebSocket whose kernel backlog exceeds the soft high-water
// mark routes events through a per-client FIFO (consecutive terminal-data frames
// coalesce losslessly: same bytes, same order) instead of unbounded ws.send buffering.
// The heartbeat interval detects dead peers so they cannot accumulate in `clients`.
export const BRIDGE_SOFT_HIGH_WATER = 8 * 1024 * 1024; // bytes buffered per client before coalescing engages
export const BRIDGE_QUEUE_HARD_CAP = 32 * 1024 * 1024; // per-client FIFO cap; a client that cannot drain past it is terminated
export const BRIDGE_DRAIN_INTERVAL_MS = 50; // congestion pump cadence
export const BRIDGE_COALESCE_MAX_PARTS = 64; // maximum chunks to coalesce before sealing frame
export const BRIDGE_COALESCE_MAX_BYTES = 1024 * 1024; // 1MB maximum payload before sealing frame
// A coalesced terminal:data frame is serialized as
//   {"event":"antifan:terminal:data","data":{"sessionId":<sid>,"data":<chunks>,"seq":<n>}}
// Its exact byte size is maintained incrementally instead of by re-serializing the merged payload on
// every chunk. JSON string escaping is per-character and stateless, so the escaped length of the
// concatenation is the sum of the escaped lengths of the parts: that keeps merging O(1) per chunk
// while `bytes`/`queuedBytes` stay EXACT. Exactness is load-bearing — queuedBytes gates
// BRIDGE_QUEUE_HARD_CAP and slow-client termination, so an over-estimate disconnects healthy clients.
const BRIDGE_TERMINAL_FRAME_PREFIX_BYTES = Buffer.byteLength('{"event":"antifan:terminal:data","data":{"sessionId":', 'utf8');
const BRIDGE_TERMINAL_FRAME_MID_BYTES = Buffer.byteLength(',"data":', 'utf8');
const BRIDGE_TERMINAL_FRAME_SEQ_BYTES = Buffer.byteLength(',"seq":', 'utf8');
const BRIDGE_TERMINAL_FRAME_SUFFIX_BYTES = Buffer.byteLength('}}', 'utf8');
const BRIDGE_HEARTBEAT_INTERVAL_MS = 30_000; // ping cadence; peers silent for two ticks are terminated
// A holder whose attachment secret lapsed (a terminal agent outliving an app restart) presents it
// on its next contact, however long it idled, and re-pairs on the refusal; each of its sockets and
// parallel calls may meet that refusal first, so one heal costs a handful of refusals. A holder
// refused this many times for the same lapsed secret is looping without re-pairing.
const LAPSED_SECRET_REFUSAL_LIMIT = 20;

/**
 * Escaped byte length of `value` as a JSON string body — i.e. `JSON.stringify(value)` minus the two
 * surrounding quotes. Escaping is per-character and stateless, so this is additive across the chunks
 * that make up a coalesced payload.
 */
function escapedJsonStringBodyBytes(value: string): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8') - 2;
}

export interface PendingOutboundFrame {
  /** serialized frame text for non-coalesced events, or sealed JSON text */
  raw: string;
  /** pre-serialized Buffer frame, ready for ws.send with zero serialization on drain */
  frame: Buffer;
  /** exact serialized byte size this entry contributes to queuedBytes */
  bytes: number;
  /** non-null => terminal:data frame; consecutive frames for the same session merge until sealed */
  coalesceKey: string | null;
  sessionId?: string;
  /** unjoined data chunks; joined and serialized once upon sealing */
  dataParts?: string[];
  /** escaped byte length of the sessionId JSON field, precomputed once */
  sessionIdJsonBytes?: number;
  /** running sum of the escaped byte lengths of `dataParts` (excludes the surrounding quotes) */
  escapedDataBytes?: number;
  seq?: number;
  /** whether this frame is sealed into an immutable Buffer */
  sealed?: boolean;
  /** merged payload text; joins the pending chunks on demand so merging never concatenates */
  readonly data?: string;
}

export interface BridgeCongestionState {
  queue: PendingOutboundFrame[];
  /** index of the first unsent frame; replaces queue.shift() so dequeue is O(1) */
  head: number;
  queuedBytes: number;
  droppedFrames: number;
  droppedBytes: number;
}

type HeartbeatWebSocket = WebSocket & { isAlive?: boolean };

/**
 * Largest bridge message the handler processes; a larger one gets a JSON error reply.
 * Measured in bytes before decoding so an oversized frame is never turned into a string.
 */
export const WS_MAX_MESSAGE_BYTES = 5 * 1024 * 1024;

/**
 * Largest inbound WebSocket frame the bridge accepts. The `ws` default is 100 MiB, and the cap
 * applies before a frame is authenticated, so it stays just above the message limit: frames
 * between the two get the handler's error reply, larger ones close the socket with 1009.
 */
export const WS_MAX_PAYLOAD_BYTES = WS_MAX_MESSAGE_BYTES + 1024 * 1024;

function createBridgeWebSocketServer(server: http.Server): WebSocketServer {
  return new WebSocketServer({
    server,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    handleProtocols: (protocols: Set<string>) => {
      if (protocols.has('antifan-auth')) return 'antifan-auth';
      if (protocols.has('antifan')) return 'antifan';
      return false;
    },
  });
}

export function getLocalLanIps(): string[] {
  const ips: string[] = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  if (ips.length === 0) {
    ips.push('127.0.0.1');
  }
  return ips;
}

interface RuntimeBinding {
  lease: RuntimeLease;
  projectId: string;
  workspaceId: string;
  browserTarget?: BrowserTarget;
}

/**
 * Who is asking for a status snapshot. Only an agent-plane caller names an
 * attachment: the attachment's authenticated target is that caller's answer for
 * "active", because the user's foreground tab is not its authority. User-plane
 * callers (mobile companion, IDE bridge client, an extension status probe) pass
 * nothing and read the presenting host's own state — the same host their tab list
 * comes from, so the two can never describe different windows.
 */
export interface BridgeInvocationScope {
  attachmentId?: string | null;
}

/**
 * Bridge status as one caller sees it. For an agent-plane caller with no live bound
 * target, `activeTabId` is absent and `activeTabRefusal` says why: a refusal must not
 * be readable as a window that simply has no tab.
 */
export interface BridgeStatusAnswer extends AntiFanBridgeStatus {
  activeTabRefusal?: string;
}

/**
 * What a mint routing decision is made from. `boundTabId` is the tab an operation is
 * attributed to (an attachment's browser target, or the attributed surface for tab
 * creation); `terminalSessionId` names the terminal that owns an agent session;
 * `projectId` is a validated project claim for a fresh, unbound provision.
 */
export interface BridgeMintTargetRequest {
  terminalSessionId?: string;
  projectId?: string;
  boundTabId?: string;
}

/**
 * Where an agent tab must be minted: the window that owns the terminal/tab/project
 * (never the bootstrap host by default), plus the capsule the tab is stamped with.
 * `capsuleId` absent means the mint rides the resolved window's own capsule fallback.
 * `undefined` resolution means "no owner to route by" — the bridge falls back to its
 * construction host (the unattributed, single-window behavior).
 *
 * The resolver is asynchronous because answering may have to reopen a project window: a
 * project's window can be closed while its terminals live on, and the claims they serve
 * then have no live window until one is reopened.
 */
export interface BridgeMintTargetResolution {
  host: NativeTabHost;
  capsuleId?: string;
  /**
   * The project the minted tab is stamped under: the terminal's own project when it names
   * one, else the project its capsule belongs to. Absent means no project is provable and
   * the host keeps its own default.
   */
  projectId?: string;
}

export type BridgeMintHostResolver = (opts: BridgeMintTargetRequest) => Promise<BridgeMintTargetResolution | undefined>;

export class BridgeServer {
  private static instance: BridgeServer | null = null;
  private wss: WebSocketServer | null = null;
  private httpServer: http.Server | null = null;
  private clients: Set<WebSocket> = new Set();
  private readonly socketAttachmentIds: WeakMap<WebSocket, string> = new WeakMap();
  // One stable identity per socket, minted on its first renewal: the registry releases
  // an attachment whose every renewing connection is gone, and a WeakMap lets the id
  // die with the socket it names.
  private readonly socketConnectionIds: WeakMap<WebSocket, string> = new WeakMap();
  private readonly sessionMintedBlankTabs: Map<string, Set<string>> = new Map();
  private tabHost: NativeTabHost;
  private closeAdmission?: PageCloseAdmission;
  private pairingQueueDir: string;
  private pairingReplenishInFlight: Promise<void> | null = null;
  /** Set when a replenish is requested while one runs; the running flight then makes one more pass. */
  private pairingReplenishRerun = false;
  private isDisposed = false;
  private readonly publishesDiscovery: boolean;
  private isDev: boolean = false;
  private port: number = 20129;
  private host: string = '127.0.0.1';
  private token: string = this.resolveMasterToken();
  private bridgeInfoPath: string;
  private readonly configDir: string;
  private readonly capabilityTransport?: CapabilityTransportAdapter;
  private readonly runtimeBindingProvider?: () => RuntimeBinding;
  private readonly attachmentRegistry?: AttachmentRegistry;
  private controlPlaneRuntime?: ControlPlaneRuntime;
  private personalOwnerLock?: PersonalOwnerLockService;
  private readonly clientCongestion: WeakMap<WebSocket, BridgeCongestionState> = new WeakMap();
  private drainTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly extensionGrants: Map<string, ExtensionSessionGrant> = new Map();
  private readonly pairingStore: Map<string, PairingRecord> = new Map();
  private readonly mobileGrants: Map<string, MobileSessionGrant> = new Map();
  private readonly socketMobileGrantIds: WeakMap<WebSocket, string> = new WeakMap();
  private readonly socketMobileGrants: WeakMap<WebSocket, MobileSessionGrant> = new WeakMap();
  private readonly socketBridgeTokens: WeakSet<WebSocket> = new WeakSet();
  private readonly sessionCapabilityFilters: Map<string, SessionCapabilityFilter> = new Map();
  private lanOptIn: boolean = false;
  // Health bookkeeping: `lastFailure` is the only refusal memory the bridge keeps, besides how often
  // each lapsed attachment secret was refused (`lapsedSecretRefusals`, keyed by verifier);
  // `listening` tracks the bound listener; `startedAt` is frozen at construction so the
  // launcher's newer-instance-wins ranking stays deterministic across heartbeat republishes.
  private lastFailure: BridgeFailureRecord | null = null;
  private readonly lapsedSecretRefusals = new Map<string, number>();
  private listening = false;
  private healthTimer: NodeJS.Timeout | null = null;
  private readonly startedAt = Date.now();
  // Discovery files this process last published through the DACL'd atomic write,
  // keyed by target path and pinned to that file object's identity. Refreshing the
  // same object in place keeps its verified protected DACL, so the 5 s heartbeat
  // spawns no icacls/powershell (each spawn cost seconds of CPU, every beat).
  private readonly publishedDiscoveryFiles = new Map<string, { dev: bigint; ino: bigint; size: number }>();
  private persistRunning: Promise<void> | null = null;
  // The host an agent tab must be minted on and the capsule it is stamped with, resolved
  // through the app's shell/capsule directory (wired in index.ts). Never set means every
  // mint lands on the construction host — the single-window bootstrap semantics.
  private mintHostResolver?: BridgeMintHostResolver;
  // Resolve-or-mint the project a pairing client's cwd belongs to (a worktree's first use).
  // Unset for standalone instances; the app wires it so a first-ever session in a folder binds
  // to a real project instead of the default workspace.
  private workspaceBootstrap?: (cwd: string) => Promise<{ projectId: string; workspaceId: string } | null>;
  private persistQueued: Promise<void> | null = null;

  public issueExtensionGrant(targetPartitionId: string, allowedDomains: string[] = DEFAULT_EXTENSION_ALLOWED_DOMAINS, ttlMs = 3600_000): ExtensionSessionGrant {
    if (isPersonalOwnerPartitionName(targetPartitionId) || isPersonalOwnerPartition(targetPartitionId)) {
      throw new CapabilityError(
        'POLICY_DENIED',
        `Extension grant cannot target personal project "${PERSONAL_OWNER_PROJECT_NAME}" partition.`,
        { code: PERSONAL_OWNER_LOCK_CODE, targetPartitionId },
      );
    }
    this.pruneExpiredGrants();
    const grantToken = randomUUID();
    const grant: ExtensionSessionGrant = {
      grantToken,
      targetPartitionId,
      capabilities: ['session.cookies.import'],
      allowedDomains,
      expiresAt: Date.now() + ttlMs,
    };
    this.extensionGrants.set(grantToken, grant);
    return grant;
  }

  public getExtensionGrant(token: string): { grant: ExtensionSessionGrant; isExpired: boolean } | null {
    if (!token) return null;
    const grant = this.extensionGrants.get(token);
    if (!grant) return null;
    if (grant.revoked) return null;
    if (Date.now() > grant.expiresAt) {
      return { grant, isExpired: true };
    }
    return { grant, isExpired: false };
  }

  public pruneExpiredGrants(): void {
    const now = Date.now();
    for (const [token, grant] of this.extensionGrants.entries()) {
      if (now - grant.expiresAt > 300_000) { // Prune 5 mins after expiry
        this.extensionGrants.delete(token);
      }
    }
  }

  constructor(
    tabHost: NativeTabHost,
    port = 20129,
    isDev = false,
    capabilityTransport?: CapabilityTransportAdapter,
    runtimeBindingProvider?: () => RuntimeBinding,
    attachmentRegistry?: AttachmentRegistry,
    host = '127.0.0.1',
    controlPlaneRuntime?: ControlPlaneRuntime,
    closeAdmission?: PageCloseAdmission
  ) {
    this.tabHost = tabHost;
    this.isDev = isDev;
    this.closeAdmission = closeAdmission;
    this.port = isDev && port === 20129 ? 20130 : port;
    // Ephemeral-port instances (tests, smoke runners, CI) are private instances: they
    // must never publish discovery metadata or populate the shared pairing queue, which
    // belong to the live app's data root. Otherwise a finishing test run deletes the
    // running app's discovery file and drains its pairing queue, and the MCP launcher
    // then reports MCP_BRIDGE_OFFLINE.
    this.publishesDiscovery = port !== 0;

    const configDir = process.env.ANTIFAN_CONFIG_DIR || StorageLocations.getConfigDir();
    this.configDir = configDir;
    if (!fs.existsSync(configDir)) {
      try {
        fs.mkdirSync(configDir, { recursive: true });
      } catch {}
    }
    const bridgeFileName = this.isDev ? 'bridge-dev.json' : 'bridge.json';
    this.bridgeInfoPath = path.join(configDir, bridgeFileName);
    this.capabilityTransport = capabilityTransport;
    this.runtimeBindingProvider = runtimeBindingProvider;
    this.attachmentRegistry = attachmentRegistry;
    this.host = host || '127.0.0.1';
    this.controlPlaneRuntime = controlPlaneRuntime;
    this.ensureProjectShopBindingStore();
    this.wireAttachmentTabUrlResolver();
    this.pairingQueueDir = this.publishesDiscovery
      ? path.join(StorageLocations.getRuntimeDir(), 'pairing-queue')
      : path.join(os.tmpdir(), `antifan-pairing-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`);
    BridgeServer.instance = this;
    this.wireTabHostEvents();
    void this.replenishPairingQueue().catch((err) => {
      console.warn('[antifan] Background replenishPairingQueue failed:', err);
    });
  }

  public getHost(): string {
    return this.host;
  }

  public static getInstance(): BridgeServer | null {
    return BridgeServer.instance;
  }
  public setControlPlane(controlPlane: ControlPlaneRuntime): void {
    this.controlPlaneRuntime = controlPlane;
    this.ensureProjectShopBindingStore();
    this.wireAttachmentTabUrlResolver();
  }

  public setPersonalOwnerLock(lock?: PersonalOwnerLockService): void {
    this.personalOwnerLock = lock;
  }

  private ensureProjectShopBindingStore(): void {
    if (!this.publishesDiscovery && !process.env.ANTIFAN_CONFIG_DIR) return;
    const registry = this.controlPlaneRuntime?.projects;
    if (!registry || registry.hasShopBindingStore()) return;
    registry.attachShopBindingStore(
      ProjectShopBindingStore.forFile(path.join(this.configDir, PROJECT_SHOP_BINDINGS_FILE)),
    );
  }

  private resolveAuditDataRoot(): string | undefined {
    if (process.env.ANTIFAN_DATA_ROOT && process.env.ANTIFAN_DATA_ROOT.trim()) {
      return normalizeAuditDataRoot(process.env.ANTIFAN_DATA_ROOT.trim());
    }
    if (process.env.ANTIFAN_CONFIG_DIR && process.env.ANTIFAN_CONFIG_DIR.trim()) {
      return path.dirname(path.resolve(process.env.ANTIFAN_CONFIG_DIR.trim()));
    }
    if (this.controlPlaneRuntime) {
      return normalizeAuditDataRoot(this.controlPlaneRuntime.getDataRoot());
    }
    if (this.publishesDiscovery) {
      return StorageLocations.getDataRoot();
    }
    return undefined;
  }

  private sanitizeIncomingActor(raw: unknown, fallbackTerminalSessionId?: string): McpAuditEvent['actor'] {
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const ownerPid = typeof obj.ownerPid === 'number' && Number.isFinite(obj.ownerPid) && obj.ownerPid > 0
      ? obj.ownerPid
      : undefined;
    const originTerminalSessionId = obj.originTerminalSessionId === null
      ? null
      : (str(obj.originTerminalSessionId) ?? fallbackTerminalSessionId ?? null);
    return {
      clientClass: str(obj.clientClass) ?? 'mcp',
      ...(str(obj.actorId) ? { actorId: str(obj.actorId) } : {}),
      ...(str(obj.taskId) ? { taskId: str(obj.taskId) } : {}),
      ...(str(obj.dispatchId) ? { dispatchId: str(obj.dispatchId) } : {}),
      ...(str(obj.role) ? { role: str(obj.role) } : {}),
      ...(ownerPid !== undefined ? { ownerPid } : {}),
      originTerminalSessionId,
    };
  }

  private emitPairingAudit(input: {
    attachmentId?: string;
    actor?: McpAuditEvent['actor'];
    projectId?: string;
    workspaceId?: string;
    shopId?: string;
    environment?: ShopEnvironment;
    capability: string;
    grant?: string;
    tabId?: string;
    redactedTarget?: Record<string, unknown>;
    outcome: McpAuditEvent['outcome'];
    wouldDeny?: boolean;
    errorCode?: string | null;
  }): void {
    const dataRoot = this.resolveAuditDataRoot();
    if (!dataRoot) return;
    void enqueueMcpAuditEvent(dataRoot, {
      ts: new Date().toISOString(),
      kind: 'pairing',
      ...(input.attachmentId ? { attachmentId: input.attachmentId } : {}),
      actor: input.actor ?? { clientClass: 'mcp', originTerminalSessionId: null },
      identity: {
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.shopId ? { shopId: input.shopId } : {}),
        ...(input.environment ? { environment: input.environment } : {}),
      },
      action: {
        capability: input.capability,
        ...(input.grant ? { grant: input.grant } : {}),
        ...(input.tabId ? { tabId: input.tabId } : {}),
        ...(input.redactedTarget ? { redactedTarget: input.redactedTarget } : {}),
      },
      outcome: input.outcome,
      ...(input.wouldDeny ? { wouldDeny: true } : {}),
      errorCode: input.errorCode ?? null,
    });
  }

  private validateDeclaredShopAndEnv(
    projectId: string,
    workspaceId: string | undefined,
    declaredShopId: string | undefined,
    declaredEnvironment: string | undefined,
    mode: 'warn' | 'enforce',
  ): { shopId?: string; environment?: ShopEnvironment; wouldDenyCode?: string } {
    const registry = this.controlPlaneRuntime?.projects;
    const normalizedDeclaredEnv = declaredEnvironment
      ? declaredEnvironment.trim().toLowerCase()
      : undefined;
    if (declaredShopId) {
      const parsedShop = parseShopId(declaredShopId);
      if (!parsedShop) {
        if (mode !== 'enforce') return { wouldDenyCode: 'SHOP_IDENTITY_MISMATCH' };
        throw new CapabilityError(
          'SHOP_IDENTITY_MISMATCH',
          `Declared shopId '${declaredShopId}' is invalid. Expected '<haravan|sapo|shopify|non-shop>:<domain-or-slug>'.`,
          { projectId, declaredShopId },
        );
      }
      let binding;
      if (registry && projectId && projectId !== CONTROL_PLANE_DEFAULT_PROJECT_ID && projectId !== 'default-project') {
        try {
          binding = registry.findShopBinding(projectId, parsedShop.shopId);
        } catch {
          binding = undefined;
        }
      }
      if (!binding || (binding.workspaceId && workspaceId && binding.workspaceId !== workspaceId)) {
        // Warn mode never stamps an unbound shop as authority; it only records the would-be denial.
        if (mode !== 'enforce') return { wouldDenyCode: 'SHOP_IDENTITY_MISMATCH' };
        throw new CapabilityError(
          'SHOP_IDENTITY_MISMATCH',
          `Declared shop '${parsedShop.shopId}' is not bound to project '${projectId}'. ` +
            `Khai báo binding bằng lệnh: node scripts/antifan-project-binding.mjs set --project ${projectId} --shop ${parsedShop.shopId}`,
          { projectId, workspaceId, declaredShopId: parsedShop.shopId, boundWorkspaceId: binding?.workspaceId },
        );
      }
      const authoritativeEnv = effectiveShopEnvironment(binding);
      if (normalizedDeclaredEnv && normalizedDeclaredEnv !== authoritativeEnv) {
        if (mode === 'enforce') {
          throw new CapabilityError(
            'ENVIRONMENT_MISMATCH',
            `Declared environment '${declaredEnvironment}' conflicts with binding environment '${authoritativeEnv}' for shop '${binding.shopId}'.`,
            { projectId, shopId: binding.shopId, declaredEnvironment, expectedEnvironment: authoritativeEnv },
          );
        }
        return {
          shopId: binding.shopId,
          environment: authoritativeEnv,
          wouldDenyCode: 'ENVIRONMENT_MISMATCH',
        };
      }
      return {
        shopId: binding.shopId,
        environment: authoritativeEnv,
      };
    }

    if (registry && projectId && projectId !== CONTROL_PLANE_DEFAULT_PROJECT_ID && projectId !== 'default-project') {
      try {
        const bindings = registry.getShopBindings(projectId);
        if (bindings.length === 1) {
          const sole = bindings[0]!;
          const authoritativeEnv = effectiveShopEnvironment(sole);
          if (normalizedDeclaredEnv && normalizedDeclaredEnv !== authoritativeEnv) {
            if (mode === 'enforce') {
              throw new CapabilityError(
                'ENVIRONMENT_MISMATCH',
                `Declared environment '${declaredEnvironment}' conflicts with binding environment '${authoritativeEnv}' for shop '${sole.shopId}'.`,
                { projectId, shopId: sole.shopId, declaredEnvironment, expectedEnvironment: authoritativeEnv },
              );
            }
            return {
              shopId: sole.shopId,
              environment: authoritativeEnv,
              wouldDenyCode: 'ENVIRONMENT_MISMATCH',
            };
          }
          return {
            shopId: sole.shopId,
            environment: authoritativeEnv,
          };
        }
      } catch {}
    }

    return {};
  }
  public setCloseAdmission(admission?: PageCloseAdmission): void {
    this.closeAdmission = admission;
  }
  /**
   * Installs the mint-routing seam: which window's host an agent tab is created on and
   * which capsule it is stamped with. Optional only for standalone/test instances; the
   * app wires it so a `project:<id>` terminal's anchor never lands in another window's
   * host or under the process-wide ambient capsule.
   */
  public setMintHostResolver(resolver?: BridgeMintHostResolver): void {
    this.mintHostResolver = resolver;
  }

  /**
   * Installs the first-pairing project seam. Called with a pairing client's cwd when that cwd
   * matched no open project; the app creates (or reopens) the capsule/project/workspace for it
   * and surfaces the project window. Gated by the caller: only clients that opt in (an agent
   * MCP launcher) trigger it, so an arbitrary cwd never mints a project.
   */
  public setWorkspaceBootstrap(
    bootstrap?: (cwd: string) => Promise<{ projectId: string; workspaceId: string } | null>,
  ): void {
    this.workspaceBootstrap = bootstrap;
  }

  /**
   * Direct-RPC operations (switchTab/closeTab/getDOM/captureScreenshot/evalJS) act
   * on the window's host that OWNS the target tab — a mint can land a tab on a
   * different window than the bootstrap one, so `this.tabHost` alone answers
   * TARGET_CLOSED (or worse, a foreign window's active-tab data) for foreign-owned
   * tabs. Unset → single-window behavior (construction host).
   */
  private tabHostResolver?: (tabId: string) => NativeTabHost | undefined;
  public setTabHostResolver(resolver?: (tabId: string) => NativeTabHost | undefined): void {
    this.tabHostResolver = resolver;
  }

  /**
   * Whether an agent still holds a terminal, as Main's tab directory answers it: a live affinity in
   * ANY window, or the still-open tab named by the shell's `agent:` owner key. The user plane must
   * not reach such a shell. Unset → the construction host's affinity map only, which misses
   * another window's agents and a shell whose tab was evicted from the affinity map.
   */
  private agentTerminalHold?: (terminalId: string) => boolean;
  public setAgentTerminalHold(hold?: (terminalId: string) => boolean): void {
    this.agentTerminalHold = typeof hold === 'function' ? hold : undefined;
  }

  private agentHoldsTerminal(terminalId: string): boolean {
    if (this.agentTerminalHold) return this.agentTerminalHold(terminalId);
    if (typeof this.tabHost.getTerminalAgentAffinity !== 'function') return false;
    return this.tabHost.getTerminalAgentAffinity(terminalId)?.status === 'alive';
  }

  private getLiveTabUrl(tabId?: string, host?: NativeTabHost): string | undefined {
    if (!tabId) return undefined;
    const targetHost = host ?? this.hostForRpcTab(tabId);
    const withGetTabUrl = targetHost as unknown as { getTabUrl?: (id: string) => unknown };
    if (typeof withGetTabUrl.getTabUrl === 'function') {
      try {
        const direct = withGetTabUrl.getTabUrl(tabId);
        if (typeof direct === 'string' && direct.trim().length > 0) {
          return direct.trim();
        }
      } catch {}
    }
    if (typeof targetHost.getTabList === 'function') {
      try {
        const match = targetHost.getTabList().find((t) => t?.id === tabId);
        if (typeof match?.url === 'string' && match.url.trim().length > 0) {
          return match.url.trim();
        }
      } catch {}
    }
    return undefined;
  }

  private wireAttachmentTabUrlResolver(): void {
    const resolver = (tabId: string) => this.getLiveTabUrl(tabId);
    for (const reg of [this.attachmentRegistry, this.controlPlaneRuntime?.runs?.attachments]) {
      if (reg && typeof reg.setTabUrlResolver === 'function' && !reg.hasTabUrlResolver?.()) {
        reg.setTabUrlResolver(resolver);
      }
    }
  }

  /** The owning host for a known tab id, or the construction host when unresolvable/absent. */
  private hostForRpcTab(tabId?: string): NativeTabHost {
    if (tabId && this.tabHostResolver) {
      const owner = this.tabHostResolver(tabId);
      if (owner) return owner;
    }
    return this.tabHost;
  }

  private isPersonalOwnerHost(host?: NativeTabHost | null): boolean {
    if (!host) return false;
    const h = host as unknown as {
      isPersonalOwnerHost?: () => boolean;
      getProjectId?: () => string | undefined;
      getCapsuleId?: () => string | undefined;
      getPartition?: () => string | undefined;
    };
    if (typeof h.isPersonalOwnerHost === 'function' && h.isPersonalOwnerHost()) return true;
    const pid = typeof h.getProjectId === 'function' ? h.getProjectId() : undefined;
    if (pid && (isPersonalOwnerProjectId(pid) || this.controlPlaneRuntime?.projects?.isPersonalOwnerProject?.(pid))) {
      return true;
    }
    const cid = typeof h.getCapsuleId === 'function' ? h.getCapsuleId() : undefined;
    if (cid && isPersonalOwnerCapsuleId(cid)) return true;
    const part = typeof h.getPartition === 'function' ? h.getPartition() : undefined;
    return isPersonalOwnerPartition(part);
  }

  private isPersonalOwnerTabRpc(tabId?: string | null, hostHint?: NativeTabHost): boolean {
    if (!tabId) return false;
    const host = hostHint ?? this.hostForRpcTab(tabId);
    if (this.isPersonalOwnerHost(host)) return true;
    const canonicalTabId = resolveCanonicalHostTabId(host, tabId);
    const h = host as unknown as {
      isPersonalOwnerTab?: (id: string) => boolean;
      getTabCapsuleId?: (id: string) => string | undefined;
    };
    if (typeof h.isPersonalOwnerTab === 'function' && (h.isPersonalOwnerTab(canonicalTabId) || h.isPersonalOwnerTab(tabId))) {
      return true;
    }
    const cid = typeof h.getTabCapsuleId === 'function'
      ? (h.getTabCapsuleId(canonicalTabId) ?? h.getTabCapsuleId(tabId))
      : undefined;
    if (cid && isPersonalOwnerCapsuleId(cid)) return true;
    const row = typeof host.getTabList === 'function'
      ? (host.getTabList().find((t) => t?.id === canonicalTabId || t?.id === tabId) as (AntiFanTab & { partition?: string }) | undefined)
      : undefined;
    if (row) {
      if (
        (row.projectId && (isPersonalOwnerProjectId(row.projectId) || this.controlPlaneRuntime?.projects?.isPersonalOwnerProject?.(row.projectId))) ||
        isPersonalOwnerCapsuleId(row.capsuleId) ||
        isPersonalOwnerPartition(row.partition)
      ) {
        return true;
      }
    }
    try {
      const sess = typeof host.getTabSession === 'function' ? host.getTabSession(canonicalTabId) : undefined;
      if (isPersonalOwnerSession(sess)) return true;
    } catch {}
    return false;
  }

  private resolveVisibleRpcTabList(host: NativeTabHost = this.tabHost): AntiFanTab[] {
    if (this.isPersonalOwnerHost(host)) return [];
    const list = typeof host.getTabList === 'function' ? host.getTabList() : [];
    return list.filter((tab) => !this.isPersonalOwnerTabRpc(tab?.id, host));
  }

  private enforceDirectRpcForMeLock(
    method: string,
    params: Record<string, unknown>,
    opts?: {
      tabId?: string;
      host?: NativeTabHost;
      projectId?: string;
      capsuleId?: string;
      attachmentId?: string;
      skipApprovalPrompt?: boolean;
    },
  ): void {
    const rawHost = opts?.host ?? (opts?.tabId ? this.hostForRpcTab(opts.tabId) : undefined);
    const canonicalOptTabId = opts?.tabId ? resolveCanonicalHostTabId(rawHost, opts.tabId) : undefined;
    const resolvedHost = opts?.host ?? (canonicalOptTabId ? this.hostForRpcTab(canonicalOptTabId) : rawHost);
    const extraProjectId = opts?.projectId ?? (this.isPersonalOwnerHost(resolvedHost) ? PERSONAL_OWNER_PROJECT_ID : undefined);
    const scopedParams: Record<string, unknown> = {
      ...params,
      ...(canonicalOptTabId ? { tabId: canonicalOptTabId } : {}),
      ...(extraProjectId ? { projectId: extraProjectId } : {}),
      ...(opts?.capsuleId ? { capsuleId: opts.capsuleId } : {}),
    };
    enforceAgentCapabilityAccess({
      capabilityName: method,
      params: scopedParams,
      context: opts?.attachmentId ? { attachmentId: opts.attachmentId } : undefined,
      lockService: this.personalOwnerLock,
      skipApprovalPrompt: opts?.skipApprovalPrompt,
      resolveTabOwnership: (tid) => {
        const h = opts?.host ?? this.hostForRpcTab(tid);
        const canonicalId = resolveCanonicalHostTabId(h, tid);
        const resolved = resolveTabOwnershipFromHost(canonicalId, h, {
          isPersonalOwnerSession,
          isPersonalOwnerProjectIdOrRecord: (pid) =>
            Boolean(pid && (isPersonalOwnerProjectId(pid) || this.controlPlaneRuntime?.projects?.isPersonalOwnerProject?.(pid))),
        });
        if (!resolved) return undefined;
        const row = typeof h.getTabList === 'function'
          ? (h.getTabList().find((t) => t?.id === canonicalId) as (AntiFanTab & { partition?: string }) | undefined)
          : undefined;
        const isPersonal = resolved.personalOwnerOnly === true || this.isPersonalOwnerTabRpc(canonicalId, h);
        const partition = resolved.partition
          ?? (isPersonal ? PERSONAL_OWNER_PARTITION : row?.partition);
        if (!isPersonal && !row) return undefined;
        return {
          ...resolved,
          ...(partition ? { partition } : {}),
          personalOwnerOnly: isPersonal,
        };
      },
      getTabDisplayHint: (tid) => resolveTabDisplayHintFromHost(tid, opts?.host ?? this.hostForRpcTab(tid)),
      isPersonalOwnerProject: (pid) =>
        isPersonalOwnerProjectId(pid) || Boolean(this.controlPlaneRuntime?.projects?.isPersonalOwnerProject?.(pid)),
    });
  }

  /**
   * Hash of the on-disk MCP proxy script this build ships. The proxy sends the
   * digest of the bytes it loaded at spawn; a mismatch flags a proxy that
   * predates the running build. The digest is cached against the file's mtime
   * and size, and a file modified within the last two seconds is always
   * re-read, because two edits inside one filesystem tick with equal length
   * are indistinguishable by stat alone. A transient read failure degrades
   * silently to undefined and is never cached, so the next exchange measures
   * the file as it is then.
   */
  private proxyHashCache: { mtimeMs: number; size: number; hash: string } | undefined;

  private expectedProxyBuildHash(): string | undefined {
    try {
      const appRoot = app && typeof app.getAppPath === 'function' ? app.getAppPath() : process.cwd();
      const scriptPath = path.join(appRoot, 'scripts', 'antifan-omp-mcp.cjs');
      const stat = fs.statSync(scriptPath);
      const cached = this.proxyHashCache;
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.hash;
      const content = fs.readFileSync(scriptPath);
      const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
      this.proxyHashCache = Date.now() - stat.mtimeMs < 2000 ? undefined : { mtimeMs: stat.mtimeMs, size: stat.size, hash };
      return hash;
    } catch {
      return undefined;
    }
  }
  public async rotateToken(): Promise<string> {
    this.token = this.resolveMasterToken();

    // Terminate existing master-token WebSocket connections while preserving attachment-scoped clients
    for (const client of Array.from(this.clients)) {
      if (!this.socketAttachmentIds.has(client)) {
        try {
          client.close(4001, 'Bridge token rotated: connection invalidated');
        } catch {}
        this.clients.delete(client);
      }
    }

    // Rotation invalidates all derived grants (mobile + extension) — no stale
    // scoped credential may outlive the master secret that minted it.
    for (const grant of this.mobileGrants.values()) {
      grant.revoked = true;
    }
    for (const grant of this.extensionGrants.values()) {
      grant.revoked = true;
    }

    // Discovery metadata write carries DACL spawns; awaited last so callers that
    // await rotateToken observe the persisted file, while the synchronous
    // invalidation above is already visible to non-awaiting callers.
    await this.persistBridgeInfo();
    return this.token;
  }

  private resolveMasterToken(): string {
    const injected = process.env.ANTIFAN_BENCHMARK === '1' ? process.env.ANTIFAN_BRIDGE_TOKEN : undefined;
    if (typeof injected === 'string' && injected.length >= 16) return injected;
    return randomUUID();
  }

  public revokeMobileGrant(token: string): boolean {
    const grant = this.mobileGrants.get(token);
    if (!grant) return false;
    grant.revoked = true;
    return true;
  }

  public revokeExtensionGrant(token: string): boolean {
    const grant = this.extensionGrants.get(token);
    if (!grant) return false;
    grant.revoked = true;
    return true;
  }

  public async setLanOptIn(optIn: boolean): Promise<void> {
    const next = Boolean(optIn);
    if (next === this.lanOptIn) return;
    this.lanOptIn = next;
    if (this.httpServer && this.httpServer.listening) {
      await this.rebindListener();
    }
  }

  public isLanOptIn(): boolean {
    return this.lanOptIn;
  }

  /** Bind host: loopback unless LAN opt-in is enabled (opt-in must not silently leave the port on the LAN). */
  private effectiveBindHost(): string {
    return this.lanOptIn ? '0.0.0.0' : '127.0.0.1';
  }

  private async rebindListener(): Promise<void> {
    const port = this.port;
    const targetHost = this.effectiveBindHost();
    const oldServer = this.httpServer;
    const oldWss = this.wss;
    this.httpServer = null;
    this.wss = null;
    this.listening = false;
    const conns = new Set<WebSocket>();
    if (oldWss) {
      oldWss.clients.forEach((c) => conns.add(c));
    }
    try {
      if (oldServer) {
        oldServer.removeAllListeners('error');
        oldServer.close();
      }
    } catch {}
    await new Promise<void>((r) => setTimeout(r, 50));
    // Close surviving sockets after the old listener is gone.
    for (const c of conns) {
      try { c.close(4001, 'Bridge listener rebound'); } catch {}
    }

    const handler = this.createHttpHandler();
    const newServer = http.createServer(handler);
    const newWss = createBridgeWebSocketServer(newServer);
    this.httpServer = newServer;
    this.wss = newWss;
    this.setupWssEvents();

    await new Promise<void>((resolve, reject) => {
      newServer.once('error', (err: NodeJS.ErrnoException) => {
        this.listening = false;
        this.recordBridgeFailure('LISTEN_REBIND_FAILED', 'bridge listener rebind failed');
        reject(err);
      });
      newServer.listen(port, targetHost, () => {
        const address = newServer.address();
        if (address && typeof address === 'object') {
          this.port = address.port;
        }
        this.listening = true;
        void this.persistBridgeInfo();
        emitBridgeHealthChanged();
        resolve();
      });
    });
  }

  public issuePairingCode(options: {
    clientClass: 'mcp' | 'mobile';
    clientId?: string;
    requestedGrantCeiling?: string;
    ttlMs?: number;
    attemptBudget?: number;
  }): { code: string; expiresAt: number; codeHash: string } {
    this.pruneExpiredPairingsAndGrants();
    const code = crypto.randomBytes(16).toString('hex');
    const codeHash = hashSecret(code);
    const now = Date.now();
    const ttlMs = typeof options.ttlMs === 'number' ? Math.max(10_000, options.ttlMs) : 300_000;
    const record: PairingRecord = {
      codeHash,
      clientClass: options.clientClass,
      clientId: options.clientId,
      requestedGrantCeiling: options.requestedGrantCeiling,
      ttlMs,
      createdAt: now,
      expiresAt: now + ttlMs,
      consumed: false,
      revoked: false,
      attemptBudget: options.attemptBudget ?? 3,
      failedAttempts: 0,
    };
    this.pairingStore.set(codeHash, record);
    return { code, expiresAt: record.expiresAt, codeHash };
  }

  public getMobileGrant(token: string): MobileSessionGrant | null {
    if (!token) return null;
    const grant = this.mobileGrants.get(token);
    if (!grant || grant.revoked) return null;
    if (Date.now() > grant.expiresAt) return null;
    return grant;
  }

  public pruneExpiredPairingsAndGrants(): void {
    const now = Date.now();
    for (const [hash, record] of this.pairingStore.entries()) {
      if (now > record.expiresAt + 60_000 || record.consumed || record.revoked) {
        this.pairingStore.delete(hash);
      }
    }
    for (const [token, grant] of this.mobileGrants.entries()) {
      if (now > grant.expiresAt + 60_000 || grant.revoked) {
        this.mobileGrants.delete(token);
      }
    }
  }

  public replenishPairingQueue(): Promise<void> {
    // Concurrent callers (ctor warm-up, claim-triggered refills, the HTTP
    // challenge handler) share one in-flight replenish instead of spawning
    // duplicate icacls/powershell batches. A flight computes its deficit when it
    // starts, and its challenge files become claimable at the rename while it
    // still awaits the final DACL batch — so a claim landing in that window must
    // not just join it: the flight would settle one short and nothing would
    // refill until another consumer asked. The request is recorded instead and
    // the running flight makes one more pass, coalescing every claim it saw.
    if (this.pairingReplenishInFlight) {
      this.pairingReplenishRerun = true;
      return this.pairingReplenishInFlight;
    }
    this.pairingReplenishInFlight = (async () => {
      do {
        this.pairingReplenishRerun = false;
        await this.replenishPairingQueueNow();
      } while (this.pairingReplenishRerun && !this.isDisposed);
    })().finally(() => {
      this.pairingReplenishInFlight = null;
      this.pairingReplenishRerun = false;
    });
    return this.pairingReplenishInFlight;
  }

  private async replenishPairingQueueNow(): Promise<void> {
    if (this.isDisposed) return;
    if (!fs.existsSync(this.pairingQueueDir)) {
      fs.mkdirSync(this.pairingQueueDir, { recursive: true });
      if (process.platform === 'win32') {
        try {
          const sid = await resolveCurrentUserSid();
          await enforceProtectedDirectoryDacl(this.pairingQueueDir, sid);
        } catch {}
      }
    }

    if (this.isDisposed) return;
    let existing: string[];
    try {
      existing = await fs.promises.readdir(this.pairingQueueDir);
    } catch (err) {
      // The queue dir can vanish mid-replenish when dispose() runs during an
      // in-flight async refill; that teardown race is not a real failure.
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw err;
    }
    const now = Date.now();
    const verdicts = await Promise.all(existing.filter((file) => file.endsWith('.json')).map(async (file) => {
      const filePath = path.join(this.pairingQueueDir, file);
      try {
        const data = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
        if (data && data.code && data.expiresAt && now <= data.expiresAt) return true;
      } catch {
        // corrupt or half-written: purged below
      }
      await fs.promises.unlink(filePath).catch(() => {});
      return false;
    }));
    let activeCount = 0;
    for (const live of verdicts) if (live) activeCount++;
    if (this.isDisposed) return;

    const needed = Math.max(0, 16 - activeCount);
    const itemsToWrite: Array<{ targetPath: string; content: string }> = [];
    for (let i = 0; i < needed; i++) {
      const pairing = this.issuePairingCode({
        clientClass: 'mcp',
        ttlMs: 600_000,
      });
      const challengeId = randomUUID();
      const challengeData = {
        challengeId,
        code: pairing.code,
        clientClass: 'mcp',
        expiresAt: pairing.expiresAt,
        port: this.port,
        host: this.host,
        pid: process.pid,
      };
      const challengePath = path.join(this.pairingQueueDir, `challenge-${challengeId}.json`);
      itemsToWrite.push({
        targetPath: challengePath,
        content: JSON.stringify(challengeData, null, 2),
      });
    }
    if (itemsToWrite.length > 0 && !this.isDisposed) {
      await this.atomicWriteManyWithDacl(itemsToWrite);
    }
  }

  public async claimPairingChallenge(clientClass: 'mcp' | 'mobile' = 'mcp'): Promise<{ code: string; expiresAt: number; challengeId?: string } | null> {
    try {
      if (!fs.existsSync(this.pairingQueueDir)) {
        try {
          await this.replenishPairingQueue();
        } catch {}
      }
      if (!fs.existsSync(this.pairingQueueDir)) return null;

      for (let attempt = 0; attempt < 2; attempt++) {
        const files = fs.readdirSync(this.pairingQueueDir).filter(f => f.startsWith('challenge-') && f.endsWith('.json'));
        if (files.length === 0) {
          try {
            await this.replenishPairingQueue();
          } catch {}
          continue;
        }
        const now = Date.now();
        let hasExpiredOrCorrupt = false;
        for (const file of files) {
          const filePath = path.join(this.pairingQueueDir, file);
          let raw: string;
          try {
            raw = fs.readFileSync(filePath, 'utf8');
          } catch {
            continue;
          }
          let data: { code?: string; expiresAt?: number; clientClass?: string; challengeId?: string } | null = null;
          try {
            data = JSON.parse(raw) as { code?: string; expiresAt?: number; clientClass?: string; challengeId?: string };
          } catch {
            try { fs.unlinkSync(filePath); } catch {}
            hasExpiredOrCorrupt = true;
            continue;
          }

          if (!data || !data.code || typeof data.expiresAt !== 'number' || now > data.expiresAt) {
            try { fs.unlinkSync(filePath); } catch {}
            hasExpiredOrCorrupt = true;
            continue;
          }

          // Verify clientClass BEFORE unlinking/claiming so other client classes are not destroyed
          if (clientClass && data.clientClass && data.clientClass !== clientClass) {
            continue;
          }

          // Atomic claim via unique rename
          const claimPath = path.join(this.pairingQueueDir, `${file}.claimed.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`);
          try {
            fs.renameSync(filePath, claimPath);
          } catch {
            // Raced with another process
            continue;
          }
          try {
            fs.unlinkSync(claimPath);
          } catch {}

          // A challenge file may outlive the process that minted it: the queue directory
          // is shared across restarts, while the code registry is per-instance. The code
          // is a same-user bearer credential carrying its own expiry, so adopt it into
          // this instance instead of handing out a code that exchange rejects as
          // PAIRING_CODE_NOT_FOUND.
          const codeHash = hashSecret(data.code);
          if (!this.pairingStore.has(codeHash)) {
            this.pairingStore.set(codeHash, {
              codeHash,
              clientClass: data.clientClass === 'mobile' ? 'mobile' : 'mcp',
              ttlMs: Math.max(10_000, data.expiresAt - now),
              createdAt: now,
              expiresAt: data.expiresAt,
              consumed: false,
              revoked: false,
              attemptBudget: 3,
              failedAttempts: 0,
            });
          }

          setImmediate(() => {
            void this.replenishPairingQueue().catch((err) => {
              console.warn('[antifan] Background replenishPairingQueue failed:', err);
            });
          });
          return { code: data.code, expiresAt: data.expiresAt, challengeId: data.challengeId };
        }

        if (hasExpiredOrCorrupt) {
          try {
            await this.replenishPairingQueue();
          } catch {}
        } else {
          break;
        }
      }
    } catch {}
    return null;
  }
  private async atomicWriteManyWithDacl(items: Array<{ targetPath: string; content: string }>): Promise<void> {
    if (!items || items.length === 0) return;
    // A write queued before dispose() must not land afterwards: the final 'down'
    // record and `unlinkDiscoveryIfOwned` already ran, so a late bridge-info or
    // pairing write would resurrect a stale record the teardown just removed.
    if (this.isDisposed) return;
    const prepared: Array<{ targetPath: string; content: string; tempPath: string }> = [];
    for (const item of items) {
      const parentDir = path.dirname(item.targetPath);
      if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true });
      }
      const tempPath = path.join(
        parentDir,
        `.${path.basename(item.targetPath)}.tmp.${Date.now()}-${Math.random().toString(16).slice(2)}`
      );
      // Create empty temp file first and lock DACL before writing sensitive secret payload
      fs.writeFileSync(tempPath, '', { encoding: 'utf8', mode: 0o600 });
      prepared.push({ targetPath: item.targetPath, content: item.content, tempPath });
    }

    try {
      // Apply protected DACL to all empty temp files in ONE batched call before writing content
      await applyProtectedPathsDaclBridge(prepared.map((p) => p.tempPath));

      // Write content and atomic rename with fallback
      if (this.isDisposed) return; // dispose() raced the DACL batch: drop, never resurrect
      for (const p of prepared) {
        fs.writeFileSync(p.tempPath, p.content, { encoding: 'utf8', mode: 0o600 });
        try {
          fs.renameSync(p.tempPath, p.targetPath);
        } catch {
          // Windows rename fallback: apply protected DACL to target BEFORE writing content
          try {
            if (!fs.existsSync(p.targetPath)) {
              fs.writeFileSync(p.targetPath, '', { encoding: 'utf8', mode: 0o600 });
            }
            await applyProtectedPathsDaclBridge([p.targetPath]);
            fs.writeFileSync(p.targetPath, p.content, { encoding: 'utf8', mode: 0o600 });
            try {
              fs.unlinkSync(p.tempPath);
            } catch {}
          } catch (fallbackErr) {
            try { fs.unlinkSync(p.targetPath); } catch {}
            try { fs.unlinkSync(p.tempPath); } catch {}
            throw fallbackErr;
          }
        }
      }

      // Verify and enforce protected DACL on all final target files in ONE batched call.
      // A target is claimable from its rename onward, so a consumer can delete it
      // before or during this batch. It carried the protected DACL as a temp file, so a
      // vanished target needs no re-verify. A mid-batch deletion surfaces as a missing-file
      // error, a stat ENOENT or a failed PowerShell repair, so the retry criterion is the
      // evidence itself: re-batch only when the survivor set shrank during the attempt;
      // any other failure is real. Each retry drops at least one path, so the loop is bounded.
      let survivors = prepared.map((p) => p.targetPath).filter((t) => fs.existsSync(t));
      for (;;) {
        try {
          await applyProtectedPathsDaclBridge(survivors);
          break;
        } catch (verifyErr) {
          const remaining = survivors.filter((t) => fs.existsSync(t));
          if (remaining.length === survivors.length) throw verifyErr;
          survivors = remaining;
        }
      }
    } catch (err) {
      // dispose() deletes the queue dir while an async write is in flight; the
      // failure then surfaces as a Node ENOENT or as the PowerShell DACL helper's
      // "Path does not exist". Nothing reads a disposed queue, so neither is a
      // real write failure.
      if (!this.isDisposed) {
        throw err;
      }
    } finally {
      // Ensure any leftover temp files are cleaned up if an error occurred
      for (const p of prepared) {
        if (fs.existsSync(p.tempPath)) {
          try { fs.unlinkSync(p.tempPath); } catch {}
        }
      }
      // Best-effort sweep of aged orphaned `.tmp.*` siblings left by crashed runs.
      const seenTargets = new Set<string>();
      for (const item of items) {
        if (seenTargets.has(item.targetPath)) continue;
        seenTargets.add(item.targetPath);
        cleanupStaleAtomicTempFiles(item.targetPath);
      }
    }
  }

  public getRemoteConnectionInfo(): {
    port: number;
    lanIps: string[];
    urls: string[];
    primaryUrl: string;
    qrSvg: string;
    pairingCode: string;
    pairingExpiresAt: number;
    lanOptIn: boolean;
    firewallGuidance: string;
  } {
    const lanIps = getLocalLanIps();
    const effectiveIps = this.lanOptIn ? lanIps : ['127.0.0.1'];
    const urls = effectiveIps.map(ip => `http://${ip}:${this.port}/mobile`);
    const primaryUrl = urls[0] || `http://127.0.0.1:${this.port}/mobile`;
    const qrSvg = generateQrSvg(primaryUrl);
    const pairing = this.issuePairingCode({
      clientClass: 'mobile',
      ttlMs: 300_000,
    });
    const firewallGuidance = this.lanOptIn
      ? `LAN access is enabled. Ensure Windows Firewall permits inbound TCP traffic on port ${this.port}.`
      : `Mobile remote is restricted to loopback (127.0.0.1). Enable LAN opt-in in settings to allow devices on your Wi-Fi network.`;

    return {
      port: this.port,
      lanIps: effectiveIps,
      urls,
      primaryUrl,
      qrSvg,
      pairingCode: pairing.code,
      pairingExpiresAt: pairing.expiresAt,
      lanOptIn: this.lanOptIn,
      firewallGuidance,
    };
  }

  private isAllowedHostHeader(host: string | undefined): boolean {
    if (this.lanOptIn) return true;
    if (!host) return false;
    let hostname: string;
    try {
      hostname = new URL(`http://${host}`).hostname;
    } catch {
      return false;
    }
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  }

  private createHttpHandler(): (req: http.IncomingMessage, res: http.ServerResponse) => void {
    const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
      if (!this.isAllowedHostHeader(req.headers.host)) {
        res.writeHead(421, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'HOST_NOT_ALLOWED', message: 'The Host header must name the loopback listener.' }));
        return;
      }
      const host = req.headers.host || `127.0.0.1:${this.port}`;
      const reqUrl = new URL(req.url || '/', `http://${host}`);
      const pathname = reqUrl.pathname;
      // 1. Strict Query Parameter Prohibition (SECRETS_IN_URL_FORBIDDEN)
      if (reqUrl.searchParams.has('token') || reqUrl.searchParams.has('secret') || reqUrl.searchParams.has('code') || (reqUrl.search && /token=|secret=|code=/i.test(reqUrl.search))) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: SECRETS_IN_URL_FORBIDDEN - Tokens in URL query string are strictly prohibited' }));
        return;
      }

      // 2. Loopback-by-default boundary enforcement
      const remoteIp = req.socket.remoteAddress || '';
      const isLoopback = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
      if (!this.lanOptIn && !isLoopback && pathname !== '/favicon.ico') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'LAN_ACCESS_FORBIDDEN', message: 'LAN access is disabled. Enable LAN opt-in in desktop settings.' }));
        return;
      }

      const clientToken = extractAuthToken(req);
      const isBridgeToken = Boolean(clientToken && tokensEqual(clientToken, this.token));
      const verifiedAttachmentId = clientToken ? (this.attachmentRegistry?.verifyConnectionToken(clientToken) ?? null) : null;
      const verifiedMobileGrant = clientToken ? this.getMobileGrant(clientToken) : null;
      const extensionGrantLookup = clientToken ? this.getExtensionGrant(clientToken) : null;
      const isExpiredGrant = Boolean(extensionGrantLookup?.isExpired);
      const verifiedExtensionGrant = extensionGrantLookup && !extensionGrantLookup.isExpired ? extensionGrantLookup.grant : null;
      const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
      let isAllowedOrigin = false;
      if (rawOrigin) {
        if (rawOrigin.startsWith('chrome-extension://')) {
          isAllowedOrigin = isAuthorizedCompanionOrigin(rawOrigin);
        } else {
          try {
            const parsedOrigin = new URL(rawOrigin);
            isAllowedOrigin = parsedOrigin.hostname === 'localhost' || parsedOrigin.hostname === '127.0.0.1';
          } catch {
            isAllowedOrigin = false;
          }
        }
      }
      if (req.method === 'OPTIONS') {
        if (pathname === '/api/cookies/import' && rawOrigin && !isAllowedOrigin) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'FORBIDDEN_ORIGIN', message: 'Cross-origin requests from unauthorized origins are forbidden.' }));
          return;
        }
        const preflightHeaders: Record<string, string> = {
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-antifan-attachment-secret',
        };
        if (isAllowedOrigin) {
          preflightHeaders['Access-Control-Allow-Origin'] = rawOrigin;
        }
        res.writeHead(204, preflightHeaders);
        res.end();
        return;
      }

      if (pathname === '/api/pairing/exchange' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        let size = 0;
        const MAX_BODY_SIZE = 64 * 1024;
        let isTooLarge = false;

        req.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_BODY_SIZE) {
            isTooLarge = true;
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE', message: 'Pairing payload exceeds maximum allowed size' }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });

        req.on('end', async () => {
          if (isTooLarge) return;
          const responseHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
          if (isAllowedOrigin) responseHeaders['Access-Control-Allow-Origin'] = rawOrigin;

          let pairingActorForAudit: McpAuditEvent['actor'] | undefined;
          let pairingProjectIdForAudit: string | undefined;
          let pairingWorkspaceIdForAudit: string | undefined;
          let pairingShopIdForAudit: string | undefined;
          let pairingEnvForAudit: ShopEnvironment | undefined;
          let pairingGrantForAudit: string | undefined;
          let pairingTabIdForAudit: string | undefined;
          let pairingClientClassForAudit: string | undefined;

          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            const { code, clientClass, clientId, requestedGrant } = data;
            const rawOwnerPid = data.ownerPid ?? data.boundPid;
            const pairingOwnerPid = typeof rawOwnerPid === 'number' && Number.isInteger(rawOwnerPid) && rawOwnerPid > 0
              ? rawOwnerPid
              : undefined;
            pairingClientClassForAudit = typeof clientClass === 'string' ? clientClass : undefined;
            const nonEmptyStr = (v: unknown): string | undefined =>
              typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
            const auditTerminalSessionId = nonEmptyStr(data.terminalSessionId);
            pairingActorForAudit = this.sanitizeIncomingActor(data.actor, auditTerminalSessionId);
            pairingProjectIdForAudit = nonEmptyStr(data.declaredProjectId) ?? nonEmptyStr(data.projectId);
            pairingWorkspaceIdForAudit = nonEmptyStr(data.declaredWorkspaceId) ?? nonEmptyStr(data.workspaceId);
            pairingShopIdForAudit = nonEmptyStr(data.declaredShopId) ?? nonEmptyStr(data.shopId);
            pairingGrantForAudit = typeof requestedGrant === 'string' ? requestedGrant : undefined;
            pairingTabIdForAudit = nonEmptyStr(data.tabId);

            if (!code || typeof code !== 'string' || !clientClass || typeof clientClass !== 'string') {
              res.writeHead(400, responseHeaders);
              res.end(JSON.stringify({ error: 'INVALID_PAIRING_REQUEST', message: 'Missing required code or clientClass' }));
              return;
            }

            if (clientClass !== 'mcp' && clientClass !== 'mobile') {
              res.writeHead(400, responseHeaders);
              res.end(JSON.stringify({ error: 'INVALID_CLIENT_CLASS', message: "clientClass must be 'mcp' or 'mobile'" }));
              return;
            }

            const trimmedCode = code.trim();
            const codeHash = hashSecret(trimmedCode);
            const record = this.pairingStore.get(codeHash);

            if (!record) {
              this.recordPairingRefusal('PAIRING_CODE_NOT_FOUND');
              res.writeHead(401, responseHeaders);
              res.end(JSON.stringify({ error: 'PAIRING_CODE_NOT_FOUND', message: 'Pairing code not found or invalid' }));
              return;
            }

            if (record.revoked) {
              this.recordPairingRefusal('PAIRING_CODE_REVOKED');
              res.writeHead(403, responseHeaders);
              res.end(JSON.stringify({ error: 'PAIRING_CODE_REVOKED', message: 'Pairing code has been revoked' }));
              return;
            }

            if (record.consumed) {
              this.recordPairingRefusal('PAIRING_CODE_ALREADY_USED');
              res.writeHead(409, responseHeaders);
              res.end(JSON.stringify({ error: 'PAIRING_CODE_ALREADY_USED', message: 'Pairing code has already been consumed (replay rejected)' }));
              return;
            }

            if (Date.now() > record.expiresAt) {
              this.recordPairingRefusal('PAIRING_CODE_EXPIRED');
              res.writeHead(410, responseHeaders);
              res.end(JSON.stringify({ error: 'PAIRING_CODE_EXPIRED', message: 'Pairing code has expired' }));
              return;
            }

            if (record.failedAttempts >= record.attemptBudget) {
              record.revoked = true;
              this.recordPairingRefusal('PAIRING_ATTEMPTS_EXCEEDED');
              res.writeHead(429, responseHeaders);
              res.end(JSON.stringify({ error: 'PAIRING_ATTEMPTS_EXCEEDED', message: 'Pairing code attempt budget exceeded; code revoked' }));
              return;
            }

            if (record.clientClass !== clientClass) {
              record.failedAttempts++;
              this.recordPairingRefusal('PAIRING_CLIENT_CLASS_MISMATCH');
              res.writeHead(403, responseHeaders);
              res.end(JSON.stringify({
                error: 'PAIRING_CLIENT_CLASS_MISMATCH',
                message: `Pairing code intended for client class '${record.clientClass}', received '${clientClass}'`,
              }));
              return;
            }

            if (record.clientId && clientId && record.clientId !== clientId) {
              record.failedAttempts++;
              this.recordPairingRefusal('PAIRING_CLIENT_ID_MISMATCH');
              res.writeHead(403, responseHeaders);
              res.end(JSON.stringify({ error: 'PAIRING_CLIENT_ID_MISMATCH', message: 'Client ID does not match bound pairing record' }));
              return;
            }

            const grantRanks: Record<string, number> = { read: 1, write: 2, execute: 3, eval: 4 };
            // An unknown grant name used to pass straight through to the attachment, where it made
            // every capability invisible: fail-closed, but with nothing to explain why. Refuse it
            // by name so a typo surfaces as a pairing error instead of a mystery POLICY_DENIED.
            if (requestedGrant !== undefined && (typeof requestedGrant !== 'string' || !(requestedGrant in grantRanks))) {
              record.failedAttempts++;
              this.recordPairingRefusal('PAIRING_GRANT_UNKNOWN');
              if (clientClass === 'mcp') {
                this.emitPairingAudit({
                  actor: pairingActorForAudit,
                  projectId: pairingProjectIdForAudit,
                  workspaceId: pairingWorkspaceIdForAudit,
                  shopId: pairingShopIdForAudit,
                  capability: '/api/pairing/exchange',
                  grant: typeof requestedGrant === 'string' ? requestedGrant : String(requestedGrant),
                  tabId: pairingTabIdForAudit,
                  outcome: 'denied',
                  errorCode: 'PAIRING_GRANT_UNKNOWN',
                });
              }
              res.writeHead(400, responseHeaders);
              res.end(JSON.stringify({
                error: 'PAIRING_GRANT_UNKNOWN',
                message: `Requested grant '${String(requestedGrant)}' is not one of ${Object.keys(grantRanks).join(', ')}`,
              }));
              return;
            }
            if (requestedGrant && record.requestedGrantCeiling) {
              const requestedRank = grantRanks[requestedGrant] ?? 99;
              const ceilingRank = grantRanks[record.requestedGrantCeiling] ?? 0;
              if (requestedRank > ceilingRank) {
                record.failedAttempts++;
                this.recordPairingRefusal('PAIRING_GRANT_CEILING_EXCEEDED');
                if (clientClass === 'mcp') {
                  this.emitPairingAudit({
                    actor: pairingActorForAudit,
                    projectId: pairingProjectIdForAudit,
                    workspaceId: pairingWorkspaceIdForAudit,
                    shopId: pairingShopIdForAudit,
                    capability: '/api/pairing/exchange',
                    grant: requestedGrant,
                    tabId: pairingTabIdForAudit,
                    outcome: 'denied',
                    errorCode: 'PAIRING_GRANT_CEILING_EXCEEDED',
                  });
                }
                res.writeHead(403, responseHeaders);
                res.end(JSON.stringify({
                  error: 'PAIRING_GRANT_CEILING_EXCEEDED',
                  message: `Requested grant '${requestedGrant}' exceeds grant ceiling '${record.requestedGrantCeiling}'`,
                }));
                return;
              }
            }

            record.consumed = true;
            record.consumedAt = Date.now();

            if (clientClass === 'mcp') {
              if (!this.attachmentRegistry) {
                res.writeHead(503, responseHeaders);
                res.end(JSON.stringify({ error: 'ATTACHMENT_REGISTRY_UNAVAILABLE', message: 'Attachment registry is not configured' }));
                return;
              }

              const p0Mode = resolveP0IdentityMode();
              const runId = makeControlPlaneId('run');
              const attemptId = makeControlPlaneId('attempt');
              const binding = this.runtimeBindingProvider ? this.runtimeBindingProvider() : undefined;
              const suppliedTabId = nonEmptyStr(data.tabId);
              // Stale-proxy detection: a proxy process survives Desktop restarts and
              // keeps running whatever antifan-omp-mcp.cjs was loaded at spawn. The
              // client sends its own script hash; the bridge echoes the hash of the
              // on-disk script and flags a mismatch so the caller can surface it —
              // a missing hash means an old proxy, which is stale by definition but
              // still pairs (refusing it would orphan every pre-field session).
              const declaredProxyBuild = typeof data.proxyBuild === 'string' ? data.proxyBuild : undefined;
              const expectedProxyBuild = this.expectedProxyBuildHash();
              const proxyStale = declaredProxyBuild === undefined ? undefined : declaredProxyBuild !== expectedProxyBuild;
              if (proxyStale === true) {
                console.warn(
                  `[BridgeServer] MCP proxy build ${declaredProxyBuild} does not match on-disk script ${expectedProxyBuild}: ` +
                    'the proxy was spawned before this build and will keep old dispatch behavior until its session relaunches.'
                );
              }
              const terminalSessionId = nonEmptyStr(data.terminalSessionId);
              const suppliedProjectId = typeof data.projectId === 'string' ? data.projectId.trim() : undefined;
              const suppliedWorkspaceId = typeof data.workspaceId === 'string' ? data.workspaceId.trim() : undefined;
              const staleAnchor = Boolean(suppliedTabId && !this.hostTabExists(suppliedTabId, this.hostForRpcTab(suppliedTabId)));
              // Only the explicit declaration is identity: a plain projectId/workspaceId is the
              // proxy echoing its previous binding (often the default project), not a claim.
              const declaredProjectId = nonEmptyStr(data.declaredProjectId);
              const declaredWorkspaceId = nonEmptyStr(data.declaredWorkspaceId);
              const declaredShopId = nonEmptyStr(data.declaredShopId) ?? nonEmptyStr(data.shopId);
              const declaredEnvironment = nonEmptyStr(data.declaredEnvironment) ?? nonEmptyStr(data.environment);
              const actor = this.sanitizeIncomingActor(data.actor, terminalSessionId);
              const blankScopeSupplied =
                (Object.prototype.hasOwnProperty.call(data, 'projectId') && data.projectId !== undefined && !suppliedProjectId) ||
                (Object.prototype.hasOwnProperty.call(data, 'workspaceId') && data.workspaceId !== undefined && !suppliedWorkspaceId);
              // Resolve the terminal's measured project scope before judging a stale anchor:
              // a live terminal already anchors the caller's project/workspace when the caller
              // omitted projectId/workspaceId on re-pair (explicit blank strings stay refused).
              const pairingTerminalScope = terminalSessionId && typeof this.controlPlaneRuntime?.resolveTerminalScope === 'function'
                ? this.controlPlaneRuntime.resolveTerminalScope(terminalSessionId)
                : undefined;
              const hasMeasuredTerminalScope = pairingTerminalScope?.kind === 'measured';
              if (staleAnchor && (blankScopeSupplied || !terminalSessionId || !this.controlPlaneRuntime || (!hasMeasuredTerminalScope && (!suppliedProjectId || !suppliedWorkspaceId)))) {
                throw new CapabilityError('TARGET_STALE', 'Pairing anchor tab is not live in this bridge');
              }

              if (declaredProjectId) {
                if (declaredProjectId === CONTROL_PLANE_DEFAULT_PROJECT_ID || declaredProjectId === 'default-project') {
                  throw new CapabilityError(
                    'PROJECT_IDENTITY_REQUIRED',
                    buildProjectIdentityRequiredMessage('Default placeholder projectId cannot be used for explicit pairing'),
                    { declaredProjectId },
                  );
                }
                if (this.controlPlaneRuntime?.projects) {
                  const openExists = this.controlPlaneRuntime.projects.listProjects().some(
                    (proj) => proj.id === declaredProjectId && proj.state === 'open',
                  );
                  if (!openExists) {
                    throw new CapabilityError(
                      'PROJECT_IDENTITY_REQUIRED',
                      buildProjectIdentityRequiredMessage(`Project '${declaredProjectId}' does not exist in ProjectRegistry or is closed`, { projectId: declaredProjectId }),
                      { declaredProjectId },
                    );
                  }
                } else if (binding?.projectId && declaredProjectId !== binding.projectId) {
                  throw new CapabilityError(
                    'PROJECT_IDENTITY_REQUIRED',
                    buildProjectIdentityRequiredMessage(`Project '${declaredProjectId}' does not match bridge runtime project`, { projectId: declaredProjectId }),
                    { declaredProjectId },
                  );
                }
              }

              const ambientTabFitsScope = (tabId: string | undefined): tabId is string => {
                if (!tabId) return false;
                if (pairingTerminalScope?.kind === 'measured') {
                  if (typeof this.controlPlaneRuntime?.resolveTabAffiliation !== 'function') return true;
                  const affiliation = this.controlPlaneRuntime.resolveTabAffiliation(tabId);
                  return !affiliation?.projectId || affiliation.projectId === pairingTerminalScope.projectId;
                }
                if (declaredProjectId) {
                  if (typeof this.controlPlaneRuntime?.resolveTabAffiliation !== 'function') return false;
                  const affiliation = this.controlPlaneRuntime.resolveTabAffiliation(tabId);
                  return affiliation?.projectId === declaredProjectId;
                }
                if (!terminalSessionId && p0Mode === 'enforce') {
                  return false;
                }
                return true;
              };
              const ambientBindingTabId = ambientTabFitsScope(binding?.browserTarget?.tabId)
                ? binding?.browserTarget?.tabId
                : undefined;
              const evidenceTabId = staleAnchor ? undefined : suppliedTabId || ambientBindingTabId;
              const staleRecoveryProjectId = suppliedProjectId || (pairingTerminalScope?.kind === 'measured' ? pairingTerminalScope.projectId : undefined);
              const staleRecoveryWorkspaceId = suppliedWorkspaceId || (pairingTerminalScope?.kind === 'measured' ? pairingTerminalScope.workspaceId : undefined);
              const allowCwdFallback = !(p0Mode === 'enforce' && !declaredProjectId && !terminalSessionId);
              let measuredWorkspace;
              try {
                measuredWorkspace = this.controlPlaneRuntime?.resolveBrowserSessionWorkspace({
                  tabId: evidenceTabId,
                  originTerminalSessionId: terminalSessionId,
                  projectId: staleAnchor ? staleRecoveryProjectId : undefined,
                  workspaceId: staleAnchor ? staleRecoveryWorkspaceId : undefined,
                  declaredProjectId,
                  declaredWorkspaceId,
                  requireMeasuredTerminalScope: staleAnchor,
                  allowCwdFallback,
                  cwd: allowCwdFallback && typeof data.cwd === 'string' ? data.cwd : undefined,
                });
              } catch (scopeError: unknown) {
                // The anchor is dead, so the caller's projectId/workspaceId are
                // claims, not evidence. requireMeasuredTerminalScope mints only
                // for a terminal provably under a project; an unattributed
                // terminal claims nothing, so refusing recovery would wedge the
                // proxy forever while honoring the claims would let a stale
                // anchor plant authority into a named project. Retry once with
                // the claims stripped and the measured requirement lifted: an
                // unattributed terminal mints the default binding, and a real
                // but unmeasurable claim still fails closed on
                // 'Pairing terminal scope cannot be measured'.
                const retriable = staleAnchor && terminalSessionId !== undefined && this.controlPlaneRuntime !== null &&
                  scopeError instanceof CapabilityError && scopeError.code === 'TERMINAL_SCOPE_UNRESOLVED';
                if (!retriable) throw scopeError;
                measuredWorkspace = this.controlPlaneRuntime?.resolveBrowserSessionWorkspace({
                  originTerminalSessionId: terminalSessionId,
                });
              }
              // A first-ever session in a folder (an agent worktree on its first launch) has no
              // project yet, so the cwd fallback lands on the default workspace. The client that
              // opts in asks the app to resolve-or-mint the project for that exact cwd and
              // surface its window; the same fallback then resolves the real project. Gated by
              // the client's own request, never by whatever cwd happens to be current.
              if (
                allowCwdFallback &&
                !declaredProjectId &&
                typeof data.cwd === 'string' &&
                data.cwd.trim() &&
                this.workspaceBootstrap &&
                data.autoProject === true
              ) {
                try {
                  const bootstrapped = await this.workspaceBootstrap(data.cwd);
                  if (bootstrapped) {
                    measuredWorkspace = this.controlPlaneRuntime?.resolveBrowserSessionWorkspace({
                      tabId: evidenceTabId,
                      originTerminalSessionId: terminalSessionId,
                      declaredProjectId: bootstrapped.projectId,
                      declaredWorkspaceId: bootstrapped.workspaceId,
                      allowCwdFallback: true,
                      cwd: data.cwd,
                    }) ?? measuredWorkspace;
                  }
                } catch (bootstrapError: unknown) {
                  // A failed mint must not refuse the pairing: the session still pairs to the
                  // default workspace and the caller sees the usual project-less scope.
                  console.warn(
                    '[BridgeServer] auto project bootstrap failed:',
                    bootstrapError instanceof Error ? bootstrapError.message : String(bootstrapError),
                  );
                }
              }
              const projectId = measuredWorkspace?.projectId || declaredProjectId || binding?.projectId || 'default-project';
              const workspaceId = measuredWorkspace?.id || declaredWorkspaceId || binding?.workspaceId || 'default-workspace';
              pairingProjectIdForAudit = projectId;
              pairingWorkspaceIdForAudit = workspaceId;

              const shopCheck = this.validateDeclaredShopAndEnv(projectId, workspaceId, declaredShopId, declaredEnvironment, p0Mode);
              const shopId = shopCheck.shopId;
              const environment = shopCheck.environment;
              pairingShopIdForAudit = shopId ?? declaredShopId;
              pairingEnvForAudit = environment;

              const lease = binding?.lease ? { ...binding.lease, projectId, workspaceId } : {
                runtimeId: makeControlPlaneId('runtime'),
                projectId,
                workspaceId,
                token: randomUUID(),
                protocolVersion: 1,
                hostEpoch: 1,
                ownerPid: process.pid,
                issuedAt: Date.now(),
                expiresAt: Date.now() + 3_600_000,
              };
              // Record where the authority came from. A silent fall back to 'write' is what turns a
              // missing `requestedGrant` into an unexplained POLICY_DENIED much later on an eval-risk
              // capability (anti.browser.evaluate / anti.inspect.eval), which reads like an
              // --allow-eval problem and is not one. The default stays fail-closed; it is just loud.
              let grantSource: 'requested' | 'ceiling' | 'default' | 'identity-unbound-read-only' = requestedGrant
                ? 'requested'
                : record.requestedGrantCeiling
                ? 'ceiling'
                : 'default';
              let grant = (requestedGrant || record.requestedGrantCeiling || 'write') as 'read' | 'write' | 'execute' | 'eval';
              let wouldDeny = Boolean(shopCheck.wouldDenyCode);
              let wouldDenyCode: string | null = shopCheck.wouldDenyCode ?? null;

              if (p0Mode === 'warn' && data.defaultImplicitGrantWarn === true && !terminalSessionId) {
                wouldDeny = true;
                wouldDenyCode = wouldDenyCode || 'POLICY_DENIED';
              }

              const hasVerifiedIdentity = Boolean(
                declaredProjectId ||
                terminalSessionId ||
                (pairingTerminalScope?.kind === 'measured'),
              );
              const isDefaultOrUnidentified = !hasVerifiedIdentity ||
                projectId === CONTROL_PLANE_DEFAULT_PROJECT_ID ||
                projectId === 'default-project';

              if (isDefaultOrUnidentified) {
                const grantRank = grantRanks[grant] ?? 1;
                if (p0Mode === 'enforce') {
                  if (requestedGrant && grantRank > grantRanks.read!) {
                    throw new CapabilityError(
                      'PROJECT_IDENTITY_REQUIRED',
                      buildProjectIdentityRequiredMessage(
                        `Pairing with grant '${requestedGrant}' requires an explicit verified project identity`,
                      ),
                      { requestedGrant, projectId },
                    );
                  }
                  if (!requestedGrant && !record.requestedGrantCeiling) {
                    grant = 'read';
                    grantSource = 'identity-unbound-read-only';
                  } else if (grantRank > grantRanks.read!) {
                    grant = 'read';
                    grantSource = 'identity-unbound-read-only';
                  }
                } else if (grantRank > grantRanks.read!) {
                  wouldDeny = true;
                  wouldDenyCode = wouldDenyCode || 'PROJECT_IDENTITY_REQUIRED';
                }
              }

              pairingGrantForAudit = grant;
              if (grantSource === 'default') {
                console.warn(
                  '[BridgeServer] MCP pairing declared no requestedGrant; minting attachment with grant ' +
                    "'write'. Eval-risk capabilities (anti.browser.evaluate, anti.inspect.eval) will be " +
                    'refused with POLICY_DENIED. Send requestedGrant in /api/pairing/exchange to avoid this.'
                );
              }
              const autoTabId = typeof this.tabHost.getAutomationTabId === 'function' ? this.tabHost.getAutomationTabId() : undefined;

              // The tab an agent session is bound to comes from either an explicit request or
              // authority the caller already holds: its runtime binding, or the tab that was
              // explicitly designated for automation. The window's foreground tab is deliberately
              // not a candidate — with more than one project window it silently bound the session
              // to another window's tab. A session that arrives with none of these stays unbound
              // and `antifan.cli.startSession` provisions the dedicated agent tab it needs.
              const effectiveTabId = staleAnchor ? undefined :
                suppliedTabId ||
                ambientBindingTabId ||
                (autoTabId && ambientTabFitsScope(autoTabId) && this.hostTabExists(autoTabId, this.hostForRpcTab(autoTabId)) ? autoTabId : undefined);
              pairingTabIdForAudit = effectiveTabId;

              if (p0Mode === 'warn' && effectiveTabId && typeof this.controlPlaneRuntime?.resolveTabAffiliation === 'function') {
                const effectiveAffil = this.controlPlaneRuntime.resolveTabAffiliation(effectiveTabId);
                if (effectiveAffil?.projectId && effectiveAffil.projectId !== projectId) {
                  wouldDeny = true;
                  wouldDenyCode = wouldDenyCode || 'POLICY_DENIED';
                }
              }

              const effectiveHost = effectiveTabId ? this.hostForRpcTab(effectiveTabId) : this.tabHost;
              const liveTabUrl = effectiveTabId ? this.getLiveTabUrl(effectiveTabId, effectiveHost) : undefined;
              const resolvedUrl = liveTabUrl ?? binding?.browserTarget?.url;

              const browserTarget: BrowserTarget | undefined = effectiveTabId
                ? {
                    projectId,
                    workspaceId,
                    runtimeId: lease.runtimeId,
                    tabId: effectiveTabId,
                    browserEpoch: binding?.browserTarget?.browserEpoch ?? lease.hostEpoch ?? 1,
                    documentGeneration: (typeof effectiveHost.getDocumentGeneration === 'function'
                      ? effectiveHost.getDocumentGeneration(effectiveTabId)
                      : undefined) ?? binding?.browserTarget?.documentGeneration ?? 1,
                    ...(resolvedUrl ? { url: resolvedUrl } : {}),
                  }
                : undefined;
              // The terminal this proxy runs in, stamped exactly as `createCliSession` stamps it: only when
              // that terminal provably lives in the project the attachment is minted under. Without it a
              // pairing-minted attachment has no origin, so it loses its home terminal whenever its tab names
              // none, and a Leader terminal's agent can never be recognised as the Leader.
              const originScope = pairingTerminalScope;
              const originTerminalSessionId = originScope?.kind === 'measured' &&
                originScope.projectId === projectId && originScope.workspaceId === workspaceId
                ? terminalSessionId
                : undefined;

              const { launch } = await this.attachmentRegistry.issueAttachment(
                runId,
                attemptId,
                projectId,
                workspaceId,
                {
                  backendId: 'mcp',
                  lease,
                  leaseToken: lease.token,
                  grant,
                  tabId: effectiveTabId,
                  browserTarget,
                  browserEpoch: browserTarget?.browserEpoch,
                  documentGeneration: browserTarget?.documentGeneration,
                  ttlMs: 3_600_000,
                  ...(originTerminalSessionId ? { originTerminalSessionId } : {}),
                  ...(shopId !== undefined ? { shopId } : {}),
                  ...(environment !== undefined ? { environment } : {}),
                  ...(pairingOwnerPid !== undefined ? { boundPid: pairingOwnerPid } : {}),
                  actor,
                }
              );

              this.emitPairingAudit({
                attachmentId: launch.attachmentId,
                actor,
                projectId,
                workspaceId,
                shopId,
                environment,
                capability: '/api/pairing/exchange',
                grant,
                tabId: effectiveTabId,
                redactedTarget: {
                  p0Mode,
                  grantSource,
                  ...(declaredProjectId ? { declaredProjectId } : {}),
                  ...(declaredShopId ? { declaredShopId } : {}),
                  ...(effectiveTabId ? { tabId: effectiveTabId } : {}),
                },
                outcome: wouldDeny ? 'would-deny' : 'completed',
                wouldDeny,
                errorCode: wouldDeny ? wouldDenyCode : null,
              });

              this.recordBridgeRecovery();
              res.writeHead(200, responseHeaders);
              res.end(JSON.stringify({
                success: true,
                clientClass: 'mcp',
                attachmentId: launch.attachmentId,
                secret: launch.secret,
                authorityRevision: launch.authorityRevision,
                runId,
                attemptId,
                projectId,
                workspaceId,
                ...(shopId !== undefined ? { shopId } : {}),
                ...(environment !== undefined ? { environment } : {}),
                p0IdentityMode: p0Mode,
                host: this.host,
                port: this.port,
                expiresAt: launch.expiresAt,
                grant,
                recoveredStaleAnchor: staleAnchor,
                grantSource,
                proxyBuild: expectedProxyBuild,
                proxyStale,
              }));
              return;
            }

            if (clientClass === 'mobile') {
              const grantToken = crypto.randomBytes(32).toString('hex');
              const sessionId = makeControlPlaneId('session');
              const now = Date.now();
              const ttlMs = 8 * 3600_000;
              const expiresAt = now + ttlMs;
              const grant: MobileSessionGrant = {
                grantToken,
                sessionId,
                clientClass: 'mobile',
                clientId: typeof clientId === 'string' ? clientId : undefined,
                issuedAt: now,
                expiresAt,
                revoked: false,
                allowedScopes: ['terminal.sync', 'terminal.input', 'tabs.view'],
              };
              this.mobileGrants.set(grantToken, grant);

              res.writeHead(200, {
                ...responseHeaders,
                'Set-Cookie': `antifan_mobile_token=${grantToken}; Path=/; HttpOnly; SameSite=Strict`,
              });
              res.end(JSON.stringify({
                success: true,
                clientClass: 'mobile',
                token: grantToken,
                sessionId,
                expiresAt,
                allowedScopes: grant.allowedScopes,
              }));
              return;
            }
          } catch (err: unknown) {
            if (err instanceof CapabilityError) {
              if (!pairingClientClassForAudit || pairingClientClassForAudit === 'mcp') {
                this.emitPairingAudit({
                  actor: pairingActorForAudit,
                  projectId: pairingProjectIdForAudit,
                  workspaceId: pairingWorkspaceIdForAudit,
                  shopId: pairingShopIdForAudit,
                  environment: pairingEnvForAudit,
                  capability: '/api/pairing/exchange',
                  grant: pairingGrantForAudit,
                  tabId: pairingTabIdForAudit,
                  outcome: 'denied',
                  errorCode: err.code,
                });
              }
              const status =
                err.code === 'TARGET_STALE' ||
                err.code === 'PROJECT_MISMATCH' ||
                err.code === 'WORKSPACE_MISMATCH' ||
                err.code === 'SHOP_IDENTITY_MISMATCH' ||
                err.code === 'ENVIRONMENT_MISMATCH'
                  ? 409
                  : 403;
              res.writeHead(status, responseHeaders);
              res.end(JSON.stringify({ error: err.code, message: redactCredentials(err.message), details: err.details }));
              return;
            }
            const errorMsg = err instanceof Error ? err.message : String(err);
            res.writeHead(400, responseHeaders);
            res.end(JSON.stringify({ error: 'INVALID_JSON_BODY', message: redactCredentials(errorMsg) }));
          }
        });
        return;
      }

      if (pathname === '/api/pairing/challenge' && req.method === 'POST') {
        if (!isLoopback || rawOrigin) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'FORBIDDEN', message: 'Pairing challenge claims are restricted to loopback callers without a browser origin' }));
          return;
        }
        // A depleted or fully expired queue is refilled before responding so the
        // caller that observed the empty queue still receives a challenge instead
        // of a spurious 404.
        let challenge = await this.claimPairingChallenge('mcp');
        if (!challenge) {
          try {
            await this.replenishPairingQueue();
          } catch (err) {
            console.warn('[antifan] Challenge replenishPairingQueue failed:', err);
          }
          challenge = await this.claimPairingChallenge('mcp');
        }
        const responseHeaders: Record<string, string> = { 'Content-Type': 'application/json' };

        if (!challenge) {
          this.recordPairingRefusal('CHALLENGE_QUEUE_DEPLETED');
          res.writeHead(404, responseHeaders);
          res.end(JSON.stringify({
            error: 'CHALLENGE_QUEUE_DEPLETED',
            message: 'No pending pairing challenges available on disk queue',
          }));
          return;
        }

        res.writeHead(200, responseHeaders);
        res.end(JSON.stringify({
          success: true,
          code: challenge.code,
          expiresAt: challenge.expiresAt,
          clientClass: 'mcp',
        }));
        return;
      }


      if (
        pathname === '/api/screenshot' ||
        pathname === '/api/remote-info' ||
        pathname === '/api/qr' ||
        pathname === '/api/cookies/import' ||
        pathname === '/api/lan-ips' ||
        pathname === '/status'
      ) {
        if (isExpiredGrant) {
          const expiredHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
          if (isAllowedOrigin) expiredHeaders['Access-Control-Allow-Origin'] = rawOrigin;
          this.recordPairingRefusal('EXPIRED_GRANT');
          res.writeHead(401, expiredHeaders);
          res.end(JSON.stringify({ error: 'EXPIRED_GRANT', message: 'Extension session grant has expired. Please re-authenticate via Native Host.' }));
          return;
        }
        if (verifiedExtensionGrant && pathname !== '/api/cookies/import' && pathname !== '/status') {
          const forbiddenHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
          if (isAllowedOrigin) forbiddenHeaders['Access-Control-Allow-Origin'] = rawOrigin;
          res.writeHead(403, forbiddenHeaders);
          res.end(JSON.stringify({ error: 'FORBIDDEN', message: 'Extension grants are restricted to cookie importation and status checks.' }));
          return;
        }
        if (!isBridgeToken && !verifiedAttachmentId && !verifiedExtensionGrant && !verifiedMobileGrant) {
          const unauthHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
          if (isAllowedOrigin) unauthHeaders['Access-Control-Allow-Origin'] = rawOrigin;
          res.writeHead(401, unauthHeaders);
          res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid token' }));
          return;
        }
      }
      if (pathname === '/status') {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (isAllowedOrigin) headers['Access-Control-Allow-Origin'] = rawOrigin;
        if (verifiedAttachmentId && !isBridgeToken && this.attachmentRegistry?.authorizeHttpActivity) {
          const authorized = this.attachmentRegistry.authorizeHttpActivity(verifiedAttachmentId);
          if (!authorized) {
            res.writeHead(401, headers);
            res.end(JSON.stringify({ error: 'Unauthorized: Inactive or expired attachment record' }));
            return;
          }
        }
        res.writeHead(200, headers);
        // An attachment credential is an agent credential, so /status may not answer it with the
        // foreground tab: it is answered from its own bound target, or refused by name. The master
        // token and the user-plane grants keep reading the presenting host's own state.
        res.end(JSON.stringify(this.getStatus(verifiedAttachmentId && !isBridgeToken ? { attachmentId: verifiedAttachmentId } : undefined)));
        return;
      }

      if (pathname === '/api/lan-ips' || pathname === '/api/remote-info') {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (isAllowedOrigin) headers['Access-Control-Allow-Origin'] = rawOrigin;
        res.writeHead(200, headers);
        res.end(JSON.stringify(this.getRemoteConnectionInfo()));
        return;
      }

      if (pathname === '/api/qr') {
        const info = this.getRemoteConnectionInfo();
        const headers: Record<string, string> = { 'Content-Type': 'image/svg+xml' };
        if (isAllowedOrigin) headers['Access-Control-Allow-Origin'] = rawOrigin;
        res.writeHead(200, headers);
        res.end(info.qrSvg);
        return;
      }

      if (pathname === '/api/screenshot') {
        const activeTabId = typeof this.tabHost.getActiveTabId === 'function' ? this.tabHost.getActiveTabId() : undefined;
        if (this.isPersonalOwnerHost(this.tabHost) || this.isPersonalOwnerTabRpc(activeTabId, this.tabHost)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: PERSONAL_OWNER_LOCK_CODE,
            code: PERSONAL_OWNER_LOCK_CODE,
            message: `${PERSONAL_OWNER_LOCK_CODE}: Screenshot endpoint refuses tabs belonging to personal project "${PERSONAL_OWNER_PROJECT_NAME}".`,
          }));
          return;
        }
        try {
          const imgBase64 = await this.tabHost.captureScreenshot();
          const imgBuf = Buffer.from(imgBase64, 'base64');
          if (imgBuf.length === 0) {
            // A target with no live compositor surface yields an empty capture. Answering 200
            // with a 0-byte body would be indistinguishable from a real image for the caller.
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'TARGET_STALE', message: 'Failed to capture a non-empty screenshot: the target has no live compositor surface' }));
          } else {
            const headers: Record<string, string> = { 'Content-Type': 'image/png' };
            if (isAllowedOrigin) headers['Access-Control-Allow-Origin'] = rawOrigin;
            res.writeHead(200, headers);
            res.end(imgBuf);
          }
        } catch {
          res.writeHead(500);
          res.end('Failed to capture screenshot');
        }
        return;
      }

      if (pathname.startsWith('/api/artifacts/')) {
        if (req.method !== 'GET') {
          res.writeHead(405, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Method Not Allowed' }));
          return;
        }

        // 1. Strict Query Parameter Prohibition (SECRETS_IN_URL_FORBIDDEN)
        if (reqUrl.searchParams.has('token') || (reqUrl.search && reqUrl.search.includes('token='))) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized: SECRETS_IN_URL_FORBIDDEN - Tokens in URL query string are strictly prohibited' }));
          return;
        }

        // 2. Strict Single-Header Authentication (x-antifan-attachment-secret)
        const secretHeader = req.headers['x-antifan-attachment-secret'];
        const secret = typeof secretHeader === 'string' ? secretHeader.trim() : (Array.isArray(secretHeader) ? secretHeader[0]?.trim() : null);

        if (!secret) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized: ATTACHMENT_SECRET_REQUIRED - Missing x-antifan-attachment-secret header' }));
          return;
        }

        if (!this.attachmentRegistry) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Service Unavailable: Attachment registry not configured' }));
          return;
        }

        const verifiedAttachmentId = this.attachmentRegistry.verifyConnectionToken(secret);
        if (!verifiedAttachmentId) {
          this.recordCredentialRefusal(secret, 'PAIRING_REFUSED', pairingRefusalMessage('ATTACHMENT_SECRET_INVALID'));
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized: Invalid or expired attachment secret' }));
          return;
        }

        const record =
          typeof this.attachmentRegistry.authorizeHttpActivity === 'function'
            ? this.attachmentRegistry.authorizeHttpActivity(verifiedAttachmentId)
            : (() => {
                const existing = this.attachmentRegistry.getAttachment(verifiedAttachmentId);
                return existing && existing.state === 'active' && Date.now() <= existing.expiresAt ? existing : null;
              })();
        if (!record) {
          this.recordPairingRefusal('ATTACHMENT_RECORD_INACTIVE');
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized: Inactive or expired attachment record' }));
          return;
        }

        const artifactId = pathname.slice('/api/artifacts/'.length).trim();
        if (!artifactId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Bad Request: Artifact ID is required' }));
          return;
        }

        if (!this.controlPlaneRuntime?.artifacts) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Service Unavailable: Artifact store not available' }));
          return;
        }

        let ref: ArtifactRef;
        let data: Buffer;
        try {
          const resObj = this.controlPlaneRuntime.artifacts.readBytesById(artifactId);
          ref = resObj.ref;
          data = resObj.data;
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          const isContainment = err instanceof CapabilityError && err.code === 'OUTSIDE_WORKSPACE';
          res.writeHead(isContainment ? 403 : 404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: message }));
          return;
        }

        // 3. Mandatory Lineage & Ownership Validation: Zero bypass
        if (ref.runId !== record.runId || ref.attemptId !== record.attemptId) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden: ATTACHMENT_MISMATCH - Artifact run/attempt does not match attachment record' }));
          return;
        }
        if (record.projectId && ref.projectId && ref.projectId !== record.projectId) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden: ATTACHMENT_MISMATCH - Artifact projectId does not match attachment record' }));
          return;
        }
        if (record.workspaceId && ref.workspaceId && ref.workspaceId !== record.workspaceId) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden: ATTACHMENT_MISMATCH - Artifact workspaceId does not match attachment record' }));
          return;
        }

        // 4. Truncation Defense: Allow partial text/DOM retrieval with truncation header, fail-closed on corrupt binary images
        const isImage = typeof ref.mime === 'string' && ref.mime.startsWith('image/');
        if (ref.truncated === true && isImage) {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unprocessable Entity: PAYLOAD_TRUNCATED - Image payload was truncated' }));
          return;
        }
        // 5. Stream Binary Payload (with 1 MiB chunking support)
        const hasChunkParams = reqUrl.searchParams.has('offset') || reqUrl.searchParams.has('limit');
        if (hasChunkParams || data.byteLength > 1024 * 1024) {
          const offsetParam = reqUrl.searchParams.get('offset');
          const limitParam = reqUrl.searchParams.get('limit');
          const offset = offsetParam ? Math.max(0, parseInt(offsetParam, 10) || 0) : 0;
          const maxChunk = 1024 * 1024;
          const limit = limitParam ? Math.min(Math.max(1, parseInt(limitParam, 10) || maxChunk), maxChunk) : maxChunk;
          const chunk = data.subarray(offset, offset + limit);
          const hasMore = offset + chunk.byteLength < data.byteLength;

          res.writeHead(200, {
            'Content-Type': ref.mime || 'application/octet-stream',
            'Content-Length': String(chunk.byteLength),
            'X-Artifact-Id': ref.id,
            'X-Artifact-Sha256': ref.sha256 || '',
            'X-Artifact-Offset': String(offset),
            'X-Artifact-Limit': String(chunk.byteLength),
            'X-Artifact-Total-Bytes': String(data.byteLength),
            'X-Artifact-Has-More': String(hasMore),
            'X-Artifact-Truncated': ref.truncated ? 'true' : 'false',
            'Access-Control-Allow-Origin': isAllowedOrigin ? rawOrigin : 'http://127.0.0.1',
          });
          res.end(chunk);
          return;
        }

        res.writeHead(200, {
          'Content-Type': ref.mime || 'application/octet-stream',
          'Content-Length': String(data.byteLength),
          'X-Artifact-Id': ref.id,
          'X-Artifact-Sha256': ref.sha256 || '',
          'X-Artifact-Truncated': ref.truncated ? 'true' : 'false',
          'Access-Control-Allow-Origin': isAllowedOrigin ? rawOrigin : 'http://127.0.0.1',
        });
        res.end(data);
        return;
      }

      if (pathname === '/' || pathname === '/mobile' || pathname === '/remote') {
        if (verifiedAttachmentId && !isBridgeToken && !verifiedMobileGrant) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden: Attachment tokens cannot access administrative mobile companion');
          return;
        }
        const html = renderMobileRemoteHtml(this.port);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (pathname === '/api/cookies/import' && req.method === 'POST') {
        if (rawOrigin && !isAllowedOrigin) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'FORBIDDEN_ORIGIN', message: 'Cross-origin requests from non-loopback origins are forbidden.' }));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        const MAX_BODY_SIZE = 10 * 1024 * 1024; // 10MB
        let isTooLarge = false;

        req.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_BODY_SIZE) {
            isTooLarge = true;
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Payload Too Large (max 10MB)' }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });

        req.on('end', async () => {
          if (isTooLarge) return;
          const responseHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
          if (isAllowedOrigin) responseHeaders['Access-Control-Allow-Origin'] = rawOrigin;

          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            const rawRemoved = Array.isArray(data.removed) ? data.removed : [];
            const rawCookies: ExtensionCookieInput[] = Array.isArray(data.cookies)
              ? data.cookies
              : (Array.isArray(data.upserted) ? data.upserted : []);
            // Removals are unsupported, but a mixed batch must not drop the
            // upserts it carries: a user logout (cause 'explicit') otherwise
            // rejects every legitimate cookie in the same delta. Only a batch
            // that is *purely* removals is refused outright — that contract is
            // pinned by native-messaging-e2e-pipeline.test.ts.
            const removalsSkipped = rawRemoved.length;
            if (removalsSkipped > 0 && rawCookies.length === 0) {
              res.writeHead(400, responseHeaders);
              res.end(JSON.stringify({
                success: false,
                error: 'REMOVALS_UNSUPPORTED',
                message: 'Cookie removal propagation is unsupported. This endpoint only supports one-way additive cookie hydration.',
              }));
              return;
            }
            if (removalsSkipped > 0) {
              console.warn(`[antifan] /api/cookies/import: ignoring ${removalsSkipped} removal entr${removalsSkipped === 1 ? 'y' : 'ies'} in mixed batch; hydrating ${rawCookies.length} upsert(s)`);
            }
            const requestedPartition = typeof data.partition === 'string' && data.partition.trim()
              ? data.partition.trim()
              : (typeof data.targetPartition === 'string' && data.targetPartition.trim()
                ? data.targetPartition.trim()
                : (typeof data.targetCapsuleId === 'string' && data.targetCapsuleId.trim()
                  ? deriveCapsulePartition(data.targetCapsuleId.trim())
                  : (typeof data.capsuleId === 'string' && data.capsuleId.trim()
                    ? deriveCapsulePartition(data.capsuleId.trim())
                    : null)));
            if (data.source === 'chrome-extension-delta' && !requestedPartition) {
              res.writeHead(400, responseHeaders);
              res.end(JSON.stringify({
                success: false,
                error: 'MISSING_TARGET_PARTITION',
                message: 'Explicit targetPartition or targetCapsuleId is required for background delta sync.',
              }));
              return;
            }
            let targetSession: Electron.Session;
            let resolvedTargetTabId: string | null = null;
            if (verifiedExtensionGrant) {
              if (requestedPartition && requestedPartition !== verifiedExtensionGrant.targetPartitionId) {
                res.writeHead(403, responseHeaders);
                res.end(JSON.stringify({
                  success: false,
                  error: 'FORBIDDEN_PARTITION',
                  message: `Extension grant is strictly bound to partition "${verifiedExtensionGrant.targetPartitionId}", cannot target "${requestedPartition}".`,
                }));
                return;
              }
              const pinnedPartition = verifiedExtensionGrant.targetPartitionId;
              if (isPersonalOwnerPartitionName(pinnedPartition) || isPersonalOwnerPartition(pinnedPartition)) {
                res.writeHead(403, responseHeaders);
                res.end(JSON.stringify({
                  success: false,
                  error: PERSONAL_OWNER_LOCK_CODE,
                  code: PERSONAL_OWNER_LOCK_CODE,
                  message: `${PERSONAL_OWNER_LOCK_CODE}: Cookie import cannot target personal project "${PERSONAL_OWNER_PROJECT_NAME}".`,
                }));
                return;
              }
              if (!this.tabHost.isValidCapsulePartition(pinnedPartition)) {
                res.writeHead(404, responseHeaders);
                res.end(JSON.stringify({ success: false, error: 'UNKNOWN_TARGET_PARTITION', message: `Partition "${pinnedPartition}" is not an active or registered capsule session.` }));
                return;
              }
              targetSession = this.tabHost.getPartitionSession(pinnedPartition);
            } else if (verifiedAttachmentId && !isBridgeToken) {
              if (requestedPartition) {
                res.writeHead(403, responseHeaders);
                res.end(JSON.stringify({ success: false, error: 'Forbidden: attachment tokens cannot target arbitrary partitions' }));
                return;
              }
              const registry = this.attachmentRegistry || this.controlPlaneRuntime?.runs?.attachments;
              const attachmentRecord =
                typeof registry?.authorizeHttpActivity === 'function'
                  ? registry.authorizeHttpActivity(verifiedAttachmentId)
                  : registry?.getRecord(verifiedAttachmentId);
              if (
                !attachmentRecord ||
                (attachmentRecord.state !== 'active' && attachmentRecord.state !== 'suspended') ||
                Date.now() > attachmentRecord.expiresAt
              ) {
                res.writeHead(401, responseHeaders);
                res.end(JSON.stringify({ success: false, error: 'Unauthorized: Inactive or expired attachment record' }));
                return;
              }
              const boundTabId = attachmentRecord?.tabId || attachmentRecord?.browserTarget?.tabId;
              const explicitTabId = typeof data.tabId === 'string' && data.tabId.trim() ? data.tabId.trim() : undefined;
              if (explicitTabId && boundTabId && explicitTabId !== boundTabId) {
                res.writeHead(403, responseHeaders);
                res.end(JSON.stringify({ success: false, error: `Forbidden: attachment token bound to tab "${boundTabId}", cannot target "${data.tabId}"` }));
                return;
              }
              const targetTabId = boundTabId || explicitTabId;
              if (!targetTabId) {
                res.writeHead(400, responseHeaders);
                res.end(JSON.stringify({ success: false, error: 'TARGET_REQUIRED', message: 'TARGET_REQUIRED: Attachment token has no bound tab and no explicit tabId was specified.' }));
                return;
              }
              resolvedTargetTabId = targetTabId;
              const targetHost = this.hostForRpcTab(targetTabId);
              if (this.isPersonalOwnerTabRpc(targetTabId, targetHost)) {
                res.writeHead(403, responseHeaders);
                res.end(JSON.stringify({
                  success: false,
                  error: PERSONAL_OWNER_LOCK_CODE,
                  code: PERSONAL_OWNER_LOCK_CODE,
                  message: `${PERSONAL_OWNER_LOCK_CODE}: Cookie import cannot target tabs belonging to personal project "${PERSONAL_OWNER_PROJECT_NAME}".`,
                }));
                return;
              }
              if (!this.hostTabExists(targetTabId, targetHost)) {
                res.writeHead(400, responseHeaders);
                res.end(JSON.stringify({ success: false, error: 'TARGET_CLOSED', message: `TARGET_CLOSED: Target tab "${targetTabId}" not found or destroyed` }));
                return;
              }
              const tabSession = targetHost.getTabSession(targetTabId);
              if (!tabSession) {
                res.writeHead(400, responseHeaders);
                res.end(JSON.stringify({ success: false, error: 'TARGET_CLOSED', message: `TARGET_CLOSED: Target tab "${targetTabId}" session not found or destroyed` }));
                return;
              }
              targetSession = tabSession;
            } else {
              if (typeof data.tabId === 'string' && data.tabId.trim()) {
                const explicitTabId = data.tabId.trim();
                const explicitHost = this.hostForRpcTab(explicitTabId);
                if (this.isPersonalOwnerTabRpc(explicitTabId, explicitHost)) {
                  res.writeHead(403, responseHeaders);
                  res.end(JSON.stringify({
                    success: false,
                    error: PERSONAL_OWNER_LOCK_CODE,
                    code: PERSONAL_OWNER_LOCK_CODE,
                    message: `${PERSONAL_OWNER_LOCK_CODE}: Cookie import cannot target tabs belonging to personal project "${PERSONAL_OWNER_PROJECT_NAME}".`,
                  }));
                  return;
                }
                const tabSession = explicitHost.getTabSession(explicitTabId);
                if (!tabSession) {
                  res.writeHead(400, responseHeaders);
                  res.end(JSON.stringify({ success: false, error: `Target tabId "${data.tabId}" not found or destroyed` }));
                  return;
                }
                targetSession = tabSession;
              } else if (requestedPartition) {
                if (isPersonalOwnerPartitionName(requestedPartition) || isPersonalOwnerPartition(requestedPartition)) {
                  res.writeHead(403, responseHeaders);
                  res.end(JSON.stringify({
                    success: false,
                    error: PERSONAL_OWNER_LOCK_CODE,
                    code: PERSONAL_OWNER_LOCK_CODE,
                    message: `${PERSONAL_OWNER_LOCK_CODE}: Cookie import cannot target personal project "${PERSONAL_OWNER_PROJECT_NAME}" partition.`,
                  }));
                  return;
                }
                if (!this.tabHost.isValidCapsulePartition(requestedPartition)) {
                  res.writeHead(404, responseHeaders);
                  res.end(JSON.stringify({ success: false, error: 'UNKNOWN_TARGET_PARTITION', message: `Partition "${requestedPartition}" is not an active or registered capsule session.` }));
                  return;
                }
                targetSession = this.tabHost.getPartitionSession(requestedPartition);
              } else {
                // Fail closed: no ambient/active-tab fallback. A bridge or
                // mobile credential must name an explicit target tab or
                // partition; writing cookies into whatever tab the user is
                // currently focused on is never implied.
                res.writeHead(400, responseHeaders);
                res.end(JSON.stringify({ success: false, error: 'TARGET_REQUIRED', message: 'TARGET_REQUIRED: cookie import without attachment claims requires explicit tabId or partition.' }));
                return;
              }
            }
            if (isPersonalOwnerSession(targetSession)) {
              res.writeHead(403, responseHeaders);
              res.end(JSON.stringify({
                success: false,
                error: PERSONAL_OWNER_LOCK_CODE,
                code: PERSONAL_OWNER_LOCK_CODE,
                message: `${PERSONAL_OWNER_LOCK_CODE}: Cookie import cannot target personal project "${PERSONAL_OWNER_PROJECT_NAME}" (${PERSONAL_OWNER_PARTITION}).`,
              }));
              return;
            }
            if (isCookieJarSession(targetSession)) {
              // Chrome profile sync, extension hydration and bridge credentials all land here;
              // a named cookie jar is never a target of any of them.
              res.writeHead(403, responseHeaders);
              res.end(JSON.stringify({
                success: false,
                error: 'COOKIE_JAR_TARGET_REJECTED',
                message: 'COOKIE_JAR_TARGET_REJECTED: cookie import cannot target a named cookie jar; a jar keeps the cookies of the one account it was opened for.',
              }));
              return;
            }

            let importedCount = 0;
            let skippedCount = 0;
            let failedCount = 0;
            const persistSession = data.persistSessionCookies !== false;
            // Identity cookies are refused ahead of every other filter, and
            // ahead of every credential class that can reach this route - not
            // only the companion extension grant. Overwriting the auth half of
            // an already signed-in jar with another browser's copy is what
            // invalidates the session server-side, so no caller is allowed to
            // do it. The Google session is the one exception, and only on an
            // explicit manual import (`allowGoogleAuth: true`): never on a
            // background delta/hydrate carried by an extension grant.
            const googleAuthOptIn = data.allowGoogleAuth === true
              && (!verifiedExtensionGrant || data.source === 'chrome-extension-manual');
            const identityCookies = rawCookies.filter((c: ExtensionCookieInput) => isIdentityCookie(c, { allowGoogleAuth: googleAuthOptIn }));
            const importableCookies = rawCookies.filter((c: ExtensionCookieInput) => !isIdentityCookie(c, { allowGoogleAuth: googleAuthOptIn }));
            const candidateCookies = verifiedExtensionGrant
              ? (verifiedExtensionGrant.allowedDomains && verifiedExtensionGrant.allowedDomains.length > 0
                  ? importableCookies.filter((c: ExtensionCookieInput) => {
                      const domain = c.domain ? (c.domain.startsWith('.') ? c.domain.slice(1) : c.domain) : '';
                      return verifiedExtensionGrant.allowedDomains.some(rawAllowed => {
                        const allowed = rawAllowed.startsWith('.') ? rawAllowed.slice(1) : rawAllowed;
                        return domain === allowed || domain.endsWith('.' + allowed);
                      });
                    })
                  : [])
              : importableCookies;
            // Everything removed before the import loop is reported, never
            // silently discarded: a response carrying only `totalReceived` and
            // zeroed counters is indistinguishable from a successful empty
            // sync, which is how a scope mismatch stays hidden.
            const filteredCount = rawCookies.length - candidateCookies.length;
            if (identityCookies.length > 0) {
              const names = [...new Set(identityCookies.map((c) => c.name))].join(', ');
              console.warn(`[antifan] cookie import refused ${identityCookies.length} identity cookie(s) (${names}) for ${requestedPartition || resolvedTargetTabId || 'unspecified target'}`);
            }
            // A bulk hydrate is a snapshot of Chrome's jar, not a fresh user
            // action, so it may only fill gaps. Overwriting a cookie the
            // AntiFan jar already holds replaces state the page may have just
            // rotated, and the replay of that stale copy is what logs a signed-in
            // user out. Delta syncs stay authoritative because they mirror a
            // change Chrome just observed. An extension payload that does not
            // say which kind it is counts as hydrate (fail-closed).
            //
            // Even a delta never replaces a live Google-family cookie: the
            // signed-in Google session (and the device/integrity cookies issued
            // beside it) belongs to the AntiFan jar, so an external Chrome that
            // just rotated its own copy must not silently take it over.
            const isHydrate = Boolean(verifiedExtensionGrant) && data.source !== 'chrome-extension-delta';
            const protectsLiveGoogle = (domain: string | null | undefined): boolean =>
              Boolean(verifiedExtensionGrant) && !googleAuthOptIn && isGoogleFamilyHost(domain);
            const liveJar = new Set<string>();
            let liveJarWinsCount = 0;
            const liveJarKey = (name: string, domain: string, cookiePath: string): string =>
              `${name}|${(domain.startsWith('.') ? domain.slice(1) : domain).toLowerCase()}|${cookiePath}`;
            const needsLiveSnapshot = isHydrate
              || candidateCookies.some((c: ExtensionCookieInput) => protectsLiveGoogle(c.domain));
            if (needsLiveSnapshot && candidateCookies.length > 0) {
              // One snapshot per request: the jar is read once and looked up by
              // name|domain|path, never queried per cookie.
              const nowSeconds = Date.now() / 1000;
              for (const live of await targetSession.cookies.get({})) {
                if (live.expirationDate && live.expirationDate <= nowSeconds) continue;
                liveJar.add(liveJarKey(live.name, live.domain || '', live.path || '/'));
              }
            }
            for (const cookie of candidateCookies) {
              const setDetails = extensionCookieImportSetDetails(cookie, { persistSessionCookies: persistSession });
              if (!setDetails) {
                skippedCount++;
                continue;
              }

              if (isHydrate || protectsLiveGoogle(setDetails.domain || new URL(setDetails.url).hostname)) {
                const setHost = setDetails.domain || new URL(setDetails.url).hostname;
                if (liveJar.has(liveJarKey(setDetails.name || '', setHost, setDetails.path || '/'))) {
                  liveJarWinsCount++;
                  skippedCount++;
                  continue;
                }
              }

              try {
                await targetSession.cookies.set(setDetails);
                importedCount++;
              } catch {
                failedCount++;
              }
            }
            try {
              await targetSession.cookies.flushStore();
            } catch {}

            res.writeHead(200, responseHeaders);
            res.end(JSON.stringify({
              success: true,
              importedCount,
              removedCount: 0,
              skippedCount,
              failedCount,
              filteredCount,
              liveJarWinsCount,
              authRejectedCount: identityCookies.length,
              totalReceived: rawCookies.length,
              targetTabId: resolvedTargetTabId ?? (data.tabId || 'unspecified'),
              targetPartition: requestedPartition || (resolvedTargetTabId ? `tab:${resolvedTargetTabId}` : 'unspecified'),
            }));
          } catch (err: unknown) {
            res.writeHead(400, responseHeaders);
            res.end(JSON.stringify({ success: false, error: 'INVALID_JSON_BODY', message: err instanceof Error ? err.message : String(err) }));
          }
        });
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    };
    return (req, res) => {
      void handle(req, res).catch((err) => {
        recordLifecycleEvent('bridge.http.handler-failed', { method: req.method, detail: String(err) });
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        if (!res.writableEnded) res.end(JSON.stringify({ error: 'BRIDGE_INTERNAL_ERROR' }));
      });
    };
  }

  public async start(): Promise<number> {
    // The heartbeat rides the discovery record the whole time this process is
    // alive: `updatedAt` is the liveness readers judge, including while the
    // listener is still unbound and the record honestly reads 'down'.
    this.ensureHealthTimer();
    return new Promise<number>((resolve, reject) => {
      const handler = this.createHttpHandler();
      this.httpServer = http.createServer(handler);

      this.wss = createBridgeWebSocketServer(this.httpServer);
      this.setupWssEvents();

      this.httpServer.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          // The port-0 retry recovers this server, but every client pinned to
          // the configured port now fails — record the refusal before rebinding.
          this.listening = false;
          this.recordBridgeFailure('LISTEN_EADDRINUSE', 'configured bridge port already in use');
          console.log(`[antifan] Port ${this.port} is busy. Retrying with port 0...`);
          try {
            this.wss?.close();
          } catch {}
          try {
            this.httpServer?.removeAllListeners('error');
            this.httpServer?.close();
          } catch {}
          const altServer = http.createServer(this.createHttpHandler());
          altServer.on('error', (altErr) => {
            this.listening = false;
            this.recordBridgeFailure('LISTEN_FAILED', 'bridge listener failed to start');
            reject(altErr);
          });
          this.httpServer = altServer;
          this.wss = createBridgeWebSocketServer(altServer);
          this.setupWssEvents();

          altServer.listen(0, this.effectiveBindHost(), () => {
            const addr = altServer.address();
            if (addr && typeof addr === 'object') {
              this.port = addr.port;
            }
            this.listening = true;
            setTimeout(() => {
              void this.persistBridgeInfo();
            }, 1500);
            emitBridgeHealthChanged();
            resolve(this.port);
          });
        } else {
          this.listening = false;
          this.recordBridgeFailure('LISTEN_FAILED', 'bridge listener failed to start');
          reject(err);
        }
      });

      this.httpServer.listen(this.port, this.effectiveBindHost(), () => {
        const address = this.httpServer?.address();
        if (address && typeof address === 'object') {
          this.port = address.port;
        }
        this.listening = true;
        // persistBridgeInfo carries DACL spawns per file; delay it past first
        // paint so the listening socket resolves and the window shows first.
        // Discovery consumers poll the file.
        setTimeout(() => {
          void this.persistBridgeInfo();
        }, 1500);
        emitBridgeHealthChanged();
        resolve(this.port);
      });
    });
  }

  public getToken(): string {
    return this.token;
  }

  public getPort(): number {
    return this.port;
  }

  private setupWssEvents(): void {
    if (!this.wss) return;

    // `ws` relays the bound http server's 'error' onto the WebSocketServer, and
    // an unhandled 'error' event on an EventEmitter throws — without this the
    // listener's own 'error' handler never gets to recover the bind. Refusals
    // are still recorded there (EADDRINUSE, rebind, alt-server failures), so
    // this listener exists purely to keep the relay non-fatal.
    this.wss.on('error', () => {});


    this.wss.on('connection', (ws: WebSocket, req) => {
      const url = new URL(req.url || '/', `http://localhost`);
      const host = req.headers.host || `127.0.0.1:${this.port}`;
      // 1. Strict Query Parameter Prohibition on WebSockets
      if (url.searchParams.has('token') || url.searchParams.has('secret') || url.searchParams.has('code') || (url.search && /token=|secret=|code=/i.test(url.search))) {
        ws.close(4001, 'Unauthorized: SECRETS_IN_URL_FORBIDDEN - Tokens in URL query string are strictly prohibited');
        this.recordBridgeFailure('WS_AUTH_REFUSED', 'Unauthorized: SECRETS_IN_URL_FORBIDDEN - Tokens in URL query string are strictly prohibited');
        return;
      }

      // Loopback-by-default boundary enforcement
      const remoteIp = req.socket.remoteAddress || '';
      const isLoopback = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
      if (!this.lanOptIn && !isLoopback) {
        ws.close(4003, 'Forbidden: LAN access disabled');
        this.recordBridgeFailure('WS_AUTH_REFUSED', 'Forbidden: LAN access disabled');
        return;
      }

      // DNS-rebinding guard: the Host header must name the loopback listener unless LAN access is opted in.
      if (!this.isAllowedHostHeader(req.headers.host)) {
        ws.close(4003, 'Forbidden: host not allowed');
        this.recordBridgeFailure('WS_AUTH_REFUSED', 'Forbidden: host not allowed');
        return;
      }

      // Token authentication: Authorization: Bearer, X-Antifan-Attachment-Secret, Sec-WebSocket-Protocol, or cookie
      const clientToken = extractAuthToken(req);
      const isBridgeToken = Boolean(clientToken && tokensEqual(clientToken, this.token));
      const verifiedAttachmentId = clientToken ? (this.attachmentRegistry?.verifyConnectionToken(clientToken) ?? null) : null;
      const verifiedMobileGrant = clientToken ? this.getMobileGrant(clientToken) : null;
      if (!isBridgeToken && !verifiedAttachmentId && !verifiedMobileGrant) {
        ws.close(4001, 'Unauthorized: missing or invalid token');
        this.recordCredentialRefusal(clientToken, 'WS_AUTH_REFUSED', 'Unauthorized: missing or invalid token');
        return;
      }

      if (isBridgeToken) {
        this.socketBridgeTokens.add(ws);
      }
      if (verifiedAttachmentId && !isBridgeToken) {
        this.socketAttachmentIds.set(ws, verifiedAttachmentId);
      }
      if (verifiedMobileGrant) {
        this.socketMobileGrantIds.set(ws, verifiedMobileGrant.sessionId);
        this.socketMobileGrants.set(ws, verifiedMobileGrant);
      }

      // 2. Origin check: prevent arbitrary cross-origin hijacking
      const origin = req.headers.origin;
      if (origin) {
        try {
          const originUrl = new URL(origin);
          const [hostName] = host.split(':');
          const isAllowedOrigin =
            originUrl.hostname === 'localhost' ||
            originUrl.hostname === '127.0.0.1' ||
            originUrl.hostname === '[::1]' ||
            (this.lanOptIn && (originUrl.hostname === hostName || getLocalLanIps().includes(originUrl.hostname)));

          if (!isAllowedOrigin) {
            ws.close(4003, 'Forbidden: untrusted origin');
            this.recordBridgeFailure('WS_AUTH_REFUSED', 'Forbidden: untrusted origin');
            return;
          }
        } catch {
          ws.close(4003, 'Forbidden: malformed origin header');
          this.recordBridgeFailure('WS_AUTH_REFUSED', 'Forbidden: malformed origin header');
          return;
        }
      }

      this.clients.add(ws);
      if (verifiedAttachmentId && !isBridgeToken) {
        this.attachmentRegistry?.touchWsActivity?.(verifiedAttachmentId);
      }

      const hbClient = ws as HeartbeatWebSocket;
      hbClient.isAlive = true;
      ws.on('pong', () => {
        (ws as HeartbeatWebSocket).isAlive = true;
        if (verifiedAttachmentId && !isBridgeToken) {
          this.attachmentRegistry?.touchWsActivity?.(verifiedAttachmentId);
        }
      });
      this.ensureHeartbeat();

      const tm = TerminalManager.getInstance();
      let initTabs: AntiFanTab[] = [];
      let initActiveTabId: string | undefined = undefined;
      let initTerminalSessions: SessionSummary[] = [];
      let initActiveTerminalSessionId: string | undefined = undefined;

      if (verifiedAttachmentId && !isBridgeToken) {
        // Dual-Plane Rule: Agent plane attachments only see their owned tab and terminal session
        const boundTabId = this.boundTabIdFor(verifiedAttachmentId);
        if (boundTabId) {
          initActiveTabId = boundTabId;
          const canonical = typeof this.tabHost.resolveTargetTabId === 'function'
            ? this.tabHost.resolveTargetTabId(boundTabId)
            : boundTabId;
          const wc = typeof this.tabHost.getTabWebContents === 'function' ? this.tabHost.getTabWebContents(boundTabId) : null;
          initTabs = [{
            id: canonical || boundTabId,
            url: wc && !wc.isDestroyed() ? wc.getURL() : 'about:blank',
            title: wc && !wc.isDestroyed() ? wc.getTitle() : 'Agent Tab',
            ephemeral: true,
          } as AntiFanTab];
          // Only the split panes of the terminal the attachment runs in are advertised.
          const homeTerminalId = this.attachmentHomeTerminal(verifiedAttachmentId);
          initTerminalSessions = homeTerminalId
            ? tm.listSessions().filter(s => isLiveSplitOf(tm, homeTerminalId, s.id))
            : [];
          initActiveTerminalSessionId = initTerminalSessions[0]?.id;
        }
      } else if (verifiedMobileGrant) {
        // Mobile companion: trim according to allowedScopes and user plane isolation
        if (verifiedMobileGrant.allowedScopes.includes('tabs.view')) {
          initTabs = this.resolveVisibleRpcTabList();
          const rawActive = this.tabHost.getActiveTabId();
          initActiveTabId = initTabs.some((t) => t.id === rawActive) ? rawActive : (initTabs[0]?.id || '');
        }
        if (verifiedMobileGrant.allowedScopes.includes('terminal.sync')) {
          initTerminalSessions = this.userPlaneSessions(tm.listSessions());
          const activeId = tm.getActiveSessionId();
          initActiveTerminalSessionId = initTerminalSessions.some(s => s.id === activeId)
            ? activeId
            : initTerminalSessions[0]?.id;
        }
      } else {
        // User plane Bridge client (IDE companion): only user-plane tabs and user-plane terminals
        initTabs = this.resolveVisibleRpcTabList();
        const rawActive = this.tabHost.getActiveTabId();
        initActiveTabId = initTabs.some((t) => t.id === rawActive) ? rawActive : (initTabs[0]?.id || '');
        initTerminalSessions = this.userPlaneSessions(tm.listSessions());
        const activeId = tm.getActiveSessionId();
        initActiveTerminalSessionId = initTerminalSessions.some(s => s.id === activeId)
          ? activeId
          : initTerminalSessions[0]?.id;
      }

      this.sendEvent(ws, 'antifan:init', {
        // Same rule as /status: an attachment-authenticated socket gets its own bound target (or a
        // refusal naming the missing explicit target) in `status.activeTabId`, never the foreground
        // tab of the window that happens to be presenting.
        status: this.getStatus(verifiedAttachmentId && !isBridgeToken ? { attachmentId: verifiedAttachmentId } : undefined),
        tabs: initTabs,
        activeTabId: initActiveTabId,
        terminalSessions: initTerminalSessions,
        activeTerminalSessionId: initActiveTerminalSessionId,
      });

      ws.on('message', async (data) => {
        if (verifiedAttachmentId && !isBridgeToken) {
          this.attachmentRegistry?.touchWsActivity?.(verifiedAttachmentId);
        }
        try {
          const size = Buffer.isBuffer(data) ? data.length : Array.isArray(data) ? data.reduce((n, b) => n + b.length, 0) : data.byteLength;
          if (size > WS_MAX_MESSAGE_BYTES) {
            ws.send(JSON.stringify({ id: 'unknown', success: false, error: 'Payload exceeds 5MB limit' }));
            return;
          }
          const str = data.toString();
          const raw = JSON.parse(str) as BridgeRequestPayload;
          await this.handleMessage(ws, raw);
        } catch (err: unknown) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          ws.send(JSON.stringify({ id: 'unknown', success: false, error: `Invalid JSON payload: ${errorMsg}` }));
        }
      });

      ws.on('close', () => {
        this.clients.delete(ws);
        const connectionId = this.socketConnectionIds.get(ws);
        const boundAttachmentId = this.socketAttachmentIds.get(ws);
        const registry = this.attachmentRegistry || this.controlPlaneRuntime?.runs?.attachments;
        if (connectionId && registry) {
          // The releasing half of connection-scoped renewal: an attachment whose every
          // renewing socket is gone holds a page the close gate counts as live use
          // forever — including owners whose renewals never carried a pid the
          // gone-owner sweep could check. Records another live socket still renews are
          // left alone inside `revokeForConnection`.
          registry.revokeForConnection(connectionId).then(() => {
            if (!boundAttachmentId) return;
            const tracked = this.sessionMintedBlankTabs.get(boundAttachmentId);
            if (!tracked || tracked.size === 0) return;
            for (const tabId of tracked) {
              try {
                this.hostForRpcTab(tabId)?.reapIdleBlankTabIfOrphan?.(tabId);
              } catch {}
            }
            const rec = registry.getRecord?.(boundAttachmentId);
            if (!rec || rec.state === 'revoked' || rec.state === 'expired') {
              this.sessionMintedBlankTabs.delete(boundAttachmentId);
            }
          }).catch((err) => {
            console.warn(`[antifan] connection ${connectionId} release failed:`, err);
          });
        }
      });

      ws.on('error', () => {
        this.clients.delete(ws);
        this.recordBridgeFailure('CLIENT_SOCKET_ERROR', 'client socket error');
      });
    });
  }
  /**
   * The server's own report: `down` until the listener binds (and after dispose),
   * `degraded` while the last refusal is inside the shared recency window,
   * `listening` otherwise. Derived on read, never stored.
   */
  private deriveBridgeHealth(): BridgeHealthState {
    if (this.isDisposed || !this.listening) return 'down';
    if (this.lastFailure && Date.now() - this.lastFailure.at < BRIDGE_FAILURE_RECENCY_MS) return 'degraded';
    return 'listening';
  }

  /**
   * One refusal or lost client attempt worth remembering. `message` is composed
   * server-side only: this record rides the published discovery file and its
   * `~/.gemini` mirror, so it can never echo a token, origin, or pairing code.
   */
  public recordBridgeFailure(code: string, message: string): void {
    if (this.isDisposed) return;
    this.lastFailure = { code, message, at: Date.now() };
    void this.persistBridgeInfo();
    emitBridgeHealthChanged();
  }

  private recordBridgeRecovery(): void {
    if (!this.lastFailure || this.isDisposed) return;
    this.lastFailure = null;
    void this.persistBridgeInfo();
    emitBridgeHealthChanged();
  }

  /** Fixed phrases per availability code — never the client's own text. */
  private recordPairingRefusal(reasonCode: string): void {
    this.recordBridgeFailure('PAIRING_REFUSED', pairingRefusalMessage(reasonCode));
  }

  /**
   * Records a refused credential unless it is a lapsed attachment secret whose holder has not yet
   * looped on it. Refusing a secret minted here and since retired by a restart, revoked or expired is
   * the designed signal that sends its holder to re-pair, not a fault: every restart retires the
   * secrets of the terminal agents that survive it, and an idle agent first presents its secret
   * whenever its next tool call comes, minutes or hours later. Elapsed time therefore says nothing;
   * only a holder refused `LAPSED_SECRET_REFUSAL_LIMIT` times for one secret never re-paired.
   */
  private recordCredentialRefusal(token: string | null, code: string, message: string): void {
    const lapsedVerifier = token ? (this.attachmentRegistry?.lapsedAttachmentVerifier(token) ?? null) : null;
    if (!lapsedVerifier) {
      this.recordBridgeFailure(code, message);
      return;
    }
    const refusals = (this.lapsedSecretRefusals.get(lapsedVerifier) ?? 0) + 1;
    this.lapsedSecretRefusals.set(lapsedVerifier, refusals);
    if (refusals >= LAPSED_SECRET_REFUSAL_LIMIT) {
      this.recordBridgeFailure(code, 'retired attachment secret presented repeatedly without re-pairing');
    }
  }

  private ensureHealthTimer(): void {
    if (this.healthTimer) return;
    this.healthTimer = setInterval(() => {
      if (this.isDisposed) return;
      void this.persistBridgeInfo();
    }, BRIDGE_HEALTH_HEARTBEAT_MS);
    this.healthTimer.unref?.();
  }

  /**
   * The discovery payload every publish path shares. `health` and `lastFailure`
   * describe this process at write time; `updatedAt` is the publish stamp while
   * `startedAt` stays the frozen instance birth.
   */
  private bridgeInfoPayload(): Record<string, unknown> {
    return {
      port: this.port,
      host: this.host,
      pid: process.pid,
      startedAt: this.startedAt,
      isDev: this.isDev,
      protocolVersion: 1,
      endpoints: {
        pairingExchange: '/api/pairing/exchange',
        pairingChallenge: '/api/pairing/challenge',
        status: '/status',
        mobile: '/mobile',
        ws: '/',
      },
      health: this.deriveBridgeHealth(),
      lastFailure: this.lastFailure,
      heartbeatMs: BRIDGE_HEALTH_HEARTBEAT_MS,
      updatedAt: Date.now(),
    };
  }

  /**
   * Synchronous final publish for `dispose()`: the 'down' record must land before
   * `unlinkDiscoveryIfOwned` runs — a reader arriving between the two sees 'down',
   * never a stale 'listening'. Only files this instance owns are touched, so a
   * port-collision loser cannot erase or rewrite the winner's entry. The DACL
   * pass is skipped: the record is deleted microseconds later.
   */
  private publishFinalBridgeRecord(): void {
    const content = JSON.stringify(this.bridgeInfoPayload(), null, 2);
    const targets: string[] = [this.bridgeInfoPath];
    const geminiDir = path.join(os.homedir(), '.gemini');
    const geminiFileName = this.isDev ? 'antifan_bridge_dev.json' : 'antifan_bridge.json';
    targets.push(path.join(geminiDir, geminiFileName));
    for (const targetPath of targets) {
      try {
        if (!fs.existsSync(targetPath)) continue;
        const parsed = JSON.parse(fs.readFileSync(targetPath, 'utf8')) as { pid?: unknown };
        if (parsed?.pid !== process.pid) continue;
        const tempPath = path.join(
          path.dirname(targetPath),
          `.${path.basename(targetPath)}.tmp.${Date.now()}-${Math.random().toString(16).slice(2)}`
        );
        try {
          fs.writeFileSync(tempPath, content, 'utf8');
          fs.renameSync(tempPath, targetPath);
        } catch {
          try { fs.writeFileSync(targetPath, content, 'utf8'); } catch {}
          try { fs.unlinkSync(tempPath); } catch {}
        }
        cleanupStaleAtomicTempFiles(targetPath);
      } catch {}
    }
  }

  /**
   * Single-flight publish: at most one write runs and one waits. A full DACL'd
   * write takes seconds, so the listen publish, its 1.5 s follow-up, and the
   * heartbeat would otherwise race the same temp/rename and double every spawn.
   * The waiting run reads the payload when it starts, so every caller's state
   * change lands and every awaiting caller observes a write that includes it.
   */
  private persistBridgeInfo(): Promise<void> {
    if (this.persistQueued) {
      // A rejected queued run must not wedge discovery publishing forever: clear
      // the slot so the next heartbeat starts a fresh persist. Swallow the
      // rejection here — persistBridgeInfoNow already logged it.
      return this.persistQueued.catch(() => {});
    }
    if (!this.persistRunning) return this.startPersist();
    const run = this.persistRunning;
    this.persistQueued = run
      .catch(() => {}) // absorb run's rejection so the queued leg always runs
      .then(() => {
        if (this.persistQueued === queued) this.persistQueued = null;
        return this.startPersist();
      })
      .catch(() => {
        // The queued re-persist itself failed; release the slot or every later
        // heartbeat returns this same dead promise and the record goes stale.
        if (this.persistQueued === queued) this.persistQueued = null;
      });
    const queued = this.persistQueued;
    return queued;
  }

  private startPersist(): Promise<void> {
    const run = this.persistBridgeInfoNow().finally(() => {
      if (this.persistRunning === run) this.persistRunning = null;
    });
    this.persistRunning = run;
    return run;
  }

  private async persistBridgeInfoNow(): Promise<void> {
    if (this.isDisposed) return;
    if (!this.publishesDiscovery) return;
    try {
      // Payload build inside try: a persistent throw here would otherwise be
      // silent once the persist queue wedges on a rejected leg.
      const info = this.bridgeInfoPayload();
      const content = discoveryRecordContent(info);
      const targets: string[] = [this.bridgeInfoPath];

      const geminiDir = path.join(os.homedir(), '.gemini');
      const geminiExists = await fs.promises.access(geminiDir).then(() => true, () => false);
      if (this.isDisposed) return;
      if (geminiExists) {
        const geminiFileName = this.isDev ? 'antifan_bridge_dev.json' : 'antifan_bridge.json';
        const mirrorPath = path.join(geminiDir, geminiFileName);
        if (await this.canPublishLegacyMirror(mirrorPath)) {
          targets.push(mirrorPath);
        } else {
          console.warn(`[antifan] Keeping the existing entry in ${mirrorPath}: it is held by a live instance.`);
        }
      }

      if (this.isDisposed) return;
      const pending: string[] = [];
      for (const targetPath of targets) {
        if (!(await this.refreshPublishedDiscoveryInPlace(targetPath, content))) {
          pending.push(targetPath);
        }
      }
      if (pending.length === 0 || this.isDisposed) return;
      await this.atomicWriteManyWithDacl(pending.map((targetPath) => ({ targetPath, content })));
      if (this.isDisposed) return;
      await this.rememberPublishedDiscoveryFiles(pending, content);
      console.log(`[antifan] Persisted non-secret bridge info to ${this.bridgeInfoPath}`);
    } catch (err) {
      console.error('[antifan] Failed to persist bridge info:', err);
    }
  }

  /**
   * Overwrites a discovery file this process published and DACL-verified, in
   * place. Only the same file object (volume + file id) at the same padded size
   * qualifies: a replaced, resized, or missing file takes the full DACL'd path.
   */
  private async refreshPublishedDiscoveryInPlace(targetPath: string, content: string): Promise<boolean> {
    if (process.platform !== 'win32' || this.isDisposed) return false;
    const published = this.publishedDiscoveryFiles.get(targetPath);
    if (!published) return false;
    const buffer = Buffer.from(content, 'utf8');
    if (buffer.length !== published.size) return false;
    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await fs.promises.open(targetPath, 'r+');
      const stat = await fh.stat({ bigint: true });
      if (stat.dev !== published.dev || stat.ino !== published.ino || stat.size !== BigInt(published.size)) {
        this.publishedDiscoveryFiles.delete(targetPath);
        return false;
      }
      if (this.isDisposed) return false;
      await fh.write(buffer, 0, buffer.length, 0);
      return true;
    } catch {
      this.publishedDiscoveryFiles.delete(targetPath);
      return false;
    } finally {
      if (fh !== null) {
        try { await fh.close(); } catch {}
      }
    }
  }

  private async rememberPublishedDiscoveryFiles(targetPaths: string[], content: string): Promise<void> {
    if (process.platform !== 'win32' || this.isDisposed) return;
    const size = Buffer.byteLength(content, 'utf8');
    for (const targetPath of targetPaths) {
      if (this.isDisposed) return;
      try {
        const stat = await fs.promises.stat(targetPath, { bigint: true });
        if (stat.size === BigInt(size)) {
          this.publishedDiscoveryFiles.set(targetPath, { dev: stat.dev, ino: stat.ino, size });
          continue;
        }
      } catch {}
      this.publishedDiscoveryFiles.delete(targetPath);
    }
  }

  /**
   * The machine-global mirror is last-writer-wins by construction, so a second
   * (dev, probe, canary) instance must not erase a live holder's entry. The
   * per-instance file is always authoritative for that instance.
   */
  private async canPublishLegacyMirror(mirrorPath: string): Promise<boolean> {
    try {
      const raw = await fs.promises.readFile(mirrorPath, 'utf8');
      const parsed = JSON.parse(raw) as { pid?: unknown };
      const holderPid = typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
      if (!holderPid || holderPid === process.pid) return true;
      try {
        process.kill(holderPid, 0);
        return false; // holder is alive: its entry stays.
      } catch (err) {
        // EPERM means the holder is alive but not signalable by us; ESRCH means dead.
        return (err as NodeJS.ErrnoException)?.code !== 'EPERM';
      }
    } catch {
      return true;
    }
  }

  /** Host-event relays, held so re-pointing the construction host can detach them. */
  private readonly relayElementPicked = (element: AntiFanPickedElement): void => {
    this.broadcastEvent('antifan:elementPicked', element);
  };
  private readonly relayTabsChanged = (tabs: AntiFanTab[], activeTabId: string): void => {
    const visibleTabs = Array.isArray(tabs)
      ? tabs.filter((t) => {
          if (!t) return false;
          if (isPersonalOwnerProjectId(t.projectId) || isPersonalOwnerCapsuleId(t.capsuleId)) return false;
          return !this.isPersonalOwnerTabRpc(t.id);
        })
      : [];
    const safeActive = visibleTabs.some((t) => t.id === activeTabId) ? activeTabId : (visibleTabs[0]?.id || '');
    this.broadcastEvent('antifan:tabChanged', { tabs: visibleTabs, activeTabId: safeActive });
  };
  private readonly relayInspectToggled = (active: boolean): void => {
    this.broadcastEvent('antifan:inspectStateChanged', { active });
  };

  private attachTabHostRelays(host: NativeTabHost): void {
    host.on('element-picked', this.relayElementPicked);
    host.on('tabs-changed', this.relayTabsChanged);
    host.on('inspect-toggled', this.relayInspectToggled);
  }

  /**
   * Re-point the construction host at another window's host. Closing the window this bridge
   * was built with disposes its host while sibling windows keep the process running; every
   * unattributed answer — status, the active tab, the mint fallback, the relayed host
   * events — must then come from a live window's host, never from the disposed one.
   */
  public setTabHost(host: NativeTabHost): void {
    if (this.isPersonalOwnerHost(host)) return;
    if (host === this.tabHost) return;
    const previous = this.tabHost;
    previous.off('element-picked', this.relayElementPicked);
    previous.off('tabs-changed', this.relayTabsChanged);
    previous.off('inspect-toggled', this.relayInspectToggled);
    this.tabHost = host;
    this.attachTabHostRelays(host);
  }

  private wireTabHostEvents(): void {
    this.attachTabHostRelays(this.tabHost);

    // Wire live terminal streaming and session lifecycle to WebSocket clients
    const tm = TerminalManager.getInstance();
    tm.on('data', (payload: { sessionId: string; data: string } | string) => {
      const formatted = typeof payload === 'string' ? { sessionId: tm.getActiveSessionId(), data: payload } : payload;
      this.broadcastEvent('antifan:terminal:data', formatted);
    });

    tm.on('session', (payload: unknown) => {
      this.broadcastEvent('antifan:terminal:session', payload);
    });
  }

  private async handleMessage(ws: WebSocket, payload: BridgeRequestPayload): Promise<void> {
    const { id, method, params } = payload;
    const p = (params || {}) as Record<string, any>;

    const respond = (success: boolean, data?: unknown, error?: string) => {
      const sanitizedError = error ? redactCredentials(error) : undefined;
      const resp: BridgeResponsePayload = { id, success, data, error: sanitizedError };
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(resp));
      }
    };

    try {
      const boundAttachmentId = this.socketAttachmentIds.get(ws);
      // A socket bound to an attachment may upgrade its own lifecycle: mint the CLI
      // session for the bound pairing attachment (startSession) or tear down its own
      // session (endSession). Both are strictly self-scoped: p.attachmentId must equal
      // the bound attachment, mirroring the renewSession cross-attachment guard.
      // Everything else (legacy RPCs, cross-attachment lifecycle) stays Forbidden.
      const selfScopedLifecycle =
        (method === 'antifan.cli.startSession' || method === 'antifan.cli.endSession') &&
        typeof p.attachmentId === 'string' &&
        boundAttachmentId !== undefined &&
        p.attachmentId === boundAttachmentId;
      if (
        boundAttachmentId &&
        !selfScopedLifecycle &&
        method !== 'antifan.capability.dispatch' &&
        method !== 'antifan.cli.renewSession' &&
        method !== 'antifan.cli.heartbeat'
      ) {
        respond(false, undefined, 'Forbidden: Attachment-authenticated connections may only invoke antifan.capability.dispatch, antifan.cli.renewSession, antifan.cli.heartbeat, or session lifecycle for the bound attachment');
        return;
      }
      if (method !== 'antifan.capability.dispatch' && this.capabilityTransport && typeof p.runtimeLease === 'object') {
        respond(false, undefined, 'UNAUTHENTICATED: Direct capability dispatch without attachment claims is forbidden. Use antifan.capability.dispatch.');
        return;
      }
      const mobileGrant = this.socketMobileGrants.get(ws);
      if (mobileGrant) {
        const cleanMethod = method.startsWith('antifan.') ? method.slice(8) : method;
        let requiredScope: string | undefined;

        if (cleanMethod === 'getTabs') {
          requiredScope = 'tabs.view';
        } else if (
          cleanMethod === 'getTerminalSessions' ||
          cleanMethod === 'terminalListSessions' ||
          cleanMethod === 'terminalSwitchSession' ||
          cleanMethod === 'terminalGetFullBuffer'
        ) {
          requiredScope = 'terminal.sync';
        } else if (
          cleanMethod === 'terminalInput' ||
          cleanMethod === 'terminalSendKey' ||
          cleanMethod === 'terminalResize' ||
          cleanMethod === 'terminalNewSession' ||
          cleanMethod === 'terminalCloseSession' ||
          cleanMethod === 'terminalRenameSession' ||
          cleanMethod === 'terminalRestart'
        ) {
          requiredScope = 'terminal.input';
        } else if (cleanMethod === 'getStatus' || cleanMethod === 'getLanIps') {
          requiredScope = undefined;
        } else {
          respond(false, undefined, `FORBIDDEN: Method '${method}' is not permitted for mobile grants`);
          return;
        }

        if (requiredScope && !mobileGrant.allowedScopes.includes(requiredScope)) {
          respond(false, undefined, `FORBIDDEN: Scope '${requiredScope}' required for method '${method}'`);
          return;
        }

        // Prevent mobile client from operating on agent-owned terminal sessions. Only methods
        // that target a session fall back to the active one: listing and session creation stay
        // reachable so the companion can render (and extend) the user-plane session list.
        const rawSessionId = typeof p.id === 'string' ? p.id : (typeof p.sessionId === 'string' ? p.sessionId : undefined);
        const targetSessionId = rawSessionId?.trim() || undefined;
        const targetsTerminalSession =
          cleanMethod === 'terminalInput' ||
          cleanMethod === 'terminalSendKey' ||
          cleanMethod === 'terminalResize' ||
          cleanMethod === 'terminalCloseSession' ||
          cleanMethod === 'terminalRenameSession' ||
          cleanMethod === 'terminalRestart' ||
          cleanMethod === 'terminalSwitchSession' ||
          cleanMethod === 'terminalGetFullBuffer';
        const effectiveTerminalId = targetSessionId || (targetsTerminalSession ? TerminalManager.getInstance().getActiveSessionId() : undefined);
        if (effectiveTerminalId && !this.userPlaneMayReachTerminal(effectiveTerminalId)) {
          respond(false, { code: 'TERMINAL_FORBIDDEN', message: 'Access to agent-owned terminal is forbidden' }, 'TERMINAL_FORBIDDEN: Access to agent-owned terminal is forbidden');
          return;
        }
      }

      switch (method) {
        case 'antifan.capability.dispatch': {
          if (!this.capabilityTransport) {
            respond(false, undefined, 'Capability transport is not available');
            break;
          }
          try {
            const claims = p.attachmentClaims;
            const targetAttachmentId = String(p.attachmentId || claims?.attachmentId || boundAttachmentId || '');
            if (boundAttachmentId && targetAttachmentId && targetAttachmentId !== boundAttachmentId) {
              respond(false, undefined, 'ATTACHMENT_INVALID: Cross-attachment dispatch denied: connection is bound to a different attachment');
              break;
            }
            const attachmentId = targetAttachmentId;
            const attachmentSecret = String(p.attachmentSecret || claims?.attachmentSecret || claims?.secret || '');
            const authorityRevision = String(p.authorityRevision || claims?.authorityRevision || claims?.revision || '');

            const sessionFilter = (attachmentId && this.sessionCapabilityFilters.get(attachmentId))
              || (attachmentId && this.controlPlaneRuntime?.capabilities?.getSessionFilter(attachmentId));
            if (sessionFilter && !isCapabilityNamePermitted(p.name, sessionFilter)) {
              const code = 'REFUSED_TOOL_SURFACE';
              const message = `Capability '${p.name}' is forbidden by session tool surface policy`;
              respond(false, {
                code,
                message,
                details: { capability: p.name, filter: sessionFilter }
              }, `${code}: ${message}`);
              break;
            }
            const intent: ClientInvocationIntent = {
              requestId: p.requestId || (typeof id === 'string' ? id : makeControlPlaneId('request')),
              idempotencyKey: p.idempotencyKey || p.invocationId || claims?.invocationId || makeControlPlaneId('idempotency'),
              attachmentId,
              attachmentSecret,
              authorityRevision,
              name: p.name,
              params: p.params || {},
            };
            const dispatchResult = await this.capabilityTransport.dispatchIntent(intent);
            if (dispatchResult.ok) {
              this.recordBridgeRecovery();
              respond(true, {
                data: dispatchResult.data,
                requestId: dispatchResult.requestId,
                invocationId: dispatchResult.invocationId,
                replacementAuthorityRevision: dispatchResult.replacementAuthorityRevision,
                authorityRevision: dispatchResult.replacementAuthorityRevision,
                ...(dispatchResult.bindingChanged ? { bindingChanged: dispatchResult.bindingChanged } : {}),
              });
            } else {
              const code = dispatchResult.error?.code || 'CAPABILITY_ERROR';
              const message = dispatchResult.error?.message || 'Capability dispatch failed';
              respond(false, {
                code,
                message,
                details: dispatchResult.error?.details,
                ...(dispatchResult.error?.retryable !== undefined ? { retryable: dispatchResult.error.retryable } : {}),
                ...(dispatchResult.error?.retryAfterMs !== undefined ? { retryAfterMs: dispatchResult.error.retryAfterMs } : {}),
                replacementAuthorityRevision: dispatchResult.replacementAuthorityRevision,
                authorityRevision: dispatchResult.replacementAuthorityRevision,
              }, `${code}: ${message}`);
            }
          } catch (err: unknown) {
            const relayed = describeRelayedFailure(err);
            respond(false, {
              code: relayed.code,
              message: relayed.message,
              details: relayed.details,
              retryable: relayed.retryable,
              ...(relayed.retryAfterMs !== undefined ? { retryAfterMs: relayed.retryAfterMs } : {}),
            }, `${relayed.code}: ${relayed.message}`);
          }
          break;
        }
        case 'antifan.cli.startSession': {
          // Minting a session and provisioning an agent tab is new work: a committed quit
          // must refuse it rather than create something the teardown already passed.
          this.assertApplicationAdmitsWork('antifan.cli.startSession');
          if (!this.controlPlaneRuntime) {
            respond(false, undefined, 'Control plane runtime is not available');
            break;
          }
          // Tabs this call minted, plus the affinity it bound: a failure anywhere
          // below closes exactly these so a refused session leaves no tab behind.
          const mintedTabs: Array<{ id: string; host: NativeTabHost }> = [];
          let boundAffinityTerminalId: string | undefined;
          let boundAffinityHost: NativeTabHost | undefined;
          const p0Mode = resolveP0IdentityMode();
          const nonEmptyStartStr = (v: unknown): string | undefined =>
            typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
          const startTerminalSessionId = nonEmptyStartStr(p.terminalSessionId);
          const startActor = this.sanitizeIncomingActor(p.actor, startTerminalSessionId);
          let startAuditProjectId = nonEmptyStartStr(p.declaredProjectId) ?? nonEmptyStartStr(p.projectId);
          let startAuditWorkspaceId = nonEmptyStartStr(p.declaredWorkspaceId) ?? nonEmptyStartStr(p.workspaceId);
          let startAuditShopId = nonEmptyStartStr(p.declaredShopId) ?? nonEmptyStartStr(p.shopId);
          let startAuditEnv: ShopEnvironment | undefined;
          let startAuditGrant = nonEmptyStartStr(p.grant);
          let startAuditTabId = nonEmptyStartStr(p.tabId);
          try {
            // Hoisted: the terminal id both steers tab selection below and stamps the
            // minted attachment's origin so the control plane scopes it to the
            // terminal's own project (and re-checks that scope on every dispatch).
            const terminalSessionId = startTerminalSessionId;
            const terminalGen = typeof p.terminalGeneration === 'string' || typeof p.terminalGeneration === 'number' ? p.terminalGeneration : undefined;
            let tabId = nonEmptyStartStr(p.tabId);
            const requestProjectId = nonEmptyStartStr(p.projectId);
            const requestWorkspaceId = nonEmptyStartStr(p.workspaceId);
            const declaredProjectId = nonEmptyStartStr(p.declaredProjectId);
            const declaredWorkspaceId = nonEmptyStartStr(p.declaredWorkspaceId);
            const declaredShopId = nonEmptyStartStr(p.declaredShopId) ?? nonEmptyStartStr(p.shopId);
            const declaredEnvironment = nonEmptyStartStr(p.declaredEnvironment) ?? nonEmptyStartStr(p.environment);
            const requestCwd = nonEmptyStartStr(p.cwd);
            let effectiveProjectId = declaredProjectId ?? requestProjectId;
            let effectiveWorkspaceId = declaredWorkspaceId ?? requestWorkspaceId;

            const isForMeProj = (pid?: string): boolean => Boolean(
              pid && (isPersonalOwnerProjectId(pid) || this.controlPlaneRuntime?.projects?.isPersonalOwnerProject?.(pid)),
            );
            if (
              isForMeProj(declaredProjectId) ||
              isForMeProj(requestProjectId) ||
              isPersonalOwnerWorkspaceId(declaredWorkspaceId) ||
              isPersonalOwnerWorkspaceId(requestWorkspaceId) ||
              (requestCwd && isPersonalOwnerPath(requestCwd)) ||
              (tabId && this.isPersonalOwnerTabRpc(tabId))
            ) {
              throw new CapabilityError(
                'POLICY_DENIED',
                `Project "${PERSONAL_OWNER_PROJECT_NAME}" is locked for owner use only and cannot host agent sessions.`,
                { code: PERSONAL_OWNER_LOCK_CODE },
              );
            }
            const wantsVisibleTab = Boolean(p.userFacing ?? p.interactive ?? false);
            let startWouldDeny = p0Mode === 'warn' && p.defaultImplicitGrantWarn === true && !terminalSessionId;
            let startWouldDenyCode: string | null = startWouldDeny ? 'POLICY_DENIED' : null;

            if (declaredProjectId) {
              if (declaredProjectId === CONTROL_PLANE_DEFAULT_PROJECT_ID || declaredProjectId === 'default-project') {
                throw new CapabilityError(
                  'PROJECT_IDENTITY_REQUIRED',
                  buildProjectIdentityRequiredMessage('Default placeholder projectId cannot be used for explicit startSession'),
                  { declaredProjectId },
                );
              }
              if (typeof this.controlPlaneRuntime.projects?.listProjects === 'function') {
                const openExists = this.controlPlaneRuntime.projects.listProjects().some(
                  (proj) => proj.id === declaredProjectId && proj.state === 'open',
                );
                if (!openExists) {
                  throw new CapabilityError(
                    'PROJECT_IDENTITY_REQUIRED',
                    buildProjectIdentityRequiredMessage(`Project '${declaredProjectId}' does not exist in ProjectRegistry or is closed`, { projectId: declaredProjectId }),
                    { declaredProjectId },
                  );
                }
              }
            }

            let resolvedShopCheck: { shopId?: string; environment?: ShopEnvironment; wouldDenyCode?: string } = {};
            const preCheckProjectId = terminalSessionId
              ? (this.controlPlaneRuntime.resolveTerminalScope(terminalSessionId).kind === 'measured'
                  ? (this.controlPlaneRuntime.resolveTerminalScope(terminalSessionId) as { kind: 'measured'; projectId: string }).projectId
                  : declaredProjectId)
              : declaredProjectId;
            if (preCheckProjectId) {
              resolvedShopCheck = this.validateDeclaredShopAndEnv(
                preCheckProjectId,
                declaredWorkspaceId,
                declaredShopId,
                declaredEnvironment,
                p0Mode,
              );
              if (resolvedShopCheck.wouldDenyCode) {
                startWouldDeny = true;
                startWouldDenyCode = startWouldDenyCode || resolvedShopCheck.wouldDenyCode;
              }
              startAuditShopId = resolvedShopCheck.shopId ?? startAuditShopId;
              startAuditEnv = resolvedShopCheck.environment;
            }

            const grantRanksStart: Record<string, number> = { read: 1, write: 2, execute: 3, eval: 4 };
            const requestedStartGrant = nonEmptyStartStr(p.grant);
            let effectiveStartGrant: 'read' | 'write' | 'execute' | 'eval';
            const hasStartIdentity = Boolean(declaredProjectId || terminalSessionId);
            if (!hasStartIdentity) {
              if (p0Mode === 'enforce') {
                if (requestedStartGrant && (grantRanksStart[requestedStartGrant] ?? 99) > grantRanksStart.read!) {
                  throw new CapabilityError(
                    'PROJECT_IDENTITY_REQUIRED',
                    buildProjectIdentityRequiredMessage(
                      `startSession with grant '${requestedStartGrant}' requires explicit project identity (ANTIFAN_PROJECT_ID)`,
                    ),
                    { requestedGrant: requestedStartGrant },
                  );
                }
                effectiveStartGrant = 'read';
              } else {
                effectiveStartGrant = (requestedStartGrant || 'eval') as 'read' | 'write' | 'execute' | 'eval';
                if ((grantRanksStart[effectiveStartGrant] ?? 99) > grantRanksStart.read!) {
                  startWouldDeny = true;
                  startWouldDenyCode = startWouldDenyCode || 'PROJECT_IDENTITY_REQUIRED';
                }
              }
            } else {
              effectiveStartGrant = (requestedStartGrant || (p0Mode === 'enforce' && !terminalSessionId ? 'read' : 'eval')) as 'read' | 'write' | 'execute' | 'eval';
            }
            startAuditGrant = effectiveStartGrant;
            // Every mint/lookup below runs on the host that owns the terminal or the
            // attachment's bound tab — never the construction host. The resolved host and
            // pinned capsule travel together so tab ownership, affinity, and capsule agree.
            let mintTarget: BridgeMintTargetResolution | undefined;
            if (tabId) {
              mintTarget = await this.resolveMintTarget({ boundTabId: tabId });
              const targetHost = mintTarget?.host ?? this.tabHost;
              const canonical = typeof targetHost.resolveTargetTabId === 'function'
                ? targetHost.resolveTargetTabId(tabId)
                : undefined;
              const effective = canonical ?? tabId;
              if (!this.hostTabExists(effective, targetHost)) {
                throw new Error(`TAB_NOT_FOUND: The specified tabId '${tabId}' does not exist or was closed.`);
              }
              tabId = effective;
            } else {
              if (terminalSessionId) {
                mintTarget = await this.resolveMintTarget({ terminalSessionId });
                const sessionHost = mintTarget?.host ?? this.tabHost;
                if (typeof sessionHost.getTerminalAgentAffinity === 'function') {
                  const affinity = sessionHost.getTerminalAgentAffinity(terminalSessionId, terminalGen);
                  if (affinity) {
                    let affinityMatchesProject = true;
                    if (this.controlPlaneRuntime && typeof this.controlPlaneRuntime.resolveTerminalScope === 'function') {
                      const terminalScope = this.controlPlaneRuntime.resolveTerminalScope(terminalSessionId);
                      if (terminalScope.kind === 'measured' && typeof this.controlPlaneRuntime.resolveTabAffiliation === 'function') {
                        const tabAffiliation = this.controlPlaneRuntime.resolveTabAffiliation(affinity.tabId);
                        if (tabAffiliation?.projectId && tabAffiliation.projectId !== terminalScope.projectId) {
                          affinityMatchesProject = false;
                          console.warn(
                            `[antifan] startSession: tab previously attached to terminal ${terminalSessionId}#${terminalGen} (${affinity.tabId}) ` +
                            `measures in project '${tabAffiliation.projectId}', not the terminal's measured project '${terminalScope.projectId}'. ` +
                            `Discarding foreign affinity and auto-provisioning a replacement agent tab in the terminal's project.`
                          );
                          if (typeof sessionHost.releaseSessionTabPool === 'function') {
                            sessionHost.releaseSessionTabPool(terminalSessionId);
                          }
                        }
                      }
                    }
                    if (affinityMatchesProject && affinity.status === 'alive' && this.hostTabExists(affinity.tabId, sessionHost)) {
                      tabId = affinity.tabId;
                    } else if (affinityMatchesProject) {
                      const closedNotice = affinity.lastUrl ? `(${affinity.lastUrl})` : `(${affinity.tabId})`;
                      console.warn(
                        `[antifan] startSession: tab previously attached to terminal ${terminalSessionId}#${terminalGen} ${closedNotice} was closed or dead; auto-provisioning a replacement agent tab.`
                      );
                    }
                  }
                }
                if (!tabId) {
                  const currentAutoTab = typeof sessionHost.getAutomationTabId === 'function' ? sessionHost.getAutomationTabId() : undefined;
                  if (currentAutoTab && this.hostTabExists(currentAutoTab, sessionHost)) {
                    const targetAttachmentId = typeof p.attachmentId === 'string' && p.attachmentId.trim() ? p.attachmentId.trim() : boundAttachmentId;
                    const registry = this.attachmentRegistry || this.controlPlaneRuntime?.runs?.attachments;
                    const attachmentRecord = targetAttachmentId && registry ? registry.getRecord(targetAttachmentId) : undefined;
                    const belongsToThisAttachment = Boolean(
                      attachmentRecord && (attachmentRecord.tabId === currentAutoTab || attachmentRecord.browserTarget?.tabId === currentAutoTab)
                    );

                    if (belongsToThisAttachment) {
                      tabId = currentAutoTab;
                      if (typeof sessionHost.bindTerminalAgentAffinity === 'function') {
                        sessionHost.bindTerminalAgentAffinity(terminalSessionId, terminalGen, currentAutoTab);
                      }
                    }
                  }
                }
                if (!tabId) {
                  const reusableBlankId = typeof sessionHost.findReusableIdleBlankTab === 'function'
                    ? sessionHost.findReusableIdleBlankTab({
                        terminalSessionId,
                        projectId: mintTarget?.projectId,
                        capsuleId: mintTarget?.capsuleId,
                      })
                    : undefined;
                  if (reusableBlankId) {
                    tabId = reusableBlankId;
                  } else {
                    console.warn(`[antifan] startSession: terminal ${terminalSessionId}#${terminalGen} has no affinity in this instance (pid ${process.pid}); provisioning a local agent tab. A foreign attach was likely corrected.`);
                    // The anchor is minted on the terminal's owning window and stamped with
                    // the terminal's capsule — the ambient capsule is never a substitute.
                    tabId = sessionHost.createTab('about:blank', wantsVisibleTab, {
                      plane: wantsVisibleTab ? 'user' : 'agent',
                      createdByTerminalId: terminalSessionId,
                      ...(mintTarget?.capsuleId ? { capsuleId: mintTarget.capsuleId } : {}),
                      ...(mintTarget?.projectId ? { projectId: mintTarget.projectId } : {}),
                    });
                    mintedTabs.push({ id: tabId, host: sessionHost });
                  }
                  if (typeof sessionHost.bindTerminalAgentAffinity === 'function') {
                    sessionHost.bindTerminalAgentAffinity(terminalSessionId, terminalGen, tabId);
                    boundAffinityTerminalId = terminalSessionId;
                    boundAffinityHost = sessionHost;
                  }
                }
              } else {
                // Phase 2 (steps 2/3): reuse ONLY the authorized browser target this
                // exact attachment already owns (attachment-record browserTarget).
                // NEVER fall back to another session's global automation target
                // (previous reuse of getAutomationTabId() made session B latch onto
                // session A's tab, clobbering the bound invocation). If there is no
                // owned live tab, provision a dedicated agent tab
                // immediately (never inspect activeTabId / foreground).
                const targetAttachmentId = typeof p.attachmentId === 'string' && p.attachmentId.trim() ? p.attachmentId.trim() : boundAttachmentId;
                const ownTabId = this.boundTabIdFor(targetAttachmentId);
                if (ownTabId) {
                  mintTarget = await this.resolveMintTarget({ boundTabId: ownTabId });
                  tabId = ownTabId;
                } else {
                  const registry = this.attachmentRegistry || this.controlPlaneRuntime?.runs?.attachments;
                  const boundRecord = boundAttachmentId && registry ? registry.getRecord(boundAttachmentId) : undefined;
                  if (boundRecord?.projectId && requestProjectId && requestProjectId !== boundRecord.projectId) {
                    throw new CapabilityError(
                      'PROJECT_MISMATCH',
                      `Requested project '${requestProjectId}' conflicts with bound attachment project '${boundRecord.projectId}'`,
                      { requestedProjectId: requestProjectId, attachmentProjectId: boundRecord.projectId }
                    );
                  }
                  if (boundRecord?.workspaceId && requestWorkspaceId && requestWorkspaceId !== boundRecord.workspaceId) {
                    throw new CapabilityError(
                      'WORKSPACE_MISMATCH',
                      `Requested workspace '${requestWorkspaceId}' conflicts with bound attachment workspace '${boundRecord.workspaceId}'`,
                      { requestedWorkspaceId: requestWorkspaceId, attachmentWorkspaceId: boundRecord.workspaceId }
                    );
                  }

                  let mintProjectId: string | undefined = requestProjectId === CONTROL_PLANE_DEFAULT_PROJECT_ID ? undefined : requestProjectId;
                  const allowStartCwdFallback = p0Mode !== 'enforce' && !declaredProjectId;
                  if (typeof this.controlPlaneRuntime.resolveWorkspaceForSession === 'function') {
                    if (declaredProjectId) {
                      const declaredWs = this.controlPlaneRuntime.resolveWorkspaceForSession({
                        projectId: declaredProjectId,
                        workspaceId: declaredWorkspaceId,
                        allowCwdFallback: false,
                        strictProjectResolution: true,
                      });
                      if (boundRecord?.projectId && boundRecord.projectId !== CONTROL_PLANE_DEFAULT_PROJECT_ID && declaredWs.projectId !== boundRecord.projectId) {
                        throw new CapabilityError(
                          'PROJECT_MISMATCH',
                          `Declared project '${declaredWs.projectId}' conflicts with bound attachment project '${boundRecord.projectId}'`,
                          { declaredProjectId: declaredWs.projectId, attachmentProjectId: boundRecord.projectId }
                        );
                      }
                      if (boundRecord?.workspaceId && declaredWorkspaceId && declaredWs.id !== boundRecord.workspaceId) {
                        throw new CapabilityError(
                          'WORKSPACE_MISMATCH',
                          `Declared workspace '${declaredWs.id}' conflicts with bound attachment workspace '${boundRecord.workspaceId}'`,
                          { declaredWorkspaceId: declaredWs.id, attachmentWorkspaceId: boundRecord.workspaceId }
                        );
                      }
                      effectiveProjectId = declaredWs.projectId;
                      effectiveWorkspaceId = declaredWs.id;
                      mintProjectId = declaredWs.projectId === CONTROL_PLANE_DEFAULT_PROJECT_ID ? undefined : declaredWs.projectId;
                    } else if (allowStartCwdFallback && requestCwd) {
                      const cwdWorkspace = this.controlPlaneRuntime.resolveWorkspaceForSession({ cwd: requestCwd });
                      if (requestProjectId && requestProjectId !== cwdWorkspace.projectId) {
                        throw new CapabilityError(
                          'PROJECT_MISMATCH',
                          `Requested project '${requestProjectId}' conflicts with cwd project '${cwdWorkspace.projectId}'`,
                          { requestedProjectId: requestProjectId, cwdProjectId: cwdWorkspace.projectId, cwd: requestCwd }
                        );
                      }
                      if (requestWorkspaceId && requestWorkspaceId !== cwdWorkspace.id) {
                        throw new CapabilityError(
                          'WORKSPACE_MISMATCH',
                          `Requested workspace '${requestWorkspaceId}' conflicts with cwd workspace '${cwdWorkspace.id}'`,
                          { requestedWorkspaceId: requestWorkspaceId, cwdWorkspaceId: cwdWorkspace.id, cwd: requestCwd }
                        );
                      }
                      if (boundRecord?.projectId && cwdWorkspace.projectId !== boundRecord.projectId) {
                        throw new CapabilityError(
                          'PROJECT_MISMATCH',
                          `Resolved cwd project '${cwdWorkspace.projectId}' conflicts with bound attachment project '${boundRecord.projectId}'`,
                          { cwdProjectId: cwdWorkspace.projectId, attachmentProjectId: boundRecord.projectId, cwd: requestCwd }
                        );
                      }
                      if (boundRecord?.workspaceId && cwdWorkspace.id !== boundRecord.workspaceId) {
                        throw new CapabilityError(
                          'WORKSPACE_MISMATCH',
                          `Resolved cwd workspace '${cwdWorkspace.id}' conflicts with bound attachment workspace '${boundRecord.workspaceId}'`,
                          { cwdWorkspaceId: cwdWorkspace.id, attachmentWorkspaceId: boundRecord.workspaceId, cwd: requestCwd }
                        );
                      }
                      if (cwdWorkspace.projectId !== CONTROL_PLANE_DEFAULT_PROJECT_ID) {
                        startWouldDeny = true;
                        startWouldDenyCode = startWouldDenyCode || 'PROJECT_IDENTITY_REQUIRED';
                      }
                      effectiveProjectId = cwdWorkspace.projectId;
                      effectiveWorkspaceId = cwdWorkspace.id;
                      mintProjectId = cwdWorkspace.projectId === CONTROL_PLANE_DEFAULT_PROJECT_ID ? undefined : cwdWorkspace.projectId;
                    } else if (requestProjectId && requestWorkspaceId) {
                      let explicitWs;
                      try {
                        explicitWs = this.controlPlaneRuntime.resolveWorkspaceForSession({
                          projectId: requestProjectId,
                          workspaceId: requestWorkspaceId,
                        });
                      } catch (err: unknown) {
                        if (err instanceof Error && err.message.includes('Workspace does not belong to Project')) {
                          throw new CapabilityError('PROJECT_MISMATCH', err.message, {
                            requestedProjectId: requestProjectId,
                            requestedWorkspaceId: requestWorkspaceId,
                          });
                        }
                        throw err;
                      }
                      effectiveProjectId = explicitWs.projectId;
                      effectiveWorkspaceId = explicitWs.id;
                      mintProjectId = explicitWs.projectId === CONTROL_PLANE_DEFAULT_PROJECT_ID ? undefined : explicitWs.projectId;
                    } else if (boundRecord?.projectId) {
                      effectiveProjectId = requestProjectId ?? boundRecord.projectId;
                      effectiveWorkspaceId = requestWorkspaceId ?? boundRecord.workspaceId;
                      if (effectiveProjectId && effectiveWorkspaceId) {
                        const boundWs = this.controlPlaneRuntime.resolveWorkspaceForSession({
                          projectId: effectiveProjectId,
                          workspaceId: effectiveWorkspaceId,
                        });
                        effectiveProjectId = boundWs.projectId;
                        effectiveWorkspaceId = boundWs.id;
                      }
                      mintProjectId = effectiveProjectId === CONTROL_PLANE_DEFAULT_PROJECT_ID ? undefined : effectiveProjectId;
                    } else if (requestProjectId) {
                      if (requestProjectId === CONTROL_PLANE_DEFAULT_PROJECT_ID) {
                        mintProjectId = undefined;
                      } else {
                        if (typeof this.controlPlaneRuntime.projects?.listProjects === 'function') {
                          const openProject = this.controlPlaneRuntime.projects.listProjects().some(
                            (proj) => proj.id === requestProjectId && proj.state === 'open'
                          );
                          if (!openProject) {
                            throw new CapabilityError(
                              'PROJECT_MISMATCH',
                              `Requested project '${requestProjectId}' is not an open registered project`,
                              { requestedProjectId: requestProjectId }
                            );
                          }
                        }
                        mintProjectId = requestProjectId;
                      }
                    } else {
                      const defaultWs = this.controlPlaneRuntime.resolveWorkspaceForSession({});
                      effectiveProjectId = defaultWs.projectId;
                      effectiveWorkspaceId = defaultWs.id;
                      mintProjectId = defaultWs.projectId === CONTROL_PLANE_DEFAULT_PROJECT_ID ? undefined : defaultWs.projectId;
                    }
                  }
                  mintTarget = await this.resolveMintTarget({ projectId: mintProjectId });
                  const mintHost = mintTarget?.host ?? this.tabHost;
                  const reusableBlankId = typeof mintHost.findReusableIdleBlankTab === 'function'
                    ? mintHost.findReusableIdleBlankTab({
                        projectId: mintTarget?.projectId ?? mintProjectId,
                        capsuleId: mintTarget?.capsuleId,
                      })
                    : undefined;
                  if (reusableBlankId) {
                    tabId = reusableBlankId;
                  } else {
                    tabId = mintHost.createTab('about:blank', wantsVisibleTab, {
                      plane: wantsVisibleTab ? 'user' : 'agent',
                      ...(mintTarget?.capsuleId ? { capsuleId: mintTarget.capsuleId } : {}),
                      ...(mintTarget?.projectId ? { projectId: mintTarget.projectId } : {}),
                    });
                    mintedTabs.push({ id: tabId, host: mintHost });
                  }
                }
              }
            }
            const resolvedStartHost = mintTarget?.host ?? this.tabHost;
            if (
              isPersonalOwnerProjectId(effectiveProjectId) ||
              this.controlPlaneRuntime.projects?.isPersonalOwnerProject?.(effectiveProjectId) ||
              isPersonalOwnerWorkspaceId(effectiveWorkspaceId) ||
              isPersonalOwnerProjectId(mintTarget?.projectId) ||
              isPersonalOwnerCapsuleId(mintTarget?.capsuleId) ||
              this.isPersonalOwnerHost(resolvedStartHost) ||
              (tabId && this.isPersonalOwnerTabRpc(tabId, resolvedStartHost))
            ) {
              throw new CapabilityError(
                'POLICY_DENIED',
                `Project "${PERSONAL_OWNER_PROJECT_NAME}" is locked for owner use only and cannot host agent sessions.`,
                { code: PERSONAL_OWNER_LOCK_CODE },
              );
            }
            // Fail loud before a session exists: a session bound to a tab that was
            // never provisioned (or already died) turns every later call into a
            // confusing target error, and hides the real cause.
            if (!tabId || !this.hostTabExists(tabId, mintTarget?.host)) {
              throw new Error(`TAB_NOT_FOUND: no live agent tab is available for this session (tabId '${tabId || 'none provisioned'}')`);
            }
            // Phase 2: intentionally no `setAutomationTabId(tabId)` here. Each
            // attachment's binding lives in its own authority record; writing the
            // session's tab onto the process-global automation target would let one
            // session clobber another's bound invocation.
            const allowedCapabilityNames = Array.isArray(p.allowedCapabilityNames)
              ? p.allowedCapabilityNames.map(String)
              : typeof p.allowedCapabilityNames === 'string'
              ? p.allowedCapabilityNames.split(',').map((s: string) => s.trim()).filter(Boolean)
              : undefined;
            const forbiddenCapabilityNames = Array.isArray(p.forbiddenCapabilityNames)
              ? p.forbiddenCapabilityNames.map(String)
              : typeof p.forbiddenCapabilityNames === 'string'
              ? p.forbiddenCapabilityNames.split(',').map((s: string) => s.trim()).filter(Boolean)
              : undefined;
            const filterObj = p.capabilityFilter && typeof p.capabilityFilter === 'object' ? p.capabilityFilter as Record<string, unknown> : undefined;
            const effectiveAllowed = allowedCapabilityNames ?? (Array.isArray(filterObj?.allowedCapabilityNames) ? (filterObj!.allowedCapabilityNames as unknown[]).map(String) : undefined);
            const effectiveForbidden = forbiddenCapabilityNames ?? (Array.isArray(filterObj?.forbiddenCapabilityNames) ? (filterObj!.forbiddenCapabilityNames as unknown[]).map(String) : undefined);
            const hasFilter = Boolean((effectiveAllowed && effectiveAllowed.length > 0) || (effectiveForbidden && effectiveForbidden.length > 0));
            const sessionFilter: SessionCapabilityFilter | undefined = hasFilter ? {
              allowedCapabilityNames: effectiveAllowed,
              forbiddenCapabilityNames: effectiveForbidden,
            } : undefined;

            const ownerPid = typeof p.ownerPid === 'number' && p.ownerPid > 0 ? p.ownerPid : undefined;
            const allowCliCwdFallback = !(p0Mode === 'enforce' && !declaredProjectId && !terminalSessionId);
            let res;
            try {
              res = await this.controlPlaneRuntime.createCliSession({
                projectId: effectiveProjectId,
                workspaceId: effectiveWorkspaceId,
                declaredProjectId,
                declaredWorkspaceId,
                allowCwdFallback: allowCliCwdFallback,
                cwd: allowCliCwdFallback ? requestCwd : undefined,
                backendId: p.backendId || 'cli',
                grant: effectiveStartGrant,
                tabId,
                browserEpoch: p.browserEpoch,
                ttlMs: typeof p.ttlMs === 'number' ? Math.min(Math.max(p.ttlMs, 10_000), 86_400_000) : 7_200_000,
                ownerPid,
                originTerminalSessionId: terminalSessionId,
                shopId: resolvedShopCheck.shopId,
                environment: resolvedShopCheck.environment,
                actor: startActor,
              });
            } catch (err: unknown) {
              // Recover only from the project-policy refusal of a tab THIS call inferred:
              // the structured details name that exact tab, so an unrelated POLICY_DENIED
              // (or a refusal about another tab) is rethrown, not retried.
              const policyDetails = err instanceof CapabilityError && err.code === 'POLICY_DENIED' ? err.details : undefined;
              if (
                tabId &&
                !p.tabId &&
                terminalSessionId &&
                policyDetails?.tabId === tabId &&
                typeof policyDetails.measuredProjectId === 'string'
              ) {
                console.warn(
                  `[antifan] startSession: inferred tab '${tabId}' failed project policy check for terminal '${terminalSessionId}'. Provisioning a fresh tab in terminal project...`
                );
                const sessionHost = mintTarget?.host ?? this.tabHost;
                if (typeof sessionHost.releaseSessionTabPool === 'function') {
                  sessionHost.releaseSessionTabPool(terminalSessionId);
                }
                const prevMintedIndex = mintedTabs.findIndex((m) => m.id === tabId);
                if (prevMintedIndex >= 0) {
                  const prevMinted = mintedTabs[prevMintedIndex]!;
                  mintedTabs.splice(prevMintedIndex, 1);
                  try {
                    if (typeof prevMinted.host.closeTab === 'function') {
                      prevMinted.host.closeTab(prevMinted.id, 'agent-mint-rollback');
                    }
                  } catch (e) {
                    console.warn(`[antifan] Failed to close replaced minted tab ${prevMinted.id}`, e);
                  }
                  try {
                    if (typeof prevMinted.host.tombstoneTerminalAgentAffinity === 'function') {
                      prevMinted.host.tombstoneTerminalAgentAffinity(prevMinted.id);
                    }
                  } catch {}
                }
                const reusableRetryId = typeof sessionHost.findReusableIdleBlankTab === 'function'
                  ? sessionHost.findReusableIdleBlankTab({
                      terminalSessionId,
                      projectId: mintTarget?.projectId,
                      capsuleId: mintTarget?.capsuleId,
                    })
                  : undefined;
                if (reusableRetryId) {
                  tabId = reusableRetryId;
                } else {
                  tabId = sessionHost.createTab('about:blank', wantsVisibleTab, {
                    plane: wantsVisibleTab ? 'user' : 'agent',
                    createdByTerminalId: terminalSessionId,
                    ...(mintTarget?.capsuleId ? { capsuleId: mintTarget.capsuleId } : {}),
                    ...(mintTarget?.projectId ? { projectId: mintTarget.projectId } : {}),
                  });
                  mintedTabs.push({ id: tabId, host: sessionHost });
                }
                if (typeof sessionHost.bindTerminalAgentAffinity === 'function') {
                  sessionHost.bindTerminalAgentAffinity(terminalSessionId, terminalGen, tabId);
                  boundAffinityTerminalId = terminalSessionId;
                  boundAffinityHost = sessionHost;
                }
                if (!tabId || !this.hostTabExists(tabId, sessionHost)) {
                  throw new Error(`TAB_NOT_FOUND: no live agent tab is available for this session (tabId '${tabId || 'none provisioned'}')`);
                }
                res = await this.controlPlaneRuntime.createCliSession({
                  projectId: effectiveProjectId,
                  workspaceId: effectiveWorkspaceId,
                  declaredProjectId,
                  declaredWorkspaceId,
                  allowCwdFallback: allowCliCwdFallback,
                  cwd: allowCliCwdFallback ? requestCwd : undefined,
                  backendId: p.backendId || 'cli',
                  grant: effectiveStartGrant,
                  tabId,
                  browserEpoch: p.browserEpoch,
                  ttlMs: typeof p.ttlMs === 'number' ? Math.min(Math.max(p.ttlMs, 10_000), 86_400_000) : 7_200_000,
                  ownerPid,
                  originTerminalSessionId: terminalSessionId,
                  shopId: resolvedShopCheck.shopId,
                  environment: resolvedShopCheck.environment,
                  actor: startActor,
                });
              } else {
                throw err;
              }
            }

            if (!preCheckProjectId && declaredShopId) {
              try {
                resolvedShopCheck = this.validateDeclaredShopAndEnv(
                  res.launch.projectId,
                  res.launch.workspaceId,
                  declaredShopId,
                  declaredEnvironment,
                  p0Mode,
                );
                if (resolvedShopCheck.wouldDenyCode) {
                  startWouldDeny = true;
                  startWouldDenyCode = startWouldDenyCode || resolvedShopCheck.wouldDenyCode;
                }
                if (resolvedShopCheck.shopId || resolvedShopCheck.environment) {
                  await this.controlPlaneRuntime.runs.attachments.setAttachmentIdentityMetadata(res.launch.attachmentId, {
                    shopId: resolvedShopCheck.shopId,
                    environment: resolvedShopCheck.environment,
                    actor: startActor,
                  });
                }
              } catch (shopErr) {
                await this.controlPlaneRuntime.endCliSession(res.run.id, res.attempt.id, 'cancelled', 'shop_identity_mismatch').catch(() => {});
                throw shopErr;
              }
            }

            startAuditProjectId = res.launch.projectId;
            startAuditWorkspaceId = res.launch.workspaceId;
            startAuditShopId = resolvedShopCheck.shopId ?? startAuditShopId;
            startAuditEnv = resolvedShopCheck.environment;
            startAuditTabId = res.launch.tabId || tabId;

            if (p0Mode === 'warn' && startAuditTabId && typeof this.controlPlaneRuntime.resolveTabAffiliation === 'function') {
              const affil = this.controlPlaneRuntime.resolveTabAffiliation(startAuditTabId);
              if (affil?.projectId && affil.projectId !== res.launch.projectId) {
                startWouldDeny = true;
                startWouldDenyCode = startWouldDenyCode || 'POLICY_DENIED';
              }
            }

            this.emitPairingAudit({
              attachmentId: res.launch.attachmentId,
              actor: startActor,
              projectId: res.launch.projectId,
              workspaceId: res.launch.workspaceId,
              shopId: resolvedShopCheck.shopId,
              environment: resolvedShopCheck.environment,
              capability: 'antifan.cli.startSession',
              grant: effectiveStartGrant,
              tabId: startAuditTabId,
              redactedTarget: {
                p0Mode,
                ...(declaredProjectId ? { declaredProjectId } : {}),
                ...(declaredShopId ? { declaredShopId } : {}),
                ...(startAuditTabId ? { tabId: startAuditTabId } : {}),
              },
              outcome: startWouldDeny ? 'would-deny' : 'completed',
              wouldDeny: startWouldDeny,
              errorCode: startWouldDeny ? startWouldDenyCode : null,
            });
            if (sessionFilter) {
              this.sessionCapabilityFilters.set(res.launch.attachmentId, sessionFilter);
              if (res.run?.id) this.sessionCapabilityFilters.set(res.run.id, sessionFilter);
              if (res.attempt?.id) this.sessionCapabilityFilters.set(res.attempt.id, sessionFilter);
              if (this.controlPlaneRuntime?.capabilities) {
                this.controlPlaneRuntime.capabilities.setSessionFilter(res.launch.attachmentId, sessionFilter);
                if (res.run?.id) this.controlPlaneRuntime.capabilities.setSessionFilter(res.run.id, sessionFilter);
                if (res.attempt?.id) this.controlPlaneRuntime.capabilities.setSessionFilter(res.attempt.id, sessionFilter);
              }
            }
            // Master-token sockets retain full authority and may mint multiple CLI
            // sessions; only non-master sockets (attachment/mobile-authenticated) get
            // scoped to the single freshly-minted attachment for subsequent dispatch.
            if (!this.socketBridgeTokens.has(ws)) {
              this.socketAttachmentIds.set(ws, res.launch.attachmentId);
              let connectionId = this.socketConnectionIds.get(ws);
              if (!connectionId) {
                connectionId = `conn-${randomUUID()}`;
                this.socketConnectionIds.set(ws, connectionId);
              }
              (this.attachmentRegistry || this.controlPlaneRuntime?.runs?.attachments)?.registerConnection?.(res.launch.attachmentId, connectionId);
            }
            // Record any tab minted by this session in the attachment's tab ledger so
            // the session can close its own bootstrap tab even after rebinding elsewhere.
            if (mintedTabs.length > 0) {
              let tracked = this.sessionMintedBlankTabs.get(res.launch.attachmentId);
              if (!tracked) {
                tracked = new Set<string>();
                this.sessionMintedBlankTabs.set(res.launch.attachmentId, tracked);
              }
              for (const minted of mintedTabs) {
                tracked.add(minted.id);
              }
              if (typeof this.capabilityTransport?.recordSessionCreatedTab === 'function') {
                for (const minted of mintedTabs) {
                  this.capabilityTransport.recordSessionCreatedTab(res.launch.attachmentId, minted.id, {
                    projectId: res.launch.projectId,
                    workspaceId: res.launch.workspaceId,
                    originTerminalSessionId: terminalSessionId,
                  });
                }
              }
            }
            respond(true, {
              runId: res.run.id,
              attemptId: res.attempt.id,
              attachmentId: res.launch.attachmentId,
              secret: res.launch.secret,
              projectId: res.launch.projectId,
              workspaceId: res.launch.workspaceId,
              ...(resolvedShopCheck.shopId !== undefined ? { shopId: resolvedShopCheck.shopId } : {}),
              ...(resolvedShopCheck.environment !== undefined ? { environment: resolvedShopCheck.environment } : {}),
              grant: effectiveStartGrant,
              p0IdentityMode: p0Mode,
              tabId: res.launch.tabId || tabId,
              authorityRevision: res.launch.authorityRevision,
              host: this.host,
              port: this.port,
              expiresAt: res.launch.expiresAt,
              allowedCapabilityNames: effectiveAllowed,
              forbiddenCapabilityNames: effectiveForbidden,
              // Where the stdio proxy's own bounded core.* attempt store lives
              // (provenance `omp-proxy`, unit `proxy-attempt`). This bridge is
              // the only producer: the launcher forwards the value to the agent
              // child as ANTIFAN_PROXY_TELEMETRY_DIR, and a proxy started any
              // other way (bin `antifan-mcp`, `npm run mcp`, Codex) receives no
              // directory and writes nothing — there is no fallback path. The
              // Electron main process is the documented-safe caller of
              // getDataRoot() (directories are initialized before the bridge is
              // wired), so no probe happens on a CLI path here.
              proxyTelemetryDir: path.join(StorageLocations.getDataRoot(), 'telemetry', 'core-attempts'),
              // Which Electron instance answered. The launcher compares this with
              // its own pinned pid to detect a foreign attach (non-secret).
              runtimePid: process.pid,
            });
          } catch (err: unknown) {
            for (const minted of mintedTabs) {
              try {
                if (typeof minted.host.closeTab === 'function') {
                  minted.host.closeTab(minted.id, 'agent-mint-rollback');
                }
              } catch (e) {
                console.warn(`[antifan] startSession rollback: failed to close minted tab ${minted.id}`, e);
              }
              try {
                if (typeof minted.host.tombstoneTerminalAgentAffinity === 'function') {
                  minted.host.tombstoneTerminalAgentAffinity(minted.id);
                }
              } catch {}
            }
            if (boundAffinityTerminalId && boundAffinityHost) {
              try {
                if (typeof boundAffinityHost.releaseSessionTabPool === 'function') {
                  boundAffinityHost.releaseSessionTabPool(boundAffinityTerminalId);
                }
              } catch {}
            }
            if (err instanceof CapabilityError) {
              this.emitPairingAudit({
                actor: startActor,
                projectId: startAuditProjectId,
                workspaceId: startAuditWorkspaceId,
                shopId: startAuditShopId,
                environment: startAuditEnv,
                capability: 'antifan.cli.startSession',
                grant: startAuditGrant,
                tabId: startAuditTabId,
                outcome: 'denied',
                errorCode: err.code,
              });
              const errorText = err.message.startsWith(`${err.code}:`) ? err.message : `${err.code}: ${err.message}`;
              respond(false, { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) }, errorText);
            } else {
              const errorMsg = err instanceof Error ? err.message : String(err);
              this.emitPairingAudit({
                actor: startActor,
                projectId: startAuditProjectId,
                workspaceId: startAuditWorkspaceId,
                shopId: startAuditShopId,
                environment: startAuditEnv,
                capability: 'antifan.cli.startSession',
                grant: startAuditGrant,
                tabId: startAuditTabId,
                outcome: 'failed',
                errorCode: 'START_SESSION_FAILED',
              });
              respond(false, undefined, errorMsg);
            }
          }
          break;
        }
        case 'antifan.cli.endSession': {
          if (!this.controlPlaneRuntime) {
            respond(false, undefined, 'Control plane runtime is not available');
            break;
          }
          if (!p.runId || !p.attemptId || !p.attachmentId || !p.secret) {
            respond(false, undefined, 'runId, attemptId, attachmentId, and secret are required');
            break;
          }
          try {
            const attachmentRecord = this.controlPlaneRuntime.runs.attachments.getRecord(p.attachmentId);
            if (!attachmentRecord || !this.controlPlaneRuntime.runs.attachments.verifyAttachmentSecret(p.attachmentId, p.secret)) {
              respond(false, undefined, 'Unauthorized: invalid attachment credentials');
              break;
            }
            if (attachmentRecord.runId !== p.runId || attachmentRecord.attemptId !== p.attemptId) {
              respond(false, undefined, 'Lineage mismatch: attachment does not belong to specified run/attempt');
              break;
            }
            const endingBoundTabId = attachmentRecord.tabId || attachmentRecord.browserTarget?.tabId;
            if (this.tabHost.clearAllAgentWorking) {
              this.tabHost.clearAllAgentWorking();
            }
            const res = await this.controlPlaneRuntime.endCliSession(
              p.runId,
              p.attemptId,
              p.outcome === 'failed' || p.outcome === 'cancelled' ? p.outcome : 'completed',
              p.error
            );
            if (p.attachmentId) {
              this.sessionCapabilityFilters.delete(p.attachmentId);
              this.controlPlaneRuntime?.capabilities?.removeSessionFilter(p.attachmentId);
            }
            if (p.runId) {
              this.sessionCapabilityFilters.delete(p.runId);
              this.controlPlaneRuntime?.capabilities?.removeSessionFilter(p.runId);
            }
            if (p.attemptId) {
              this.sessionCapabilityFilters.delete(p.attemptId);
              this.controlPlaneRuntime?.capabilities?.removeSessionFilter(p.attemptId);
            }
            // Clean up an unused automation-minted about:blank anchor tab as soon as the
            // session ends cleanly and no other live attachment/affinity/focus holds it.
            const mintedIds = this.sessionMintedBlankTabs.get(p.attachmentId);
            this.sessionMintedBlankTabs.delete(p.attachmentId);
            const reapTargets = new Set<string>();
            if (endingBoundTabId) reapTargets.add(endingBoundTabId);
            if (mintedIds) {
              for (const mintedId of mintedIds) reapTargets.add(mintedId);
            }
            for (const targetId of reapTargets) {
              try {
                const ownerHost = this.hostForRpcTab(targetId);
                ownerHost?.reapIdleBlankTabIfOrphan?.(targetId);
              } catch {}
            }
            respond(true, res);
          } catch (err: unknown) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            respond(false, undefined, errorMsg);
          }
          break;
        }
        case 'antifan.cli.renewSession':
        case 'antifan.cli.heartbeat': {
          if (!this.controlPlaneRuntime) {
            respond(false, undefined, 'Control plane runtime is not available');
            break;
          }
          const attachmentId = typeof p.attachmentId === 'string' ? p.attachmentId : undefined;
          const secret = typeof p.secret === 'string' ? p.secret : undefined;
          if (!attachmentId || !secret) {
            respond(false, undefined, 'attachmentId and secret are required for session renewal');
            break;
          }
          if (boundAttachmentId && attachmentId !== boundAttachmentId) {
            respond(false, undefined, 'ATTACHMENT_INVALID: Cross-attachment renew denied: connection is bound to a different attachment');
            break;
          }
          try {
            const extensionMs = typeof p.extensionMs === 'number' && p.extensionMs > 0 ? p.extensionMs : undefined;
            const ownerPid = typeof p.ownerPid === 'number' ? p.ownerPid : undefined;
            // The renewing transport's identity: the registry counts this socket among
            // the record's live owners and releases it when the last one closes — the
            // only reachable release for an attachment whose renewals carry no pid.
            let connectionId = this.socketConnectionIds.get(ws);
            if (!connectionId) {
              connectionId = `conn-${randomUUID()}`;
              this.socketConnectionIds.set(ws, connectionId);
            }
            // Forwarded untouched through the runtime seam to the registry, which is
            // where `connectionId` is declared (the runtime signature stays narrower).
            const renewal = { extensionMs, ownerPid, connectionId };
            const res = await this.controlPlaneRuntime.renewCliSession(attachmentId, secret, renewal);
            respond(true, res);
          } catch (err: unknown) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            respond(false, undefined, errorMsg);
          }
          break;
        }
        case 'antifan.agentMove': {
          const targetTabId = (typeof p.tabId === 'string' && p.tabId.trim())
            ? p.tabId.trim()
            : (this.boundTabIdFor(boundAttachmentId) || this.tabHost.getActiveTabId?.() || undefined);
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.agentMove', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const ok = await targetHost.agentMove({ selector: p.selector, ref: p.ref, x: p.x, y: p.y, label: p.label, tabId: targetTabId, paneId: p.paneId });
          respond(ok, { moved: ok });
          break;
        }
        case 'agentTrajectory':
        case 'antifan.agentTrajectory': {
          const targetTabId = (typeof p.tabId === 'string' && p.tabId.trim())
            ? p.tabId.trim()
            : (this.boundTabIdFor(boundAttachmentId) || this.tabHost.getActiveTabId?.() || undefined);
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.agentTrajectory', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const result = await targetHost.agentTrajectory({
            steps: p.steps,
            speed: p.speed,
            smoothScroll: p.smoothScroll,
            tabId: targetTabId,
            paneId: p.paneId,
          });
          respond(Boolean(result.success), result);
          break;
        }


        case 'getRuntimeBinding':
        case 'antifan.getRuntimeBinding': {
          if (!this.runtimeBindingProvider) {
            respond(false, undefined, 'Runtime binding is unavailable');
            break;
          }
          respond(true, this.runtimeBindingProvider());
          break;
        }

        case 'openTab':
        case 'antifan.openTab': {
          // A tab minted after the quit committed, or while a close was already authorized,
          // would arrive where no membership re-read can see it: the assert and the registered
          // operation bracket the creation itself, the way every sibling page RPC is gated.
          this.assertApplicationAdmitsWork('antifan.openTab');
          const isAgentCaller = Boolean(boundAttachmentId || p.attachmentId);
          const activate = Boolean(p.activate ?? false);
          const isEphemeral = Boolean(p.ephemeral === true);
          // The tab does not exist yet, so the operation is attributed to the page the caller
          // is working from: that is the page whose window owns the new tab, and the window's
          // own close is the attempt that would otherwise destroy it mid-mint.
          const boundTabId = this.boundTabIdFor(boundAttachmentId);
          // A bound attachment whose recorded tab is gone must refuse: minting under
          // the construction host's arbitrary active tab is the same wrong-window
          // land-and-die shape this routing exists to kill.
          if (boundAttachmentId && !boundTabId) {
            const registry = this.attachmentRegistry || this.controlPlaneRuntime?.runs?.attachments;
            const rec = registry?.getRecord?.(boundAttachmentId);
            const recordedTabId = rec?.tabId || rec?.browserTarget?.tabId;
            if (recordedTabId) {
              throw new CapabilityError(
                'TARGET_STALE',
                `antifan.openTab refused: the bound tab '${recordedTabId}' for attachment '${boundAttachmentId}' is dead; minting under another window's active tab would orphan the new tab outside the attachment's project`,
                { boundAttachmentId, boundTabId: recordedTabId, recovery: 'rebind_target to a live tab in the attachment project' }
              );
            }
          }
          const targetTabId = boundTabId || this.tabHost.getActiveTabId?.() || undefined;
          this.enforceDirectRpcForMeLock('antifan.openTab', p, {
            tabId: targetTabId,
            attachmentId: boundAttachmentId,
          });
          const release = this.admitDirectRpcOperation('antifan.openTab', targetTabId);
          try {
            // The new tab belongs to the window its attributed tab belongs to and carries
            // that tab's capsule — minting on the construction host would land it (and its
            // lifecycle) in whichever window happened to boot first.
            const openAttachmentId = boundAttachmentId || (typeof p.attachmentId === 'string' && p.attachmentId.trim() ? p.attachmentId.trim() : undefined);
            const openAttachmentRecord = openAttachmentId
              ? (this.attachmentRegistry || this.controlPlaneRuntime?.runs?.attachments)?.getRecord?.(openAttachmentId)
              : undefined;
            const originTerminalSessionId = openAttachmentRecord?.originTerminalSessionId;
            const mintTarget = await this.resolveMintTarget({ boundTabId: targetTabId });
            const mintHost = mintTarget?.host ?? this.tabHost;
            this.enforceDirectRpcForMeLock('antifan.openTab', p, {
              tabId: targetTabId,
              host: mintHost,
              projectId: mintTarget?.projectId,
              capsuleId: mintTarget?.capsuleId,
              attachmentId: boundAttachmentId,
            });
            const tabId = mintHost.createTab(p.url, activate, {
              ephemeral: isEphemeral,
              ...(p.userFacing === true ? { plane: 'user' as const } : isAgentCaller ? { plane: 'agent' as const } : {}),
              ...(originTerminalSessionId ? { createdByTerminalId: originTerminalSessionId } : {}),
              ...(mintTarget?.capsuleId ? { capsuleId: mintTarget.capsuleId } : {}),
              ...(mintTarget?.projectId ? { projectId: mintTarget.projectId } : {}),
            });
            // A bound session's mint must land in its session pool the same way the
            // capability path adopts (`browser-control-port.openTab`): without pool
            // membership an ephemeral tab is invisible to tabs.list and
            // unreachable by session-owned reads until a rebind happens.
            if (boundTabId && typeof mintHost.adoptChildTabForBoundTab === 'function') {
              const adopted = mintHost.adoptChildTabForBoundTab(boundTabId, tabId, 'agent_spawned', boundTabId);
              if (!adopted) {
                try { mintHost.closeTab?.(tabId, 'agent-adopt-failed'); } catch {}
                respond(false, undefined, `antifan.openTab refused: minted tab '${tabId}' could not be adopted into session '${boundTabId}' (pool refused or anchor died mid-mint); the tab was closed instead of leaking outside the session`);
                break;
              }
            }
            if (p.bind === true) {
              const effectiveAttachmentId =
                boundAttachmentId ||
                (typeof p.attachmentId === 'string' && p.attachmentId.trim() ? p.attachmentId.trim() : undefined);
              const registry = this.attachmentRegistry || this.controlPlaneRuntime?.runs?.attachments;
              const record = effectiveAttachmentId && registry ? registry.getRecord(effectiveAttachmentId) : undefined;
              if (effectiveAttachmentId && registry && record) {
                const liveDocGen =
                  typeof mintHost.getDocumentGeneration === 'function'
                    ? mintHost.getDocumentGeneration(tabId)
                    : undefined;
                const liveUrl =
                  this.getLiveTabUrl(tabId, mintHost) ??
                  (typeof p.url === 'string' && p.url.trim().length > 0 ? p.url.trim() : undefined);
                await registry.updateAttachmentTab(
                  effectiveAttachmentId,
                  tabId,
                  typeof liveDocGen === 'number' && Number.isFinite(liveDocGen) && liveDocGen > 0
                    ? Math.floor(liveDocGen)
                    : 1,
                  undefined,
                  liveUrl
                );
              }
            }
            respond(true, { tabId });
          } finally {
            release();
          }
          break;
        }

        case 'switchTab':
        case 'antifan.switchTab': {
          const targetTabId = typeof p.tabId === 'string' ? p.tabId : undefined;
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.switchTab', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const ok = targetHost.switchTab(p.tabId, { plane: 'agent' });
          respond(ok, { switched: ok });
          break;
        }

        case 'closeTab':
        case 'antifan.closeTab': {
          const targetTabId = typeof p.tabId === 'string' ? p.tabId : undefined;
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.closeTab', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const ok = targetHost.closeTab(p.tabId, 'bridge-rpc');
          respond(ok, { closed: ok });
          break;
        }

        case 'navigate':
        case 'antifan.navigate': {
          this.assertApplicationAdmitsWork('antifan.navigate');
          const target = this.resolveDirectRpcTargetTab(p.tabId, boundAttachmentId, p.attachmentId);
          if ('error' in target) {
            respond(false, undefined, target.error);
            break;
          }
          const targetHost = this.hostForRpcTab(target.tabId);
          this.enforceDirectRpcForMeLock('antifan.navigate', p, {
            tabId: target.tabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const release = this.admitDirectRpcOperation('antifan.navigate', target.tabId);
          try {
            const ok = targetHost.navigate(target.tabId, p.url);
            let authorityRevision: string | undefined;
            if (ok) {
              const effectiveAttachmentId =
                boundAttachmentId ||
                (typeof p.attachmentId === 'string' && p.attachmentId.trim() ? p.attachmentId.trim() : undefined);
              const registry = this.attachmentRegistry || this.controlPlaneRuntime?.runs?.attachments;
              const record = effectiveAttachmentId && registry ? registry.getRecord(effectiveAttachmentId) : undefined;
              const recordedTabId = record?.tabId || record?.browserTarget?.tabId;
              if (effectiveAttachmentId && registry && record && (!recordedTabId || recordedTabId === target.tabId)) {
                const liveDocGen =
                  typeof targetHost.getDocumentGeneration === 'function'
                    ? targetHost.getDocumentGeneration(target.tabId)
                    : undefined;
                const liveUrl =
                  this.getLiveTabUrl(target.tabId, targetHost) ??
                  (typeof p.url === 'string' && p.url.trim().length > 0 ? p.url.trim() : undefined);
                const nextRev = await registry.updateAttachmentTab(
                  effectiveAttachmentId,
                  target.tabId,
                  typeof liveDocGen === 'number' && Number.isFinite(liveDocGen) && liveDocGen > 0
                    ? Math.floor(liveDocGen)
                    : (record.documentGeneration || record.browserTarget?.documentGeneration || 1),
                  undefined,
                  liveUrl
                );
                if (nextRev) authorityRevision = nextRev;
              }
            }
            respond(ok, { navigated: ok, ...(authorityRevision ? { authorityRevision } : {}) });
          } finally {
            release();
          }
          break;
        }

        case 'reload':
        case 'antifan.reload': {
          this.assertApplicationAdmitsWork('antifan.reload');
          const target = this.resolveDirectRpcTargetTab(p.tabId, boundAttachmentId, p.attachmentId);
          if ('error' in target) {
            respond(false, undefined, target.error);
            break;
          }
          const targetHost = this.hostForRpcTab(target.tabId);
          this.enforceDirectRpcForMeLock('antifan.reload', p, {
            tabId: target.tabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const release = this.admitDirectRpcOperation('antifan.reload', target.tabId);
          try {
            const ok = targetHost.reload(target.tabId);
            respond(ok, { reloaded: ok });
          } finally {
            release();
          }
          break;
        }

        case 'goBack':
        case 'antifan.goBack': {
          this.assertApplicationAdmitsWork('antifan.goBack');
          const target = this.resolveDirectRpcTargetTab(p.tabId, boundAttachmentId, p.attachmentId);
          if ('error' in target) {
            respond(false, undefined, target.error);
            break;
          }
          const targetHost = this.hostForRpcTab(target.tabId);
          this.enforceDirectRpcForMeLock('antifan.goBack', p, {
            tabId: target.tabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const release = this.admitDirectRpcOperation('antifan.goBack', target.tabId);
          try {
            const ok = targetHost.goBack(target.tabId);
            respond(ok, { wentBack: ok });
          } finally {
            release();
          }
          break;
        }

        case 'goForward':
        case 'antifan.goForward': {
          this.assertApplicationAdmitsWork('antifan.goForward');
          const target = this.resolveDirectRpcTargetTab(p.tabId, boundAttachmentId, p.attachmentId);
          if ('error' in target) {
            respond(false, undefined, target.error);
            break;
          }
          const targetHost = this.hostForRpcTab(target.tabId);
          this.enforceDirectRpcForMeLock('antifan.goForward', p, {
            tabId: target.tabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const release = this.admitDirectRpcOperation('antifan.goForward', target.tabId);
          try {
            const ok = targetHost.goForward(target.tabId);
            respond(ok, { wentForward: ok });
          } finally {
            release();
          }
          break;
        }

        case 'toggleInspect':
        case 'antifan.toggleInspect': {
          this.enforceDirectRpcForMeLock('antifan.toggleInspect', p, {
            tabId: this.tabHost.getActiveTabId?.() || undefined,
            host: this.tabHost,
            attachmentId: boundAttachmentId,
          });
          const inspecting = this.tabHost.toggleInspect();
          respond(true, { inspecting });
          break;
        }

        case 'toggleRuler':
        case 'antifan.toggleRuler': {
          this.enforceDirectRpcForMeLock('antifan.toggleRuler', p, {
            tabId: this.tabHost.getActiveTabId?.() || undefined,
            host: this.tabHost,
            attachmentId: boundAttachmentId,
          });
          const active = this.tabHost.toggleRuler();
          respond(true, { active });
          break;
        }

        case 'toggleFontFinder':
        case 'antifan.toggleFontFinder': {
          this.enforceDirectRpcForMeLock('antifan.toggleFontFinder', p, {
            tabId: this.tabHost.getActiveTabId?.() || undefined,
            host: this.tabHost,
            attachmentId: boundAttachmentId,
          });
          const active = this.tabHost.toggleFontFinder();
          respond(true, { active });
          break;
        }

        case 'toggleSidebar':
        case 'antifan.toggleSidebar': {
          this.enforceDirectRpcForMeLock('antifan.toggleSidebar', p, {
            tabId: this.tabHost.getActiveTabId?.() || undefined,
            host: this.tabHost,
            attachmentId: boundAttachmentId,
          });
          const isOpen = this.tabHost.toggleSidebar();
          respond(true, { isOpen });
          break;
        }


        case 'terminalInput':
        case 'antifan.terminalInput': {
          if (typeof p.text === 'string') {
            const tm = TerminalManager.getInstance();
            // The manager answers false when the input provably did not reach a shell; an
            // in-process manager that answers nothing is treated as delivered.
            let delivered: boolean | void;
            if (p.sessionId) {
              // An agent attachment is scoped to its own session; a companion grant follows the
              // user-plane rule; a master-token socket is unscoped and addresses any session.
              const attachmentOwnsSession = !boundAttachmentId
                || this.terminalWriteForAttachment(p.sessionId, boundAttachmentId, p.attachmentId);
              const mobileMayDrive = !mobileGrant || this.mobileMayDriveTerminal(mobileGrant, p.sessionId);
              if (!attachmentOwnsSession || !mobileMayDrive) {
                respond(false, undefined, 'TERMINAL_FORBIDDEN: caller may not operate this terminal session');
                break;
              }
              delivered = await this.holdProcessAdmission('terminalInput', () => tm.writeTo(p.sessionId, p.text));
            } else if (boundAttachmentId) {
              // Attachment callers must never fall back to the user's active shell.
              // Reject with TERMINAL_FORBIDDEN unless a sessionId is required.
              respond(false, undefined, 'TERMINAL_FORBIDDEN: terminalSessionId is required for attachment input');
              break;
            } else if (mobileGrant) {
              const effectiveSessionId = tm.getActiveSessionId();
              const mobileMayDrive = this.mobileMayDriveTerminal(mobileGrant, effectiveSessionId);
              if (!mobileMayDrive) {
                respond(false, undefined, 'TERMINAL_FORBIDDEN: caller may not operate this terminal session');
                break;
              }
              delivered = await this.holdProcessAdmission('terminalInput', () => tm.write(p.text));
            } else {
              delivered = await this.holdProcessAdmission('terminalInput', () => tm.write(p.text));
            }
            respond(true, { written: delivered !== false });
          } else {
            respond(false, undefined, 'Missing text in terminalInput');
          }
          break;
        }

        case 'terminalSendKey':
        case 'antifan.terminalSendKey': {
          const keyMap: Record<string, string> = {
            ctrl_c: '\x03',
            ctrl_d: '\x04',
            ctrl_z: '\x1a',
            ctrl_l: '\x0c',
            tab: '\t',
            up: '\x1b[A',
            down: '\x1b[B',
            right: '\x1b[C',
            left: '\x1b[D',
            enter: '\r',
            escape: '\x1b',
            backspace: '\x7f',
            clear: '\x0c',
          };
          const key = typeof p.key === 'string' ? p.key.toLowerCase() : '';
          const sequence = keyMap[key] ?? p.sequence;
          if (typeof sequence === 'string') {
            const tm = TerminalManager.getInstance();
            let delivered: boolean | void;
            if (p.sessionId) {
              // Same plane resolution as terminalInput: an agent attachment and a companion grant
              // are gated, a master-token socket is unscoped.
              const attachmentOwnsSession = !boundAttachmentId
                || this.terminalWriteForAttachment(p.sessionId, boundAttachmentId, p.attachmentId);
              const mobileMayDrive = !mobileGrant || this.mobileMayDriveTerminal(mobileGrant, p.sessionId);
              if (!attachmentOwnsSession || !mobileMayDrive) {
                respond(false, undefined, 'TERMINAL_FORBIDDEN: caller may not operate this terminal session');
                break;
              }
              delivered = await this.holdProcessAdmission('terminalSendKey', () => tm.writeTo(p.sessionId, sequence));
            } else if (boundAttachmentId) {
              respond(false, undefined, 'TERMINAL_FORBIDDEN: terminalSessionId is required for attachment key input');
              break;
            } else if (mobileGrant) {
              const effectiveSessionId = tm.getActiveSessionId();
              const mobileMayDrive = this.mobileMayDriveTerminal(mobileGrant, effectiveSessionId);
              if (!mobileMayDrive) {
                respond(false, undefined, 'TERMINAL_FORBIDDEN: caller may not operate this terminal session');
                break;
              }
              delivered = await this.holdProcessAdmission('terminalSendKey', () => tm.write(sequence));
            } else {
              delivered = await this.holdProcessAdmission('terminalSendKey', () => tm.write(sequence));
            }
            respond(true, { sent: delivered !== false, key });
          } else {
            respond(false, undefined, `Unknown key: ${p.key}`);
          }
          break;
        }

        case 'terminalListSessions':
        case 'antifan.terminalListSessions':
        case 'getTerminalSessions':
        case 'antifan.getTerminalSessions': {
          const tm = TerminalManager.getInstance();
          const homeTerminalId = boundAttachmentId ? this.attachmentHomeTerminal(boundAttachmentId) : undefined;
          const sessions = boundAttachmentId
            ? (homeTerminalId ? tm.listSessions().filter(s => isLiveSplitOf(tm, homeTerminalId, s.id)) : [])
            : this.visibleTerminalSessions(tm.listSessions(), mobileGrant);
          respond(true, {
            // A companion sees exactly the sessions it may operate: agent terminals stay hidden
            // from the mobile surface, matching its connect payload and terminal data frames.
            sessions,
            activeSessionId: this.visibleTerminalActiveId(sessions),
          });
          break;
        }

        case 'terminalGetFullBuffer':
        case 'antifan.terminalGetFullBuffer': {
          // The transcript RPC: session broadcasts carry only preview tails, so the
          // companion phone fetches the full retained buffer here — the same
          // getFullBuffer the desktop renderer hydrates from. Mobile grants already
          // passed the terminal.sync + user-plane gate above; a bound attachment may
          // only read a session it owns.
          const tm = TerminalManager.getInstance();
          const targetId = typeof p.sessionId === 'string' && p.sessionId.trim()
            ? p.sessionId.trim()
            : tm.getActiveSessionId();
          if (boundAttachmentId && !this.attachmentMayReachTerminal(boundAttachmentId, targetId)) {
            respond(false, undefined, 'TERMINAL_FORBIDDEN: attachment may only read the split panes of its own terminal');
            break;
          }
          if (mobileGrant && !this.userPlaneMayReachTerminal(targetId)) {
            respond(false, undefined, 'TERMINAL_FORBIDDEN: caller may not read an agent-owned terminal session');
            break;
          }
          respond(true, await Promise.resolve(tm.getFullBuffer(targetId)));
          break;
        }

        case 'terminalSwitchSession':
        case 'antifan.terminalSwitchSession': {
          if (boundAttachmentId) {
            // Switching changes the terminal the user is looking at, which is never an agent's to move.
            respond(false, undefined, 'TERMINAL_FORBIDDEN: attachment callers may not switch the active terminal');
            break;
          }
          if (typeof p.sessionId === 'string') {
            const tm = TerminalManager.getInstance();
            if (mobileGrant && !this.userPlaneMayReachTerminal(p.sessionId)) {
              respond(false, undefined, 'TERMINAL_FORBIDDEN: caller may not target an agent-owned terminal session');
              break;
            }
            const switched = await this.holdProcessAdmission('terminalSwitchSession', () => tm.switchSession(p.sessionId));
            respond(switched, {
              switched,
              activeSessionId: this.visibleTerminalActiveId(this.visibleTerminalSessions(tm.listSessions(), mobileGrant)),
            });
          } else {
            respond(false, undefined, 'Missing sessionId');
          }
          break;
        }

        case 'terminalNewSession':
        case 'antifan.terminalNewSession': {
          if (boundAttachmentId) {
            // An agent never mints a base shell: terminal.create adds a split under its home terminal.
            respond(false, undefined, 'TERMINAL_FORBIDDEN: attachment callers create terminals through terminal.create (a split under their own terminal)');
            break;
          }
          const tm = TerminalManager.getInstance();
          // The caller's workspace, not the daemon's ambient selection: a PTY filed under
          // whichever capsule the daemon happens to hold is invisible to the window that asked
          // for it. An explicit capsule on the request wins; otherwise it comes from the tab
          // this caller is bound to, the same affiliation the neighbouring terminal cases
          // resolve their target through.
          const explicitCapsuleId = typeof p.capsuleId === 'string' && p.capsuleId.trim() ? p.capsuleId.trim() : undefined;
          const boundTabId = this.boundTabIdFor(boundAttachmentId);
          const capsuleId = explicitCapsuleId
            // A bound tab that carries no capsule means no project claims its terminal, which
            // is the sentinel — not the daemon's ambient capsule, which another window set.
            ?? (boundTabId ? this.tabHost.getTabCapsuleId?.(boundTabId) || DEFAULT_TERMINAL_CAPSULE_ID : undefined);
          if (
            (capsuleId && isPersonalOwnerCapsuleId(capsuleId)) ||
            (boundTabId && this.isPersonalOwnerTabRpc(boundTabId)) ||
            (typeof p.cwd === 'string' && isPersonalOwnerPath(p.cwd))
          ) {
            throw new CapabilityError(
              'POLICY_DENIED',
              `Agent terminal sessions cannot be created inside personal project "${PERSONAL_OWNER_PROJECT_NAME}".`,
              { code: PERSONAL_OWNER_LOCK_CODE },
            );
          }
          // A PTY minted after the quit committed would outlive the windows that asked for it,
          // and admitting before this await would not prove the mint is still allowed when it
          // happens: the assert and the registration share one synchronous step.
          // Ownership is the agent's own, never the window its bound tab sits in: a bridge socket
          // mints on behalf of an agent surface, so the row must not fall into a project window's
          // sidebar scope. A caller with no bound tab mints `agent:unbound` — never a project key.
          const sessionId = await this.holdProcessAdmission('terminalNewSession', () =>
            tm.createSession(p.cwd, capsuleId, agentTerminalOwnerKey(boundTabId))
          );
          const sessions = this.visibleTerminalSessions(tm.listSessions(), mobileGrant);
          respond(true, {
            sessionId,
            sessions,
          });
          break;
        }

        case 'terminalCloseSession':
        case 'antifan.terminalCloseSession': {
          const tm = TerminalManager.getInstance();
          if (boundAttachmentId) {
            if (typeof p.sessionId !== 'string' || !p.sessionId.trim()) {
              respond(false, undefined, 'TERMINAL_FORBIDDEN: terminalSessionId is required for attachment close');
              break;
            }
            const verified = this.terminalWriteForAttachment(p.sessionId, boundAttachmentId, p.attachmentId);
            if (!verified) {
              respond(false, undefined, 'TERMINAL_FORBIDDEN: attachment does not own the target terminal session');
              break;
            }
          }
          const targetId = p.sessionId || tm.getActiveSessionId();
          if (mobileGrant && !this.mobileMayDriveTerminal(mobileGrant, targetId)) {
            respond(false, undefined, 'TERMINAL_FORBIDDEN: caller may not operate this terminal session');
            break;
          }
          // A bound caller only ever reaches a split pane (gated above), and a pane closes as a split.
          const closed = boundAttachmentId ? await tm.closeSplitSession(targetId) : await tm.closeSession(targetId);
          const sessions = this.visibleTerminalSessions(tm.listSessions(), mobileGrant);
          respond(closed, {
            closed,
            sessions,
            activeSessionId: this.visibleTerminalActiveId(sessions),
          });
          break;
        }

        case 'terminalRenameSession':
        case 'antifan.terminalRenameSession': {
          const tm = TerminalManager.getInstance();
          if (boundAttachmentId) {
            if (typeof p.sessionId !== 'string' || !p.sessionId.trim()) {
              respond(false, undefined, 'TERMINAL_FORBIDDEN: terminalSessionId is required for attachment rename');
              break;
            }
            const verified = this.terminalWriteForAttachment(p.sessionId, boundAttachmentId, p.attachmentId);
            if (!verified) {
              respond(false, undefined, 'TERMINAL_FORBIDDEN: attachment does not own the target terminal session');
              break;
            }
          }
          const targetId = p.id || p.sessionId || tm.getActiveSessionId();
          if (mobileGrant && !this.mobileMayDriveTerminal(mobileGrant, targetId)) {
            respond(false, undefined, 'TERMINAL_FORBIDDEN: caller may not operate this terminal session');
            break;
          }
          const renamed = await tm.renameSession(targetId, p.name || '');
          const sessions = this.visibleTerminalSessions(tm.listSessions(), mobileGrant);
          respond(renamed, {
            renamed,
            sessions,
          });
          break;
        }
        case 'terminalRestart':
        case 'antifan.terminalRestart': {
          const tm = TerminalManager.getInstance();
          if (boundAttachmentId) {
            // A restart acts on the active shell, which is never an agent's: it would reach its own home.
            respond(false, undefined, 'TERMINAL_FORBIDDEN: attachment callers may not restart terminals');
            break;
          }
          if (mobileGrant) {
            const effectiveSessionId = p.sessionId || tm.getActiveSessionId();
            if (!this.mobileMayDriveTerminal(mobileGrant, effectiveSessionId)) {
              respond(false, undefined, 'TERMINAL_FORBIDDEN: caller may not operate this terminal session');
              break;
            }
          }
          // Same ownership rule as terminalNewSession above: a restart through a bridge socket is an
          // agent mint. The replaced record keeps its own owner, and a restart that has to spawn the
          // manager's first record takes this key instead of the ambient one — never a project window's.
          await this.holdProcessAdmission('terminalRestart', () =>
            tm.restart(p.cwd, agentTerminalOwnerKey(this.boundTabIdFor(boundAttachmentId)))
          );
          respond(true, { restarted: true });
          break;
        }

        case 'terminalResize':
        case 'antifan.terminalResize': {
          const tm = TerminalManager.getInstance();
          if (boundAttachmentId && (typeof p.sessionId !== 'string' || !this.terminalWriteForAttachment(p.sessionId, boundAttachmentId, p.attachmentId))) {
            respond(false, undefined, 'TERMINAL_FORBIDDEN: attachment may only resize the split panes of its own terminal');
            break;
          }
          if (mobileGrant) {
            const effectiveSessionId = p.sessionId || tm.getActiveSessionId();
            if (!this.mobileMayDriveTerminal(mobileGrant, effectiveSessionId)) {
              respond(false, undefined, 'TERMINAL_FORBIDDEN: caller may not operate this terminal session');
              break;
            }
          }
          const cols = Number(p.cols) || 80;
          const rows = Number(p.rows) || 24;
          // The daemon-backed facade answers asynchronously: an unawaited resize would report
          // success for a resize the host refused and leave its rejection unhandled.
          if (p.sessionId) {
            await tm.resizeTo(p.sessionId, cols, rows);
          } else {
            await tm.resize(cols, rows);
          }
          respond(true, { resized: true, cols, rows });
          break;
        }

        case 'getTabs':
        case 'antifan.getTabs': {
          // Both halves of this snapshot come from one host, so a caller is never handed one
          // window's tab list beside another window's active tab. Attachment-authenticated
          // sockets are refused above, before reaching it: an agent names its own target, it is
          // never shown the foreground tab.
          const visibleTabs = this.resolveVisibleRpcTabList();
          const rawActive = this.tabHost.getActiveTabId();
          const safeActive = visibleTabs.some((t) => t.id === rawActive) ? rawActive : (visibleTabs[0]?.id || '');
          respond(true, { tabs: visibleTabs, activeTabId: safeActive });
          break;
        }

        case 'getDOM':
        case 'antifan.getDOM': {
          const targetTabId = (typeof p.tabId === 'string' && p.tabId.trim())
            ? p.tabId.trim()
            : (this.boundTabIdFor(boundAttachmentId) || this.tabHost.getActiveTabId?.() || undefined);
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.getDOM', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const release = this.admitDirectRpcOperation('antifan.getDOM', targetTabId);
          try {
            const dom = await targetHost.getDom(p.selector, targetTabId, p.paneId);
            respond(true, { html: dom });
          } finally {
            release();
          }
          break;
        }

        case 'captureScreenshot':
        case 'antifan.captureScreenshot': {
          const targetTabId = (typeof p.tabId === 'string' && p.tabId.trim())
            ? p.tabId.trim()
            : (this.boundTabIdFor(boundAttachmentId) || this.tabHost.getActiveTabId?.() || undefined);
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.captureScreenshot', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const release = this.admitDirectRpcOperation('antifan.captureScreenshot', targetTabId);
          try {
            const imageBase64 = await targetHost.captureScreenshot(undefined, targetTabId, p.paneId);
            if (!imageBase64 || imageBase64.length === 0) {
              // A target with no live compositor surface yields an empty capture; reporting it as
              // a successful capture would hand clients a 0-byte image.
              const message = 'Failed to capture a non-empty screenshot: the target has no live compositor surface';
              respond(false, { code: 'TARGET_STALE', message }, `TARGET_STALE: ${message}`);
              break;
            }
            respond(true, { imageBase64 });
          } finally {
            release();
          }
          break;
        }

        case 'evalJS':
        case 'antifan.evalJS': {
          const targetTabId = (typeof p.tabId === 'string' && p.tabId.trim())
            ? p.tabId.trim()
            : (this.boundTabIdFor(boundAttachmentId) || this.tabHost.getActiveTabId?.() || undefined);
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.evalJS', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const release = this.admitDirectRpcOperation('antifan.evalJS', targetTabId);
          try {
            const result = await targetHost.evalJs(p.expression, targetTabId, p.paneId);
            respond(true, { result });
          } finally {
            release();
          }
          break;
        }
        case 'persistTabs':
        case 'antifan.persistTabs': {
          this.tabHost.persistTabs();
          respond(true, { persisted: true });
          break;
        }
        case 'reloadScripts':
        case 'antifan.system.reloadScripts': {
          if (!this.isDev) {
            respond(false, undefined, 'FORBIDDEN: Soft reload is only permitted in development mode');
            break;
          }
          if (boundAttachmentId) {
            respond(false, undefined, 'FORBIDDEN: Attachment-bound connections cannot invoke administrative soft-reload');
            break;
          }
          const scriptId = typeof p?.scriptId === 'string' && p.scriptId.trim() ? p.scriptId.trim() : undefined;
          injectedScriptStore.clearOverrides(scriptId);
          const scripts = injectedScriptStore.listScripts();
          respond(true, {
            reloaded: true,
            scriptCount: scripts.length,
            scripts,
          });
          break;
        }

        case 'reloadUi':
        case 'antifan.system.reloadUi': {
          if (!this.isDev) {
            respond(false, undefined, 'FORBIDDEN: UI reload is only permitted in development mode');
            break;
          }
          if (boundAttachmentId) {
            respond(false, undefined, 'FORBIDDEN: Attachment-bound connections cannot invoke administrative UI reload');
            break;
          }
          this.tabHost.reloadWindow();
          respond(true, { reloaded: true, surfaces: ['toolbar', 'sidebar', 'terminal-windows'] });
          break;
        }

        case 'getScriptStatus':
        case 'antifan.system.getScriptStatus': {
          respond(true, {
            isDev: this.isDev,
            scripts: injectedScriptStore.listScripts(),
          });
          break;
        }

        case 'quit':
        case 'antifan.quit': {
          // Mirror the reloadUi refusal (:2506-2513). Without this guard any
          // attachment-bound connection — including an agent working in a tab — could
          // end the whole desktop the user is working in.
          if (boundAttachmentId) {
            respond(false, undefined, 'FORBIDDEN: Attachment-bound connections cannot quit the desktop');
            break;
          }
          respond(true, { quitting: true });
          setTimeout(() => {
            try { app.quit(); } catch {}
          }, 100);
          break;
        }

        case 'getStatus':
        case 'antifan.getStatus': {
          respond(true, this.getStatus());
          break;
        }

        case 'getLanIps':
        case 'antifan.getLanIps': {
          respond(true, this.getRemoteConnectionInfo());
          break;
        }

        // ─── Agent Browser Automation & Visual Cursor ───
        case 'agentClick':
        case 'antifan.agentClick': {
          const targetTabId = (typeof p.tabId === 'string' && p.tabId.trim())
            ? p.tabId.trim()
            : (this.boundTabIdFor(boundAttachmentId) || this.tabHost.getActiveTabId?.() || undefined);
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.agentClick', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const ok = await targetHost.agentClick({
            selector: p.selector,
            ref: p.ref,
            x: p.x,
            y: p.y,
            label: p.label,
            trusted: p.trusted,
            tabId: targetTabId,
            paneId: p.paneId,
          });
          respond(ok, { clicked: ok });
          break;
        }

        case 'agentType':
        case 'antifan.agentType': {
          const targetTabId = (typeof p.tabId === 'string' && p.tabId.trim())
            ? p.tabId.trim()
            : (this.boundTabIdFor(boundAttachmentId) || this.tabHost.getActiveTabId?.() || undefined);
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.agentType', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const ok = await targetHost.agentType({
            selector: p.selector,
            ref: p.ref,
            text: p.text,
            clear: p.clear,
            trusted: p.trusted,
            tabId: targetTabId,
            paneId: p.paneId,
          });
          respond(ok, { typed: ok });
          break;
        }

        case 'agentScroll':
        case 'antifan.agentScroll': {
          const targetTabId = (typeof p.tabId === 'string' && p.tabId.trim())
            ? p.tabId.trim()
            : (this.boundTabIdFor(boundAttachmentId) || this.tabHost.getActiveTabId?.() || undefined);
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.agentScroll', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const ok = await targetHost.agentScroll({
            deltaY: p.deltaY,
            selector: p.selector,
            ref: p.ref,
            tabId: targetTabId,
            paneId: p.paneId,
          });
          respond(ok, { scrolled: ok });
          break;
        }

        case 'agentHover':
        case 'antifan.agentHover': {
          const targetTabId = (typeof p.tabId === 'string' && p.tabId.trim())
            ? p.tabId.trim()
            : (this.boundTabIdFor(boundAttachmentId) || this.tabHost.getActiveTabId?.() || undefined);
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.agentHover', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const ok = await targetHost.agentHover({
            selector: p.selector,
            ref: p.ref,
            x: p.x,
            y: p.y,
            label: p.label,
            tabId: targetTabId,
            paneId: p.paneId,
          });
          respond(ok, { hovered: ok });
          break;
        }

        case 'agentHighlight':
        case 'antifan.agentHighlight': {
          const targetTabId = (typeof p.tabId === 'string' && p.tabId.trim())
            ? p.tabId.trim()
            : (this.boundTabIdFor(boundAttachmentId) || this.tabHost.getActiveTabId?.() || undefined);
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.agentHighlight', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const ok = await targetHost.agentHighlight({
            selector: p.selector,
            ref: p.ref,
            label: p.label,
            color: typeof p.color === 'string' ? p.color : undefined,
            tabId: targetTabId,
            paneId: p.paneId,
          });
          respond(ok, { highlighted: ok });
          break;
        }

        case 'agentClear':
        case 'antifan.agentClear': {
          const targetTabId = (typeof p.tabId === 'string' && p.tabId.trim())
            ? p.tabId.trim()
            : (this.boundTabIdFor(boundAttachmentId) || this.tabHost.getActiveTabId?.() || undefined);
          const targetHost = this.hostForRpcTab(targetTabId);
          this.enforceDirectRpcForMeLock('antifan.agentClear', p, {
            tabId: targetTabId,
            host: targetHost,
            attachmentId: boundAttachmentId,
          });
          const ok = await targetHost.agentClear(targetTabId, p.paneId);
          respond(ok, { cleared: ok });
          break;
        }

        default:
          respond(false, undefined, `Unknown bridge method: ${method}`);
      }
    } catch (err: unknown) {
      if (err instanceof CapabilityError) {
        respond(false, { code: err.code, message: err.message, details: err.details }, `${err.code}: ${err.message}`);
        return;
      }
      const errorMsg = err instanceof Error ? err.message : String(err);
      respond(false, undefined, errorMsg);
    }
  }
  private getEffectiveAdmission(): PageCloseAdmission | undefined {
    if (this.closeAdmission) return this.closeAdmission;
    const hostSeam = this.tabHost as unknown as { closeAdmission?: PageCloseAdmission };
    return hostSeam.closeAdmission;
  }

  private assertApplicationAdmitsWork(surface: string): void {
    const admission = this.getEffectiveAdmission();
    if (!admission) return;
    let applicationReserved = false;
    try {
      if (typeof admission.isApplicationAdmissionReserved === 'function') {
        applicationReserved = Boolean(admission.isApplicationAdmissionReserved());
      }
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      throw new CapabilityError(
        'RUNTIME_DRAINING',
        `${surface} refused: the application admission state could not be read (${cause}); no new work is admitted while it is unknown. Retry shortly.`,
        { applicationAdmissionUnreadable: true }
      );
    }
    if (applicationReserved) {
      throw new CapabilityError(
        'RUNTIME_DRAINING',
        `${surface} refused: the application is quitting and admits no new work. Retry once the quit finishes or is refused.`,
        { applicationQuitting: true }
      );
    }
  }

  private admitDirectRpcOperation(surface: string, tabId?: string): () => void {
    this.assertApplicationAdmitsWork(surface);
    const admission = this.getEffectiveAdmission();
    if (!admission) return () => {};

    const hostSeam = this.tabHost as unknown as { automationTabId?: string };
    const target = tabId || hostSeam.automationTabId || '';
    if (target) {
      let pageReserved = false;
      try {
        if (typeof admission.isPageReserved === 'function') {
          pageReserved = Boolean(admission.isPageReserved(target));
        }
      } catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        throw new CapabilityError(
          'TARGET_STALE',
          `${surface} refused on tab '${target}': the close reservation could not be read (${cause}). Retry, or rebind to a live tab.`,
          { tabId: target, closeReservationUnreadable: true }
        );
      }
      if (pageReserved) {
        throw new CapabilityError(
          'TARGET_STALE',
          `${surface} refused: page '${target}' is reserved for close`,
          { tabId: target, reservedForClose: true }
        );
      }
    }

    if (typeof admission.beginAdmittedOperation !== 'function') return () => {};
    // Attributed to the page AND to its window's owner. A page count alone is invisible to a
    // shell close when the target is an ephemeral tab: those are not member pages
    // of any shell, so the window would be torn down while this operation is still in flight
    // and the close report would call it clean.
    const release = admission.beginAdmittedOperation(
      target ? [target] : undefined,
      target ? this.hostWindowOwnerKey() : undefined
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        release();
      } catch (err) {
        console.warn(`[close-admission] release failed for ${surface}:`, err);
      }
    };
  }

  /**
   * The owner key of the window this host presents — the identity a shell-scope close
   * attempt for it carries — or undefined when the host cannot answer.
   *
   * Read for the owner half of an admitted operation's attribution. A host whose seam
   * predates that attribution, or a test double standing in for one, names no owner and
   * the operation stays attributed to its page alone.
   */
  private hostWindowOwnerKey(): string | undefined {
    const host = this.tabHost as unknown as { windowOwnerKey?: () => unknown };
    if (typeof host.windowOwnerKey !== 'function') return undefined;
    const key = host.windowOwnerKey();
    return typeof key === 'string' && key.trim().length > 0 ? key : undefined;
  }

  /**
   * Admit one operation that belongs to the process rather than to a page.
   *
   * The terminal RPCs mint inside the daemon after the call resolves, so an assert that
   * happens before the await proves nothing about the moment the PTY exists. This asserts and
   * registers in one synchronous step, and the registration is process-wide on purpose: these
   * RPCs name no page, and attributing them to `automationTabId` or the active tab — what
   * `admitDirectRpcOperation` falls back to for a call with no explicit target — would refuse
   * an unrelated page's close for a write that never reached it.
   */
  private admitProcessOperation(surface: string): () => void {
    this.assertApplicationAdmitsWork(surface);
    const admission = this.getEffectiveAdmission();
    if (!admission || typeof admission.beginAdmittedOperation !== 'function') return () => {};
    const release = admission.beginAdmittedOperation();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        release();
      } catch (err) {
        console.warn(`[close-admission] release failed for ${surface}:`, err);
      }
    };
  }

  /**
   * Run one bridge operation under a process-scoped admission, held until the work settles:
   * a PTY minted inside the daemon is only measurable by the close gate this way.
   */
  private async holdProcessAdmission<T>(surface: string, work: () => T | Promise<T>): Promise<T> {
    const release = this.admitProcessOperation(surface);
    try {
      return await work();
    } finally {
      release();
    }
  }

  /**
   * The base terminal an attachment runs in: its bound tab's own terminal (asked on the host that
   * OWNS the tab — a tab living on another project window is invisible to the construction host),
   * else the terminal the attachment was minted from. A split resolves to its parent.
   */
  private attachmentHomeTerminal(attachmentId: string): string | undefined {
    const registry = this.attachmentRegistry || this.controlPlaneRuntime?.runs?.attachments;
    const record = registry ? registry.getRecord(attachmentId) : undefined;
    const ownedTabId = record?.tabId || record?.browserTarget?.tabId;
    const ownerHost = ownedTabId ? this.hostForRpcTab(ownedTabId) : undefined;
    const tabHome = ownedTabId && ownerHost && typeof ownerHost.getTabHomeTerminalSession === 'function'
      ? ownerHost.getTabHomeTerminalSession(ownedTabId)
      : undefined;
    return resolveHomeBaseTerminal(TerminalManager.getInstance(), [tabHome, record?.originTerminalSessionId]);
  }

  /**
   * The one terminal gate for attachment-bound callers: a session is reachable only when it is a
   * live split pane of the attachment's home terminal. The home shell itself, other base terminals
   * and every other project's terminals are refused, so an agent can neither see nor type into them.
   */
  private attachmentMayReachTerminal(attachmentId: string, sessionId: string): boolean {
    if (!attachmentId || !sessionId) return false;
    const home = this.attachmentHomeTerminal(attachmentId);
    return home !== undefined && isLiveSplitOf(TerminalManager.getInstance(), home, sessionId);
  }

  /**
   * Verifies a terminal session may be operated on behalf of an attachment: it must be a split pane
   * of the attachment's home terminal. Attachment-bound callers may only operate those; no fallback
   * to the user's active shell.
   */
  private terminalWriteForAttachment(sessionId: string, boundAttachmentId?: string, attachmentIdParam?: unknown): boolean {
    if (!sessionId) return false;
    const targetAttachmentId = boundAttachmentId || (typeof attachmentIdParam === 'string' && attachmentIdParam.trim() ? attachmentIdParam.trim() : undefined);
    if (!targetAttachmentId) return false;
    return this.attachmentMayReachTerminal(targetAttachmentId, sessionId);
  }

  private resolveDirectRpcTargetTab(
    tabIdParam?: unknown,
    boundAttachmentId?: string,
    attachmentIdParam?: unknown
  ): { tabId: string } | { error: string; code: 'TARGET_REQUIRED' | 'TARGET_CLOSED' } {
    const targetAttachmentId = boundAttachmentId || (typeof attachmentIdParam === 'string' && attachmentIdParam.trim() ? attachmentIdParam.trim() : undefined);
    const registry = this.attachmentRegistry || this.controlPlaneRuntime?.runs?.attachments;
    const attachmentRecord = targetAttachmentId && registry ? registry.getRecord(targetAttachmentId) : undefined;
    const boundTabId = attachmentRecord?.tabId || attachmentRecord?.browserTarget?.tabId;
    const candidateTabId = typeof tabIdParam === 'string' && tabIdParam.trim() ? tabIdParam.trim() : boundTabId;
    if (!candidateTabId) {
      return { code: 'TARGET_REQUIRED', error: 'TARGET_REQUIRED: Target tabId is required' };
    }
    // Canonicalize, existence-check, and activity-stamp on the host that OWNS the
    // tab: a minted tab living on a second project window is invisible to the
    // bootstrap host, so resolving or probing on this.tabHost rejects live
    // foreign-window tabs as TARGET_CLOSED before the op can route to them.
    const candidateHost = this.hostForRpcTab(candidateTabId);
    const canonical = typeof candidateHost.resolveTargetTabId === 'function'
      ? candidateHost.resolveTargetTabId(candidateTabId)
      : undefined;
    const effective = canonical ?? candidateTabId;
    const owningHost = this.hostForRpcTab(effective);
    if (!this.hostTabExists(effective, owningHost)) {
      return { code: 'TARGET_CLOSED', error: `TARGET_CLOSED: Target tab '${candidateTabId}' not found or destroyed` };
    }
    owningHost.noteAgentTabActivity?.(effective);
    return { tabId: effective };
  }

  /**
   * The host a mint must run on plus the capsule the new tab is stamped with.
   *
   * Terminal-scoped mints are pinned to the terminal's OWN window and capsule: the
   * construction host (the bootstrap window's) used to answer every mint, so an
   * anchor for a terminal owned by another project's window landed — and later
   * died — in the wrong window under that window's workspace capsule.
   *
   * Claim rule: a terminal stamped `project:<id>` (or a malformed `project:` key)
   * must mint ONLY under a capsule the resolver verified for its own project. No
   * owning host, or no resolvable capsule, is a real claim with no provable scope —
   * minting anyway would put the anchor under the ambient capsule of another window.
   */
  private async resolveMintTarget(opts: BridgeMintTargetRequest): Promise<BridgeMintTargetResolution | undefined> {
    const tm = TerminalManager.getInstance();
    const terminalSessionId = typeof opts.terminalSessionId === 'string' && opts.terminalSessionId.trim() ? opts.terminalSessionId.trim() : undefined;
    // A terminal no project claims is given its project (from the folder it runs in) before
    // anything below reads its owner key or capsule; a terminal that already names a project
    // is untouched, and one no project can be chosen for refuses here, typed.
    if (terminalSessionId && this.controlPlaneRuntime) await this.controlPlaneRuntime.ensureTerminalProject(terminalSessionId);
    // 'default' is the daemon's unattributed sentinel, not a workspace stamp — a session
    // carrying it must never pin a tab under that literal id.
    const stampedCapsuleId = terminalSessionId ? tm.sessionCapsuleId(terminalSessionId) : undefined;
    const capsuleId = stampedCapsuleId === DEFAULT_TERMINAL_CAPSULE_ID ? undefined : stampedCapsuleId;
    const ownerKey = terminalSessionId
      ? (typeof tm.sessionOwnerKey === 'function' ? tm.sessionOwnerKey(terminalSessionId) : undefined)
      : undefined;
    const parsedOwner = parseOwnerKey(ownerKey);
    const projectClaimed = parsedOwner.kind === 'project' || parsedOwner.kind === 'malformed';
    const resolution = this.mintHostResolver ? await this.mintHostResolver({ ...opts, terminalSessionId }) : undefined;
    if (projectClaimed && (!resolution?.host || !resolution.capsuleId)) {
      throw new CapabilityError(
        'TERMINAL_SCOPE_UNRESOLVED',
        `TERMINAL_SCOPE_UNRESOLVED: Cannot mint an agent tab from terminal '${terminalSessionId}': a project owns it, but no owning window ` +
          `or verified capsule could be resolved for it. The anchor would land in the ambient capsule of another window.`,
        { terminalSessionId, ownerKey }
      );
    }
    if (!resolution) {
      return capsuleId ? { host: this.tabHost, capsuleId } : undefined;
    }
    // The resolver is authoritative on the capsule: it verified the stamp against the live
    // capsule store, so a dropped/undefined capsuleId there means "mint unpinned", never
    // "resurrect whatever the session happened to be stamped with".
    return { host: resolution.host, capsuleId: resolution.capsuleId, ...(resolution.projectId ? { projectId: resolution.projectId } : {}) };
  }

  /** Defensive tab-existence check: hasTab is an optional host capability.
   *  When the host cannot verify (no hasTab), treat as existing so an
   *  unverifiable target never crashes the bridge — the op still fails closed
   *  at the authority/resolution layer if the tab is truly unknown. `host` is the
   *  owning window's host; it defaults to the construction host. */
  private hostTabExists(tabId?: string | null, host?: NativeTabHost): boolean {
    const target = host ?? this.tabHost;
    if (!tabId) return false;
    if (typeof target.hasTab === 'function') return target.hasTab(tabId);
    const list = typeof target.getTabList === 'function' ? target.getTabList() : [];
    if (Array.isArray(list)) {
      return list.some((tab: unknown) => {
        if (!tab || typeof tab !== 'object' || !('id' in tab)) return false;
        const tabIdValue = (tab as { id?: unknown }).id;
        return tabIdValue === tabId;
      });
    }
    return true;
  }

  /**
   * The tab an attachment-bound invocation is pinned to, or undefined when it holds no
   * live target. The answer comes from the caller's own record, so a binding that was
   * revoked — or a tab that has since closed — can never be served from another
   * window's tab.
   */
  private boundTabIdFor(attachmentId?: string | null): string | undefined {
    if (!attachmentId) return undefined;
    const registry = this.attachmentRegistry || this.controlPlaneRuntime?.runs?.attachments;
    const record = registry ? registry.getRecord(attachmentId) : undefined;
    const boundTabId = record?.tabId || record?.browserTarget?.tabId;
    return boundTabId && this.hostTabExists(boundTabId, this.hostForRpcTab(boundTabId)) ? boundTabId : undefined;
  }

  /**
   * The active-tab answer an agent-plane caller may be handed: its own authenticated
   * target, or a refusal naming the missing explicit target. A zero-argument
   * "active tab" query is never answered from the focused window, because an agent's
   * authority is its attachment, not the tab the user happens to be looking at.
   */
  private agentPlaneActiveTab(attachmentId?: string | null): { tabId?: string; refusal?: string } {
    const boundTabId = this.boundTabIdFor(attachmentId);
    if (boundTabId) return { tabId: boundTabId };
    return {
      refusal:
        'TARGET_REQUIRED: this invocation named no tabId and its attachment holds no live bound target; the foreground tab of a window is not a substitute for agent authority',
    };
  }

  /**
   * Exact byte size of a coalesced terminal:data frame, derived from its parts rather than by
   * re-serializing the merged payload. Must stay byte-identical to the frame built at flush time in
   * `flushCongestedClient` (same key order, no whitespace).
   */
  private terminalFrameBytes(sessionIdJsonBytes: number, escapedDataBytes: number, seq: number | undefined): number {
    const seqBytes = typeof seq === 'number' ? BRIDGE_TERMINAL_FRAME_SEQ_BYTES + String(seq).length : 0;
    return (
      BRIDGE_TERMINAL_FRAME_PREFIX_BYTES +
      sessionIdJsonBytes +
      BRIDGE_TERMINAL_FRAME_MID_BYTES +
      2 + // the two quotes JSON.stringify adds around the merged data field
      escapedDataBytes +
      seqBytes +
      BRIDGE_TERMINAL_FRAME_SUFFIX_BYTES
    );
  }

  public getCongestionState(ws: WebSocket): BridgeCongestionState {
    let state = this.clientCongestion.get(ws);
    if (!state) {
      state = { queue: [], head: 0, queuedBytes: 0, droppedFrames: 0, droppedBytes: 0 };
      this.clientCongestion.set(ws, state);
    }
    return state;
  }

  private sealTerminalFrame(frame: PendingOutboundFrame): void {
    if (frame.sealed) return;
    const raw = JSON.stringify({
      event: 'antifan:terminal:data',
      data: {
        sessionId: frame.sessionId,
        data: frame.dataParts ? frame.dataParts.join('') : '',
        ...(typeof frame.seq === 'number' ? { seq: frame.seq } : {}),
      },
    });
    frame.frame = Buffer.from(raw, 'utf8');
    frame.bytes = frame.frame.byteLength;
    frame.raw = raw;
    frame.sealed = true;
    frame.coalesceKey = null;
  }

  private enforceQueueHardCap(ws: WebSocket, state: BridgeCongestionState): void {
    if (state.queuedBytes <= BRIDGE_QUEUE_HARD_CAP) return;

    // Whole-frame tail-drop: drop oldest complete frames from head of queue.
    // Drop whole frames only — never slice across frame boundaries.
    while (state.queuedBytes > BRIDGE_QUEUE_HARD_CAP && state.head < state.queue.length - 1) {
      const dropped = state.queue[state.head]!;
      state.head += 1;
      state.queuedBytes = Math.max(0, state.queuedBytes - dropped.bytes);
      state.droppedFrames += 1;
      state.droppedBytes += dropped.bytes;
    }

    if (state.head > 0 && state.head * 2 >= state.queue.length) {
      state.queue = state.queue.slice(state.head);
      state.head = 0;
    }

    // Keep dropSlowClient as the final escalation when a single frame or unavoidable growth exceeds cap.
    if (state.queuedBytes > BRIDGE_QUEUE_HARD_CAP) {
      this.dropSlowClient(ws);
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        const hbClient = client as HeartbeatWebSocket;
        if (hbClient.isAlive === false) {
          this.clients.delete(client);
          try { client.terminate(); } catch {}
          continue;
        }
        hbClient.isAlive = false;
        try { client.ping(); } catch {}
      }
      this.pruneExpiredGrants();
    }, BRIDGE_HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  /**
   * Backpressure-aware event send. A healthy client (empty FIFO and socket backlog
   * below the soft high-water mark) gets the frame immediately — unchanged fast
   * path. A slow client queues frames in FIFO order; consecutive terminal-data
   * frames for the same session coalesce (lossless merge: same bytes, same order)
   * and a shared pump drains the FIFO once the socket has room again. The FIFO is
   * hard-capped per client (BRIDGE_QUEUE_HARD_CAP); a client that cannot drain
   * past the cap is terminated — no unbounded buffering, no silent loss (the
   * renderer reconnects and re-syncs terminal state via snapshot).
   */
  public sendEventFrame(
    ws: WebSocket,
    event: string,
    data: unknown,
    terminalSessionId?: string,
    preSerializedRaw?: string,
    preSerializedBytes?: number,
    extractedDataText?: string,
    extractedSeq?: number,
  ): void {
    if (ws.readyState !== WebSocket.OPEN) return;

    const raw = preSerializedRaw ?? JSON.stringify({ event, data } as BridgeEventPayload);
    const bytes = preSerializedBytes ?? Buffer.byteLength(raw, 'utf8');
    let dataText = extractedDataText ?? '';
    let seq: number | undefined = extractedSeq;
    if (extractedDataText === undefined && terminalSessionId && data && typeof data === 'object') {
      if ('data' in data && data.data !== undefined) {
        dataText = String(data.data ?? '');
      }
      if ('seq' in data && typeof data.seq === 'number') {
        seq = data.seq;
      }
    }

    const state = this.getCongestionState(ws);
    const queueLen = state.queue.length - state.head;
    if (queueLen === 0 && ws.bufferedAmount + bytes <= BRIDGE_SOFT_HIGH_WATER) {
      if (state.head > 0) {
        state.queue = [];
        state.head = 0;
        state.queuedBytes = 0;
      }
      try {
        ws.send(raw);
      } catch {
        this.clients.delete(ws);
      }
      return;
    }

    if (terminalSessionId) {
      const last = state.queue.length > state.head ? state.queue[state.queue.length - 1] : undefined;
      if (last && !last.sealed && last.coalesceKey === terminalSessionId && last.dataParts) {
        // Merge by appending the chunk. The merged text is joined once upon sealing and the exact frame
        // size is maintained incrementally, so N chunks cost O(N) instead of O(N^2).
        last.dataParts.push(dataText);
        last.escapedDataBytes = (last.escapedDataBytes ?? 0) + escapedJsonStringBodyBytes(dataText);
        if (typeof seq === 'number') {
          last.seq = typeof last.seq === 'number' ? Math.max(last.seq, seq) : seq;
        }
        const mergedBytes = this.terminalFrameBytes(last.sessionIdJsonBytes ?? 0, last.escapedDataBytes, last.seq);
        state.queuedBytes += mergedBytes - last.bytes;
        last.bytes = mergedBytes;

        // Seal at 64 parts or 1MB, whichever comes first
        if (last.dataParts.length >= BRIDGE_COALESCE_MAX_PARTS || (last.escapedDataBytes ?? 0) >= BRIDGE_COALESCE_MAX_BYTES) {
          this.sealTerminalFrame(last);
        }

        this.enforceQueueHardCap(ws, state);
        if (ws.readyState === WebSocket.OPEN && this.clientCongestion.has(ws)) {
          this.armDrainPump();
        }
        return;
      }

      // If there was an unsealed frame for another session at the tail, seal it now
      if (last && !last.sealed) {
        this.sealTerminalFrame(last);
      }

      const sessionIdJsonBytes = Buffer.byteLength(JSON.stringify(terminalSessionId), 'utf8');
      const escapedDataBytes = escapedJsonStringBodyBytes(dataText);
      const initialBytes = this.terminalFrameBytes(sessionIdJsonBytes, escapedDataBytes, seq);
      const dataParts: string[] = [dataText];
      const entry: PendingOutboundFrame = {
        raw: '',
        frame: Buffer.alloc(0),
        bytes: initialBytes,
        coalesceKey: terminalSessionId,
        sessionId: terminalSessionId,
        dataParts,
        sessionIdJsonBytes,
        escapedDataBytes,
        seq,
        sealed: false,
        get data(): string {
          return entry.dataParts === undefined ? '' : entry.dataParts.join('');
        },
      };

      // Seal immediately if single chunk hits cap
      if (dataParts.length >= BRIDGE_COALESCE_MAX_PARTS || escapedDataBytes >= BRIDGE_COALESCE_MAX_BYTES) {
        this.sealTerminalFrame(entry);
      }

      state.queue.push(entry);
      state.queuedBytes += entry.bytes;
      this.enforceQueueHardCap(ws, state);
    } else {
      const last = state.queue.length > state.head ? state.queue[state.queue.length - 1] : undefined;
      if (last && !last.sealed) {
        this.sealTerminalFrame(last);
      }

      const frameBuffer = Buffer.from(raw, 'utf8');
      state.queue.push({
        raw,
        frame: frameBuffer,
        bytes: frameBuffer.byteLength,
        coalesceKey: null,
        sealed: true,
      });
      state.queuedBytes += frameBuffer.byteLength;
      this.enforceQueueHardCap(ws, state);
    }

    if (ws.readyState === WebSocket.OPEN && this.clientCongestion.has(ws)) {
      this.armDrainPump();
    }
  }

  public flushCongestedClient(ws: WebSocket): void {
    const state = this.clientCongestion.get(ws);
    if (!state || state.queue.length === 0 || ws.readyState !== WebSocket.OPEN) return;

    // Seal unsealed tail frame before iterating so send loop has pre-built Buffers only
    const last = state.queue.length > state.head ? state.queue[state.queue.length - 1] : undefined;
    if (last && !last.sealed) {
      this.sealTerminalFrame(last);
    }

    while (state.head < state.queue.length && ws.bufferedAmount < BRIDGE_SOFT_HIGH_WATER) {
      const frame = state.queue[state.head]!;
      const frameBytes = frame.bytes;
      try {
        ws.send(frame.frame);
      } catch {
        this.clients.delete(ws);
        state.queue = [];
        state.head = 0;
        state.queuedBytes = 0;
        return;
      }
      state.head += 1;
      state.queuedBytes = Math.max(0, state.queuedBytes - frameBytes);
    }

    if (state.head >= state.queue.length) {
      state.queue = [];
      state.head = 0;
      state.queuedBytes = 0;
    } else if (state.head > 0 && state.head * 2 >= state.queue.length) {
      state.queue = state.queue.slice(state.head);
      state.head = 0;
    }
  }

  private armDrainPump(): void {
    if (this.drainTimer) return;
    this.drainTimer = setInterval(() => {
      let anyCongested = false;
      for (const client of this.clients) {
        const state = this.clientCongestion.get(client);
        if (!state || state.queue.length === 0) continue;
        anyCongested = true;
        this.flushCongestedClient(client);
      }
      if (!anyCongested && this.drainTimer) {
        clearInterval(this.drainTimer);
        this.drainTimer = null;
      }
    }, BRIDGE_DRAIN_INTERVAL_MS);
    this.drainTimer.unref?.();
  }

  /** Terminates a client whose congestion FIFO exceeded the hard cap; observable via socket close + stderr warn. */
  private dropSlowClient(ws: WebSocket): void {
    this.clientCongestion.delete(ws);
    this.clients.delete(ws);
    try { ws.terminate(); } catch {}
    console.warn('[bridge] terminated slow client: congestion queue exceeded hard cap');
  }

  private sendEvent(ws: WebSocket, event: string, data: unknown): void {
    this.sendEventFrame(ws, event, data);
  }

  /**
   * Who may receive frames of one terminal session. Everything that depends only on the session is
   * read once here, so a broadcast to N clients does not re-probe it N times:
   *
   * 1. Agent plane attachment: only the live split panes of the terminal it runs in. A base terminal
   *    (where every agent's own TUI runs, so nearly every frame) is refused to all attachments
   *    without resolving any attachment's home; a split frame resolves each attachment's home at
   *    most once.
   * 2. Mobile companion: requires terminal.sync scope and never reaches an agent-owned terminal.
   * 3. User plane bridge client: isolated from agent-plane terminals.
   *
   * The returned predicate is valid for one frame only: it caches homes and the agent hold.
   */
  private terminalFrameGate(terminalSessionId?: string): (client: WebSocket) => boolean {
    if (!terminalSessionId) return () => false;
    const splitParent = liveSplitParentOf(TerminalManager.getInstance(), terminalSessionId);
    const homes = new Map<string, string | undefined>();
    let agentHolds: boolean | undefined;
    return (client) => {
      const boundAttachmentId = this.socketAttachmentIds.get(client);
      if (boundAttachmentId) {
        if (splitParent === undefined) return false;
        if (!homes.has(boundAttachmentId)) homes.set(boundAttachmentId, this.attachmentHomeTerminal(boundAttachmentId));
        return homes.get(boundAttachmentId) === splitParent;
      }
      const mobileGrant = this.socketMobileGrants.get(client);
      if (mobileGrant && !mobileGrant.allowedScopes.includes('terminal.sync')) return false;
      agentHolds ??= this.agentHoldsTerminal(terminalSessionId);
      return !agentHolds;
    };
  }

  /**
   * User-plane callers (a paired companion, an IDE bridge client) may reach any terminal that is
   * not agent-owned. Single oracle behind the write gates, the session lists, the connect payload,
   * the terminal-data frames, and the session broadcast.
   */
  private userPlaneMayReachTerminal(terminalSessionId?: string): boolean {
    if (!terminalSessionId) return false;
    return !this.agentHoldsTerminal(terminalSessionId);
  }

  /** The user-plane slice of a session list: an agent-owned session is never part of it. */
  private userPlaneSessions(sessions: SessionSummary[]): SessionSummary[] {
    return sessions.filter(s => this.userPlaneMayReachTerminal(s.id));
  }

  /** What a caller sees: a companion gets the user plane, a control-plane caller sees every session. */
  private visibleTerminalSessions(sessions: SessionSummary[], mobileGrant?: MobileSessionGrant): SessionSummary[] {
    return mobileGrant ? this.userPlaneSessions(sessions) : sessions;
  }

  /**
   * The active id a caller may hold: never one outside the sessions it can see. Mirrors the connect
   * payload, so a phone cannot pick up an agent session id from a list but, response, or broadcast.
   */
  private visibleTerminalActiveId(sessions: SessionSummary[]): string {
    const activeId = TerminalManager.getInstance().getActiveSessionId();
    if (!activeId) return '';
    return sessions.some(s => s.id === activeId) ? activeId : (sessions[0]?.id || '');
  }

  private mobileMayDriveTerminal(mobileGrant: MobileSessionGrant, terminalSessionId?: string): boolean {
    return mobileGrant.allowedScopes.includes('terminal.input') && this.userPlaneMayReachTerminal(terminalSessionId);
  }

  public broadcastEvent(event: string, data: unknown): void {
    const payload: BridgeEventPayload = { event, data };
    const broadcastStartMs = performance.now();
    const isTerminalData = event === 'antifan:terminal:data';
    const isTerminalSession = event === 'antifan:terminal:session';
    let terminalSessionId: string | undefined;
    let dataText: string | undefined;
    let seq: number | undefined;

    if (isTerminalData && data && typeof data === 'object') {
      if ('sessionId' in data) {
        terminalSessionId = String(data.sessionId ?? '');
      }
      if ('data' in data && data.data !== undefined) {
        dataText = String(data.data ?? '');
      }
      if ('seq' in data && typeof data.seq === 'number') {
        seq = data.seq;
      }
    } else if (isTerminalSession && data && typeof data === 'object' && 'id' in data) {
      terminalSessionId = String(data.id ?? '');
    }

    // Serialized once for all clients, and only when one receives the frame: most terminal frames
    // reach nobody (agents see only their own split panes), so they never pay for JSON.stringify.
    let frame: { raw: string; rawBytes: number } | undefined;
    const frameOf = (): { raw: string; rawBytes: number } => {
      if (!frame) {
        const raw = JSON.stringify(payload);
        frame = { raw, rawBytes: Buffer.byteLength(raw, 'utf8') };
      }
      return frame;
    };
    // Built on the first open client, so a frame nobody is connected for probes nothing.
    let terminalGate: ((client: WebSocket) => boolean) | undefined;

    // A companion receives the user-plane view of a session state: the agent plane stays invisible
    // in the list, the active id, and the transcript snapshot that travels with it.
    let mobileSessionFrame: { data: unknown; raw: string; rawBytes: number } | undefined;
    if (isTerminalSession) {
      let hasCompanion = false;
      for (const client of this.clients) {
        if (client.readyState === WebSocket.OPEN
          && this.socketMobileGrants.get(client)?.allowedScopes.includes('terminal.sync')) {
          hasCompanion = true;
          break;
        }
      }
      if (hasCompanion && data && typeof data === 'object') {
        const state = data as {
          sessions?: SessionSummary[];
          splitSessionIds?: string[];
        };
        const sessions = this.userPlaneSessions(Array.isArray(state.sessions) ? state.sessions : []);
        const activeId = this.visibleTerminalActiveId(sessions);
        const activeSummary = sessions.find(s => s.id === activeId);
        const mobileData = {
          ...state,
          sessions,
          activeSessionId: activeId,
          splitSessionIds: activeSummary?.splitSessionIds,
          snapshot: activeSummary?.buffer || '',
          snapshotThroughSeq: activeSummary?.snapshotThroughSeq || 0,
        };
        const mobileRaw = JSON.stringify({ event, data: mobileData });
        mobileSessionFrame = { data: mobileData, raw: mobileRaw, rawBytes: Buffer.byteLength(mobileRaw, 'utf8') };
      }
    }

    let sent = 0;
    let congested = 0;
    let sentBytes = 0;
    for (const client of this.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      const boundAttachmentId = this.socketAttachmentIds.get(client);
      const mobileGrant = this.socketMobileGrants.get(client);

      // Dual-plane isolation for events
      if (isTerminalData) {
        terminalGate ??= this.terminalFrameGate(terminalSessionId);
        if (!terminalGate(client)) {
          continue;
        }
      } else if (isTerminalSession) {
        if (boundAttachmentId) {
          // Agent plane attachments do not receive ambient session lifecycle broadcasts
          continue;
        }
        if (mobileGrant && !mobileGrant.allowedScopes.includes('terminal.sync')) {
          continue;
        }
      } else if (event === 'antifan:tabChanged') {
        if (boundAttachmentId) {
          // Agent plane attachments are isolated from user-plane tab changes
          continue;
        }
        if (mobileGrant && !mobileGrant.allowedScopes.includes('tabs.view')) {
          continue;
        }
      }

      const state = this.clientCongestion.get(client);
      if (state && state.queue.length > 0) congested += 1;
      if (isTerminalData) {
        const { raw, rawBytes } = frameOf();
        sentBytes += rawBytes;
        this.sendEventFrame(client, event, data, terminalSessionId, raw, rawBytes, dataText, seq);
      } else if (isTerminalSession && mobileGrant && mobileSessionFrame) {
        sentBytes += mobileSessionFrame.rawBytes;
        this.sendEventFrame(client, event, mobileSessionFrame.data, undefined, mobileSessionFrame.raw, mobileSessionFrame.rawBytes);
      } else {
        const { raw, rawBytes } = frameOf();
        sentBytes += rawBytes;
        this.sendEventFrame(client, event, data, undefined, raw, rawBytes);
      }
      sent += 1;
    }
    if (isBenchmarkEnabled()) {
      recordBenchmark({
        surface: 'bridge',
        name: 'broadcast',
        value: performance.now() - broadcastStartMs,
        extra: { event, clients: sent, congested, bytes: sentBytes },
      });
    }
  }

  public getStatus(scope?: BridgeInvocationScope): BridgeStatusAnswer {
    const visibleTabs = this.resolveVisibleRpcTabList();
    const answer = scope?.attachmentId
      ? this.agentPlaneActiveTab(scope.attachmentId)
      : (() => {
          const rawActive = this.tabHost.getActiveTabId();
          const safeActive = visibleTabs.some((t) => t.id === rawActive) ? rawActive : (visibleTabs[0]?.id || '');
          return { tabId: safeActive, refusal: undefined };
        })();
    return {
      active: true,
      port: this.port,
      clientCount: this.clients.size,
      activeTabId: answer.tabId,
      ...(answer.refusal ? { activeTabRefusal: answer.refusal } : {}),
      tabCount: visibleTabs.length,
      inspecting: false,
      health: this.deriveBridgeHealth(),
      ...(this.lastFailure ? { lastFailure: this.lastFailure } : {}),
    };
  }

  public dispose(): void {
    this.isDisposed = true;
    this.listening = false;
    if (this.publishesDiscovery) {
      // The final 'down' record lands BEFORE removal so a reader arriving in
      // between sees 'down', never a stale 'listening'. Then only discovery
      // metadata this process wrote is removed — another live instance (or a
      // port-collision fallback that lost the bind race) may own the current file.
      this.publishFinalBridgeRecord();
      this.unlinkDiscoveryIfOwned(this.bridgeInfoPath);
      const geminiDir = path.join(os.homedir(), '.gemini');
      const geminiFileName = this.isDev ? 'antifan_bridge_dev.json' : 'antifan_bridge.json';
      this.unlinkDiscoveryIfOwned(path.join(geminiDir, geminiFileName));
      this.cleanupOwnedPairingChallenges();
    } else {
      try {
        fs.rmSync(this.pairingQueueDir, { recursive: true, force: true });
      } catch {}
    }

    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }

    for (const client of this.clients) {
      try { client.close(); } catch {}
    }
    this.clients.clear();
    this.wss?.close();
    this.httpServer?.close();
    emitBridgeHealthChanged();
  }

  private unlinkDiscoveryIfOwned(filePath: string): void {
    try {
      if (!fs.existsSync(filePath)) return;
      let ownerPid: unknown;
      try {
        ownerPid = (JSON.parse(fs.readFileSync(filePath, 'utf8')) as { pid?: unknown })?.pid;
      } catch {
        // Unreadable or corrupt: never delete a file we cannot prove we own.
        return;
      }
      if (ownerPid === process.pid) {
        fs.unlinkSync(filePath);
      }
    } catch {}
  }

  private cleanupOwnedPairingChallenges(): void {
    try {
      if (!fs.existsSync(this.pairingQueueDir)) return;
      for (const file of fs.readdirSync(this.pairingQueueDir)) {
        if (!file.startsWith('challenge-') || !file.endsWith('.json')) continue;
        try {
          const filePath = path.join(this.pairingQueueDir, file);
          const data = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { pid?: unknown };
          if (data?.pid === process.pid) {
            fs.unlinkSync(filePath);
          }
        } catch {}
      }
    } catch {}
  }
}

/** Constant-time token comparison; hashing first makes unequal lengths safe for timingSafeEqual. */
function tokensEqual(presented: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(presented).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/** A malformed percent-escape in a cookie must read as an unknown token, not throw. */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractAuthToken(req: http.IncomingMessage): string | null {
  const authHeader = req.headers['authorization'];
  if (authHeader && typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && match[1]) return match[1].trim();
  }

  const customHeader = req.headers['x-antifan-attachment-secret'];
  if (customHeader && typeof customHeader === 'string') {
    return customHeader.trim();
  }

  const cookieHeader = req.headers['cookie'];
  if (cookieHeader && typeof cookieHeader === 'string') {
    const match = cookieHeader.match(/(?:^|;\s*)antifan_mobile_token=([^;]+)/);
    if (match && match[1]) return safeDecode(match[1].trim());
    const matchSecret = cookieHeader.match(/(?:^|;\s*)antifan_attachment_secret=([^;]+)/);
    if (matchSecret && matchSecret[1]) return safeDecode(matchSecret[1].trim());
  }

  const secWsProtocol = req.headers['sec-websocket-protocol'];
  if (secWsProtocol && typeof secWsProtocol === 'string') {
    const parts = secWsProtocol.split(',').map(s => s.trim());
    const tokenPart = parts.find(p => p !== 'antifan-auth' && p !== 'antifan');
    if (tokenPart) return tokenPart;
  }

  return null;
}

/**
 * Fixed server-composed phrases for each pairing/attachment availability code the
 * refusal ledger understands. The record lands in `bridge.json` and its
 * `~/.gemini` mirror, both read by other tools — it must carry a stable phrase,
 * never client-supplied text (a pairing code, a grant name, an origin string).
 */
function pairingRefusalMessage(reasonCode: string): string {
  switch (reasonCode) {
    case 'PAIRING_CODE_NOT_FOUND': return 'pairing code not found or invalid';
    case 'PAIRING_CODE_REVOKED': return 'pairing code revoked';
    case 'PAIRING_CODE_ALREADY_USED': return 'pairing code already used';
    case 'PAIRING_CODE_EXPIRED': return 'pairing code expired';
    case 'PAIRING_ATTEMPTS_EXCEEDED': return 'pairing attempt budget exhausted';
    case 'PAIRING_CLIENT_CLASS_MISMATCH': return 'pairing client class mismatch';
    case 'PAIRING_CLIENT_ID_MISMATCH': return 'pairing client id mismatch';
    case 'PAIRING_GRANT_UNKNOWN': return 'requested grant unknown';
    case 'PAIRING_GRANT_CEILING_EXCEEDED': return 'requested grant exceeds ceiling';
    case 'CHALLENGE_QUEUE_DEPLETED': return 'pairing challenge queue depleted';
    case 'EXPIRED_GRANT': return 'extension session grant expired';
    case 'ATTACHMENT_SECRET_INVALID': return 'attachment secret invalid or expired';
    case 'ATTACHMENT_RECORD_INACTIVE': return 'attachment record inactive or expired';
    case 'SECRETS_IN_URL_FORBIDDEN': return 'secrets in URL forbidden';
    default: return 'pairing refused';
  }
}
