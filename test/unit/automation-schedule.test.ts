import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  findDueAutomations,
  getNextRunTime,
  getNextRunTimes,
  normalizeScheduleExpression,
  parseSchedule,
  validateSchedule,
} from '../../src/main/automation/schedule';

function local(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, ms = 0): Date {
  return new Date(year, month - 1, day, hour, minute, second, ms);
}

describe('automation schedule parser & next-run calculator', () => {
  it('normalizes hourly/daily/weekdays/weekly shorthands into 5-field cron', () => {
    assert.equal(normalizeScheduleExpression('hourly'), '0 * * * *');
    assert.equal(normalizeScheduleExpression('@hourly'), '0 * * * *');
    assert.equal(normalizeScheduleExpression('hourly:15'), '15 * * * *');
    assert.equal(normalizeScheduleExpression('daily'), '0 0 * * *');
    assert.equal(normalizeScheduleExpression('daily@05:30'), '30 5 * * *');
    assert.equal(normalizeScheduleExpression('daily 08:00'), '0 8 * * *');
    assert.equal(normalizeScheduleExpression('weekdays'), '0 9 * * 1-5');
    assert.equal(normalizeScheduleExpression('weekdays@08:30'), '30 8 * * 1-5');
    assert.equal(normalizeScheduleExpression('weekly'), '0 0 * * 0');
    assert.equal(normalizeScheduleExpression('weekly@mon:09:00'), '0 9 * * 1');
    assert.equal(normalizeScheduleExpression('weekly FRI 18:45'), '45 18 * * 5');
    assert.equal(normalizeScheduleExpression('weekly 7 06:15'), '15 6 * * 0');
  });

  it('handles exact-minute and sub-second boundary (strictly after reference)', () => {
    // One millisecond before 05:30 -> fires at 05:30 today
    const before = getNextRunTime('30 5 * * *', local(2026, 12, 2, 5, 29, 59, 999));
    assert.deepEqual(before, local(2026, 12, 2, 5, 30, 0, 0));

    // Exactly at 05:30:00.000 -> must advance to next day 05:30
    const exact = getNextRunTime('30 5 * * *', local(2026, 12, 2, 5, 30, 0, 0));
    assert.deepEqual(exact, local(2026, 12, 3, 5, 30, 0, 0));

    // 30 seconds past 05:30 -> next day 05:30
    const past = getNextRunTime('30 5 * * *', local(2026, 12, 2, 5, 30, 30, 0));
    assert.deepEqual(past, local(2026, 12, 3, 5, 30, 0, 0));
  });

  it('rolls over hour, midnight, and year boundaries cleanly', () => {
    // End of day rollover (23:59 -> 00:00 next day)
    assert.deepEqual(
      getNextRunTime('hourly', local(2026, 12, 2, 23, 59, 0)),
      local(2026, 12, 3, 0, 0, 0),
    );

    // Every 5 minutes crossing midnight
    assert.deepEqual(
      getNextRunTime('*/5 * * * *', local(2026, 12, 2, 23, 55, 0)),
      local(2026, 12, 3, 0, 0, 0),
    );

    // New Year's Eve rollover (2026-12-31 23:59:30 -> 2027-01-01 00:00)
    assert.deepEqual(
      getNextRunTime('daily', local(2026, 12, 31, 23, 59, 30)),
      local(2027, 1, 1, 0, 0, 0),
    );

    // Every 3 hours from 21:00 -> 00:00 next day
    assert.deepEqual(
      getNextRunTime('0 */3 * * *', local(2026, 12, 2, 21, 0, 0)),
      local(2026, 12, 3, 0, 0, 0),
    );
  });

  it('skips weekend for weekdays shorthand and handles weekly Sunday/Monday', () => {
    // 2026-12-04 is Friday; at 09:00 next weekday run is Monday 2026-12-07 09:00
    assert.deepEqual(
      getNextRunTime('weekdays', local(2026, 12, 4, 9, 0, 0)),
      local(2026, 12, 7, 9, 0, 0),
    );

    // 2026-12-05 is Saturday -> Monday 2026-12-07 08:30
    assert.deepEqual(
      getNextRunTime('weekdays@08:30', local(2026, 12, 5, 10, 0, 0)),
      local(2026, 12, 7, 8, 30, 0),
    );

    // Weekly default is Sunday 00:00: from Wednesday 2026-12-02 -> Sunday 2026-12-06 00:00
    assert.deepEqual(
      getNextRunTime('weekly', local(2026, 12, 2, 12, 0, 0)),
      local(2026, 12, 6, 0, 0, 0),
    );
  });

  it('handles month-end (30/31 days) and leap year Feb 29 boundaries', () => {
    // 31st of month: after Jan 31 00:00, skips Feb -> Mar 31 00:00
    assert.deepEqual(
      getNextRunTime('0 0 31 * *', local(2026, 1, 31, 0, 0, 0)),
      local(2026, 3, 31, 0, 0, 0),
    );

    // 30th of month: after Jan 30 00:00, skips Feb -> Mar 30 00:00
    assert.deepEqual(
      getNextRunTime('0 0 30 * *', local(2026, 1, 30, 0, 0, 0)),
      local(2026, 3, 30, 0, 0, 0),
    );

    // Leap day Feb 29: from Dec 2026 -> 2028-02-29 00:00, then -> 2032-02-29 00:00
    const nextLeap = getNextRunTime('0 0 29 2 *', local(2026, 12, 2, 0, 0, 0));
    assert.deepEqual(nextLeap, local(2028, 2, 29, 0, 0, 0));

    const followingLeap = getNextRunTime('0 0 29 2 *', local(2028, 2, 29, 0, 0, 0));
    assert.deepEqual(followingLeap, local(2032, 2, 29, 0, 0, 0));

    // Impossible date Feb 31 -> null
    assert.equal(getNextRunTime('0 0 31 2 *', local(2026, 1, 1, 0, 0, 0)), null);
  });

  it('supports lists, ranges, steps, month/day names, Sunday=7, and Vixie OR semantics', () => {
    const parsed = parseSchedule('5/20 9-17/2 * JAN,DEC SUN,7');
    assert.deepEqual([...parsed.minutes], [5, 25, 45]);
    assert.deepEqual([...parsed.hours], [9, 11, 13, 15, 17]);
    assert.deepEqual([...parsed.months], [1, 12]);
    assert.deepEqual([...parsed.daysOfWeek], [0]);

    // Step expansion on dayOfWeek uses canonical max=6 (1/2 -> Mon,Wed,Fri; does not wrap to Sun via 7)
    const steppedDow = parseSchedule('0 9 * * 1/2');
    assert.deepEqual([...steppedDow.daysOfWeek], [1, 3, 5]);
    // Explicit range ending at 7 still includes Sunday
    const explicitSunRange = parseSchedule('0 9 * * 5-7');
    assert.deepEqual([...explicitSunRange.daysOfWeek], [5, 6, 0]);

    // Both dom=15 and dow=1 (Monday) restricted -> matches EITHER 15th OR Monday.
    // 2026-12-07 is Monday; 2026-12-14 is Monday; 2026-12-15 is Tuesday (15th).
    const runs = getNextRunTimes('0 9 15 * 1', 3, local(2026, 12, 6, 0, 0, 0));
    assert.deepEqual(runs, [
      local(2026, 12, 7, 9, 0, 0),
      local(2026, 12, 14, 9, 0, 0),
      local(2026, 12, 15, 9, 0, 0),
    ]);
  });

  it('rejects invalid cron and shorthand expressions', () => {
    const bad = [
      '',
      '   ',
      '* * * *',
      '* * * * * *',
      '60 * * * *',
      '* 24 * * *',
      '* * 0 * *',
      '* * 32 * *',
      '* * * 13 *',
      '* * * * 8',
      '*/0 * * * *',
      '10-5 * * * *',
      'daily@25:00',
      'daily@05:5',
      'hourly:75',
      'weekly@funday:09:00',
      'not-a-schedule',
    ];
    for (const expr of bad) {
      const check = validateSchedule(expr);
      assert.equal(check.valid, false, `Expected "${expr}" to be rejected`);
    }
  });

  it('findDueAutomations returns only enabled items due within (since, now]', () => {
    const defs = [
      { id: 'due', schedule: '30 5 * * *', enabled: true },
      { id: 'disabled-due', schedule: '30 5 * * *', enabled: false },
      { id: 'later', schedule: '0 6 * * *', enabled: true },
      { id: 'already-passed', schedule: '0 5 * * *', enabled: true },
    ];
    const due = findDueAutomations(defs, local(2026, 12, 2, 5, 15, 0), local(2026, 12, 2, 5, 30, 0));
    assert.deepEqual(
      due.map((d) => d.id),
      ['due'],
    );
  });
});
