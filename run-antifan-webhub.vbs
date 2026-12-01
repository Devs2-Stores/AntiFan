' AntiFan Web Hub - Pure Browser Background Launcher (--no-terminal)
' Launches Electron with --allow-eval --no-terminal without showing a console window.
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "E:\Work\apps\AntiFan"
WshShell.Run """E:\Work\apps\AntiFan\node_modules\electron\dist\electron.exe"" ""E:\Work\apps\AntiFan"" --allow-eval --no-terminal", 0, False
