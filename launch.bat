@echo off
setlocal enabledelayedexpansion

cd /d "%~dp0"

if not defined PORT set PORT=3000

if not defined MEDIA_DIR (
  echo No MEDIA_DIR is set yet - that's the folder your karaoke songs live in.
  echo Opening a folder picker...

  rem Native Explorer-style folder dialog via .NET WinForms, run through
  rem Windows PowerShell (ships with Windows, no new dependency). -STA is
  rem needed for FolderBrowserDialog to work reliably from a non-interactive
  rem invocation like this. Prints nothing if the dialog is cancelled or
  rem PowerShell itself isn't available - both fall through to the typed
  rem prompt below rather than leaving MEDIA_DIR stuck unset.
  set "MEDIA_DIR="
  for /f "usebackq delims=" %%P in (`powershell.exe -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Select your karaoke song folder'; $f.ShowNewFolderButton = $false; if ($f.ShowDialog() -eq 'OK') { $f.SelectedPath }" 2^>nul`) do set "MEDIA_DIR=%%P"

  if not defined MEDIA_DIR (
    echo No folder was selected - you can type the path instead.
    set /p MEDIA_DIR="Enter the path to your karaoke song folder, e.g. D:\ or D:\Sing King: "
  )

  if defined MEDIA_DIR (
    if "!MEDIA_DIR:~-1!"=="\" set "MEDIA_DIR=!MEDIA_DIR:~0,-1!"
    if "!MEDIA_DIR:~1,1!"==":" if "!MEDIA_DIR:~2!"=="" set "MEDIA_DIR=!MEDIA_DIR!/"
    setx MEDIA_DIR "!MEDIA_DIR!" >nul
    echo Using: !MEDIA_DIR!
    echo Saved as your default MEDIA_DIR - future launches won't ask again.
    echo ^(To change it later: run "setx MEDIA_DIR path\to\folder" in a terminal.^)
  )
)

rem Installed copies (a file named "packaged" next to this script) keep config,
rem data, cache and logs in per-user folders and run the bundled tools; see
rem :packaged_setup. A source checkout keeps everything next to the code.
set "CONFIG=%~dp0config.local.json"
if exist "%~dp0packaged" call :packaged_setup

rem Optional WiFi-join QR code (shown on mpv's own idle screen, see
rem src/idleScreen.js) reads its credentials from config.local.json (see
rem src/config.js), not an env var/setx prompt like this used to be - editing
rem a plain JSON file by hand is simpler than a two-prompt cmd.exe flow, and
rem ran into real cmd.exe bugs doing it that way (see CLAUDE.md/plan.md's
rem Interim section). Just seed it from the checked-in example on first run;
rem the file itself is gitignored.
if not exist "%CONFIG%" call :seed_config

rem Smoke-test hook, like launch.sh: report the setup and stop before anything starts.
if defined KARAOKE_DRY_RUN (
  echo MEDIA_DIR=!MEDIA_DIR!
  if exist "%~dp0packaged" echo KARAOKE_DATA_DIR=!KARAOKE_DATA_DIR!
  if exist "%~dp0packaged" echo PATH=!PATH!
  exit /b 0
)

if exist "%~dp0packaged" "%~dp0runtime\node.exe" "%~dp0scripts\ensure-chromium.js"

rem Hand off to the hidden tray host (scripts/tray.ps1, launched via
rem launch-tray-hidden.vbs for a genuinely zero-flash hidden launch - see
rem that file) - it starts the real node server itself (also fully hidden),
rem waits for it to come up, opens the browser, and stays resident as a tray
rem icon (a mic, near your clock - right-click it for Show console/Show
rem admin PIN/Open config file/Quit) for the rest of this session. `start`
rem detaches it so this batch window doesn't wait on it before closing.
start "" wscript.exe "%~dp0scripts\launch-tray-hidden.vbs"
exit

rem Everything below is only reached through call. Keep the set lines quoted and
rem out of parenthesised blocks: a ")" in a profile path would end the block early.
:packaged_setup
if not defined KARAOKE_CONFIG_PATH set "KARAOKE_CONFIG_PATH=%APPDATA%\karaoke-app\config.local.json"
if not defined KARAOKE_DATA_DIR set "KARAOKE_DATA_DIR=%LOCALAPPDATA%\karaoke-app\data"
if not defined KARAOKE_CACHE_DIR set "KARAOKE_CACHE_DIR=%LOCALAPPDATA%\karaoke-app\cache"
if not defined KARAOKE_LOG_DIR set "KARAOKE_LOG_DIR=%LOCALAPPDATA%\karaoke-app\logs"
set "CONFIG=%KARAOKE_CONFIG_PATH%"
set "PATH=%~dp0runtime\bin;%PATH%"
exit /b 0

:seed_config
for %%D in ("%CONFIG%") do if not exist "%%~dpD" mkdir "%%~dpD"
copy "%~dp0config.example.json" "%CONFIG%" >nul
echo.
echo Created %CONFIG% - edit it to add your hotspot's WiFi name/
echo password if you want a WiFi-join QR code on the TV screen alongside
echo the app QR code. Optional; leave it blank to skip.
exit /b 0
