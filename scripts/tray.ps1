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
    # Getting its window handle back for the "Show console"/Quit menu items
    # below no longer depends on it ever having been visible, since
    # Get-ConsoleHandle above doesn't need that.
    $serverProc = Start-Process -FilePath "node" -ArgumentList "src/server.js" `
        -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $ServerStdoutLog -RedirectStandardError $ServerStderrLog
    Log "node started, PID=$($serverProc.Id)"
} catch {
    Show-FatalError("Couldn't start the karaoke server:`n$($_.Exception.Message)")
    exit 1
}

# --- Tray icon: created immediately, before we know anything about whether
# the server is actually up yet, so there's always something to right-click
# (Show console/Show server log/Quit) even if boot is slow or crashes. This
# used to only appear after a synchronous wait for readiness that could take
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

# Replaces two earlier, real-user-flagged-as-clunky menu items ("Show
# console" and "Show server log") with one live-tailing viewer window over
# the exact same redirected log files, for two reasons found by real use:
#   1. "Show console" revealed the server's ACTUAL console window - but since
#      stdout/stderr were redirected to files (see the second-real-bug fix
#      above), that window's own screen buffer never receives anything
#      anymore, so revealing it just showed an empty black box, no matter how
#      much the server had already logged.
#   2. That revealed window IS the server's real console - the same one
#      Invoke-Quit posts WM_CLOSE to on purpose (see below), which
#      src/server.js's SIGHUP handler turns into a full clean shutdown. A
#      user closing it just to stop glancing at it was unknowingly shutting
#      down the whole app - jarring for what was meant to be a quick peek.
# This viewer is a plain, disposable WinForms window with no relationship to
# the server's own console/lifecycle at all: it only ever reads the log
# files, so closing it can never affect the server, and it shows full
# history immediately (seeded from byte 0) plus new output as it's written,
# rather than a single static snapshot that goes stale the moment it's
# opened.
function Read-NewLogContent {
    param([string]$Path, [ref]$Position)
    try {
        if (-not (Test-Path $Path)) { return "" }
        $len = (Get-Item $Path).Length
        if ($len -lt $Position.Value) { $Position.Value = 0 } # log file was replaced (new launch)
        if ($len -le $Position.Value) { return "" }
        $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try {
            $stream.Seek($Position.Value, [System.IO.SeekOrigin]::Begin) | Out-Null
            $reader = New-Object System.IO.StreamReader($stream)
            $text = $reader.ReadToEnd()
            $Position.Value = $stream.Position
            return $text
        } finally {
            $stream.Dispose()
        }
    } catch {
        # Node still has the file open for writing at the exact moment we
        # tried to open it for reading - harmless, just skip this tick and
        # pick the new content up on the next one.
        return ""
    }
}

$script:logForm = $null
$script:logTextBox = $null
$script:logTimer = $null
$script:stdoutPos = 0
$script:stderrPos = 0

