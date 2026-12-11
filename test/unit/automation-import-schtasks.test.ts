import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  convertSchtaskSchedule,
  importSchtasks,
  parseSchtasksCsv,
} from '../../src/main/automation/import-schtasks';
import { AutomationStore } from '../../src/main/automation/store';

const SAMPLE_SCHTASKS_CSV = [
  '"HostName","TaskName","Next Run Time","Status","Logon Mode","Last Run Time","Last Result","Author","Task To Run","Start In","Comment","Scheduled Task State","Idle Time","Power Management","Run As User","Delete Task If Not Rescheduled","Stop Task If Runs X Hours and X Mins","Schedule","Schedule Type","Start Time","Start Date","End Date","Days","Months","Repeat: Every","Repeat: Until: Time","Repeat: Until: Duration","Repeat: Stop If Still Running"',
  // 1. At logon -> skipped
  '"DESKTOP-TEST","\\Gac Automation 24x7","N/A","Running","Interactive only","12/2/2026 8:00:00 AM","0","Admin","wscript.exe //B //Nologo "E:\\Work\\apps\\Gác Studio\\scripts\\pc\\automation-service.vbs"","E:\\Work\\apps\\Gác Studio\\scripts\\pc","24x7 daemon","Enabled","Disabled","","Admin","Disabled","Disabled","N/A","At logon time","N/A","N/A","N/A","N/A","N/A","N/A","N/A","N/A","N/A"',
  // 2. Minute repeat with Vietnamese path and spaces + unescaped Windows quotes
  '"DESKTOP-TEST","\\Gac muagi","N/A","Disabled","Interactive only","11/14/2026 11:12:13 PM","0","Admin","C:\\Program Files\\Python312\\python.exe -X utf8 "E:\\Work\\Gác Studio\\kho dữ liệu\\supervise_taphoa.py" --interval 120","E:\\Work\\Gác Studio\\kho dữ liệu","N/A","Disabled","Disabled","","Admin","Disabled","Disabled","N/A","One Time Only, Minute ","6:42:12 PM","11/14/2026","N/A","N/A","N/A","0 Hour(s), 5 Minute(s)","None","Disabled","Disabled"',
  // 3. Hourly repeat (every 3 hours) with Vietnamese path
  '"DESKTOP-TEST","\\Gac photo measure","N/A","Disabled","Interactive only","12/2/2026 2:00:01 PM","0","Admin","C:\\Python312\\python.exe -X utf8 -m gacstudio photo measure","E:\\Work\\apps\\Gác Studio\\core","measure","Disabled","Disabled","","Admin","Disabled","00:15:00","N/A","One Time Only, Hourly ","11:00:00 AM","11/26/2026","N/A","N/A","N/A","3 Hour(s), 0 Minute(s)","None","Disabled","Disabled"',
  // 4. Daily with leading unescaped quote inside Task To Run (real schtasks quirk)
  '"DESKTOP-TEST","\\Gac music trend","12/3/2026 5:30:00 AM","Ready","Interactive only","12/2/2026 5:30:01 AM","0","DESKTOP-TEST\\Admin",""C:\\Users\\Admin\\.venvs\\vieneu\\Scripts\\pythonw.exe" "E:\\Work\\Dự Án Tiếng Việt\\musictrend_job.py" --log","N/A","N/A","Enabled","Disabled","","Admin","Disabled","01:00:00","N/A","Daily ","5:30:00 AM","11/9/2026","N/A","Every 1 day(s)","N/A","Disabled","Disabled","Disabled","Disabled"',
  // 5. Multi-trigger Daily task with trailing \. in Start In
  '"DESKTOP-TEST","\\Gac photo schedule","N/A","Disabled","Interactive only","12/2/2026 7:30:01 AM","1","Admin","C:\\Python312\\python.exe -X utf8 -m gacstudio photo run-all","E:\\Work\\apps\\Gác Studio\\core\\.","daily 1","Disabled","Disabled","","Admin","Disabled","72:00:00","N/A","Daily ","1:00:00 AM","11/27/2026","N/A","Every 1 day(s)","N/A","Disabled","Disabled","Disabled","Disabled"',
  '"DESKTOP-TEST","\\Gac photo schedule","N/A","Disabled","Interactive only","12/2/2026 7:30:01 AM","1","Admin","C:\\Python312\\python.exe -X utf8 -m gacstudio photo run-all","E:\\Work\\apps\\Gác Studio\\core\\.","daily 2","Disabled","Disabled","","Admin","Disabled","72:00:00","N/A","Daily ","7:30:00 AM","11/27/2026","N/A","Every 1 day(s)","N/A","Disabled","Disabled","Disabled","Disabled"',
  // 6. One-shot task (One Time Only without repeat) -> skipped
  '"DESKTOP-TEST","\\Gac one shot ship","N/A","Ready","Interactive only","N/A","0","Admin","python.exe ship.py","E:\\Work\\gac-studio-link\\core","one shot","Enabled","Disabled","","Admin","Disabled","Disabled","N/A","One Time Only","6:45:05 PM","12/2/2026","N/A","N/A","N/A","Disabled","Disabled","Disabled","Disabled"',
  // 7. Multiple actions placeholder -> skipped
  '"DESKTOP-TEST","\\Gac YT tracker","N/A","Ready","Interactive only","N/A","0","Admin","Multiple actions","Multiple actions","multi","Enabled","Disabled","","Admin","Disabled","Disabled","N/A","One Time Only, Hourly ","2:41:00 PM","12/1/2026","N/A","N/A","N/A","6 Hour(s), 0 Minute(s)","None","Disabled","Disabled"',
  // 8. Unrelated non-Gac task -> excluded by --filter "Gac"
  '"DESKTOP-TEST","\\Other Backup Daily","N/A","Ready","Interactive only","N/A","0","Admin","cmd /c echo backup","C:\\Backup","other","Enabled","Disabled","","Admin","Disabled","Disabled","N/A","Daily ","2:00:00 AM","12/1/2026","N/A","Every 1 day(s)","N/A","Disabled","Disabled","Disabled","Disabled"',
].join('\r\n');

function makeTempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-import-schtasks-'));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

describe('import-schtasks CSV parser and converter', () => {
  it('parses Windows schtasks CSV rows with Vietnamese paths, spaces, and unescaped internal quotes', () => {
    const rows = parseSchtasksCsv(`\uFEFF${SAMPLE_SCHTASKS_CSV}`);
    assert.equal(rows.length, 9);

    const muagi = rows.find((r) => r.taskName === 'Gac muagi');
    assert.ok(muagi);
    assert.equal(
      muagi.taskToRun,
      'C:\\Program Files\\Python312\\python.exe -X utf8 "E:\\Work\\Gác Studio\\kho dữ liệu\\supervise_taphoa.py" --interval 120',
    );
    assert.equal(muagi.startIn, 'E:\\Work\\Gác Studio\\kho dữ liệu');

    const trend = rows.find((r) => r.taskName === 'Gac music trend');
    assert.ok(trend);
    assert.equal(
      trend.taskToRun,
      '"C:\\Users\\Admin\\.venvs\\vieneu\\Scripts\\pythonw.exe" "E:\\Work\\Dự Án Tiếng Việt\\musictrend_job.py" --log',
    );
  });

  it('converts minute, hourly, daily, and weekly schedules and skips At logon / one-shot', () => {
    assert.deepEqual(
      convertSchtaskSchedule({
        scheduleType: 'One Time Only, Minute ',
        startTime: '6:42:12 PM',
        days: 'N/A',
        repeatEvery: '0 Hour(s), 5 Minute(s)',
      }),
      { ok: true, schedule: '*/5 * * * *' },
    );

    assert.deepEqual(
      convertSchtaskSchedule({
        scheduleType: 'One Time Only, Hourly ',
        startTime: '11:00:00 AM',
        days: 'N/A',
        repeatEvery: '3 Hour(s), 0 Minute(s)',
      }),
      { ok: true, schedule: '0 */3 * * *' },
    );

    const daily = convertSchtaskSchedule({
      scheduleType: 'Daily ',
      startTime: '5:30:00 AM',
      days: 'Every 1 day(s)',
      repeatEvery: 'Disabled',
    });
    assert.equal(daily.ok, true);
    if (daily.ok) assert.equal(daily.schedule, '30 5 * * *');

    const weekly = convertSchtaskSchedule({
      scheduleType: 'Weekly',
      startTime: '08:15:00',
      days: 'MON, WED, FRI',
      repeatEvery: 'Disabled',
    });
    assert.equal(weekly.ok, true);
    if (weekly.ok) assert.equal(weekly.schedule, '15 8 * * 1,3,5');

    const logon = convertSchtaskSchedule({
      scheduleType: 'At logon time',
      startTime: 'N/A',
      days: 'N/A',
      repeatEvery: 'N/A',
    });
    assert.equal(logon.ok, false);
    if (!logon.ok) assert.match(logon.reason, /Unsupported trigger/i);

    const oneShot = convertSchtaskSchedule({
      scheduleType: 'One Time Only',
      startTime: '6:45:05 PM',
      days: 'N/A',
      repeatEvery: 'Disabled',
    });
    assert.equal(oneShot.ok, false);
    if (!oneShot.ok) assert.match(oneShot.reason, /One-shot/i);
  });

  it('imports filtered tasks with enabled:false, honors --dry-run, and is idempotent on repeat runs', () => {
    const root = makeTempRoot();
    try {
      const store = new AutomationStore(root);

      // Dry run does not persist anything
      const dry = importSchtasks(store, {
        csvText: SAMPLE_SCHTASKS_CSV,
        filter: 'Gac',
        dryRun: true,
      });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.imported.length, 5, 'muagi + photo measure + music trend + 2x photo schedule');
      assert.equal(dry.skipped.length, 3, 'Automation 24x7 (At logon) + one shot ship + Multiple actions');
      assert.equal(store.list().length, 0);

      // Real import persists all 5 as enabled:false
      const real = importSchtasks(store, {
        csvText: SAMPLE_SCHTASKS_CSV,
        filter: 'Gac',
        dryRun: false,
      });
      assert.equal(real.imported.length, 5);
      assert.equal(real.skipped.length, 3);
      assert.ok(real.skipped.some((s) => s.taskName === 'Gac YT tracker' && /Multiple actions/i.test(s.reason)));

      const persisted = store.list();
      assert.equal(persisted.length, 5);
      for (const item of persisted) {
        assert.equal(item.enabled, false, `imported automation "${item.id}" must default to enabled:false`);
      }

      const muagi = store.get('gac-muagi');
      assert.ok(muagi);
      assert.equal(muagi.schedule, '*/5 * * * *');
      assert.equal(muagi.cwd, 'E:\\Work\\Gác Studio\\kho dữ liệu');

      const photoMeasure = store.get('gac-photo-measure');
      assert.ok(photoMeasure);
      assert.equal(photoMeasure.schedule, '0 */3 * * *');
      assert.equal(photoMeasure.cwd, 'E:\\Work\\apps\\Gác Studio\\core');

      const musicTrend = store.get('gac-music-trend');
      assert.ok(musicTrend);
      assert.equal(musicTrend.schedule, '30 5 * * *');
      assert.equal(musicTrend.cwd, undefined);

      const sched1 = persisted.find((a) => a.name === 'Gac photo schedule (01:00)');
      const sched2 = persisted.find((a) => a.name === 'Gac photo schedule (07:30)');
      assert.ok(sched1 && sched2);
      assert.equal(sched1.schedule, '0 1 * * *');
      assert.equal(sched2.schedule, '30 7 * * *');
      assert.equal(sched1.cwd, 'E:\\Work\\apps\\Gác Studio\\core');

      // Second run skips already imported ids instead of creating duplicates
      const second = importSchtasks(store, {
        csvText: SAMPLE_SCHTASKS_CSV,
        filter: 'Gac',
        dryRun: false,
      });
      assert.equal(second.imported.length, 0);
      assert.equal(second.skipped.length, 8);
      assert.equal(store.list().length, 5);
    } finally {
      cleanupDir(root);
    }
  });
});
