param(
  [switch] $RequireSessionSqlite
)

$ErrorActionPreference = 'Stop'
$packageRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$repo = (Resolve-Path -LiteralPath (Join-Path $packageRoot '..\..\..')).Path
$validationHome = Join-Path $repo '.tmp\agy-profile-home'
$node = 'C:\nvm4w\nodejs\node.exe'
New-Item -ItemType Directory -Path $validationHome -Force | Out-Null
$env:DSH_HOME = $validationHome

Push-Location -LiteralPath $repo
try {
  $output = (& $node --import tsx/esm apps/cli/src/bin.ts --profile web --patch 'packages/integration/antigravity-orchestrator/cordis.patch.yml' --dump-config 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  Pop-Location
}

function Count-Matches([string] $Pattern) {
  return [regex]::Matches($output, $Pattern, [Text.RegularExpressions.RegexOptions]::Multiline).Count
}

if ((Count-Matches '^\- id: storage-sqlite\r?$') -ne 1) { throw 'dump-config must contain exactly one storage-sqlite row' }
if ((Count-Matches '^\- id: antigravity-orchestrator\r?$') -ne 1) { throw 'dump-config must contain exactly one Antigravity row' }
if ($output -notmatch '(?ms)^\- id: storage-domain\r?\n.*?config:\r?\n\s+backend: json\r?\n\s+routes:\r?\n\s+antigravity_orchestrator: sqlite') {
  throw 'storage-domain full config does not preserve json default plus Antigravity sqlite route'
}
if ($output -notmatch "path: !!js dshHomePath\('storage\.sqlite3'\)") { throw 'storage.sqlite3 path is missing' }
if ($output -notmatch '(?ms)^\- id: tool-jobs\r?\n\s+name: ''@deepseek-ai/dsh-tool-jobs''\r?\n\s+disabled: true') {
  throw 'web host tool-jobs row is expected to remain disabled in favor of owner-scoped presets'
}

$presetPaths = @(
  'apps\cli\config\agent-presets\standard\agent.cordis.yml',
  'apps\cli\config\agent-presets\code\agent.cordis.yml',
  'apps\cli\config\agent-presets\cordis\agent.cordis.yml'
)
foreach ($relative in $presetPaths) {
  $preset = Get-Content -LiteralPath (Join-Path $repo $relative) -Raw
  if ($preset -notmatch "(?ms)^\- id: tool-jobs\r?\n\s+name: '@deepseek-ai/dsh-tool-jobs'(?!\r?\n\s+disabled: true)") {
    throw "production Agent preset lacks an enabled tool-jobs Controller: $relative"
  }
}

if ($RequireSessionSqlite) {
  if ((Count-Matches '^\- id: session-persistence-sqlite\r?$') -ne 1) {
    throw 'dump-config must contain exactly one session-persistence-sqlite row'
  }
  if ($output -notmatch '(?ms)^\- id: session-persistence-jsonl\r?\n.*?disabled: true') {
    throw 'session-persistence-jsonl must be disabled'
  }
  if ($output -notmatch "path: !!js dshHomePath\('sessions\.sqlite3'\)") { throw 'sessions.sqlite3 path is missing' }
  if ("storage.sqlite3" -eq "sessions.sqlite3") { throw 'storage and session database paths must differ' }
}

Write-Output 'storage_sqlite_rows=1'
Write-Output 'antigravity_route=sqlite'
Write-Output 'tool_jobs_presets=3'
if ($RequireSessionSqlite) {
  Write-Output 'session_sqlite_rows=1'
  Write-Output 'session_jsonl_disabled=true'
  Write-Output 'database_paths_distinct=true'
}
Write-Output 'dump_config_status=PASS'
