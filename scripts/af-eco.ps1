param(
  [int]$Self = 0,
  [switch]$Eco,
  [switch]$Revert,
  [string]$CsvPath = (Join-Path $env:TEMP 'af-eco-revert.csv')
)

$ErrorActionPreference = 'Stop'

if (-not ('AfEcoNative' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class AfEcoNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_POWER_THROTTLING_STATE {
    public uint Version;
    public uint ControlMask;
    public uint StateMask;
  }

  public const uint PROCESS_SET_INFORMATION = 0x0200;
  public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool SetProcessInformation(IntPtr hProcess, int ProcessInformationClass, ref uint ProcessInformation, uint ProcessInformationSize);

  [DllImport("kernel32.dll", EntryPoint = "SetProcessInformation", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool SetProcessPowerThrottling(IntPtr hProcess, int ProcessInformationClass, ref PROCESS_POWER_THROTTLING_STATE ProcessInformation, uint ProcessInformationSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool GetProcessInformation(IntPtr hProcess, int ProcessInformationClass, out uint ProcessInformation, uint ProcessInformationSize);

  [DllImport("ntdll.dll")]
  public static extern int NtSetInformationProcess(IntPtr ProcessHandle, int ProcessInformationClass, ref uint ProcessInformation, uint ProcessInformationLength);

  [DllImport("ntdll.dll")]
  public static extern int NtQueryInformationProcess(IntPtr ProcessHandle, int ProcessInformationClass, out uint ProcessInformation, uint ProcessInformationLength, out uint ReturnLength);

  public static string ApplyLowLimits(uint pid, uint memPriority, uint ioPriority, uint ecoStateMask) {
    IntPtr h = OpenProcess(PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) {
      return "OpenProcess:" + Marshal.GetLastWin32Error();
    }
    try {
      uint memVal = memPriority;
      bool memOk = SetProcessInformation(h, 0, ref memVal, 4u);
      int memErr = memOk ? 0 : Marshal.GetLastWin32Error();

      uint ioVal = ioPriority;
      int ioStatus = NtSetInformationProcess(h, 33, ref ioVal, 4u);

      var ppts = new PROCESS_POWER_THROTTLING_STATE {
        Version = 1u,
        ControlMask = 1u,
        StateMask = ecoStateMask
      };
      bool ecoOk = SetProcessPowerThrottling(h, 4, ref ppts, (uint)Marshal.SizeOf(typeof(PROCESS_POWER_THROTTLING_STATE)));
      int ecoErr = ecoOk ? 0 : Marshal.GetLastWin32Error();

      if (!memOk || ioStatus != 0 || !ecoOk) {
        return string.Format("mem={0}({1}) io=0x{2:X8} eco={3}({4})", memOk, memErr, ioStatus, ecoOk, ecoErr);
      }
      return "OK";
    } finally {
      CloseHandle(h);
    }
  }

  public static string QueryInfo(uint pid) {
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) {
      return "mem=?,io=?,err=OpenProcess:" + Marshal.GetLastWin32Error();
    }
    try {
      uint memVal = 0;
      bool memOk = GetProcessInformation(h, 0, out memVal, 4u);
      uint ioVal = 0;
      uint retLen = 0;
      int ioStatus = NtQueryInformationProcess(h, 33, out ioVal, 4u, out retLen);
      string memStr = memOk ? memVal.ToString() : ("err:" + Marshal.GetLastWin32Error());
      string ioStr = (ioStatus == 0) ? ioVal.ToString() : string.Format("0x{0:X8}", ioStatus);
      return "mem=" + memStr + ",io=" + ioStr;
    } finally {
      CloseHandle(h);
    }
  }
}
'@
}

function Get-Subtree([int]$RootPid, $ChildrenMap) {
  $result = New-Object 'System.Collections.Generic.HashSet[int]'
  $queue = New-Object 'System.Collections.Generic.Queue[int]'
  if ($RootPid -le 0) { return $result }
  $queue.Enqueue($RootPid)
  while ($queue.Count -gt 0) {
    $cur = $queue.Dequeue()
    if (-not $result.Add($cur)) { continue }
    if ($ChildrenMap.ContainsKey($cur)) {
      foreach ($childPid in $ChildrenMap[$cur]) {
        if (-not $result.Contains($childPid)) {
          $queue.Enqueue($childPid)
        }
      }
    }
  }
  return $result
}

function Invoke-Revert([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) {
    Write-Output ("AF_ECO_REVERT_MISSING_CSV: " + $Path)
    exit 1
  }
  $rows = @(Import-Csv -LiteralPath $Path)
  $restored = 0
  $skippedExited = 0
  $errors = 0

  foreach ($row in $rows) {
    $rowPid = 0
    if (-not [int]::TryParse([string]$row.Pid, [ref]$rowPid) -or $rowPid -le 0) {
      $skippedExited++
      continue
    }
    $proc = Get-Process -Id $rowPid -ErrorAction SilentlyContinue
    if (-not $proc) {
      $skippedExited++
      continue
    }
    if ($row.ProcessName -and $proc.ProcessName -ne $row.ProcessName) {
      $skippedExited++
      continue
    }

    $rowOk = $true
    $origPrio = [string]$row.OriginalPriority
    if ($origPrio -and $origPrio -ne 'Unknown') {
      try {
        if ([string]$proc.PriorityClass -ne $origPrio) {
          $proc.PriorityClass = [System.Diagnostics.ProcessPriorityClass]$origPrio
        }
      } catch {
        $rowOk = $false
      }
    }

    if ($row.Role -ne 'antifan-main' -and $row.Role -ne 'antifan-gpu' -and $row.Role -ne 'antifan-utility' -and $row.Role -ne 'daemon') {
      $nativeRes = [AfEcoNative]::ApplyLowLimits([uint32]$rowPid, [uint32]5, [uint32]2, [uint32]0)
      if ($nativeRes -ne 'OK') {
        $rowOk = $false
      }
    }

    if ($rowOk) { $restored++ } else { $errors++ }
  }

  Write-Output ("AF_ECO_REVERT: total=" + $rows.Count + " restored=" + $restored + " skipped_exited=" + $skippedExited + " errors=" + $errors + " csv=" + $Path)
  exit 0
}

if ($Revert) {
  Invoke-Revert -Path $CsvPath
}

$allProcs = @(Get-CimInstance Win32_Process)
$procById = @{}
$childrenByParent = @{}
foreach ($p in $allProcs) {
  $id = [int]$p.ProcessId
  $ppid = [int]$p.ParentProcessId
  $procById[$id] = $p
  if (-not $childrenByParent.ContainsKey($ppid)) {
    $childrenByParent[$ppid] = New-Object 'System.Collections.Generic.List[int]'
  }
  $childrenByParent[$ppid].Add($id)
}

$excluded = New-Object 'System.Collections.Generic.HashSet[int]'
foreach ($p in $allProcs) {
  $n = [string]$p.Name
  if ($n -ieq 'conhost.exe' -or $n -ieq 'OpenConsole.exe') {
    [void]$excluded.Add([int]$p.ProcessId)
  }
}

[void]$excluded.Add($PID)

$ancestors = New-Object 'System.Collections.Generic.List[int]'
$curPid = $PID
$foundSelfInChain = $false
$nearestAgentPid = 0
for ($depth = 0; $depth -lt 16; $depth++) {
  if (-not $procById.ContainsKey($curPid)) { break }
  $curProc = $procById[$curPid]
  $ancestors.Add($curPid)
  if ($Self -gt 0 -and $curPid -eq $Self) {
    $foundSelfInChain = $true
    break
  }
  if ($nearestAgentPid -eq 0 -and ($curProc.Name -ieq 'agy.exe' -or $curProc.Name -ieq 'omp.exe')) {
    $nearestAgentPid = $curPid
    if ($Self -le 0) { break }
  }
  $parentId = [int]$curProc.ParentProcessId
  if ($parentId -le 0 -or $parentId -eq $curPid -or $ancestors.Contains($parentId)) { break }
  $curPid = $parentId
}

if ($Self -gt 0) {
  foreach ($sPid in (Get-Subtree -RootPid $Self -ChildrenMap $childrenByParent)) {
    [void]$excluded.Add($sPid)
  }
  if ($foundSelfInChain) {
    foreach ($aPid in $ancestors) {
      [void]$excluded.Add($aPid)
    }
  } else {
    $directParent = if ($ancestors.Count -gt 1) { $ancestors[1] } else { 0 }
    if ($directParent -gt 0) { [void]$excluded.Add($directParent) }
    if ($nearestAgentPid -gt 0) {
      foreach ($aSub in (Get-Subtree -RootPid $nearestAgentPid -ChildrenMap $childrenByParent)) {
        [void]$excluded.Add($aSub)
      }
    }
  }
} else {
  if ($nearestAgentPid -gt 0) {
    foreach ($aPid in $ancestors) {
      [void]$excluded.Add($aPid)
    }
    foreach ($aSub in (Get-Subtree -RootPid $nearestAgentPid -ChildrenMap $childrenByParent)) {
      [void]$excluded.Add($aSub)
    }
  } else {
    if ($ancestors.Count -gt 1) { [void]$excluded.Add($ancestors[1]) }
  }
}

$raiseMap = @{}
$lowerMap = @{}
$shellSkipNames = @('powershell.exe', 'pwsh.exe', 'cmd.exe', 'rg.exe', 'findstr.exe')

$daemonHandshakePids = New-Object 'System.Collections.Generic.HashSet[int]'
foreach ($daemonJsonPath in @('E:\Work\.antifan-data\daemon-host\daemon.json', 'E:\Work\.antifan-data\daemon-host\daemon-handshake.json')) {
  if (Test-Path -LiteralPath $daemonJsonPath) {
    try {
      $dj = Get-Content -LiteralPath $daemonJsonPath -Raw | ConvertFrom-Json
      if ($dj -and $dj.pid) {
        $dp = [int]$dj.pid
        if ($dp -gt 0 -and $procById.ContainsKey($dp)) {
          $dProc = $procById[$dp]
          $dName = [string]$dProc.Name
          $dCmd = [string]$dProc.CommandLine
          $dExe = [string]$dProc.ExecutablePath
          $isValidDaemonName = ($dName -ieq 'node.exe' -or $dName -ieq 'electron.exe' -or $dName -ieq 'Orca.exe')
          $hasDaemonMarker = ($dCmd -match 'daemon-entry\.js' -or $dCmd -match 'daemon-host' -or $dExe -match 'daemon-host')
          $isRendererOrCrashpad = ($dCmd -match '--type=renderer' -or $dCmd -match '--type=crashpad-handler')
          if ($isValidDaemonName -and $hasDaemonMarker -and -not $isRendererOrCrashpad) {
            [void]$daemonHandshakePids.Add($dp)
          }
        }
      }
    } catch {
    }
  }
}

foreach ($p in $allProcs) {
  $id = [int]$p.ProcessId
  $name = [string]$p.Name
  $cmd = [string]$p.CommandLine
  $exe = [string]$p.ExecutablePath

  if ($cmd -match '--type=renderer' -or $cmd -match '--type=crashpad-handler') {
    continue
  }

  if ($name -ieq 'electron.exe' -and ($exe -match 'AntiFan' -or $cmd -match 'AntiFan')) {
    if ($cmd -notmatch '--type=') {
      $raiseMap[$id] = 'antifan-main'
      continue
    }
    if ($cmd -match '--type=gpu-process') {
      $raiseMap[$id] = 'antifan-gpu'
      continue
    }
    if ($cmd -match '--type=utility') {
      $raiseMap[$id] = 'antifan-utility'
      continue
    }
  }

  $isDaemonCmd = ($cmd -match 'daemon-entry\.js') -and ($shellSkipNames -notcontains $name.ToLowerInvariant())
  if ($isDaemonCmd -or $daemonHandshakePids.Contains($id)) {
    $raiseMap[$id] = 'daemon'
  }
}

$daemonIds = @($raiseMap.Keys | Where-Object { $raiseMap[$_] -eq 'daemon' })
foreach ($dId in $daemonIds) {
  if (-not $childrenByParent.ContainsKey($dId)) { continue }
  foreach ($childId in $childrenByParent[$dId]) {
    foreach ($subId in (Get-Subtree -RootPid $childId -ChildrenMap $childrenByParent)) {
      if ($excluded.Contains($subId) -or $raiseMap.ContainsKey($subId)) { continue }
      $subProc = $procById[$subId]
      if ($subProc -and ([string]$subProc.CommandLine -match '--type=renderer' -or [string]$subProc.CommandLine -match '--type=crashpad-handler')) {
        continue
      }
      if (-not $lowerMap.ContainsKey($subId)) {
        $lowerMap[$subId] = 'daemon-subtree'
      }
    }
  }
}

foreach ($p in $allProcs) {
  $id = [int]$p.ProcessId
  if ($excluded.Contains($id) -or $raiseMap.ContainsKey($id)) { continue }
  $name = [string]$p.Name
  $cmd = [string]$p.CommandLine
  if ($cmd -match '--type=renderer' -or $cmd -match '--type=crashpad-handler') { continue }

  if ($name -ieq 'agy.exe' -or $name -ieq 'omp.exe') {
    foreach ($subId in (Get-Subtree -RootPid $id -ChildrenMap $childrenByParent)) {
      if ($excluded.Contains($subId) -or $raiseMap.ContainsKey($subId)) { continue }
      $subProc = $procById[$subId]
      if ($subProc -and ([string]$subProc.CommandLine -match '--type=renderer' -or [string]$subProc.CommandLine -match '--type=crashpad-handler')) {
        continue
      }
      if (-not $lowerMap.ContainsKey($subId)) {
        $lowerMap[$subId] = if ($subId -eq $id) { 'agent' } else { 'agent-subtree' }
      }
    }
  } elseif ($name -ieq 'Orca.exe') {
    if (-not $lowerMap.ContainsKey($id)) { $lowerMap[$id] = 'orca' }
  } elseif ($name -ieq 'Telegram.exe') {
    if (-not $lowerMap.ContainsKey($id)) { $lowerMap[$id] = 'telegram' }
  } elseif ($name -ieq 'python.exe' -or $name -ieq 'pythonw.exe') {
    if (-not $lowerMap.ContainsKey($id)) { $lowerMap[$id] = 'background-python' }
  }
}

$priorCsvMap = @{}
if (Test-Path -LiteralPath $CsvPath) {
  try {
    foreach ($prevRow in @(Import-Csv -LiteralPath $CsvPath)) {
      $key = ([string]$prevRow.Pid) + '|' + ([string]$prevRow.ProcessName)
      if (-not $priorCsvMap.ContainsKey($key) -and $prevRow.OriginalPriority) {
        $priorCsvMap[$key] = [string]$prevRow.OriginalPriority
      }
    }
  } catch {
  }
}

$csvRows = New-Object 'System.Collections.Generic.List[object]'
$ts = (Get-Date).ToString('o')
$targets = New-Object 'System.Collections.Generic.List[object]'

foreach ($id in $raiseMap.Keys) {
  if ($excluded.Contains($id)) { continue }
  $proc = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $proc) { continue }
  $orig = 'Unknown'
  try { $orig = [string]$proc.PriorityClass } catch {}
  $key = ([string]$id) + '|' + $proc.ProcessName
  if ($priorCsvMap.ContainsKey($key)) { $orig = $priorCsvMap[$key] }
  $role = $raiseMap[$id]
  $csvRows.Add([pscustomobject]@{
    Pid = $id
    ProcessName = $proc.ProcessName
    OriginalPriority = $orig
    Role = $role
    Timestamp = $ts
  })
  $targets.Add([pscustomobject]@{ Pid = $id; Action = 'raise'; Role = $role; Proc = $proc })
}

foreach ($id in $lowerMap.Keys) {
  if ($excluded.Contains($id) -or $raiseMap.ContainsKey($id)) { continue }
  $proc = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $proc) { continue }
  $orig = 'Unknown'
  try { $orig = [string]$proc.PriorityClass } catch {}
  $key = ([string]$id) + '|' + $proc.ProcessName
  if ($priorCsvMap.ContainsKey($key)) { $orig = $priorCsvMap[$key] }
  $role = $lowerMap[$id]
  $csvRows.Add([pscustomobject]@{
    Pid = $id
    ProcessName = $proc.ProcessName
    OriginalPriority = $orig
    Role = $role
    Timestamp = $ts
  })
  $targets.Add([pscustomobject]@{ Pid = $id; Action = 'lower'; Role = $role; Proc = $proc })
}

