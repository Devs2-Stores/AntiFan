$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase

$refs = @(
  [System.Windows.Automation.AutomationElement].Assembly.Location,
  [System.Windows.Automation.ControlType].Assembly.Location,
  [System.Windows.Rect].Assembly.Location,
  'System.dll',
  'System.Core.dll'
)

$code = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public static class WinChromeInput {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll")]
    public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public INPUTUNION u;
    }

    const uint INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;
    const ushort VK_RETURN = 0x0D;
    const ushort VK_CONTROL = 0x11;
    const ushort VK_BACK = 0x08;
    const ushort VK_A = 0x41;
    const ushort VK_V = 0x56;
    const int SW_SHOW = 5;
    const int SW_RESTORE = 9;
    const uint GW_OWNER = 4;
    static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
    const uint SWP_NOSIZE = 0x0001;
    const uint SWP_NOMOVE = 0x0002;
    const uint SWP_SHOWWINDOW = 0x0040;
    const uint WM_CLOSE = 0x0010;

    public sealed class WindowHit {
        public long hwnd;
        public int pid;
        public string title;
        public string url;
    }

    public sealed class InspectResult {
        public long foregroundHwnd;
        public int foregroundPid;
        public string title;
        public string url;
        public bool hasEmailInput;
        public int otpInputCount;
        public bool focusedInDocument;
        public bool hasConsentButton;
        public List<string> turnstileTexts = new List<string>();
    }

    public static string ReadTitle(IntPtr hWnd) {
        var sb = new StringBuilder(512);
        GetWindowText(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static string ReadClass(IntPtr hWnd) {
        var sb = new StringBuilder(128);
        GetClassName(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static WindowHit FindChromeWindow(int[] allowedPids) {
        var pidSet = new HashSet<int>(allowedPids);
        WindowHit hit = null;
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            if (GetWindow(hWnd, GW_OWNER) != IntPtr.Zero) return true;
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (!pidSet.Contains((int)pid)) return true;
            string cls = ReadClass(hWnd);
            if (!string.Equals(cls, "Chrome_WidgetWin_1", StringComparison.OrdinalIgnoreCase)) return true;
            string title = ReadTitle(hWnd);
            if (string.IsNullOrWhiteSpace(title)) return true;
            RECT rect;
            if (!GetWindowRect(hWnd, out rect)) return true;
            int width = rect.Right - rect.Left;
            int height = rect.Bottom - rect.Top;
            if (width < 200 || height < 200) return true;
            string url = ReadAddressBarUrl(hWnd);
            hit = new WindowHit { hwnd = hWnd.ToInt64(), pid = (int)pid, title = title, url = url };
            return false;
        }, IntPtr.Zero);
        return hit;
    }

    static bool IsDescendantOf(AutomationElement el, AutomationElement ancestor) {
        if (el == null || ancestor == null) return false;
        try {
            var walker = TreeWalker.RawViewWalker;
            AutomationElement cur = el;
            for (int i = 0; i < 40 && cur != null; i++) {
                if (Automation.Compare(cur, ancestor)) return true;
                cur = walker.GetParent(cur);
            }
        } catch {}
        return false;
    }

    static AutomationElement FindDocument(AutomationElement root) {
        try {
            return root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document));
        } catch {
            return null;
        }
    }

    public static string ReadAddressBarUrl(IntPtr hWnd) {
        try {
            var root = AutomationElement.FromHandle(hWnd);
            if (root == null) return "";
            var doc = FindDocument(root);
            var edits = root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
            string fallback = "";
            for (int i = 0; i < edits.Count; i++) {
                var edit = edits[i];
                if (doc != null && IsDescendantOf(edit, doc)) continue;
                object pat;
                if (edit.TryGetCurrentPattern(ValuePattern.Pattern, out pat)) {
                    var val = (((ValuePattern)pat).Current.Value ?? "").Trim();
                    if (string.IsNullOrWhiteSpace(val)) continue;
                    var name = (edit.Current.Name ?? "").ToLowerInvariant();
                    if (name.Contains("address") || name.Contains("location") || name.Contains("\u0111\u1ecba ch\u1ec9")) {
                        return val;
                    }
                    if (val.Contains(".") || val.StartsWith("http", StringComparison.OrdinalIgnoreCase) || val.StartsWith("localhost", StringComparison.OrdinalIgnoreCase)) {
                        return val;
                    }
                    if (string.IsNullOrEmpty(fallback)) fallback = val;
                }
            }
            return fallback;
        } catch {}
        return "";
    }

    public static InspectResult Inspect(long expectedHwnd, bool includeDocProbe) {
        var fg = GetForegroundWindow();
        uint fgPid = 0;
        if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgPid);
        var res = new InspectResult {
            foregroundHwnd = fg.ToInt64(),
            foregroundPid = (int)fgPid,
            title = fg != IntPtr.Zero ? ReadTitle(fg) : "",
            url = fg != IntPtr.Zero ? ReadAddressBarUrl(fg) : ""
        };
        if (!includeDocProbe || expectedHwnd == 0) return res;

        try {
            var root = AutomationElement.FromHandle(new IntPtr(expectedHwnd));
            if (root == null) return res;
            var doc = FindDocument(root);
            if (doc == null) return res;
            try {
                var focused = AutomationElement.FocusedElement;
                res.focusedInDocument = focused != null && IsDescendantOf(focused, doc);
            } catch {}

            var edits = doc.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
            int nonPasswordEnabled = 0;
            for (int i = 0; i < edits.Count && i < 20; i++) {
                try {
                    var c = edits[i].Current;
                    if (c.IsEnabled && !c.IsPassword) nonPasswordEnabled++;
                } catch {}
            }
            res.hasEmailInput = nonPasswordEnabled >= 1;
            res.otpInputCount = nonPasswordEnabled;

            var walker = TreeWalker.ContentViewWalker;
            var queue = new Queue<AutomationElement>();
            queue.Enqueue(doc);
            int visited = 0;
            while (queue.Count > 0 && visited < 160) {
                var node = queue.Dequeue();
                visited++;
                try {
                    var cur = node.Current;
                    if (!string.IsNullOrWhiteSpace(cur.Name)) {
                        var name = cur.Name.Trim();
                        var low = name.ToLowerInvariant();
                        if (low.Contains("human") || low.Contains("con ng\u01b0\u1eddi") || low.Contains("turnstile") || low.Contains("cloudflare") || low.Contains("just a moment") || low.Contains("connection is secure") || low.Contains("th\u1eed th\u00e1ch")) {
                            res.turnstileTexts.Add(name);
                        }
                        if (cur.ControlType == ControlType.Button && (low == "\u0111\u1ed3ng \u00fd" || low == "cho ph\u00e9p" || low == "allow" || low == "approve" || low == "accept" || low == "ti\u1ebfp t\u1ee5c \u0111\u0103ng nh\u1eadp")) {
                            res.hasConsentButton = true;
                        }
                    }
                    var child = walker.GetFirstChild(node);
                    while (child != null && visited + queue.Count < 160) {
                        queue.Enqueue(child);
                        child = walker.GetNextSibling(child);
                    }
                } catch {}
            }
        } catch {}
        return res;
    }

    public static void ActivateWindow(long hwnd) {
        var h = new IntPtr(hwnd);
        if (h == IntPtr.Zero) return;
        var fg = GetForegroundWindow();
        uint dummyPid;
        uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummyPid) : 0;
        uint curTid = GetCurrentThreadId();
        uint targetTid = GetWindowThreadProcessId(h, out dummyPid);
        bool attachedFg = false;
        bool attachedTarget = false;
        bool needFallbackFocus = false;
        try {
            if (fgTid != 0 && fgTid != curTid) {
                attachedFg = AttachThreadInput(curTid, fgTid, true);
            }
            if (targetTid != 0 && targetTid != curTid && targetTid != fgTid) {
                attachedTarget = AttachThreadInput(curTid, targetTid, true);
            }
            if (IsIconic(h)) ShowWindow(h, SW_RESTORE);
            else ShowWindow(h, SW_SHOW);
            BringWindowToTop(h);
            SetForegroundWindow(h);
            if (GetForegroundWindow() != h) {
                needFallbackFocus = true;
                uint flags = SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW;
                SetWindowPos(h, HWND_TOPMOST, 0, 0, 0, 0, flags);
                SetWindowPos(h, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
                BringWindowToTop(h);
                SetForegroundWindow(h);
            }
        } finally {
            if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
            if (attachedFg) AttachThreadInput(curTid, fgTid, false);
        }
        if (needFallbackFocus) {
            try {
                var ae = AutomationElement.FromHandle(h);
                if (ae != null) ae.SetFocus();
            } catch {}
        }
    }

    public static void CloseWindowGracefully(long hwnd) {
        PostMessage(new IntPtr(hwnd), WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
    }

    public static bool FocusFirstDocumentInput(long hwnd) {
        var fg = GetForegroundWindow();
        if (fg.ToInt64() != hwnd) return false;
        var root = AutomationElement.FromHandle(fg);
        if (root == null) return false;
        var doc = FindDocument(root);
        if (doc == null) return false;
        var edits = doc.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
        for (int i = 0; i < edits.Count; i++) {
            try {
                var e = edits[i];
                if (!e.Current.IsEnabled || e.Current.IsPassword) continue;
                e.SetFocus();
                Thread.Sleep(60);
                var focused = AutomationElement.FocusedElement;
                if (focused != null && IsDescendantOf(focused, doc)) return true;
            } catch {}
        }
        return false;
    }

    public static bool ClickConsent(long hwnd) {
        var fg = GetForegroundWindow();
        if (fg.ToInt64() != hwnd) return false;
        var root = AutomationElement.FromHandle(fg);
        if (root == null) return false;
        var doc = FindDocument(root);
        if (doc == null) return false;
        var buttons = doc.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
        for (int i = 0; i < buttons.Count; i++) {
            try {
                var b = buttons[i];
                var name = (b.Current.Name ?? "").Trim().ToLowerInvariant();
                if (name == "\u0111\u1ed3ng \u00fd" || name == "cho ph\u00e9p" || name == "allow" || name == "approve" || name == "accept" || name == "ti\u1ebfp t\u1ee5c \u0111\u0103ng nh\u1eadp") {
                    object pat;
                    if (b.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) {
                        ((InvokePattern)pat).Invoke();
                        return true;
                    }
                }
            } catch {}
        }
        return false;
    }

    static bool VerifyForegroundForInput(long expectedHwnd, HashSet<int> pidSet) {
        var fg = GetForegroundWindow();
        if (fg.ToInt64() != expectedHwnd) return false;
        uint pid;
        GetWindowThreadProcessId(fg, out pid);
        if (!pidSet.Contains((int)pid)) return false;
        return true;
    }

    static bool VerifyFocusedInDocument(long expectedHwnd) {
        try {
            var root = AutomationElement.FromHandle(new IntPtr(expectedHwnd));
            var doc = root != null ? FindDocument(root) : null;
            var focused = AutomationElement.FocusedElement;
            return doc != null && focused != null && IsDescendantOf(focused, doc);
        } catch {
            return false;
        }
    }

    static INPUT VkInput(ushort vk, bool keyUp) {
        var inp = new INPUT();
        inp.type = INPUT_KEYBOARD;
        inp.u.ki.wVk = vk;
        inp.u.ki.dwFlags = keyUp ? KEYEVENTF_KEYUP : 0;
        return inp;
    }

    static INPUT UnicodeInput(char ch, bool keyUp) {
        var inp = new INPUT();
        inp.type = INPUT_KEYBOARD;
        inp.u.ki.wScan = ch;
        inp.u.ki.dwFlags = KEYEVENTF_UNICODE | (keyUp ? KEYEVENTF_KEYUP : 0);
        return inp;
    }

    static bool SendInputs(params INPUT[] inputs) {
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        return sent == (uint)inputs.Length;
    }

    public static string TypeEmailAndSubmit(long expectedHwnd, int[] allowedPids, string email) {
        var pidSet = new HashSet<int>(allowedPids);
        if (!VerifyForegroundForInput(expectedHwnd, pidSet)) return "WRONG_FOREGROUND_WINDOW:before-clear";
        if (!VerifyFocusedInDocument(expectedHwnd)) return "FOCUS_NOT_IN_DOCUMENT";
        if (!SendInputs(VkInput(VK_CONTROL, false), VkInput(VK_A, false), VkInput(VK_A, true), VkInput(VK_CONTROL, true))) return "SENDINPUT_FAILED";
        Thread.Sleep(25);
        if (!VerifyForegroundForInput(expectedHwnd, pidSet)) return "WRONG_FOREGROUND_WINDOW:before-backspace";
        if (!SendInputs(VkInput(VK_BACK, false), VkInput(VK_BACK, true))) return "SENDINPUT_FAILED";
        Thread.Sleep(25);
        foreach (char ch in email) {
            if (!VerifyForegroundForInput(expectedHwnd, pidSet)) return "WRONG_FOREGROUND_WINDOW:mid-type";
            if (!SendInputs(UnicodeInput(ch, false), UnicodeInput(ch, true))) return "SENDINPUT_FAILED";
            Thread.Sleep(12);
        }
        Thread.Sleep(40);
        if (!VerifyForegroundForInput(expectedHwnd, pidSet)) return "WRONG_FOREGROUND_WINDOW:before-enter";
        if (!VerifyFocusedInDocument(expectedHwnd)) return "FOCUS_NOT_IN_DOCUMENT";
        if (!SendInputs(VkInput(VK_RETURN, false), VkInput(VK_RETURN, true))) return "SENDINPUT_FAILED";
        return "OK";
    }

    public static string PasteOtp(long expectedHwnd, int[] allowedPids) {
        var pidSet = new HashSet<int>(allowedPids);
        if (!VerifyForegroundForInput(expectedHwnd, pidSet)) return "WRONG_FOREGROUND_WINDOW:before-paste";
        if (!VerifyFocusedInDocument(expectedHwnd)) {
            if (!FocusFirstDocumentInput(expectedHwnd)) return "FOCUS_NOT_IN_DOCUMENT";
        }
        if (!VerifyForegroundForInput(expectedHwnd, pidSet)) return "WRONG_FOREGROUND_WINDOW:pre-sendinput";
        if (!SendInputs(VkInput(VK_CONTROL, false), VkInput(VK_V, false), VkInput(VK_V, true), VkInput(VK_CONTROL, true))) return "SENDINPUT_FAILED";
        return "OK";
    }

    public static string PressEnter(long expectedHwnd, int[] allowedPids) {
        var pidSet = new HashSet<int>(allowedPids);
        if (!VerifyForegroundForInput(expectedHwnd, pidSet)) return "WRONG_FOREGROUND_WINDOW:before-enter";
        if (!VerifyFocusedInDocument(expectedHwnd)) return "FOCUS_NOT_IN_DOCUMENT";
        if (!SendInputs(VkInput(VK_RETURN, false), VkInput(VK_RETURN, true))) return "SENDINPUT_FAILED";
        return "OK";
    }
}
'@

