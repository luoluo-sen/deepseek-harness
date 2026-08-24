$ErrorActionPreference = 'Stop'
$package = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$repo = (Resolve-Path -LiteralPath (Join-Path $package '..\..\..')).Path
$node = 'C:\nvm4w\nodejs\node.exe'
Push-Location -LiteralPath $repo
try {
  & $node 'node_modules\vitest\vitest.mjs' run (Join-Path $package 'tests\export.spec.ts') --testTimeout 10000 --hookTimeout 5000
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally { Pop-Location }
Write-Output 'export_temp_cleanup=true'
Write-Output 'export_no_persisted_path=true'
Write-Output 'export_status=PASS'
