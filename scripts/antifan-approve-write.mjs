#!/usr/bin/env node
/**
 * Owner CLI for issuing, listing, and revoking production write approvals.
 *
 * Works standalone (no running AntiFan Desktop required) and writes tokens to
 * `<dataRoot>/runtime/write-approvals/<approvalId>.json` via `scripts/lib/write-approval-core.cjs`.
 *
 * Usage:
 *   node scripts/antifan-approve-write.mjs issue --project <id> --shop <id> [options]
 *   node scripts/antifan-approve-write.mjs list [--project <id>] [--shop <id>] [--all]
 *   node scripts/antifan-approve-write.mjs revoke <approvalId> [--reason <text>]
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  DEFAULT_MAX_USES,
  DEFAULT_TTL_MINUTES,
  MAX_TTL_MINUTES,
  MAX_USES_LIMIT,
  approvalsDirOf,
  approvalFilePathOf,
  issueWriteApproval,
  listWriteApprovals,
  resolveDataRoot,
  revokeWriteApproval,
} = require('./lib/write-approval-core.cjs');

const VALUE_FLAGS = new Set([
  'project',
  'shop',
  'capability',
  'host',
  'path-prefix',
  'theme',
  'sheet',
  'actor',
  'environment',
  'env',
  'reason',
  'minutes',
  'uses',
  'issued-by',
  'data-root',
  'id',
]);

const BOOLEAN_FLAGS = new Set([
  'json',
  'all',
  'expired',
  'used',
  'revoked',
  'help',
]);

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

function usageText() {
  return [
    'AntiFan Production Write Approval CLI',
    '',
    'Commands:',
    '  issue   --project <id> --shop <id> [--capability <name>] [--host <h>]',
    '          [--path-prefix <p>] [--theme <id>] [--sheet <id>] [--actor <id>]',
    `          [--environment <env>] [--reason <text>] [--minutes ${DEFAULT_TTL_MINUTES}]`,
    `          [--uses ${DEFAULT_MAX_USES}] [--issued-by cli|ui] [--data-root <dir>] [--json]`,
    '  list    [--project <id>] [--shop <id>] [--all] [--expired] [--used] [--revoked]',
    '          [--data-root <dir>] [--json]',
    '  revoke  <approvalId> [--reason <text>] [--data-root <dir>] [--json]',
    '  help',
    '',
    'Notes:',
    `  - TTL range: 1..${MAX_TTL_MINUTES} minutes (default ${DEFAULT_TTL_MINUTES}).`,
    `  - Uses range: 1..${MAX_USES_LIMIT} (default ${DEFAULT_MAX_USES}, atomic one-use rename).`,
    '  - Data root defaults to ANTIFAN_DATA_ROOT or E:\\Work\\.antifan-data.',
  ].join('\n');
}

function parseArgv(argv) {
  const positionals = [];
  const multiFlags = new Map();
  const singleFlags = new Map();
  const boolFlags = new Set();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h') {
      boolFlags.add('help');
      continue;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    const eqIdx = token.indexOf('=');
    const rawName = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    if (BOOLEAN_FLAGS.has(rawName)) {
      if (inlineVal !== undefined) {
        if (inlineVal === 'true' || inlineVal === '1') boolFlags.add(rawName);
        else if (inlineVal === 'false' || inlineVal === '0') boolFlags.delete(rawName);
        else throw new UsageError(`Boolean flag --${rawName} does not accept '${inlineVal}'`);
      } else {
        boolFlags.add(rawName);
      }
      continue;
    }

    if (!VALUE_FLAGS.has(rawName)) {
      throw new UsageError(`Unknown flag: --${rawName}`);
    }

    let val = inlineVal;
    if (val === undefined) {
      if (i + 1 >= argv.length) {
        throw new UsageError(`Missing value for --${rawName}`);
      }
      val = argv[i + 1];
      i += 1;
    }

    if (rawName === 'capability') {
      const existing = multiFlags.get('capability') ?? [];
      existing.push(val);
      multiFlags.set('capability', existing);
    } else {
      singleFlags.set(rawName, val);
    }
  }

  return { positionals, singleFlags, multiFlags, boolFlags };
}

function formatScope(record) {
  const parts = [`project=${record.projectId}`, `shop=${record.shopId}`];
  parts.push(`actor=${record.actorId ?? '*'}`);
  parts.push(`capability=${record.capabilities.length > 0 ? record.capabilities.join(',') : '*'}`);
  if (record.environment) parts.push(`env=${record.environment}`);
  if (record.targetHost) parts.push(`host=${record.targetHost}`);
  if (record.targetPathPrefix) parts.push(`path=${record.targetPathPrefix}`);
  if (record.themeId) parts.push(`theme=${record.themeId}`);
  if (record.sheetId) parts.push(`sheet=${record.sheetId}`);
  return parts.join(' ');
}

function cmdIssue(parsed, out) {
  const projectId = parsed.singleFlags.get('project');
  const shopId = parsed.singleFlags.get('shop');
  if (!projectId) throw new UsageError('Missing required --project <id>');
  if (!shopId) throw new UsageError('Missing required --shop <id>');

  const dataRootOpt = parsed.singleFlags.get('data-root');
  const storeOpts = dataRootOpt ? { dataRoot: dataRootOpt } : {};
  const minutesRaw = parsed.singleFlags.get('minutes');
  const usesRaw = parsed.singleFlags.get('uses');

  const input = {
    projectId,
    shopId,
    environment: parsed.singleFlags.get('environment') ?? parsed.singleFlags.get('env'),
    actorId: parsed.singleFlags.get('actor'),
    capabilities: parsed.multiFlags.get('capability') ?? [],
    targetHost: parsed.singleFlags.get('host'),
    targetPathPrefix: parsed.singleFlags.get('path-prefix'),
    themeId: parsed.singleFlags.get('theme'),
    sheetId: parsed.singleFlags.get('sheet'),
    reason: parsed.singleFlags.get('reason'),
    issuedBy: parsed.singleFlags.get('issued-by') ?? 'cli',
  };

  if (minutesRaw !== undefined) {
    const parsedMinutes = Number(minutesRaw);
    if (!Number.isFinite(parsedMinutes) || parsedMinutes <= 0 || parsedMinutes > MAX_TTL_MINUTES) {
      throw new UsageError(`--minutes must be a number in (0, ${MAX_TTL_MINUTES}]`);
    }
    input.minutes = parsedMinutes;
  }

  if (usesRaw !== undefined) {
    const parsedUses = Number(usesRaw);
    if (!Number.isInteger(parsedUses) || parsedUses < 1 || parsedUses > MAX_USES_LIMIT) {
      throw new UsageError(`--uses must be an integer in [1, ${MAX_USES_LIMIT}]`);
    }
    input.maxUses = parsedUses;
  }

  const record = issueWriteApproval(input, storeOpts);
  const filePath = approvalFilePathOf(storeOpts, record.approvalId);
  const dataRoot = resolveDataRoot(storeOpts);
  const ttlMinutes = Math.round((record.expiresAt - record.issuedAt) / 60_000);

  if (parsed.boolFlags.has('json')) {
    out.write(`${JSON.stringify({ ok: true, dataRoot, filePath, ...record }, null, 2)}\n`);
    return 0;
  }

  out.write([
    `Issued approvalId: ${record.approvalId}`,
    `Expires:           ${new Date(record.expiresAt).toISOString()} (${ttlMinutes}m)`,
    `Issued at:         ${new Date(record.issuedAt).toISOString()}`,
    `Max uses:          ${record.maxUses}`,
    `Scope:             ${formatScope(record)}`,
    ...(record.reason ? [`Reason:            ${record.reason}`] : []),
    `File:              ${filePath}`,
  ].join('\n') + '\n');
  return 0;
}

function cmdList(parsed, out) {
  const dataRootOpt = parsed.singleFlags.get('data-root');
  const storeOpts = dataRootOpt ? { dataRoot: dataRootOpt } : {};
  const items = listWriteApprovals({
    ...storeOpts,
    projectId: parsed.singleFlags.get('project'),
    shopId: parsed.singleFlags.get('shop'),
    includeAll: parsed.boolFlags.has('all'),
    includeExpired: parsed.boolFlags.has('expired'),
    includeUsed: parsed.boolFlags.has('used'),
    includeRevoked: parsed.boolFlags.has('revoked'),
  });
  const dir = approvalsDirOf(storeOpts);

  if (parsed.boolFlags.has('json')) {
    out.write(`${JSON.stringify({ ok: true, dir, count: items.length, items }, null, 2)}\n`);
    return 0;
  }

  if (items.length === 0) {
    out.write(`No write approvals found in ${dir}\n`);
    return 0;
  }

  const lines = [`Write approvals in ${dir} (${items.length}):`];
  for (const item of items) {
    const expIso = new Date(item.expiresAt).toISOString();
    const remMin = Math.ceil(item.remainingMs / 60_000);
    const usesPart = `${item.usedCount}/${item.maxUses} used`;
    const expiryPart = item.status === 'active' ? `expires ${expIso} (~${remMin}m left)` : `expiredAt ${expIso}`;
    lines.push(`- ${item.approvalId} [${item.status}] (${usesPart}, ${expiryPart}) ${formatScope(item)}`);
  }
  out.write(`${lines.join('\n')}\n`);
  return 0;
}

function cmdRevoke(parsed, out, errOut) {
  const approvalId = parsed.positionals[1] ?? parsed.singleFlags.get('id');
  if (!approvalId) {
    throw new UsageError('Missing <approvalId>. Usage: revoke <approvalId> [--reason <text>]');
  }
  const dataRootOpt = parsed.singleFlags.get('data-root');
  const res = revokeWriteApproval(approvalId, {
    ...(dataRootOpt ? { dataRoot: dataRootOpt } : {}),
    reason: parsed.singleFlags.get('reason'),
  });

  if (parsed.boolFlags.has('json')) {
    out.write(`${JSON.stringify({ ok: res.revoked, ...res }, null, 2)}\n`);
    return res.revoked ? 0 : 1;
  }

  if (res.revoked) {
    out.write(`Revoked ${res.approvalId} -> ${res.revokedPath}\n`);
    return 0;
  }
  errOut.write(`Cannot revoke ${res.approvalId}: ${res.status}\n`);
  return 1;
}

export function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const out = io.stdout ?? process.stdout;
  const errOut = io.stderr ?? process.stderr;
  let parsed;
  try {
    parsed = parseArgv(argv);
  } catch (err) {
    errOut.write(`Error: ${err.message}\n\n${usageText()}\n`);
    return 2;
  }

  const cmd = parsed.positionals[0];
  if (!cmd || cmd === 'help' || parsed.boolFlags.has('help')) {
    out.write(`${usageText()}\n`);
    return 0;
  }

  try {
    if (cmd === 'issue') return cmdIssue(parsed, out);
    if (cmd === 'list') return cmdList(parsed, out);
    if (cmd === 'revoke') return cmdRevoke(parsed, out, errOut);
    throw new UsageError(`Unknown command: ${cmd}`);
  } catch (err) {
    if (parsed.boolFlags.has('json')) {
      out.write(`${JSON.stringify({ ok: false, error: err.message }, null, 2)}\n`);
    } else {
      errOut.write(`Error: ${err.message}\n`);
      if (err instanceof UsageError) {
        errOut.write(`\n${usageText()}\n`);
      }
    }
    return err instanceof UsageError ? 2 : 1;
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  process.exitCode = runCli();
}
