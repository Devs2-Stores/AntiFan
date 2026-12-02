/**
 * Local Automation Runner — CLI command parser & handlers.
 * Subcommands: list, show, create, edit, remove, enable, disable, run, runs.
 */

import { importSchtasks } from './import-schtasks';
import { runAutomation } from './runner';
import { getNextRunTime, getNextRunTimes, parseSchedule } from './schedule';
import { AutomationStore } from './store';
import {
  DEFAULT_AUTOMATION_TIMEOUT_SEC,
  DEFAULT_PRECHECK_TIMEOUT_SEC,
  type AutomationRunStatus,
} from './types';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

const VALID_STATUSES: ReadonlySet<AutomationRunStatus> = new Set([
  'ok',
  'failed',
  'skipped_precheck',
  'timeout',
  'missed',
  'queued',
]);

const BOOL_FLAGS = new Set([
  'help',
  'h',
  'json',
  'enabled',
  'disabled',
  'enable',
  'disable',
  'clear-cwd',
  'clear-precheck',
  'clear-precheck-timeout',
  'with-precheck',
  'skip-precheck',
  'scheduled',
  'dry-run',
]);

const VALUE_FLAGS = new Set([
  'data-root',
  'id',
  'name',
  'schedule',
  'command',
  'cwd',
  'precheck',
  'precheck-timeout',
  'timeout',
  'next',
  'limit',
  'status',
  'filter',
]);

const KNOWN_FLAGS = new Set([...BOOL_FLAGS, ...VALUE_FLAGS]);
interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

class UsageError extends Error {}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;
    if (token === '--') {
      for (let j = i + 1; j < argv.length; j += 1) {
        positionals.push(argv[j] as string);
      }
      break;
    }

    if (token === '-h') {
      flags.set('help', true);
      continue;
    }

    if (token.startsWith('--') && token.length > 2) {
      const body = token.slice(2);
      const eqIdx = body.indexOf('=');
      if (eqIdx !== -1) {
        const key = body.slice(0, eqIdx);
        const val = body.slice(eqIdx + 1);
        if (!KNOWN_FLAGS.has(key)) {
          throw new UsageError(`Unknown option --${key}`);
        }
        flags.set(key, val);
        continue;
      }

      if (!KNOWN_FLAGS.has(body)) {
        throw new UsageError(`Unknown option --${body}`);
      }

      if (BOOL_FLAGS.has(body)) {
        flags.set(body, true);
        continue;
      }

      const next = argv[i + 1];
      if (next === undefined) {
        throw new UsageError(`Option --${body} requires a value`);
      }
      flags.set(body, next);
      i += 1;
      continue;
    }

    positionals.push(token);
  }

  return { positionals, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const val = flags.get(key);
  if (val === undefined || val === false) return undefined;
  if (val === true) throw new UsageError(`Option --${key} requires a value`);
  return val;
}

function getBoolFlag(flags: Map<string, string | boolean>, key: string): boolean {
  const val = flags.get(key);
  if (val === true) return true;
  if (typeof val === 'string') return val.toLowerCase() === 'true' || val === '1';
  return false;
}

function getNumberFlag(flags: Map<string, string | boolean>, key: string): number | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new UsageError(`Option --${key} must be a valid number, got "${raw}"`);
  }
  return num;
}

