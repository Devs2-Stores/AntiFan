@echo off
setlocal EnableExtensions

set "APP_ROOT=%ANTIFAN_APP_ROOT%"
if "%APP_ROOT%"=="" (
  for %%I in ("%~dp0..") do set "APP_ROOT=%%~fI"
)
if not exist "%APP_ROOT%\node_modules\electron\dist\electron.exe" (
  if exist "E:\Work\apps\AntiFan\node_modules\electron\dist\electron.exe" (
    set "APP_ROOT=E:\Work\apps\AntiFan"
  )
)

set "ELECTRON_EXE=%APP_ROOT%\node_modules\electron\dist\electron.exe"
if not exist "%ELECTRON_EXE%" (
  >&2 echo [antifan-webhub] Khong tim thay Electron tai "%ELECTRON_EXE%"
  exit /b 1
)

set "ANTIFAN_NO_TERMINAL=1"
start "" /B /D "%APP_ROOT%" "%ELECTRON_EXE%" "%APP_ROOT%" --allow-eval --no-terminal %*
exit /b 0
