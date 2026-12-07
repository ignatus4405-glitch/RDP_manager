# Executed inside the disposable CI RDP user's desktop, never on production hosts.
param([Parameter(Mandatory=$true)][string]$WorkDir)
$ErrorActionPreference = 'Stop'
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
        [RdpClipboardTestReader]::CopyFirstFile((Join-Path $WorkDir 'received.bin'))
        $copied = $true
      }
    } catch { $diagnostic = $_.Exception.Message; Start-Sleep -Milliseconds 200 }
    if (-not $copied) { Start-Sleep -Milliseconds 200 }
  }
  if (-not $copied) { throw "Timed out waiting for or copying redirected clipboard file: $diagnostic" }
  $remoteFile = Join-Path $WorkDir 'remote.bin'
  $sizeMiB = [int](Get-Content -LiteralPath (Join-Path $WorkDir 'size.txt') -Raw)
  if ($sizeMiB -notin @(2, 16)) { throw 'Unsupported test file size' }
  $bytes = New-Object byte[] ($sizeMiB * 1024 * 1024 + 37)
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  [IO.File]::WriteAllBytes($remoteFile, $bytes)
  $list = New-Object System.Collections.Specialized.StringCollection
  [void]$list.Add($remoteFile)
  [System.Windows.Forms.Clipboard]::SetFileDropList($list)
  Set-Content -LiteralPath (Join-Path $WorkDir 'offered') -Value 'offered'
  $deadline = [DateTime]::UtcNow.AddSeconds(120)
  while ([DateTime]::UtcNow -lt $deadline -and -not (Test-Path -LiteralPath (Join-Path $WorkDir 'done'))) { Start-Sleep -Milliseconds 200 }
  if (-not (Test-Path -LiteralPath (Join-Path $WorkDir 'done'))) { throw 'Timed out waiting for remote file read' }
} catch {
  [IO.File]::WriteAllText((Join-Path $WorkDir 'error.txt'), $_.ToString())
  exit 1
}
