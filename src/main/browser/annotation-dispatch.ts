/**
 * Annotation → terminal prompt dispatch.
 *
 * Queue/draft delivery was removed: every annotation prompt is written to the
 * terminal immediately, and the picked payload carries no delivery mode. The
 * terminal surface is expressed as a structural port so
 * the dispatch invariant is unit-testable without pulling node-pty/Electron
 * runtime into the test process.
 *
 * Dispatch is write-only and never resolves: the caller hands a session id it
 * already resolved inside the picking window's scope. There is deliberately no
 * `getActiveSessionId`/`write` arm — the process-global active session belongs
 * to whichever window switched last, and consulting it here is how an
 * annotation picked in one project window used to land in another's terminal.
 */
import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AntiFanPickedElement, CapsuleBrief } from '../../shared/contracts';

export const DEFAULT_ORCA_CLI_PATH = 'C:\\Users\\Admin\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe';
export const DEFAULT_ORCA_SUBJECT = 'AntiFan Element Picker';
export const NO_DISPATCH_TARGET_ERROR = 'Không có terminal AntiFan đang chạy và dự án chưa cấu hình đích Orca. Hãy cấu hình đích Orca cho dự án hoặc dùng Copy Prompt.';

export interface OrcaProcessRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string;
  errorMessage?: string;
}

export type OrcaProcessRunner = (command: string, args: readonly string[]) => Promise<OrcaProcessRunResult>;

export interface OrcaAnnotationContext {
  url?: string;
  selector?: string;
  workspacePath?: string;
  markdownPath?: string;
  targetImagePath?: string;
  viewportImagePath?: string;
  capsuleBrief?: CapsuleBrief;
}

export interface OrcaSendOptions {
  target: string;
  body: string;
  subject?: string;
  env?: NodeJS.ProcessEnv;
  fileExists?: (filePath: string) => boolean;
  runner?: OrcaProcessRunner;
  tempDir?: string;
}

export interface OrcaSendResult {
  ok: boolean;
  channel: 'orca';
  target: string;
  code?: 'CLI_NOT_FOUND' | 'CLI_ERROR' | 'SPAWN_ERROR' | 'INVALID_RECEIPT' | 'NO_TARGET';
  error?: string;
  receipt?: Record<string, unknown>;
}

export type AnnotationDispatchResult =
  | { ok: true; channel: 'terminal'; target: string }
  | OrcaSendResult
  | { ok: false; channel: 'none'; code: 'EMPTY_PROMPT' | 'NO_TARGET'; error: string };

export interface DispatchAnnotationInput {
  tm: TerminalDispatchPort;
  resolvedSessionId: string | undefined;
  orcaTarget?: string;
  fullPrompt: string;
  orcaBody?: string;
  subject?: string;
  env?: NodeJS.ProcessEnv;
  fileExists?: (filePath: string) => boolean;
  runner?: OrcaProcessRunner;
  tempDir?: string;
}

export function resolveOrcaCliCommand(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (filePath: string) => boolean = fs.existsSync,
): string | null {
  const fromEnv = typeof env.ORCA_CLI_COMMAND === 'string' ? env.ORCA_CLI_COMMAND.trim() : '';
  if (fromEnv) return fromEnv;
  if (fileExists(DEFAULT_ORCA_CLI_PATH)) return DEFAULT_ORCA_CLI_PATH;
  return null;
}

export function buildOrcaSendArgs(params: { target: string; subject: string; bodyFilePath: string }): string[] {
  return ['orchestration', 'send', '--to', params.target, '--subject', params.subject, '--body-file', params.bodyFilePath, '--json'];
}

