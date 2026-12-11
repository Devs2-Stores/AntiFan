/**
 * Shared leaf helpers for browser/theme capability registration modules.
 *
 * Extracted from `browser-capabilities.ts` so capability family modules
 * (`cockpit-capabilities`, `extract-capabilities`, `perf-capabilities`,
 * `project-capabilities`, `qa-probe-capabilities`, `sheet-capabilities`)
 * depend strictly downward on this leaf without forming a runtime import cycle.
 */
import {
  CapabilityError,
  type CapabilityEffectPolicyInput,
  type CapabilityRisk,
} from '../../shared/control-plane-contracts';
import type {
  ThemeQaMode,
  QaThresholds,
  QaWaiver,
  QaSettleOverrides,
  QaProfile,
} from '../qa/theme-qa-workflow';
import {
  parseBaselineViewportsInput,
  type BaselineViewportsInput,
} from '../qa/baseline-provenance';
import { normalizeRoutePath } from '../verification/visual-capture';

export function makeBrowserPolicy(options: {
  effect: CapabilityEffectPolicyInput['effect'];
  risk: CapabilityRisk;
  requiresBrowserTarget?: boolean;
  lane?: CapabilityEffectPolicyInput['schedulerLane'];
  timeoutMs?: number;
  duplicateMode?: CapabilityEffectPolicyInput['duplicateMode'];
  ownerCancellationBehavior?: CapabilityEffectPolicyInput['ownerCancellationBehavior'];
  subscriberDisconnectBehavior?: CapabilityEffectPolicyInput['subscriberDisconnectBehavior'];
  cancellationAckTimeoutMs?: number;
  receiptReadPermission?: CapabilityRisk;
}): CapabilityEffectPolicyInput {
  const reqTarget = Boolean(options.requiresBrowserTarget);
  const defaultLane = reqTarget ? (options.risk === 'read' ? 'short-passive' : 'viewport-gate') : 'unbounded';
  const ownerCancellation = options.ownerCancellationBehavior || (options.effect === 'read' ? 'abort-immediate' : 'drain-and-persist');
  const subscriberDisconnect = options.subscriberDisconnectBehavior || (ownerCancellation === 'abort-immediate' ? 'abort-when-unobserved' : 'detach-and-continue');
  const timeoutMs = options.timeoutMs || 30_000;
  const cancellationAckTimeoutMs = options.cancellationAckTimeoutMs || Math.min(timeoutMs, 5_000);
  return {
    effect: options.effect,
    risk: options.risk,
    requiresBrowserTarget: reqTarget,
    schedulerLane: options.lane || defaultLane,
    duplicateMode: options.duplicateMode || (options.effect === 'destructive-mutation' ? 'reject-concurrent' : 'in-process-join'),
    recordedVisibility: 'tenant-scoped',
    receiptReadPermission: options.receiptReadPermission || options.risk,
    timeoutMs,
    retentionPolicy: 'run-durable',
    ownerCancellationBehavior: ownerCancellation,
    subscriberDisconnectBehavior: subscriberDisconnect,
    cancellationAckTimeoutMs,
    policyVersion: 1,
  };
}

const QA_SETTLE_TIMEOUT_KEYS = ['networkTimeoutMs', 'fontsTimeoutMs', 'imagesTimeoutMs', 'domTimeoutMs', 'totalTimeoutMs'] as const;
const QA_SETTLE_TIMEOUT_MAX_MS = 120_000;
const QA_MAX_LISTED_ITEMS = 50;
const QA_MAX_SELECTOR_CHARS = 200;
const QA_THRESHOLD_KEYS = ['minTextPx', 'minTapHitPx'] as const;
const TITLE_LEVELS = ['h1', 'h2', 'h3', 'h4'] as const;

export interface QaValidateOptions {
  mode?: ThemeQaMode;
  thresholds?: QaThresholds;
  waivers: QaWaiver[];
  settle?: QaSettleOverrides;
  coverageFloor?: number;
  profile?: QaProfile;
  expectedStatus?: number;
  /** Declared greenfield run: the caller states why no visual baseline exists. */
  greenfield?: { reason: string };
  /** Visual-compare evidence per standard size: receipt ids the host resolves, or legacy caller-asserted numbers. */
  baselineViewports?: BaselineViewportsInput;
  /** The part of the page this run is about; only `selectors` are resolved on the live page, `files` is a label. */
  scope?: { selectors?: string[]; files?: string[] };
  denseHeaderSweep?: boolean;
}

