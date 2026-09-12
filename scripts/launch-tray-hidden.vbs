' Launches scripts/tray.ps1 with truly zero visible window, including no
' flash. Called from launch.bat instead of invoking `powershell.exe
' -WindowStyle Hidden` directly - that flag does hide the resulting window,
' but on many real Windows builds there's a well-known brief flash of an
' empty console before the style actually takes effect (a known quirk of
' powershell.exe's own startup sequence, not something a script can fix from
' the inside). WScript.Shell.Run's own windowStyle=0 (hidden) argument is the
' standard, well-documented way to launch a process with genuinely no
' window/flash at all, which is why this one extra hop exists.
'
' NOT VERIFIED END-TO-END - same class of GUI/launcher code CLAUDE.md already
' flags elsewhere as unable to be exercised from a sandboxed tool environment
' with no interactive window station. Confirm on a real double-click.

Dim shell, fso, scriptDir, psScript, cmd

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
psScript = scriptDir & "\tray.ps1"

cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & psScript & """"
shell.Run cmd, 0, False
