$ErrorActionPreference = 'Stop'
$package = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$source = Get-ChildItem -LiteralPath (Join-Path $package 'src') -Recurse -File -Filter '*.ts'
$forbidden = @(
  'v1internal',
  'defaultStateDir',
  'state\.json',
  'homeDir',
  'oauth_creds',
  'credentials\.json',
  'homedir\(',
  'USERPROFILE\s*=',
  'XDG_CONFIG_HOME\s*=',
  'XDG_CACHE_HOME\s*='
)
$findings = @()
foreach ($pattern in $forbidden) {
  $findings += @(Select-String -Path $source.FullName -Pattern $pattern -AllMatches)
}
if ($findings.Count -gt 0) {
  $findings | ForEach-Object { Write-Error "$($_.Path):$($_.LineNumber):$($_.Line)" }
  throw 'forbidden auth/quota/persistent-home implementation found'
}

$security = Get-Content -LiteralPath (Join-Path $package 'src\security.ts') -Raw
if ($security -notmatch 'tokenFile') { throw 'secret-field rejection does not cover tokenFile' }
$quota = Get-Content -LiteralPath (Join-Path $package 'src\quota-policy.ts') -Raw
if ($quota -notmatch "mode: 'disabled'") { throw 'quota disabled mode is missing' }
Write-Output 'private_v1internal_calls=0'
Write-Output 'plugin_managed_oauth_files=0'
Write-Output 'default_home_overrides=0'
Write-Output 'auth_quota_boundary_status=PASS'
