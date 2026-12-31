@echo off
setlocal enabledelayedexpansion
chcp 65001 >nul
title Vasler - Build

REM ============================================================
REM  Vasler - build script (Node.js + TypeScript, no Electron)
REM  Produces:
REM    - dist\                       (compiled server + core JS)
REM    - release\Vasler-v<ver>\      (portable folder, ready to run)
REM    - release\Vasler-Portable-v<ver>.zip  (portable ZIP, optional)
REM  A smoke test boots the built server and checks UI + API.
REM ============================================================

REM  The build menu asks what to do after compiling. To skip the menu:
REM    build.bat --yes             ZIP + smoke test, no menu
REM    build.bat --zip             portable ZIP only
REM    build.bat --folder          portable folder only, no ZIP
REM    build.bat --all             ZIP + smoke test
REM    build.bat --none            skip the ZIP and the smoke test
REM    build.bat --no-zip          drop the ZIP from the default
REM    build.bat --no-test         skip the smoke test
REM    build.bat --test            run the smoke test only (no ZIP)
REM    build.bat --run             start the server after building
REM    build.bat --clean           remove dist\ and release\ first
REM    build.bat --dry-run         show tool versions + plan, build nothing
REM    build.bat --help            this list
REM  The menu is skipped when CI is set or stdin is piped.

REM ---------- Resolve root ----------
set "SELF=%~f0"
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
set "DIST=%ROOT%\dist"
set "RELEASE=%ROOT%\release"
set "STAGE_DIR="
set "ZIP_BUILT="
set "TEST_OK="
set "VERSION_JSON=%ROOT%\version.json"

REM ---------- Command line ----------
set "WANT_ZIP=1"
set "WANT_TEST=1"
set "WANT_RUN="
set "ASK=1"
set "DRY_RUN="
set "CLEAN="

:args_loop
if "%~1"=="" goto :args_done
set "ARG_OK="
if /i "%~1"=="--dry-run"   ( set "DRY_RUN=1" & set "ARG_OK=1" )
if /i "%~1"=="--clean"     ( set "CLEAN=1" & set "ARG_OK=1" )
if /i "%~1"=="--yes"       ( set "ASK=" & set "ARG_OK=1" )
if /i "%~1"=="-y"          ( set "ASK=" & set "ARG_OK=1" )
if /i "%~1"=="--no-prompt" ( set "ASK=" & set "ARG_OK=1" )
if /i "%~1"=="--all"       ( set "WANT_ZIP=1" & set "WANT_TEST=1" & set "ASK=" & set "ARG_OK=1" )
if /i "%~1"=="--none"      ( set "WANT_ZIP=" & set "WANT_TEST=" & set "WANT_RUN=" & set "ASK=" & set "ARG_OK=1" )
if /i "%~1"=="--no-zip"    ( set "WANT_ZIP=" & set "ASK=" & set "ARG_OK=1" )
if /i "%~1"=="--zip"       ( set "WANT_ZIP=1" & set "ASK=" & set "ARG_OK=1" )
if /i "%~1"=="--folder"    ( set "WANT_ZIP=" & set "ASK=" & set "ARG_OK=1" )
if /i "%~1"=="--test"      ( set "WANT_ZIP=" & set "WANT_TEST=1" & set "ASK=" & set "ARG_OK=1" )
if /i "%~1"=="--no-test"   ( set "WANT_TEST=" & set "ASK=" & set "ARG_OK=1" )
if /i "%~1"=="--run"       ( set "WANT_RUN=1" & set "ASK=" & set "ARG_OK=1" )
if /i "%~1"=="--no-run"    ( set "WANT_RUN=" & set "ASK=" & set "ARG_OK=1" )
if /i "%~1"=="--help" ( call :usage & exit /b 0 )
if /i "%~1"=="-h"     ( call :usage & exit /b 0 )
if /i "%~1"=="/?"     ( call :usage & exit /b 0 )
if not defined ARG_OK (
    echo   [ERR] unknown option: %~1
    call :usage
    exit /b 1
)
shift
goto :args_loop
:args_done

REM Unattended runs (CI) never wait on a menu or a keypress.
if defined CI set "ASK="
set "PAUSE_CMD=pause"
if defined CI set "PAUSE_CMD=rem"

REM ---------- PATH ----------
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"

