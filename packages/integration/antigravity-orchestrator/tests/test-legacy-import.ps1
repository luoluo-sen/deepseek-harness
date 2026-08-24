$ErrorActionPreference = 'Stop'
$package = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
& 'D:\Python\python.exe' (Join-Path $package 'tools\tests\test_legacy_transform.py') -v
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$node = 'C:\nvm4w\nodejs\node.exe'
$repo = (Resolve-Path -LiteralPath (Join-Path $package '..\..\..')).Path
Push-Location -LiteralPath $repo
try {
  & $node 'node_modules\vitest\vitest.mjs' run (Join-Path $package 'tests\legacy-import.spec.ts') --testTimeout 10000 --hookTimeout 5000
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally { Pop-Location }
Write-Output 'legacy_source_read_only=true'
Write-Output 'legacy_second_import_mutations=0'
Write-Output 'legacy_import_status=PASS'
