/**
 * A restart script ends the live app through the single-instance handoff, the one channel
 * that needs no credential. The quit flag must be honoured even when the process has no
 * live shell, so the check has to sit before the handler's early return.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  FORCE_QUIT_REQUEST_ARGUMENT,
  QUIT_REQUEST_ARGUMENT,
  QUIT_RESTART_ARGUMENT,
  isQuitRequestArgv,
  quitRequestMode,
  quitRequestRestart,
} from '../../../src/main/browser/single-instance-lock';

const root = fs.existsSync(path.join(process.cwd(), 'src')) ? process.cwd() : path.resolve(__dirname, '..', '..', '..');

describe('isQuitRequestArgv', () => {
  it('matches the exact flag anywhere in the argument list', () => {
    assert.equal(isQuitRequestArgv(['electron.exe', 'E:\\Work\\apps\\AntiFan', '--allow-eval', '--antifan-quit-request']), true);
    assert.equal(isQuitRequestArgv([QUIT_REQUEST_ARGUMENT]), true);
  });

  it('rejects look-alikes and ordinary launches', () => {
    assert.equal(isQuitRequestArgv(['electron.exe', '--antifan-quit-request=1']), false);
    assert.equal(isQuitRequestArgv([FORCE_QUIT_REQUEST_ARGUMENT]), false);
    assert.equal(isQuitRequestArgv(['electron.exe', '--antifan-quit']), false);
    assert.equal(isQuitRequestArgv(['electron.exe', 'https://example.com/--antifan-quit-request']), false);
    assert.equal(isQuitRequestArgv(['electron.exe', 'E:\\Work\\apps\\AntiFan', '--allow-eval']), false);
    assert.equal(isQuitRequestArgv([]), false);
    assert.equal(isQuitRequestArgv(undefined), false);
  });

  it('classifies graceful and force quit request flags via quitRequestMode', () => {
    assert.equal(quitRequestMode(['electron.exe', QUIT_REQUEST_ARGUMENT]), 'graceful');
    assert.equal(quitRequestMode(['electron.exe', FORCE_QUIT_REQUEST_ARGUMENT]), 'force');
    assert.equal(quitRequestMode(['electron.exe', QUIT_REQUEST_ARGUMENT, FORCE_QUIT_REQUEST_ARGUMENT]), 'force');
    assert.equal(quitRequestMode(['electron.exe', '--antifan-force-quit-request=1']), null);
    assert.equal(quitRequestMode(['electron.exe', '--allow-eval']), null);
    assert.equal(quitRequestMode(undefined), null);
  });

  it('reads the restart flag only on a graceful quit request', () => {
    assert.equal(quitRequestRestart(['electron.exe', QUIT_REQUEST_ARGUMENT, QUIT_RESTART_ARGUMENT]), true);
    assert.equal(quitRequestRestart(['electron.exe', QUIT_REQUEST_ARGUMENT]), false);
    assert.equal(quitRequestMode([QUIT_RESTART_ARGUMENT]), null);
    assert.equal(quitRequestRestart(['electron.exe', QUIT_RESTART_ARGUMENT]), false, 'the flag alone is no quit');
    assert.equal(quitRequestRestart(['electron.exe', FORCE_QUIT_REQUEST_ARGUMENT, QUIT_RESTART_ARGUMENT]), false);
    assert.equal(quitRequestRestart([QUIT_REQUEST_ARGUMENT, QUIT_RESTART_ARGUMENT, FORCE_QUIT_REQUEST_ARGUMENT]), false);
    assert.equal(quitRequestRestart(['electron.exe', QUIT_REQUEST_ARGUMENT, `${QUIT_RESTART_ARGUMENT}=1`]), false);
    assert.equal(quitRequestRestart(undefined), false);
  });
});

describe('second-instance quit request wiring', () => {
  const index = fs.readFileSync(path.join(root, 'src', 'main', 'index.ts'), 'utf8');
  const handlerStart = index.indexOf("app.on('second-instance'");
  assert.ok(handlerStart > 0, 'index.ts must install a second-instance handler');
  const handler = index.slice(handlerStart, handlerStart + 2500);

  it('checks the quit flag before the no-live-shell early return', () => {
    const forceCheck = handler.indexOf("quitRequestMode(commandLine) === 'force'");
    const quitCheck = handler.indexOf('isQuitRequestArgv(commandLine)');
    const earlyReturn = handler.indexOf('if (shells.length === 0) return;');
    assert.ok(forceCheck > 0, 'the handler must test force quit requests');
    assert.ok(quitCheck > 0, 'the handler must test isQuitRequestArgv(commandLine)');
    assert.ok(earlyReturn > 0, 'the no-shell early return must still exist');
    assert.ok(forceCheck < earlyReturn, 'the force-quit flag has to be handled before the early return');
    assert.ok(quitCheck < earlyReturn, 'the quit flag has to be handled before the early return');
    assert.ok(forceCheck < quitCheck, 'the force-quit flag must take precedence over graceful quit when both flags are supplied');
  });

  it('quits through the shared quit path with its own origin', () => {
    assert.match(
      handler,
      /requestApplicationQuit\('second-instance-quit', \{\s*idleReleaseMinutes: quitIdleMinutes\(commandLine\),\s*restart: quitRequestRestart\(commandLine\),?\s*\}\)/
    );
    assert.match(handler, /requestApplicationQuit\('second-instance-force-quit',\s*\{\s*force:\s*true\s*\}\)/);
  });

  it('logs structured refusal details in window-close.incomplete and quit.outcome', () => {
    assert.match(index, /recordLifecycleEvent\('window-close\.incomplete',[\s\S]{0,600}?refusalDetails:/);
    assert.match(index, /recordLifecycleEvent\('quit\.outcome',[\s\S]{0,600}?refusals:/);
  });
});

describe('antifan-restart.ps1', () => {
  const script = fs.readFileSync(path.join(root, 'scripts', 'antifan-restart.ps1'), 'utf8');

  it('refuses a stale build unless told otherwise', () => {
    assert.match(script, /BUILD_STALE/);
    assert.match(script, /\$AllowStale/);
    assert.match(script, /\.compiled\\src\\main\\index\.js/);
  });

  it('sends the quit flag through the launcher, not the bridge', () => {
    assert.match(script, /--antifan-quit-request/);
    assert.doesNotMatch(script, /antifan\.quit/);
    assert.doesNotMatch(script, /bridge\.json/);
  });

  it('stops the process by force only when the caller passes -Force', () => {
    const forceStops = script.match(/Stop-Process/g) ?? [];
    assert.equal(forceStops.length, 1, 'exactly one forced stop exists');
    const stopIndex = script.indexOf('Stop-Process');
    const guard = script.lastIndexOf('if (-not $Force)', stopIndex);
    assert.ok(guard > 0 && guard < stopIndex, 'the forced stop sits behind the -Force guard');
  });

  it('follows the process after the one forced stop instead of judging after a fixed sleep', () => {
    const stopIndex = script.indexOf('Stop-Process');
    const alive = script.lastIndexOf('MAIN_STILL_ALIVE');
    assert.ok(alive > stopIndex, 'MAIN_STILL_ALIVE is still reported, after the stop');
    const between = script.slice(stopIndex, alive);
    assert.match(between, /\$ForceExitWaitSeconds/, 'the wait window is a named parameter');
    assert.match(between, /while \(\(Get-Process -Id \$mainPid[^\n]*\) -and \(Get-Date\) -lt \$exitDeadline\)/, 'the process is polled until the deadline');
    assert.match(between, /Start-Sleep -Milliseconds 500/);
    assert.doesNotMatch(between, /Start-Sleep -Seconds/, 'no fixed sleep decides the outcome');
    assert.match(script, /\[int\]\$ForceExitWaitSeconds = 20/);
  });

  it('prints the refused quit reasons from the journal rows this request wrote', () => {
    assert.match(script, /'quit\.outcome'/);
    assert.match(script, /'close-refusal\.presented'/);
    for (const field of ['haltedBy', 'closedShells', 'survivingShells', 'auxiliaries', 'reasons']) {
      assert.ok(script.includes(`$outcome.${field}`) || script.includes(`$refusal.${field}`), `the script prints ${field}`);
    }
    // A row from an earlier session or another process would blame the wrong quit.
    assert.match(script, /\$_\.pid -eq \$OwnerPid -and \$_\.ts -ge \$SinceMs/);
    const diagnostics = script.indexOf('Write-QuitDiagnostics -OwnerPid');
    const refusedExit = script.indexOf('QUIT_NOT_COMPLETED');
    assert.ok(diagnostics > 0 && diagnostics < refusedExit, 'the reasons are printed before the refused quit exits');
  });
});
