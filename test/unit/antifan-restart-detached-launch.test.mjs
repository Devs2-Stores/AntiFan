/**
 * Verifies the detached launch contract of `scripts/antifan-restart.ps1` on Windows:
 * 1. The script parses with zero PowerShell AST errors and launches both the quit-request
 *    helper and the relaunch wrapper through CIM `Win32_Process.Create` (`Start-DetachedProcess`),
 *    with no remaining `Start-Process` calls in executable code.
 * 2. Launching via CIM `Win32_Process.Create` from inside a `KILL_ON_JOB_CLOSE` Job Object
 *    escapes the caller's job (whereas `Start-Process` is terminated when the job handle closes),
 *    runs under `WmiPrvSE.exe` in an interactive session, and drops caller `ANTIFAN_*`/`ELECTRON_*` vars.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = path.join(repo, 'scripts', 'antifan-restart.ps1');
const require = createRequire(path.join(repo, 'package.json'));

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

const cleanupPids = new Set();
const cleanupDirs = [];

after(() => {
  for (const pid of cleanupPids) {
    if (pid && isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
  for (const dir of cleanupDirs) {
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      }
    }
  }
});

describe('antifan-restart detached launch', () => {
  it('parses scripts/antifan-restart.ps1 cleanly and routes both quit-request and relaunch through CIM Win32_Process.Create', () => {
    const parseCmd = [
      '$errs = $null; $toks = $null;',
      `[void][System.Management.Automation.Language.Parser]::ParseFile('${script.replace(/'/g, "''")}', [ref]$toks, [ref]$errs);`,
      'Write-Output $errs.Count;',
      'if ($errs.Count -gt 0) { $errs | ForEach-Object { $_.Message } | Write-Error; exit 1 }',
    ].join(' ');
    const parseOut = execFileSync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', parseCmd],
      { cwd: repo, encoding: 'utf8', timeout: 60_000 }
    );
    assert.equal(parseOut.trim(), '0');

    const source = fs.readFileSync(script, 'utf8');
    const codeLines = source
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');

    assert.match(codeLines, /function Start-DetachedProcess/);
    assert.match(codeLines, /Invoke-CimMethod\s+-Namespace\s+'root\/cimv2'\s+-ClassName\s+'Win32_Process'\s+-MethodName\s+'Create'/);
    assert.match(codeLines, /Start-DetachedProcess\s+-CommandLine\s+\$quitCmd\b/);
    assert.match(codeLines, /Start-DetachedProcess\s+-CommandLine\s+\$relaunchCmd\b/);
    assert.doesNotMatch(codeLines, /\bStart-Process\b/);
  });

  it(
    'escapes a KILL_ON_JOB_CLOSE Job Object and drops caller ANTIFAN_*/ELECTRON_* env via Win32_Process.Create',
    { skip: process.platform !== 'win32' },
    () => {
      const koffi = require('koffi');
      const k32 = koffi.load('kernel32.dll');

      const CreateJobObjectW = k32.func('void* __stdcall CreateJobObjectW(void* attr, str16 name)');
      const SetInformationJobObject = k32.func('bool __stdcall SetInformationJobObject(void* hJob, int cls, void* info, uint32 len)');
      const CreateProcessW = k32.func('bool __stdcall CreateProcessW(str16 app, str16 cmd, void* pa, void* ta, bool inherit, uint32 flags, void* env, str16 cwd, void* si, _Out_ uint8* pi)');
      const AssignProcessToJobObject = k32.func('bool __stdcall AssignProcessToJobObject(void* hJob, void* hProc)');
      const ResumeThread = k32.func('uint32 __stdcall ResumeThread(void* hThread)');
      const WaitForSingleObject = k32.func('uint32 __stdcall WaitForSingleObject(void* h, uint32 ms)');
      const OpenProcess = k32.func('void* __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)');
      const IsProcessInJob = k32.func('bool __stdcall IsProcessInJob(void* p, void* j, _Out_ bool* res)');
      const CloseHandle = k32.func('bool __stdcall CloseHandle(void* h)');

      const expDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-detached-test-'));
      cleanupDirs.push(expDir);

      const childPs = path.join(expDir, 'child.ps1');
      const runnerPs = path.join(expDir, 'runner.ps1');
      const pidsFile = path.join(expDir, 'pids.json');
      const envFile = path.join(expDir, 'env.json');

      fs.writeFileSync(
        childPs,
        [
          'param([string]$OutFile)',
          '@{ pid = $PID; antifan = $env:ANTIFAN_TEST_LEAK; electron = $env:ELECTRON_TEST_LEAK } | ConvertTo-Json -Compress | Set-Content -Path $OutFile -Encoding UTF8',
          'Start-Sleep -Seconds 60',
        ].join('\r\n'),
        'utf8'
      );

      fs.writeFileSync(
        runnerPs,
        [
          'param([string]$ExpDir, [string]$ChildScript, [string]$EnvOutFile, [string]$PidsFile)',
          '$ErrorActionPreference = "Stop"',
          '$env:ANTIFAN_TEST_LEAK = "caller-secret"',
          '$env:ELECTRON_TEST_LEAK = "caller-secret"',
          '$oldProc = Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoProfile","-WindowStyle","Hidden","-Command","Start-Sleep -Seconds 60") -WindowStyle Hidden -PassThru',
          '$startup = New-CimInstance -Namespace "root/cimv2" -ClassName "Win32_ProcessStartup" -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
          '$childCmd = "`"$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$ChildScript`" `"$EnvOutFile`""',
          '$newRes = Invoke-CimMethod -Namespace "root/cimv2" -ClassName "Win32_Process" -MethodName "Create" -Arguments @{ CommandLine = $childCmd; CurrentDirectory = $ExpDir; ProcessStartupInformation = $startup }',
          'if ($newRes.ReturnValue -ne 0) { throw "Win32_Process.Create failed: $($newRes.ReturnValue)" }',
          '@{ runnerPid = $PID; oldPid = [int]$oldProc.Id; newPid = [int]$newRes.ProcessId } | ConvertTo-Json -Compress | Set-Content -Path $PidsFile -Encoding UTF8',
        ].join('\r\n'),
        'utf8'
      );

      let hJob = null;
      let hProc = null;
      let hThread = null;
      let oldPid = 0;
      let newPid = 0;
      let runnerPid = 0;

      try {
        hJob = CreateJobObjectW(null, null);
        assert.ok(hJob, 'CreateJobObjectW must return a handle');

        const info = Buffer.alloc(144);
        info.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        assert.equal(SetInformationJobObject(hJob, 9, info, 144), true);

        const si = Buffer.alloc(104);
        si.writeUInt32LE(104, 0);
        const pi = Buffer.alloc(24);
        const psExe = `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
        const cmd = `"${psExe}" -NoProfile -ExecutionPolicy Bypass -File "${runnerPs}" -ExpDir "${expDir}" -ChildScript "${childPs}" -EnvOutFile "${envFile}" -PidsFile "${pidsFile}"`;
        assert.equal(CreateProcessW(psExe, cmd, null, null, false, 0x4 | 0x08000000, null, expDir, si, pi), true);

        hProc = koffi.decode(pi, 0, 'void*');
        hThread = koffi.decode(pi, 8, 'void*');
        runnerPid = pi.readUInt32LE(16);
        cleanupPids.add(runnerPid);

        assert.equal(AssignProcessToJobObject(hJob, hProc), true);
        ResumeThread(hThread);
        assert.equal(WaitForSingleObject(hProc, 30_000), 0);

        for (let i = 0; i < 50; i++) {
          if (fs.existsSync(pidsFile) && fs.existsSync(envFile)) break;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
        }
        assert.equal(fs.existsSync(pidsFile), true, 'pids.json must be written by runner');
        assert.equal(fs.existsSync(envFile), true, 'env.json must be written by CIM child');

        const pids = JSON.parse(fs.readFileSync(pidsFile, 'utf8').replace(/^\uFEFF/, ''));
        oldPid = pids.oldPid;
        newPid = pids.newPid;
        cleanupPids.add(oldPid);
        cleanupPids.add(newPid);

        assert.equal(isAlive(oldPid), true);
        assert.equal(isAlive(newPid), true);

        const hOld = OpenProcess(0x1000, false, oldPid);
        const hNew = OpenProcess(0x1000, false, newPid);
        const oldInJob = [false];
        const newInJob = [false];
        const newInAnyJob = [false];
        if (hOld) {
          IsProcessInJob(hOld, hJob, oldInJob);
          CloseHandle(hOld);
        }
        if (hNew) {
          IsProcessInJob(hNew, hJob, newInJob);
          IsProcessInJob(hNew, null, newInAnyJob);
          CloseHandle(hNew);
        }
        assert.equal(oldInJob[0], true);
        assert.equal(newInJob[0], false);
        assert.equal(newInAnyJob[0], false);

        const parentInfo = JSON.parse(
          execFileSync(
            'powershell',
            [
              '-NoProfile',
              '-Command',
              `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${newPid}"; $pp = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)"; @{ parent = $pp.Name; sessionId = [int]$p.SessionId } | ConvertTo-Json -Compress`,
            ],
            { encoding: 'utf8', timeout: 30_000 }
          ).trim()
        );
        assert.equal(parentInfo.parent, 'WmiPrvSE.exe');
        assert.ok(parentInfo.sessionId > 0);

        assert.equal(CloseHandle(hJob), true);
        hJob = null;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);

        assert.equal(isAlive(oldPid), false, 'Start-Process child must die when KILL_ON_JOB_CLOSE handle closes');
        assert.equal(isAlive(newPid), true, 'CIM Win32_Process.Create child must survive job close');

        const envPayload = JSON.parse(fs.readFileSync(envFile, 'utf8').replace(/^\uFEFF/, ''));
        assert.equal(envPayload.antifan, null);
        assert.equal(envPayload.electron, null);
      } finally {
        for (const pid of [oldPid, newPid, runnerPid]) {
          if (pid && isAlive(pid)) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {}
          }
        }
        if (hThread) CloseHandle(hThread);
        if (hProc) CloseHandle(hProc);
        if (hJob) CloseHandle(hJob);
      }
    }
  );
});
