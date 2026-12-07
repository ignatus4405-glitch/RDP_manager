# Runs on the disposable CI runner's local console desktop, not the RDP desktop.
# Paste the application's OLE clipboard offer using the normal Explorer Ctrl+V.
param([string]$WorkDir, [long]$ExpectedSize, [switch]$FolderMode, [switch]$ProbeProgress)
$ErrorActionPreference = 'Stop'
$window = $null
try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LocalExplorerFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
  $destination = Join-Path $WorkDir 'local-paste'
  [IO.Directory]::CreateDirectory($destination) | Out-Null
  Start-Process explorer.exe -ArgumentList ('"{0}"' -f $destination) | Out-Null
  $shell = New-Object -ComObject Shell.Application
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while ([DateTime]::UtcNow -lt $deadline -and -not $window) {
    foreach ($candidate in @($shell.Windows())) {
      try { if ($candidate.Document.Folder.Self.Path -eq $destination) { $window = $candidate; break } } catch {}
    }
    if (-not $window) { Start-Sleep -Milliseconds 200 }
  }
  if (-not $window) { throw 'Local Explorer did not open destination folder' }
  $hwnd = [IntPtr]::new([long]$window.HWND)
  [void][LocalExplorerFocus]::SetForegroundWindow($hwnd)
  Start-Sleep -Milliseconds 500
  if ([LocalExplorerFocus]::GetForegroundWindow() -ne $hwnd) { throw 'Local Explorer did not receive focus' }
  if ($ProbeProgress) { Set-Content -LiteralPath (Join-Path $WorkDir 'progress-paste-start') -Value 'start' }
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  $target = if ($FolderMode) { Join-Path $destination 'remote-folder\sub\nested.bin' } else { Join-Path $destination 'remote.bin' }
  $deadline = [DateTime]::UtcNow.AddSeconds(90)
  $done = $false
  while ([DateTime]::UtcNow -lt $deadline -and -not $done) {
    try {
      $file = [IO.File]::Open($target, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
      try { $done = ($file.Length -eq $ExpectedSize) -and (-not $FolderMode -or (Test-Path -LiteralPath (Join-Path $destination 'remote-folder\empty') -PathType Container)) } finally { $file.Dispose() }
    } catch {}
    if (-not $done) { Start-Sleep -Milliseconds 200 }
  }
  if (-not $done) { throw 'Local Explorer did not finish pasting the remote file' }
  if ($ProbeProgress) { Set-Content -LiteralPath (Join-Path $WorkDir 'progress-paste-finished') -Value 'finished' }
} finally {
  if ($window) { try { $window.Quit() } catch {} }
}
