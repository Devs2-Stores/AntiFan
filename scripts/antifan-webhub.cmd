@echo off
setlocal EnableExtensions

set "APP_ROOT=%ANTIFAN_APP_ROOT%"
if "%APP_ROOT%"=="" (
  for %%I in ("%~dp0..") do set "APP_ROOT=%%~fI"
)
for %%I in ("%APP_ROOT%\.") do set "APP_ROOT=%%~fI"
if not exist "%APP_ROOT%\node_modules\electron\dist\electron.exe" (
  if exist "E:\Work\apps\AntiFan\node_modules\electron\dist\electron.exe" (
    set "APP_ROOT=E:\Work\apps\AntiFan"
  )
)

set "APP_ARG=%APP_ROOT%"
if "%APP_ARG:~-1%"=="\" set "APP_ARG=%APP_ARG%."
set "ELECTRON_EXE=%APP_ROOT%\node_modules\electron\dist\electron.exe"
if "%APP_ROOT:~-1%"=="\" set "ELECTRON_EXE=%APP_ROOT%node_modules\electron\dist\electron.exe"
if not exist "%ELECTRON_EXE%" (
  >&2 echo [antifan-webhub] Khong tim thay Electron tai "%ELECTRON_EXE%"
  exit /b 1
)

set "ANTIFAN_NO_TERMINAL=1"
start "" /B /D "%APP_ARG%" "%ELECTRON_EXE%" "%APP_ARG%" --allow-eval --no-terminal %*
exit /b 0