function formatLocalDate(date: Date | null): string {
  if (!date) return 'never';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatHelpText(): string {
  return [
    'AntiFan Local Automation Runner CLI',
    '',
    'Usage:',
    '  node scripts/antifan-automation.cjs <command> [options]',
    '',
    'Commands:',
    '  list     [--enabled | --disabled] [--json]',
    '  show     <id> [--next <N>] [--json]',
    '  create   --name <name> --schedule <expr> --command <cmd>',
    '           [--id <id>] [--cwd <dir>] [--precheck <cmd>]',
    `           [--precheck-timeout <sec=${DEFAULT_PRECHECK_TIMEOUT_SEC}>] [--timeout <sec=${DEFAULT_AUTOMATION_TIMEOUT_SEC}>]`,
    '           [--disabled] [--json]',
    '  edit     <id> [--name <name>] [--schedule <expr>] [--command <cmd>]',
    '           [--cwd <dir> | --clear-cwd] [--precheck <cmd> | --clear-precheck]',
    '           [--precheck-timeout <sec> | --clear-precheck-timeout]',
    '           [--timeout <sec>] [--enable | --disable] [--json]',
    '  remove   <id> [--json]   (aliases: rm, delete)',
    '  enable   <id> [--json]',
    '  disable  <id> [--json]',
    '  run      <id> [--with-precheck | --skip-precheck] [--scheduled] [--json]',
    '           (manual run-now skips precheck by default; pass --with-precheck to enforce it)',
    '  runs     [id] [--limit <N=20>] [--status <ok|failed|skipped_precheck|timeout|missed>] [--json]',
    '  import-schtasks [--dry-run] [--filter <substring>] [--json]',
    '           (reads Windows Scheduled Tasks read-only and imports convertible tasks with enabled:false)',
    '',
    'Global options:',
    '  --data-root <dir>   Override AntiFan data root (defaults to ANTIFAN_DATA_ROOT / default data root)',
    '  --json              Emit machine-readable JSON output',
    '  -h, --help          Show this help message',
    '',
    'Schedule formats:',
    '  5-field cron: "*/5 * * * *", "30 5 * * *", "0 9 * * 1-5"',
    '  Shorthands:   hourly, hourly:15, daily, daily@05:30, weekdays, weekdays@08:30, weekly, weekly@mon:09:00',
    '',
    'Exit codes:',
    '  0 = ok / skipped_precheck, 1 = error / failed run, 2 = usage error, 3 = command timeout',
    '',
  ].join('\n');
}

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const command = parsed.positionals[0];
  const asJson = getBoolFlag(parsed.flags, 'json');

  if (!command || command === 'help' || getBoolFlag(parsed.flags, 'help')) {
    io.stdout(formatHelpText());
    return 0;
  }

  const dataRoot = getStringFlag(parsed.flags, 'data-root');
  const store = new AutomationStore(dataRoot);

  const emit = (payload: unknown, textLines: string[]): void => {
    if (asJson) {
      io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      io.stdout(`${textLines.join('\n')}\n`);
    }
  };

  try {
    switch (command) {
      case 'list': {
        const onlyEnabled = getBoolFlag(parsed.flags, 'enabled');
        const onlyDisabled = getBoolFlag(parsed.flags, 'disabled');
        if (onlyEnabled && onlyDisabled) {
          throw new UsageError('Cannot pass both --enabled and --disabled');
        }

        const now = new Date();
        const latestRuns = store.getLatestRunsByAutomation();
        const items = store
          .list()
          .filter((a) => (onlyEnabled ? a.enabled : onlyDisabled ? !a.enabled : true))
          .map((a) => {
            let nextRun: Date | null = null;
            if (a.enabled) {
              try {
                nextRun = getNextRunTime(a.schedule, now);
              } catch {
                nextRun = null;
              }
            }
            const lastRun = latestRuns.get(a.id) ?? null;
            return {
              ...a,
              nextRunAt: nextRun ? nextRun.toISOString() : null,
              lastRunAt: lastRun ? lastRun.startedAt : null,
              lastStatus: lastRun ? lastRun.status : null,
            };
          });

        const lines =
          items.length === 0
            ? ['No automations configured.']
            : [
                `${'ID'.padEnd(24)} ${'STATE'.padEnd(9)} ${'SCHEDULE'.padEnd(18)} ${'NEXT RUN'.padEnd(18)} ${'LAST'.padEnd(17)} NAME`,
                ...items.map((item) => {
                  const state = item.enabled ? 'enabled' : 'disabled';
                  const nextStr = item.enabled ? formatLocalDate(item.nextRunAt ? new Date(item.nextRunAt) : null) : 'disabled';
                  const lastStr = item.lastStatus ?? '-';
                  return `${item.id.padEnd(24)} ${state.padEnd(9)} ${item.schedule.padEnd(18)} ${nextStr.padEnd(18)} ${lastStr.padEnd(17)} ${item.name}`;
                }),
              ];
        emit(items, lines);
        return 0;
      }

      case 'show': {
        const id = parsed.positionals[1];
        if (!id) throw new UsageError('Usage: show <id> [--next <N>] [--json]');
        const def = store.get(id);
        if (!def) {
          io.stderr(`Automation "${id}" not found\n`);
          return 1;
        }
        const nextCount = getNumberFlag(parsed.flags, 'next') ?? 1;
        if (!Number.isInteger(nextCount) || nextCount < 0 || nextCount > 50) {
          throw new UsageError('--next must be an integer between 0 and 50');
        }
        const parsedSchedule = parseSchedule(def.schedule);
        const nextRuns = def.enabled && nextCount > 0 ? getNextRunTimes(parsedSchedule, nextCount, new Date()) : [];
        const recentRuns = store.listRuns({ automationId: def.id, limit: 5 });

        const payload = {
          ...def,
          canonicalCron: parsedSchedule.cron,
          nextRuns: nextRuns.map((d) => d.toISOString()),
          recentRuns,
        };
        const lines = [
          `id:               ${def.id}`,
          `name:             ${def.name}`,
          `enabled:          ${def.enabled}`,
          `schedule:         ${def.schedule} (cron: ${parsedSchedule.cron})`,
          `command:          ${def.command}`,
          `cwd:              ${def.cwd ?? '(default)'}`,
          `precheck:         ${def.precheck ?? '(none)'}`,
          `precheckTimeout:  ${def.precheckTimeout ?? DEFAULT_PRECHECK_TIMEOUT_SEC}s`,
          `timeout:          ${def.timeout}s`,
          `nextRuns:         ${nextRuns.length > 0 ? nextRuns.map(formatLocalDate).join(', ') : def.enabled ? 'none' : 'disabled'}`,
          `recentRuns:       ${recentRuns.length === 0 ? 'none' : recentRuns.map((r) => `${r.startedAt} [${r.status}] (${r.durationMs}ms)`).join(' | ')}`,
        ];
        emit(payload, lines);
        return 0;
      }

      case 'create': {
        const name = getStringFlag(parsed.flags, 'name');
        const schedule = getStringFlag(parsed.flags, 'schedule');
        const commandStr = getStringFlag(parsed.flags, 'command');
        if (!name || !schedule || !commandStr) {
          throw new UsageError('create requires --name, --schedule, and --command');
        }

        const created = store.create({
          id: getStringFlag(parsed.flags, 'id'),
          name,
          schedule,
          command: commandStr,
          cwd: getStringFlag(parsed.flags, 'cwd'),
          precheck: getStringFlag(parsed.flags, 'precheck'),
          precheckTimeout: getNumberFlag(parsed.flags, 'precheck-timeout'),
          timeout: getNumberFlag(parsed.flags, 'timeout'),
          enabled: !getBoolFlag(parsed.flags, 'disabled'),
        });

        const nextRun = created.enabled ? getNextRunTime(created.schedule) : null;
        emit(
          { ...created, nextRunAt: nextRun ? nextRun.toISOString() : null },
          [
            `Created automation "${created.id}" (${created.name})`,
            `  schedule: ${created.schedule}  next: ${created.enabled ? formatLocalDate(nextRun) : 'disabled'}`,
          ],
        );
        return 0;
      }

      case 'edit': {
        const id = parsed.positionals[1];
        if (!id) throw new UsageError('Usage: edit <id> [options]');

        const enableFlag = getBoolFlag(parsed.flags, 'enable');
        const disableFlag = getBoolFlag(parsed.flags, 'disable');
        if (enableFlag && disableFlag) {
          throw new UsageError('Cannot pass both --enable and --disable');
        }

        const clearCwd = getBoolFlag(parsed.flags, 'clear-cwd');
        const clearPrecheck = getBoolFlag(parsed.flags, 'clear-precheck');
        const clearPrecheckTimeout = getBoolFlag(parsed.flags, 'clear-precheck-timeout');

        const patch = {
          name: getStringFlag(parsed.flags, 'name'),
          schedule: getStringFlag(parsed.flags, 'schedule'),
          command: getStringFlag(parsed.flags, 'command'),
          cwd: clearCwd ? null : getStringFlag(parsed.flags, 'cwd'),
          precheck: clearPrecheck ? null : getStringFlag(parsed.flags, 'precheck'),
          precheckTimeout: clearPrecheckTimeout ? null : getNumberFlag(parsed.flags, 'precheck-timeout'),
          timeout: getNumberFlag(parsed.flags, 'timeout'),
          enabled: enableFlag ? true : disableFlag ? false : undefined,
        };
        if (Object.values(patch).every((v) => v === undefined)) {
          throw new UsageError('edit requires at least one field to update');
        }

        const updated = store.update(id, patch);

        const nextRun = updated.enabled ? getNextRunTime(updated.schedule) : null;
        emit(
          { ...updated, nextRunAt: nextRun ? nextRun.toISOString() : null },
          [
            `Updated automation "${updated.id}" (${updated.name})`,
            `  enabled: ${updated.enabled}  schedule: ${updated.schedule}  next: ${updated.enabled ? formatLocalDate(nextRun) : 'disabled'}`,
          ],
        );
        return 0;
      }

      case 'enable':
      case 'disable': {
        const id = parsed.positionals[1];
        if (!id) throw new UsageError(`Usage: ${command} <id> [--json]`);
        const enabled = command === 'enable';
        const updated = store.update(id, { enabled });
        emit(updated, [`Automation "${updated.id}" is now ${enabled ? 'enabled' : 'disabled'}`]);
        return 0;
      }

      case 'remove':
      case 'rm':
      case 'delete': {
        const id = parsed.positionals[1];
        if (!id) throw new UsageError('Usage: remove <id> [--json]');
        const removed = store.remove(id);
        if (!removed) {
          io.stderr(`Automation "${id}" not found\n`);
          return 1;
        }
        emit({ removed: true, id }, [`Removed automation "${id}"`]);
        return 0;
      }

      case 'run': {
        const id = parsed.positionals[1];
        if (!id) throw new UsageError('Usage: run <id> [--with-precheck | --skip-precheck] [--scheduled] [--json]');

        const withPrecheck = getBoolFlag(parsed.flags, 'with-precheck');
        const skipPrecheckFlag = getBoolFlag(parsed.flags, 'skip-precheck');
        if (withPrecheck && skipPrecheckFlag) {
          throw new UsageError('Cannot pass both --with-precheck and --skip-precheck');
        }

        const scheduled = getBoolFlag(parsed.flags, 'scheduled');
        const trigger = scheduled ? 'scheduled' : 'manual';
        const skipPrecheck = withPrecheck ? false : skipPrecheckFlag ? true : undefined;

        const record = await runAutomation(store, id, { trigger, skipPrecheck });
        const lines = [
          `Run ${record.runId} for "${record.automationId}" (${record.trigger}): ${record.status}`,
          `  duration: ${record.durationMs}ms  exitCode: ${record.exitCode ?? 'null'}${record.signal ? `  signal: ${record.signal}` : ''}`,
        ];
        if (record.error) lines.push(`  error: ${record.error}`);
        if (record.stdoutTail.trim()) lines.push(`  stdout tail:\n${record.stdoutTail.trimEnd()}`);
        if (record.stderrTail.trim()) lines.push(`  stderr tail:\n${record.stderrTail.trimEnd()}`);

        emit(record, lines);
        if (record.status === 'timeout') return 3;
        if (record.status === 'failed') return 1;
        return 0;
      }

      case 'runs': {
        const id = parsed.positionals[1];
        const limit = getNumberFlag(parsed.flags, 'limit') ?? 20;
        if (!Number.isInteger(limit) || limit <= 0) {
          throw new UsageError('--limit must be a positive integer');
        }
        const statusRaw = getStringFlag(parsed.flags, 'status');
        let status: AutomationRunStatus | undefined;
        if (statusRaw !== undefined) {
          if (!VALID_STATUSES.has(statusRaw as AutomationRunStatus)) {
            throw new UsageError(
              `Invalid --status "${statusRaw}": expected ok | failed | skipped_precheck | timeout | missed`,
            );
          }
          status = statusRaw as AutomationRunStatus;
        }

        const records = store.listRuns({ automationId: id, status, limit });
        const lines =
          records.length === 0
            ? ['No automation runs recorded.']
            : [
                `${'STARTED AT'.padEnd(25)} ${'AUTOMATION'.padEnd(22)} ${'STATUS'.padEnd(17)} ${'EXIT'.padEnd(6)} ${'DURATION'.padEnd(10)} TRIGGER`,
                ...records.map((r) =>
                  `${r.startedAt.padEnd(25)} ${r.automationId.padEnd(22)} ${r.status.padEnd(17)} ${String(r.exitCode ?? '-').padEnd(6)} ${`${r.durationMs}ms`.padEnd(10)} ${r.trigger}`,
                ),
              ];
        emit(records, lines);
        return 0;
      }

      case 'import-schtasks': {
        const dryRun = getBoolFlag(parsed.flags, 'dry-run');
        const filter = getStringFlag(parsed.flags, 'filter');
        const result = importSchtasks(store, { dryRun, filter });

        const lines: string[] = [
          `import-schtasks${dryRun ? ' (dry-run)' : ''}${filter ? ` [filter: "${filter}"]` : ''}: ` +
            `${result.imported.length} ${dryRun ? 'convertible' : 'imported'} (enabled: false), ${result.skipped.length} skipped`,
        ];
        if (result.imported.length > 0) {
          lines.push('', dryRun ? 'Convertible (not written):' : 'Imported (disabled):');
          for (const item of result.imported) {
            lines.push(`  + ${item.id}  [${item.schedule}]  ${item.name}${item.cwd ? `  (cwd: ${item.cwd})` : ''}`);
          }
        }
        if (result.skipped.length > 0) {
          lines.push('', 'Skipped:');
          for (const item of result.skipped) {
            lines.push(`  - ${item.taskName}  [${item.scheduleType}]: ${item.reason}`);
          }
        }

        emit(result, lines);
        return 0;
      }

      default:
        throw new UsageError(`Unknown command "${command}". Run with --help to see available commands.`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr(`Usage error: ${err.message}\n`);
      return 2;
    }
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
