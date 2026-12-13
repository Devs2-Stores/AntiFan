import { CapabilityError } from '../../shared/control-plane-contracts';
import type { BrowserTarget } from '../../shared/control-plane-contracts';
import { checkRouteIdentity } from '../verification/visual-capture';
import type { CapabilityCatalogue } from './capability-catalogue';
import type { BrowserControlPort } from './browser-control-port';

/** Hard ceiling of the serialised `effects` block a write action returns. */
export const ACTION_EFFECTS_MAX_BYTES = 4096;
const MAX_NEW_TABS = 5;
const MAX_CONSOLE_ERRORS = 10;
const MAX_TEXT = 240;

/** What a caller can observe about a tab around one action. */
export interface ActionSnapshot {
  url?: string;
  title?: string;
  tabIds: string[];
  consoleErrors: string[];
  dialog?: { type?: string; message?: string };
}

export interface ActionEffects {
  urlChanged: boolean;
  committedUrl?: string;
  titleChanged: boolean;
  title?: string;
  newTabs: Array<{ id: string; url?: string }>;
  consoleErrors: string[];
  dialog?: { type?: string; message?: string };
  settled: boolean;
  truncated?: true;
}

function clip(text: unknown, max = MAX_TEXT): string {
  const s = typeof text === 'string' ? text : String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** Errors the page logged after `before`: the buffer is append-only per tab, so a longer buffer's tail is new. */
export function newConsoleErrors(before: readonly string[], after: readonly string[]): string[] {
  const fresh = after.length >= before.length ? after.slice(before.length) : after.slice();
  return fresh.slice(-MAX_CONSOLE_ERRORS).map((message) => clip(message));
}

/**
 * Pure delta of two snapshots, always serialising to at most {@link ACTION_EFFECTS_MAX_BYTES}:
 * lists shrink first, then free text, so the booleans a caller branches on never go missing.
 */
export function computeActionEffects(before: ActionSnapshot, after: ActionSnapshot, settled: boolean): ActionEffects {
  const beforeTabs = new Set(before.tabIds);
  const effects: ActionEffects = {
    urlChanged: (before.url ?? '') !== (after.url ?? ''),
    titleChanged: (before.title ?? '') !== (after.title ?? ''),
    newTabs: after.tabIds.filter((id) => !beforeTabs.has(id)).slice(0, MAX_NEW_TABS).map((id) => ({ id: clip(id, 80) })),
    consoleErrors: newConsoleErrors(before.consoleErrors, after.consoleErrors),
    settled,
  };
  if (effects.urlChanged && after.url) effects.committedUrl = clip(after.url, 1024);
  if (effects.titleChanged && after.title) effects.title = clip(after.title);
  if (after.dialog) effects.dialog = { type: after.dialog.type, message: clip(after.dialog.message) };
  return boundActionEffects(effects);
}

export function boundActionEffects(effects: ActionEffects): ActionEffects {
  const out: ActionEffects = { ...effects };
  const shrink: Array<() => boolean> = [
    () => { if (out.consoleErrors.length > 3) { out.consoleErrors = out.consoleErrors.slice(-3); return true; } return false; },
    () => { out.consoleErrors = out.consoleErrors.map((m) => clip(m, 80)); return true; },
    () => { if (out.committedUrl && out.committedUrl.length > 200) { out.committedUrl = clip(out.committedUrl, 200); return true; } return false; },
    () => { if (out.newTabs.length > 0) { out.newTabs = []; return true; } return false; },
    () => { if (out.consoleErrors.length > 0) { out.consoleErrors = []; return true; } return false; },
    () => { if (out.dialog) { delete out.dialog; return true; } return false; },
    () => { delete out.title; return true; },
  ];
  for (const step of shrink) {
    if (byteLength(out) <= ACTION_EFFECTS_MAX_BYTES) break;
    step();
    out.truncated = true;
  }
  return out;
}

/**
 * Refuses before any input reaches the page when the tab is not on the route the caller pinned.
 * Reuses the route-identity gate, so the refusal code is its code (URL_HOST_MISMATCH, URL_THEME_MISMATCH,
 * URL_PATH_MISMATCH, TAB_HAS_NO_COMMITTED_URL); details always say nothing started.
 */
export function assertExpectedUrlBeforeWrite(expectedUrl: string, actualUrl: string, tabId: string, redirectChain: string[] = []): void {
  const check = checkRouteIdentity(expectedUrl, actualUrl, redirectChain);
  if (check.ok) return;
  throw new CapabilityError(check.code, `expectUrl guard: ${check.reason}. No input was sent to the page.`, {
    guard: 'expectUrl',
    expectedUrl: check.expectedUrl,
    actualUrl: check.observedUrl,
    tabId,
    mayHaveStarted: false,
    recovery: 'Navigate the tab to the expected route (anti.browser.navigate) or pass the URL the tab is really on, then retry.',
  });
}

interface GuardSpec {
  /** Accepts `expectUrl` and refuses before running. */
  guard?: boolean;
  /** Appends `effects` to the result. */
  effects?: boolean;
}

const GUARDED_CAPABILITIES: Record<string, GuardSpec> = {
  'browser.agent-click': { guard: true, effects: true },
  'antifan_agent_click': { guard: true, effects: true },
  'anti.agent.cursor.click': { guard: true, effects: true },
  'browser.agent-type': { guard: true, effects: true },
  'anti.agent.cursor.type': { guard: true, effects: true },
  'browser.agent-set-control': { guard: true, effects: true },
  'anti.agent.set_control': { guard: true, effects: true },
  'browser.upload-file': { guard: true, effects: true },
  'anti.agent.file_upload': { guard: true, effects: true },
  'browser.agent-sequence': { guard: true, effects: true },
  'anti.agent.sequence': { guard: true, effects: true },
  'browser.eval': { guard: true },
  'anti.browser.evaluate': { guard: true },
  'browser.navigate': { effects: true },
  'anti.browser.navigate': { effects: true },
  'browser.reload': { effects: true },
  'anti.browser.reload': { effects: true },
};

const EXPECT_URL_PROPERTY = { type: 'string', description: 'Refuse before acting unless the tab URL matches (route gate codes; mayHaveStarted:false)' };
const INCLUDE_EFFECTS_PROPERTY = { type: 'boolean', description: 'Return effects (url/title/new tabs/console errors, <=4KB); default true' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

interface FastTabHostLike {
  getTabList?: () => unknown[];
  getSessionTabList?: (boundTabId: string) => unknown[];
  getOpenJsDialog?: (tabId: string, paneId?: 'desktop' | 'mobile') => { type?: string; message?: string } | undefined;
  diagnosticsManager?: {
    buckets?: Map<string, { console: Array<{ level: number; message?: unknown }> }>;
  };
}

/**
 * Optional lightweight probe surface on `BrowserControlPort` (or test doubles) allowing
 * `installActionGuards` to compare integer counts / signatures before and after a write
 * action and skip expensive `listTabs()` / `diagnostics()` / async `jsDialog()` scans
 * when nothing changed.
 */
export interface ActionEffectsFastProbe {
  getTabCount?: (target?: BrowserTarget) => number;
  getTabIds?: (target?: BrowserTarget) => string[];
  getConsoleErrorCount?: (tabId: string) => number;
  getOpenJsDialog?: (tabId: string) => { type?: string; message?: string } | undefined;
}

type ProbeableBrowser = ActionEffectsFastProbe & { host?: FastTabHostLike };

interface BeforeProbe {
  id?: string;
  url?: string;
  title?: string;
  tabMode: 'count' | 'raw-ids' | 'list-tabs';
  tabCount: number;
  tabIds?: string[];
  consoleMode: 'count' | 'bucket' | 'diagnostics' | 'none';
  consoleErrorCount: number;
  lastConsoleErrorRef?: unknown;
}

function readRawHostTabIds(host: FastTabHostLike, boundTabId: string | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const addFrom = (rows: unknown[] | undefined): void => {
    if (!Array.isArray(rows)) return;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (isRecord(r) && typeof r.id === 'string' && !seen.has(r.id)) {
        seen.add(r.id);
        out.push(r.id);
      }
    }
  };
  addFrom(host.getTabList?.());
  if (boundTabId && typeof host.getSessionTabList === 'function') {
    addFrom(host.getSessionTabList(boundTabId));
  }
  return out;
}

function stringArraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function listProjectTabIds(browser: BrowserControlPort, target: BrowserTarget | undefined): string[] {
  try {
    const rows = browser.listTabs({ target, scope: 'project', affiliatedOnly: true, fields: ['id'] });
    return rows.flatMap((r) => (isRecord(r) && typeof r.id === 'string' ? [r.id] : []));
  } catch {
    // Tab listing is advisory; no new-tab delta without it.
    return [];
  }
}

function formatConsoleEntry(entry: unknown): string {
  return isRecord(entry) && typeof entry.message === 'string' ? entry.message : String(entry);
}

function scanConsoleBucketErrors(
  bucket: { console: Array<{ level: number; message?: unknown }> } | undefined
): { count: number; lastRef: unknown } {
  if (!bucket || !Array.isArray(bucket.console)) return { count: 0, lastRef: undefined };
  let count = 0;
  let lastRef: unknown;
  const entries = bucket.console;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry && entry.level >= 3) {
      count++;
      lastRef = entry;
    }
  }
  return { count, lastRef };
}

