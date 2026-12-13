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

const ZONED_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = ZONED_FORMATTER_CACHE.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    ZONED_FORMATTER_CACHE.set(timeZone, fmt);
  }
  return fmt;
}

/**
 * Validates an IANA timezone identifier (e.g. 'Asia/Ho_Chi_Minh', 'UTC', 'America/New_York').
 * Returns the trimmed identifier or throws on invalid/unknown timezone names.
 */
export function validateTimezone(timeZone: string): string {
  if (typeof timeZone !== 'string' || !timeZone.trim()) {
    throw new Error('timezone must be a non-empty IANA timezone string');
  }
  const trimmed = timeZone.trim();
  try {
    getZonedFormatter(trimmed);
  } catch {
    throw new Error(`Invalid IANA timezone "${trimmed}"`);
  }
  return trimmed;
}

interface ZonedWallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function getZonedWallClock(ms: number, timeZone: string): ZonedWallClock {
  const parts = getZonedFormatter(timeZone).formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }
  return { year, month, day, hour, minute, second };
}

function getZoneOffsetMs(ms: number, timeZone: string): number {
  const secMs = Math.floor(ms / 1000) * 1000;
  const p = getZonedWallClock(secMs, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - secMs;
}

function zonedWallClockToUtcDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
  afterMs: number,
): Date | null {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const off1 = getZoneOffsetMs(utcGuess, timeZone);
  const cand1 = utcGuess - off1;
  const off2 = getZoneOffsetMs(cand1, timeZone);
  const cand2 = utcGuess - off2;
  const offEarly = getZoneOffsetMs(cand2 - 3_600_000, timeZone);
  const candEarly = utcGuess - offEarly;
  const offLate = getZoneOffsetMs(cand2 + 3_600_000, timeZone);
  const candLate = utcGuess - offLate;

  const unique = Array.from(new Set([cand1, cand2, candEarly, candLate])).sort((a, b) => a - b);
  const matching: number[] = [];
  for (const ms of unique) {
    const check = getZonedWallClock(ms, timeZone);
    if (
      check.year === year &&
      check.month === month &&
      check.day === day &&
      check.hour === hour &&
      check.minute === minute &&
      check.second === 0
    ) {
      matching.push(ms);
    }
  }
  if (matching.length === 0) {
    // Spring-forward nonexistent wall-clock time: skip cleanly.
    return null;
  }
  // Fall-back DST ambiguity (matching.length === 2): a requested wall-clock slot fires strictly
  // ONCE at its first (earliest) instant. If that first instant is already <= afterMs, do not
  // fire a second time during the repeated local hour.
  const canonicalMs = matching[0] as number;
  return canonicalMs > afterMs ? new Date(canonicalMs) : null;
}

function daysInMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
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

  // ISO-8601 with timezone designator (Z or ±HH:MM / ±HHMM), allowing T or space separator and fractional seconds
  const isoMatch =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):?(\d{2}))$/i.exec(trimmed);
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
    const tzSign = isoMatch[9];
    if (tzSign) {
      const tzHour = Number(isoMatch[10]);
      const tzMin = Number(isoMatch[11]);
      if (tzHour > 14 || tzMin > 59 || (tzHour === 14 && tzMin > 0)) {
        throw new Error(`Invalid timezone offset in ${fieldName} "${trimmed}"`);
      }
    }
    // Normalize space separator and trim fractional seconds > 3 digits for Date.parse compatibility
    const frac = isoMatch[7] ? `.${isoMatch[7].slice(0, 3).padEnd(3, '0')}` : '';
    const tzNorm = tzSign ? `${tzSign}${isoMatch[10]}:${isoMatch[11]}` : 'Z';
    const normalizedIso = `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}T${isoMatch[4]}:${isoMatch[5]}:${String(second).padStart(2, '0')}${frac}${tzNorm}`;
    const dt = new Date(normalizedIso);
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

export interface ValidateScheduleLifecycleOptions {
  /** Whether the definition is being enabled (or created enabled). */
  enabled?: boolean;
  /** When true, reject enabling a once@ schedule or notAfter deadline that is already <= referenceNow. */
  requireFutureIfEnabled?: boolean;
  /** Allow legacy persisted `notAfter === onceAt` without throwing (false on new writes). */
  allowLegacyEqual?: boolean;
}

