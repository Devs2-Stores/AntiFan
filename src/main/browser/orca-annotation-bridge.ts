import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { sanitizeTerminalPrompt } from './annotation-dispatch';
import type { SessionSummary } from './terminal-manager';

export const ORCA_TERM_PREFIX = 'orca:term:';
export const ORCA_CHAT_PREFIX = 'orca:chat:';
export const DEFAULT_ORCA_CLI_PATH = 'C:\\Users\\Admin\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe';

export type OrcaCliRunner = (cmd: string, args: readonly string[]) => Promise<{ exitCode: number | null; stdout: string; stderr: string; errorCode?: string; errorMessage?: string }>;
export interface OrcaTerminalRow { handle: string; worktreeId?: string; worktreePath?: string; tabId?: string; leafId?: string; title?: string; connected?: boolean; writable?: boolean; orphaned?: boolean; agentIdentity?: string; lastOutputAt?: number; }
export interface OrcaAgentRow { orcaSessionId: string; kind?: string; agent?: string; state?: string; worktreeId?: string; workspace?: string; repo?: string; paneKey?: string; title?: string; updatedAt?: number; }
export interface ListOrcaTargetsOptions { workspacePath?: string; boundHandle?: string; boundSessionId?: string; env?: NodeJS.ProcessEnv; fileExists?: (p: string) => boolean; runner?: OrcaCliRunner; }
export interface DispatchOrcaOptions { targetId: string; fullPrompt: string; mode?: 'direct' | 'mail'; subject?: string; env?: NodeJS.ProcessEnv; fileExists?: (p: string) => boolean; runner?: OrcaCliRunner; tempDir?: string; }
export interface DispatchOrcaResult { ok: boolean; targetId: string; channel: 'orca-terminal' | 'orca-agent' | 'orca-mail' | 'none'; code?: 'CLI_NOT_FOUND' | 'EMPTY_PROMPT' | 'INVALID_TARGET' | 'AGENT_PROMPT_BLOCKED' | 'CLI_ERROR' | 'SPAWN_ERROR'; error?: string; receipt?: Record<string, unknown>; }

export function resolveOrcaCliPath(env: NodeJS.ProcessEnv = process.env, fileExists: (p: string) => boolean = fs.existsSync): string | null {
  const fromEnv = typeof env.ORCA_CLI_COMMAND === 'string' ? env.ORCA_CLI_COMMAND.trim() : '';
  if (fromEnv && !fromEnv.toLowerCase().endsWith('.cmd')) return fromEnv;
  return fileExists(DEFAULT_ORCA_CLI_PATH) ? DEFAULT_ORCA_CLI_PATH : null;
}

/** True for a select value the Orca bridge owns; every other id is a local session. */
export function isOrcaAnnotationTargetId(id: string | undefined | null): boolean {
  return typeof id === 'string' && parseOrcaTargetId(id) !== null;
}

/**
 * The picker's own rows first, then the Orca rows, deduped by id: one terminal
 * must never be offered twice, and a local row always wins its own id.
 */
export function mergeAnnotationRows<T extends { id: string }>(local: readonly T[], orca: readonly T[]): T[] {
  const seen = new Set(local.map((row) => row.id));
  const merged = [...local];
  for (const row of orca) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
  }
  return merged;
}

export function parseOrcaTargetId(id: string): { kind: 'terminal' | 'chat'; rawId: string } | null {
  if (id.startsWith(ORCA_TERM_PREFIX) && id.length > ORCA_TERM_PREFIX.length) return { kind: 'terminal', rawId: id.slice(ORCA_TERM_PREFIX.length) };
  if (id.startsWith(ORCA_CHAT_PREFIX) && id.length > ORCA_CHAT_PREFIX.length) return { kind: 'chat', rawId: id.slice(ORCA_CHAT_PREFIX.length) };
  return null;
}

/**
 * Builds the picker re-injection script that swaps fresh Orca rows into an open
 * "Gửi tới" menu. Exported and pure because the string is executed in page
 * scope: anything it references must be inlined here — a `.toString()` of a
 * module-scope function (the bug this replaces) drags unresolved identifiers
 * like `parseOrcaTargetId` into the page, the script throws, and the silent
 * `.catch` downstream leaves the picker frozen on stale rows forever.
 */
export function buildOrcaRowsRefreshScript(rows: readonly Record<string, unknown>[], pending = false): string {
  const termPrefix = JSON.stringify(ORCA_TERM_PREFIX);
  const chatPrefix = JSON.stringify(ORCA_CHAT_PREFIX);
  return `(() => {
  const ctx = window.__antifanTerminalContext;
  if (!ctx) return;
  const isOrcaRow = (row) => row && typeof row.id === 'string' && (row.id.startsWith(${termPrefix}) || row.id.startsWith(${chatPrefix}));
  const local = (ctx.sessions || []).filter((row) => !isOrcaRow(row));
  ctx.sessions = local.concat(${JSON.stringify(rows)});
  ctx.orcaPending = ${pending ? 'true' : 'false'};
  try { window.dispatchEvent(new CustomEvent('antifan-terminal-context-changed')); } catch {}
})();`;
}

