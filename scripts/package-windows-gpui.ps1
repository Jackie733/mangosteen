<#
.SYNOPSIS
  Builds and packages the pure-Rust GPUI Mangosteen Desktop app for Windows x64:
  - Portable folder + ZIP (`Mangosteen-<version>-windows-x64.zip`)
  - NSIS installer (`Mangosteen-<version>-x64-setup.exe`) when `makensis` is available
  - Standalone `mgs.exe`, `mgs-relay.exe`, and `SHA256SUMS.txt`
#>
[CmdletBinding()]
param(
  [switch]$SkipBuild,
  [switch]$RequireNsis
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$DistDir = Join-Path $RepoRoot "dist\windows"
$StageDir = Join-Path $DistDir "Mangosteen"

$CargoToml = Get-Content (Join-Path $RepoRoot "apps\desktop-gpui\Cargo.toml") -Raw
$VersionMatch = [regex]::Match($CargoToml, '(?m)^version\s*=\s*"([^"]+)"')
$Version = if ($VersionMatch.Success) { $VersionMatch.Groups[1].Value } else { "1.4.0" }

$GitCommit = ""
try {
  $GitCommit = (git -C $RepoRoot rev-parse --short=12 HEAD 2>$null).Trim()
} catch {
  $GitCommit = ""
}
$BuildTime = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")

Push-Location $RepoRoot
try {
  if (-not $SkipBuild) {
    Write-Host "==> [1/5] Building Release binaries (mangosteen-desktop.exe, mgs.exe, mgs-relay.exe)..."
    if (-not $env:MANGOSTEEN_BUILD_VERSION) { $env:MANGOSTEEN_BUILD_VERSION = $Version }
    if (-not $env:MANGOSTEEN_GIT_COMMIT) { $env:MANGOSTEEN_GIT_COMMIT = $GitCommit }
    if (-not $env:MANGOSTEEN_BUILD_TIME) { $env:MANGOSTEEN_BUILD_TIME = $BuildTime }
    cargo build --release -p mgs-desktop --bin mangosteen-desktop -p mgs-cli --bin mgs -p mgs-relay --bin mgs-relay
    if ($LASTEXITCODE -ne 0) {
      throw "cargo build failed with exit code $LASTEXITCODE"
    }
  } else {
    Write-Host "==> [1/5] Skipping cargo build (-SkipBuild)..."
  }

  Write-Host "==> [2/5] Staging Windows portable directory at $StageDir..."
  if (Test-Path $DistDir) {
    Remove-Item -Recurse -Force $DistDir
  }
  New-Item -ItemType Directory -Force -Path (Join-Path $StageDir "seed") | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $StageDir "vendor") | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $StageDir "icons") | Out-Null

  Copy-Item (Join-Path $RepoRoot "target\release\mangosteen-desktop.exe") (Join-Path $StageDir "mangosteen-desktop.exe")
  Copy-Item (Join-Path $RepoRoot "target\release\mgs.exe") (Join-Path $StageDir "seed\mgs-seed.exe")
  Copy-Item (Join-Path $RepoRoot "apps\desktop-gpui\assets\icons\icon.ico") (Join-Path $StageDir "icons\icon.ico")
  Copy-Item (Join-Path $RepoRoot "apps\desktop-gpui\assets\vendor\chart.umd.min.js") (Join-Path $StageDir "vendor\chart.umd.min.js")
  Copy-Item (Join-Path $RepoRoot "apps\desktop-gpui\assets\vendor\mermaid.min.js") (Join-Path $StageDir "vendor\mermaid.min.js")

  Write-Host "==> [3/5] Creating portable ZIP archive..."
  $ZipName = "Mangosteen-$Version-windows-x64.zip"
  $ZipPath = Join-Path $DistDir $ZipName
  Compress-Archive -Path "$StageDir\*" -DestinationPath $ZipPath -CompressionLevel Optimal -Force

  Write-Host "==> [4/5] Building NSIS installer (if makensis is installed)..."
  $MakensisCmd = Get-Command makensis -ErrorAction SilentlyContinue
  if (-not $MakensisCmd -and (Test-Path "C:\Program Files (x86)\NSIS\makensis.exe")) {
    $MakensisCmd = Get-Command "C:\Program Files (x86)\NSIS\makensis.exe"
  }

  $SetupName = "Mangosteen-$Version-x64-setup.exe"
  $SetupPath = Join-Path $DistDir $SetupName
  if ($MakensisCmd) {
    $NsiPath = Join-Path $DistDir "installer.nsi"
    $IconPath = Join-Path $StageDir "icons\icon.ico"
    $NsiContent = @"
!include "MUI2.nsh"

Name "Mangosteen $Version"
OutFile "$SetupPath"
Unicode True
InstallDir "`$LOCALAPPDATA\Programs\Mangosteen"
InstallDirRegKey HKCU "Software\Mangosteen" "InstallDir"
RequestExecutionLevel user

!define MUI_ICON "$IconPath"
!define MUI_UNICON "$IconPath"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "`$INSTDIR\mangosteen-desktop.exe"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Section "Mangosteen" SecMain
  SetOutPath "`$INSTDIR"
  File /r "$StageDir\*.*"

  WriteRegStr HKCU "Software\Mangosteen" "InstallDir" "`$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Mangosteen" "DisplayName" "Mangosteen"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Mangosteen" "DisplayVersion" "$Version"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Mangosteen" "Publisher" "Mangosteen"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Mangosteen" "DisplayIcon" "`$INSTDIR\icons\icon.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Mangosteen" "UninstallString" "`"`$INSTDIR\Uninstall.exe`""

  ; Register mangosteen:// deep link protocol handler
  WriteRegStr HKCU "Software\Classes\mangosteen" "" "URL:Mangosteen Protocol"
  WriteRegStr HKCU "Software\Classes\mangosteen" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\mangosteen\DefaultIcon" "" "`$INSTDIR\icons\icon.ico,0"
  WriteRegStr HKCU "Software\Classes\mangosteen\shell\open\command" "" '"`$INSTDIR\mangosteen-desktop.exe" "%1"'

  CreateDirectory "`$SMPROGRAMS\Mangosteen"
  CreateShortcut "`$SMPROGRAMS\Mangosteen\Mangosteen.lnk" "`$INSTDIR\mangosteen-desktop.exe" "" "`$INSTDIR\icons\icon.ico"
  CreateShortcut "`$DESKTOP\Mangosteen.lnk" "`$INSTDIR\mangosteen-desktop.exe" "" "`$INSTDIR\icons\icon.ico"

  WriteUninstaller "`$INSTDIR\Uninstall.exe"
SectionEnd

Section "Uninstall"
  Delete "`$SMPROGRAMS\Mangosteen\Mangosteen.lnk"
  RMDir "`$SMPROGRAMS\Mangosteen"
  Delete "`$DESKTOP\Mangosteen.lnk"
  DeleteRegKey HKCU "Software\Classes\mangosteen"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Mangosteen"
  DeleteRegKey HKCU "Software\Mangosteen"
  RMDir /r "`$INSTDIR"
SectionEnd
"@
    Set-Content -Path $NsiPath -Value $NsiContent -Encoding UTF8
    & $MakensisCmd.Source /V2 $NsiPath
    if ($LASTEXITCODE -ne 0) {
      throw "makensis failed with exit code $LASTEXITCODE"
    }
    Remove-Item -Force $NsiPath
  } elseif ($RequireNsis) {
    throw "makensis not found on PATH and -RequireNsis was specified."
  } else {
    Write-Warning "makensis not found; skipped NSIS installer (portable ZIP was created)."
  }

  Write-Host "==> [5/5] Copying standalone CLI & Relay binaries and writing SHA256SUMS.txt..."
  Copy-Item (Join-Path $RepoRoot "target\release\mgs.exe") (Join-Path $DistDir "mgs.exe")
  Copy-Item (Join-Path $RepoRoot "target\release\mgs-relay.exe") (Join-Path $DistDir "mgs-relay.exe")

  $ChecksumTargets = @($ZipName, "mgs.exe", "mgs-relay.exe")
  if (Test-Path $SetupPath) {
    $ChecksumTargets = @($SetupName) + $ChecksumTargets
  }
  $Lines = @()
  foreach ($File in $ChecksumTargets) {
    $Hash = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $DistDir $File)).Hash.ToLowerInvariant()
    $Lines += "$Hash  $File"
  }
  Set-Content -Path (Join-Path $DistDir "SHA256SUMS.txt") -Value $Lines -Encoding Ascii

  Write-Host "Packaged Windows artifacts:"
  Get-ChildItem $DistDir | Format-Table Name, Length -AutoSize
} finally {
  Pop-Location
}
