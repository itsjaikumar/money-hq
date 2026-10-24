# Loads money-hq secrets from .env.local into the current PowerShell session without printing them.
# Usage, from the project folder:   . .\scripts\load-env.ps1
$envFile = Join-Path $PSScriptRoot '..\.env.local'
if (-not (Test-Path $envFile)) { throw ".env.local not found next to the scripts folder" }
foreach ($line in Get-Content $envFile) {
    if ($line -match '^\s*#' -or $line -notmatch '=') { continue }
    $key, $value = $line -split '=', 2
    $key = $key.Trim()
    $value = $value.Trim().Trim('"', "'")
    if ($value) { Set-Item -Path "env:$key" -Value $value }
}
$env:Path = @(
    "$env:USERPROFILE\DevTools\supabase",
    "$env:USERPROFILE\DevTools\git\cmd",
    "$env:USERPROFILE\DevTools\gh\bin",
    $env:Path
) -join ';'
