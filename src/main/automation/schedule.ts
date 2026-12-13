/**
 * Local Automation Runner — schedule parser & next-run calculator.
 *
 * Supports:
 * - Standard 5-field cron: "<minute> <hour> <dayOfMonth> <month> <dayOfWeek>"
 *   with `*`, lists (`a,b`), ranges (`a-b`), steps (`*\/n`, `a-b/n`, `a/n`),
 *   month names (JAN-DEC), weekday names (SUN-SAT), and Sunday as 0 or 7.
 *   Uses Vixie cron OR semantics when both dayOfMonth and dayOfWeek are restricted.
 * - Shorthands (case-insensitive):
 *   - `hourly` / `@hourly` (minute 0 of every hour) or `hourly:MM`
 *   - `daily` / `@daily` (00:00 every day) or `daily@HH:MM` / `daily HH:MM`
 *   - `weekdays` / `@weekdays` (09:00 Mon-Fri) or `weekdays@HH:MM` / `weekdays HH:MM`
 *   - `weekly` / `@weekly` (00:00 Sunday) or `weekly@HH:MM` / `weekly@DAY:HH:MM` / `weekly DAY HH:MM`
 *
 * - One-shot bells (`once`):
 *   - `once@YYYY-MM-DD HH:MM` (or `once@YYYY-MM-DD HH:MM:SS`, local wall-clock time)
 *   - `once@<ISO-8601>` (e.g. `once@2026-12-12T06:30:00+07:00` or `once@2026-12-12T06:30:00.000Z`)
 *   - `once:+<N>m` / `once:+<N>h` (relative offset; resolved to fixed `once@<ISO-8601>` on save)
 *
 * All cron calculations use local wall-clock time to match owner schedules and Windows Task Scheduler.
 */

export interface ParsedSchedule {
  /** Schedule category: recurring 5-field cron or one-shot bell. */
  kind: 'cron' | 'once';
  /** Original input trimmed. */
  raw: string;
  /** Canonical 5-field cron representation, or `once@<ISO-8601>` for one-shot schedules. */
  cron: string;
  /** Exact firing instant when `kind === 'once'`. */
  onceAt?: Date;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

const MONTH_NAMES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_NAMES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const MAX_SEARCH_YEARS = 8;
const MAX_RELATIVE_ONCE_MS = 365 * 24 * 60 * 60 * 1000;

function daysInMonth(year: number, month1Based: number): number {
  return new Date(year, month1Based, 0).getDate();
}

function assertValidCalendarDate(year: number, month: number, day: number, raw: string): void {
  if (year < 1970 || year > 2100 || month < 1 || month > 12) {
    throw new Error(`Invalid date in "${raw}"`);
  }
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new Error(`Invalid calendar date ${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')} in "${raw}"`);
  }
}

/**
 * Parses a timestamp string into a Date:
 * - Local wall-clock `YYYY-MM-DD HH:MM` or `YYYY-MM-DD HH:MM:SS` (or with `T` and no timezone suffix)
 * - ISO-8601 with explicit timezone (`Z` or `±HH:MM` / `±HHMM`)
 */
