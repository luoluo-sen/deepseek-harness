$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..\..')).Path
$package = Join-Path $repo 'packages\integration\antigravity-orchestrator'

$merge = git -C $repo merge-base --is-ancestor master HEAD
if ($LASTEXITCODE -ne 0) { throw 'feature branch does not descend from master' }
$trackedArchives = @(git -C $repo ls-files '*.zip' '*.tgz' 'dsh-session-*')
if ($trackedArchives.Count -ne 0) { throw "tracked release/session archives: $($trackedArchives -join ', ')" }

$legacyPaths = @(
  (Join-Path $repo 'dsh-antigravity-orchestrator-src'),
  (Join-Path $repo 'packages\integration\antigravity-orchestrator\lib\state.js'),
  (Join-Path $repo 'packages\integration\antigravity-orchestrator\index.js'),
  (Join-Path $repo 'packages\integration\antigravity-orchestrator\lib\quota.js'),
  (Join-Path $repo 'packages\integration\antigravity-orchestrator\lib\runner.js')
)
foreach ($path in $legacyPaths) { if (Test-Path -LiteralPath $path) { throw "obsolete implementation exists: $path" } }

$production = @(
  Get-ChildItem -LiteralPath (Join-Path $package 'src') -Recurse -File -Filter '*.ts'
  Get-Item -LiteralPath (Join-Path $package 'cordis.patch.yml'), (Join-Path $package 'package.json')
  Get-ChildItem -LiteralPath (Join-Path $package 'docs') -File
  Get-Item -LiteralPath (Join-Path $package 'README.md'), (Join-Path $package 'README.zh.md')
)
$forbidden = 'v1internal|defaultStateDir|DSH_HOME[/\\]antigravity-orchestrator|oauth_creds|credentials\\.json|homeDir|USERPROFILE\\s*=|XDG_CONFIG_HOME\\s*=|XDG_CACHE_HOME\\s*='
$matches = @($production | Select-String -Pattern $forbidden)
if ($matches.Count -ne 0) {
  $matches | ForEach-Object { Write-Error "$($_.Path):$($_.LineNumber):$($_.Line)" }
  throw 'forbidden production boundary found'
}

$sourceFiles = @(
  Get-ChildItem -LiteralPath (Join-Path $package 'src') -Recurse -File -Filter '*.ts'
  Get-ChildItem -LiteralPath (Join-Path $package 'tools') -File -Filter '*.py'
)
$secretPattern = '(?i)\b(?:ya29\.|1//|AIza)[A-Za-z0-9._~/-]{20,}|Bearer\s+[A-Za-z0-9._~+/-]{30,}={0,2}'
$secretMatches = @($sourceFiles | Select-String -Pattern $secretPattern)
if ($secretMatches.Count -ne 0) { throw 'literal credential-like secret found in new production/tool sources' }

$gitCheck = git -C $repo diff --check
if ($LASTEXITCODE -ne 0) { throw 'git diff --check failed' }
Write-Output 'merge_base_with_master=true'
Write-Output 'tracked_root_archives=0'
Write-Output 'legacy_plugin_state=0'
Write-Output 'private_v1internal_calls=0'
Write-Output 'new_source_secret_findings=0'
Write-Output 'repository_audit_status=PASS'
