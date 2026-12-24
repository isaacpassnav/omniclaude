# Mantiene la laptop despierta mientras viva el proceso padre y haya corriente.
# No cambia el plan de energia: Windows lo revierte solo cuando este proceso termina.
param([Parameter(Mandatory = $true)][int]$ParentId)

Add-Type -Namespace Omni -Name Power -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)]
public static extern uint SetThreadExecutionState(uint esFlags);
'@
Add-Type -AssemblyName System.Windows.Forms

$continuous = [uint32]2147483648   # ES_CONTINUOUS
$system = [uint32]1                # ES_SYSTEM_REQUIRED (la pantalla si se puede apagar)
$last = ''
while (Get-Process -Id $ParentId -ErrorAction SilentlyContinue) {
  $onAc = [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus -eq 'Online'
  $flags = if ($onAc) { $continuous -bor $system } else { $continuous }
  $ok = [Omni.Power]::SetThreadExecutionState($flags) -ne 0
  $state = if (-not $ok) { 'error' } elseif ($onAc) { 'awake' } else { 'battery' }
  if ($state -ne $last) { [Console]::Out.WriteLine($state); $last = $state }
  Start-Sleep -Seconds 15
}
