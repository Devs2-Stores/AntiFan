/**
 * Local Automation Runner — Windows Task Scheduler (`schtasks /query /fo csv /v`) read-only importer.
 *
 * Converts recurring minute/hour/daily/weekly Windows Scheduled Tasks into disabled (`enabled: false`)
 * AntiFan automations while preserving exact command, working directory (`Start In`), and schedule.
 * Non-convertible triggers (At logon, One Time Only without repeat, On event, etc.) are reported
 * under `skipped` with an explicit reason.
 */

import * as cp from 'node:child_process';
import { parseSchedule } from './schedule';
import { AutomationStore, slugifyAutomationId } from './store';
import type { AutomationDefinition } from './types';

export interface SchtaskCsvRow {
  taskName: string;
  status: string;
  taskToRun: string;
  startIn: string;
  comment: string;
  scheduleType: string;
  startTime: string;
  days: string;
  months: string;
  repeatEvery: string;
  raw: Record<string, string>;
}

export interface ImportedAutomationCandidate {
  id: string;
  name: string;
  sourceTaskName: string;
  schedule: string;
  command: string;
  cwd?: string;
  enabled: false;
}

export interface SkippedSchtask {
  taskName: string;
  scheduleType: string;
  reason: string;
}

export interface ImportSchtasksResult {
  dryRun: boolean;
  filter: string | null;
  totalRowsMatched: number;
  imported: Array<AutomationDefinition | ImportedAutomationCandidate>;
  skipped: SkippedSchtask[];
}

export interface ImportSchtasksOptions {
  dryRun?: boolean;
  filter?: string;
  csvText?: string;
  queryCsv?: () => string;
}

const DOW_MAP: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

/**
 * Strict RFC-4180 single-row parser. Returns `null` if an unescaped quote appears inside
 * a quoted field (which Windows `schtasks /fo csv` produces for commands containing quotes).
 */
function parseStrictCsvLine(line: string): string[] | null {
  const fields: string[] = [];
  let i = 0;
  const len = line.length;

  while (i <= len) {
    if (i === len) {
      fields.push('');
      break;
    }
    if (line[i] === '"') {
      i += 1;
      let val = '';
      let closed = false;
      while (i < len) {
        const ch = line[i] as string;
        if (ch === '"') {
          if (i + 1 < len && line[i + 1] === '"') {
            val += '"';
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        val += ch;
        i += 1;
      }
      if (!closed) return null;
      if (i < len) {
        if (line[i] !== ',') return null;
        i += 1;
        fields.push(val);
        if (i === len) {
          fields.push('');
          break;
        }
      } else {
        fields.push(val);
        break;
      }
    } else {
      let val = '';
      while (i < len && line[i] !== ',') {
        if (line[i] === '"') return null;
        val += line[i] as string;
        i += 1;
      }
      fields.push(val);
      if (i < len && line[i] === ',') {
        i += 1;
        if (i === len) {
          fields.push('');
          break;
        }
      } else {
        break;
      }
    }
  }

  return fields;
}

/**
 * Fallback splitter for Windows `schtasks /fo csv` rows where every column is wrapped in `"..."`
 * and separated by `","`, but `Task To Run` contains unescaped internal quotes such as:
 * `""C:\path\pythonw.exe" "E:\Work\Gác Studio\job.py" --log"`.
 */
function parseWindowsQuotedCsvLine(line: string, expectedColumns: number): string[] | null {
  if (!line.startsWith('"') || !line.endsWith('"')) return null;
  const inner = line.slice(1, -1);
  const parts = inner.split('","');
  if (parts.length !== expectedColumns) return null;
  return parts;
}

/**
 * Parses CSV text produced by `schtasks /query /fo csv /v` (or RFC-4180 CSV fixtures).
 * Handles UTF-8 BOM, repeated header rows, multi-line fields, Vietnamese characters, and
 * Windows `schtasks` unescaped command quotes.
 */
export function parseSchtasksCsv(csvText: string): SchtaskCsvRow[] {
  const cleaned = csvText.replace(/^\uFEFF/, '');
  const rawLines = cleaned.split(/\r?\n/);

  let headers: string[] | null = null;
  const rows: SchtaskCsvRow[] = [];

  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i] ?? '';
    i += 1;
    if (!line.trim()) continue;

    if (!headers) {
      const parsedHeader = parseStrictCsvLine(line) ?? (line.startsWith('"') && line.endsWith('"') ? line.slice(1, -1).split('","') : null);
      if (!parsedHeader || parsedHeader.length < 3) continue;
      headers = parsedHeader.map((h) => h.trim());
      continue;
    }

    // Attempt single-line parse first; if incomplete (embedded newline in Comment/Task To Run), join subsequent lines.
    let candidate = line;
    let fields =
      parseStrictCsvLine(candidate) ?? parseWindowsQuotedCsvLine(candidate, headers.length);

    while ((!fields || fields.length < headers.length) && i < rawLines.length) {
      candidate = `${candidate}\n${rawLines[i] ?? ''}`;
      i += 1;
      fields =
        parseStrictCsvLine(candidate) ?? parseWindowsQuotedCsvLine(candidate, headers.length);
      if (fields && fields.length >= headers.length) break;
    }

    if (!fields || fields.length < headers.length) {
      continue;
    }

    const record: Record<string, string> = {};
    for (let col = 0; col < headers.length; col += 1) {
      const key = headers[col] as string;
      record[key] = fields[col] ?? '';
    }

    // Windows schtasks sometimes repeats the header row mid-output.
    if (record['TaskName'] === 'TaskName' && record['HostName'] === 'HostName') {
      continue;
    }

    const rawTaskName = (record['TaskName'] ?? '').trim();
    if (!rawTaskName) continue;

    rows.push({
      taskName: rawTaskName.replace(/^\\+/, ''),
      status: (record['Status'] ?? '').trim(),
      taskToRun: (record['Task To Run'] ?? '').trim(),
      startIn: (record['Start In'] ?? '').trim(),
      comment: (record['Comment'] ?? '').trim(),
      scheduleType: (record['Schedule Type'] ?? '').trim(),
      startTime: (record['Start Time'] ?? '').trim(),
      days: (record['Days'] ?? '').trim(),
      months: (record['Months'] ?? '').trim(),
      repeatEvery: (record['Repeat: Every'] ?? '').trim(),
      raw: record,
    });
  }

  return rows;
}

