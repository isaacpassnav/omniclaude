# Lanzador en segundo plano del bot (lo usa el arranque automatico). Reintenta si se cae
# (por ejemplo, sin red al encender). Codigo 0 = apagado normal, 2 = candado, 3 = ya hay otro:
# no reintenta. Codigo 10 = /reiniciar: vuelve a levantarlo enseguida.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# La tarea se dispara cada 5 minutos: si no hay nada que hacer, sale sin ensuciar el log.
if (Test-Path '.omniclaude\LOCKED') { exit 2 }
$running = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'src[\\/]main\.ts' }
if ($running) { exit 3 }

$logDir = Join-Path $root '.omniclaude\logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir 'bot.log'

function Limit-BotLog {
  if (-not (Test-Path $log) -or (Get-Item $log).Length -le 5MB) { return }
  foreach ($i in 2, 1) { if (Test-Path "$log.$i") { Move-Item "$log.$i" "$log.$($i + 1)" -Force } }
  Move-Item $log "$log.1" -Force
}

$wait = 15
while ($true) {
  Limit-BotLog
  $started = Get-Date
  Add-Content $log "$(Get-Date -Format s) arrancando" -Encoding UTF8
  # cmd redirige stderr sin que PowerShell 5.1 lo convierta en error.
  & cmd.exe /d /c "node --use-system-ca --env-file=.env --import tsx src/main.ts >> .omniclaude\logs\bot.log 2>&1"
  $code = $LASTEXITCODE
  Add-Content $log "$(Get-Date -Format s) termino con codigo $code" -Encoding UTF8
  if ($code -eq 10) { $wait = 15; Start-Sleep -Seconds 2; continue }
  if ($code -eq 0 -or $code -eq 2 -or $code -eq 3) { break }
  if (((Get-Date) - $started).TotalMinutes -gt 10) { $wait = 15 }
  Start-Sleep -Seconds $wait
  $wait = [Math]::Min($wait * 2, 300)
}
