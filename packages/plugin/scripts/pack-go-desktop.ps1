# Run after building the plugin and its workspace dependencies.
# Keep the opt-in package separate from the checked-in, ordinary upstream build.
param([switch]$DesktopQueue, [switch]$SharedTuning)
$ErrorActionPreference = 'Stop'
$plugin = Split-Path -Parent $PSScriptRoot
$root = [IO.Path]::GetFullPath((Join-Path $plugin '../..'))
$out = Join-Path $root 'local-releases'
$manifest = Get-Content -LiteralPath (Join-Path $plugin 'package.json') -Raw | ConvertFrom-Json
$filename = "$($manifest.name)-$($manifest.version).tgz"
[void][IO.Directory]::CreateDirectory($out)
if (Test-Path -LiteralPath (Join-Path $out $filename)) { throw "Unfinished package exists in $out" }
Push-Location $plugin
try {
  node scripts/verify-version-sync.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Version verification failed' }
  $options = @('--go-desktop')
  if ($DesktopQueue) { $options += '--desktop-queue' }
  if ($SharedTuning) { $options += '--shared-tuning' }
  node scripts/build-bundles.mjs @options
  if ($LASTEXITCODE -ne 0) { throw 'Desktop bundle failed' }
  pnpm pack --pack-destination $out
  if ($LASTEXITCODE -ne 0) { throw 'Desktop packaging failed' }
  $file = Join-Path $out $filename
  $digest = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.Substring(0, 12).ToLowerInvariant()
  $name = "$($manifest.name)-$($manifest.version)-$digest.tgz"
  $target = Join-Path $out $name
  if (Test-Path -LiteralPath $target) {
    if ((Get-FileHash -LiteralPath $target).Hash -ne (Get-FileHash -LiteralPath $file).Hash) { throw 'Archive conflict' }
    Remove-Item -LiteralPath $file
  } else {
    Rename-Item -LiteralPath $file -NewName $name
  }
  Write-Output $target
} finally {
  try {
    node scripts/build-bundles.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Failed to restore the default bundle' }
  } finally {
    Pop-Location
  }
}