function parseStartTime(raw: string): { hour: number; minute: number } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toUpperCase() === 'N/A') return null;

  // 12-hour format: "5:30:00 AM", "10:43:25 PM", "12:00 AM"
  const m12 = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)$/i.exec(trimmed);
  if (m12) {
    let hour = Number(m12[1]);
    const minute = Number(m12[2]);
    const meridiem = (m12[3] as string).toUpperCase();
    if (hour < 1 || hour > 12 || minute < 0 || minute > 59) return null;
    if (meridiem === 'AM') {
      if (hour === 12) hour = 0;
    } else if (hour !== 12) {
      hour += 12;
    }
    return { hour, minute };
  }

  // 24-hour format: "05:30:00", "14:05", "23:59:59"
  const m24 = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(trimmed);
  if (m24) {
    const hour = Number(m24[1]);
    const minute = Number(m24[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return { hour, minute };
  }

  return null;
}

function parseRepeatEvery(raw: string): { hours: number; minutes: number } | null {
  const trimmed = raw.trim();
  if (!trimmed || /^(disabled|none|n\/a)$/i.test(trimmed)) return null;

  const full = /(\d+)\s*Hour\(s\)\s*,\s*(\d+)\s*Minute\(s\)/i.exec(trimmed);
  if (full) {
    return { hours: Number(full[1]), minutes: Number(full[2]) };
  }
  const minsOnly = /^(\d+)\s*Minute\(s\)$/i.exec(trimmed);
  if (minsOnly) {
    return { hours: 0, minutes: Number(minsOnly[1]) };
  }
  const hrsOnly = /^(\d+)\s*Hour\(s\)$/i.exec(trimmed);
  if (hrsOnly) {
    return { hours: Number(hrsOnly[1]), minutes: 0 };
  }
  return null;
}

function normalizeStartIn(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toUpperCase() === 'N/A') return undefined;
  // Strip trailing "\." that Windows Task Scheduler sometimes stores (e.g. "E:\Work\apps\Gác Studio\core\.").
  const cleaned = trimmed.replace(/[\\/]\.$/, '');
  return cleaned || undefined;
}

