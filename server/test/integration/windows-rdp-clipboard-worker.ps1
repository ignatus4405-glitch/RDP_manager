# Executed inside the disposable CI RDP user's desktop, never on production hosts.
param([Parameter(Mandatory=$true)][string]$WorkDir)
$ErrorActionPreference = 'Stop'
$explorerWindow = $null
try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -Path (Join-Path $WorkDir 'reader.cs')
  $sessionId = (Get-Process -Id $PID).SessionId
  $clips = @(Get-Process rdpclip -ErrorAction SilentlyContinue | ForEach-Object { $_.SessionId })
  if ($sessionId -notin $clips) { Start-Process 'rdpclip.exe' | Out-Null; Start-Sleep -Seconds 2 }
  $clips = @(Get-Process rdpclip -ErrorAction SilentlyContinue | ForEach-Object { $_.SessionId })
  $sessions = (& query.exe session | Out-String).Trim()
  [System.Windows.Forms.Clipboard]::SetText('rdp-ci-remote-text')
  Set-Content -LiteralPath (Join-Path $WorkDir 'ready') -Value "session=$sessionId; rdpclip=$($clips -join ','); sessions=$sessions"
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while ([DateTime]::UtcNow -lt $deadline) {
    try { if ([System.Windows.Forms.Clipboard]::GetText() -eq 'rdp-ci-local-text') { break } } catch {}
    Start-Sleep -Milliseconds 200
  }
  if ([System.Windows.Forms.Clipboard]::GetText() -ne 'rdp-ci-local-text') { throw "Timed out waiting for local clipboard text; session=$sessionId; rdpclip=$($clips -join ','); sessions=$sessions" }
  Set-Content -LiteralPath (Join-Path $WorkDir 'text-received') -Value 'ok'
  [System.Windows.Forms.Clipboard]::SetText('rdp-ci-remote-text')
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while ([DateTime]::UtcNow -lt $deadline -and -not (Test-Path -LiteralPath (Join-Path $WorkDir 'remote-text-received'))) { Start-Sleep -Milliseconds 200 }
  if (-not (Test-Path -LiteralPath (Join-Path $WorkDir 'remote-text-received'))) { throw 'Timed out waiting for remote text receipt' }
  $deadline = [DateTime]::UtcNow.AddSeconds(120)
  $copied = $false
  $diagnostic = 'not checked'
  while ([DateTime]::UtcNow -lt $deadline -and -not $copied) {
    try {
      $files = [System.Windows.Forms.Clipboard]::GetFileDropList()
      $formats = [System.Windows.Forms.Clipboard]::GetDataObject().GetFormats() -join ','
      $diagnostic = "session=$sessionId; rdpclip=$($clips -join ','); formats=$formats; fileCount=$($files.Count)"
      if ($formats -match 'FileGroupDescriptorW') {
        if (Test-Path -LiteralPath (Join-Path $WorkDir 'explorer-mode')) {
          Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RdpTestForeground {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
          $pasteDir = Join-Path $WorkDir 'paste'
          [IO.Directory]::CreateDirectory($pasteDir) | Out-Null
          Start-Process explorer.exe -ArgumentList ('"{0}"' -f $pasteDir) | Out-Null
          $shell = New-Object -ComObject Shell.Application
          $windowDeadline = [DateTime]::UtcNow.AddSeconds(30)
          while ([DateTime]::UtcNow -lt $windowDeadline -and -not $explorerWindow) {
            foreach ($window in @($shell.Windows())) {
              try { if ($window.Document.Folder.Self.Path -eq $pasteDir) { $explorerWindow = $window; break } } catch {}
            }
            if (-not $explorerWindow) { Start-Sleep -Milliseconds 200 }
          }
          if (-not $explorerWindow) { throw 'Explorer did not open the destination folder' }
          $hwnd = [IntPtr]::new([long]$explorerWindow.HWND)
          [void][RdpTestForeground]::SetForegroundWindow($hwnd)
          Start-Sleep -Milliseconds 500
          if ([RdpTestForeground]::GetForegroundWindow() -ne $hwnd) { throw 'Explorer did not receive foreground focus' }
          Set-Content -LiteralPath (Join-Path $WorkDir 'explorer-ready') -Value 'ready'
          $folderMode = Test-Path -LiteralPath (Join-Path $WorkDir 'folder-mode')
          $target = if ($folderMode) { Join-Path $pasteDir 'local-folder\sub\nested.bin' } else { Join-Path $pasteDir 'offer.bin' }
          $sizeMiB = [int](Get-Content -LiteralPath (Join-Path $WorkDir 'size.txt') -Raw)
          $expectedSize = $sizeMiB * 1024 * 1024 + 19
          $pasteDeadline = [DateTime]::UtcNow.AddSeconds(90)
          while ([DateTime]::UtcNow -lt $pasteDeadline -and -not $copied) {
            try {
              $source = [IO.File]::Open($target, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
              try {
                if ($source.Length -eq $expectedSize -and (-not $folderMode -or (Test-Path -LiteralPath (Join-Path $pasteDir 'local-folder\empty') -PathType Container))) {
                  $dest = [IO.File]::Open((Join-Path $WorkDir 'received.bin'), [IO.FileMode]::Create)
                  try { $source.CopyTo($dest) } finally { $dest.Dispose() }
                  $copied = $true
                }
              } finally { $source.Dispose() }
            } catch {}
            if (-not $copied) { Start-Sleep -Milliseconds 200 }
          }
          if (-not $copied) { throw 'Explorer did not complete the clipboard paste' }
          if ($folderMode -and -not (Test-Path -LiteralPath (Join-Path $pasteDir 'local-folder\empty') -PathType Container)) { throw 'Remote paste omitted empty directory' }
        } else {
          [RdpClipboardTestReader]::CopyFirstFile((Join-Path $WorkDir 'received.bin'))
          $copied = $true
        }
      }
    } catch {
      $diagnostic = $_.Exception.Message
      if (Test-Path -LiteralPath (Join-Path $WorkDir 'explorer-mode')) { throw }
      Start-Sleep -Milliseconds 200
    }
    if (-not $copied) { Start-Sleep -Milliseconds 200 }
  }
  if (-not $copied) { throw "Timed out waiting for or copying redirected clipboard file: $diagnostic" }
  # The client must retire its synthetic local offer before we change the
  # remote clipboard. Otherwise a late force-update can reoffer the local
  # fixture over the new remote offer, making this test race itself.
  Set-Content -LiteralPath (Join-Path $WorkDir 'paste-complete') -Value 'done'
  $deadline = [DateTime]::UtcNow.AddSeconds(45)
  while ([DateTime]::UtcNow -lt $deadline -and -not (Test-Path -LiteralPath (Join-Path $WorkDir 'remote-offer-allowed'))) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path -LiteralPath (Join-Path $WorkDir 'remote-offer-allowed'))) { throw 'Timed out waiting for client to retire its local offer' }
  $folderMode = Test-Path -LiteralPath (Join-Path $WorkDir 'folder-mode')
  $remoteRoot = Join-Path $WorkDir 'remote-folder'
  if ($folderMode) {
    [IO.Directory]::CreateDirectory((Join-Path $remoteRoot 'sub')) | Out-Null
    [IO.Directory]::CreateDirectory((Join-Path $remoteRoot 'empty')) | Out-Null
    $remoteFile = Join-Path $remoteRoot 'sub\nested.bin'
  } else { $remoteFile = Join-Path $WorkDir 'remote.bin' }
  $sizeMiB = [int](Get-Content -LiteralPath (Join-Path $WorkDir 'size.txt') -Raw)
  if ($sizeMiB -notin @(2, 16)) { throw 'Unsupported test file size' }
  $bytes = New-Object byte[] ($sizeMiB * 1024 * 1024 + 37)
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  [IO.File]::WriteAllBytes($remoteFile, $bytes)
  $list = New-Object System.Collections.Specialized.StringCollection
  if ($folderMode) { [void]$list.Add($remoteRoot) } else { [void]$list.Add($remoteFile) }
  [System.Windows.Forms.Clipboard]::SetFileDropList($list)
  Set-Content -LiteralPath (Join-Path $WorkDir 'offered') -Value 'offered'
  $deadline = [DateTime]::UtcNow.AddSeconds(120)
  while ([DateTime]::UtcNow -lt $deadline -and -not (Test-Path -LiteralPath (Join-Path $WorkDir 'done'))) { Start-Sleep -Milliseconds 200 }
  if (-not (Test-Path -LiteralPath (Join-Path $WorkDir 'done'))) { throw 'Timed out waiting for remote file read' }
} catch {
  [IO.File]::WriteAllText((Join-Path $WorkDir 'error.txt'), $_.ToString())
  exit 1
} finally {
  if ($explorerWindow) { try { $explorerWindow.Quit() } catch {} }
}
