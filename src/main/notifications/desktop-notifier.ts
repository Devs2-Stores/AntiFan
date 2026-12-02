import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  DesktopNotificationConfig,
  NotificationFocusTargetPayload,
} from '../../shared/contracts';
import { StorageLocations } from '../config/storage-locations';

export type DesktopNotificationKind =
  | 'needs_input'
  | 'worker_done'
  | 'automation_failed'
  | 'ram_gate_queued';

export type DesktopNotificationTarget = NotificationFocusTargetPayload;

export interface DesktopNotificationEvent {
  kind: DesktopNotificationKind;
  sourceId: string;
  title: string;
  body: string;
  target?: DesktopNotificationTarget;
  /** Optional explicit coalescing key; defaults to `sourceId`. */
  groupKey?: string;
}

export interface DesktopNotificationDispatchResult {
  sent: boolean;
  reason?: 'disabled' | 'kind_disabled' | 'unsupported' | 'focused' | 'cooldown' | 'error';
  coalescedCount?: number;
  error?: string;
}

export interface NativeNotificationOptions {
  title: string;
  body: string;
  silent: boolean;
}

export interface NativeNotificationLike {
  on(event: 'click' | 'close', listener: () => void): void;
  show(): void;
  close?(): void;
}

export interface DesktopNotifierOptions {
  /** Override config file path (used by tests with temp directories). */
  configPath?: string;
  /** Clock seam for deterministic cooldown testing. */
  now?: () => number;
  /** Platform support check seam (defaults to Electron `Notification.isSupported()`). */
  isSupported?: () => boolean;
  /** Native notification factory seam (defaults to Electron `new Notification(...)`). */
  createNotification?: (opts: NativeNotificationOptions) => NativeNotificationLike;
  /**
   * Returns true ONLY when the AntiFan window is currently focused AND already displaying
   * the specific project/tab/terminal referenced by `target`.
   */
  isTargetFocused?: (target?: DesktopNotificationTarget) => boolean;
  /**
   * Invoked ONLY when the user explicitly clicks a displayed notification.
   * Must NEVER be invoked automatically during `notify()`.
   */
  onNotificationClick?: (
    target: DesktopNotificationTarget | undefined,
    event: DesktopNotificationEvent,
  ) => void;
}

export const DEFAULT_NOTIFICATION_COOLDOWN_MS = 15_000;
export const MAX_NOTIFICATION_COOLDOWN_MS = 3_600_000;

export const DEFAULT_DESKTOP_NOTIFICATION_CONFIG: Readonly<DesktopNotificationConfig> = Object.freeze({
  enabled: true,
  onNeedsInput: true,
  onWorkerDone: true,
  onAutomationFailed: true,
  onRamGateQueued: true,
  suppressWhenFocused: true,
  sound: true,
  cooldownMs: DEFAULT_NOTIFICATION_COOLDOWN_MS,
});

interface CooldownEntry {
  lastSentAt: number;
  coalescedCount: number;
}

function defaultConfigPath(): string {
  const configDir = process.env.ANTIFAN_CONFIG_DIR?.trim() || StorageLocations.getConfigDir();
  return path.join(configDir, 'notifications.json');
}

function loadElectronNotificationCtor(): (typeof import('electron'))['Notification'] | null {
  try {
    // Dynamic require keeps this module loadable under plain Node unit tests.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as { Notification?: (typeof import('electron'))['Notification'] };
    return typeof electron?.Notification === 'function' ? electron.Notification : null;
  } catch {
    return null;
  }
}

export function normalizeDesktopNotificationConfig(
  raw: unknown,
  base: DesktopNotificationConfig = DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
): DesktopNotificationConfig {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const bool = (key: keyof DesktopNotificationConfig, fallback: boolean): boolean =>
    typeof input[key] === 'boolean' ? (input[key] as boolean) : fallback;
  const rawCooldown = input.cooldownMs;
  const cooldownMs =
    typeof rawCooldown === 'number' && Number.isFinite(rawCooldown)
      ? Math.max(0, Math.min(MAX_NOTIFICATION_COOLDOWN_MS, Math.round(rawCooldown)))
      : base.cooldownMs;
  return {
    enabled: bool('enabled', base.enabled),
    onNeedsInput: bool('onNeedsInput', base.onNeedsInput),
    onWorkerDone: bool('onWorkerDone', base.onWorkerDone),
    onAutomationFailed: bool('onAutomationFailed', base.onAutomationFailed),
    onRamGateQueued: bool('onRamGateQueued', base.onRamGateQueued),
    suppressWhenFocused: bool('suppressWhenFocused', base.suppressWhenFocused),
    sound: bool('sound', base.sound),
    cooldownMs,
  };
}

function isKindEnabled(config: DesktopNotificationConfig, kind: DesktopNotificationKind): boolean {
  switch (kind) {
    case 'needs_input':
      return config.onNeedsInput;
    case 'worker_done':
      return config.onWorkerDone;
    case 'automation_failed':
      return config.onAutomationFailed;
    case 'ram_gate_queued':
      return config.onRamGateQueued;
  }
}