export function parseTimestampInput(raw: string, fieldName = 'timestamp'): Date {
  if (typeof raw !== 'string') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} cannot be empty`);
  }

  // Local wall-clock: YYYY-MM-DD HH:MM[:SS] or YYYY-MM-DDTHH:MM[:SS] (no TZ offset)
  const localMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[ T])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (localMatch) {
    const year = Number(localMatch[1]);
    const month = Number(localMatch[2]);
    const day = Number(localMatch[3]);
    const hour = Number(localMatch[4]);
    const minute = Number(localMatch[5]);
    const second = localMatch[6] !== undefined ? Number(localMatch[6]) : 0;
    assertValidCalendarDate(year, month, day, trimmed);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
      throw new Error(`Invalid time in ${fieldName} "${trimmed}"`);
    }
    const dt = new Date(year, month - 1, day, hour, minute, second, 0);
    if (Number.isNaN(dt.getTime())) {
      throw new Error(`Invalid ${fieldName} "${trimmed}"`);
    }
    return dt;
  }

  // ISO-8601 with timezone designator (Z or ±HH:MM / ±HHMM)
  const isoMatch =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(trimmed);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const hour = Number(isoMatch[4]);
    const minute = Number(isoMatch[5]);
    const second = isoMatch[6] !== undefined ? Number(isoMatch[6]) : 0;
    assertValidCalendarDate(year, month, day, trimmed);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
      throw new Error(`Invalid time in ${fieldName} "${trimmed}"`);
    }
    const dt = new Date(trimmed);
    if (Number.isNaN(dt.getTime())) {
      throw new Error(`Invalid ISO-8601 ${fieldName} "${trimmed}"`);
    }
    return dt;
  }

  throw new Error(
    `Invalid ${fieldName} "${trimmed}": expected ISO-8601 (e.g. 2026-12-12T06:30:00+07:00) or local YYYY-MM-DD HH:MM`,
  );
}

const RELATIVE_ONCE_RE = /^@?once[:@]\+(\d+(?:\.\d+)?)([smhd])$/i;
const ABSOLUTE_ONCE_RE = /^@?once(?:@|\s+)(.+)$/i;

/** Returns true if the expression uses `once@...` or `once:+...` syntax (whether valid or not). */
export function isOnceSchedule(expression: string): boolean {
  if (typeof expression !== 'string') return false;
  const trimmed = expression.trim();
  return /^@?once(?:[@:\s]|$)/i.test(trimmed);
}

/**
 * Parses a one-shot `once` expression (`once@YYYY-MM-DD HH:MM`, `once@<ISO-8601>`, or `once:+<N>m`/`once:+<N>h`).
 * Returns `null` if the expression is not a `once` schedule; throws if it is a malformed `once` schedule.
 */
export function parseOnceExpression(
  expression: string,
  referenceNow: Date = new Date(),
): { fireAt: Date; isRelative: boolean; canonical: string } | null {
  if (typeof expression !== 'string') {
    throw new Error('Schedule must be a non-empty string');
  }
  const trimmed = expression.trim();
  if (!isOnceSchedule(trimmed)) {
    return null;
  }

  const relMatch = RELATIVE_ONCE_RE.exec(trimmed);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = (relMatch[2] as string).toLowerCase();
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`Invalid relative once schedule "${trimmed}": offset must be positive`);
    }
    const unitMs =
      unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    const deltaMs = Math.round(amount * unitMs);
    if (deltaMs <= 0 || deltaMs > MAX_RELATIVE_ONCE_MS) {
      throw new Error(`Relative once schedule "${trimmed}" out of supported range`);
    }
    const fireAt = new Date(referenceNow.getTime() + deltaMs);
    return {
      fireAt,
      isRelative: true,
      canonical: `once@${fireAt.toISOString()}`,
    };
  }

  // Reject `once:` without `+Nm/+Nh` explicitly with a helpful message
  if (/^@?once:/i.test(trimmed)) {
    throw new Error(
      `Invalid relative once schedule "${trimmed}": expected once:+<N>m or once:+<N>h (e.g. once:+30m, once:+2h)`,
    );
  }

  const absMatch = ABSOLUTE_ONCE_RE.exec(trimmed);
  if (!absMatch) {
    throw new Error(
      `Invalid once schedule "${trimmed}": expected once@YYYY-MM-DD HH:MM, once@<ISO-8601>, or once:+<N>m/+<N>h`,
    );
  }
  const targetStr = (absMatch[1] as string).trim();
  const fireAt = parseTimestampInput(targetStr, 'once schedule');
  return {
    fireAt,
    isRelative: false,
    canonical: `once@${fireAt.toISOString()}`,
  };
}

/**
 * Resolves relative one-shot schedules (`once:+30m`, `once:+2h`) into a fixed ISO timestamp
 * (`once@<ISO-8601>`) suitable for durable persistence. Validates all schedule forms.
 */
export function resolveScheduleForStorage(expression: string, now: Date = new Date()): string {
  const trimmed = typeof expression === 'string' ? expression.trim() : '';
  const once = parseOnceExpression(trimmed, now);
  if (once) {
    return once.isRelative ? once.canonical : trimmed;
  }
  parseSchedule(trimmed, now);
  return trimmed;
}

function parseClockTime(hhStr: string, mmStr: string, raw: string): { hour: number; minute: number } {
  if (!/^\d{1,2}$/.test(hhStr) || !/^\d{2}$/.test(mmStr)) {
    throw new Error(`Invalid time in schedule "${raw}": expected HH:MM`);
  }
  const hour = Number(hhStr);
  const minute = Number(mmStr);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`Invalid time in schedule "${raw}": hour must be 0-23 and minute 0-59`);
  }
  return { hour, minute };
}

function parseWeekdayToken(token: string, raw: string): number {
  const lower = token.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(DOW_NAMES, lower)) {
    return DOW_NAMES[lower] as number;
  }
  if (/^\d+$/.test(lower)) {
    const num = Number(lower);
    if (num >= 0 && num <= 7) return num === 7 ? 0 : num;
  }
  throw new Error(`Invalid weekday "${token}" in schedule "${raw}"`);
}

/**
 * Normalizes shorthand schedules into a canonical 5-field cron string.
 * Returns the trimmed input unchanged if it is not a recognized shorthand.
 */
export function normalizeScheduleExpression(input: string): string {
  if (typeof input !== 'string') {
    throw new Error('Schedule must be a non-empty string');
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Schedule cannot be empty');
  }

  const lower = trimmed.toLowerCase();

  // hourly / @hourly / hourly:MM
  if (lower === 'hourly' || lower === '@hourly') {
    return '0 * * * *';
  }
  const hourlyAt = /^@?hourly[:@](\d{1,2})$/.exec(lower);
  if (hourlyAt) {
    const mm = Number(hourlyAt[1]);
    if (mm < 0 || mm > 59) {
      throw new Error(`Invalid minute "${hourlyAt[1]}" in schedule "${trimmed}"`);
    }
    return `${mm} * * * *`;
  }

  // daily / @daily / daily@HH:MM / daily HH:MM
  if (lower === 'daily' || lower === '@daily') {
    return '0 0 * * *';
  }
  const dailyAt = /^@?daily(?:@|\s+)(\d{1,2}):(\d{1,2})$/.exec(lower);
  if (dailyAt) {
    const { hour, minute } = parseClockTime(dailyAt[1] as string, dailyAt[2] as string, trimmed);
    return `${minute} ${hour} * * *`;
  }

  // weekdays / @weekdays / weekdays@HH:MM / weekdays HH:MM
  if (lower === 'weekdays' || lower === '@weekdays') {
    return '0 9 * * 1-5';
  }
  const weekdaysAt = /^@?weekdays(?:@|\s+)(\d{1,2}):(\d{1,2})$/.exec(lower);
  if (weekdaysAt) {
    const { hour, minute } = parseClockTime(weekdaysAt[1] as string, weekdaysAt[2] as string, trimmed);
    return `${minute} ${hour} * * 1-5`;
  }

  // weekly / @weekly / weekly@HH:MM / weekly@DAY:HH:MM / weekly DAY HH:MM / weekly DAY
  if (lower === 'weekly' || lower === '@weekly') {
    return '0 0 * * 0';
  }
  const weeklyTimeOnly = /^@?weekly(?:@|\s+)(\d{1,2}):(\d{1,2})$/.exec(lower);
  if (weeklyTimeOnly) {
    const { hour, minute } = parseClockTime(weeklyTimeOnly[1] as string, weeklyTimeOnly[2] as string, trimmed);
    return `${minute} ${hour} * * 0`;
  }
  const weeklyDayTime = /^@?weekly(?:@|\s+)([a-z0-9]+)(?::|@|\s+)(\d{1,2}):(\d{1,2})$/.exec(lower);
  if (weeklyDayTime) {
    const dow = parseWeekdayToken(weeklyDayTime[1] as string, trimmed);
    const { hour, minute } = parseClockTime(weeklyDayTime[2] as string, weeklyDayTime[3] as string, trimmed);
    return `${minute} ${hour} * * ${dow}`;
  }
  const weeklyDayOnly = /^@?weekly(?:@|\s+)([a-z]{3}|[0-7])$/.exec(lower);
  if (weeklyDayOnly) {
    const dow = parseWeekdayToken(weeklyDayOnly[1] as string, trimmed);
    return `0 0 * * ${dow}`;
  }

  return trimmed;
}

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  /** Upper bound used for `*` and `start/step` expansions when an alias exceeds the canonical max (e.g., Sunday=7). */
  stepMax?: number;
  names?: Record<string, number>;
  normalizeValue?: (v: number) => number;
}

function parseValue(rawToken: string, spec: FieldSpec): number {
  const token = rawToken.trim().toLowerCase();
  if (!token) {
    throw new Error(`Empty value in cron ${spec.name} field`);
  }
  let num: number;
  if (spec.names && Object.prototype.hasOwnProperty.call(spec.names, token)) {
    num = spec.names[token] as number;
  } else if (/^\d+$/.test(token)) {
    num = Number(token);
  } else {
    throw new Error(`Invalid token "${rawToken}" in cron ${spec.name} field`);
  }
  if (num < spec.min || num > spec.max) {
    throw new Error(`Value ${num} out of range [${spec.min}-${spec.max}] in cron ${spec.name} field`);
  }
  return num;
}

function parseCronField(field: string, spec: FieldSpec): { values: Set<number>; isWildcard: boolean } {
  const trimmed = field.trim();
  if (!trimmed) {
    throw new Error(`Empty cron ${spec.name} field`);
  }

  const values = new Set<number>();
  const parts = trimmed.split(',');
  const isWildcard = trimmed === '*';

  for (const part of parts) {
    if (!part) {
      throw new Error(`Invalid empty list entry in cron ${spec.name} field: "${field}"`);
    }
    const slashParts = part.split('/');
    if (slashParts.length > 2) {
      throw new Error(`Invalid step syntax "${part}" in cron ${spec.name} field`);
    }

    const rangeExpr = slashParts[0] as string;
    let step = 1;
    if (slashParts.length === 2) {
      const stepStr = slashParts[1] as string;
      if (!/^\d+$/.test(stepStr)) {
        throw new Error(`Invalid step "${stepStr}" in cron ${spec.name} field`);
      }
      step = Number(stepStr);
      if (step <= 0) {
        throw new Error(`Step must be a positive integer in cron ${spec.name} field: "${part}"`);
      }
    }

    let rangeStart: number;
    let rangeEnd: number;

    const openEnd = spec.stepMax ?? spec.max;
    if (rangeExpr === '*') {
      rangeStart = spec.min;
      rangeEnd = openEnd;
    } else if (rangeExpr.includes('-')) {
      const bounds = rangeExpr.split('-');
      if (bounds.length !== 2) {
        throw new Error(`Invalid range "${rangeExpr}" in cron ${spec.name} field`);
      }
      rangeStart = parseValue(bounds[0] as string, spec);
      rangeEnd = parseValue(bounds[1] as string, spec);
      if (rangeStart > rangeEnd) {
        throw new Error(`Range start (${rangeStart}) exceeds end (${rangeEnd}) in cron ${spec.name} field`);
      }
    } else {
      const single = parseValue(rangeExpr, spec);
      rangeStart = single;
      // In cron, `5/15` means starting at 5 through max with step 15; without `/` it's a single value.
      rangeEnd = slashParts.length === 2 ? Math.max(single, openEnd) : single;
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      values.add(spec.normalizeValue ? spec.normalizeValue(v) : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron ${spec.name} field produced no matching values: "${field}"`);
  }

  return { values, isWildcard };
}

