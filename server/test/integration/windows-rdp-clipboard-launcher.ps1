# Register an interactive-only task for the disposable RDP test user. It must
# run on that user's desktop, not in the CI runner's separate logon session.
param([string]$WorkDir, [string]$UserName, [string]$TaskName)
$ErrorActionPreference = 'Stop'
$worker = Join-Path $WorkDir 'worker.ps1'
$args = '-NoProfile -STA -ExecutionPolicy Bypass -File "{0}" "{1}"' -f $worker, $WorkDir
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $args
$principal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$UserName" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
