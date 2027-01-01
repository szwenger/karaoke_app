# Installs the built setup silently, runs the installed server and checks that
# nothing gets written into the install folder; then upgrades and uninstalls.
#
#   $env:CI = 'true'; pwsh scripts/packaging/smoke-test.ps1 -Setup dist\karaoke-queue-<version>-setup.exe
#
# -SkipInstall (tests only) checks an existing -InstallDir without installing,
# upgrading or uninstalling.
param(
    [Parameter(Mandatory)][string]$Setup,
    # Spaces, parentheses and Cyrillic on purpose: bundled tools and batch files break on those.
    [string]$InstallDir = (Join-Path ([IO.Path]::GetTempPath()) 'Karaoke Queue Тест (smoke)'),
    [switch]$SkipInstall
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Fail([string]$Message) { [Console]::Error.WriteLine($Message); exit 1 }

if ($env:CI -ne 'true') {
    Fail 'smoke-test.ps1 installs the app and starts the real server; run it only on a throwaway CI machine (CI=true).'
}

$work = Join-Path ([IO.Path]::GetTempPath()) "karaoke-smoke-$([guid]::NewGuid().ToString('N'))"
$dataDir = Join-Path $work 'data'
$configPath = Join-Path $work 'config\config.local.json'

function Step([string]$Name) { Write-Host "$(Get-Date -Format HH:mm:ss) $Name" }

# Not Start-Process -Wait: that also waits for every program the installer leaves
# running, without a limit, and has kept the CI job hanging until it was cancelled.
function Invoke-Installer([string]$Path, [string[]]$Arguments) {
    $log = Join-Path ([IO.Path]::GetTempPath()) "karaoke-setup-$([guid]::NewGuid().ToString('N')).log"
    $p = Start-Process $Path -ArgumentList (@('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=`"$log`"") + $Arguments) -PassThru
    $null = $p.Handle # without this, ExitCode stays empty
    $done = $p.WaitForExit(240000)
    if (-not $done -or $p.ExitCode) {
        Get-Content $log -Tail 40 -ErrorAction SilentlyContinue | Write-Host
        Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*karaoke*' } | ForEach-Object { Write-Host "$($_.ProcessId) $($_.CommandLine)" }
        Stop-Process $p -Force -ErrorAction SilentlyContinue
        Fail $(if ($done) { "$Path exited with $($p.ExitCode)." } else { "$Path did not finish within 4 minutes." })
    }
}

function Install-Setup { Invoke-Installer $Setup @('/CURRENTUSER', "/DIR=`"$InstallDir`"") }

function Get-Listing {
    # Files only: a folder's own timestamp moves for reasons that are not the app's (virus scanners).
    (Get-ChildItem -LiteralPath $InstallDir -Recurse -Force -File | Sort-Object FullName |
        ForEach-Object { "$($_.FullName) $($_.Length) $($_.LastWriteTimeUtc.Ticks)" }) -join "`n"
}

if (-not $SkipInstall) { Step 'Install'; Install-Setup }
if (-not (Test-Path -LiteralPath $InstallDir)) { Fail "Nothing was installed in $InstallDir." }

Step 'Check the bundled programs'
foreach ($exe in 'mpv.exe', 'ffmpeg.exe', 'ffprobe.exe', 'yt-dlp.exe') {
    $path = Join-Path $InstallDir "runtime\bin\$exe"
    # ffmpeg and ffprobe only know -version; mpv and yt-dlp take --version.
    & $path --version *> $null
    if ($LASTEXITCODE) { & $path -version *> $null }
    if ($LASTEXITCODE) { Fail "$exe did not report its version (exit code $LASTEXITCODE)." }
}

$before = Get-Listing

# The installed launcher's settings, but never launch.bat itself: it opens a fullscreen mpv.
# launch.bat puts the bundled programs first on PATH; the server must find mpv there.
$env:PATH = (Join-Path $InstallDir 'runtime\bin') + ';' + $env:PATH
$env:PORT = '3999'
$env:KARAOKE_CONFIG_PATH = $configPath
$env:KARAOKE_DATA_DIR = $dataDir
$env:KARAOKE_CACHE_DIR = Join-Path $work 'cache'
$env:KARAOKE_LOG_DIR = Join-Path $work 'logs'
# The CI machines have no graphics card: mpv starts and plays there, but shows nothing.
$env:MPV_HOME = Join-Path $work 'mpv'
New-Item -ItemType Directory -Force $env:MPV_HOME | Out-Null
Set-Content (Join-Path $env:MPV_HOME 'mpv.conf') "vo=null`nao=null"
$serverLog = Join-Path $work 'server.log'
Step 'Run the server'
# Stopping the app while mpv and ffmpeg were still starting froze about 3 in 10 CI
# machines, so badly that not even the job's time limit worked. With pauses, 0 of 28.
$pause = if ($SkipInstall) { 0 } else { 8 }
$server = Start-Process (Join-Path $InstallDir 'runtime\node.exe') -ArgumentList 'src\server.js' -WorkingDirectory $InstallDir `
    -WindowStyle Hidden -PassThru -RedirectStandardOutput $serverLog -RedirectStandardError "$serverLog.err"
try {
    $base = 'http://localhost:3999'
    $deadline = (Get-Date).AddSeconds(60)
    while ($true) {
        try { if ((Invoke-WebRequest "$base/api/queue" -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200) { break } } catch {}
        if ((Get-Date) -gt $deadline) { Fail 'The server did not answer within 60 s.' }
        Start-Sleep -Milliseconds 500
    }
    Step 'Server answered'
    Start-Sleep $pause
    Step 'Change a setting'
    $reply = Invoke-WebRequest "$base/api/settings" -Method Post -ContentType 'application/json' -Body '{"catalogueEnabled":true}' -UseBasicParsing -TimeoutSec 10
    if ($reply.StatusCode -ne 200) { Fail "POST /api/settings answered $($reply.StatusCode)." }
    Start-Sleep -Seconds (1 + $pause)
    Step 'Stop the server'
} finally {
    # The server and what it started (mpv, ffmpeg) all run from the install folder. Not
    # taskkill /T: it goes by parent process numbers, which Windows reuses, so it could
    # also stop a program of the CI machine itself.
    Get-Process | Where-Object { $_.Path -like "$([WildcardPattern]::Escape($InstallDir))\*" } | Stop-Process -Force -ErrorAction SilentlyContinue
    Step 'Stopped'
    Start-Sleep $pause
    foreach ($log in $serverLog, "$serverLog.err") {
        if (Test-Path $log) { Write-Host "--- $log"; Get-Content $log }
    }
}
if ((Get-Content "$serverLog.err" -Raw -ErrorAction SilentlyContinue) -match 'mpv not found') { Fail 'The server did not find the bundled mpv on PATH.' }
if ((Get-Content "$serverLog.err" -Raw -ErrorAction SilentlyContinue) -match 'Failed to start mpv \(spawn .*ENOENT') { Fail 'The server found mpv but could not start it (a path with non-ASCII letters?).' }
$settings = Join-Path $dataDir 'settings.json'
if (-not (Test-Path $settings) -or (Get-Item $settings).Length -eq 0) { Fail "$settings was not written." }

$after = Get-Listing
if ($after -ne $before) {
    Compare-Object ($before -split "`n") ($after -split "`n") | Out-String | Write-Host
    Fail "The install folder $InstallDir changed while the app ran."
}

if (-not $SkipInstall) {
    Step 'Upgrade'
    Install-Setup # the same version over itself: an upgrade in place
    $uninstaller = Join-Path $InstallDir 'unins000.exe'
    if (-not (Test-Path $uninstaller)) { Fail 'The installer left no uninstaller.' }
    Step 'Uninstall'
    Invoke-Installer $uninstaller @()
    # The uninstaller finishes in a copy of itself, so give it a moment.
    $deadline = (Get-Date).AddSeconds(60)
    while ((Test-Path -LiteralPath $InstallDir) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Milliseconds 500 }
    if (Test-Path -LiteralPath $InstallDir) { Fail "The uninstaller left $InstallDir behind." }
    if (-not (Test-Path $settings)) { Fail 'Uninstalling removed the user data.' }
}
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
Write-Host 'Smoke test passed.'
