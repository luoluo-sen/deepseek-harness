$ErrorActionPreference = 'Stop'

$packageRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$packageJson = Get-Content -LiteralPath (Join-Path $packageRoot 'package.json') -Raw | ConvertFrom-Json

if ($packageJson.main -ne 'lib/index.js') { throw "Unexpected package main: $($packageJson.main)" }
if ($packageJson.types -ne 'lib/types/index.d.ts') { throw "Unexpected package types: $($packageJson.types)" }

$forbiddenFiles = @(
  (Join-Path $packageRoot 'index.js'),
  (Join-Path $packageRoot 'index.d.ts'),
  (Join-Path $packageRoot 'lib\state.js')
)
foreach ($path in $forbiddenFiles) {
  if (Test-Path -LiteralPath $path) { throw "Obsolete state implementation still exists: $path" }
}

$productionFiles = @(Get-ChildItem -LiteralPath (Join-Path $packageRoot 'src') -Recurse -File -Include '*.ts', '*.js')
$legacyUtils = Join-Path $packageRoot 'lib\utils.js'
if (Test-Path -LiteralPath $legacyUtils) { $productionFiles += Get-Item -LiteralPath $legacyUtils }
$pattern = 'defaultStateDir|state\.json|DSH_HOME[/\\]antigravity-orchestrator|PluginState'
$findings = @($productionFiles | Select-String -Pattern $pattern)
if ($findings.Count -ne 0) {
  $findings | ForEach-Object { Write-Error "$($_.Path):$($_.LineNumber):$($_.Line)" }
  throw 'Direct plugin-state persistence references remain'
}

Write-Output 'obsolete_state_files=0'
Write-Output 'direct_state_references=0'
Write-Output 'single_root_state_status=PASS'
