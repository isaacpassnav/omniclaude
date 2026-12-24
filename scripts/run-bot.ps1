# Lanzador en segundo plano del bot (lo usa el arranque automatico). Reintenta si se cae
# (por ejemplo, sin red al encender). Codigo 0 = apagado normal, 2 = candado: no reintenta.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$logDir = Join-Path $root '.omniclaude\logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir 'bot.log'
if ((Test-Path $log) -and (Get-Item $log).Length -gt 5MB) { Move-Item $log "$log.1" -Force }

$wait = 15
while ($true) {
  $started = Get-Date
  Add-Content $log "$(Get-Date -Format s) arrancando" -Encoding UTF8
  # cmd redirige stderr sin que PowerShell 5.1 lo convierta en error.
  & cmd.exe /d /c "node --use-system-ca --env-file=.env --import tsx src/main.ts >> .omniclaude\logs\bot.log 2>&1"
  $code = $LASTEXITCODE
  Add-Content $log "$(Get-Date -Format s) termino con codigo $code" -Encoding UTF8
  if ($code -eq 0 -or $code -eq 2 -or $code -eq 3) { break }
  if (((Get-Date) - $started).TotalMinutes -gt 10) { $wait = 15 }
  Start-Sleep -Seconds $wait
  $wait = [Math]::Min($wait * 2, 300)
}
