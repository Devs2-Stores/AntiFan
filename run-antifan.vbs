' AntiFan Browser Desktop - Development Background Launcher
' Launches Electron with --allow-eval, coherent with dev.mjs and run-electron.cjs (dev mode).
' Runs from the folder this script lives in, so the one checkout that holds it is the app that starts.
Set Fso = CreateObject("Scripting.FileSystemObject")
Set WshShell = CreateObject("WScript.Shell")
Root = Fso.GetParentFolderName(WScript.ScriptFullName)
WshShell.CurrentDirectory = Root
WshShell.Run """" & Root & "\node_modules\electron\dist\electron.exe"" """ & Root & """ --allow-eval", 0, False