function extractBucketErrorTail(
  bucket: { console: Array<{ level: number; message?: unknown }> } | undefined,
  beforeCount: number,
  beforeLastRef: unknown,
  afterCount: number
): string[] {
  if (!bucket || !Array.isArray(bucket.console) || afterCount === 0) return [];
  const entries = bucket.console;
  const errors: Array<{ level: number; message?: unknown }> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry && entry.level >= 3) errors.push(entry);
  }
  let fresh: Array<{ level: number; message?: unknown }>;
  if (beforeLastRef !== undefined) {
    const idx = errors.lastIndexOf(beforeLastRef as { level: number; message?: unknown });
    if (idx >= 0) {
      fresh = errors.slice(idx + 1);
    } else if (errors.length >= beforeCount) {
      fresh = errors.slice(beforeCount);
    } else {
      fresh = errors;
    }
  } else if (errors.length >= beforeCount) {
    fresh = errors.slice(beforeCount);
  } else {
    fresh = errors;
  }
  return fresh.slice(-MAX_CONSOLE_ERRORS).map((entry) => clip(formatConsoleEntry(entry)));
}

function captureBeforeProbe(
  browser: BrowserControlPort,
  target: BrowserTarget | undefined,
  tabId: string | undefined,
  prefetchedRow?: Record<string, unknown>
): BeforeProbe | undefined {
  try {
    const row = prefetchedRow ?? browser.getTab(target, tabId);
    const id = typeof row.id === 'string' ? row.id : tabId;
    const probe = browser as unknown as ProbeableBrowser;

    let tabMode: BeforeProbe['tabMode'] = 'list-tabs';
    let tabCount = 0;
    let tabIds: string[] | undefined;
    try {
      if (typeof probe.getTabCount === 'function') {
        tabMode = 'count';
        tabCount = probe.getTabCount(target);
        if (typeof probe.getTabIds === 'function') {
          tabIds = probe.getTabIds(target);
        }
      } else if (typeof probe.host?.getTabList === 'function') {
        tabMode = 'raw-ids';
        tabIds = readRawHostTabIds(probe.host, target?.tabId);
        tabCount = tabIds.length;
      } else {
        tabMode = 'list-tabs';
        tabIds = listProjectTabIds(browser, target);
        tabCount = tabIds.length;
      }
    } catch {
      tabMode = 'list-tabs';
      tabIds = [];
      tabCount = 0;
    }

    let consoleMode: BeforeProbe['consoleMode'] = 'none';
    let consoleErrorCount = 0;
    let lastConsoleErrorRef: unknown;
    if (id) {
      try {
        if (typeof probe.getConsoleErrorCount === 'function') {
          consoleMode = 'count';
          consoleErrorCount = probe.getConsoleErrorCount(id);
        } else if (probe.host?.diagnosticsManager?.buckets instanceof Map) {
          consoleMode = 'bucket';
          const scanned = scanConsoleBucketErrors(probe.host.diagnosticsManager.buckets.get(id));
          consoleErrorCount = scanned.count;
          lastConsoleErrorRef = scanned.lastRef;
        } else {
          consoleMode = 'diagnostics';
          const diag = browser.diagnostics(id, 'error');
          const lines = Array.isArray(diag?.console) ? diag.console : [];
          consoleErrorCount = lines.length;
          lastConsoleErrorRef = lines.length > 0 ? lines[lines.length - 1] : undefined;
        }
      } catch {
        // Console capture is advisory.
        consoleMode = 'none';
        consoleErrorCount = 0;
      }
    }

    return {
      id,
      url: typeof row.url === 'string' ? row.url : undefined,
      title: typeof row.title === 'string' ? row.title : undefined,
      tabMode,
      tabCount,
      tabIds,
      consoleMode,
      consoleErrorCount,
      lastConsoleErrorRef,
    };
  } catch {
    return undefined;
  }
}

