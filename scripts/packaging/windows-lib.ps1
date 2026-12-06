# Helpers for build-windows.ps1 (dot-source this file).

function Assert-FileSha256 {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Expected)
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash
    if ($actual -ne $Expected) {
        throw "SHA-256 mismatch for ${Path}: expected $($Expected.ToLower()), got $($actual.ToLower())"
    }
}

# Downloads Url to Path unless Path already has the right hash. A Url that is an
# existing local file is copied instead (tests). A bad download is deleted.
function Save-Verified {
    param([Parameter(Mandatory)][string]$Url, [Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Sha256)
    if ((Test-Path -LiteralPath $Path) -and ((Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash -eq $Sha256)) { return }
    New-Item -ItemType Directory -Force (Split-Path -Parent $Path) | Out-Null
    if (Test-Path -LiteralPath $Url) {
        Copy-Item -LiteralPath $Url -Destination $Path -Force
    } else {
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -Uri $Url -OutFile $Path
    }
    try { Assert-FileSha256 -Path $Path -Expected $Sha256 }
    catch { Remove-Item -LiteralPath $Path -Force; throw }
}