function invalidQaArgument(message: string): CapabilityError {
  return new CapabilityError('INVALID_ARGUMENT', `theme.qa_validate: ${message}`);
}

function parseTitleScale(value: unknown): Record<'h1' | 'h2' | 'h3' | 'h4', [number, number]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidQaArgument('thresholds.titleScale must be an object with h1, h2, h3 and h4');
  const raw = value as Record<string, unknown>;
  const out = {} as Record<'h1' | 'h2' | 'h3' | 'h4', [number, number]>;
  for (const level of TITLE_LEVELS) {
    const range = raw[level];
    if (!Array.isArray(range) || range.length !== 2 || range.some((n) => typeof n !== 'number' || !Number.isFinite(n) || n <= 0) || (range[0] as number) > (range[1] as number)) {
      throw invalidQaArgument(`thresholds.titleScale.${level} must be [min, max] positive numbers with min <= max`);
    }
    out[level] = [range[0] as number, range[1] as number];
  }
  return out;
}

function readSelectorList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > QA_MAX_LISTED_ITEMS) throw invalidQaArgument(`${field} must be an array of at most ${QA_MAX_LISTED_ITEMS} selectors`);
  return value.map((item) => {
    if (typeof item !== 'string' || !item.trim() || item.length > QA_MAX_SELECTOR_CHARS) throw invalidQaArgument(`${field} entries must be non-empty strings of at most ${QA_MAX_SELECTOR_CHARS} characters`);
    return item.trim();
  });
}

