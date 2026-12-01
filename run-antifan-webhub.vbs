' AntiFan Web Hub - Pure Browser Background Launcher (--no-terminal)
' Launches AntiFan via scripts\run-electron.cjs with --allow-eval --no-terminal without showing a console window.
Set fso = CreateObject("Scripting.FileSystemObject")
Set WshShell = CreateObject("WScript.Shell")

appRoot = fso.GetParentFolderName(WScript.ScriptFullName)
scriptPath = fso.BuildPath(appRoot, "scripts\run-electron.cjs")

WshShell.Environment("PROCESS")("ANTIFAN_NO_TERMINAL") = "1"
WshShell.CurrentDirectory = appRoot
WshShell.Run """node.exe"" """ & scriptPath & """ . --allow-eval --no-terminal", 0, False