/**
 * Validates consistency between `schedule` (especially `once@`) and `notAfter`.
 * Prevents creating/updating one-shot automations whose deadline is <= their fire time
 * (`end=start` or `end<start`), and optionally prevents arming already-expired/past jobs.
 */
export function validateOneShotNotAfter(
  schedule: string,
  notAfter: string | undefined,
  referenceNow: Date = new Date(),
  options: ValidateScheduleLifecycleOptions = {},
): void {
  const once = parseOnceExpression(schedule, referenceNow);
  const notAfterDate = notAfter?.trim() ? parseTimestampInput(notAfter, 'notAfter') : null;

  if (once && notAfterDate) {
    const fireMs = once.fireAt.getTime();
    const naMs = notAfterDate.getTime();
    if (naMs < fireMs) {
      throw new Error(
        `Invalid notAfter "${notAfter}": deadline cannot be earlier than one-shot fire time (${once.fireAt.toISOString()})`,
      );
    }
    if (naMs === fireMs && !options.allowLegacyEqual) {
      throw new Error(
        `Invalid notAfter "${notAfter}": deadline must be strictly after one-shot fire time (${once.fireAt.toISOString()}); equal end=start expires before firing`,
      );
    }
  }

  if (options.requireFutureIfEnabled && options.enabled) {
    const nowMs = referenceNow.getTime();
    if (once && once.fireAt.getTime() <= nowMs) {
      throw new Error(
        `Cannot enable one-shot automation whose fire time (${once.fireAt.toISOString()}) is already in the past`,
      );
    }
    if (notAfterDate && notAfterDate.getTime() <= nowMs) {
      throw new Error(
        `Cannot enable automation whose notAfter deadline (${notAfterDate.toISOString()}) is already in the past`,
      );
    }
  }
}

export interface EffectiveNotAfterInfo {
  rawNotAfterMs: number | null;
  effectiveNotAfterMs: number | null;
  onceAtMs: number | null;
  isLegacyEqual: boolean;
  isImpossibleWindow: boolean;
}

/**
 * Resolves the effective upper-bound expiration timestamp for an automation.
 * Provides safe backward compatibility for legacy persisted one-shot definitions where
 * `notAfter === onceAt` (`end=start`): grants a bounded `legacyOnceEqualGraceMs` window
 * so an enabled future one-shot wakes on time instead of expiring 50ms past fireAt,
 * while strictly expiring past grace and never running impossible (`notAfter < onceAt`) windows.
 */
export function resolveEffectiveNotAfterMs(
  item: { schedule: string; notAfter?: string },
  legacyOnceEqualGraceMs = 0,
): EffectiveNotAfterInfo {
  let onceAtMs: number | null = null;
  if (isOnceSchedule(item.schedule)) {
    try {
      const once = parseOnceExpression(item.schedule);
      onceAtMs = once ? once.fireAt.getTime() : null;
    } catch {
      onceAtMs = null;
    }
  }

  let rawNotAfterMs: number | null = null;
  if (item.notAfter) {
    try {
      rawNotAfterMs = parseTimestampInput(item.notAfter, 'notAfter').getTime();
    } catch {
      rawNotAfterMs = null;
    }
  }

  if (rawNotAfterMs === null) {
    return {
      rawNotAfterMs: null,
      effectiveNotAfterMs: null,
      onceAtMs,
      isLegacyEqual: false,
      isImpossibleWindow: false,
    };
  }

  const isImpossibleWindow = onceAtMs !== null && rawNotAfterMs < onceAtMs;
  const isLegacyEqual = onceAtMs !== null && rawNotAfterMs === onceAtMs;
  const grace = Math.max(0, Math.floor(legacyOnceEqualGraceMs));
  const effectiveNotAfterMs = isLegacyEqual ? rawNotAfterMs + grace : rawNotAfterMs;

  return {
    rawNotAfterMs,
    effectiveNotAfterMs,
    onceAtMs,
    isLegacyEqual,
    isImpossibleWindow,
  };
}

