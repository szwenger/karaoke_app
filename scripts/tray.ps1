# Hidden system-tray host for the karaoke server, replacing the old visible
# "Karaoke Server" console window (see launch.bat) with a single tray icon.
# Launched by launch.bat (via scripts/launch-tray-hidden.vbs, see that file
# for why a plain `powershell -WindowStyle Hidden` isn't used directly) once
# initial setup (MEDIA_DIR / config.local.json) is done - this process itself
# has no window at all, just a NotifyIcon with a right-click menu.
#
# Every step logs to %TEMP%\karaoke-tray.log - added after a real first
# launch got node/mpv running but produced no tray icon and no browser open,
# with nothing to diagnose it by (see CLAUDE.md's launch.bat entry for the
# full story).
#
# Second real bug, found via that log on the very next test: the server
# process was actually CRASHING about 108 seconds into boot, well before the
# 5-minute readiness deadline - but because node was started with
# -WindowStyle Hidden and no output redirection, whatever it printed on its
# way down vanished the instant its (never-shown) console closed with it.
# There was no way to know it had crashed rather than genuinely just being
# slow, and the tray icon itself didn't even exist yet at that point (it used
# to only appear after the whole readiness wait finished) so there was
# nothing to interact with either. Fixed by redirecting stdout/stderr to
# persistent log files from the moment the process starts, and by rebuilding
# the whole startup sequence around one WinForms Timer (ticking once
# Application.Run() begins, which now happens right after node starts, not
# after up to 5 minutes of blocking synchronous waiting) instead of a
# synchronous wait loop that ran - and blocked the tray from existing at all
# - before Application.Run() was ever reached.

$LogPath = Join-Path $env:TEMP "karaoke-tray.log"
$ServerStdoutLog = Join-Path $env:TEMP "karaoke-server-stdout.log"
$ServerStderrLog = Join-Path $env:TEMP "karaoke-server-stderr.log"
function Log($msg) {
    try { Add-Content -Path $LogPath -Value "$(Get-Date -Format o) $msg" -ErrorAction SilentlyContinue } catch {}
}
Log "=== tray.ps1 starting, PID=$PID ==="

# One tray per user session: a second launch (Start Menu clicked twice) would start
# a second server that takes over the first one's mpv socket. Open the running
# app's page instead and leave.
$script:SingleInstance = New-Object System.Threading.Mutex($false, "Local\KaraokeQueueTray")
$script:OwnsInstance = $false
try { $script:OwnsInstance = $script:SingleInstance.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $script:OwnsInstance = $true }
if (-not $script:OwnsInstance) {
    Log "already running, opening the page and exiting"
    $p = if ($env:PORT) { $env:PORT } else { 3000 }
    Start-Process "http://localhost:$p/"
    exit 0
}