async function readAfterDialog(
  browser: BrowserControlPort,
  target: BrowserTarget | undefined,
  id: string | undefined
): Promise<{ type?: string; message?: string } | undefined> {
  const probe = browser as unknown as ProbeableBrowser;
  try {
    if (id && typeof probe.getOpenJsDialog === 'function') {
      const dialog = probe.getOpenJsDialog(id);
      return dialog ? { type: dialog.type, message: dialog.message } : undefined;
    }
    if (id && typeof probe.host?.getOpenJsDialog === 'function') {
      const dialog = probe.host.getOpenJsDialog(id);
      return dialog ? { type: dialog.type, message: dialog.message } : undefined;
    }
    const dialogState = await browser.jsDialog({ action: 'get', tabId: id }, target);
    if ('dialog' in dialogState && dialogState.dialog) {
      return { type: dialogState.dialog.type, message: dialogState.dialog.message };
    }
  } catch {
    // Hosts without dialog support report no dialog.
  }
  return undefined;
}

async function computeAfterEffects(
  browser: BrowserControlPort,
  target: BrowserTarget | undefined,
  tabId: string | undefined,
  before: BeforeProbe,
  settled: boolean
): Promise<ActionEffects | undefined> {
  try {
    const row = browser.getTab(target, tabId);
    const id = typeof row.id === 'string' ? row.id : before.id ?? tabId;
    const afterUrl = typeof row.url === 'string' ? row.url : undefined;
    const afterTitle = typeof row.title === 'string' ? row.title : undefined;
    const probe = browser as unknown as ProbeableBrowser;

    // Tab delta: check lightweight count/signature first and only call full listTabs() when changed.
    let newTabs: Array<{ id: string; url?: string }> = [];
    try {
      if (before.tabMode === 'count' && typeof probe.getTabCount === 'function') {
        const afterCount = probe.getTabCount(target);
        const afterIds = typeof probe.getTabIds === 'function' ? probe.getTabIds(target) : undefined;
        const idsUnchanged = afterIds && before.tabIds ? stringArraysEqual(before.tabIds, afterIds) : afterCount <= before.tabCount;
        if (!idsUnchanged) {
          const fullAfterIds = listProjectTabIds(browser, target);
          if (before.tabIds) {
            const beforeSet = new Set(before.tabIds);
            newTabs = fullAfterIds.filter((tid) => !beforeSet.has(tid)).slice(0, MAX_NEW_TABS).map((tid) => ({ id: clip(tid, 80) }));
          } else {
            const addedCount = Math.max(0, afterCount - before.tabCount);
            newTabs = fullAfterIds.slice(-addedCount).slice(0, MAX_NEW_TABS).map((tid) => ({ id: clip(tid, 80) }));
          }
        }
      } else if (before.tabMode === 'raw-ids' && typeof probe.host?.getTabList === 'function') {
        const afterRawIds = readRawHostTabIds(probe.host, target?.tabId);
        if (!stringArraysEqual(before.tabIds, afterRawIds)) {
          const beforeSet = new Set(before.tabIds ?? []);
          const fullAfterIds = listProjectTabIds(browser, target);
          newTabs = fullAfterIds.filter((tid) => !beforeSet.has(tid)).slice(0, MAX_NEW_TABS).map((tid) => ({ id: clip(tid, 80) }));
        }
      } else {
        const beforeSet = new Set(before.tabIds ?? []);
        const fullAfterIds = listProjectTabIds(browser, target);
        newTabs = fullAfterIds.filter((tid) => !beforeSet.has(tid)).slice(0, MAX_NEW_TABS).map((tid) => ({ id: clip(tid, 80) }));
      }
    } catch {
      // Tab listing is advisory; no new-tab delta without it.
    }

    // Console error delta: compare integer count/tail signature first, only materialize new errors when changed.
    let consoleErrors: string[] = [];
    if (id && before.consoleMode !== 'none') {
      try {
        if (before.consoleMode === 'count' && typeof probe.getConsoleErrorCount === 'function') {
          const afterCount = probe.getConsoleErrorCount(id);
          if (afterCount !== before.consoleErrorCount && afterCount > 0) {
            const diag = browser.diagnostics(id, 'error');
            const lines = Array.isArray(diag?.console) ? diag.console : [];
            const fresh = lines.length >= before.consoleErrorCount ? lines.slice(before.consoleErrorCount) : lines;
            consoleErrors = fresh.slice(-MAX_CONSOLE_ERRORS).map((entry) => clip(formatConsoleEntry(entry)));
          }
        } else if (before.consoleMode === 'bucket' && probe.host?.diagnosticsManager?.buckets instanceof Map) {
          const bucket = probe.host.diagnosticsManager.buckets.get(id);
          const afterScan = scanConsoleBucketErrors(bucket);
          if (afterScan.count !== before.consoleErrorCount || afterScan.lastRef !== before.lastConsoleErrorRef) {
            consoleErrors = extractBucketErrorTail(bucket, before.consoleErrorCount, before.lastConsoleErrorRef, afterScan.count);
          }
        } else {
          const diag = browser.diagnostics(id, 'error');
          const lines = Array.isArray(diag?.console) ? diag.console : [];
          const afterLastRef = lines.length > 0 ? lines[lines.length - 1] : undefined;
          if (lines.length !== before.consoleErrorCount || afterLastRef !== before.lastConsoleErrorRef) {
            const fresh = lines.length >= before.consoleErrorCount ? lines.slice(before.consoleErrorCount) : lines;
            consoleErrors = fresh.slice(-MAX_CONSOLE_ERRORS).map((entry) => clip(formatConsoleEntry(entry)));
          }
        }
      } catch {
        // Console capture is advisory.
      }
    }

    const dialog = await readAfterDialog(browser, target, id);

    const effects: ActionEffects = {
      urlChanged: (before.url ?? '') !== (afterUrl ?? ''),
      titleChanged: (before.title ?? '') !== (afterTitle ?? ''),
      newTabs,
      consoleErrors,
      settled,
    };
    if (effects.urlChanged && afterUrl) effects.committedUrl = clip(afterUrl, 1024);
    if (effects.titleChanged && afterTitle) effects.title = clip(afterTitle);
    if (dialog) effects.dialog = { type: dialog.type, message: clip(dialog.message) };
    return boundActionEffects(effects);
  } catch {
    return undefined;
  }
}