export interface OrcaListingOutcome<T extends { id: string }> {
  rows: readonly T[];
  changed: boolean;
  failed: boolean;
}

/**
 * Merges one Orca CLI listing into the cached picker rows. A failed listing is
 * not "every Orca terminal closed": a cold CLI (measured 4-20 s), a timeout or
 * an Orca restart must keep the rows the picker already offers, or one flaky
 * round-trip empties a working "Gửi tới" menu until the rows happen to change.
 */
export function applyOrcaListing<T extends { id: string }>(
  cached: readonly T[],
  listed: { targets: readonly T[]; orcaAvailable: boolean } | null
): OrcaListingOutcome<T> {
  if (!listed || !listed.orcaAvailable) return { rows: cached, changed: false, failed: true };
  const sameIds = cached.length === listed.targets.length && cached.every((row, index) => row.id === listed.targets[index]?.id);
  return { rows: sameIds ? cached : listed.targets, changed: !sameIds, failed: false };
}

function normPath(p?: string): string {
  if (!p) return '';
  const clean = p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' || /^[a-z]:/i.test(clean) ? clean.toLowerCase() : clean;
}

export function matchWorkspacePathScore(workspacePath?: string, candidatePath?: string): 0 | 1 | 2 {
  const a = normPath(workspacePath);
  const b = normPath(candidatePath);
  if (!a || !b) return 0;
  if (a === b) return 2;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`) ? 1 : 0;
}

const worktreePathFromId = (wtId?: string): string => {
  const idx = wtId ? wtId.indexOf('::') : -1;
  return idx >= 0 ? wtId!.slice(idx + 2) : '';
};

const defaultRunner: OrcaCliRunner = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, [...args], { windowsHide: true, timeout: 30000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) {
      const e = err as NodeJS.ErrnoException & { code?: string | number };
      resolve({ exitCode: typeof e.code === 'number' ? e.code : null, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), errorCode: typeof e.code === 'string' ? e.code : undefined, errorMessage: err.message });
      return;
    }
    resolve({ exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
  });
});

function parseJsonResult<T>(raw: string): T | null {
  try {
    const parsed = JSON.parse(raw) as { ok?: boolean; result?: T };
    return parsed?.ok && parsed.result ? parsed.result : null;
  } catch { return null; }
}

export async function listOrcaAnnotationTargets(opts: ListOrcaTargetsOptions = {}): Promise<{ targets: SessionSummary[]; preferredTargetId: string; orcaAvailable: boolean }> {
  const cli = resolveOrcaCliPath(opts.env, opts.fileExists);
  if (!cli) return { targets: [], preferredTargetId: '', orcaAvailable: false };
  const run = opts.runner ?? defaultRunner;
  const [termRes, agentRes] = await Promise.all([run(cli, ['terminal', 'list', '--json']), run(cli, ['agent', 'list', '--json'])]);
  const termData = termRes.exitCode === 0 ? parseJsonResult<{ terminals?: OrcaTerminalRow[] }>(termRes.stdout) : null;
  const agentData = agentRes.exitCode === 0 ? parseJsonResult<{ agents?: OrcaAgentRow[] }>(agentRes.stdout) : null;
  if (!termData && !agentData) return { targets: [], preferredTargetId: '', orcaAvailable: false };

  const agents = agentData?.agents ?? [];
  const agentByPane = new Map<string, OrcaAgentRow>();
  for (const a of agents) if (a.paneKey) agentByPane.set(a.paneKey, a);

  const ranked: Array<{ session: SessionSummary; tier: number; ts: number }> = [];
  for (const t of termData?.terminals ?? []) {
    if (!t.handle || t.orphaned || t.connected === false || t.writable === false) continue;
    const linked = t.tabId && t.leafId ? agentByPane.get(`${t.tabId}:${t.leafId}`) : undefined;
    const isBound = opts.boundHandle === t.handle || (opts.boundSessionId && linked?.orcaSessionId === opts.boundSessionId);
    const wsScore = matchWorkspacePathScore(opts.workspacePath, t.worktreePath || worktreePathFromId(t.worktreeId));
    const hasAgent = Boolean(t.agentIdentity || linked?.agent);
    // Workspace never drops a row, only ranks it: the workspace input for a
    // web tab is a best-effort guess (session binding, then URL
    // classification), and hiding a live terminal behind a wrong guess reads
    // exactly like a broken annotation feature. The dropdown is pure UX — the
    // dispatch path accepts any Orca id — so nothing safety-relevant is lost
    // by showing foreign-workspace rows demoted below the matching ones.
    const tier = (isBound ? 100 : 0) + wsScore * 10 + (hasAgent ? 2 : 0);
    const wsPath = t.worktreePath || worktreePathFromId(t.worktreeId);
    const folder = path.basename(wsPath) || linked?.repo || 'Orca';
    const tag = t.agentIdentity || linked?.agent || 'shell';
    const rawTitle = (linked?.title || t.title || t.handle).replace(/\s+/g, ' ').trim().slice(0, 48);
    ranked.push({
      tier,
      ts: t.lastOutputAt ?? linked?.updatedAt ?? 0,
      session: { id: `${ORCA_TERM_PREFIX}${t.handle}`, name: rawTitle, displayLabel: `${isBound ? '★ ' : ''}[${tag}] ${rawTitle}`, cwd: wsPath, folderKey: normPath(wsPath) || 'orca', folderLabel: folder, folderPath: wsPath, active: Boolean(isBound), buffer: '', bufferLength: 0, sessionGeneration: 1, state: 'running', role: hasAgent ? 'agent' : 'shell' },
    });
  }
  for (const a of agents) {
    if (a.kind !== 'chat' || !a.orcaSessionId) continue;
    const wsPath = worktreePathFromId(a.worktreeId);
    const isBound = opts.boundSessionId === a.orcaSessionId;
    const wsScore = matchWorkspacePathScore(opts.workspacePath, wsPath);
    const tier = (isBound ? 100 : 0) + wsScore * 10 + 1;
    const folder = a.repo || a.workspace || path.basename(wsPath) || 'Orca Chat';
    const rawTitle = (a.title || a.workspace || a.orcaSessionId).slice(0, 48);
    ranked.push({
      tier,
      ts: a.updatedAt ?? 0,
      session: { id: `${ORCA_CHAT_PREFIX}${a.orcaSessionId}`, name: rawTitle, displayLabel: `${isBound ? '★ ' : ''}[${a.agent || 'chat'}] ${rawTitle}`, cwd: wsPath, folderKey: normPath(wsPath) || `chat:${folder}`, folderLabel: folder, folderPath: wsPath, active: Boolean(isBound), buffer: '', bufferLength: 0, sessionGeneration: 1, state: 'running', role: 'agent' },
    });
  }
  ranked.sort((a, b) => (b.tier - a.tier) || (b.ts - a.ts));
  const targets = ranked.map((r) => r.session);
  const preferredTargetId = ranked[0] && (ranked[0].tier >= 10 || !opts.workspacePath) ? ranked[0].session.id : '';
  return { targets, preferredTargetId, orcaAvailable: true };
}

export async function dispatchAnnotationToOrca(opts: DispatchOrcaOptions): Promise<DispatchOrcaResult> {
  const parsed = parseOrcaTargetId(opts.targetId);
  if (!parsed) return { ok: false, targetId: opts.targetId, channel: 'none', code: 'INVALID_TARGET', error: 'Invalid Orca target id' };
  const prompt = sanitizeTerminalPrompt(opts.fullPrompt);
  if (!prompt) return { ok: false, targetId: opts.targetId, channel: 'none', code: 'EMPTY_PROMPT', error: 'Prompt is empty' };
  const cli = resolveOrcaCliPath(opts.env, opts.fileExists);
  if (!cli) return { ok: false, targetId: opts.targetId, channel: 'none', code: 'CLI_NOT_FOUND', error: 'Orca CLI not found' };

  const run = opts.runner ?? defaultRunner;
  let tempFile: string | null = null;
  try {
    let args: string[];
    let channel: DispatchOrcaResult['channel'];
    if (parsed.kind === 'chat') {
      channel = 'orca-agent';
      args = ['agent', 'send', `orca_session_id:${parsed.rawId}`, prompt, '--json'];
    } else if (opts.mode === 'mail') {
      channel = 'orca-mail';
      tempFile = path.join(opts.tempDir ?? os.tmpdir(), `antifan-orca-${crypto.randomUUID()}.txt`);
      fs.writeFileSync(tempFile, prompt, 'utf8');
      args = ['orchestration', 'send', '--to', parsed.rawId, '--type', 'dispatch', '--subject', opts.subject || 'AntiFan Element Annotation', '--body-file', tempFile, '--json'];
    } else {
      channel = 'orca-terminal';
      args = ['terminal', 'send', '--terminal', parsed.rawId, '--text', prompt, '--enter', '--json'];
    }
    const res = await run(cli, args);
    if (res.errorCode) return { ok: false, targetId: opts.targetId, channel, code: 'SPAWN_ERROR', error: res.errorMessage || res.errorCode };
    const receipt = parseJsonResult<Record<string, unknown>>(res.stdout) ?? undefined;
    if (res.exitCode !== 0 || !receipt) {
      const combined = `${res.stdout}\n${res.stderr}`;
      const blocked = /agent_prompt_blocked/i.test(combined);
      return { ok: false, targetId: opts.targetId, channel, code: blocked ? 'AGENT_PROMPT_BLOCKED' : 'CLI_ERROR', error: combined.trim() || `Exit ${String(res.exitCode)}` };
    }
    return { ok: true, targetId: opts.targetId, channel, receipt };
  } finally {
    if (tempFile) try { fs.unlinkSync(tempFile); } catch {}
  }
}