Add-Type -Language CSharp -ReferencedAssemblies $refs -TypeDefinition $code

function Get-ChromePidsForRun([int]$launchedPid, [string]$userDataDir) {
  $pids = New-Object System.Collections.Generic.HashSet[int]
  if ($launchedPid -gt 0) { [void]$pids.Add($launchedPid) }
  $procs = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue
  $normDir = if ($userDataDir) { $userDataDir.ToLowerInvariant() } else { '' }
  foreach ($p in $procs) {
    $cmd = if ($p.CommandLine) { $p.CommandLine.ToLowerInvariant() } else { '' }
    if ($normDir -and $cmd.Contains($normDir)) { [void]$pids.Add([int]$p.ProcessId) }
    elseif ($launchedPid -gt 0 -and ([int]$p.ParentProcessId -eq $launchedPid -or $pids.Contains([int]$p.ParentProcessId))) { [void]$pids.Add([int]$p.ProcessId) }
  }
  return [int[]]@($pids)
}

function Write-Json($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))
}

Write-Json @{ ready = $true }

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $req = $line | ConvertFrom-Json
  $cmd = [string]$req.cmd
  try {
    if ($cmd -eq 'quit') {
      Write-Json @{ ok = $true }
      break
    }
    elseif ($cmd -eq 'findWindow') {
      $pids = Get-ChromePidsForRun ([int]$req.launchedPid) ([string]$req.userDataDir)
      $hit = if ($pids.Length -gt 0) { [WinChromeInput]::FindChromeWindow($pids) } else { $null }
      if ($null -ne $hit) {
        Write-Json @{ found = $true; hwnd = [string]$hit.hwnd; pid = [int]$hit.pid; allowedPids = @($pids); title = [string]$hit.title; url = [string]$hit.url }
      } else {
        Write-Json @{ found = $false; allowedPids = @($pids) }
      }
    }
    elseif ($cmd -eq 'activateWindow') {
      $targetHwnd = [int64]$req.hwnd
      [WinChromeInput]::ActivateWindow($targetHwnd)
      Start-Sleep -Milliseconds 180
      $ins = [WinChromeInput]::Inspect($targetHwnd, $false)
      Write-Json @{
        ok = $true
        activated = ($targetHwnd -ne 0 -and [int64]$ins.foregroundHwnd -eq $targetHwnd)
        foregroundHwnd = [string]$ins.foregroundHwnd
        foregroundPid = [int]$ins.foregroundPid
        title = [string]$ins.title
        url = [string]$ins.url
      }
    }
    elseif ($cmd -eq 'inspect') {
      $pids = Get-ChromePidsForRun ([int]$req.launchedPid) ([string]$req.userDataDir)
      $ins = [WinChromeInput]::Inspect([int64]$req.hwnd, [bool]$req.includeDocProbe)
      Write-Json @{
        ok = $true
        allowedPids = @($pids)
        foregroundHwnd = [string]$ins.foregroundHwnd
        foregroundPid = [int]$ins.foregroundPid
        title = [string]$ins.title
        url = [string]$ins.url
        hasEmailInput = [bool]$ins.hasEmailInput
        otpInputCount = [int]$ins.otpInputCount
        focusedInDocument = [bool]$ins.focusedInDocument
        hasConsentButton = [bool]$ins.hasConsentButton
        turnstileTexts = @($ins.turnstileTexts)
      }
    }
    elseif ($cmd -eq 'focusDocumentInput') {
      $ok = [WinChromeInput]::FocusFirstDocumentInput([int64]$req.hwnd)
      Write-Json @{ ok = [bool]$ok }
    }
    elseif ($cmd -eq 'typeEmailAndSubmit') {
      $pids = [int[]]@($req.allowedPids)
      $res = [WinChromeInput]::TypeEmailAndSubmit([int64]$req.hwnd, $pids, [string]$req.email)
      Write-Json @{ ok = ($res -eq 'OK'); code = $res }
    }
    elseif ($cmd -eq 'pasteOtp') {
      $pids = [int[]]@($req.allowedPids)
      $res = [WinChromeInput]::PasteOtp([int64]$req.hwnd, $pids)
      Write-Json @{ ok = ($res -eq 'OK'); code = $res }
    }
    elseif ($cmd -eq 'pressEnter') {
      $pids = [int[]]@($req.allowedPids)
      $res = [WinChromeInput]::PressEnter([int64]$req.hwnd, $pids)
      Write-Json @{ ok = ($res -eq 'OK'); code = $res }
    }
    elseif ($cmd -eq 'clickConsent') {
      $ok = [WinChromeInput]::ClickConsent([int64]$req.hwnd)
      Write-Json @{ ok = [bool]$ok }
    }
    elseif ($cmd -eq 'closeChrome') {
      $hwndVal = [string]$req.hwnd
      if ($hwndVal -and $hwndVal -ne '0') { [WinChromeInput]::CloseWindowGracefully([int64]$hwndVal) }
      Start-Sleep -Milliseconds 1200
      $pids = Get-ChromePidsForRun ([int]$req.launchedPid) ([string]$req.userDataDir)
      foreach ($p in $pids) {
        try {
          $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
          if ($proc -and $proc.ProcessName -eq 'chrome') { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue }
        } catch {}
      }
      Write-Json @{ ok = $true }
    }
    else {
      Write-Json @{ ok = $false; error = "unknown cmd: $cmd" }
    }
  } catch {
    Write-Json @{ ok = $false; error = $_.Exception.Message }
  }
}