export function convertSchtaskSchedule(
  row: Pick<SchtaskCsvRow, 'scheduleType' | 'startTime' | 'days' | 'repeatEvery'>,
): { ok: true; schedule: string; timeTag?: string } | { ok: false; reason: string } {
  const type = row.scheduleType.trim();
  const typeLower = type.toLowerCase();
  const startTime = parseStartTime(row.startTime);
  const repeat = parseRepeatEvery(row.repeatEvery);

  // Explicit non-cron event/boot triggers
  if (
    typeLower.includes('logon') ||
    typeLower.includes('startup') ||
    typeLower.includes('start up') ||
    typeLower.includes('idle') ||
    typeLower.includes('event') ||
    typeLower.includes('connect') ||
    typeLower.includes('unlock') ||
    typeLower.includes('lock')
  ) {
    return { ok: false, reason: `Unsupported trigger (${type})` };
  }

  // Repeat interval takes precedence for minute/hourly repeating tasks (including "One Time Only, Minute" / "One Time Only, Hourly")
  if (repeat && (repeat.hours > 0 || repeat.minutes > 0)) {
    const { hours, minutes } = repeat;
    if (hours === 0 && minutes > 0) {
      if (minutes === 1) return { ok: true, schedule: '* * * * *' };
      if (minutes <= 59) return { ok: true, schedule: `*/${minutes} * * * *` };
      if (minutes % 60 === 0 && minutes / 60 <= 23) {
        const h = minutes / 60;
        const m = startTime?.minute ?? 0;
        return { ok: true, schedule: `${m} ${h === 1 ? '*' : `*/${h}`} * * *` };
      }
      return { ok: false, reason: `Unsupported repeat interval (${row.repeatEvery})` };
    }

    if (hours > 0 && minutes === 0) {
      const m = startTime?.minute ?? 0;
      if (hours === 1) return { ok: true, schedule: `${m} * * * *` };
      if (hours <= 23) return { ok: true, schedule: `${m} */${hours} * * *` };
      if (hours === 24 && startTime) {
        const pad = (n: number) => String(n).padStart(2, '0');
        return {
          ok: true,
          schedule: `${startTime.minute} ${startTime.hour} * * *`,
          timeTag: `${pad(startTime.hour)}:${pad(startTime.minute)}`,
        };
      }
      return { ok: false, reason: `Unsupported repeat interval (${row.repeatEvery})` };
    }

    return { ok: false, reason: `Unsupported mixed repeat interval (${row.repeatEvery})` };
  }

  // One-shot tasks without an active repeat interval cannot become recurring automations
  if (typeLower.startsWith('one time')) {
    return { ok: false, reason: 'One-shot schedule (One Time Only without repeat interval)' };
  }

  // Daily schedule
  if (typeLower.startsWith('daily')) {
    const daysTrimmed = row.days.trim();
    const everyDays = /^Every\s+(\d+)\s+day\(s\)$/i.exec(daysTrimmed);
    if (everyDays && Number(everyDays[1]) > 1) {
      return { ok: false, reason: `Multi-day interval not supported (${daysTrimmed})` };
    }
    if (!startTime) {
      return { ok: false, reason: `Daily task missing valid Start Time (${row.startTime || 'empty'})` };
    }
    const pad = (n: number) => String(n).padStart(2, '0');
    return {
      ok: true,
      schedule: `${startTime.minute} ${startTime.hour} * * *`,
      timeTag: `${pad(startTime.hour)}:${pad(startTime.minute)}`,
    };
  }

  // Weekly schedule
  if (typeLower.startsWith('weekly')) {
    if (!startTime) {
      return { ok: false, reason: `Weekly task missing valid Start Time (${row.startTime || 'empty'})` };
    }
    const tokens = row.days
      .split(/[\s,]+/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    const dows = new Set<number>();
    for (const token of tokens) {
      if (Object.prototype.hasOwnProperty.call(DOW_MAP, token)) {
        dows.add(DOW_MAP[token] as number);
      }
    }
    if (dows.size === 0) {
      return { ok: false, reason: `Weekly task missing weekday specification (${row.days || 'empty'})` };
    }
    const sortedDows = Array.from(dows).sort((a, b) => a - b);
    const pad = (n: number) => String(n).padStart(2, '0');
    return {
      ok: true,
      schedule: `${startTime.minute} ${startTime.hour} * * ${sortedDows.join(',')}`,
      timeTag: `${pad(startTime.hour)}:${pad(startTime.minute)}`,
    };
  }

  return { ok: false, reason: `Unsupported schedule type (${type || 'empty'})` };
}

export function queryWindowsSchtasksCsv(): string {
  if (process.platform !== 'win32') {
    throw new Error('import-schtasks requires Windows (schtasks.exe)');
  }
  return cp.execFileSync('cmd.exe', ['/d', '/s', '/c', 'chcp 65001 >nul && schtasks /query /fo csv /v'], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
}

export function planSchtasksImport(
  csvText: string,
  filter?: string,
): {
  totalRowsMatched: number;
  candidates: ImportedAutomationCandidate[];
  skipped: SkippedSchtask[];
} {
  const allRows = parseSchtasksCsv(csvText);
  const filterLower = filter?.trim().toLowerCase() ?? '';
  const matched = filterLower
    ? allRows.filter((row) => row.taskName.toLowerCase().includes(filterLower))
    : allRows;

  // Group by TaskName because a single Windows Scheduled Task can have multiple triggers (multiple CSV rows).
  const byTask = new Map<string, SchtaskCsvRow[]>();
  for (const row of matched) {
    const existing = byTask.get(row.taskName);
    if (existing) existing.push(row);
    else byTask.set(row.taskName, [row]);
  }

  const candidates: ImportedAutomationCandidate[] = [];
  const skipped: SkippedSchtask[] = [];
  const plannedIds = new Set<string>();

  for (const [taskName, rows] of byTask.entries()) {
    const convertible: Array<{ row: SchtaskCsvRow; schedule: string; timeTag?: string }> = [];
    const skipReasons: string[] = [];

    for (const row of rows) {
      if (!row.taskToRun || row.taskToRun.toUpperCase() === 'N/A') {
        skipReasons.push('Missing Task To Run command');
        continue;
      }
      if (/^(multiple actions|com handler)$/i.test(row.taskToRun)) {
        skipReasons.push(`Non-runnable schtasks CSV action placeholder (${row.taskToRun})`);
        continue;
      }
      const conv = convertSchtaskSchedule(row);
      if (!conv.ok) {
        skipReasons.push(conv.reason);
        continue;
      }
      try {
        parseSchedule(conv.schedule);
      } catch (err) {
        skipReasons.push(`Invalid derived cron "${conv.schedule}": ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!convertible.some((c) => c.schedule === conv.schedule && c.row.taskToRun === row.taskToRun)) {
        convertible.push({ row, schedule: conv.schedule, timeTag: conv.timeTag });
      }
    }

    if (convertible.length === 0) {
      const uniqueReasons = Array.from(new Set(skipReasons));
      skipped.push({
        taskName,
        scheduleType: rows.map((r) => r.scheduleType).filter(Boolean).join('; ') || 'Unknown',
        reason: uniqueReasons.join('; ') || 'No convertible trigger',
      });
      continue;
    }

    for (let idx = 0; idx < convertible.length; idx += 1) {
      const entry = convertible[idx] as { row: SchtaskCsvRow; schedule: string; timeTag?: string };
      const multi = convertible.length > 1;
      const suffix = multi ? (entry.timeTag ? ` (${entry.timeTag})` : ` (#${idx + 1})`) : '';
      const displayName = `${taskName}${suffix}`;
      const baseSlug = slugifyAutomationId(displayName);
      let id = baseSlug;
      let disambig = 2;
      while (plannedIds.has(id)) {
        id = `${baseSlug.slice(0, 58)}-${disambig}`;
        disambig += 1;
      }
      plannedIds.add(id);

      const cwd = normalizeStartIn(entry.row.startIn);
      candidates.push({
        id,
        name: displayName,
        sourceTaskName: taskName,
        schedule: entry.schedule,
        command: entry.row.taskToRun,
        ...(cwd ? { cwd } : {}),
        enabled: false,
      });
    }
  }

  return {
    totalRowsMatched: matched.length,
    candidates,
    skipped,
  };
}

export function importSchtasks(store: AutomationStore, options: ImportSchtasksOptions = {}): ImportSchtasksResult {
  const dryRun = options.dryRun === true;
  const filter = options.filter?.trim() || null;
  const csvText = options.csvText ?? (options.queryCsv ? options.queryCsv() : queryWindowsSchtasksCsv());

  const plan = planSchtasksImport(csvText, filter ?? undefined);
  const existingIds = new Set(store.list().map((a) => a.id));

  const imported: Array<AutomationDefinition | ImportedAutomationCandidate> = [];
  const skipped: SkippedSchtask[] = [...plan.skipped];

  for (const candidate of plan.candidates) {
    if (existingIds.has(candidate.id)) {
      skipped.push({
        taskName: candidate.name,
        scheduleType: candidate.schedule,
        reason: `Already exists in store (id: ${candidate.id})`,
      });
      continue;
    }

    if (dryRun) {
      imported.push(candidate);
      continue;
    }

    const created = store.create({
      id: candidate.id,
      name: candidate.name,
      schedule: candidate.schedule,
      command: candidate.command,
      cwd: candidate.cwd,
      enabled: false,
    });
    existingIds.add(created.id);
    imported.push(created);
  }

  return {
    dryRun,
    filter,
    totalRowsMatched: plan.totalRowsMatched,
    imported,
    skipped,
  };
}