function compactText(text: string, maxLen: number): string {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, Math.max(1, maxLen - 1))}…`;
}

export class DesktopNotifier {
  private readonly configPath: string;
  private readonly nowFn: () => number;
  private readonly isSupportedFn: () => boolean;
  private readonly createNotificationFn: (opts: NativeNotificationOptions) => NativeNotificationLike;
  private isTargetFocusedFn: (target?: DesktopNotificationTarget) => boolean;
  private onNotificationClickFn?: (
    target: DesktopNotificationTarget | undefined,
    event: DesktopNotificationEvent,
  ) => void;

  private config: DesktopNotificationConfig;
  private readonly cooldowns = new Map<string, CooldownEntry>();
  /** Keeps active Notification instances referenced so Windows/Electron does not GC click handlers. */
  private readonly activeNotifications = new Set<NativeNotificationLike>();

  constructor(options: DesktopNotifierOptions = {}) {
    this.configPath = path.resolve(options.configPath ?? defaultConfigPath());
    this.nowFn = options.now ?? (() => Date.now());
    this.isSupportedFn = options.isSupported ?? (() => {
      const Ctor = loadElectronNotificationCtor();
      return Boolean(Ctor && typeof Ctor.isSupported === 'function' && Ctor.isSupported());
    });
    this.createNotificationFn = options.createNotification ?? ((opts) => {
      const Ctor = loadElectronNotificationCtor();
      if (!Ctor) {
        throw new Error('Electron Notification API is unavailable in this runtime');
      }
      return new Ctor({
        title: opts.title,
        body: opts.body,
        silent: opts.silent,
      });
    });
    this.isTargetFocusedFn = options.isTargetFocused ?? (() => false);
    this.onNotificationClickFn = options.onNotificationClick;
    this.config = this.readPersistedConfig();
  }

  public getConfigPath(): string {
    return this.configPath;
  }

  public getConfig(): DesktopNotificationConfig {
    return { ...this.config };
  }

  public setFocusResolver(fn: (target?: DesktopNotificationTarget) => boolean): void {
    this.isTargetFocusedFn = fn;
  }

  public setClickHandler(
    fn: (target: DesktopNotificationTarget | undefined, event: DesktopNotificationEvent) => void,
  ): void {
    this.onNotificationClickFn = fn;
  }

  public updateConfig(patch: Partial<DesktopNotificationConfig>): DesktopNotificationConfig {
    this.config = normalizeDesktopNotificationConfig(patch, this.config);
    this.writePersistedConfig(this.config);
    return this.getConfig();
  }

  public reloadConfig(): DesktopNotificationConfig {
    this.config = this.readPersistedConfig();
    return this.getConfig();
  }

  public clearCooldowns(): void {
    this.cooldowns.clear();
  }

  public dispose(): void {
    for (const notif of [...this.activeNotifications]) {
      try {
        notif.close?.();
      } catch {}
    }
    this.activeNotifications.clear();
  }

  public notify(event: DesktopNotificationEvent): DesktopNotificationDispatchResult {
    if (!this.config.enabled) {
      return { sent: false, reason: 'disabled' };
    }
    if (!isKindEnabled(this.config, event.kind)) {
      return { sent: false, reason: 'kind_disabled' };
    }
    if (this.config.suppressWhenFocused) {
      let focused = false;
      try {
        focused = this.isTargetFocusedFn(event.target) === true;
      } catch {
        focused = false;
      }
      if (focused) {
        return { sent: false, reason: 'focused' };
      }
    }

    const now = this.nowFn();
    const key = `${event.kind}:${event.groupKey ?? event.sourceId}`;
    const prev = this.cooldowns.get(key);
    let priorCoalesced = 0;
    if (prev && this.config.cooldownMs > 0) {
      const elapsed = now - prev.lastSentAt;
      if (elapsed >= 0 && elapsed < this.config.cooldownMs) {
        prev.coalescedCount += 1;
        return { sent: false, reason: 'cooldown', coalescedCount: prev.coalescedCount };
      }
      priorCoalesced = prev.coalescedCount;
    }

    let supported = false;
    try {
      supported = this.isSupportedFn() === true;
    } catch {
      supported = false;
    }
    if (!supported) {
      return { sent: false, reason: 'unsupported' };
    }

    const title = compactText(event.title, 96);
    const bodyBase = compactText(event.body, 220);
    const body = priorCoalesced > 0 ? `${bodyBase} (+${priorCoalesced} sự kiện trước đã gộp)` : bodyBase;

    try {
      const notification = this.createNotificationFn({
        title,
        body,
        silent: !this.config.sound,
      });
      this.activeNotifications.add(notification);
      const release = () => {
        this.activeNotifications.delete(notification);
      };
      notification.on('close', release);
      notification.on('click', () => {
        release();
        try {
          this.onNotificationClickFn?.(event.target, event);
        } catch {}
      });
      // Displaying the OS notification must never steal window focus; focus only happens in the click handler above.
      notification.show();
      this.cooldowns.set(key, { lastSentAt: now, coalescedCount: 0 });
      this.pruneOldCooldowns(now);
      return { sent: true, ...(priorCoalesced > 0 ? { coalescedCount: priorCoalesced } : {}) };
    } catch (err) {
      return {
        sent: false,
        reason: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public notifyNeedsInput(params: {
    sourceId: string;
    label: string;
    detail?: string;
    target?: DesktopNotificationTarget;
    groupKey?: string;
  }): DesktopNotificationDispatchResult {
    const label = compactText(params.label || params.sourceId, 64);
    const detail = params.detail ? compactText(params.detail, 180) : 'Worker đang chờ phản hồi của bạn.';
    return this.notify({
      kind: 'needs_input',
      sourceId: params.sourceId,
      groupKey: params.groupKey,
      title: `Cần bạn: ${label}`,
      body: detail,
      target: params.target,
    });
  }

  public notifyWorkerDone(params: {
    sourceId: string;
    label: string;
    detail?: string;
    target?: DesktopNotificationTarget;
    groupKey?: string;
  }): DesktopNotificationDispatchResult {
    const label = compactText(params.label || params.sourceId, 64);
    const detail = params.detail ? compactText(params.detail, 180) : 'Worker đã hoàn tất lượt chạy.';
    return this.notify({
      kind: 'worker_done',
      sourceId: params.sourceId,
      groupKey: params.groupKey,
      title: `Worker xong việc: ${label}`,
      body: detail,
      target: params.target,
    });
  }

  public notifyAutomationFailed(params: {
    automationId: string;
    name?: string;
    status: 'failed' | 'timeout';
    error?: string;
    target?: DesktopNotificationTarget;
  }): DesktopNotificationDispatchResult {
    const name = compactText(params.name || params.automationId, 64);
    const statusLabel = params.status === 'timeout' ? 'quá thời gian (timeout)' : 'thất bại';
    const detail = params.error
      ? `Tác vụ ${statusLabel}: ${compactText(params.error, 160)}`
      : `Tác vụ tự động kết thúc với trạng thái ${statusLabel}.`;
    return this.notify({
      kind: 'automation_failed',
      sourceId: params.automationId,
      title: `Automation lỗi: ${name}`,
      body: detail,
      target: params.target ?? { kind: 'automations', automationId: params.automationId },
    });
  }

  /**
   * Public hook for the RAM-gate spawn queue (`orca-gap/spawn-ram-gate-queue` or future callers).
   */
  public notifyRamGateQueued(params: {
    sourceId: string;
    label?: string;
    reason?: string;
    queuedCount?: number;
    availableMb?: number;
    target?: DesktopNotificationTarget;
  }): DesktopNotificationDispatchResult {
    const label = compactText(params.label || params.sourceId, 64);
    const parts: string[] = [];
    if (params.reason) parts.push(compactText(params.reason, 120));
    if (typeof params.availableMb === 'number' && Number.isFinite(params.availableMb)) {
      parts.push(`RAM khả dụng ~${Math.round(params.availableMb)} MB`);
    }
    if (typeof params.queuedCount === 'number' && Number.isFinite(params.queuedCount) && params.queuedCount > 0) {
      parts.push(`đang xếp hàng: ${params.queuedCount}`);
    }
    return this.notify({
      kind: 'ram_gate_queued',
      sourceId: params.sourceId,
      groupKey: 'ram_gate_queue',
      title: `Xếp hàng spawn vì thiếu RAM: ${label}`,
      body: parts.length > 0 ? parts.join(' · ') : 'Tiến trình mới đang chờ đủ bộ nhớ trước khi khởi chạy.',
      target: params.target,
    });
  }

  private pruneOldCooldowns(now: number): void {
    if (this.cooldowns.size <= 128) return;
    const expiry = Math.max(this.config.cooldownMs * 2, 60_000);
    for (const [key, entry] of this.cooldowns) {
      if (now - entry.lastSentAt > expiry) {
        this.cooldowns.delete(key);
      }
    }
  }

  private readPersistedConfig(): DesktopNotificationConfig {
    try {
      if (!fs.existsSync(this.configPath)) {
        return { ...DEFAULT_DESKTOP_NOTIFICATION_CONFIG };
      }
      const raw = fs.readFileSync(this.configPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      return normalizeDesktopNotificationConfig(parsed, DEFAULT_DESKTOP_NOTIFICATION_CONFIG);
    } catch {
      return { ...DEFAULT_DESKTOP_NOTIFICATION_CONFIG };
    }
  }

  private writePersistedConfig(config: DesktopNotificationConfig): void {
    try {
      const dir = path.dirname(this.configPath);
      fs.mkdirSync(dir, { recursive: true });
      const payload = `${JSON.stringify(config, null, 2)}\n`;
      const tmp = `${this.configPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      try {
        fs.renameSync(tmp, this.configPath);
      } catch {
        fs.writeFileSync(this.configPath, payload, 'utf8');
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
      }
    } catch {
      // Best-effort persistence: notification settings must never crash the host.
    }
  }
}
