; Compiled by scripts/packaging/build-windows.ps1, which passes
; /DAppVersion=<package.json version> and /DStageDir=<build\windows\app>.
; Per-user install, no administrator prompt. The uninstaller removes only {app}:
; the user's config (%APPDATA%\karaoke-app), data and cache (%LOCALAPPDATA%\karaoke-app)
; and the MEDIA_DIR variable (the song folder) stay.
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
; Tells Explorer about the MEDIA_DIR variable, so the Start menu entry sees it at once.
ChangesEnvironment=yes

[Tasks]
Name: desktopicon; Description: "Create a &desktop icon"; Flags: unchecked

; An update starts from clean program folders, so files that a new version no longer
; has don't stay behind. Only over an existing copy: a folder picked for a first
; install could hold the user's own "src" or "assets".
[InstallDelete]
Type: filesandordirs; Name: "{app}\src"; Check: IsUpdate
Type: filesandordirs; Name: "{app}\platform"; Check: IsUpdate
Type: filesandordirs; Name: "{app}\public"; Check: IsUpdate
Type: filesandordirs; Name: "{app}\assets"; Check: IsUpdate
Type: filesandordirs; Name: "{app}\scripts"; Check: IsUpdate
Type: filesandordirs; Name: "{app}\licenses"; Check: IsUpdate
Type: filesandordirs; Name: "{app}\node_modules"; Check: IsUpdate
Type: filesandordirs; Name: "{app}\runtime"; Check: IsUpdate

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\Karaoke Queue"; Filename: "{app}\launch.bat"; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"
Name: "{autodesktop}\Karaoke Queue"; Filename: "{app}\launch.bat"; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\launch.bat"; Description: "Start Karaoke Queue now"; WorkingDir: "{app}"; Flags: postinstall nowait skipifsilent shellexec

[UninstallDelete]
Type: filesandordirs; Name: "{app}"

[Code]
var
  SongFolderPage: TInputDirWizardPage;
  KeepSongFolder: Boolean;

function SetEnvironmentVariable(Name, Value: String): Boolean;
  external 'SetEnvironmentVariableW@kernel32.dll stdcall';

function IsUpdate: Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\packaged'));
end;

procedure InitializeWizard;
var
  Folder: String;
begin
  SongFolderPage := CreateInputDirPage(wpSelectDir, 'Your karaoke songs',
    'In which folder are your karaoke songs?',
    'Choose the folder with your karaoke videos, then click Next. A folder that does not exist yet is created.' +
    ' You can change it later in the app under Settings.', False, 'Karaoke');
  SongFolderPage.Add('');
  if not RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'MEDIA_DIR', Folder) or (Folder = '') then
    Folder := ExpandConstant('{%USERPROFILE}\Music\Karaoke')
  else
    { The page rejects a folder on a drive that is not plugged in, which would
      block the update. So it is skipped then, and the choice stays as it is. }
    KeepSongFolder := not DirExists(Folder);
  { launch.bat used to save a whole drive as "D:/", which the page rejects too. }
  StringChangeEx(Folder, '/', '\', True);
  SongFolderPage.Values[0] := Folder;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := (PageID = SongFolderPage.ID) and KeepSongFolder;
end;

{ Changes nothing if the page was not shown: a silent install or a missing drive. }
procedure CurStepChanged(CurStep: TSetupStep);
var
  Folder: String;
begin
  if (CurStep = ssPostInstall) and not WizardSilent and not KeepSongFolder then
  begin
    Folder := SongFolderPage.Values[0];
    ForceDirectories(Folder);
    RegWriteStringValue(HKEY_CURRENT_USER, 'Environment', 'MEDIA_DIR', Folder);
    { For "Start Karaoke Queue now", which inherits this program's environment. }
    SetEnvironmentVariable('MEDIA_DIR', Folder);
  end;
end;