export function buildOrcaAnnotationBody(fullPrompt: string, context?: OrcaAnnotationContext): string {
  const base = (fullPrompt || '').trim();
  if (!context) return base;
  const meta: string[] = [];
  if (context.url?.trim()) meta.push(`URL: ${context.url.trim()}`);
  if (context.selector?.trim()) meta.push(`Selector: ${context.selector.trim()}`);
  if (context.workspacePath?.trim()) meta.push(`Workspace: ${context.workspacePath.trim()}`);
  if (context.markdownPath?.trim()) meta.push(`Annotation: ${context.markdownPath.trim()}`);
  if (context.targetImagePath?.trim()) meta.push(`Target Image: ${context.targetImagePath.trim()}`);
  if (context.viewportImagePath?.trim()) meta.push(`Viewport Image: ${context.viewportImagePath.trim()}`);
  if (context.capsuleBrief) {
    const brief = context.capsuleBrief;
    const briefParts: string[] = [];
    if (brief.siteName?.trim()) briefParts.push(`site=${brief.siteName.trim()}`);
    if (brief.storefrontUrl?.trim()) briefParts.push(`storefront=${brief.storefrontUrl.trim()}`);
    if (brief.themeId?.trim()) briefParts.push(`themeId=${brief.themeId.trim()}`);
    if (Array.isArray(brief.rules) && brief.rules.length > 0) {
      const rules = brief.rules.map((r) => r.trim()).filter(Boolean);
      if (rules.length > 0) briefParts.push(`rules=${rules.join('; ')}`);
    }
    if (briefParts.length > 0) meta.push(`Capsule Brief: ${briefParts.join(' | ')}`);
  }
  if (meta.length === 0) return base;
  return base ? `${base}\n\n---\n${meta.join('\n')}` : meta.join('\n');
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

export function parseOrcaSendReceipt(stdout: string, stderr: string): Record<string, unknown> | null {
  const directStdout = tryParseJsonObject(stdout);
  if (directStdout) return directStdout;
  const directStderr = tryParseJsonObject(stderr);
  if (directStderr) return directStderr;
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim() || '';
    if (!line.startsWith('{')) continue;
    const parsed = tryParseJsonObject(line);
    if (parsed) return parsed;
  }
  return null;
}

export function extractOrcaCliError(receipt: Record<string, unknown>, fallback: string): string {
  if (typeof receipt.error === 'string' && receipt.error.trim()) {
    return receipt.error.trim();
  }
  if (receipt.error && typeof receipt.error === 'object' && !Array.isArray(receipt.error)) {
    const errObj = receipt.error as Record<string, unknown>;
    if (typeof errObj.message === 'string' && errObj.message.trim()) {
      return errObj.message.trim();
    }
  }
  if (typeof receipt.message === 'string' && receipt.message.trim()) {
    return receipt.message.trim();
  }
  if (typeof receipt.detail === 'string' && receipt.detail.trim()) {
    return receipt.detail.trim();
  }
  if (typeof receipt.reason === 'string' && receipt.reason.trim()) {
    return receipt.reason.trim();
  }
  return fallback.trim() || 'Orca CLI trả về ok:false';
}

export function defaultOrcaProcessRunner(command: string, args: readonly string[]): Promise<OrcaProcessRunResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const errorObj = err as (NodeJS.ErrnoException & { code?: string | number }) | null;
        const rawCode = errorObj?.code;
        const exitCode = typeof rawCode === 'number' ? rawCode : (err ? null : 0);
        const errorCode = typeof rawCode === 'string' ? rawCode : undefined;
        resolve({
          exitCode,
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          ...(errorCode ? { errorCode } : {}),
          ...(err?.message ? { errorMessage: err.message } : {}),
        });
      },
    );
  });
}

