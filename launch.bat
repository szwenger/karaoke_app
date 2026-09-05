@echo off
setlocal enabledelayedexpansion

cd /d "%~dp0"

if not defined PORT set PORT=3000

if not defined MEDIA_DIR (
  echo No MEDIA_DIR is set yet - that's the folder your karaoke songs live in.
  set /p MEDIA_DIR="Enter the path to your karaoke song folder, e.g. D:\ or D:\Sing King: "
  if defined MEDIA_DIR (
    if "!MEDIA_DIR:~-1!"=="\" set "MEDIA_DIR=!MEDIA_DIR:~0,-1!"
    if "!MEDIA_DIR:~1,1!"==":" if "!MEDIA_DIR:~2!"=="" set "MEDIA_DIR=!MEDIA_DIR!/"
    setx MEDIA_DIR "!MEDIA_DIR!" >nul
    echo Saved as your default MEDIA_DIR - future launches won't ask again.
    echo ^(To change it later: run "setx MEDIA_DIR path\to\folder" in a terminal.^)
  )
)

rem WIFI_SETUP_DONE is a separate marker from WIFI_SSID itself - found via
rem testing against real cmd.exe that "if defined VAR" treats an empty-but-set
rem VAR as NOT defined (cmd's defined check is really "expands to a non-empty
rem string", not "present in the environment block"; confirmed with
rem `set WIFI_SSID` showing `WIFI_SSID=` while `if defined WIFI_SSID` said
rem NOT DEFINED). Persisting WIFI_SSID itself as "" on a skipped answer would
rem have re-prompted on every single future launch instead of just once.
if not defined WIFI_SETUP_DONE (
  echo.
  echo Optional: a WiFi-join QR code can be shown on the TV display alongside
  echo the app QR code, so guests can join your hotspot without typing a
  echo password. Leave blank to skip this - you can always add it later by
  echo running "setx WIFI_SSID name" and "setx WIFI_PASSWORD pass" yourself.
  set /p WIFI_SSID="Enter your hotspot's WiFi network name (SSID), or leave blank to skip: "
  if defined WIFI_SSID (
    if "!WIFI_SSID:~-1!"=="\" set "WIFI_SSID=!WIFI_SSID:~0,-1!"
    setx WIFI_SSID "!WIFI_SSID!" >nul
    set /p WIFI_PASSWORD="Enter the WiFi password: "
    if "!WIFI_PASSWORD:~-1!"=="\" set "WIFI_PASSWORD=!WIFI_PASSWORD:~0,-1!"
    setx WIFI_PASSWORD "!WIFI_PASSWORD!" >nul
    echo Saved - future launches won't ask again.
  )
  setx WIFI_SETUP_DONE "1" >nul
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
start "" "http://localhost:%PORT%/host.html"
echo.
echo Opened two browser windows:
echo   - the main app (search / queue / admin)
echo   - the host display (PIN + QR code) - drag that one to your external
echo     display / TV and press F11 to fullscreen it.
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
