# Disposable Windows CI: this task runs in the RDP user's interactive session.
param([Parameter(Mandatory=$true)][string]$WorkDir)
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Windows.Forms
  $sessionId = (Get-Process -Id $PID).SessionId
  if ($sessionId -eq 0) { throw 'Worker is not running in an interactive session' }
  $clips = @(Get-Process rdpclip -ErrorAction SilentlyContinue | ForEach-Object { $_.SessionId })
  if ($sessionId -notin $clips) { Start-Process 'rdpclip.exe' | Out-Null; Start-Sleep -Seconds 2 }
  [IO.File]::WriteAllText((Join-Path $WorkDir 'ready'), "$sessionId")
  foreach ($phase in @('before', 'after')) {
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    $expected = 'rdp-lock-ci-' + $phase
    $received = $false
    while ([DateTime]::UtcNow -lt $deadline -and -not $received) {
      try { $received = [System.Windows.Forms.Clipboard]::GetText() -ceq $expected } catch {}
      if (-not $received) { Start-Sleep -Milliseconds 200 }
    }
    if (-not $received) { throw "Timed out waiting for $phase clipboard text" }
    [IO.File]::WriteAllText((Join-Path $WorkDir ($phase + '-received')), "$sessionId")
  }
} catch {
  [IO.File]::WriteAllText((Join-Path $WorkDir 'error.txt'), $_.ToString())
  exit 1
}