echo.
echo ============================================================
echo   Vasler - BUILD
echo   Root: %ROOT%
echo ============================================================
echo.

REM ---------- Toolchain check ----------
echo [setup] checking toolchain...
where node >nul 2>nul || (echo   [ERR] node not found - install Node.js 20 or newer from https://nodejs.org/ & goto :fail)
for /f %%A in ('node -p "process.versions.node.split('.')[0]"') do set "NODE_MAJOR=%%A"
if !NODE_MAJOR! LSS 20 (echo   [ERR] Node.js 20 or newer is required ^(found !NODE_MAJOR!^) & goto :fail)
for /f "delims=" %%V in ('node -v') do set "NODE_VER=%%V"
echo   [ok] node !NODE_VER!
where npm >nul 2>nul || (echo   [ERR] npm not found - reinstall Node.js with npm included & goto :fail)
for /f "delims=" %%V in ('npm -v') do set "NPM_VER=%%V"
echo   [ok] npm !NPM_VER!

REM ---------- Version ----------
if not exist "%VERSION_JSON%" (
    echo   [ERR] version.json is missing - cannot name the release artifacts.
    goto :fail
)
set "APP_VERSION="
for /f "usebackq delims=" %%V in (`node -p "require(process.env.VERSION_JSON).version"`) do set "APP_VERSION=%%V"
if not defined APP_VERSION (
    echo   [ERR] version.json has no version field.
    goto :fail
)
set "STAGE_DIR=%RELEASE%\Vasler-v%APP_VERSION%"
set "ZIP_NAME=Vasler-Portable-v%APP_VERSION%.zip"
echo   [ok] version v%APP_VERSION%
echo.

REM ---------- optional: --dry-run ----------
if defined DRY_RUN (
    echo [dry-run] nothing will be written or compiled.
    echo   root:        %ROOT%
    echo   version:     v%APP_VERSION%
    echo   node:        !NODE_VER!
    echo   npm:         !NPM_VER!
    echo   compile:     node node_modules\typescript\bin\tsc -p tsconfig.json
    echo   output:      %DIST%
    echo   smoke test:  node scripts\smoke-test.js
    echo   stage:       %STAGE_DIR%\
    echo   zip:         %RELEASE%\%ZIP_NAME%
    echo.
    exit /b 0
)

REM ---------- Build options ----------
REM Asked before anything is compiled.
if defined ASK (
    call :build_menu
    if errorlevel 1 (
        echo.
        echo   Cancelled - nothing was built.
        echo.
        %PAUSE_CMD%
        exit /b 2
    )
)

set "SHOW_ZIP=no"
if defined WANT_ZIP set "SHOW_ZIP=yes"
set "SHOW_TEST=no"
if defined WANT_TEST set "SHOW_TEST=yes"
set "SHOW_RUN=no"
if defined WANT_RUN set "SHOW_RUN=yes"
echo   Plan:  portable ZIP = !SHOW_ZIP!,  smoke test = !SHOW_TEST!,  run after build = !SHOW_RUN!
if not defined WANT_ZIP if not defined WANT_TEST echo   Nothing to package - only dist\ will be produced.
echo.

REM ============================================================
REM  STEP 1 - Dependencies
REM ============================================================
echo [1/7] Dependencies...
cd /d "%ROOT%"
set "DEPS_OK="
if exist "%ROOT%\node_modules\typescript\bin\tsc" if exist "%ROOT%\node_modules\adm-zip\package.json" set "DEPS_OK=1"
if defined DEPS_OK (
    echo   [ok] dependencies already installed
) else (
    set "NPM_RC=1"
    for /L %%I in (1,1,3) do (
        if not "!NPM_RC!"=="0" (
            echo   npm install ^(attempt %%I/3^)...
            call npm install --no-audit --no-fund
            set "NPM_RC=!errorlevel!"
            if not "!NPM_RC!"=="0" (
                echo   [warn] npm install failed ^(exit !NPM_RC!^)
                if %%I LSS 3 ping -n 4 127.0.0.1 >nul
            )
        )
    )
    if not exist "%ROOT%\node_modules\typescript\bin\tsc" (
        echo   [ERR] typescript is not installed - npm install failed
        goto :fail
    )
    if not exist "%ROOT%\node_modules\adm-zip\package.json" (
        echo   [ERR] adm-zip is not installed - npm install failed
        goto :fail
    )
    echo   [ok] dependencies installed
)

REM ============================================================
REM  STEP 2 - Clean
REM ============================================================
echo.
echo [2/7] Clean...
if exist "%DIST%" (
    rmdir /s /q "%DIST%" >nul 2>nul
    if exist "%DIST%" (
        echo   [ERR] cannot delete %DIST% - close any running Vasler server and rebuild.
        goto :fail
    )
)
if defined CLEAN (
    if exist "%RELEASE%" (
        rmdir /s /q "%RELEASE%" >nul 2>nul
        if exist "%RELEASE%" (
            echo   [ERR] cannot delete %RELEASE% - close anything using it and rebuild.
            goto :fail
        )
    )
)
echo   [ok] dist cleaned

REM ============================================================
REM  STEP 3 - TypeScript compile
REM ============================================================
echo.
echo [3/7] TypeScript compile...
cd /d "%ROOT%"
node "%ROOT%\node_modules\typescript\bin\tsc" -p "%ROOT%\tsconfig.json"
if errorlevel 1 (echo   [ERR] tsc failed - see errors above & goto :fail)
if not exist "%DIST%\server\server.js" (echo   [ERR] dist\server\server.js was not produced & goto :fail)
node --check "%ROOT%\src\renderer\app.js"
if errorlevel 1 (echo   [ERR] renderer app.js syntax check failed & goto :fail)
for %%A in ("%DIST%\server\server.js") do set "SERVER_SIZE=%%~zA"
echo   [ok] dist\server\server.js ^(!SERVER_SIZE! bytes^)
echo   [ok] renderer app.js syntax OK

REM ============================================================
REM  STEP 4 - Smoke test
REM ============================================================
echo.
echo [4/7] Smoke test...
if not defined WANT_TEST (
    echo   [skip] smoke test not selected
    goto :step5
)
node "%ROOT%\scripts\smoke-test.js"
if errorlevel 1 (echo   [ERR] smoke test failed & goto :fail)
set "TEST_OK=1"

REM ============================================================
REM  STEP 5 - Portable folder
REM ============================================================
:step5
echo.
echo [5/7] Portable folder...
if exist "%STAGE_DIR%" (
    rmdir /s /q "%STAGE_DIR%" >nul 2>nul
    if exist "%STAGE_DIR%" (
        REM The folder itself is locked (usually a browser or terminal started from the
        REM previous portable build keeps it as its working directory). The files inside
        REM can still be replaced, so clear the contents and stage in place.
        for /d %%D in ("%STAGE_DIR%\*") do rmdir /s /q "%%D" >nul 2>nul
        del /f /q "%STAGE_DIR%\*" >nul 2>nul
        echo   [warn] %STAGE_DIR% is in use - updating its contents in place.
        echo          Close the browser/terminal started from it, then rebuild for a clean folder.
    )
)
if not exist "%STAGE_DIR%" mkdir "%STAGE_DIR%" >nul 2>nul
if not exist "%STAGE_DIR%" (
    echo   [ERR] cannot create %STAGE_DIR%
    goto :fail
)

robocopy "%DIST%" "%STAGE_DIR%\dist" /E /NFL /NDL /NJH /NJS /NC /NS >nul
if errorlevel 8 (echo   [ERR] dist copy into the portable stage failed ^(robocopy !errorlevel!^) & goto :fail)
robocopy "%ROOT%\src\renderer" "%STAGE_DIR%\src\renderer" /E /NFL /NDL /NJH /NJS /NC /NS >nul
if errorlevel 8 (echo   [ERR] renderer copy into the portable stage failed ^(robocopy !errorlevel!^) & goto :fail)
robocopy "%ROOT%\scripts\windows" "%STAGE_DIR%\scripts\windows" /E /NFL /NDL /NJH /NJS /NC /NS >nul
if errorlevel 8 (echo   [ERR] tray helper copy into the portable stage failed ^(robocopy !errorlevel!^) & goto :fail)
robocopy "%ROOT%\node_modules\adm-zip" "%STAGE_DIR%\node_modules\adm-zip" /E /NFL /NDL /NJH /NJS /NC /NS >nul
if errorlevel 8 (echo   [ERR] adm-zip copy into the portable stage failed ^(robocopy !errorlevel!^) & goto :fail)

if exist "%ROOT%\assets\icon.png" (
    if not exist "%STAGE_DIR%\assets" mkdir "%STAGE_DIR%\assets" >nul 2>nul
    copy /Y "%ROOT%\assets\icon.png" "%STAGE_DIR%\assets\icon.png" >nul 2>nul
)
for %%F in (package.json version.json README.md README_fa.md LICENSE) do (
    if exist "%ROOT%\%%F" (
        copy /Y "%ROOT%\%%F" "%STAGE_DIR%\%%F" >nul 2>nul
        if errorlevel 1 (echo   [ERR] cannot copy %%F into the portable stage & goto :fail)
    )
)

REM Portable launcher: double-click to start the local server.
REM When Settings has "Hidden launch" on, the server marker file exists and the
REM launcher starts node in the background with no console window via PowerShell.
(
    echo @echo off
    echo setlocal
    echo chcp 65001 ^>nul
    echo title Vasler
    echo cd /d "%%~dp0"
    echo where node ^>nul 2^>nul
    echo if errorlevel 1 ^(
    echo     echo Node.js 20 or newer is required. Download: https://nodejs.org/
    echo     pause
    echo     exit /b 1
    echo ^)
    echo if not exist "%%USERPROFILE%%\.vasler\hidden-launch.on" goto visible
    echo set "VASLER_DIR=%%~dp0"
    echo powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath node -ArgumentList 'dist\server\server.js --hidden' -WorkingDirectory $env:VASLER_DIR -WindowStyle Hidden" ^>nul 2^>nul
    echo if not errorlevel 1 exit /b 0
    echo :visible
    echo echo Starting Vasler... close this window to stop the server.
    echo echo Your browser will open at http://127.0.0.1:47821/
    echo node dist\server\server.js
    echo exit /b %%errorlevel%%
) > "%STAGE_DIR%\Vasler.bat"

REM Portable README
(
    echo Vasler - Portable v%APP_VERSION%
    echo ============================================
    echo.
    echo CONTENTS:
    echo   Vasler.bat            - double-click to start the local server and open the UI
    echo   dist\                 - compiled Node.js server and core
    echo   src\renderer\         - browser UI files ^(HTML / CSS / JS^)
    echo   scripts\windows\Vasler-tray.ps1 - tray icon helper for hidden mode
    echo   node_modules\adm-zip\ - the only runtime dependency
    echo   assets\icon.png       - app icon
    echo.
    echo HOW TO RUN:
    echo   1. Install Node.js 20 or newer: https://nodejs.org/
    echo   2. Double-click "Vasler.bat"
    echo   3. Your browser opens http://127.0.0.1:47821/
    echo.
    echo OPTIONS:
    echo   Set VASLER_PORT to use another port.
    echo   Set VASLER_NO_OPEN=1 to skip opening the browser.
    echo   Run "node dist\server\server.js --no-open" to skip opening the browser.
    echo   Settings ^> Hidden launch ^(on/off^): start Vasler.bat in the background
    echo   with no console window and a tray icon next to the clock.
    echo   Marker file: %%USERPROFILE%%\.vasler\hidden-launch.on
    echo.
    echo HOW TO CLOSE WHEN HIDDEN:
    echo   - Right-click the Vasler tray icon ^(notification area^) and pick
    echo     "Stop Vasler & Exit", or double-click it to open the UI again.
    echo   - Or open Settings ^> Stop server in the UI.
    echo   - Last resort: end the node.exe process in Task Manager.
    echo.
    echo DATA:
    echo   Settings, repositories and proxy output live in %%USERPROFILE%%\.vasler\
    echo   Nothing is written inside this folder.
    echo.
    echo LICENSE: ISC
) > "%STAGE_DIR%\README-PORTABLE.txt"

REM Verify staged copies are the fresh build.
call :same "%DIST%\server\server.js" "%STAGE_DIR%\dist\server\server.js"
if errorlevel 1 goto :fail
call :same "%ROOT%\src\renderer\index.html" "%STAGE_DIR%\src\renderer\index.html"
if errorlevel 1 goto :fail
if not exist "%STAGE_DIR%\Vasler.bat" (echo   [ERR] Vasler.bat was not created & goto :fail)
if not exist "%STAGE_DIR%\scripts\windows\Vasler-tray.ps1" (echo   [ERR] the tray helper was not staged & goto :fail)
findstr /C:"hidden-launch.on" "%STAGE_DIR%\Vasler.bat" >nul
if errorlevel 1 (echo   [ERR] Vasler.bat is missing the hidden-launch option & goto :fail)
findstr /C:"WindowStyle Hidden" "%STAGE_DIR%\Vasler.bat" >nul
if errorlevel 1 (echo   [ERR] Vasler.bat is missing the hidden start command & goto :fail)
findstr /C:"--hidden" "%STAGE_DIR%\Vasler.bat" >nul
if errorlevel 1 (echo   [ERR] Vasler.bat is missing the hidden-mode flag & goto :fail)
echo   [ok] release\Vasler-v%APP_VERSION%\ staged ^(server.js !SERVER_SIZE! bytes^)

REM ============================================================
REM  STEP 6 - Portable ZIP
REM ============================================================
echo.
echo [6/7] Portable ZIP...
if not defined WANT_ZIP (
    echo   [skip] portable ZIP not selected
    goto :step7
)
if exist "%RELEASE%\%ZIP_NAME%" del /f /q "%RELEASE%\%ZIP_NAME%" >nul 2>nul
powershell -NoProfile -Command "Compress-Archive -Path '%STAGE_DIR%\*' -DestinationPath '%RELEASE%\%ZIP_NAME%' -Force" >nul 2>nul
if errorlevel 1 (
    echo   [warn] Compress-Archive failed - no portable ZIP was produced
    if exist "%RELEASE%\%ZIP_NAME%" del /f /q "%RELEASE%\%ZIP_NAME%" >nul 2>nul
) else if exist "%RELEASE%\%ZIP_NAME%" (
    for %%A in ("%RELEASE%\%ZIP_NAME%") do set "ZIP_SIZE=%%~zA"
    set "ZIP_BUILT=1"
    echo   [ok] %ZIP_NAME% ^(!ZIP_SIZE! bytes^)
) else (
    echo   [warn] zip creation failed
)

REM ============================================================
REM  STEP 7 - Finished
REM ============================================================
:step7
echo.
echo [7/7] Summary...
echo.
echo ---------- release ----------
if exist "%RELEASE%" (dir /b "%RELEASE%") else (echo   no release folder - nothing was packaged)
echo.
echo ============================================================
echo   BUILD OK
echo.
echo   Version:    v%APP_VERSION%
echo   Server:     %DIST%\server\server.js
if defined TEST_OK (
    echo   Smoke test: passed
) else if defined WANT_TEST (
    echo   Smoke test: NOT PASSED - see [4/7] above
) else (
    echo   Smoke test: skipped - not selected
)
if defined ZIP_BUILT (
    echo   Portable:   %RELEASE%\%ZIP_NAME%
) else if defined WANT_ZIP (
    echo   Portable:   NOT BUILT - see [6/7] above
) else (
    echo   Portable:   skipped - ZIP not selected
)
echo   Folder:     %STAGE_DIR%
echo ============================================================
echo.

if defined WANT_RUN (
    echo   Starting server in a new window...
    start "Vasler Server" /D "%ROOT%" cmd /k node dist\server\server.js
)

if not defined CI (
    if defined ZIP_BUILT (
        choice /C YN /M "Open release folder now"
        if errorlevel 2 goto :end
        explorer "%RELEASE%"
    )
)

:end
echo.
%PAUSE_CMD%
exit /b 0

:fail
echo.
echo ============================================================
echo   BUILD FAILED
echo ============================================================
echo.
%PAUSE_CMD%
exit /b 1

REM ---------- helper: usage ----------
:usage
echo.
echo   build.bat [options]
echo.
echo   With no options a menu opens first and asks what to package.
echo.
echo     --yes, -y        no menu: build, smoke test and portable ZIP
echo     --zip            build and produce the portable ZIP
echo     --folder         build the portable folder only, no ZIP
echo     --all            build, smoke test and portable ZIP
echo     --none           compile only, skip the ZIP and the smoke test
echo     --no-zip         default minus the portable ZIP
echo     --no-test        skip the smoke test
echo     --test           run the smoke test only, no ZIP
echo     --run            start the server after building
echo     --clean          remove dist\ and release\ before building
echo     --dry-run        show tool versions and plan, build nothing
echo     --help, -h, /?   this text
echo.
echo   The menu is skipped when CI is set in the environment.
echo.
exit /b 0

REM ---------- helper: build menu (TUI) ----------
REM Runs the PowerShell menu stored at the end of this file and copies its
REM answer into WANT_ZIP / WANT_TEST / WANT_RUN. Returns errorlevel 1 when
REM the user cancelled, 0 otherwise. PowerShell exit codes: 100 + mask
REM (1 = ZIP, 2 = smoke test, 4 = run), 190 = cancelled, 191 = no
REM interactive console (keep defaults), anything else = fall back to Y/N.
:build_menu
set "NG_SELF=%SELF%"
set "NG_VER=%APP_VERSION%"
set "NG_ZIP=0"
if defined WANT_ZIP set "NG_ZIP=1"
set "NG_TEST=0"
if defined WANT_TEST set "NG_TEST=1"
set "NG_RUN=0"
if defined WANT_RUN set "NG_RUN=1"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$t = [IO.File]::ReadAllText($env:NG_SELF); $m = [regex]::Match($t, '(?s)\n#MENU-BEGIN\r?\n(.*?)\n#MENU-END'); if (-not $m.Success) { exit 1 }; & ([scriptblock]::Create($m.Groups[1].Value))"
set "MENU_RC=!errorlevel!"
if "!MENU_RC!"=="190" exit /b 1
if "!MENU_RC!"=="191" exit /b 0
if !MENU_RC! GEQ 100 if !MENU_RC! LEQ 107 (
    set /a "MENU_MASK=MENU_RC-100"
    set "WANT_ZIP="
    set "WANT_TEST="
    set "WANT_RUN="
    set /a "MENU_Z=MENU_MASK & 1"
    set /a "MENU_T=(MENU_MASK >> 1) & 1"
    set /a "MENU_R=(MENU_MASK >> 2) & 1"
    if !MENU_Z!==1 set "WANT_ZIP=1"
    if !MENU_T!==1 set "WANT_TEST=1"
    if !MENU_R!==1 set "WANT_RUN=1"
    exit /b 0
)
echo   [warn] menu unavailable - PowerShell returned !MENU_RC! - using plain prompts
call :ask_yn "Produce the portable ZIP" WANT_ZIP
call :ask_yn "Run the smoke test" WANT_TEST
call :ask_yn "Start the server after building" WANT_RUN
exit /b 0

REM ---------- helper: Y/N prompt ----------
REM call :ask_yn "question" VARNAME   (sets VARNAME=1 on Y, empties it on N)
:ask_yn
choice /C YN /M %1
if errorlevel 2 (
    set "%~2="
) else (
    set "%~2=1"
)
exit /b 0

REM ---------- helper: compare two files ----------
:same
fc /b "%~1" "%~2" >nul 2>nul
if not errorlevel 1 exit /b 0
echo   [ERR] staged copy is not the fresh build: %~2
echo         Something is holding the file - close it and rebuild.
exit /b 1

REM ============================================================
REM  Build menu source (PowerShell). Never executed by cmd: the code above
REM  always ends in exit /b before reaching this point. :build_menu copies
REM  the lines between the BEGIN and END marker out of this file and runs
REM  them. Keep this block ASCII, and never start a line with a colon,
REM  because cmd scans every line start for labels.
REM ============================================================
#MENU-BEGIN
# In : env NG_ZIP, NG_TEST, NG_RUN (1 = preselected), NG_VER
# Out: exit code 100 + mask (1 = ZIP, 2 = smoke test, 4 = run),
#      190 = cancelled, 191 = no interactive console, 192 = menu error
$ErrorActionPreference = 'Stop'
$code = 192
$cursorWas = $true
$ctrlCWas = $false
try {
    if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) {
        $code = 191
    } elseif ([Console]::WindowHeight -lt 20) {
        $code = 192
    } else {
        $w = [Math]::Min(64, [Console]::WindowWidth - 1)
        $ver = $env:NG_VER
        $items = @(
            @{ On = ($env:NG_ZIP -eq '1'); Name = 'Portable ZIP'; Detail = ('release\Vasler-Portable-v' + $ver + '.zip') },
            @{ On = ($env:NG_TEST -eq '1'); Name = 'Smoke test after build'; Detail = 'start server, check UI + API, stop it' },
            @{ On = ($env:NG_RUN -eq '1'); Name = 'Run server after build'; Detail = 'opens the UI in your browser' }
        )

        function Pad([string]$s) {
            if ($s.Length -gt $w) { $s = $s.Substring(0, $w) }
            return $s.PadRight($w)
        }
        function Row([string]$s, $fg) {
            if ($fg) { Write-Host (Pad $s) -ForegroundColor $fg } else { Write-Host (Pad $s) }
        }
        function Toggle([int]$i) {
            $items[$i].On = -not $items[$i].On
        }
        function Draw {
            $bar = '+' + ('-' * ($w - 2)) + '+'
            Row $bar 'DarkCyan'
            Row ('  Vasler build   v' + $ver) 'White'
            Row $bar 'DarkCyan'
            Row '  Pick what to do once the project is compiled:' $null
            Row '' $null
            for ($i = 0; $i -lt $items.Count; $i++) {
                $it = $items[$i]
                $ptr = if ($i -eq $sel) { '>' } else { ' ' }
                $mark = if ($it.On) { '[x]' } else { '[ ]' }
                $fg = if ($i -eq $sel) { 'Cyan' } else { 'Gray' }
                Row ('  ' + $ptr + ' ' + $mark + ' ' + $it.Name) $fg
                Row ('        ' + $it.Detail) 'DarkGray'
            }
            Row '' $null
            $n = @($items | Where-Object { $_.On }).Count
            if ($n -eq 0) { Row '  Nothing selected: compile + portable folder only.' 'Yellow' } else { Row '' $null }
            Row '  Up/Down move   Space toggle   A all   N none' 'Gray'
            Row '  Enter start the build   Esc cancel' 'Gray'
            Row $bar 'DarkCyan'
        }

        $ctrlCWas = [Console]::TreatControlCAsInput
        [Console]::TreatControlCAsInput = $true
        try { $cursorWas = [Console]::CursorVisible; [Console]::CursorVisible = $false } catch { }

        $height = 16
        $sel = 0
        Draw
        $top = [Math]::Max(0, [Console]::CursorTop - $height)
        $result = ''
        while ($result -eq '') {
            $k = [Console]::ReadKey($true)
            $name = $k.Key.ToString()
            $ctrl = ((([int]$k.Modifiers) -band 4) -ne 0)
            if ($ctrl -and $name -eq 'C') {
                $result = 'cancel'
            } else {
                switch ($name) {
                    'UpArrow'   { $sel = ($sel + $items.Count - 1) % $items.Count }
                    'DownArrow' { $sel = ($sel + 1) % $items.Count }
                    'Spacebar'  { Toggle $sel }
                    'D1'        { $sel = 0; Toggle 0 }
                    'NumPad1'   { $sel = 0; Toggle 0 }
                    'Z'         { $sel = 0; Toggle 0 }
                    'D2'        { $sel = 1; Toggle 1 }
                    'NumPad2'   { $sel = 1; Toggle 1 }
                    'T'         { $sel = 1; Toggle 1 }
                    'D3'        { $sel = 2; Toggle 2 }
                    'NumPad3'   { $sel = 2; Toggle 2 }
                    'R'         { $sel = 2; Toggle 2 }
                    'A'         { foreach ($it in $items) { $it.On = $true } }
                    'N'         { foreach ($it in $items) { $it.On = $false } }
                    'Enter'     { $result = 'go' }
                    'Escape'    { $result = 'cancel' }
                    'Q'         { $result = 'cancel' }
                }
            }
            if ($result -eq 'go') { $sel = -1 }
            if ($result -ne 'cancel') {
                [Console]::SetCursorPosition(0, $top)
                Draw
            }
        }
        if ($result -eq 'go') {
            $mask = 0
            if ($items[0].On) { $mask += 1 }
            if ($items[1].On) { $mask += 2 }
            if ($items[2].On) { $mask += 4 }
            $code = 100 + $mask
        } else {
            $code = 190
        }
    }
} catch {
    $code = 192
} finally {
    try { [Console]::CursorVisible = $cursorWas } catch { }
    try { [Console]::TreatControlCAsInput = $ctrlCWas } catch { }
}
exit $code
#MENU-END
