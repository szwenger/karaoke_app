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
# full story). Each non-essential step (finding the server's console handle,
# loading the tray icon image, opening the browser) is now wrapped so a
# failure there is logged and degraded past, rather than silently aborting
# everything after it the way one shared try/catch block used to.

$LogPath = Join-Path $env:TEMP "karaoke-tray.log"
function Log($msg) {
    try { Add-Content -Path $LogPath -Value "$(Get-Date -Format o) $msg" -ErrorAction SilentlyContinue } catch {}
}
Log "=== tray.ps1 starting, PID=$PID ==="

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class KaraokeTrayWin32 {
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@

$SW_SHOW = 5
$WM_CLOSE = 0x0010

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$Port = if ($env:PORT) { $env:PORT } else { 3000 }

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
try {
    # Started genuinely hidden from creation (-WindowStyle Hidden on
    # Start-Process reliably suppresses a plain console app's window with no
    # flash - unlike powershell.exe's own self-hosted -WindowStyle Hidden,
    # which has a known brief-flash quirk, see launch-tray-hidden.vbs).
    # Getting its window handle back for the "Show console"/Quit menu items
    # below no longer depends on it ever having been visible, since
    # Get-ConsoleHandle above doesn't need that.
    $serverProc = Start-Process -FilePath "node" -ArgumentList "src/server.js" `
        -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru
    Log "node started, PID=$($serverProc.Id)"
} catch {
    Show-FatalError("Couldn't start the karaoke server:`n$($_.Exception.Message)")
    exit 1
}

# --- Everything below is best-effort: a failure in any one of these must
# not prevent the tray icon itself from appearing. ---

$serverHwnd = [IntPtr]::Zero
try {
    $handleDeadline = (Get-Date).AddSeconds(15)
    while ($serverHwnd -eq [IntPtr]::Zero -and (Get-Date) -lt $handleDeadline) {
        Start-Sleep -Milliseconds 200
        $serverProc.Refresh()
        if ($serverProc.HasExited) { Log "server exited while looking for its console handle"; break }
        $serverHwnd = Get-ConsoleHandle $serverProc.Id
    }
    Log "console handle search done, hwnd=$serverHwnd"
} catch {
    Log "handle search threw: $($_.Exception.Message)"
}
# If the handle never showed up, the console still exists somewhere -
# "Show console"/Quit below just no-op or fall back to Stop-Process; this
# isn't fatal, so keep going rather than aborting the whole tray.

$ready = $false
try {
    # Same readiness wait launch.bat used to do with a curl loop - a large
    # MEDIA_DIR scan can take minutes before the app is actually reachable.
    $pollDeadline = (Get-Date).AddMinutes(5)
    while ((Get-Date) -lt $pollDeadline) {
        if ($serverProc.HasExited) { Log "server exited while polling for readiness"; break }
        try {
            $resp = Invoke-WebRequest -Uri "http://localhost:$Port/" -UseBasicParsing -TimeoutSec 3
            if ($resp.StatusCode -eq 200) { $ready = $true; break }
        } catch {}
        Start-Sleep -Seconds 2
    }
    Log "readiness poll done, ready=$ready"
} catch {
    Log "readiness poll threw: $($_.Exception.Message)"
}

$icon = New-Object System.Windows.Forms.NotifyIcon
try {
    $iconBitmap = New-Object System.Drawing.Bitmap((Join-Path $RepoRoot "public\icons\favicon-32.png"))
    $icon.Icon = [System.Drawing.Icon]::FromHandle($iconBitmap.GetHicon())
} catch {
    Log "custom icon failed to load, falling back to a system icon: $($_.Exception.Message)"
    $icon.Icon = [System.Drawing.SystemIcons]::Application
}
$icon.Text = "Karaoke Server"
$icon.Visible = $true
Log "tray icon set visible"

try {
    if ($ready) {
        Start-Process "http://localhost:$Port/"
        Log "browser opened"
        $icon.ShowBalloonTip(3000, "Karaoke Server", "Running - right-click this icon for options.", `
            [System.Windows.Forms.ToolTipIcon]::Info)
    } else {
        $icon.ShowBalloonTip(6000, "Karaoke Server", `
            "Still not reachable after 5 minutes. Right-click and choose Show console to check for errors.", `
            [System.Windows.Forms.ToolTipIcon]::Warning)
    }
} catch {
    Log "browser-open/balloon step threw: $($_.Exception.Message)"
}

function Show-Console {
    $serverProc.Refresh()
    if ($serverProc.HasExited) {
        [System.Windows.Forms.MessageBox]::Show("The server isn't running anymore.", "Karaoke Server", `
            [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
        return
    }
    if ($serverHwnd -eq [IntPtr]::Zero) { $serverHwnd = Get-ConsoleHandle $serverProc.Id }
    if ($serverHwnd -ne [IntPtr]::Zero) {
        [KaraokeTrayWin32]::ShowWindow($serverHwnd, $SW_SHOW) | Out-Null
        [KaraokeTrayWin32]::SetForegroundWindow($serverHwnd) | Out-Null
    } else {
        [System.Windows.Forms.MessageBox]::Show("Couldn't find the server's console window. See $LogPath for details.", `
            "Karaoke Server", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
    }
}

function Show-AdminPin {
    try {
        $info = Invoke-RestMethod -Uri "http://localhost:$Port/api/admin/display-info" -TimeoutSec 3
        [System.Windows.Forms.MessageBox]::Show("Admin PIN: $($info.pin)", "Karaoke Server", `
            [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information) | Out-Null
    } catch {
        [System.Windows.Forms.MessageBox]::Show("Couldn't reach the server to read the PIN. Is it still running?", `
            "Karaoke Server", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
    }
}

function Open-ConfigFile {
    $configPath = Join-Path $RepoRoot "config.local.json"
    if (-not (Test-Path $configPath)) {
        Copy-Item (Join-Path $RepoRoot "config.example.json") $configPath
    }
    Start-Process notepad.exe $configPath
}

$script:quitting = $false
function Invoke-Quit {
    $script:quitting = $true
    $icon.Visible = $false
    $serverProc.Refresh()
    if (-not $serverProc.HasExited) {
        # Posting WM_CLOSE to the server's own console window is exactly
        # what closing that window by hand already did before this tray
        # existed - src/server.js's SIGHUP handler is what turns that into
        # a clean stopMpv()+server.close() shutdown (see CLAUDE.md). Only
        # force-kill if that somehow doesn't finish in time, or if no
        # console handle was ever found to close in the first place.
        if ($serverHwnd -ne [IntPtr]::Zero) {
            [KaraokeTrayWin32]::PostMessage($serverHwnd, $WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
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

$menu = New-Object System.Windows.Forms.ContextMenuStrip
[void]$menu.Items.Add("Show console", $null, { Show-Console })
[void]$menu.Items.Add("Show admin PIN", $null, { Show-AdminPin })
[void]$menu.Items.Add("Open config file", $null, { Open-ConfigFile })
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add("Quit", $null, { Invoke-Quit })
$icon.ContextMenuStrip = $menu
$icon.add_DoubleClick({ Show-Console })

# If the server process ever dies on its own (crash, or someone closed its
# console directly instead of using Quit), don't leave a tray icon sitting
# there controlling nothing - same graceful-degradation instinct as
# everything else in this app.
$watchdog = New-Object System.Windows.Forms.Timer
$watchdog.Interval = 3000
$watchdog.add_Tick({
    $serverProc.Refresh()
    if (-not $script:quitting -and $serverProc.HasExited) {
        Log "server process exited on its own; auto-quitting tray"
        $icon.Visible = $false
        [System.Windows.Forms.Application]::Exit()
    }
})
$watchdog.Start()

try {
    Log "entering Application.Run()"
    [System.Windows.Forms.Application]::Run()
    Log "Application.Run() returned"
} catch {
    Show-FatalError("Karaoke Server tray crashed:`n$($_.Exception.Message)")
}
$icon.Dispose()
Log "=== tray.ps1 ending ==="
