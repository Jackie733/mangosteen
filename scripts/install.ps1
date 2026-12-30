<#
.SYNOPSIS
  Install or upgrade Mangosteen Runtime (`mgs.exe`) natively on Windows (user-level, zero UAC).
.DESCRIPTION
  Downloads `mgs-windows-x64.exe` from GitHub Releases, verifies SHA256 against `manifest.json`,
  installs to `%LOCALAPPDATA%\Mangosteen\bin\mgs.exe` (using rename-aside replacement if running),
  adds the bin directory to the current user's PATH, and optionally installs/starts the local Hub
  user-level scheduled task (default port 4319 to avoid WSL2 4318 forwarding collisions).
#>
[CmdletBinding()]
param(
  [string]$Repo = $(if ($env:MANGOSTEEN_REPO) { $env:MANGOSTEEN_REPO } else { "Jackie733/mangosteen" }),
  [string]$Version = $(if ($env:MANGOSTEEN_VERSION) { $env:MANGOSTEEN_VERSION } else { "latest" }),
  [string]$InstallDir = $(if ($env:MANGOSTEEN_INSTALL_DIR) { $env:MANGOSTEEN_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Mangosteen\bin" }),
  [switch]$Hub,
  [string]$BindHost = "127.0.0.1",
  [int]$Port = 4319,
  [switch]$NoService
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Write-Info([string]$Msg) { Write-Host "[mangosteen] $Msg" }

$arch = if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq [System.Runtime.InteropServices.Architecture]::Arm64) {
  "arm64"
} else {
  "x64"
}
$targetKey = "windows-$arch.exe"
$artifactName = "mgs-$targetKey"

if ($Version -eq "latest") {
  # Explicitly resolve the newest published non-desktop Hub release (`hub-v*`),
  # because GitHub `/releases/latest` may point at a `desktop-v*` release without `manifest.json`.
  $manifestUrl = $null
  try {
    $releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases?per_page=20" -Headers @{ "User-Agent" = "mangosteen-install-ps1"; "Accept" = "application/vnd.github+json" } -TimeoutSec 30
    foreach ($rel in $releases) {
      if ($rel.draft -or $rel.prerelease) { continue }
      $relTag = [string]$rel.tag_name
      if ([string]::IsNullOrWhiteSpace($relTag) -or $relTag.StartsWith("desktop-v")) { continue }
      $asset = $rel.assets | Where-Object { $_.name -eq "manifest.json" } | Select-Object -First 1
      if ($asset -and $asset.browser_download_url) {
        $manifestUrl = [string]$asset.browser_download_url
        break
      }
    }
  } catch {
    # Fallback to /releases/latest/download/manifest.json below
  }
  if (-not $manifestUrl) {
    $manifestUrl = "https://github.com/$Repo/releases/latest/download/manifest.json"
  }
} else {
  $tag = if ($Version.StartsWith("hub-v")) { $Version } elseif ($Version.StartsWith("v")) { "hub-$Version" } else { "hub-v$Version" }
  $manifestUrl = "https://github.com/$Repo/releases/download/$tag/manifest.json"
}

Write-Info "Fetching release manifest from $manifestUrl ..."
$manifest = Invoke-RestMethod -Uri $manifestUrl -Headers @{ "User-Agent" = "mangosteen-install-ps1" } -TimeoutSec 30
$binInfo = $manifest.binaries.$targetKey
if (-not $binInfo -and $arch -eq "arm64") {
  $targetKey = "windows-x64.exe"
  $artifactName = "mgs-$targetKey"
  $binInfo = $manifest.binaries.$targetKey
}
if (-not $binInfo) {
  throw "No Windows binary ($artifactName) found in release manifest."
}

$downloadUrl = if ($binInfo.url) { $binInfo.url } else { "https://github.com/$Repo/releases/latest/download/$($binInfo.file)" }
$expectedSha = ([string]$binInfo.sha256).Trim().ToLowerInvariant()
if ($expectedSha -notmatch "^[0-9a-f]{64}$") {
  throw "Manifest is missing a valid SHA256 checksum for $artifactName."
}

New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
$destPath = Join-Path $InstallDir "mgs.exe"
$tmpPath = Join-Path $InstallDir "mgs.exe.download-$PID"
$oldPath = Join-Path $InstallDir "mgs.exe.old"

try {
  Write-Info "Downloading $artifactName (v$($manifest.version)) ..."
  # Use a generous timeout (30 min) so slow-but-steady downloads do not get killed at 3 minutes.
  Invoke-WebRequest -Uri $downloadUrl -OutFile $tmpPath -Headers @{ "User-Agent" = "mangosteen-install-ps1" } -TimeoutSec 1800
  $actualSha = (Get-FileHash -Path $tmpPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualSha -ne $expectedSha) {
    throw "SHA256 verification failed: expected $expectedSha, got $actualSha"
  }

  if (Test-Path $oldPath) {
    Remove-Item -Path $oldPath -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path $destPath) {
    Move-Item -Path $destPath -Destination $oldPath -Force
  }
  Move-Item -Path $tmpPath -Destination $destPath -Force
} finally {
  if (Test-Path $tmpPath) {
    Remove-Item -Path $tmpPath -Force -ErrorAction SilentlyContinue
  }
}

# Add InstallDir to current user PATH (no UAC / system registry edits).
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
$parts = @()
if ($userPath) {
  $parts = $userPath.Split(";") | Where-Object { $_.Trim() -ne "" }
}
$alreadyInPath = $parts | Where-Object { $_.TrimEnd("\") -ieq $InstallDir.TrimEnd("\") }
if (-not $alreadyInPath) {
  $nextUserPath = (@($parts) + $InstallDir) -join ";"
  [Environment]::SetEnvironmentVariable("Path", $nextUserPath, "User")
  $env:Path = "$InstallDir;$env:Path"
  Write-Info "Added $InstallDir to user PATH."
}

Write-Info "Installed mgs.exe to $destPath (v$($manifest.version))."

if ($Hub -and -not $NoService) {
  Write-Info "Installing Mangosteen user-level Hub service on ${BindHost}:${Port} ..."
  & $destPath service install --host $BindHost --port $Port
  if ($LASTEXITCODE -ne 0) {
    throw "mgs service install failed with exit code $LASTEXITCODE"
  }
}
