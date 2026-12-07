# Disposable CI local desktop only: copy a directory with the same Explorer
# Ctrl+C action used by a person, leaving real CF_HDROP on the OS clipboard.
param([string]$SourceParent, [string]$FolderName)
$ErrorActionPreference = 'Stop'
$window = $null
try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CopySourceFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
  Start-Process explorer.exe -ArgumentList ('"{0}"' -f $SourceParent) | Out-Null
  $shell = New-Object -ComObject Shell.Application
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while ([DateTime]::UtcNow -lt $deadline -and -not $window) {
    foreach ($candidate in @($shell.Windows())) {
      try { if ($candidate.Document.Folder.Self.Path -eq $SourceParent) { $window = $candidate; break } } catch {}
    }
    if (-not $window) { Start-Sleep -Milliseconds 200 }
  }
  if (-not $window) { throw 'Local source Explorer did not open' }
  $item = $window.Document.Folder.ParseName($FolderName)
  if (-not $item) { throw 'Local source folder is not visible' }
  $window.Document.SelectItem($item, 29) # select, deselect others, ensure visible, focus
  $hwnd = [IntPtr]::new([long]$window.HWND)
  [void][CopySourceFocus]::SetForegroundWindow($hwnd)
  Start-Sleep -Milliseconds 500
  if ([CopySourceFocus]::GetForegroundWindow() -ne $hwnd) { throw 'Local source Explorer did not receive focus' }
  [System.Windows.Forms.SendKeys]::SendWait('^c')
  $expected = Join-Path $SourceParent $FolderName
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  $found = $false
  while ([DateTime]::UtcNow -lt $deadline -and -not $found) {
    try { $list = [System.Windows.Forms.Clipboard]::GetFileDropList(); $found = $list.Count -eq 1 -and $list[0] -eq $expected } catch {}
    if (-not $found) { Start-Sleep -Milliseconds 200 }
  }
  if (-not $found) { throw 'Local Explorer did not copy the expected folder to CF_HDROP' }
} finally { if ($window) { try { $window.Quit() } catch {} } }
