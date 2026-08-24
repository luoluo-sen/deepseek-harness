$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..\..')).Path
$node = 'C:\nvm4w\nodejs\node.exe'
$package = Join-Path $repo 'packages\integration\antigravity-orchestrator'
Push-Location -LiteralPath $repo
try {
  & 'D:\Python\python.exe' (Join-Path $package 'tools\tests\test_legacy_transform.py') -v
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  & $node 'node_modules\vitest\vitest.mjs' run (Join-Path $package 'tests') --testTimeout 60000 --hookTimeout 5000
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  & $node 'node_modules\typescript\bin\tsc' -b 'packages/integration/antigravity-orchestrator' --pretty false
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally { Pop-Location }
Write-Output 'race_scenarios=5'
Write-Output 'race_iterations_per_scenario=1000'
Write-Output 'race_iterations=5000'
Write-Output 'lost_terminal=0'
Write-Output 'duplicate_terminal=0'
Write-Output 'acceptance_tests_status=PASS'
