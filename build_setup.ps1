<#
.SYNOPSIS
    Builds the Windows x64 installer (NSIS setup) of Nimbalyst.

.DESCRIPTION
    Follows the Windows job of .github/workflows/electron-build.yml: install the
    dependencies, build the workspace packages, then run build:win. Nothing is
    published. The setup is written to packages\electron\release.

    The setup is unsigned unless DIGICERT_KEYPAIR_ALIAS is set (see
    packages\electron\build\sign-windows.js).

.PARAMETER SkipInstall
    Do not run pnpm install. Use it when node_modules is already up to date.

.PARAMETER OpenFolder
    Open the output folder in Explorer when the build succeeds.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\build_setup.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\build_setup.ps1 -SkipInstall -OpenFolder
#>
[CmdletBinding()]
param(
    [switch]$SkipInstall,
    [switch]$OpenFolder
)

$ErrorActionPreference = 'Stop'

$electronDir = Join-Path $PSScriptRoot 'packages\electron'
$releaseDir = Join-Path $electronDir 'release'
$setupPath = Join-Path $releaseDir 'Nimbalyst-Windows-x64.exe'

function Invoke-Step {
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string[]]$PnpmArgs
    )

    Write-Host ''
    Write-Host "==> $Name" -ForegroundColor Cyan
    # Out-Host keeps pnpm's output out of the pipeline.
    & pnpm @PnpmArgs | Out-Host
    if ($LASTEXITCODE -ne 0) {
        throw "$Name failed (exit code $LASTEXITCODE): pnpm $($PnpmArgs -join ' ')"
    }
}

foreach ($tool in 'node', 'pnpm') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        throw "$tool was not found in PATH. See the engines field of package.json for the required version."
    }
}

$nodeVersion = (& node --version).TrimStart('v')
$requiredNode = [int](Get-Content (Join-Path $PSScriptRoot '.nvmrc') -Raw).Trim()
if ([int]$nodeVersion.Split('.')[0] -lt $requiredNode) {
    throw "Node.js $requiredNode or later is required (found $nodeVersion)."
}

# Restored at the end so that running the script from an open shell leaves no trace.
$envNames = 'NODE_OPTIONS', 'BUILD_ARCH', 'CSC_IDENTITY_AUTO_DISCOVERY', 'CSC_NAME', 'CSC_LINK', 'CSC_KEY_PASSWORD'
$savedEnv = @{}
foreach ($name in $envNames) {
    $savedEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}

$startTime = Get-Date
Push-Location $PSScriptRoot
try {
    if (-not $SkipInstall) {
        Invoke-Step 'Install dependencies' @('install', '--frozen-lockfile')
    }

    $env:NODE_OPTIONS = '--max-old-space-size=8192'
    $env:BUILD_ARCH = 'x64'
    # These belong to macOS signing and must not reach a Windows build.
    $env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
    Remove-Item Env:CSC_NAME, Env:CSC_LINK, Env:CSC_KEY_PASSWORD -ErrorAction SilentlyContinue

    Invoke-Step 'Build tracker packages' @('run', 'build:tracker-packages')
    Invoke-Step 'Build extension SDK' @('--dir', 'packages/extension-sdk', 'run', 'build')
    Invoke-Step 'Build runtime' @('--dir', 'packages/runtime', 'run', 'build')
    Invoke-Step 'Build app and setup' @('--dir', 'packages/electron', 'run', 'build:win', '--publish', 'never')

    # A setup left by an earlier build must not pass for this one.
    $setup = Get-Item $setupPath -ErrorAction SilentlyContinue
    if (-not $setup -or $setup.LastWriteTime -lt $startTime) {
        throw "The build finished but did not produce $setupPath."
    }
} finally {
    Pop-Location
    foreach ($name in $envNames) {
        [Environment]::SetEnvironmentVariable($name, $savedEnv[$name], 'Process')
    }
}

$signature = (Get-AuthenticodeSignature $setup.FullName).Status
$elapsed = (Get-Date) - $startTime

Write-Host ''
Write-Host 'Setup ready' -ForegroundColor Green
Write-Host "  File:      $($setup.FullName)"
Write-Host ('  Size:      {0:N0} MB' -f ($setup.Length / 1MB))
Write-Host "  SHA256:    $((Get-FileHash $setup.FullName -Algorithm SHA256).Hash)"
Write-Host "  Signature: $signature"
Write-Host ('  Duration:  {0:hh\:mm\:ss}' -f $elapsed)

if ($OpenFolder) {
    Start-Process explorer.exe $releaseDir
}
