# Controla el bot desde cualquier carpeta (comando "omni") y su arranque automatico.
# Uso: omni start | stop | restart | status | log | unlock | totp | init | brief [carpeta] | install | remove
param(
  [ValidateSet('install', 'remove', 'start', 'stop', 'restart', 'status', 'log', 'unlock', 'totp', 'init', 'brief')][string]$Action = 'status',
  [string]$Folder = ''
)

$name = 'omniclaude-bot'
$root = Split-Path -Parent $PSScriptRoot
$run = Join-Path $PSScriptRoot 'run-bot.ps1'
$state = Join-Path $root '.omniclaude'
$bin = Join-Path $env:USERPROFILE 'bin'
$task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue

function Get-BotProcess {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'src[\\/]main\.ts' }
}

# Segundos desde el ultimo contacto del bot con Telegram, o $null si no se sabe.
function Get-TelegramAge {
  $f = Join-Path $state 'heartbeat.json'
  if (-not (Test-Path $f)) { return $null }
  try {
    $h = Get-Content $f -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not $h.telegramAt) { return $null }
    if (-not (Get-BotProcess | Where-Object { $_.ProcessId -eq $h.pid })) { return $null }
    return [int]([DateTimeOffset]::UtcNow - [DateTimeOffset]::Parse($h.telegramAt)).TotalSeconds
  } catch { return $null }
}

function Start-Bot {
  if (Test-Path (Join-Path $state 'LOCKED')) { Write-Output 'El bot esta bloqueado (panico o abuso). Revisa el log y usa: omni unlock'; exit 2 }
  if (-not $task) { Write-Output 'Falta instalar el arranque automatico. Usa: omni install'; exit 1 }
  Enable-ScheduledTask -TaskName $name | Out-Null
  if (Get-BotProcess) { Write-Output 'El bot ya estaba corriendo.'; return }
  Start-ScheduledTask -TaskName $name
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 1
    if ($null -ne (Get-TelegramAge)) { Write-Output 'Bot encendido y conectado a Telegram.'; return }
  }
  Write-Output 'Aun no se conecta a Telegram (sigue reintentando solo). Ultimas lineas del log:'
  Get-Content (Join-Path $state 'logs\bot.log') -Tail 5 -Encoding UTF8 -ErrorAction SilentlyContinue
}

function Stop-Bot {
  # Deshabilitada para que no reviva sola; primero el lanzador, luego el bot.
  if ($task) {
    Disable-ScheduledTask -TaskName $name | Out-Null
    Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  }
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*run-bot.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  # Espera a que muera de verdad: si no, un "start" inmediato lo veria vivo y no lo levantaria.
  for ($i = 0; $i -lt 20; $i++) {
    $alive = Get-BotProcess
    if (-not $alive) { return }
    $alive | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 500
  }
  Write-Output 'ERROR: el proceso del bot no termino. Cierralo desde el Administrador de tareas (node.exe).'
  exit 1
}

switch ($Action) {
  'install' {
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $arg = "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$run`""
    $a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $arg -WorkingDirectory $root
    # Al iniciar sesion, al desbloquear la pantalla y cada 5 minutos por si se cayo.
    $logon = New-ScheduledTaskTrigger -AtLogOn -User $me
    $cls = Get-CimClass -Namespace 'ROOT\Microsoft\Windows\TaskScheduler' -ClassName 'MSFT_TaskSessionStateChangeTrigger'
    $unlock = New-CimInstance -CimClass $cls -ClientOnly -Property @{ StateChange = [uint32]8; UserId = $me; Enabled = $true }
    $every = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
    $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    $p = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
    try {
      Register-ScheduledTask -TaskName $name -Action $a -Trigger @($logon, $unlock, $every) -Settings $s -Principal $p -Force -ErrorAction Stop | Out-Null
      Write-Output 'Listo: el bot arranca al iniciar sesion o desbloquear, y revive solo en 5 minutos si se cae.'
    } catch { Write-Output "ERROR: $($_.Exception.Message)"; exit 1 }
    # Comando "omni" para cmd, PowerShell y Git Bash.
    New-Item -ItemType Directory -Force $bin | Out-Null
    $self = Join-Path $PSScriptRoot 'autostart.ps1'
    $ascii = New-Object System.Text.ASCIIEncoding
    [IO.File]::WriteAllText((Join-Path $bin 'omni.cmd'), "@echo off`r`npowershell -NoProfile -ExecutionPolicy Bypass -File `"$self`" %*`r`n", $ascii)
    [IO.File]::WriteAllText((Join-Path $bin 'omni'), "#!/bin/sh`nexec powershell -NoProfile -ExecutionPolicy Bypass -File '$self' `"`$@`"`n", $ascii)
    if (($env:Path -split ';') -contains $bin) { Write-Output 'Comando "omni" disponible desde cualquier carpeta.' }
    else { Write-Output "Agrega $bin a tu PATH para usar el comando omni." }
  }
  'remove' {
    if ($task) { Unregister-ScheduledTask -TaskName $name -Confirm:$false; Write-Output 'Arranque automatico quitado.' }
    else { Write-Output 'No estaba instalado.' }
    Remove-Item (Join-Path $bin 'omni.cmd'), (Join-Path $bin 'omni') -Force -ErrorAction SilentlyContinue
  }
  'start' { Start-Bot }
  'stop' { Stop-Bot; Write-Output 'Bot detenido. NO vuelve a encenderse solo hasta que uses: omni start' }
  'restart' { Stop-Bot; Start-Sleep -Seconds 1; Start-Bot }
  'status' {
    if (Test-Path (Join-Path $state 'LOCKED')) { Write-Output 'BLOQUEADO (panico o abuso). Para quitarlo: omni unlock' }
    $age = Get-TelegramAge
    if (-not (Get-BotProcess)) { Write-Output 'Bot: APAGADO. Para encenderlo: omni start' }
    elseif ($null -eq $age) { Write-Output 'Bot: arrancando o sin conexion a Telegram. Mira: omni log' }
    else { Write-Output "Bot: encendido. Ultimo contacto con Telegram hace $age s." }
    if (-not $task) { Write-Output 'Arranque automatico: no instalado (omni install).' }
    elseif ($task.State -eq 'Disabled') { Write-Output 'Arranque automatico: en pausa por "omni stop" (omni start lo reactiva).' }
    else { Write-Output 'Arranque automatico: activo.' }
  }
  'log' { Get-Content (Join-Path $state 'logs\bot.log') -Tail 30 -Encoding UTF8 }
  'unlock' { Set-Location $root; node --import tsx src/cli/unlock.ts }
  'totp' { Set-Location $root; node --import tsx src/cli/totp.ts }
  'init' { Set-Location $root; node --env-file-if-exists=.env --import tsx src/cli/init.ts }
  'brief' {
    # La carpeta es relativa a donde estas parado, no a la del bot.
    if ($Folder) { $Folder = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Folder) }
    Set-Location $root
    if ($Folder) { node --import tsx src/cli/brief.ts $Folder } else { node --import tsx src/cli/brief.ts }
  }
}
