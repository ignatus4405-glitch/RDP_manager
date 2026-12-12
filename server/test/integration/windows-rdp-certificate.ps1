# Run only on an isolated disposable Windows CI runner. No firewall rule is
# opened; the test connects over loopback. The account and registry value are
# restored even on failure. Do not use this script on production hosts.
$ErrorActionPreference = 'Stop'
if (-not $env:CI -or -not $env:RUNNER_TEMP) { throw 'Disposable CI runner required' }
$path = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
$prior = (Get-ItemProperty -Path $path -Name fDenyTSConnections).fDenyTSConnections
$name = 'rdps06ci'
if (Get-LocalUser -Name $name -ErrorAction SilentlyContinue) { throw 'Test account already exists' }
$service = Get-Service TermService
$wasRunning = $service.Status -eq 'Running'
$startMode = (Get-CimInstance Win32_Service -Filter "Name='TermService'").StartMode
try {
  $bytes = New-Object byte[] 24
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  $password = 'Rdp!' + [Convert]::ToBase64String($bytes) + 'Aa9'
  $secure = ConvertTo-SecureString $password -AsPlainText -Force
  New-LocalUser -Name $name -Password $secure -PasswordNeverExpires | Out-Null
  # SID, not a localized group name.
  $group = Get-LocalGroup -SID 'S-1-5-32-555'
  Add-LocalGroupMember -Group $group.Name -Member $name
  Set-ItemProperty -Path $path -Name fDenyTSConnections -Value 0
  if ($startMode -eq 'Disabled') { Set-Service TermService -StartupType Manual }
  Start-Service TermService -ErrorAction Stop
  $env:RDP_S06_USERNAME = $name
  $env:RDP_S06_PASSWORD = $password
  $env:RDP_S06_WINDOWS_TEST = '1'
  # Source-mode Electron integration: actual manager login, real embedded RDP,
  # simulated lock event and password unlock, with the same session retained.
  $lockOutput = & node_modules/.bin/electron.cmd client/test/integration/electron-real-rdp-lock-smoke.js 2>&1
  $lockCode = $LASTEXITCODE
  $lockOutput | ForEach-Object { Write-Host $_ }
  if ($lockCode -ne 0) {
    $details = (($lockOutput | Select-Object -Last 50 | ForEach-Object { $_.ToString() }) -join "`n").Replace('%','%25').Replace("`r",'%0D').Replace("`n",'%0A')
    Write-Host "::error::$details"
    throw 'Real embedded RDP lock smoke failed'
  }
  Write-Host '::notice::Real embedded Windows RDP remained connected during Electron lock and unlock (source mode)'
  # Closing a client can leave the Windows desktop disconnected, not logged off.
  # Avoid contaminating subsequent CLIPRDR initialization with that desktop.
  & (Join-Path $PSScriptRoot 'windows-rdp-logoff-fixture.ps1') -UserName $name
  foreach ($limit in @('100', '1')) {
    $env:RDP_MANAGER_RDP_MESSAGE_LIMIT_MIB = $limit
    Write-Host "Testing actual RDP session with WebSocket message limit $limit MiB"
    $output = node --test server/test/integration/windows-rdp-certificate.test.js 2>&1
    $code = $LASTEXITCODE
    $output | ForEach-Object { Write-Host $_ }
    if ($code -ne 0) {
      $details = (($output | Select-Object -Last 60 | ForEach-Object { $_.ToString() }) -join "`n")
      $details = $details.Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
      Write-Host "::error::$details"
      throw "Windows RDP integration failed at $limit MiB"
    }
    if ($limit -eq '100') {
      # Separately verify real desktop negotiation through a trusted HTTPS/WSS
      # transport; the clipboard byte tests below remain HTTP/WS.
      $env:RDP_S05_WSS_TEST = '1'
      try {
        $tlsOutput = node --test server/test/integration/windows-rdp-certificate.test.js 2>&1
        $tlsCode = $LASTEXITCODE
        $tlsOutput | ForEach-Object { Write-Host $_ }
        if ($tlsCode -ne 0) {
          $details = (($tlsOutput | Select-Object -Last 60 | ForEach-Object { $_.ToString() }) -join "`n").Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
          Write-Host "::error::$details"
          throw 'Windows RDP HTTPS/WSS test failed'
        }
        Write-Host '::notice::Verified real Windows RDP desktop and clipboard initialization over HTTPS/WSS with fixture certificate'
      } finally { Remove-Item Env:RDP_S05_WSS_TEST -ErrorAction SilentlyContinue }
    }
    # Full file-stream integration is opt-in outside the dedicated Windows CI.
    # Only run this harness on a disposable runner, never a production host.
    if ($env:RDP_CLIPBOARD_WINDOWS_TEST -eq '1') {
      foreach ($scenario in @('2', '16', 'folder')) {
        if ($scenario -eq 'folder' -and $env:RDP_CLIPBOARD_FOLDER_TEST -ne '1') { continue }
        if ($scenario -eq 'folder') { $fileSize = '2'; $env:RDP_CLIPBOARD_TEST_FOLDER = '1' } else { $fileSize = $scenario; Remove-Item Env:RDP_CLIPBOARD_TEST_FOLDER -ErrorAction SilentlyContinue }
        $env:RDP_CLIPBOARD_TEST_SIZE_MIB = $fileSize
        if ($env:RDP_CLIPBOARD_EXPLORER_TEST -eq '1' -and $fileSize -eq '2') { $env:RDP_CLIPBOARD_TEST_EXPLORER = '1' } else { Remove-Item Env:RDP_CLIPBOARD_TEST_EXPLORER -ErrorAction SilentlyContinue }
        Write-Host "Testing $scenario clipboard scenario with $fileSize MiB files at WebSocket limit $limit MiB"
        $output = node --test server/test/integration/windows-rdp-clipboard.test.js 2>&1
        $code = $LASTEXITCODE
        $output | ForEach-Object { Write-Host $_ }
        $summaries = @($output | ForEach-Object { $_.ToString() } | Where-Object { $_ -match '^# (Observed local Explorer progress monitor|Verified (client-to-Windows (OLE file stream|Explorer paste|Explorer folder paste)|Windows-to-client (file stream|native OLE clipboard|managed OLE clipboard|Explorer paste|Explorer folder paste))):' } | ForEach-Object { $_ -replace '^#\s*', '' })
        if ($summaries.Count -gt 0) { Write-Host "::notice::WS limit $limit MiB; $($summaries -join ' | ')" }
        if ($code -ne 0) {
          $details = (($output | Select-Object -Last 60 | ForEach-Object { $_.ToString() }) -join "`n").Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
          Write-Host "::error::$details"
          throw "Windows clipboard test ($scenario) failed for $fileSize MiB files at $limit MiB message limit"
        }
      }
      if ($limit -eq '100') {
        # Exercise actual byte transfer and both Explorer endpoints over TLS.
        $env:RDP_S05_WSS_TEST = '1'
        $env:RDP_CLIPBOARD_TEST_SIZE_MIB = '2'
        Remove-Item Env:RDP_CLIPBOARD_TEST_FOLDER -ErrorAction SilentlyContinue
        if ($env:RDP_CLIPBOARD_EXPLORER_TEST -eq '1') { $env:RDP_CLIPBOARD_TEST_EXPLORER = '1' }
        try {
          $tlsOutput = node --test server/test/integration/windows-rdp-clipboard.test.js 2>&1
          $tlsCode = $LASTEXITCODE
          $tlsOutput | ForEach-Object { Write-Host $_ }
          if ($tlsCode -ne 0) {
            $details = (($tlsOutput | Select-Object -Last 60 | ForEach-Object { $_.ToString() }) -join "`n").Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
            Write-Host "::error::$details"
            throw 'Windows RDP HTTPS/WSS clipboard test failed'
          }
          $tlsSummaries = @($tlsOutput | ForEach-Object { $_.ToString() } | Where-Object { $_ -match '^# Verified (text clipboard|client-to-Windows Explorer paste|Windows-to-client Explorer paste):?' } | ForEach-Object { $_ -replace '^#\s*', '' })
          if ($env:RDP_CLIPBOARD_TEST_EXPLORER -eq '1' -and $env:RDP_CLIPBOARD_LOCAL_EXPLORER_TEST -eq '1' -and $tlsSummaries.Count -ne 3) { throw 'WSS Explorer prerequisites or summaries missing' }
          Write-Host "::notice::HTTPS/WSS clipboard: $($tlsSummaries -join ' | ')"
        } finally { Remove-Item Env:RDP_S05_WSS_TEST -ErrorAction SilentlyContinue }
      }
    }
  }
} finally {
  Remove-Item Env:RDP_S06_PASSWORD,Env:RDP_S06_USERNAME,Env:RDP_S06_WINDOWS_TEST,Env:RDP_MANAGER_RDP_MESSAGE_LIMIT_MIB,Env:RDP_CLIPBOARD_TEST_SIZE_MIB,Env:RDP_CLIPBOARD_TEST_EXPLORER,Env:RDP_CLIPBOARD_TEST_FOLDER -ErrorAction SilentlyContinue
  Remove-LocalUser -Name $name -ErrorAction SilentlyContinue
  Set-ItemProperty -Path $path -Name fDenyTSConnections -Value $prior
  if (-not $wasRunning) { Stop-Service TermService -Force -ErrorAction SilentlyContinue }
  if ($startMode -eq 'Disabled') { Set-Service TermService -StartupType Disabled -ErrorAction SilentlyContinue }
}