export function parseSchedule(expression: string, referenceNow: Date = new Date()): ParsedSchedule {
  if (typeof expression !== 'string' || !expression.trim()) {
    throw new Error('Schedule must be a non-empty string');
  }
  const trimmed = expression.trim();
  const once = parseOnceExpression(trimmed, referenceNow);
  if (once) {
    const dt = once.fireAt;
    return {
      kind: 'once',
      raw: trimmed,
      cron: once.canonical,
      onceAt: dt,
      minutes: new Set([dt.getMinutes()]),
      hours: new Set([dt.getHours()]),
      daysOfMonth: new Set([dt.getDate()]),
      months: new Set([dt.getMonth() + 1]),
      daysOfWeek: new Set([dt.getDay()]),
      domWildcard: false,
      dowWildcard: false,
    };
  }

  const cron = normalizeScheduleExpression(expression);
  const fields = cron.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid schedule "${expression}": expected 5 cron fields (minute hour dom month dow), shorthand (hourly, daily, weekdays, weekly), or once@<datetime> / once:+<N>m`,
    );
  }

  const minuteField = parseCronField(fields[0] as string, { name: 'minute', min: 0, max: 59 });
  const hourField = parseCronField(fields[1] as string, { name: 'hour', min: 0, max: 23 });
  const domField = parseCronField(fields[2] as string, { name: 'dayOfMonth', min: 1, max: 31 });
  const monthField = parseCronField(fields[3] as string, {
    name: 'month',
    min: 1,
    max: 12,
    names: MONTH_NAMES,
  });
  const dowField = parseCronField(fields[4] as string, {
    name: 'dayOfWeek',
    min: 0,
    max: 7,
    stepMax: 6,
    names: DOW_NAMES,
    normalizeValue: (v) => (v === 7 ? 0 : v),
  });

  return {
    kind: 'cron',
    raw: trimmed,
    cron: fields.join(' '),
    minutes: minuteField.values,
    hours: hourField.values,
    daysOfMonth: domField.values,
    months: monthField.values,
    daysOfWeek: dowField.values,
    domWildcard: domField.isWildcard,
    dowWildcard: dowField.isWildcard,
  };
}

export function validateSchedule(
  expression: string,
  referenceNow: Date = new Date(),
): { valid: true; parsed: ParsedSchedule } | { valid: false; error: string } {
  try {
    return { valid: true, parsed: parseSchedule(expression, referenceNow) };
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function matchesDay(parsed: ParsedSchedule, year: number, month1Based: number, day: number): boolean {
  const domMatch = parsed.daysOfMonth.has(day);
  const dow = new Date(year, month1Based - 1, day).getDay();
  const dowMatch = parsed.daysOfWeek.has(dow);

  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowMatch;
  if (parsed.dowWildcard) return domMatch;
  // Standard Vixie cron: if both dom and dow are restricted, either match triggers.
  return domMatch || dowMatch;
}

/**
 * Computes the next local Date strictly after `after` matching `schedule`.
 * Returns `null` if no date matches within MAX_SEARCH_YEARS (e.g. Feb 31).
 */
export function getNextRunTime(schedule: string | ParsedSchedule, after: Date = new Date()): Date | null {
  if (!(after instanceof Date) || Number.isNaN(after.getTime())) {
    throw new Error('Invalid reference date for getNextRunTime');
  }
  const parsed = typeof schedule === 'string' ? parseSchedule(schedule, after) : schedule;
  if (parsed.kind === 'once' && parsed.onceAt) {
    return parsed.onceAt.getTime() > after.getTime() ? new Date(parsed.onceAt.getTime()) : null;
  }

  // Strictly after `after`: advance to the start of the next whole minute.
  const startMs = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  const cursor = new Date(startMs);
  const maxYear = cursor.getFullYear() + MAX_SEARCH_YEARS;

  let year = cursor.getFullYear();
  let month = cursor.getMonth() + 1; // 1..12
  let day = cursor.getDate();
  let hour = cursor.getHours();
  let minute = cursor.getMinutes();

  while (year <= maxYear) {
    if (!parsed.months.has(month)) {
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
      day = 1;
      hour = 0;
      minute = 0;
      continue;
    }

    const maxDay = daysInMonth(year, month);
    if (day > maxDay) {
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
      day = 1;
      hour = 0;
      minute = 0;
      continue;
    }

    if (!matchesDay(parsed, year, month, day)) {
      day += 1;
      hour = 0;
      minute = 0;
      continue;
    }

    if (!parsed.hours.has(hour)) {
      hour += 1;
      if (hour > 23) {
        day += 1;
        hour = 0;
      }
      minute = 0;
      continue;
    }

    if (!parsed.minutes.has(minute)) {
      minute += 1;
      if (minute > 59) {
        hour += 1;
        minute = 0;
        if (hour > 23) {
          day += 1;
          hour = 0;
        }
      }
      continue;
    }

    const candidate = new Date(year, month - 1, day, hour, minute, 0, 0);
    // Guard against spring-forward DST gaps where local wall-clock skipped forward
    if (candidate.getTime() <= after.getTime()) {
      minute += 1;
      if (minute > 59) {
        hour += 1;
        minute = 0;
        if (hour > 23) {
          day += 1;
          hour = 0;
        }
      }
      continue;
    }
    return candidate;
  }

  return null;
}

/**
 * Computes up to `count` upcoming run times strictly after `after`.
 */
export function getNextRunTimes(schedule: string | ParsedSchedule, count: number, after: Date = new Date()): Date[] {
  const parsed = typeof schedule === 'string' ? parseSchedule(schedule, after) : schedule;
  const results: Date[] = [];
  let ref = after;
  for (let i = 0; i < count; i += 1) {
    const next = getNextRunTime(parsed, ref);
    if (!next) break;
    results.push(next);
    ref = next;
  }
  return results;
}

/**
 * Computes the effective next run instant for an automation definition, accounting for:
 * - `enabled === false` -> null
 * - `notAfter` deadline -> null when past deadline or scheduled run exceeds it
 * - `nextRetryAt` -> takes precedence if earlier than the next regular schedule
 */
export function getEffectiveNextRunTime(
  item: {
    schedule: string;
    enabled: boolean;
    notAfter?: string;
    nextRetryAt?: string;
    retryPolicy?: { deadlineIso?: string };
  },
  after: Date = new Date(),
): Date | null {
  if (!item.enabled) return null;

  let notAfterMs: number | null = null;
  if (item.notAfter) {
    try {
      notAfterMs = parseTimestampInput(item.notAfter, 'notAfter').getTime();
    } catch {
      notAfterMs = null;
    }
  }
  if (notAfterMs !== null && after.getTime() > notAfterMs) {
    return null;
  }

  let scheduledNext: Date | null = null;
  try {
    const candidate = getNextRunTime(item.schedule, after);
    if (candidate && (notAfterMs === null || candidate.getTime() <= notAfterMs)) {
      scheduledNext = candidate;
    }
  } catch {
    scheduledNext = null;
  }

  let retryNext: Date | null = null;
  if (item.nextRetryAt) {
    try {
      const candidate = parseTimestampInput(item.nextRetryAt, 'nextRetryAt');
      let retryCap = notAfterMs;
      if (item.retryPolicy?.deadlineIso) {
        try {
          const dlMs = parseTimestampInput(item.retryPolicy.deadlineIso, 'deadlineIso').getTime();
          retryCap = retryCap === null ? dlMs : Math.min(retryCap, dlMs);
        } catch {
          // Ignore malformed deadline
        }
      }
      if (retryCap === null || candidate.getTime() <= retryCap) {
        retryNext = candidate;
      }
    } catch {
      retryNext = null;
    }
  }

  if (scheduledNext && retryNext) {
    return retryNext.getTime() <= scheduledNext.getTime() ? retryNext : scheduledNext;
  }
  return retryNext ?? scheduledNext;
}

/**
 * Pure helper for the scheduler loop: returns enabled automations
 * whose next run after `since` is <= `now` (and within `notAfter` if set).
 */
export function findDueAutomations<
  T extends { schedule: string; enabled: boolean; notAfter?: string },
>(
  automations: readonly T[],
  since: Date,
  now: Date,
): T[] {
  const due: T[] = [];
  const nowMs = now.getTime();
  for (const item of automations) {
    if (!item.enabled) continue;
    if (item.notAfter) {
      try {
        const notAfterMs = parseTimestampInput(item.notAfter, 'notAfter').getTime();
        if (nowMs > notAfterMs) continue;
      } catch {
        // Ignore malformed notAfter
      }
    }
    try {
      const next = getNextRunTime(item.schedule, since);
      if (next && next.getTime() <= nowMs) {
        due.push(item);
      }
    } catch {
      // Ignore corrupt schedule entries during tick evaluation
    }
  }
  return due;
}
