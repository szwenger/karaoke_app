# scripts/splash.ps1
# Reusable splash window for the three long-running host-only operations
# (boot, library rescan, library optimize) — see
# docs/superpowers/specs/2026-09-15-boot-scan-splash-design.md.
param(
    [string]$Title = "Karaoke Server",
    [Parameter(Mandatory=$true)][string]$StatusFile,
    [Parameter(Mandatory=$true)][string]$CancelFile,
    [ValidateSet('Boot','Rescan','Optimize')][string]$Mode = 'Boot',
    [int]$NodePid = 0
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Same AttachConsole/PostMessage WM_CLOSE pattern tray.ps1's own Invoke-Quit
# already uses — duplicated here rather than shared, since there's no
# PowerShell-module infrastructure in this repo for ~15 lines.
#
# Compiled lazily (only when Cancel is actually clicked, see Ensure-Win32Type
# below) rather than eagerly here at the top — this C# compile step alone
# measured ~1.5s+ of this script's startup on a real run, which on a fast
# (cache-hit) boot was long enough that the whole song-index-scan phase
# finished and got overwritten by the next phase before this window had even
# been created to show it. The window/poll-timer no longer waits on it.
function Ensure-Win32Type {
    if (-not ('KaraokeSplashWin32' -as [type])) {
        Add-Type @"
using System;
using System.Runtime.InteropServices;
public class KaraokeSplashWin32 {
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@
    }
}
$WM_CLOSE = 0x0010

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ImagePath = Join-Path $RepoRoot "assets\images\splash-background.png"
$FontPath = Join-Path $RepoRoot "assets\fonts\Unbounded.ttf"

# --- Font: the app's real Unbounded.ttf, not an approximated system font ---
$fonts = New-Object System.Drawing.Text.PrivateFontCollection
try { $fonts.AddFontFile($FontPath) } catch {}
$phaseFontFamily = if ($fonts.Families.Length -gt 0) { $fonts.Families[0] } else { [System.Drawing.FontFamily]::GenericSansSerif }
$phaseFont = try { New-Object System.Drawing.Font($phaseFontFamily, 12, [System.Drawing.FontStyle]::Bold) }
             catch { New-Object System.Drawing.Font($phaseFontFamily, 12) }

# --- Colors: the same fixed dark-purple palette as the idle-screen overlay
# (src/idleOverlayTemplates.js's COLORS) — this window, like that one, is a
# fixed dark surface, not the web app's light/dark-toggling CSS variables. ---
$AccentColor = [System.Drawing.ColorTranslator]::FromHtml("#7c5cff")
$TextColor = [System.Drawing.ColorTranslator]::FromHtml("#f4f2fa")
$StripColor = [System.Drawing.ColorTranslator]::FromHtml("#14121c")
$TrackColor = [System.Drawing.ColorTranslator]::FromHtml("#2d2922")

# --- Window: borderless, topmost, no taskbar entry, centered on the primary
# screen, a fixed compact size matching the reference artwork's aspect ratio
# (1448x1086, ~4:3) scaled down — not a full-screen takeover. ---
$WindowWidth = 420
$WindowHeight = 315
$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$form.Size = New-Object System.Drawing.Size($WindowWidth, $WindowHeight)
$form.Location = New-Object System.Drawing.Point(
    ($screen.X + [int](($screen.Width - $WindowWidth) / 2)),
    ($screen.Y + [int](($screen.Height - $WindowHeight) / 2))
)
$form.Text = $Title

$background = New-Object System.Windows.Forms.PictureBox
$background.Dock = [System.Windows.Forms.DockStyle]::Fill
$background.SizeMode = [System.Windows.Forms.PictureBoxSizeMode]::StretchImage
try { $background.Image = [System.Drawing.Image]::FromFile($ImagePath) } catch {}
$form.Controls.Add($background)
# Add-order alone did NOT put this behind the strip in practice (confirmed via
# an actual screenshot: the strip/label/bar/Cancel button were all real,
# correctly-positioned controls per UI Automation, but never visibly painted —
# this Dock=Fill PictureBox was drawing over them). SendToBack forces it.
$background.SendToBack()

# --- Bottom strip: a solid dark band (not the artwork) so the phase label,
# progress bar, and Cancel button stay legible no matter where they land
# over the image. Everything interactive lives in here, added after the
# PictureBox so it draws on top of it. ---
$StripHeight = 84
$strip = New-Object System.Windows.Forms.Panel
$strip.BackColor = $StripColor
$strip.Size = New-Object System.Drawing.Size($WindowWidth, $StripHeight)
$strip.Location = New-Object System.Drawing.Point(0, ($WindowHeight - $StripHeight))
$form.Controls.Add($strip)
$strip.BringToFront()

$phaseLabel = New-Object System.Windows.Forms.Label
$phaseLabel.ForeColor = $TextColor
$phaseLabel.Font = $phaseFont
$phaseLabel.AutoSize = $false
$phaseLabel.UseCompatibleTextRendering = $true
$phaseLabel.Location = New-Object System.Drawing.Point(16, 8)
$phaseLabel.Size = New-Object System.Drawing.Size(($WindowWidth - 32), 24)
$phaseLabel.Text = "Starting..."
$strip.Controls.Add($phaseLabel)

# --- Owner-drawn progress bar: a native ProgressBar can't be recolored
# without owner-draw plumbing, so this is just two nested Panels — a dark
# track and an accent-purple fill resized on every poll tick. ---
$track = New-Object System.Windows.Forms.Panel
$track.BackColor = $TrackColor
$track.Location = New-Object System.Drawing.Point(16, 36)
$track.Size = New-Object System.Drawing.Size(($WindowWidth - 32), 10)
$strip.Controls.Add($track)

$fill = New-Object System.Windows.Forms.Panel
$fill.BackColor = $AccentColor
$fill.Location = New-Object System.Drawing.Point(0, 0)
$fill.Size = New-Object System.Drawing.Size(0, 10)
$track.Controls.Add($fill)

$cancelButton = New-Object System.Windows.Forms.Button
$cancelButton.Text = "Cancel"
$cancelButton.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$cancelButton.FlatAppearance.BorderColor = $TextColor
$cancelButton.BackColor = $StripColor
$cancelButton.ForeColor = $TextColor
$cancelButton.Size = New-Object System.Drawing.Size(90, 26)
$cancelButton.Location = New-Object System.Drawing.Point(($WindowWidth - 90 - 16), 50)
$strip.Controls.Add($cancelButton)

$script:cancelled = $false
function Invoke-Cancel {
    if ($script:cancelled) { return }
    $script:cancelled = $true
    $cancelButton.Enabled = $false
    $cancelButton.Text = "Cancelling..."
    $phaseLabel.Text = "Cancelling..."
    try { New-Item -Path $CancelFile -ItemType File -Force | Out-Null } catch {}

    if ($Mode -eq 'Boot' -and $NodePid -gt 0) {
        # A cooperative flag check can't cover every boot phase (mpv
        # starting, idle-screen generation, etc. have no natural
        # cancel-check point of their own) — so Boot cancel is a direct
        # kill, mirroring tray.ps1's own Invoke-Quit.
        try {
            Ensure-Win32Type
            $proc = Get-Process -Id $NodePid -ErrorAction SilentlyContinue
            if ($proc -and -not $proc.HasExited) {
                [KaraokeSplashWin32]::FreeConsole() | Out-Null
                if ([KaraokeSplashWin32]::AttachConsole([uint32]$NodePid)) {
                    $hwnd = [KaraokeSplashWin32]::GetConsoleWindow()
                    [KaraokeSplashWin32]::FreeConsole() | Out-Null
                    if ($hwnd -ne [IntPtr]::Zero) {
                        [KaraokeSplashWin32]::PostMessage($hwnd, $WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
                    }
                }
                $exited = $proc.WaitForExit(5000)
                if (-not $exited) { Stop-Process -Id $NodePid -Force -ErrorAction SilentlyContinue }
            }
        } catch {}
        try {
            New-Item -Path (Join-Path $env:TEMP "karaoke-boot-cancelled.flag") -ItemType File -Force | Out-Null
        } catch {}
        $pollTimer.Stop()
        $form.Close()
    }
}
$cancelButton.add_Click({ Invoke-Cancel })

# --- Poll the status file every 300ms; finished:true (success, error, or
# cancelled) closes this window. Read errors (file not written yet, or a
# torn write mid-update) are swallowed — the previous tick's display just
# stays put for one more tick, same graceful-degradation convention as the
# rest of this app. ---
$script:marqueePos = 0
$pollTimer = New-Object System.Windows.Forms.Timer
$pollTimer.Interval = 300
$pollTimer.add_Tick({
    try {
        if (-not (Test-Path $StatusFile)) { return }
        $status = Get-Content -Path $StatusFile -Raw -Encoding UTF8 | ConvertFrom-Json

        if ($status.phase -and -not $script:cancelled) {
            $phaseLabel.Text = if ($status.total -and $status.total -gt 0) {
                "$($status.phase) ($($status.done) / $($status.total))"
            } else {
                $status.phase
            }
        }

        $trackWidth = $track.Width
        if ($null -ne $status.progress) {
            # Boot: one continuous bar across the whole boot sequence (scan
            # -> mpv -> web server), not just the current sub-step — see
            # BOOT_PROGRESS in server.js. Takes priority over done/total,
            # which during Boot's own scan phase still describes only that
            # one sub-step's file count, not overall boot progress.
            $fraction = [Math]::Min(1.0, [Math]::Max(0.0, [double]$status.progress))
            $fill.Location = New-Object System.Drawing.Point(0, 0)
            $fill.Size = New-Object System.Drawing.Size([int]($trackWidth * $fraction), 10)
        } elseif ($status.total -and $status.total -gt 0) {
            # Rescan/Optimize: no overall multi-stage sequence, so their own
            # file-count fraction *is* the whole picture.
            $fraction = [Math]::Min(1.0, $status.done / $status.total)
            $fill.Location = New-Object System.Drawing.Point(0, 0)
            $fill.Size = New-Object System.Drawing.Size([int]($trackWidth * $fraction), 10)
        } else {
            # Indeterminate: a fixed-width block sweeping left-to-right. At
            # +6px/tick (the original value) a full sweep took ~30s at this
            # timer's 300ms interval — imperceptibly slow for any phase
            # (mpv/web-server startup) that isn't itself that long; +40px/tick
            # gives a full cycle every ~4s, clearly readable as motion.
            $sweepWidth = [int]($trackWidth * 0.25)
            $script:marqueePos = ($script:marqueePos + 40) % ($trackWidth + $sweepWidth)
            $fill.Size = New-Object System.Drawing.Size($sweepWidth, 10)
            $fill.Location = New-Object System.Drawing.Point(([int]$script:marqueePos - $sweepWidth), 0)
        }

        if ($status.finished) {
            $pollTimer.Stop()
            $form.Close()
        }
    } catch {
        # Swallow — see comment above.
    }
})
$pollTimer.Start()

[System.Windows.Forms.Application]::Run($form)
