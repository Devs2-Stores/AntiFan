import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/antifan-restart.ps1', import.meta.url));

test('only app launches count as second instances, not Electron-as-Node helper entrypoints', { skip: process.platform !== 'win32' }, () => {
  const root = 'E:/Work Folder/apps/AntiFan';
  const exe = `"${root}/node_modules/electron/dist/electron.exe"`;
  const main = `${exe} "${root}" --allow-eval`;
  const cases = [
    [main, true], [main.replaceAll('/', '\\'), true],
    [`${main} --open "${root}/scripts/leader/leader-wake.mjs"`, true],
    [`${exe} "${root}/main.cjs"`, true],
    [main.replaceAll('/AntiFan', '/AntiFan-WebHub'), false],
    [`${exe} --type=renderer`, false],
    [`${exe} "${root}/scripts/leader/leader-wake.mjs" --watch`, false],
    [`${exe} "${root}/scripts/leader/close-worker.mjs"`.replaceAll('/', '\\'), false],
    [`${exe} "${root}/scripts/antifan-core.cjs" stats`, false],
    [`${exe} --no-warnings "${root}/scripts/antifan-omp-mcp.cjs"`, false],
    [`${exe} "C:/Temp/daemon-entry.js"`, false],
    [`${exe} "C:/Temp/node-helper.js"`, false],
  ];
  // Extract just the predicate. Never dot-source or run the restarter, inspect processes or open a window.
  const probe = `
    $ErrorActionPreference = 'Stop'
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:TEST_SCRIPT, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw $errors[0] }
    $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-AntiFanMainCandidate' }, $true)
    . ([ScriptBlock]::Create($fn.Extent.Text))
    $lines = $env:TEST_LINES | ConvertFrom-Json
    @($lines | ForEach-Object { Test-AntiFanMainCandidate -CommandLine $_ -RepoPath $env:TEST_REPO }) | ConvertTo-Json -Compress`;
  const output = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', probe], {
    encoding: 'utf8', timeout: 8000, windowsHide: true,
    env: { ...process.env, TEST_SCRIPT: script, TEST_REPO: root.replaceAll('/', '\\'), TEST_LINES: JSON.stringify(cases.map(([line]) => line)) },
  });
  assert.deepEqual(JSON.parse(output), cases.map(([, expected]) => expected));
});