# The THIRD real bug in this file, and the actual explanation for the very
# first "server/mpv running fine but no browser auto-open" report: this
# process has no console at all (launched via launch-tray-hidden.vbs's
# WScript.Shell.Run(cmd, 0, False), which - unlike Start-Process -WindowStyle
# Hidden elsewhere in this file - doesn't even allocate a hidden one). By
# default Invoke-WebRequest/Invoke-RestMethod render a progress bar via
# Write-Progress, which queries the console's output-buffer info to do so -
# with no console to query, that throws ("The handle is invalid... while
# getting console output buffer information"), on every single call, every
# time. That exception was swallowed by an empty `catch {}` around the
# readiness poll, so it silently never succeeded no matter how long the real
# server had already been up and answering - confirmed directly in this
# session with a real decoy HTTP server: `curl`/a normal interactive
# PowerShell session both got a real 200 from it instantly, while the exact
# same Invoke-WebRequest call run from inside a console-less process threw
# this every time. $ProgressPreference = 'SilentlyContinue' is the standard,
# documented fix - it skips Write-Progress entirely, so nothing ever touches
# the (nonexistent) console.
$ProgressPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class KaraokeTrayWin32 {
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@

$WM_CLOSE = 0x0010

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$Port = if ($env:PORT) { $env:PORT } else { 3000 }

$StatusFile = Join-Path $env:TEMP "karaoke-scan-status.json"
$CancelFile = Join-Path $env:TEMP "karaoke-scan-cancel.flag"
$BootCancelledFlag = Join-Path $env:TEMP "karaoke-boot-cancelled.flag"
$SplashScript = Join-Path $RepoRoot "scripts\splash.ps1"

# Never fatal — a splash-launch failure must not abort boot or a scan
# (the actual node/HTTP work behind it doesn't depend on the splash at
# all). Clears any stale files from a previous crashed run before
# starting, so a leftover finished:true or cancel flag from last time
# can't make the new splash close/cancel itself instantly.
#
# Real bug found via live testing: Start-Process -ArgumentList, given a
# string[], just joins the elements with spaces in Windows PowerShell 5.1 -
# it does NOT quote elements containing spaces. 'Karaoke Server' split into
# two bare tokens on the child's command line, so splash.ps1's own parameter
# binder mis-bound the stray "Server" token onto -NodePid (which only takes
# an int) and the child crashed on a parameter-binding error before ever
# creating the window - completely silently, since (unlike the node process
# above) this child's stdout/stderr was never redirected anywhere. Building
# one already-quoted string ourselves, instead of leaning on Start-Process to
# quote each array element, is what actually avoids this.
function Quote-Arg([string]$Value) { '"' + ($Value -replace '"', '""') + '"' }
function Start-Splash([string]$Mode, [int]$NodeProcessId = 0) {
    try { Remove-Item $StatusFile, $CancelFile, $BootCancelledFlag -ErrorAction SilentlyContinue } catch {}
    $splashArgs = "-NoProfile -ExecutionPolicy Bypass -File $(Quote-Arg $SplashScript)" +
        " -Title $(Quote-Arg 'Karaoke Server') -StatusFile $(Quote-Arg $StatusFile)" +
        " -CancelFile $(Quote-Arg $CancelFile) -Mode $(Quote-Arg $Mode)"
    if ($NodeProcessId -gt 0) { $splashArgs += " -NodePid $NodeProcessId" }
    try {
        return Start-Process -FilePath "powershell" -ArgumentList $splashArgs -WindowStyle Hidden -PassThru
    } catch {
        Log "Start-Splash failed (non-fatal): $($_.Exception.Message)"
        return $null
    }
}

function Show-FatalError($message) {
    Log "FATAL: $message"
    [System.Windows.Forms.MessageBox]::Show("$message`n`nLog: $LogPath", "Karaoke Server", `
        [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error) | Out-Null
}

# .NET's Process.MainWindowHandle does NOT work for a plain console app like
# node.exe - it looks for a top-level window owned by that process's own
# thread, but a console window belongs to the console subsystem, not to the
# app that's merely attached to it, so MainWindowHandle silently stays
# IntPtr.Zero forever for a process like this (this is exactly the real bug
# a live test surfaced: the server's console never got hidden and just sat
# there, fully visible, because the earlier ShowWindow call never actually
# had a real handle to act on). AttachConsole+GetConsoleWindow+FreeConsole is
# the standard, documented way to find an arbitrary process's own console
# window instead - attach this (calling) process to the target's console
# just long enough to read its window handle, then detach again.
function Get-ConsoleHandle([int]$processId) {
    try {
        [KaraokeTrayWin32]::FreeConsole() | Out-Null
        if (-not [KaraokeTrayWin32]::AttachConsole([uint32]$processId)) {
            $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
            Log "AttachConsole($processId) failed, Win32 error $err"
            return [IntPtr]::Zero
        }
        $hwnd = [KaraokeTrayWin32]::GetConsoleWindow()
        [KaraokeTrayWin32]::FreeConsole() | Out-Null
        return $hwnd
    } catch {
        Log "Get-ConsoleHandle threw: $($_.Exception.Message)"
        return [IntPtr]::Zero
    }
}

# --- Start the real server. This step is essential - if it fails, there is
# nothing for the tray to control, so this is the one place that aborts. ---
# stdout/stderr are redirected to plain files rather than left attached to
# the (hidden, never shown) console: a hidden console's buffer disappears the
# instant the process exits, which is exactly what made the second real bug
# above undiagnosable - the crash reason was real output that no longer
# existed anywhere by the time anyone could look. These files persist past
# the process exiting and are reused (overwritten) on every launch.
try { Remove-Item $ServerStdoutLog, $ServerStderrLog -ErrorAction SilentlyContinue } catch {}
try {
    # Started genuinely hidden from creation (-WindowStyle Hidden on
    # Start-Process reliably suppresses a plain console app's window with no
    # flash - unlike powershell.exe's own self-hosted -WindowStyle Hidden,
    # which has a known brief-flash quirk, see launch-tray-hidden.vbs).
    # Getting its window handle back for Quit (below) no longer depends on
    # it ever having been visible, since Get-ConsoleHandle above doesn't
    # need that.
    # Installed copies carry their own Node (see launch.bat); a checkout uses PATH.
    $bundledNode = Join-Path $RepoRoot "runtime\node.exe"
    $nodeExe = if (Test-Path $bundledNode) { $bundledNode } else { "node" }
    $serverProc = Start-Process -FilePath $nodeExe -ArgumentList "src/server.js" `
        -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $ServerStdoutLog -RedirectStandardError $ServerStderrLog
    Log "node started, PID=$($serverProc.Id)"
} catch {
    Show-FatalError("Couldn't start the karaoke server:`n$($_.Exception.Message)")
    exit 1
}
$script:splashProc = Start-Splash -Mode 'Boot' -NodeProcessId $serverProc.Id

# --- Tray icon: created immediately, before we know anything about whether
# the server is actually up yet, so there's always something to right-click
# (Open control center/Show admin PIN/Quit) even if boot is slow or crashes.
# This used to only appear after a synchronous wait for readiness that could take
# up to 5 minutes and ran before Application.Run() was ever called - so the
# icon didn't exist yet, and even if it had, nothing would have been pumping
# its window messages to make it respond to clicks. ---
$icon = New-Object System.Windows.Forms.NotifyIcon
try {
    $iconBitmap = New-Object System.Drawing.Bitmap((Join-Path $RepoRoot "public\icons\favicon-32.png"))
    $icon.Icon = [System.Drawing.Icon]::FromHandle($iconBitmap.GetHicon())
} catch {
    Log "custom icon failed to load, falling back to a system icon: $($_.Exception.Message)"
    $icon.Icon = [System.Drawing.SystemIcons]::Application
}
$icon.Text = "Karaoke Server (starting...)"
$icon.Visible = $true
Log "tray icon set visible"

$script:serverHwnd = [IntPtr]::Zero
$script:ready = $false
$script:quitting = $false
$script:timeoutWarned = $false
$script:startedAt = Get-Date

# "Show console"/"Show server log"/a live-tailing "Show console output"
# viewer were all tried here and removed again, in that order - real user
# testing kept finding a new way each one failed (an empty revealed real
# console, a window silently hidden behind mpv's --fullscreen display, a
# quit-time null-ref race), and after fixing the visibility + race issues the
# feature *still* didn't work for the user on a real launch, for a reason
# never pinned down. Rather than keep guessing blind at a real Windows
# GUI/z-order issue that can't be reproduced from this sandboxed environment,
# this is shelved - see docs/feedback.md's medium-priority backlog for
# revisiting this, most likely gated behind an explicit debug-mode flag
# rather than a plain menu item every user sees. $ServerStdoutLog/
# $ServerStderrLog (see the second-real-bug redirection fix above) still
# exist and are still pointed at directly in the crash/timeout messages
# below - a real user just has to open them by hand (e.g. in Notepad) rather
# than through an in-app viewer, for now.

function Open-ControlCenter([string]$Section = '') {
    $serverProc.Refresh()
    if ($serverProc.HasExited) {
        [System.Windows.Forms.MessageBox]::Show("The server isn't running anymore.", "Karaoke Server", `
            [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
        return
    }
    try {
        Start-Process "http://localhost:$Port/$Section"
    } catch {
        Log "Open-ControlCenter failed: $($_.Exception.Message)"
        [System.Windows.Forms.MessageBox]::Show("Couldn't open the control center page: $($_.Exception.Message)", `
            "Karaoke Server", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
    }
}

function Show-AdminPin {
    try {
        $info = Invoke-RestMethod -Uri "http://localhost:$Port/api/admin/pin" -TimeoutSec 3
        [System.Windows.Forms.MessageBox]::Show("Admin PIN: $($info.pin)", "Karaoke Server", `
            [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information) | Out-Null
    } catch {
        [System.Windows.Forms.MessageBox]::Show("Couldn't reach the server to read the PIN. Is it still running?", `
            "Karaoke Server", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
    }
}

function Invoke-RescanLibrary {
    # No admin token needed: this request comes from the tray process itself,
    # over loopback (localhost) - same trustLoopback path AdminAuth already
    # grants the host's own control-center tab, see src/auth.js/CLAUDE.md's
    # Admin auth entry. The route itself does the real work (see
    # POST /api/library/rescan in src/server.js): walks the media folder
    # again and re-probes only files whose size/mtime actually changed
    # (src/scanCache.js), so a rescan after a handful of edits is fast, not a
    # full re-probe of the whole library.
    $splash = Start-Splash -Mode 'Rescan'
    try {
        $result = Invoke-RestMethod -Uri "http://localhost:$Port/api/library/rescan" -Method Post -TimeoutSec 300
        if ($result.cancelled) {
            $icon.ShowBalloonTip(6000, "Karaoke Server", `
                "Library rescan cancelled: $($result.songCount) song(s) unchanged.", `
                [System.Windows.Forms.ToolTipIcon]::Info)
        } else {
            $icon.ShowBalloonTip(6000, "Karaoke Server", `
                "Library rescanned: $($result.songCount) song(s), $($result.added) added, $($result.removed) removed.", `
                [System.Windows.Forms.ToolTipIcon]::Info)
        }
    } catch {
        # The server now returns a real JSON {error} body for an expected failure
        # (e.g. MEDIA_DIR unreachable) instead of a bare 500 - surface that instead
        # of Invoke-RestMethod's generic ".NET exception" text when it's there.
        $message = $_.Exception.Message
        if ($_.ErrorDetails.Message) {
            try {
                $body = $_.ErrorDetails.Message | ConvertFrom-Json
                if ($body.error) { $message = $body.error }
            } catch {}
        }
        [System.Windows.Forms.MessageBox]::Show("Couldn't rescan the library: $message", `
            "Karaoke Server", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
    } finally {
        # Belt-and-suspenders: the route itself writes finished:true on every
        # path (success/error/cancelled), but if Invoke-RestMethod never even
        # reached it (server unreachable), nothing else would ever close the
        # splash — so force it closed regardless of how the request ended.
        try {
            if ($splash -and -not $splash.HasExited) { Stop-Process -Id $splash.Id -Force -ErrorAction SilentlyContinue }
        } catch {}
    }
}

function Invoke-OptimizeLibrary {
    # Same loopback/trustLoopback reasoning as Invoke-RescanLibrary above.
    # POST /api/library/optimize (src/server.js) runs the same lazy
    # thumbnail extraction GET /api/songs/:id/thumbnail already does on
    # first view, but as one batch pass over every song — a one-time prep
    # run so party-time doesn't hit that extraction latency live
    # (docs/feedback.md 9.4). Long-running on a large, never-optimized
    # library (real ffmpeg work per song) - generous timeout, matches the
    # rescan action's own 300s budget times a rough safety margin.
    $splash = Start-Splash -Mode 'Optimize'
    try {
        $result = Invoke-RestMethod -Uri "http://localhost:$Port/api/library/optimize" -Method Post -TimeoutSec 1800
        if ($result.cancelled) {
            $icon.ShowBalloonTip(6000, "Karaoke Server", `
                "Library optimize cancelled: $($result.extracted)/$($result.songCount) thumbnail(s) extracted so far.", `
                [System.Windows.Forms.ToolTipIcon]::Info)
        } else {
            $icon.ShowBalloonTip(6000, "Karaoke Server", `
                "Library optimized: $($result.extracted)/$($result.songCount) thumbnail(s) extracted.", `
                [System.Windows.Forms.ToolTipIcon]::Info)
        }
    } catch {
        $message = $_.Exception.Message
        if ($_.ErrorDetails.Message) {
            try {
                $body = $_.ErrorDetails.Message | ConvertFrom-Json
                if ($body.error) { $message = $body.error }
            } catch {}
        }
        [System.Windows.Forms.MessageBox]::Show("Couldn't optimize the library: $message", `
            "Karaoke Server", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
    } finally {
        try {
            if ($splash -and -not $splash.HasExited) { Stop-Process -Id $splash.Id -Force -ErrorAction SilentlyContinue }
        } catch {}
    }
}

function Open-ConfigFile {
    # Installed copies keep it in %APPDATA% (launch.bat sets KARAOKE_CONFIG_PATH).
    $configPath = if ($env:KARAOKE_CONFIG_PATH) { $env:KARAOKE_CONFIG_PATH } else { Join-Path $RepoRoot "config.local.json" }
    if (-not (Test-Path $configPath)) {
        New-Item -ItemType Directory -Force (Split-Path $configPath) | Out-Null
        Copy-Item (Join-Path $RepoRoot "config.example.json") $configPath
    }
    Start-Process notepad.exe $configPath
}

function Invoke-Quit {
    $script:quitting = $true
    $icon.Visible = $false
    try {
        if ($script:splashProc -and -not $script:splashProc.HasExited) {
            Stop-Process -Id $script:splashProc.Id -Force -ErrorAction SilentlyContinue
        }
    } catch {}
    $serverProc.Refresh()
    if (-not $serverProc.HasExited) {
        # Posting WM_CLOSE to the server's own console window is exactly
        # what closing that window by hand already did before this tray
        # existed - src/server.js's SIGHUP handler is what turns that into
        # a clean stopMpv()+server.close() shutdown (see CLAUDE.md). Only
        # force-kill if that somehow doesn't finish in time, or if no
        # console handle was ever found to close in the first place.
        if ($script:serverHwnd -ne [IntPtr]::Zero) {
            [KaraokeTrayWin32]::PostMessage($script:serverHwnd, $WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
        }
        $exited = $serverProc.WaitForExit(8000)
        if (-not $exited) {
            Log "server didn't exit after WM_CLOSE, force-killing"
            Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
        }
    }
    Log "=== quitting ==="
    [System.Windows.Forms.Application]::Exit()
}

# Every menu click runs as a WinForms event handler during Application.Run()
# - an exception thrown in there does NOT reach this script's own top-level
# try/catch around Application.Run() below (WinForms' message pump catches it
# first, at the .NET level, and shows its own generic "Unhandled exception in
# your application" Continue/Quit dialog instead - confirmed live: clicking
# "Show console output" once surfaced exactly that generic dialog with no
# detail this script itself ever logged). Routing every click through this
# wrapper means a future failure gets the real exception message + stack
# trace written to $LogPath and a normal, non-scary message box, instead of
# vanishing into that dialog with nothing to diagnose it by.
function Invoke-Safely([string]$context, [scriptblock]$action) {
    try {
        & $action
    } catch {
        $detail = "$context failed: $($_.Exception.Message)"
        Log "$detail`nScriptStackTrace: $($_.ScriptStackTrace)"
        [System.Windows.Forms.MessageBox]::Show("$detail`n`nSee $LogPath for details.", "Karaoke Server", `
            [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error) | Out-Null
    }
}

$menu = New-Object System.Windows.Forms.ContextMenuStrip
[void]$menu.Items.Add("Open control center", $null, { Invoke-Safely "Open control center" { Open-ControlCenter } })
[void]$menu.Items.Add("Change song folder...", $null, { Invoke-Safely "Change song folder" { Open-ControlCenter '#song-folder' } })
[void]$menu.Items.Add("Settings", $null, { Invoke-Safely "Settings" { Open-ControlCenter '#settings' } })
[void]$menu.Items.Add("Show admin PIN", $null, { Invoke-Safely "Show admin PIN" { Show-AdminPin } })
[void]$menu.Items.Add("Rescan library", $null, { Invoke-Safely "Rescan library" { Invoke-RescanLibrary } })
[void]$menu.Items.Add("Optimize library (extract thumbnails)", $null, { Invoke-Safely "Optimize library" { Invoke-OptimizeLibrary } })
$advanced = New-Object System.Windows.Forms.ToolStripMenuItem("Advanced")
[void]$menu.Items.Add($advanced)
[void]$advanced.DropDownItems.Add("Open config file", $null, { Invoke-Safely "Open config file" { Open-ConfigFile } })
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add("Quit", $null, { Invoke-Safely "Quit" { Invoke-Quit } })
$icon.ContextMenuStrip = $menu
$icon.add_DoubleClick({ Invoke-Safely "Open control center" { Open-ControlCenter } })

# --- One timer drives the whole rest of the lifecycle, ticking only once
# Application.Run() actually starts pumping messages below - this replaces
# both the old synchronous "wait up to 5 minutes for readiness" loop (which
# blocked the tray from existing at all) and the old separate watchdog timer
# (which only ever checked for a post-boot crash) with a single state
# machine that handles "still booting", "just became ready", and "died at
# any point, boot or later" the same way. ---
$pollTimer = New-Object System.Windows.Forms.Timer
$pollTimer.Interval = 2000
$pollTimer.add_Tick({
  try {
    $serverProc.Refresh()

    if ($serverProc.HasExited) {
        if ($script:quitting) { return } # Invoke-Quit already handles its own shutdown/messaging
        $pollTimer.Stop()
        if (Test-Path $BootCancelledFlag) {
            Log "boot was cancelled via the splash window; quitting tray with no crash balloon"
            try { Remove-Item $BootCancelledFlag -ErrorAction SilentlyContinue } catch {}
            $icon.Visible = $false
            [System.Windows.Forms.Application]::Exit()
            return
        }
        # Setup closes the app to replace its files: not a crash.
        if (Get-Process -Name 'karaoke-queue-*-setup' -ErrorAction SilentlyContinue) {
            Log "closed by a running update"
            $icon.Visible = $false
            [System.Windows.Forms.Application]::Exit()
            return
        }
        $elapsed = [int]((Get-Date) - $script:startedAt).TotalSeconds
        # $serverProc.ExitCode is unreliable (comes back blank) specifically
        # when Start-Process was given -RedirectStandardOutput/-Error, as it
        # is here - confirmed directly against a real node process in this
        # session (present and correct with no redirection, blank with it,
        # regardless of -WindowStyle). Not worth chasing further: just don't
        # show a number when there isn't a trustworthy one, rather than
        # printing a misleading blank "(exit code )".
        $exitCodeSuffix = if ($null -ne $serverProc.ExitCode) { " (exit code $($serverProc.ExitCode))" } else { "" }
        Log "server process exited on its own after ${elapsed}s${exitCodeSuffix}; auto-quitting tray"
        try {
            @{ phase = "Server stopped unexpectedly"; done = 0; total = 0; finished = $true; error = "server exited" } |
                ConvertTo-Json -Compress | Set-Content -Path $StatusFile
        } catch {}
        $icon.ShowBalloonTip(8000, "Karaoke Server", `
            "The server stopped unexpectedly after ${elapsed}s${exitCodeSuffix}. " + `
            "Check $ServerStderrLog for the reason.", [System.Windows.Forms.ToolTipIcon]::Error)
        $icon.Visible = $false
        # Give the balloon a moment to actually be seen before the icon (and
        # the message loop showing it) disappears.
        Start-Sleep -Milliseconds 500
        [System.Windows.Forms.Application]::Exit()
        return
    }

    if (-not $script:ready) {
        if ($script:serverHwnd -eq [IntPtr]::Zero) { $script:serverHwnd = Get-ConsoleHandle $serverProc.Id }

        try {
            $resp = Invoke-WebRequest -Uri "http://localhost:$Port/" -UseBasicParsing -TimeoutSec 3
            if ($resp.StatusCode -eq 200) {
                $script:ready = $true
                Log "server ready"
                $icon.Text = "Karaoke Server"
                try {
                    @{ phase = "Ready"; done = 0; total = 0; finished = $true; error = $null; progress = 1 } | ConvertTo-Json -Compress | Set-Content -Path $StatusFile
                } catch {}
                Start-Process "http://localhost:$Port/"
                Log "browser opened"
                $icon.ShowBalloonTip(3000, "Karaoke Server", "Running - right-click this icon for options.", `
                    [System.Windows.Forms.ToolTipIcon]::Info)
            }
        } catch {}

        if (-not $script:ready -and -not $script:timeoutWarned) {
            $elapsed = (Get-Date) - $script:startedAt
            if ($elapsed.TotalMinutes -ge 5) {
                $script:timeoutWarned = $true
                Log "still not ready after 5 minutes (still running, not crashed)"
                $icon.ShowBalloonTip(6000, "Karaoke Server", `
                    "Still not reachable after 5 minutes, but the process is still running - a large media " + `
                    "library scan can take a while. Check $ServerStdoutLog for progress.", `
                    [System.Windows.Forms.ToolTipIcon]::Warning)
            }
        }
    }
  } catch {
      # This tick handler runs unattended (no menu click to attach
      # Invoke-Safely to) - log instead of letting it vanish into WinForms'
      # own generic "Unhandled exception" dialog with nothing to diagnose it.
      Log "pollTimer tick failed: $($_.Exception.Message)`nScriptStackTrace: $($_.ScriptStackTrace)"
  }
})
$pollTimer.Start()

try {
    Log "entering Application.Run()"
    [System.Windows.Forms.Application]::Run()
    Log "Application.Run() returned"
} catch {
    Show-FatalError("Karaoke Server tray crashed:`n$($_.Exception.Message)")
}
$icon.Dispose()
Log "=== tray.ps1 ending ==="
