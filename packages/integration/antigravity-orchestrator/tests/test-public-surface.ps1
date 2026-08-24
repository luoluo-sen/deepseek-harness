$ErrorActionPreference = 'Stop'
$package = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$repo = (Resolve-Path -LiteralPath (Join-Path $package '..\..\..')).Path
$node = 'C:\nvm4w\nodejs\node.exe'
Push-Location -LiteralPath $repo
try {
  & $node 'node_modules\vitest\vitest.mjs' run (Join-Path $package 'tests\public-dto.spec.ts') (Join-Path $package 'tests\runtime-composition.spec.ts') --testTimeout 10000 --hookTimeout 5000
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  & pwsh -NoProfile -File (Join-Path $package 'tests\validate-auth-boundary.ps1')
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  & $node 'node_modules\typescript\bin\tsc' -b (Join-Path $package 'tsconfig.json') --pretty false
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  & $node 'node_modules\vitest\vitest.mjs' run (Join-Path $package 'tests\http.spec.ts') (Join-Path $package 'tests\sqlite-profile.spec.ts') --testTimeout 20000 --hookTimeout 5000
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally { Pop-Location }
Write-Output 'public_dto_value_free=true'
Write-Output 'http_ui_boundary_status=PASS'
