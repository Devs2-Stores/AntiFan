<#
.SYNOPSIS
  Restart the live AntiFan desktop app through a clean quit.

.DESCRIPTION
  1. Refuses a stale build: when any src\**\*.ts is newer than the last compile (the newer of
     .compiled\src\main\index.js and .compiled\.tsbuildinfo) the script prints BUILD_STALE and
     stops, unless -AllowStale is passed.
  2. Finds the one running main process (the owner of the bridge listener).
     It also stops (ENGAGE_SESSION_ACTIVE) while a core Gác Studio Page engagement session holds the shared
     Facebook login (identity.lock held or identity.json present in -EngageDir), even with -Force,
     unless -IgnoreEngageSession is passed.
  3. Asks it to quit by launching Electron with --antifan-quit-request and --antifan-quit-restart through
     CIM Win32_Process.Create (WmiPrvSE.exe), so the helper runs on the interactive WinSta0\Default
     desktop without inheriting caller ANTIFAN_* / ELECTRON_* overrides and can reach the running
     instance's single-instance handoff (quit.requested -> shutdown.clean in main.log), with no
     credential needed. A daemon-backed Leader merely owning a tab does not block this restart.
     Active work and page unload vetoes still block it.
  4. Waits for the old main PID to exit. A process that does not exit in time is left alone
     unless -Force is passed: a refused quit usually means work the user must decide on, so the
     script prints the quit.outcome row (haltedBy, shell counts) and the close-refusal.presented
     row (refusal codes) that this request wrote to main.log. After a -Force stop it follows the
     process for up to -ForceExitWaitSeconds (default 20) and reports MAIN_STILL_ALIVE if it stays.
  5. Starts the app the same way run-antifan.vbs does via CIM Win32_Process.Create (outside any
     caller KILL_ON_JOB_CLOSE Job Object, on WinSta0\Default, with clean environment) and waits for
     the bridge listener.

  Before any quit it prints "in-flight MCP calls: <n>", read from the invocation journal the app
  persists under -DataRoot (control-plane-v2\invocations: every dispatch appends a frame before it
  runs and a terminal frame when it settles, and startup rewrites the frames a dead process left
  non-terminal). A count that cannot be read prints "unknown (<reason>)" and never a guess.
  -WaitInFlightSeconds N (default 0 = report only) waits up to N seconds for the count to reach 0
  before the quit is sent; -ReportInFlightOnly prints the line and exits without touching the app.

  Build first (npm run compile). The app loads .compiled, which npm run compile builds from the
  whole working tree, so the build the app runs is HEAD plus any uncommitted work.
