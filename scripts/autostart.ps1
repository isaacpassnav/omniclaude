# Instala, quita o muestra el arranque automatico del bot al iniciar sesion en Windows.
# Uso: autostart.ps1 install | remove | start | stop | status
param([ValidateSet('install', 'remove', 'start', 'stop', 'status')][string]$Action = 'status')

$name = 'omniclaude-bot'
$run = Join-Path $PSScriptRoot 'run-bot.ps1'
$task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue

switch ($Action) {
  'install' {
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $arg = "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$run`""
    $a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $arg -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
    $t = New-ScheduledTaskTrigger -AtLogOn -User $me
    $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    $p = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
    try {
      Register-ScheduledTask -TaskName $name -Action $a -Trigger $t -Settings $s -Principal $p -Force -ErrorAction Stop | Out-Null
      Write-Output "Listo: '$name' arrancara al iniciar sesion."
    } catch { Write-Output "ERROR: $($_.Exception.Message)"; exit 1 }
  }
  'remove' {
    if ($task) { Unregister-ScheduledTask -TaskName $name -Confirm:$false; Write-Output 'Arranque automatico quitado.' }
    else { Write-Output 'No estaba instalado.' }
  }
  'start' { Start-ScheduledTask -TaskName $name; Write-Output 'Bot arrancando (log en .omniclaude/logs/bot.log).' }
  'stop' {
    # Primero el lanzador, para que no lo vuelva a levantar.
    Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*run-bot.ps1*' } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'src[\\/]main\.ts' } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Write-Output 'Bot detenido.'
  }
  'status' {
    if ($task) { Write-Output "Instalado. Estado: $($task.State)" } else { Write-Output 'No instalado.' }
  }
}