function matchesDay(parsed: ParsedSchedule, year: number, month1Based: number, day: number): boolean {
  const domMatch = parsed.daysOfMonth.has(day);
  const dow = new Date(Date.UTC(year, month1Based - 1, day)).getUTCDay();
  const dowMatch = parsed.daysOfWeek.has(dow);

  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowMatch;
  if (parsed.dowWildcard) return domMatch;
  // Standard Vixie cron: if both dom and dow are restricted, either match triggers.
  return domMatch || dowMatch;
}

/**
 * Computes the next Date strictly after `after` matching `schedule` (in `timezone` if specified,
 * otherwise in host local wall-clock time).
 * Returns `null` if no date matches within MAX_SEARCH_YEARS (e.g. Feb 31).
 */
export function getNextRunTime(
  schedule: string | ParsedSchedule,
  after: Date = new Date(),
  timezone?: string,
): Date | null {
  if (!(after instanceof Date) || Number.isNaN(after.getTime())) {
    throw new Error('Invalid reference date for getNextRunTime');
  }
  const tz = timezone?.trim() ? validateTimezone(timezone) : undefined;
  const parsed = typeof schedule === 'string' ? parseSchedule(schedule, after) : schedule;
  if (parsed.kind === 'once' && parsed.onceAt) {
    return parsed.onceAt.getTime() > after.getTime() ? new Date(parsed.onceAt.getTime()) : null;
  }

  // Strictly after `after`: advance to the start of the next whole minute.
  const startMs = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  let year: number;
  let month: number;
  let day: number;
  let hour: number;
  let minute: number;

  if (tz) {
    const wall = getZonedWallClock(startMs, tz);
    year = wall.year;
    month = wall.month;
    day = wall.day;
    hour = wall.hour;
    minute = wall.minute;
  } else {
    const cursor = new Date(startMs);
    year = cursor.getFullYear();
    month = cursor.getMonth() + 1; // 1..12
    day = cursor.getDate();
    hour = cursor.getHours();
    minute = cursor.getMinutes();
  }

  const maxYear = year + MAX_SEARCH_YEARS;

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

    let candidate: Date | null;
    if (tz) {
      candidate = zonedWallClockToUtcDate(year, month, day, hour, minute, tz, after.getTime());
    } else {
      const localCand = new Date(year, month - 1, day, hour, minute, 0, 0);
      // Guard against spring-forward DST gaps where local wall-clock skipped forward to a different hour/minute
      const exactWallClock =
        localCand.getFullYear() === year &&
        localCand.getMonth() + 1 === month &&
        localCand.getDate() === day &&
        localCand.getHours() === hour &&
        localCand.getMinutes() === minute;
      candidate = exactWallClock && localCand.getTime() > after.getTime() ? localCand : null;
    }

    if (!candidate) {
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
export function getNextRunTimes(
  schedule: string | ParsedSchedule,
  count: number,
  after: Date = new Date(),
  timezone?: string,
): Date[] {
  const parsed = typeof schedule === 'string' ? parseSchedule(schedule, after) : schedule;
  const results: Date[] = [];
  let ref = after;
  for (let i = 0; i < count; i += 1) {
    const next = getNextRunTime(parsed, ref, timezone);
    if (!next) break;
    results.push(next);
    ref = next;
  }
  return results;
}

export interface DueWindowInfo {
  firstDueAt: Date;
  latestDueAt: Date;
  multipleMissed: boolean;
}

/**
 * Finds the first and latest due slots strictly inside `(since, now]` in O(1) bounded work
 * even after long machine sleep or shutdowns.
 */
export function findDueWindow(
  schedule: string | ParsedSchedule,
  since: Date,
  now: Date,
  graceWindowMs: number,
  timezone?: string,
): DueWindowInfo | null {
  const parsed = typeof schedule === 'string' ? parseSchedule(schedule, since) : schedule;
  const firstDueAt = getNextRunTime(parsed, since, timezone);
  if (!firstDueAt || firstDueAt.getTime() > now.getTime()) {
    return null;
  }
  if (parsed.kind === 'once') {
    return { firstDueAt, latestDueAt: firstDueAt, multipleMissed: false };
  }

  const secondDue = getNextRunTime(parsed, firstDueAt, timezone);
  if (!secondDue || secondDue.getTime() > now.getTime()) {
    return { firstDueAt, latestDueAt: firstDueAt, multipleMissed: false };
  }

  // Multiple slots occurred in (since, now]. Binary-search the exact latest slot <= now in O(log T)
  // bounded calls so any cron cadence (*/10, 0 */3, daily, weekly, monthly) over any sleep duration
  // always identifies the exact latest slot without returning a stale secondDue.
  const nowMs = now.getTime();
  let bestMs = secondDue.getTime();
  let loMs = bestMs;
  let hiMs = nowMs;
  for (let i = 0; i < 32 && hiMs - loMs >= 60_000; i += 1) {
    const midMs = Math.floor((loMs + hiMs) / 2);
    const cand = getNextRunTime(parsed, new Date(midMs), timezone);
    if (cand && cand.getTime() <= nowMs) {
      if (cand.getTime() > bestMs) bestMs = cand.getTime();
      loMs = cand.getTime();
    } else {
      hiMs = midMs;
    }
  }
  // Final step forward in case one last slot lies strictly between bestMs and nowMs
  for (let i = 0; i < 4; i += 1) {
    const next = getNextRunTime(parsed, new Date(bestMs), timezone);
    if (!next || next.getTime() > nowMs) break;
    bestMs = next.getTime();
  }

  return {
    firstDueAt,
    latestDueAt: new Date(bestMs),
    multipleMissed: true,
  };
}

/**
 * Computes the effective next run instant for an automation definition, accounting for:
 * - `enabled === false` -> null
 * - `timezone` -> IANA timezone for recurring cron
 * - `notAfter` deadline -> null when past deadline, impossible window, or scheduled run exceeds it
 * - `nextRetryAt` -> takes precedence if earlier than the next regular schedule
 */
export function getEffectiveNextRunTime(
  item: {
    schedule: string;
    timezone?: string;
    enabled: boolean;
    notAfter?: string;
    nextRetryAt?: string;
    retryPolicy?: { deadlineIso?: string };
  },
  after: Date = new Date(),
  legacyOnceEqualGraceMs = 0,
): Date | null {
  if (!item.enabled) return null;

  const naInfo = resolveEffectiveNotAfterMs(item, legacyOnceEqualGraceMs);
  if (naInfo.isImpossibleWindow) {
    return null;
  }
  const notAfterMs = naInfo.effectiveNotAfterMs;
  if (notAfterMs !== null && after.getTime() > notAfterMs) {
    return null;
  }

  let scheduledNext: Date | null = null;
  try {
    const candidate = getNextRunTime(item.schedule, after, item.timezone);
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

export interface FindDueOptions {
  legacyOnceEqualGraceMs?: number;
}

/**
 * Pure helper for the scheduler loop: returns enabled automations
 * whose next run after `since` (clamped by `enabledAt`/`createdAt` when in `(since, now]`)
 * is <= `now` and within `notAfter` if set.
 */
export function findDueAutomations<
  T extends {
    schedule: string;
    timezone?: string;
    enabled: boolean;
    notAfter?: string;
    enabledAt?: string;
    createdAt?: string;
  },
>(
  automations: readonly T[],
  since: Date,
  now: Date,
  options: FindDueOptions = {},
): T[] {
  const due: T[] = [];
  const sinceMs = since.getTime();
  const nowMs = now.getTime();
  const legacyGraceMs = options.legacyOnceEqualGraceMs ?? 0;

  for (const item of automations) {
    if (!item.enabled) continue;
    const naInfo = resolveEffectiveNotAfterMs(item, legacyGraceMs);
    if (naInfo.isImpossibleWindow) continue;
    if (naInfo.effectiveNotAfterMs !== null && nowMs > naInfo.effectiveNotAfterMs) continue;

    let itemSince = since;
    const activationRaw = item.enabledAt ?? item.createdAt;
    if (activationRaw) {
      try {
        const activationMs = parseTimestampInput(activationRaw).getTime();
        if (activationMs > sinceMs && activationMs <= nowMs) {
          itemSince = new Date(activationMs);
        }
      } catch {
        // Ignore malformed activation timestamp
      }
    }

    try {
      const next = getNextRunTime(item.schedule, itemSince, item.timezone);
      if (next && next.getTime() <= nowMs) {
        due.push(item);
      }
    } catch {
      // Ignore corrupt schedule entries during tick evaluation
    }
  }
  return due;
}