#>
param(
  [switch]$DryRun,
  [switch]$AllowStale,
  [switch]$Force,
  [int]$BridgePort = 20130,
  [int]$QuitTimeoutSeconds = 45,
  [int]$StartTimeoutSeconds = 90,
  [int]$ForceExitWaitSeconds = 20,
  [int]$WaitInFlightSeconds = 0,
  [switch]$ReportInFlightOnly,
  # Minutes of silence (no call in flight, no activity) after which a clean quit releases an MCP
  # session on the app side; 0 or less disables it. Never signals the owning process or closes tabs.
  [double]$IdleAttachmentMinutes = 10,
  # Print which active MCP sessions a quit would release or keep, then exit 0 without touching the app.
  [switch]$ReportIdleOnly,
  # Data root the app persists under; empty resolves ANTIFAN_DATA_ROOT, then E:\Work\.antifan-data,
  # then %APPDATA%\AntiFan\data, the same order StorageLocations uses.
  [string]$DataRoot = '',
  [switch]$IgnoreEngageSession,
  # core Gác Studio Page engagement (E:\Work\Gác\plans\reports\engage); written with [char] so the path survives a
  # Windows PowerShell 5 read of this file as ANSI
  [string]$EngageDir = ("E:\Work\G" + [char]0xE1 + "c\plans\reports\engage")
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$electronExe = Join-Path $repo 'node_modules\electron\dist\electron.exe'
$launcher = Join-Path $repo 'run-antifan.vbs'
$wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'

# Data root the app persists under, resolved the way StorageLocations does: an explicit -DataRoot,
# then ANTIFAN_DATA_ROOT, then the installer default, then %APPDATA%.
if (-not $DataRoot) {
  if ($env:ANTIFAN_DATA_ROOT) { $DataRoot = $env:ANTIFAN_DATA_ROOT }
  elseif (Test-Path 'E:\Work\.antifan-data') { $DataRoot = 'E:\Work\.antifan-data' }
  else { $DataRoot = Join-Path $env:APPDATA 'AntiFan\data' }
}

# Idle-session release window: the app releases MCP sessions idle this long (no call in flight, no
# activity) before a clean quit measures live use. <= 0 keeps the old behaviour (every active
# session holds the quit). Passed to the app as --antifan-quit-idle-minutes=<N>.
if ([double]::IsNaN($IdleAttachmentMinutes) -or [double]::IsInfinity($IdleAttachmentMinutes) -or $IdleAttachmentMinutes -gt 10080 -or ($IdleAttachmentMinutes -gt 0 -and $IdleAttachmentMinutes -lt 0.001)) {
  Write-Output 'INVALID_IDLE_ATTACHMENT_MINUTES: use 0 (disabled) or a number from 0.001 to 10080'
  exit 2
}
$idleQuitArg = if ($IdleAttachmentMinutes -gt 0) { ' --antifan-quit-idle-minutes=' + $IdleAttachmentMinutes.ToString('0.###', [System.Globalization.CultureInfo]::InvariantCulture) } else { '' }
$quitFlags = "--antifan-quit-request --antifan-quit-restart$idleQuitArg"

# Capability calls a quit would cut. The control plane persists one JSON line per dispatch under
# control-plane-v2\invocations\<attachment>.jsonl before the call runs and one terminal line when
# it settles; replay at startup rewrites any line a dead process left non-terminal, so a call is in
# flight exactly while the last line recorded for it is non-terminal. A line that cannot be read
# makes the answer unknown rather than a smaller number nobody could stand behind.
function Get-InFlightMcpReport([string]$Root) {
  $dir = Join-Path $Root 'control-plane-v2\invocations'
  if (-not (Test-Path $dir)) { return [pscustomobject]@{ Count = $null; Reason = "no invocation journal at $dir" } }
  $latest = @{}
  foreach ($file in [System.IO.Directory]::GetFiles($dir, '*.jsonl')) {
    $name = [System.IO.Path]::GetFileName($file)
    try { $lines = [System.IO.File]::ReadAllLines($file) } catch { return [pscustomobject]@{ Count = $null; Reason = "cannot read $name" } }
    foreach ($line in $lines) {
      if ([string]::IsNullOrWhiteSpace($line)) { continue }
      $frame = $null
      try { $frame = $line | ConvertFrom-Json -ErrorAction Stop } catch { $frame = $null }
      $fields = if ($frame) { $frame.PSObject.Properties.Name } else { @() }
      if ((-not $frame) -or ($frame.formatVersion -ne 1) -or (-not ($fields -contains 'state')) -or (-not ($fields -contains 'idempotencyKey'))) {
        return [pscustomobject]@{ Count = $null; Reason = "unreadable invocation frame in $name" }
      }
      if (($frame.state -isnot [string]) -or ($frame.idempotencyKey -isnot [string])) {
        return [pscustomobject]@{ Count = $null; Reason = "unreadable invocation frame in $name" }
      }
      $latest[($name + '|' + [string]$frame.idempotencyKey)] = [string]$frame.state
    }
  }
  $count = 0
  foreach ($state in $latest.Values) { if ($state -eq 'claiming' -or $state -eq 'in_progress') { $count++ } }
  return [pscustomobject]@{ Count = $count; Reason = $null }
}

function Write-InFlightMcpLine($Report) {
  if ($null -eq $Report.Count) { Write-Output ("in-flight MCP calls: unknown (" + $Report.Reason + ")") }
  else { Write-Output ("in-flight MCP calls: " + $Report.Count) }
}

# An active MCP attachment (backendId mcp/omp) the app would release on a clean quit: it has no call
# in flight and nothing newer than the idle window. Activity is the newest of the attachment's issue
# time, its authority revisions and its invocation frames (start and settle): the issue time alone
# is never the answer, a session that issued its attachment hours ago and runs a command every
# minute is busy. Read-only: attachments-v1.jsonl and the invocation journal are only read.
# A millisecond stamp that is a finite number above zero, or $null: a missing, zero or non-numeric
# stamp must never stand in for "very old" (a $null cast to [double] is 0).
function ConvertTo-FiniteMs($Value) {
  if (($null -eq $Value) -or ($Value -is [bool]) -or ($Value -is [string])) { return $null }
  try { $d = [double]$Value } catch { return $null }
  if ([double]::IsNaN($d) -or [double]::IsInfinity($d) -or ($d -le 0)) { return $null }
  return $d
}

function Get-IdleAttachmentReport([string]$Root, [double]$Minutes, [object]$MainPid = $null) {
  if ($Minutes -le 0) { return [pscustomobject]@{ Enabled = $false; Minutes = $Minutes; Reason = $null; Rows = @() } }
  $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $thresholdMs = [double][math]::Round($Minutes * 60000)
  $attFile = Join-Path $Root 'control-plane-v2\attachments-v1.jsonl'
  if (-not (Test-Path $attFile)) { return [pscustomobject]@{ Enabled = $true; Minutes = $Minutes; Reason = "no attachment journal at $attFile"; Rows = @() } }
  # Last frame per attachment id wins (the registry appends a frame per state change). Every
  # non-empty line must parse and carry formatVersion, record.id and record.state: one that does
  # not makes the whole answer unknown instead of a count nobody could stand behind.
  $lastFrame = @{}
  try { $attLines = [System.IO.File]::ReadAllLines($attFile) } catch { return [pscustomobject]@{ Enabled = $true; Minutes = $Minutes; Reason = 'cannot read attachments-v1.jsonl'; Rows = @() } }
  $lineNo = 0
  foreach ($line in $attLines) {
    $lineNo++
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $entry = $null
    try { $entry = $line | ConvertFrom-Json -ErrorAction Stop } catch { $entry = $null }
    $fields = if ($entry) { $entry.PSObject.Properties.Name } else { @() }
    if ((-not $entry) -or ($entry.formatVersion -ne 1) -or (-not ($fields -contains 'record')) -or (-not $entry.record) `
        -or ($entry.record.id -isnot [string]) -or ([string]::IsNullOrEmpty($entry.record.id)) -or ($entry.record.state -isnot [string])) {
      return [pscustomobject]@{ Enabled = $true; Minutes = $Minutes; Reason = "unreadable attachment frame at line $lineNo of attachments-v1.jsonl"; Rows = @() }
    }
    $lastFrame[[string]$entry.record.id] = $entry
  }
  $candidates = @()
  foreach ($id in $lastFrame.Keys) {
    $frame = $lastFrame[$id]
    $rec = $frame.record
    if ($rec.state -ne 'active') { continue }
    if (($rec.backendId -ne 'mcp') -and ($rec.backendId -ne 'omp')) { continue }
    if (($null -ne $rec.expiresAt) -and ($rec.expiresAt -isnot [string]) -and ([double]$rec.expiresAt -le $nowMs)) { continue }
    # A record the previous runtime left behind (its process is not the current main) is gone from
    # the live registry; the journal keeps it until compaction.
    if (($null -ne $MainPid) -and $rec.lease -and ($null -ne $rec.lease.ownerPid) -and ([int]$rec.lease.ownerPid -ne [int]$MainPid)) { continue }
    $last = ConvertTo-FiniteMs $rec.issuedAt
    $unreadable = $false
    foreach ($rev in @($frame.revisions)) {
      $revAt = if ($rev) { ConvertTo-FiniteMs $rev.issuedAt } else { $null }
      if (($null -ne $revAt) -and (($null -eq $last) -or ($revAt -gt $last))) { $last = $revAt }
    }
    if ($null -eq $last) { $unreadable = $true; $last = 0 }
    $tab = if ($rec.browserTarget -and $rec.browserTarget.tabId) { [string]$rec.browserTarget.tabId } elseif ($rec.tabId) { [string]$rec.tabId } else { '' }
    $candidates += [pscustomobject]@{ Id = [string]$id; BackendId = [string]$rec.backendId; TabId = $tab; OwnerPid = $rec.boundPid; LastMs = [double]$last; InFlight = 0; Unreadable = $unreadable }
  }
  # Invocation journal: per attachment, in-flight calls and the newest start/settle stamp.
  $invDir = Join-Path $Root 'control-plane-v2\invocations'
  foreach ($c in $candidates) {
    $file = Join-Path $invDir ($c.Id + '.jsonl')
    if (-not (Test-Path $file)) { continue }
    $states = @{}
    try { $invLines = [System.IO.File]::ReadAllLines($file) } catch { $c.Unreadable = $true; continue }
    foreach ($line in $invLines) {
      if ([string]::IsNullOrWhiteSpace($line)) { continue }
      $f = $null
      try { $f = $line | ConvertFrom-Json -ErrorAction Stop } catch { $c.Unreadable = $true; break }
      if (-not $f -or ($f.state -isnot [string]) -or ($f.idempotencyKey -isnot [string])) { $c.Unreadable = $true; break }
      $states[[string]$f.idempotencyKey] = [string]$f.state
      foreach ($stamp in @($f.createdAt, $f.settledAt)) {
        $v = ConvertTo-FiniteMs $stamp
        if (($null -ne $v) -and ($v -gt $c.LastMs)) { $c.LastMs = $v }
      }
    }
    foreach ($s in $states.Values) { if ($s -eq 'claiming' -or $s -eq 'in_progress') { $c.InFlight++ } }
  }
  $rows = @()
  foreach ($c in ($candidates | Sort-Object Id)) {
    $idleMs = [math]::Max(0.0, [double]($nowMs - $c.LastMs))
    $verdict = 'RELEASE'; $why = ''
    if ($c.Unreadable) { $verdict = 'KEEP'; $why = 'activity-unreadable' }
    elseif ($c.InFlight -gt 0) { $verdict = 'KEEP'; $why = 'in-flight' }
    elseif ($idleMs -lt $thresholdMs) { $verdict = 'KEEP'; $why = 'recent-activity' }
    $rows += [pscustomobject]@{ Verdict = $verdict; Why = $why; Id = $c.Id; BackendId = $c.BackendId; TabId = $c.TabId; OwnerPid = $c.OwnerPid; InFlight = $c.InFlight; IdleSec = [long][math]::Floor($idleMs / 1000); IdleMin = [math]::Round($idleMs / 60000, 1) }
  }
  return [pscustomobject]@{ Enabled = $true; Minutes = $Minutes; Reason = $null; Rows = $rows }
}

function Write-IdleAttachmentReport($Report) {
  if (-not $Report.Enabled) { Write-Output 'idle MCP sessions: release disabled (-IdleAttachmentMinutes 0); every active attachment holds a clean quit as before'; return }
  if ($Report.Reason) { Write-Output ("idle MCP sessions: unknown (" + $Report.Reason + ")"); return }
  $release = @($Report.Rows | Where-Object { $_.Verdict -eq 'RELEASE' })
  $keep = @($Report.Rows | Where-Object { $_.Verdict -eq 'KEEP' })
  Write-Output ("idle MCP sessions to release (idle >= " + $Report.Minutes + " min, no call in flight): " + $release.Count + "; kept: " + $keep.Count)
  foreach ($r in $release) { Write-Output ("  RELEASE attachmentId={0} backendId={1} tabId={2} ownerPid={3} idleMin={4} idleSec={5}" -f $r.Id, $r.BackendId, $r.TabId, $r.OwnerPid, $r.IdleMin, $r.IdleSec) }
  foreach ($r in $keep) { Write-Output ("  KEEP    attachmentId={0} backendId={1} tabId={2} ownerPid={3} reason={4} inFlight={5} idleMin={6} idleSec={7} (still holds the quit: haltedBy=busy)" -f $r.Id, $r.BackendId, $r.TabId, $r.OwnerPid, $r.Why, $r.InFlight, $r.IdleMin, $r.IdleSec) }
}

if ($ReportIdleOnly) { Write-IdleAttachmentReport (Get-IdleAttachmentReport $DataRoot $IdleAttachmentMinutes); exit 0 }

if ($ReportInFlightOnly) { Write-InFlightMcpLine (Get-InFlightMcpReport $DataRoot); exit 0 }

# Printed before every exit path that could precede a quit (stale build, missing main process,
# engaged Facebook session), so the operator always sees what a restart would cut.
$inFlight = Get-InFlightMcpReport $DataRoot
Write-InFlightMcpLine $inFlight
# The listener owner is the live main; with it known, journal records of a previous runtime are not listed.
$earlyListen = @(Get-NetTCPConnection -LocalPort $BridgePort -State Listen -ErrorAction SilentlyContinue)
$earlyOwner = if ($earlyListen.Count -gt 0) { $earlyListen[0].OwningProcess } else { $null }
Write-IdleAttachmentReport (Get-IdleAttachmentReport $DataRoot $IdleAttachmentMinutes $earlyOwner)
if ($DryRun) { Write-Output "graceful quit flags: $quitFlags" }

# 0. The build the app will load must not be older than the source it was built from.
$idx = Join-Path $repo '.compiled\src\main\index.js'
if (-not (Test-Path $idx)) { Write-Output 'BUILD_MISSING: run npm run compile'; exit 1 }
$builtAt = (Get-Item $idx).LastWriteTimeUtc
# An incremental compile rewrites only the outputs that changed, so index.js keeps its old stamp
# when another module was edited; the build info is rewritten by every compile that had work.
$buildInfo = Join-Path $repo '.compiled\.tsbuildinfo'
if ((Test-Path $buildInfo) -and (Get-Item $buildInfo).LastWriteTimeUtc -gt $builtAt) { $builtAt = (Get-Item $buildInfo).LastWriteTimeUtc }
$newest = Get-ChildItem -Path (Join-Path $repo 'src') -Recurse -File -Filter '*.ts' |
  Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
Write-Output ("last compile:      {0:yyyy-MM-dd HH:mm:ss}Z" -f $builtAt)
Write-Output ("newest source:     {0:yyyy-MM-dd HH:mm:ss}Z ({1})" -f $newest.LastWriteTimeUtc, $newest.FullName.Substring($repo.Length + 1))
if ($newest.LastWriteTimeUtc -gt $builtAt) {
  if (-not $AllowStale) { Write-Output 'BUILD_STALE: run npm run compile, or pass -AllowStale'; exit 1 }
  Write-Output 'BUILD_STALE (continuing: -AllowStale)'
}

# Win32_Process exposes the command line, not the child's ELECTRON_RUN_AS_NODE environment.
# Inspect the entrypoint, not arbitrary trailing arguments: a real second app can open a JS file.
function Test-AntiFanMainCandidate([string]$CommandLine, [string]$RepoPath) {
  if (-not $CommandLine) { return $false }
  $line = $CommandLine.Replace('\', '/')
  # Require a path boundary so that AntiFan-WebHub is not counted as AntiFan.
  $repoPathRe = [regex]::Escape($RepoPath.Replace('\', '/')) + '(?=["/\s]|$)'
  if ($line -notmatch $repoPathRe -or $line -match '--type=|daemon-entry|native-messaging') { return $false }

  if ($line -match '(?:^|[/"\s])electron\.exe"?\s+(?:--[\w-]+(?:=\S+)?\s+)*(?:"(?<entry>[^"]+)"|(?<entry>\S+))') {
    $entry = $Matches.entry
    if ($entry -match '(?:^|/)scripts/leader/') { return $false }
    if ($entry -match '\.[cm]?[jt]s$' -and $entry -notmatch '(?:^|/)(?:main\.cjs|src/main/index\.js)$') { return $false }
  }
  return $true
}

# 1. Only the candidate that owns the bridge listener can be the running main.
$all = Get-CimInstance Win32_Process -Filter "Name='electron.exe'"
$cands = @($all | Where-Object { Test-AntiFanMainCandidate -CommandLine $_.CommandLine -RepoPath $repo })
$listen = @(Get-NetTCPConnection -LocalPort $BridgePort -State Listen -ErrorAction SilentlyContinue)
$owner = if ($listen.Count -gt 0) { $listen[0].OwningProcess } else { $null }
$main = @($cands | Where-Object { $_.ProcessId -eq $owner })
Write-Output ("candidates: " + (($cands | ForEach-Object { $_.ProcessId }) -join ',') + " | listener owner: $owner")
if ($main.Count -ne 1) { Write-Output 'MAIN_NOT_UNIQUE'; exit 1 }
if ($cands.Count -gt 1) { Write-Output ("OTHER_INSTANCE_RUNNING: " + (($cands | Where-Object { $_.ProcessId -ne $owner } | ForEach-Object { $_.ProcessId }) -join ',')); exit 1 }
$mainPid = $main[0].ProcessId
$mainProc = Get-Process -Id $mainPid
Write-Output "main $mainPid started $($mainProc.StartTime.ToString('yyyy-MM-dd HH:mm:ss'))"

# This script must not run under the main app it is about to end.
$p = $PID
for ($i = 0; $i -lt 16 -and $p; $i++) {
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$p"
  if (-not $proc) { break }
  if ($proc.ProcessId -eq $mainPid) { Write-Output 'MAIN_IS_ANCESTOR: run this from a shell outside the app'; exit 1 }
  $p = $proc.ParentProcessId
}

# A core Gác Studio engagement session drives the shared Facebook login through this app: it holds identity.lock while it
# runs and writes identity.json while the browser acts as a Page. A restart in the middle kills its tab and can leave
# every Facebook tab acting as that Page (27/10/2026 10:13, a -Force restart cut the Bep session).
if (-not $IgnoreEngageSession -and (Test-Path $EngageDir)) {
  $acting = Join-Path $EngageDir 'identity.json'
  if (Test-Path $acting) {
    Write-Output ("ENGAGE_SESSION_ACTIVE: the browser acts as a Page (" + (Get-Content -Raw -Encoding UTF8 $acting).Trim() + "); wait for it or pass -IgnoreEngageSession")
    exit 1
  }
  $lockPath = Join-Path $EngageDir 'identity.lock'
  if (Test-Path $lockPath) {
    # core Gác Studio takes the lock with msvcrt.locking on byte 0 (LockFile), the same lock FileStream.Lock tests
    $held = $false
    $fs = $null
    try {
      $fs = [System.IO.File]::Open($lockPath, 'Open', 'ReadWrite', 'ReadWrite')
      try { $fs.Lock(0, 1); $fs.Unlock(0, 1) } catch [System.IO.IOException] { $held = $true }
    } catch { } finally { if ($fs) { $fs.Dispose() } }
    if ($held) { Write-Output 'ENGAGE_SESSION_ACTIVE: an engagement session holds identity.lock; wait for it or pass -IgnoreEngageSession'; exit 1 }
  }
}

# The lifecycle journal the running instance writes (one JSON object per line). A refused quit
# leaves its reasons only there, so the script reads back the rows THIS request produced: same
# process, written after the request was sent.
$logPath = Join-Path $DataRoot 'runtime\logs\main.log'

function Get-QuitJournalRow([string]$EventName, [long]$SinceMs, [int]$OwnerPid, [string]$Kind) {
  if (-not (Test-Path $logPath)) { return $null }
  $rows = @(Select-String -Path $logPath -SimpleMatch ('"event":"' + $EventName + '"') -ErrorAction SilentlyContinue | ForEach-Object { try { $_.Line | ConvertFrom-Json } catch { $null } })
  return $rows | Where-Object { $_ -and $_.pid -eq $OwnerPid -and $_.ts -ge $SinceMs -and ((-not $Kind) -or $_.kind -eq $Kind) } | Select-Object -Last 1
}

function Write-QuitDiagnostics([int]$OwnerPid, [long]$SinceMs) {
  $outcome = Get-QuitJournalRow 'quit.outcome' $SinceMs $OwnerPid ''
  if ($outcome) {
    $halted = if ($null -eq $outcome.haltedBy) { 'none' } else { $outcome.haltedBy }
    Write-Output ("quit.outcome: shutdown={0} phase={1} haltedBy={2} closedShells={3} survivingShells={4} auxiliaries={5} coalescedRequests={6}" -f $outcome.shutdown, $outcome.phase, $halted, $outcome.closedShells, $outcome.survivingShells, $outcome.auxiliaries, $outcome.coalescedRequests)
  } else {
    Write-Output "quit.outcome: no row from main $OwnerPid after this request in $logPath (not answered yet, log rotated, or main runs on a different Win32 desktop than WinSta0\Default)"
  }
  $refusal = Get-QuitJournalRow 'close-refusal.presented' $SinceMs $OwnerPid 'quit'
  if ($refusal) {
    Write-Output ("close-refusal.presented: surface={0} reasons={1} reasonCount={2}" -f $refusal.surface, (@($refusal.reasons) -join ','), $refusal.reasonCount)
  }
}

# A restart cuts every capability call the app is servicing. Wait for the count to reach 0 when
# asked to; the line is printed again after waiting so the row just before the quit is the count
# the quit is about to cut. An unreadable count has nothing to wait on and says so.
if ($WaitInFlightSeconds -gt 0) {
  if ($null -eq $inFlight.Count) {
    Write-Output "IN_FLIGHT_UNMEASURED: nothing to wait on; the count could not be read"
  } else {
    $inFlightDeadline = (Get-Date).AddSeconds($WaitInFlightSeconds)
    while ($inFlight.Count -gt 0 -and (Get-Date) -lt $inFlightDeadline) {
      Start-Sleep -Milliseconds 500
      $inFlight = Get-InFlightMcpReport $DataRoot
    }
    Write-InFlightMcpLine $inFlight
    if ($null -eq $inFlight.Count) { Write-Output 'IN_FLIGHT_UNMEASURED: the count could not be read while waiting' }
    elseif ($inFlight.Count -gt 0) { Write-Output ("IN_FLIGHT_PERSISTS: " + $inFlight.Count + " call(s) still in flight after ${WaitInFlightSeconds}s; the quit is sent anyway") }
  }
}

if ($DryRun) { Write-Output 'DRY_RUN: nothing sent, nothing stopped'; exit 0 }

# Launch via WMI/CIM Win32_Process.Create so the child is parented by WmiPrvSE.exe:
#  - Outside any KILL_ON_JOB_CLOSE Job Object owned by the caller (e.g. agent run_command).
#  - On the user's interactive desktop (Session 1, WinSta0\Default) instead of an isolated
#    sandbox desktop (exebox-*), so single-instance WM_COPYDATA reaches the live app and
#    the relaunched GUI renders on the real desktop.
#  - Uses the user/machine profile environment rather than inheriting the caller's
#    ANTIFAN_* / ELECTRON_* overrides.
function Start-DetachedProcess {
  param(
    [Parameter(Mandatory = $true)][string]$CommandLine,
    [Parameter(Mandatory = $true)][string]$WorkingDirectory,
    [Nullable[uint16]]$ShowWindow = $null
  )
  $cimArgs = @{
    CommandLine      = $CommandLine
    CurrentDirectory = $WorkingDirectory
  }
  if ($null -ne $ShowWindow) {
    $cimArgs['ProcessStartupInformation'] = New-CimInstance -Namespace 'root/cimv2' -ClassName 'Win32_ProcessStartup' -Property @{ ShowWindow = [uint16]$ShowWindow } -ClientOnly
  }
  $res = Invoke-CimMethod -Namespace 'root/cimv2' -ClassName 'Win32_Process' -MethodName 'Create' -Arguments $cimArgs
  if ($res.ReturnValue -ne 0) {
    throw "DETACHED_LAUNCH_FAILED: Win32_Process.Create returned $($res.ReturnValue) for: $CommandLine"
  }
  return [uint32]$res.ProcessId
}

# 2. Ask the running instance to quit; the second process hands the flag over and exits.
$env_backup = @{}
Get-ChildItem Env: | Where-Object { $_.Name -like 'ANTIFAN_*' -or $_.Name -like 'ELECTRON_*' } | ForEach-Object {
  $env_backup[$_.Name] = $_.Value
  Remove-Item "Env:$($_.Name)"
}
try {
  $stopAt = Get-Date
  $sinceMs = [DateTimeOffset]::new($stopAt.ToUniversalTime()).ToUnixTimeMilliseconds()
  Write-Output "sending $quitFlags to main $mainPid at $($stopAt.ToUniversalTime().ToString('HH:mm:ss.fff'))Z"
  $quitCmd = "`"$electronExe`" `"$repo`" --allow-eval $quitFlags"
  [void](Start-DetachedProcess -CommandLine $quitCmd -WorkingDirectory $repo -ShowWindow 0)

  # 3. Wait for the old main PID and its listener to go.
  $deadline = (Get-Date).AddSeconds($QuitTimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    $alive = Get-Process -Id $mainPid -ErrorAction SilentlyContinue
    $still = @(Get-NetTCPConnection -LocalPort $BridgePort -State Listen -ErrorAction SilentlyContinue)
    if (-not $alive -and $still.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  }
  if (Get-Process -Id $mainPid -ErrorAction SilentlyContinue) {
    Write-QuitDiagnostics -OwnerPid $mainPid -SinceMs $sinceMs
    if (-not $Force) {
      Write-Output "QUIT_NOT_COMPLETED: main $mainPid is still alive after ${QuitTimeoutSeconds}s (a refused quit keeps the process). Not forcing; re-run with -Force to stop it."
      exit 1
    }
    Write-Output "QUIT_TIMEOUT: stopping main $mainPid (-Force); shutdown.clean will not be written for this stop"
    Stop-Process -Id $mainPid -Force
    # A killed Electron main can take well over two seconds to leave the process table while its
    # children are reaped, so follow it for a bounded window instead of judging after a fixed sleep.
    $exitDeadline = (Get-Date).AddSeconds($ForceExitWaitSeconds)
    while ((Get-Process -Id $mainPid -ErrorAction SilentlyContinue) -and (Get-Date) -lt $exitDeadline) {
      Start-Sleep -Milliseconds 500
    }
    if (Get-Process -Id $mainPid -ErrorAction SilentlyContinue) { Write-Output "MAIN_STILL_ALIVE: main $mainPid did not exit within ${ForceExitWaitSeconds}s of the forced stop"; exit 1 }
  } else {
    Write-Output "main $mainPid exited after $([int]((Get-Date) - $stopAt).TotalSeconds)s (clean quit: check main.log for quit.requested then shutdown.clean)"
  }

  # 4. Relaunch outside the caller's Job Object on WinSta0\Default (CIM Create does not inherit
  # caller ANTIFAN_* / ELECTRON_* variables) and wait for the bridge.
  $relaunchCmd = "`"$wscriptExe`" `"$launcher`""
  [void](Start-DetachedProcess -CommandLine $relaunchCmd -WorkingDirectory $repo)
  $deadline = (Get-Date).AddSeconds($StartTimeoutSeconds)
  $newOwner = $null
  while ((Get-Date) -lt $deadline) {
    $l = @(Get-NetTCPConnection -LocalPort $BridgePort -State Listen -ErrorAction SilentlyContinue)
    if ($l.Count -gt 0) { $newOwner = $l[0].OwningProcess; break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $newOwner) { Write-Output "NO_LISTENER_AFTER_${StartTimeoutSeconds}S"; exit 1 }
  $np = Get-Process -Id $newOwner
  Write-Output "relaunched: main $newOwner started $($np.StartTime.ToString('yyyy-MM-dd HH:mm:ss')) after $([int]((Get-Date) - $stopAt).TotalSeconds)s"
} finally {
  foreach ($name in $env_backup.Keys) { Set-Item "Env:$name" $env_backup[$name] }
}
