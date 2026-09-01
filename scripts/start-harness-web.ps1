# Start the DeepSeek Harness web service as a detached, independently-alive
# process. Invoked by the DeepSeekHarness-Web scheduled task (see
# install-harness-web-schedule.ps1) so the node process escapes the caller's
# Job Object instead of being reaped when a transient shell exits.
param(
    [string]$RepoRoot = (Split-Path $PSScriptRoot -Parent),
    [string]$DshHome = "$env:USERPROFILE\.dsh",  # task passes a legacy path; fall back below
    [string]$LogName = 'dsh-master',
    [int]$Port = 3080
)

$ErrorActionPreference = 'Stop'
# Legacy task actions pass -DshHome pointing at a retired repo-local home.
if (-not (Test-Path (Join-Path $DshHome 'profiles'))) {
    $DshHome = "$env:USERPROFILE\.dsh"
}
$profileDir = Join-Path $DshHome 'profiles\web'

# Rotate logs so each launch keeps its own tail.
foreach ($ext in 'log', 'err.log') {
    $p = Join-Path $profileDir "$LogName.$ext"
    if (Test-Path $p) { Remove-Item $p -Force }
}

$node = (Get-Command node).Source
$bin = Join-Path $RepoRoot 'apps\cli\src\bin.ts'
$outLog = Join-Path $profileDir "$LogName.log"
$errLog = Join-Path $profileDir "$LogName.err.log"

# Quote every argument: the repo path contains a space, and Start-Process's
# -ArgumentList array form does not re-quote elements on its own.
$argLine = "--import tsx/esm `"$bin`" web --no-open --port $Port"

$proc = Start-Process -FilePath $node `
    -ArgumentList $argLine `
    -WorkingDirectory $RepoRoot `
    -WindowStyle Hidden `
    -RedirectStandardOutput $outLog `
    -RedirectStandardError $errLog `
    -PassThru

Start-Sleep -Seconds 2
if ($proc.HasExited) {
    Write-Error "dsh web exited immediately with code $($proc.ExitCode); see $errLog"
    exit 1
}
Write-Output "started pid=$($proc.Id)"
