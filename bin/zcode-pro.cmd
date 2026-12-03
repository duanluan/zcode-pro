@echo off
rem ZCode Pro launcher (Windows)
rem Prefers the Node runtime bundled with ZCode (ELECTRON_RUN_AS_NODE), so no Node.js
rem install is needed; falls back to system node when ZCode is missing or its runtime
rem preflight fails (node 22+ required, older builds lack global WebSocket).
rem Exit codes pass through unchanged (scripts/CI can rely on them); flow is chained
rem with goto because %errorlevel% inside parenthesized blocks is expanded at parse
rem time and shows stale values.
rem NOTE: keep every comment in this file pure ASCII. Non-ASCII comments in a batch
rem file get parsed in the console codepage; on a GBK system the UTF-8 bytes shift the
rem parser off the line boundaries and comment fragments run as commands. Also never
rem put a lone percent sign in a comment: cmd pairs it with the next one across lines
rem and swallows everything between as a variable name, shifting every later pairing.
setlocal
set "SCRIPT_DIR=%~dp0"
set "APP_DIR=%SCRIPT_DIR%.."
set "ENTRY=%APP_DIR%\cli.mjs"

rem ---- Locate the ZCode executable (keep in sync with src/host/paths.mjs and scripts/install.ps1) ----
rem Known limitation: reg query returns REG_EXPAND_SZ values unexpanded (paths.mjs
rem expands them in valueAfter). cmd has no reliable way to expand them a second time
rem (call set breaks on paths containing percent signs), so they are not expanded
rem here; the install scripts only write REG_SZ values, which are unaffected.
set "ZCODE_BIN=%ZCODEPRO_ZCODE_PATH%"
rem The user-level ZCODEPRO_ZCODE_PATH (written by install.ps1 -ZCodePath) does not
rem reach already-running Explorer processes; fall back to the registry so no logout
rem is needed (issue #1).
if not exist "%ZCODE_BIN%" for /f "tokens=2*" %%A in (
  'reg query "HKCU\Environment" /v ZCODEPRO_ZCODE_PATH 2^>nul'
) do if not exist "%ZCODE_BIN%" if exist "%%B" set "ZCODE_BIN=%%B"
if not exist "%ZCODE_BIN%" set "ZCODE_BIN=%LOCALAPPDATA%\Programs\ZCode\ZCode.exe"
if not exist "%ZCODE_BIN%" set "ZCODE_BIN=%PROGRAMFILES%\ZCode\ZCode.exe"
rem Custom install dir: look up App Paths in registry (per-machine then per-user).
if not exist "%ZCODE_BIN%" for /f "tokens=2*" %%A in (
  'reg query "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\zcode.exe" /ve 2^>nul ^|^|
   reg query "HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\zcode.exe" /ve 2^>nul'
) do if not exist "%ZCODE_BIN%" if exist "%%B" set "ZCODE_BIN=%%B"
rem Last resort: the NSIS installer writes no App Paths and the uninstall-table
rem DisplayIcon often points at uninstallerIcon.ico, so derive ZCode.exe from its
rem directory (verified on the win11 VM, issue #1). Check each candidate, first hit wins.
if not exist "%ZCODE_BIN%" for /f "tokens=2*" %%A in (
  'reg query "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall" /s /v DisplayIcon 2^>nul ^| findstr /i "zcode" ^|^|
   reg query "HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall" /s /v DisplayIcon 2^>nul ^| findstr /i "zcode" ^|^|
   reg query "HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall" /s /v DisplayIcon 2^>nul ^| findstr /i "zcode"'
) do if not defined ZCODEPRO_UNINST_DIR if exist "%%~dpBZCode.exe" set "ZCODEPRO_UNINST_DIR=%%~dpB"
if defined ZCODEPRO_UNINST_DIR set "ZCODE_BIN=%ZCODEPRO_UNINST_DIR%ZCode.exe"

rem ---- Prefer the ZCode runtime: run its preflight first (failure means the runtime
rem is unusable, fall back to node) ----
if exist "%ZCODE_BIN%" (
  set "ELECTRON_RUN_AS_NODE=1"
  "%ZCODE_BIN%" -e "process.exit(0)" >nul 2>nul
  if not errorlevel 1 goto run_zcode
)

where node >nul 2>nul
if errorlevel 1 goto fail
node --no-warnings "%ENTRY%" %*
exit /b %errorlevel%

:run_zcode
"%ZCODE_BIN%" --no-warnings "%ENTRY%" %*
exit /b %errorlevel%

:fail
echo [zcodepro] Neither Node.js nor the ZCode executable was found. Install Node.js ^>= 22 or set ZCODEPRO_ZCODE_PATH. 1>&2
rem Shortcut launches run with a hidden console, so also write a diagnostic log
rem (issue #1); rotate it past 524KB. The log directory matches winLog in
rem src/host/main.mjs (ZCODE_DATA_BASE_DIR relocatable data root).
set "ZP_LOGDIR=%ZCODE_DATA_BASE_DIR%\.zcode"
if "%ZP_LOGDIR%"=="\.zcode" set "ZP_LOGDIR=%USERPROFILE%\.zcode"
if not exist "%ZP_LOGDIR%" mkdir "%ZP_LOGDIR%" >nul 2>nul
for %%I in ("%ZP_LOGDIR%\zcodepro.log") do if exist "%%~I" if %%~zI GTR 524288 move /y "%%~I" "%%~dpnI.log.old" >nul 2>nul
echo [%DATE% %TIME%] neither node nor ZCode executable found >> "%ZP_LOGDIR%\zcodepro.log"
exit /b 1
