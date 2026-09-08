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

rem Optional WiFi-join QR code (shown on mpv's own idle screen, see
rem src/idleScreen.js) reads its credentials from config.local.json (see
rem src/config.js), not an env var/setx prompt like this used to be - editing
rem a plain JSON file by hand is simpler than a two-prompt cmd.exe flow, and
rem ran into real cmd.exe bugs doing it that way (see CLAUDE.md/plan.md's
rem Interim section). Just seed it from the checked-in example on first run;
rem the file itself is gitignored.
if not exist "%~dp0config.local.json" (
  copy "%~dp0config.example.json" "%~dp0config.local.json" >nul
  echo.
  echo Created config.local.json - edit it to add your hotspot's WiFi name/
  echo password if you want a WiFi-join QR code on the TV screen alongside
  echo the app QR code. Optional; leave it blank to skip.
)

echo.
echo Starting karaoke server on port %PORT% ...
echo Pointing at a large media folder? The first boot scans every song file
echo and can take several minutes before the app is reachable - that's normal,
echo watch the server window for progress.
echo.

start /min "Karaoke Server" cmd /k "cd /d %~dp0 && npm start"

echo Waiting for the server to come up...
set /a tries=0
:wait
timeout /t 2 /nobreak >nul
curl -s -o nul -w "%%{http_code}" http://localhost:%PORT%/ > "%TEMP%\karaoke_launch_status.txt" 2>nul
set /p STATUS=<"%TEMP%\karaoke_launch_status.txt"
set /a tries+=1
if "%STATUS%"=="200" goto ready
if %tries% GEQ 150 goto timeout
goto wait

:ready
echo Server is up.
start "" "http://localhost:%PORT%/"
echo.
echo Opened the control center in your browser (search / queue / admin) -
echo that's the only browser window this needs. The TV/second-monitor side
echo is mpv itself: it shows a join QR code when idle and switches to the
echo real video the moment something's queued - drag its window over to
echo your TV and press F11 (or just leave it in fullscreen).
echo.
goto end

:timeout
echo.
echo Still not reachable after 5 minutes - check the "Karaoke Server" window
echo for errors, or open http://localhost:%PORT%/ manually once it's ready.
echo.

:end
del "%TEMP%\karaoke_launch_status.txt" >nul 2>nul
pause
