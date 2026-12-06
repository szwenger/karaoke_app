; Compiled by scripts/packaging/build-windows.ps1, which passes
; /DAppVersion=<package.json version> and /DStageDir=<build\windows\app>.
; Per-user install, no administrator prompt. The uninstaller removes only {app}:
; the user's config (%APPDATA%\karaoke-app), data and cache (%LOCALAPPDATA%\karaoke-app)
; and the MEDIA_DIR variable stay.
#ifndef AppVersion
  #error AppVersion is not defined
#endif
#ifndef StageDir
  #error StageDir is not defined
#endif

[Setup]
; Never change this GUID: it is how an upgrade finds the install it replaces.
AppId={{AFA07516-BDC3-44AA-974A-AA6AAC62DE30}
AppName=Karaoke Queue
AppVersion={#AppVersion}
AppPublisher=Karaoke Queue
DefaultDirName={localappdata}\Programs\Karaoke Queue
DefaultGroupName=Karaoke Queue
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\..\dist
OutputBaseFilename=karaoke-queue-{#AppVersion}-setup
SetupIconFile={#StageDir}\assets\icon.ico
UninstallDisplayIcon={app}\assets\icon.ico
LicenseFile={#StageDir}\LICENSE
Compression=lzma2/max
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
; Close a running copy (it holds node.exe and mpv.exe) instead of failing on locked files.
CloseApplications=yes
RestartApplications=no

[Tasks]
Name: desktopicon; Description: "Create a &desktop icon"; Flags: unchecked

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\Karaoke Queue"; Filename: "{app}\launch.bat"; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"
Name: "{autodesktop}\Karaoke Queue"; Filename: "{app}\launch.bat"; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"; Tasks: desktopicon

[UninstallDelete]
Type: filesandordirs; Name: "{app}"
