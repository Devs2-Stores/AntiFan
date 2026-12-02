export const REFUSED_PLAYWRIGHT_ANTIFAN_FIRST = 'REFUSED_PLAYWRIGHT_ANTIFAN_FIRST';
export const REFUSED_ORCA_BROWSER_ANTIFAN_FIRST = 'REFUSED_ORCA_BROWSER_ANTIFAN_FIRST';

export const FALLBACK_ERROR_CODES = [
  'MCP_BRIDGE_OFFLINE',
  'MCP_NOT_CONNECTED',
  'BRIDGE_UNREACHABLE',
  'PAIRING_UNAVAILABLE',
  'TERMINAL_TAB_CLOSED',
  'TARGET_STALE',
  'TARGET_REQUIRED',
  'CAPABILITY_NOT_FOUND',
  'NO_RENDER_SURFACE',
] as const;

export type FallbackErrorCode = (typeof FALLBACK_ERROR_CODES)[number];

const FALLBACK_ERROR_CODES_PATTERN = FALLBACK_ERROR_CODES.join('|');
const FALLBACK_ERROR_RE = new RegExp(`\\b(${FALLBACK_ERROR_CODES_PATTERN})\\b`);
const STRUCTURED_ERROR_CODE_RE = new RegExp(`"code"\\s*:\\s*"(${FALLBACK_ERROR_CODES_PATTERN})"`);
const LEADING_ERROR_LINE_RE = new RegExp(
  `^(?:Error:\\s*(${FALLBACK_ERROR_CODES_PATTERN})\\b|(${FALLBACK_ERROR_CODES_PATTERN})\\s*:)`,
  'm',
);

const ORCA_BROWSER_SINGLE_SUBCOMMANDS = new Set([
  'goto',
  'snapshot',
  'screenshot',
  'full-screenshot',
  'click',
  'fill',
  'type',
  'hover',
  'scroll',
  'keypress',
  'select',
  'check',
  'focus',
  'upload',
  'wait',
  'eval',
  'exec',
  'dialog',
  'viewport',
  'pdf',
  'cookie',
  'capture',
  'console',
  'network',
  'back',
  'reload',
  'inserttext',
  'mouse',
]);

const ORCA_TAB_SUBCOMMANDS = new Set([
  'create',
  'switch',
  'close',
  'current',
  'list',
  'show',
  'profile',
]);

const ORCA_GLOBAL_VALUE_FLAGS = new Set([
  '--workspace',
  '-w',
  '--host',
  '--environment',
  '--env',
  '-e',
  '--tab',
  '-t',
  '--profile',
  '-p',
  '--session',
  '--format',
  '--output',
  '-o',
]);