function Show-LogViewer {
    if ($script:logForm -and -not $script:logForm.IsDisposed) {
        if ($script:logForm.WindowState -eq [System.Windows.Forms.FormWindowState]::Minimized) {
            $script:logForm.WindowState = [System.Windows.Forms.FormWindowState]::Normal
        }
        $script:logForm.Activate()
        return
    }

    $form = New-Object System.Windows.Forms.Form
    $form.Text = "Karaoke Server - Console Output"
    $form.Width = 900
    $form.Height = 600
    $form.StartPosition = "CenterScreen"
    # mpv runs --fullscreen and sits on top of everything else on the TV/host
    # display for the entire party - a plain, non-topmost window here would
    # silently render behind it, indistinguishable from this feature doing
    # nothing at all (exactly what a real test showed: no error, but no
    # visible window either). TopMost forces it above that.
    $form.TopMost = $true
    try {
        $iconBitmap = New-Object System.Drawing.Bitmap((Join-Path $RepoRoot "public\icons\favicon-32.png"))
        $form.Icon = [System.Drawing.Icon]::FromHandle($iconBitmap.GetHicon())
    } catch {}

    $textBox = New-Object System.Windows.Forms.TextBox
    $textBox.Multiline = $true
    $textBox.ReadOnly = $true
    $textBox.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical
    $textBox.Dock = [System.Windows.Forms.DockStyle]::Fill
    $textBox.Font = New-Object System.Drawing.Font("Consolas", 9)
    $textBox.BackColor = [System.Drawing.Color]::Black
    $textBox.ForeColor = [System.Drawing.Color]::Gainsboro
    $form.Controls.Add($textBox)

    $script:logForm = $form
    $script:logTextBox = $textBox
    # Reset to byte 0 each time the viewer is (re-)opened so it always shows
    # the *current* launch's full history, not wherever a previous viewer
    # session happened to leave off.
    $script:stdoutPos = 0
    $script:stderrPos = 0

    $initial = (Read-NewLogContent -Path $ServerStdoutLog -Position ([ref]$script:stdoutPos)) + `
               (Read-NewLogContent -Path $ServerStderrLog -Position ([ref]$script:stderrPos))
    $textBox.Text = if ($initial) { $initial } else { "(no output yet)" }
    $textBox.SelectionStart = $textBox.Text.Length
    $textBox.ScrollToCaret()

    # Closes over the LOCAL $textBox/$timer variables below, not
    # $script:logTextBox/$script:logTimer - a real race was found live: when
    # the tray quits, Application.Exit() closes this form, firing
    # FormClosed (which nulls the $script: copies) *before* an
    # already-queued Tick message finishes draining from the message loop -
    # that stray tick then hit "$script:logTextBox.Text" as $null.
    # Guarding on the control's own IsDisposed (via the closure, which stays
    # valid regardless of what the $script: copies get reset to) fixes that
    # at the source instead of just catching the symptom.
    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 1000
    $timer.add_Tick({
        try {
            if ($textBox.IsDisposed) { return }
            $newText = (Read-NewLogContent -Path $ServerStdoutLog -Position ([ref]$script:stdoutPos)) + `
                       (Read-NewLogContent -Path $ServerStderrLog -Position ([ref]$script:stderrPos))
            if ($newText) {
                if ($textBox.Text -eq "(no output yet)") { $textBox.Clear() }
                $textBox.AppendText($newText)
            }
        } catch {
            Log "log viewer tick failed: $($_.Exception.Message)"
        }
    })
    $script:logTimer = $timer
    $timer.Start()

    # Purely a viewer - closing it only stops watching the log files, it has
    # no connection to the server process at all, unlike the old real-console
    # reveal this replaces.
    $form.add_FormClosed({
        try { $timer.Stop() } catch {}
        try { $timer.Dispose() } catch {}
        $script:logForm = $null
        $script:logTextBox = $null
        $script:logTimer = $null
    })

    $form.Show()
    $form.Activate()
}

function Open-ControlCenter {
    $serverProc.Refresh()
    if ($serverProc.HasExited) {
        [System.Windows.Forms.MessageBox]::Show("The server isn't running anymore.", "Karaoke Server", `
            [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
        return
    }
    try {
        Start-Process "http://localhost:$Port/"
    } catch {
        Log "Open-ControlCenter failed: $($_.Exception.Message)"
        [System.Windows.Forms.MessageBox]::Show("Couldn't open the control center page: $($_.Exception.Message)", `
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
[void]$menu.Items.Add("Show console output", $null, { Invoke-Safely "Show console output" { Show-LogViewer } })
[void]$menu.Items.Add("Show admin PIN", $null, { Invoke-Safely "Show admin PIN" { Show-AdminPin } })
[void]$menu.Items.Add("Open config file", $null, { Invoke-Safely "Open config file" { Open-ConfigFile } })
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add("Quit", $null, { Invoke-Safely "Quit" { Invoke-Quit } })
$icon.ContextMenuStrip = $menu
$icon.add_DoubleClick({ Invoke-Safely "Show console output" { Show-LogViewer } })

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
                    "library scan can take a while. Right-click and choose Show console output to check progress.", `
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
