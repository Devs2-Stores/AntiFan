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

async function snapshotTab(browser: BrowserControlPort, target: BrowserTarget | undefined, tabId: string | undefined): Promise<ActionSnapshot | undefined> {
  try {
    const row = browser.getTab(target, tabId);
    const id = typeof row.id === 'string' ? row.id : tabId;
    const snapshot: ActionSnapshot = {
      url: typeof row.url === 'string' ? row.url : undefined,
      title: typeof row.title === 'string' ? row.title : undefined,
      tabIds: [],
      consoleErrors: [],
    };
    try {
      const rows = browser.listTabs({ target, scope: 'project', affiliatedOnly: true, fields: ['id'] });
      snapshot.tabIds = rows.flatMap((r) => (isRecord(r) && typeof r.id === 'string' ? [r.id] : []));
    } catch {
      // Tab listing is advisory; no new-tab delta without it.
    }
    try {
      const diag = id ? browser.diagnostics(id, 'error') : undefined;
      const lines = Array.isArray(diag?.console) ? diag.console : [];
      snapshot.consoleErrors = lines.map((l) => (isRecord(l) && typeof l.message === 'string' ? l.message : String(l)));
    } catch {
      // Console capture is advisory.
    }
    try {
      const dialogState = await browser.jsDialog({ action: 'get', tabId: id }, target);
      if ('dialog' in dialogState && dialogState.dialog) snapshot.dialog = { type: dialogState.dialog.type, message: dialogState.dialog.message };
    } catch {
      // Hosts without dialog support report no dialog.
    }
    return snapshot;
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
        if (spec.guard && typeof expectUrl === 'string' && expectUrl.trim().length > 0) {
          const row = browser.getTab(context.browserTarget, tabId);
          const liveId = typeof row.id === 'string' ? row.id : tabId ?? '';
          assertExpectedUrlBeforeWrite(expectUrl, typeof row.url === 'string' ? row.url : '', liveId, browser.getTabRedirectChain(liveId));
        }
        const wantEffects = spec.effects === true && includeEffects !== false;
        const before = wantEffects ? await snapshotTab(browser, context.browserTarget, tabId) : undefined;
        const result = await inner(rest, context);
        if (!before || !isRecord(result)) return result;
        const after = await snapshotTab(browser, context.browserTarget, tabId);
        if (!after) return result;
        return { ...result, effects: computeActionEffects(before, after, !(isRecord(result.dialog))) };
      },
    } as Parameters<CapabilityCatalogue['swapCapability']>[0]);
  }
}