const ENV_VAR_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*/;
const ALLOW_BYPASS_TOKEN_RE = /^(?:export\s+|set\s+)?ANTIFAN_ALLOW_ORCA_BROWSER=1$/i;
const POWERSHELL_BYPASS_RE = /^\$env:ANTIFAN_ALLOW_ORCA_BROWSER\s*=\s*['"]?1['"]?$/i;

export function isClaudeCodeAgent(agent: unknown): boolean {
  if (typeof agent !== 'string') return false;
  const normalized = agent.trim().toLowerCase();
  return normalized === 'claude' || normalized === 'claude-code';
}

export function isWslWorkspacePath(rawPath: unknown): boolean {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  return /^(\\\\wsl\.localhost\\|\\\\wsl\$\\|\/\/wsl\.localhost\/|\/\/wsl\$\/)/i.test(trimmed);
}

export function scopeKeyOf(event: { terminalId?: unknown; workspaceId?: unknown }): string {
  if (typeof event.terminalId === 'string' && event.terminalId.trim().length > 0) {
    return event.terminalId.trim();
  }
  if (typeof event.workspaceId === 'string' && event.workspaceId.trim().length > 0) {
    return event.workspaceId.trim();
  }
  return 'default';
}

export interface AgentLaunchPlanInput {
  agent: string;
  workspaceId: string | null;
  workspaceKind: 'worktree' | 'folder' | null;
  command: string;
  env: Record<string, string>;
}

export interface AgentLaunchPlanOptions {
  autoInjectEnv: boolean;
  webHubDataRoot: string;
  workspacePath?: string | null;
  isLocalWorkspace?: boolean;
}

export function planAgentLaunchEnv(
  event: AgentLaunchPlanInput,
  options: AgentLaunchPlanOptions,
): Record<string, string> | null {
  if (!options.autoInjectEnv) return null;
  if (options.isLocalWorkspace === false) return null;
  if (options.workspacePath && isWslWorkspacePath(options.workspacePath)) return null;

  const currentEnv = event.env ?? {};
  const additions: Record<string, string> = {};

  const setIfMissing = (key: string, value: string | null | undefined) => {
    if (typeof value !== 'string' || value.trim().length === 0) return;
    if (Object.prototype.hasOwnProperty.call(currentEnv, key)) return;
    additions[key] = value;
  };

  setIfMissing('ANTIFAN_DEFAULT_BROWSER', 'antifan-web-hub');
  setIfMissing('ANTIFAN_DATA_ROOT', options.webHubDataRoot.trim());
  setIfMissing('ANTIFAN_WORKSPACE_ROOT', options.workspacePath?.trim());
  setIfMissing('ANTIFAN_ORCA_WORKSPACE_ID', event.workspaceId?.trim());

  if (Object.keys(additions).length === 0) return null;
  return { ...currentEnv, ...additions };
}

interface ShellToken {
  value: string;
  quoted: boolean;
  isSeparator?: boolean;
}

function tokenizeShell(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let current = '';
  let currentQuoted = false;
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  const flush = () => {
    if (hasToken) {
      tokens.push({ value: current, quoted: currentQuoted });
      current = '';
      currentQuoted = false;
      hasToken = false;
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? '';
    const next = command[i + 1] ?? '';

    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && ch === '\\' && (next === '"' || next === '\\' || next === '$')) {
        current += next;
        i += 1;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      currentQuoted = true;
      hasToken = true;
      continue;
    }

    if (ch === '\\' && (next === '"' || next === "'" || next === ' ')) {
      current += next;
      hasToken = true;
      i += 1;
      continue;
    }

    if (ch === '#' && !hasToken) {
      while (i < command.length && command[i] !== '\n') {
        i += 1;
      }
      if (command[i] === '\n') {
        tokens.push({ value: ';', quoted: false, isSeparator: true });
      }
      continue;
    }

    if (ch === ';' || ch === '\n' || ch === '\r') {
      flush();
      tokens.push({ value: ';', quoted: false, isSeparator: true });
      continue;
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      flush();
      tokens.push({ value: ch + next, quoted: false, isSeparator: true });
      i += 1;
      continue;
    }

    if (ch === '|' || ch === '&') {
      if (ch === '&' && !hasToken && (tokens.length === 0 || tokens[tokens.length - 1]?.isSeparator)) {
        // PowerShell call operator `& "path\to\orca.exe" ...`
        tokens.push({ value: '&', quoted: false });
        continue;
      }
      flush();
      tokens.push({ value: ch, quoted: false, isSeparator: true });
      continue;
    }

    if (/\s/.test(ch)) {
      flush();
      continue;
    }

    current += ch;
    hasToken = true;
  }

  flush();
  return tokens;
}

function splitSegments(tokens: readonly ShellToken[]): ShellToken[][] {
  const segments: ShellToken[][] = [];
  let current: ShellToken[] = [];
  for (const tok of tokens) {
    if (tok.isSeparator) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

function executableBasename(rawToken: string): string {
  const cleaned = rawToken.replace(/^['"]+|['"]+$/g, '');
  const parts = cleaned.split(/[/\\]/);
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

function isOrcaExecutable(rawToken: string): boolean {
  const cleaned = rawToken.trim().replace(/^['"]+|['"]+$/g, '');
  if (!cleaned) return false;
  if (
    /^\$(?:\{?ORCA_CLI_COMMAND\}?|env:ORCA_CLI_COMMAND)$/i.test(cleaned) ||
    /^%ORCA_CLI_COMMAND%$/i.test(cleaned)
  ) {
    return true;
  }
  const base = executableBasename(cleaned);
  return base === 'orca' || base === 'orca.exe' || base === 'orca.cmd' || base === 'orca.bat';
}

function hasBypassInTokens(tokens: readonly ShellToken[]): boolean {
  const joined = tokens.map((t) => t.value).join(' ').trim();
  if (POWERSHELL_BYPASS_RE.test(joined)) {
    return true;
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const val = tokens[i]?.value ?? '';
    if (ALLOW_BYPASS_TOKEN_RE.test(val) || POWERSHELL_BYPASS_RE.test(val)) {
      return true;
    }
    if ((val.toLowerCase() === 'export' || val.toLowerCase() === 'set') && tokens[i + 1]) {
      const nextVal = tokens[i + 1]?.value ?? '';
      if (/^ANTIFAN_ALLOW_ORCA_BROWSER=1$/i.test(nextVal)) return true;
    }
  }
  return false;
}

export interface OrcaBrowserDetection {
  matched: boolean;
  subcommand?: string;
}

function detectOrcaSegment(tokens: readonly ShellToken[], globalBypass: boolean, depth: number): OrcaBrowserDetection {
  if (globalBypass || depth > 3 || tokens.length === 0) return { matched: false };
  if (hasBypassInTokens(tokens)) return { matched: false };

  let idx = 0;
  // Skip leading env assignments and wrapper commands (env, command, exec, &, nohup)
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    const lower = tok.value.toLowerCase();
    if (ENV_VAR_ASSIGNMENT_RE.test(tok.value) && !tok.quoted) {
      if (/^ANTIFAN_ALLOW_ORCA_BROWSER=1$/i.test(tok.value)) return { matched: false };
      idx += 1;
      continue;
    }
    if (lower === '&' || lower === 'command' || lower === 'exec' || lower === 'nohup') {
      idx += 1;
      continue;
    }
    if (lower === 'env') {
      idx += 1;
      while (idx < tokens.length && (ENV_VAR_ASSIGNMENT_RE.test(tokens[idx]!.value) || tokens[idx]!.value.startsWith('-'))) {
        if (/^ANTIFAN_ALLOW_ORCA_BROWSER=1$/i.test(tokens[idx]!.value)) return { matched: false };
        idx += 1;
      }
      continue;
    }
    break;
  }

  const cmdToken = tokens[idx];
  if (!cmdToken) return { matched: false };

  // Handle shell wrappers like: bash -c "...", sh -lc "...", cmd /c "...", powershell -Command "..."
  const baseCmd = executableBasename(cmdToken.value);
  if (baseCmd === 'bash' || baseCmd === 'sh' || baseCmd === 'zsh' || baseCmd === 'dash') {
    for (let j = idx + 1; j < tokens.length - 1; j += 1) {
      const flag = tokens[j]!.value;
      if (/^-[a-z]*c$/i.test(flag)) {
        const inner = detectOrcaBrowserCommandInternal(tokens[j + 1]!.value, depth + 1, globalBypass);
        if (inner.matched) return inner;
      }
    }
    return { matched: false };
  }
  if (baseCmd === 'cmd' || baseCmd === 'cmd.exe') {
    for (let j = idx + 1; j < tokens.length - 1; j += 1) {
      const flag = tokens[j]!.value.toLowerCase();
      if (flag === '/c' || flag === '/k') {
        const rest = tokens.slice(j + 1);
        const innerCmd =
          rest.length === 1
            ? rest[0]!.value
            : rest.map((t) => (t.quoted && /\s/.test(t.value) ? `"${t.value}"` : t.value)).join(' ');
        const inner = detectOrcaBrowserCommandInternal(innerCmd, depth + 1, globalBypass);
        if (inner.matched) return inner;
        break;
      }
    }
    return { matched: false };
  }
  if (baseCmd === 'powershell' || baseCmd === 'powershell.exe' || baseCmd === 'pwsh' || baseCmd === 'pwsh.exe') {
    for (let j = idx + 1; j < tokens.length - 1; j += 1) {
      const flag = tokens[j]!.value.toLowerCase();
      if (flag === '-c' || flag === '-command') {
        const rest = tokens.slice(j + 1);
        const innerCmd =
          rest.length === 1
            ? rest[0]!.value
            : rest.map((t) => (t.quoted && /\s/.test(t.value) ? `"${t.value}"` : t.value)).join(' ');
        const inner = detectOrcaBrowserCommandInternal(innerCmd, depth + 1, globalBypass);
        if (inner.matched) return inner;
        break;
      }
    }
    return { matched: false };
  }

  if (!isOrcaExecutable(cmdToken.value)) {
    return { matched: false };
  }

  const args = tokens.slice(idx + 1);
  if (args.some((t) => t.value === '--help' || t.value === '-h')) {
    return { matched: false };
  }

  // Extract positional arguments skipping global CLI flags before the subcommand
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const val = args[i]!.value;
    if (val === '--') {
      positionals.push(...args.slice(i + 1).map((t) => t.value));
      break;
    }
    if (val.startsWith('-')) {
      const lowerFlag = val.toLowerCase();
      if (!lowerFlag.includes('=') && ORCA_GLOBAL_VALUE_FLAGS.has(lowerFlag) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    positionals.push(val.toLowerCase());
    if (positionals.length >= 2) break;
  }

  const first = positionals[0];
  const second = positionals[1];
  if (!first) return { matched: false };

  if (ORCA_BROWSER_SINGLE_SUBCOMMANDS.has(first)) {
    return { matched: true, subcommand: first };
  }
  if (first === 'set' && second === 'device') {
    return { matched: true, subcommand: 'set device' };
  }
  if (first === 'tab' && second && ORCA_TAB_SUBCOMMANDS.has(second)) {
    return { matched: true, subcommand: `tab ${second}` };
  }

  return { matched: false };
}

function detectOrcaBrowserCommandInternal(
  command: string,
  depth: number,
  inheritedBypass: boolean,
): OrcaBrowserDetection {
  if (!command || typeof command !== 'string') return { matched: false };
  const tokens = tokenizeShell(command);
  const segments = splitSegments(tokens);

  // If a prior segment exports or sets ANTIFAN_ALLOW_ORCA_BROWSER=1 in the same shell invocation, allow subsequent segments
  let sessionBypass = inheritedBypass;
  for (const seg of segments) {
    if (hasBypassInTokens(seg)) {
      const segCmd = seg[0]?.value.toLowerCase();
      if (
        segCmd === 'export' ||
        segCmd === 'set' ||
        POWERSHELL_BYPASS_RE.test(seg.map((t) => t.value).join(' ').trim())
      ) {
        sessionBypass = true;
      }
    }
    const verdict = detectOrcaSegment(seg, sessionBypass, depth);
    if (verdict.matched) return verdict;
  }
  return { matched: false };
}

export function detectOrcaBrowserCommand(command: string): OrcaBrowserDetection {
  return detectOrcaBrowserCommandInternal(command, 0, false);
}

export interface ToolBeforeInput {
  agent: string;
  workspaceId: string | null;
  terminalId?: string;
  tool: string;
  input: unknown;
}

export interface ToolBeforeContext {
  enforceDefaultBrowser: boolean;
  bridgeAlive: boolean;
  isSessionUnlocked: boolean;
}

export function evaluateToolBefore(
  event: ToolBeforeInput,
  context: ToolBeforeContext,
): { deny: string } | undefined {
  if (!isClaudeCodeAgent(event.agent)) return undefined;
  if (!context.enforceDefaultBrowser) return undefined;
  if (!context.bridgeAlive) return undefined;
  if (context.isSessionUnlocked) return undefined;

  const toolName = typeof event.tool === 'string' ? event.tool.trim() : '';
  const lowerTool = toolName.toLowerCase();

  if (lowerTool.startsWith('mcp__playwright_')) {
    return {
      deny: `${REFUSED_PLAYWRIGHT_ANTIFAN_FIRST}: AntiFan Web Hub đang hoạt động và được đặt làm trình duyệt mặc định trong Orca. Hãy dùng công cụ AntiFan MCP (anti.browser.* / theme.*) thay cho '${toolName}'.`,
    };
  }

  if (lowerTool === 'bash') {
    const inputObj =
      event.input && typeof event.input === 'object' && !Array.isArray(event.input)
        ? (event.input as Record<string, unknown>)
        : {};
    const command = typeof inputObj.command === 'string' ? inputObj.command : '';
    const detected = detectOrcaBrowserCommand(command);
    if (detected.matched) {
      return {
        deny: `${REFUSED_ORCA_BROWSER_ANTIFAN_FIRST}: AntiFan Web Hub đang hoạt động và là trình duyệt mặc định trong Orca, không gọi trực tiếp browser nhúng 'orca ${detected.subcommand}'. Hãy dùng công cụ AntiFan MCP (anti.browser.* / theme.*); chỉ dùng biến môi trường ANTIFAN_ALLOW_ORCA_BROWSER=1 khi thực sự cần dự phòng.`,
      };
    }
  }

  return undefined;
}

export function isAntiFanMcpTool(tool: unknown): boolean {
  if (typeof tool !== 'string') return false;
  const normalized = tool.trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized.startsWith('mcp__antifan') ||
    normalized.startsWith('anti.') ||
    normalized.startsWith('anti_') ||
    normalized.startsWith('theme.') ||
    normalized.startsWith('theme_') ||
    normalized.startsWith('antifan.') ||
    normalized.startsWith('antifan_') ||
    normalized.startsWith('browser.')
  );
}

export function extractOutputText(output: unknown, depth = 0): string {
  if (depth > 4 || output == null) return '';
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    return output
      .map((item) => extractOutputText(item, depth + 1))
      .filter((part) => part.length > 0)
      .join('\n');
  }
  if (typeof output === 'object') {
    const rec = output as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ['error', 'code', 'message', 'stdout', 'stderr', 'output', 'text', 'content', 'detail']) {
      const val = extractOutputText(rec[key], depth + 1);
      if (val.length > 0) parts.push(val);
    }
    if (parts.length > 0) return parts.join('\n');
    try {
      return JSON.stringify(output);
    } catch {
      return '';
    }
  }
  return String(output);
}

function inspectErrorFlag(
  output: unknown,
  eventIsError: unknown,
  eventError: unknown,
): 'error' | 'explicit_ok' | 'unknown' {
  if (eventIsError === true) return 'error';
  if (eventError !== undefined && eventError !== null && eventError !== false && eventError !== '') {
    return 'error';
  }
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const rec = output as Record<string, unknown>;
    if (rec.isError === true || rec.ok === false || rec.success === false) {
      return 'error';
    }
    if (rec.error !== undefined && rec.error !== null && rec.error !== false && rec.error !== '') {
      return 'error';
    }
    if (rec.isError === false || rec.ok === true || rec.success === true) {
      return 'explicit_ok';
    }
  }
  return 'unknown';
}

export function detectAntiFanFallbackUnlock(event: {
  agent: string;
  tool: string;
  output?: unknown;
  isError?: unknown;
  error?: unknown;
}): FallbackErrorCode | null {
  if (!isClaudeCodeAgent(event.agent)) return null;
  if (!isAntiFanMcpTool(event.tool)) return null;

  const flag = inspectErrorFlag(event.output, event.isError, event.error);
  if (flag === 'explicit_ok') return null;

  const text = extractOutputText(event.output);
  if (!text) return null;

  if (flag === 'error') {
    const match = FALLBACK_ERROR_RE.exec(text);
    return match ? (match[1] as FallbackErrorCode) : null;
  }

  if (event.output && typeof event.output === 'object' && !Array.isArray(event.output)) {
    const rec = event.output as Record<string, unknown>;
    if (typeof rec.code === 'string') {
      const codeMatch = FALLBACK_ERROR_RE.exec(rec.code);
      if (codeMatch?.[1] && rec.code.trim() === codeMatch[1]) {
        return codeMatch[1] as FallbackErrorCode;
      }
    }
  }

  const structured = STRUCTURED_ERROR_CODE_RE.exec(text);
  if (structured?.[1]) return structured[1] as FallbackErrorCode;

  const leading = LEADING_ERROR_LINE_RE.exec(text);
  const code = leading?.[1] ?? leading?.[2];
  return code ? (code as FallbackErrorCode) : null;
}