$csvDir = Split-Path -Parent $CsvPath
if ($csvDir -and -not (Test-Path -LiteralPath $csvDir)) {
  New-Item -ItemType Directory -Path $csvDir -Force | Out-Null
}
if ($csvRows.Count -eq 0) {
  Set-Content -LiteralPath $CsvPath -Value 'Pid,ProcessName,OriginalPriority,Role,Timestamp' -Encoding UTF8
} else {
  $csvRows | Export-Csv -LiteralPath $CsvPath -NoTypeInformation -Encoding UTF8
}

$ecoStateMask = if ($Eco) { [uint32]1 } else { [uint32]0 }
$raisedCount = 0
$loweredCount = 0
$failedCount = 0

foreach ($t in $targets) {
  $proc = $t.Proc
  if ($t.Action -eq 'raise') {
    try {
      if ([string]$proc.PriorityClass -ne 'AboveNormal') {
        $proc.PriorityClass = [System.Diagnostics.ProcessPriorityClass]::AboveNormal
      }
      $raisedCount++
    } catch {
      $failedCount++
    }
  } else {
    $ok = $true
    try {
      $curPrio = [string]$proc.PriorityClass
      if ($curPrio -ne 'Idle' -and $curPrio -ne 'BelowNormal') {
        $proc.PriorityClass = [System.Diagnostics.ProcessPriorityClass]::BelowNormal
      }
    } catch {
      $ok = $false
    }
    $nativeRes = [AfEcoNative]::ApplyLowLimits([uint32]$t.Pid, [uint32]2, [uint32]1, $ecoStateMask)
    if ($nativeRes -ne 'OK') {
      $ok = $false
    }
    if ($ok) { $loweredCount++ } else { $failedCount++ }
  }
}

Write-Output ("AF_ECO_APPLY: self=" + $Self + " eco=" + [bool]$Eco + " raised=" + $raisedCount + " lowered=" + $loweredCount + " excluded=" + $excluded.Count + " failed=" + $failedCount + " csv=" + $CsvPath)
exit 0