export async function sendAnnotationToOrca(options: OrcaSendOptions): Promise<OrcaSendResult> {
  const target = (options.target || '').trim();
  if (!target) {
    return { ok: false, channel: 'orca', target: '', code: 'NO_TARGET', error: NO_DISPATCH_TARGET_ERROR };
  }
  const cliCommand = resolveOrcaCliCommand(options.env, options.fileExists);
  if (!cliCommand) {
    return {
      ok: false,
      channel: 'orca',
      target,
      code: 'CLI_NOT_FOUND',
      error: `Không tìm thấy Orca CLI (ORCA_CLI_COMMAND chưa đặt và không tồn tại ${DEFAULT_ORCA_CLI_PATH}). Hãy cấu hình ORCA_CLI_COMMAND hoặc dùng Copy Prompt.`,
    };
  }
  const bodyDir = options.tempDir || os.tmpdir();
  fs.mkdirSync(bodyDir, { recursive: true });
  const bodyFilePath = path.join(
    bodyDir,
    `antifan-orca-mail-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.md`,
  );
  fs.writeFileSync(bodyFilePath, options.body, 'utf8');
  const subject = (options.subject || DEFAULT_ORCA_SUBJECT).replace(/[\r\n]+/g, ' ').trim() || DEFAULT_ORCA_SUBJECT;
  const runner = options.runner || defaultOrcaProcessRunner;
  try {
    const res = await runner(cliCommand, buildOrcaSendArgs({ target, subject, bodyFilePath }));
    if (res.errorCode === 'ENOENT') {
      return {
        ok: false,
        channel: 'orca',
        target,
        code: 'CLI_NOT_FOUND',
        error: `Không tìm thấy Orca CLI tại ${cliCommand}. Hãy kiểm tra ORCA_CLI_COMMAND hoặc dùng Copy Prompt.`,
      };
    }
    const receipt = parseOrcaSendReceipt(res.stdout, res.stderr);
    if (receipt) {
      if (receipt.ok === true) {
        return { ok: true, channel: 'orca', target, receipt };
      }
      if (receipt.ok === false) {
        return {
          ok: false,
          channel: 'orca',
          target,
          code: 'CLI_ERROR',
          error: extractOrcaCliError(receipt, res.stderr.trim() || res.stdout.trim()),
          receipt,
        };
      }
    }
    if (res.errorCode || res.errorMessage) {
      return {
        ok: false,
        channel: 'orca',
        target,
        code: 'SPAWN_ERROR',
        error: res.stderr.trim() || res.errorMessage || res.errorCode || 'Lỗi thực thi Orca CLI',
      };
    }
    if (res.exitCode !== 0) {
      return {
        ok: false,
        channel: 'orca',
        target,
        code: 'CLI_ERROR',
        error: res.stderr.trim() || res.stdout.trim() || `Orca CLI thoát với mã ${res.exitCode}`,
      };
    }
    return {
      ok: false,
      channel: 'orca',
      target,
      code: 'INVALID_RECEIPT',
      error: 'Orca CLI không trả về receipt JSON hợp lệ',
    };
  } finally {
    try {
      fs.unlinkSync(bodyFilePath);
    } catch {}
  }
}

export async function dispatchAnnotation(input: DispatchAnnotationInput): Promise<AnnotationDispatchResult> {
  const sanitized = sanitizeTerminalPrompt(input.fullPrompt);
  if (!sanitized) {
    return { ok: false, channel: 'none', code: 'EMPTY_PROMPT', error: 'Nội dung annotation trống.' };
  }
  if (input.resolvedSessionId && input.resolvedSessionId !== 'auto') {
    input.tm.writeTo(input.resolvedSessionId, sanitized + '\r');
    return { ok: true, channel: 'terminal', target: input.resolvedSessionId };
  }
  const orcaTarget = typeof input.orcaTarget === 'string' ? input.orcaTarget.trim() : '';
  if (orcaTarget) {
    return sendAnnotationToOrca({
      target: orcaTarget,
      body: (input.orcaBody ?? input.fullPrompt).trim(),
      subject: input.subject,
      env: input.env,
      fileExists: input.fileExists,
      runner: input.runner,
      tempDir: input.tempDir,
    });
  }
  return { ok: false, channel: 'none', code: 'NO_TARGET', error: NO_DISPATCH_TARGET_ERROR };
}

export interface TerminalDispatchPort {
  writeTo(id: string, input: string): void;
}

export function sanitizeTerminalPrompt(prompt: string): string {
  return (prompt || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
export function dispatchAnnotationToTerminal(tm: TerminalDispatchPort, resolvedSessionId: string | undefined, fullPrompt: string): void {
  const sanitized = sanitizeTerminalPrompt(fullPrompt);
  if (!sanitized) return;
  // A missing or 'auto' id means resolution upstream found no in-scope target:
  // the pick is skipped rather than written to a session nobody resolved.
  if (!resolvedSessionId || resolvedSessionId === 'auto') return;
  tm.writeTo(resolvedSessionId, sanitized + '\r');
}

/**
 * Raw element data reported by the storefront picker. The native host enriches
 * it afterwards with screenshot/markdown/timestamp fields, so those are
 * excluded from the input domain.
 */
export type PickedElementInput = Omit<
  AntiFanPickedElement,
  'screenshotBase64' | 'markdownPath' | 'markdownContent' | 'targetImagePath' | 'viewportImagePath' | 'userComment' | 'timestamp'
>;

/**
 * Remove a legacy `deliveryMode` field from a raw pick payload before it is
 * re-emitted, so the field can never surface on `element-picked`/toolbar
 * payloads even when an older picker build or a storefront page still sets it.
 * The destructuring copy preserves every other key.
 */
export function stripDeliveryMode(payload: PickedElementInput): PickedElementInput {
  if (!('deliveryMode' in payload)) {
    return payload;
  }
  const { deliveryMode: _legacyDeliveryMode, ...rest } = payload;
  void _legacyDeliveryMode;
  return rest;
}