/** Validates and normalizes the caller-tunable qa_validate inputs; any malformed value is refused, never defaulted. */
export function parseQaValidateOptions(params: Record<string, unknown>): QaValidateOptions {
  const out: QaValidateOptions = { waivers: [] };

  if (params.viewports !== undefined) {
    throw new CapabilityError('INVALID_ARGUMENT', 'theme.qa_validate: viewports was renamed to baselineViewports ({desktop,tablet,mobile} visual-compare results); theme.qa_validate takes no sweep list, use multiBreakpoint or anti.inspect.responsive_matrix {viewports:[{w,h}]} for custom sizes', {
      capability: 'theme.qa_validate',
      renamedField: { from: 'viewports', to: 'baselineViewports' },
    });
  }

  if (params.mode !== undefined) {
    if (params.mode !== 'quick' && params.mode !== 'certified') throw invalidQaArgument("mode must be 'quick' or 'certified'");
    out.mode = params.mode;
  }

  if (params.profile !== undefined) {
    if (params.profile !== 'audit' && params.profile !== 'build-strict') throw invalidQaArgument("profile must be 'audit' or 'build-strict'");
    out.profile = params.profile;
  }

  if (params.thresholds !== undefined) {
    const raw = params.thresholds as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidQaArgument('thresholds must be an object');
    const thresholds = {} as Record<string, number>;
    for (const key of QA_THRESHOLD_KEYS) {
      const value = raw[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw invalidQaArgument(`thresholds.${key} must be a positive number`);
      thresholds[key] = value;
    }
    const extras: { titleScale?: Record<'h1' | 'h2' | 'h3' | 'h4', [number, number]>; inputHeightBandPx?: number } = {};
    if (raw.titleScale !== undefined) extras.titleScale = parseTitleScale(raw.titleScale);
    if (raw.inputHeightBandPx !== undefined) {
      const band = raw.inputHeightBandPx;
      if (typeof band !== 'number' || !Number.isFinite(band) || band <= 0 || band > 64) throw invalidQaArgument('thresholds.inputHeightBandPx must be a number between 0 and 64');
      extras.inputHeightBandPx = band;
    }
    out.thresholds = { ...thresholds, ...extras } as unknown as QaThresholds;
  }

  if (params.coverageFloor !== undefined) {
    const floor = params.coverageFloor;
    if (typeof floor !== 'number' || !Number.isFinite(floor) || floor < 0 || floor > 1) throw invalidQaArgument('coverageFloor must be a number between 0 and 1');
    out.coverageFloor = floor;
  }

  if (params.waivers !== undefined) {
    if (!Array.isArray(params.waivers) || params.waivers.length > QA_MAX_LISTED_ITEMS) throw invalidQaArgument(`waivers must be an array of at most ${QA_MAX_LISTED_ITEMS} {rule, reason} entries`);
    out.waivers = params.waivers.map((entry) => {
      const item = entry as { rule?: unknown; reason?: unknown } | null;
      if (!item || typeof item !== 'object' || typeof item.rule !== 'string' || !item.rule.trim() || typeof item.reason !== 'string' || !item.reason.trim()) {
        throw invalidQaArgument('each waiver needs a non-empty rule and a non-empty reason');
      }
      return { rule: item.rule.trim().slice(0, 80), reason: item.reason.trim().slice(0, 500) };
    });
  }

  if (params.expectedStatus !== undefined) {
    const status = params.expectedStatus;
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) throw invalidQaArgument('expectedStatus must be an HTTP status code between 100 and 599');
    out.expectedStatus = status;
  }

  const settle: QaSettleOverrides = {};
  if (params.settle !== undefined) {
    const raw = params.settle as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidQaArgument('settle must be an object');
    if (raw.scopeSelector !== undefined) {
      if (typeof raw.scopeSelector !== 'string' || !raw.scopeSelector.trim() || raw.scopeSelector.length > QA_MAX_SELECTOR_CHARS) throw invalidQaArgument('settle.scopeSelector must be a non-empty selector string');
      settle.scopeSelector = raw.scopeSelector.trim();
    }
    if (raw.ignoreSelectors !== undefined) settle.ignoreSelectors = readSelectorList(raw.ignoreSelectors, 'settle.ignoreSelectors');
    for (const key of QA_SETTLE_TIMEOUT_KEYS) {
      const value = raw[key];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > QA_SETTLE_TIMEOUT_MAX_MS) throw invalidQaArgument(`settle.${key} must be a number between 1 and ${QA_SETTLE_TIMEOUT_MAX_MS}`);
      settle[key] = value;
    }
  }
  if (params.ignoreSelectors !== undefined) {
    const top = readSelectorList(params.ignoreSelectors, 'ignoreSelectors');
    settle.ignoreSelectors = [...(settle.ignoreSelectors ?? []), ...top.filter((s) => !(settle.ignoreSelectors ?? []).includes(s))];
  }
  if (Object.keys(settle).length > 0) out.settle = settle;

  if (params.greenfield !== undefined) {
    const raw = params.greenfield as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidQaArgument('greenfield must be an object {reason}');
    if (typeof raw.reason !== 'string' || !raw.reason.trim()) throw invalidQaArgument('greenfield.reason must be a non-empty string naming why no visual baseline exists');
    out.greenfield = { reason: raw.reason.trim().slice(0, 500) };
  }

  const baselineViewports = parseBaselineViewportsInput(params.baselineViewports, 'theme.qa_validate');
  if (baselineViewports) out.baselineViewports = baselineViewports;

  if (params.scope !== undefined) {
    const raw = params.scope as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidQaArgument('scope must be an object {selectors, files}');
    const scope: { selectors?: string[]; files?: string[] } = {};
    if (raw.selectors !== undefined) scope.selectors = readSelectorList(raw.selectors, 'scope.selectors');
    if (raw.files !== undefined) scope.files = readSelectorList(raw.files, 'scope.files');
    if (!scope.selectors?.length && !scope.files?.length) throw invalidQaArgument('scope needs at least one selector in selectors or one path in files');
    out.scope = scope;
  }

  if (params.denseHeaderSweep !== undefined) {
    if (typeof params.denseHeaderSweep !== 'boolean') throw invalidQaArgument('denseHeaderSweep must be a boolean');
    out.denseHeaderSweep = params.denseHeaderSweep;
  }
  return out;
}

/** Origin of a live tab URL; null for about:blank and other opaque origins. */
export function originOfUrl(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/** Route path of a live tab URL without trailing slashes (`/` for the home page); null when the URL is unusable. */
export function pathnameOfUrl(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    return normalizeRoutePath(new URL(url).pathname);
  } catch {
    return null;
  }
}