/**
 * Wraps the write capabilities with the `expectUrl` pre-action guard and the `effects` summary.
 * The wrapped call keeps every field it returned before; `effects` is purely additive and
 * `includeEffects: false` opts out.
 */
export function installActionGuards(catalogue: CapabilityCatalogue, browser: BrowserControlPort): void {
  for (const [name, spec] of Object.entries(GUARDED_CAPABILITIES)) {
    const definition = catalogue.get(name);
    if (!definition) continue;
    const inner = definition.execute as (params: Record<string, unknown>, context: { browserTarget?: BrowserTarget }) => unknown;
    const baseSchema = isRecord(definition.inputSchema) ? definition.inputSchema : { type: 'object' };
    const baseProps = isRecord(baseSchema.properties) ? baseSchema.properties : {};
    const inputSchema = {
      ...baseSchema,
      properties: {
        ...baseProps,
        ...(spec.guard ? { expectUrl: EXPECT_URL_PROPERTY } : {}),
        ...(spec.effects ? { includeEffects: INCLUDE_EFFECTS_PROPERTY } : {}),
      },
    };
    catalogue.swapCapability({
      ...definition,
      inputSchema,
      execute: async (params: Record<string, unknown>, context: { browserTarget?: BrowserTarget }) => {
        const { expectUrl, includeEffects, ...rest } = params ?? {};
        const tabId = typeof rest.tabId === 'string' ? rest.tabId : undefined;
        let prefetchedRow: Record<string, unknown> | undefined;
        if (spec.guard && typeof expectUrl === 'string' && expectUrl.trim().length > 0) {
          prefetchedRow = browser.getTab(context.browserTarget, tabId);
          const liveId = typeof prefetchedRow.id === 'string' ? prefetchedRow.id : tabId ?? '';
          assertExpectedUrlBeforeWrite(expectUrl, typeof prefetchedRow.url === 'string' ? prefetchedRow.url : '', liveId, browser.getTabRedirectChain(liveId));
        }
        const wantEffects = spec.effects === true && includeEffects !== false;
        const before = wantEffects ? captureBeforeProbe(browser, context.browserTarget, tabId, prefetchedRow) : undefined;
        const result = await inner(rest, context);
        if (!before || !isRecord(result)) return result;
        const effects = await computeAfterEffects(browser, context.browserTarget, tabId, before, !(isRecord(result.dialog)));
        if (!effects) return result;
        return { ...result, effects };
      },
    } as Parameters<CapabilityCatalogue['swapCapability']>[0]);
  }
}
