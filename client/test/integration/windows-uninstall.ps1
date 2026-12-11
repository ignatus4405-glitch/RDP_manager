# Disposable GitHub runner only. Refuse to touch any pre-existing installation.
$ErrorActionPreference = 'Stop'
$installer = (Resolve-Path "client/dist/RDPManager-Setup-$((Get-Content client/package.json -Raw | ConvertFrom-Json).version).exe").Path
$server = (Resolve-Path 'server/dist/rdp-manager-server.exe').Path
$root = Join-Path $env:RUNNER_TEMP ('rdp-uninstall-ci-' + [Guid]::NewGuid().ToString('N'))
$components = 'HKLM:\SOFTWARE\RDP Manager\Components'
if (Get-Service -Name RDPManagerServer -ErrorAction SilentlyContinue) { throw 'Refusing to alter an existing service' }
if (Test-Path $components) { throw 'Refusing to alter an existing components registry key' }
# Guard both possible app registrations before exercising real installers.
$regName = 'com.rdpmanager.client'
foreach ($hive in @('HKLM:', 'HKCU:')) {
  if (Test-Path "$hive\SOFTWARE\$regName") { throw 'Refusing to alter an existing installation' }
}
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class TestWindows {
  public delegate bool Callback(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Callback cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, Callback cb, IntPtr p);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder b, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint command);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h, int id);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder b, int n);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint message, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
'@
function Run-Exe([string]$exe, [string]$arguments) {
  $process = Start-Process -FilePath $exe -ArgumentList $arguments -PassThru
  if (-not $process.WaitForExit(120000)) {
    $ids = @($process.Id)
    $all = @(Get-CimInstance Win32_Process)
    for ($i = 0; $i -lt $ids.Count; $i++) {
      $children = @($all | Where-Object { $_.ParentProcessId -eq $ids[$i] })
      foreach ($child in $children) { $ids += $child.ProcessId }
    }
    foreach ($id in $ids) {
      $item = $all | Where-Object { $_.ProcessId -eq $id } | Select-Object -First 1
      if ($item) { Write-Host "::error::Timed-out process tree: id=$id name=$($item.Name) parent=$($item.ParentProcessId) command=$($item.CommandLine)" }
    }
    $callback = [TestWindows+Callback] {
      param($window, $unused)
      $id = [uint32]0
      [void][TestWindows]::GetWindowThreadProcessId($window, [ref]$id)
      if ([TestWindows]::IsWindowVisible($window) -and $ids -contains $id) {
        $title = New-Object System.Text.StringBuilder 512
        [void][TestWindows]::GetWindowText($window, $title, $title.Capacity)
        Write-Host "::error::Visible test window: pid=$id title=$title"
        $childCallback = [TestWindows+Callback] {
          param($childWindow, $ignored)
          $text = New-Object System.Text.StringBuilder 1024
          [void][TestWindows]::GetWindowText($childWindow, $text, $text.Capacity)
          if ($text.Length -gt 0) { Write-Host "::error::Window control: $text" }
          return $true
        }
        [void][TestWindows]::EnumChildWindows($window, $childCallback, [IntPtr]::Zero)
      }
      return $true
    }
    [void][TestWindows]::EnumWindows($callback, [IntPtr]::Zero)
    & taskkill.exe /PID $process.Id /T /F 2>$null | Out-Null
    throw "Process timed out: $([IO.Path]::GetFileName($exe)); phase=$script:phase"
  }
  return $process.ExitCode
}
# Drive the real assisted uninstaller, including its data-preservation message.
# Only synthetic CI paths and files are involved; no passwords are entered.
function Run-GuiUninstall([string]$exe, [string]$install, [string]$data, [string]$expectedText) {
  $process = Start-Process -FilePath $exe -ArgumentList "_?=$install" -PassThru
  $deadline = [DateTime]::UtcNow.AddSeconds(120)
  $sawNotice = $false
  $reported = $false
  try {
    while (-not $process.HasExited -and [DateTime]::UtcNow -lt $deadline) {
      $windows = New-Object 'System.Collections.Generic.List[System.IntPtr]'
      $collect = [TestWindows+Callback] {
        param($window, $unused)
        $id = [uint32]0
        [void][TestWindows]::GetWindowThreadProcessId($window, [ref]$id)
        if ($id -eq $process.Id -and [TestWindows]::IsWindowVisible($window)) { $windows.Add($window) }
        return $true
      }
      [void][TestWindows]::EnumWindows($collect, [IntPtr]::Zero)
      $modalFound = $false
      foreach ($window in $windows) {
        if ([TestWindows]::GetWindow($window, 4) -eq [IntPtr]::Zero) { continue }
        $modalFound = $true
        $parts = New-Object 'System.Collections.Generic.List[string]'
        $collectText = [TestWindows+Callback] {
          param($child, $unused)
          $buffer = New-Object System.Text.StringBuilder 2048
          [void][TestWindows]::GetWindowText($child, $buffer, $buffer.Capacity)
          if ($buffer.Length -gt 0) { $parts.Add($buffer.ToString()) }
          if (-not $reported) {
            $className = New-Object System.Text.StringBuilder 128
            [void][TestWindows]::GetClassName($child, $className, $className.Capacity)
            Write-Host "::notice::Dialog control id=$([TestWindows]::GetDlgCtrlID($child)) class=$className text=$buffer"
          }
          return $true
        }
        [void][TestWindows]::EnumChildWindows($window, $collectText, [IntPtr]::Zero)
        $text = $parts -join ' '
        if (-not $text.Contains($expectedText) -or -not $text.Contains($data)) { throw "Unexpected uninstall dialog: $text" }
        $sawNotice = $true
        $reported = $true
        $button = [TestWindows]::GetDlgItem($window, 1)
        # On NSIS's MB_OK dialogs the OK control can use IDCANCEL (2).
        if ($button -eq [IntPtr]::Zero) { $button = [TestWindows]::GetDlgItem($window, 2) }
        # The dialog can disappear between enumeration and GetDlgItem.
        if ($button -ne [IntPtr]::Zero -and [TestWindows]::IsWindowEnabled($button)) {
          [void][TestWindows]::PostMessage($button, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
        } else {
          [void][TestWindows]::PostMessage($window, 0x0111, [IntPtr]1, [IntPtr]::Zero)
        }
      }
      if (-not $modalFound) {
        foreach ($window in $windows) {
          if (-not [TestWindows]::IsWindowEnabled($window)) { continue }
          $button = [TestWindows]::GetDlgItem($window, 1)
          if ($button -ne [IntPtr]::Zero -and [TestWindows]::IsWindowVisible($button) -and [TestWindows]::IsWindowEnabled($button)) {
            [void][TestWindows]::PostMessage($button, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
          }
        }
      }
      Start-Sleep -Milliseconds 250
      $process.Refresh()
    }
    if (-not $process.HasExited) { throw 'Interactive uninstaller timed out' }
    if ($process.ExitCode -ne 0) { throw "Interactive uninstaller returned $($process.ExitCode)" }
    if (-not $sawNotice) { throw 'Interactive uninstaller did not show the data preservation notice' }
  } finally {
    if (-not $process.HasExited) { & taskkill.exe /PID $process.Id /T /F 2>$null | Out-Null }
    $process.Dispose()
  }
}
function Init-Data([string]$data) {
  New-Item -ItemType Directory -Path $data -Force | Out-Null
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $server; $info.Arguments = '--initial-setup-raw'
  $info.UseShellExecute = $false; $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $true; $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
  $info.EnvironmentVariables['RDP_MANAGER_DATA'] = $data
  $info.EnvironmentVariables.Remove('RDP_MANAGER_ADMIN_PASSWORD')
  $p = [System.Diagnostics.Process]::Start($info)
  $bytes = [Text.Encoding]::UTF8.GetBytes('Temporary integration password 923!')
  $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length); $p.StandardInput.Close()
  $null = $p.StandardOutput.ReadToEnd(); $null = $p.StandardError.ReadToEnd(); $p.WaitForExit()
  if ($p.ExitCode -ne 0) { throw 'Failed to provision test database' }
  $p.Dispose()
  # Both keys are known sentinels so preservation is checked independently.
  [IO.File]::WriteAllText((Join-Path $data 'secret.key'), 'integration-only-token-secret-0123456789')
  [IO.File]::WriteAllBytes((Join-Path $data 'connection-secrets.key'), [byte[]](1..32))
}
function Install-Server([string]$install, [string]$data) {
  New-Item -Path $components -Force | Out-Null
  New-ItemProperty -Path $components -Name ClientInstalled -Value '1' -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $components -Name ServerInstalled -Value '1' -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $components -Name ServerDataDir -Value $data -PropertyType String -Force | Out-Null
  $code = Run-Exe $installer "/S /D=$install"
  if ($code -ne 0) { throw "Installer returned $code" }
  $svc = Get-Service -Name RDPManagerServer -ErrorAction Stop
  if (-not (Test-Path (Join-Path $install 'Uninstall RDP Manager.exe'))) { throw 'Uninstaller not found' }
  if ($svc.Status -eq 'Running') { Stop-Service -Name RDPManagerServer -Force -ErrorAction Stop }
  $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
  $svc.Dispose()
}
function Start-TestService {
  Start-Service -Name RDPManagerServer -ErrorAction Stop
  $svc = Get-Service -Name RDPManagerServer -ErrorAction Stop
  $svc.WaitForStatus('Running', [TimeSpan]::FromSeconds(45))
  $svc.Dispose()
}
function Hash-Data([string]$data) {
  $db = Join-Path $data 'rdp-manager.db'
  if (-not (Test-Path $db)) { throw 'Database missing' }
  return @('rdp-manager.db', 'secret.key', 'connection-secrets.key' | ForEach-Object { (Get-FileHash -Algorithm SHA256 (Join-Path $data $_)).Hash }) -join ':'
}
try {
  New-Item -ItemType Directory -Path $root | Out-Null
  $script:phase = 'external install'
  Write-Host '::notice::Windows uninstall phase: external install'
  $install = Join-Path $root 'external-app'; $data = Join-Path $root 'external-data'
  Init-Data $data; Install-Server $install $data
  $env:RDP_INSTALL_DIR = $install
  $prepareOutput = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $install 'server\prepare-server-service.ps1') 2>&1
  if ($LASTEXITCODE -ne 0) { throw "Preflight service stop failed: $prepareOutput" }
  # Verify the installed Windows service actually serves the new panel assets
  # and its CSP, then exercise its panel in Electron against a disposable DB.
  Start-TestService
  $script:phase = 'installed admin panel'
  $panel = $null
  for ($i = 0; $i -lt 30 -and -not $panel; $i++) {
    try { $panel = Invoke-WebRequest -Uri 'http://127.0.0.1:8720/' -UseBasicParsing -TimeoutSec 2 }
    catch { Start-Sleep -Seconds 1 }
  }
  if (-not $panel -or $panel.StatusCode -ne 200) { throw 'Installed service did not serve admin panel' }
  if (($panel.Headers['Content-Security-Policy'] -join '') -notmatch "script-src 'self'") { throw 'Installed admin panel CSP missing' }
  if ($panel.Content -notmatch '<script src="admin.js"></script>') { throw 'Installed admin panel did not reference admin.js' }
  $asset = Invoke-WebRequest -Uri 'http://127.0.0.1:8720/admin.js' -UseBasicParsing -TimeoutSec 5
  if ($asset.StatusCode -ne 200 -or $asset.Content -notmatch "usersTable") { throw 'Installed admin JavaScript unavailable' }
  $css = Invoke-WebRequest -Uri 'http://127.0.0.1:8720/admin.css' -UseBasicParsing -TimeoutSec 5
  if ($css.StatusCode -ne 200 -or $css.Content -notmatch 'login-heading') { throw 'Installed admin stylesheet unavailable' }
  if ((Get-FileHash -Algorithm SHA256 (Join-Path $install 'server\web\admin.css')).Hash -ne (Get-FileHash -Algorithm SHA256 'server/web/admin.css').Hash) { throw 'Installed admin stylesheet differs from source' }
  $installedAsset = Join-Path $install 'server\web\admin.js'
  if ((Get-FileHash -Algorithm SHA256 $installedAsset).Hash -ne (Get-FileHash -Algorithm SHA256 'server/web/admin.js').Hash) { throw 'Installed admin JavaScript differs from source' }
  Write-Host '::notice::Installed Windows service served admin panel with CSP and matching script'
  $env:RDP_ADMIN_CSP_INSTALLED = '1'
  try {
    $guiOutput = & node_modules/.bin/electron.cmd server/test/integration/electron-admin-csp.js 2>&1
    $guiCode = $LASTEXITCODE
    $guiOutput | ForEach-Object { Write-Host $_ }
    if ($guiCode -ne 0) {
      $details = (($guiOutput | Select-Object -Last 25 | ForEach-Object { $_.ToString() }) -join "`n").Replace('%','%25').Replace("`r",'%0D').Replace("`n",'%0A')
      Write-Host "::error::Installed GUI diagnostics: $details"
      throw "Installed admin panel GUI test returned $guiCode"
    }
  } finally { Remove-Item Env:RDP_ADMIN_CSP_INSTALLED -ErrorAction SilentlyContinue }
  # GUI activity intentionally changes the test database. Stop to checkpoint it
  # and establish a new baseline before testing data-preserving removal.
  Stop-Service -Name RDPManagerServer -Force -ErrorAction Stop
  $svc = Get-Service -Name RDPManagerServer -ErrorAction Stop
  $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30)); $svc.Dispose()
  # Turn on direct HTTPS only in this disposable CI installation using the
  # repository's test certificate; restore the original service XML afterwards.
  $script:phase = 'installed admin panel HTTPS'
  $serviceXml = Join-Path $install 'server\RDPManagerServer.xml'
  $originalXml = [IO.File]::ReadAllBytes($serviceXml)
  try {
    [xml]$xml = Get-Content -LiteralPath $serviceXml -Raw
    foreach ($entry in @(@('RDP_MANAGER_TLS_CERT', 'server/test/fixtures/rdp-test-cert.pem'), @('RDP_MANAGER_TLS_KEY', 'server/test/fixtures/rdp-test-key.pem'))) {
      $node = $xml.CreateElement('env')
      $node.SetAttribute('name', $entry[0]); $node.SetAttribute('value', (Resolve-Path $entry[1]).Path)
      [void]$xml.service.AppendChild($node)
    }
    $xml.Save($serviceXml)
    Start-TestService
    $env:RDP_ADMIN_CSP_INSTALLED = '1'; $env:RDP_ADMIN_CSP_TLS = '1'
    try {
      $tlsGuiOutput = & node_modules/.bin/electron.cmd server/test/integration/electron-admin-csp.js 2>&1
      $tlsGuiCode = $LASTEXITCODE
      $tlsGuiOutput | ForEach-Object { Write-Host $_ }
      if ($tlsGuiCode -ne 0) {
        $details = (($tlsGuiOutput | Select-Object -Last 25 | ForEach-Object { $_.ToString() }) -join "`n").Replace('%','%25').Replace("`r",'%0D').Replace("`n",'%0A')
        Write-Host "::error::Installed HTTPS GUI diagnostics: $details"
        throw "Installed HTTPS admin panel GUI test returned $tlsGuiCode"
      }
    } finally { Remove-Item Env:RDP_ADMIN_CSP_INSTALLED,Env:RDP_ADMIN_CSP_TLS -ErrorAction SilentlyContinue }
    Stop-Service -Name RDPManagerServer -Force -ErrorAction Stop
    $svc = Get-Service -Name RDPManagerServer -ErrorAction Stop
    $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30)); $svc.Dispose()
    Write-Host '::notice::Installed Windows HTTPS service admin GUI and CSP verified'
  } finally { [IO.File]::WriteAllBytes($serviceXml, $originalXml) }
  $hash = Hash-Data $data
  Start-TestService
  Write-Host '::notice::Installed Windows service admin GUI and preservation baseline verified'
  # Remove only the server component through a real silent update first.
  $script:phase = 'remove server component'
  Write-Host '::notice::Windows uninstall phase: remove server component'
  Set-ItemProperty -Path $components -Name ServerInstalled -Value '0'
  $code = Run-Exe $installer "/S /D=$install"
  if ($code -ne 0) { throw "Client-only update returned $code" }
  if ((Hash-Data $data) -ne $hash) { throw 'Data changed during server component removal' }
  for ($i = 0; $i -lt 30 -and (Get-Service -Name RDPManagerServer -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 1 }
  if (Get-Service -Name RDPManagerServer -ErrorAction SilentlyContinue) { throw 'Server component removal left its service registered' }
  if (Test-Path (Join-Path $install 'server\rdp-manager-server.exe')) { throw 'Server component files were not removed' }
  $script:phase = 'refuse delete-app-data'
  Write-Host '::notice::Windows uninstall phase: refuse delete-app-data'
  $code = Run-Exe (Join-Path $install 'Uninstall RDP Manager.exe') "/S --delete-app-data _?=$install"
  if ($code -eq 0) { throw 'Unsafe delete-app-data option was not refused' }
  if ((Hash-Data $data) -ne $hash) { throw 'Data changed during refused delete-app-data' }
  if (-not (Test-Path (Join-Path $install 'Uninstall RDP Manager.exe'))) { throw 'Refused uninstall removed application' }
  $script:phase = 'uninstall'
  Write-Host '::notice::Windows uninstall phase: uninstall'
  Run-GuiUninstall (Join-Path $install 'Uninstall RDP Manager.exe') $install $data 'База данных и ключи сохраняются'
  if ((Hash-Data $data) -ne $hash) { throw 'External database changed during uninstall' }
  if (-not (Test-Path (Join-Path $data 'secret.key'))) { throw 'External token key removed' }
  if (Test-Path (Join-Path $install 'RDP Manager.exe')) { throw 'Application executable was not removed' }
  for ($i = 0; $i -lt 30 -and (Get-Service -Name RDPManagerServer -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 1 }
  if (Get-Service -Name RDPManagerServer -ErrorAction SilentlyContinue) { throw 'Service remained registered' }

  $script:phase = 'internal install'
  Write-Host '::notice::Windows uninstall phase: internal install'
  $install = Join-Path $root 'internal-app'; $data = Join-Path $install 'data'
  Init-Data $data; Install-Server $install $data
  $hash = Hash-Data $data
  # Existing uninstallers can delete their entire app tree: a new installer
  # must refuse the upgrade before invoking one if data resides inside it.
  $script:phase = 'unsafe upgrade'
  Write-Host '::notice::Windows uninstall phase: unsafe upgrade'
  $code = Run-Exe $installer "/S /D=$install"
  if ($code -eq 0) { throw 'Unsafe in-tree upgrade was not refused' }
  if ((Hash-Data $data) -ne $hash) { throw 'Database changed during refused upgrade' }
  $script:phase = 'uninstall'
  Write-Host '::notice::Windows uninstall phase: uninstall'
  Run-GuiUninstall (Join-Path $install 'Uninstall RDP Manager.exe') $install $data 'Для защиты базы и ключей папка программы также будет сохранена'
  if ((Hash-Data $data) -ne $hash) { throw 'Internal database changed during uninstall' }
  if (-not (Test-Path (Join-Path $data 'secret.key'))) { throw 'Internal token key removed' }
  if (-not (Test-Path (Join-Path $install 'RDP Manager.exe'))) { throw 'Unsafe app tree should have been retained' }
  for ($i = 0; $i -lt 30 -and (Get-Service -Name RDPManagerServer -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 1 }
  if (Get-Service -Name RDPManagerServer -ErrorAction SilentlyContinue) { throw 'Service remained registered' }
  # Test the actual v1.4.38 uninstaller, which predates the preservation fix.
  # It must never be invoked when its app tree contains the existing database.
  $script:phase = 'previous release install'
  Write-Host '::notice::Windows uninstall phase: previous release install'
  $oldInstaller = Join-Path $root 'RDPManager-Setup-1.4.38.exe'
  Invoke-WebRequest -Uri 'https://github.com/ignatus4405-glitch/RDP_manager/releases/download/v1.4.38/RDPManager-Setup-1.4.38.exe' -OutFile $oldInstaller
  $newInstaller = $installer; $installer = $oldInstaller
  $install = Join-Path $root 'legacy-external-app'; $data = Join-Path $root 'legacy-external-data'
  Init-Data $data; Install-Server $install $data
  $hash = Hash-Data $data; $installer = $newInstaller
  Start-TestService
  $script:phase = 'upgrade previous release with external data'
  Write-Host '::notice::Windows uninstall phase: upgrade previous release with external data'
  $code = Run-Exe $installer "/S /D=$install"
  if ($code -ne 0) { throw "Previous release upgrade returned $code" }
  if (-not (Get-Service -Name RDPManagerServer -ErrorAction SilentlyContinue)) { throw 'Upgrade removed service registration' }
  $svc = Get-Service -Name RDPManagerServer
  if ($svc.Status -eq 'Running') { Stop-Service -Name RDPManagerServer -Force -ErrorAction Stop }
  $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30)); $svc.Dispose()
  if ((Hash-Data $data) -ne $hash) { throw 'Data changed during previous release upgrade' }
  $code = Run-Exe (Join-Path $install 'Uninstall RDP Manager.exe') "/S _?=$install"
  if ($code -ne 0) { throw "Previous release upgrade uninstaller returned $code" }
  if ((Hash-Data $data) -ne $hash) { throw 'Data changed after previous release uninstall' }
  for ($i = 0; $i -lt 30 -and (Get-Service -Name RDPManagerServer -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 1 }
  if (Get-Service -Name RDPManagerServer -ErrorAction SilentlyContinue) { throw 'Previous release service remained registered' }
  $installer = $oldInstaller
  $install = Join-Path $root 'legacy-app'; $data = Join-Path $install 'data'
  Init-Data $data; Install-Server $install $data
  $hash = Hash-Data $data
  $installer = $newInstaller
  $script:phase = 'upgrade from previous uninstaller'
  Write-Host '::notice::Windows uninstall phase: upgrade from previous uninstaller'
  $code = Run-Exe $installer "/S /D=$install"
  if ($code -eq 0) { throw 'Unsafe upgrade from v1.4.38 was not refused' }
  if ((Hash-Data $data) -ne $hash) { throw 'Previous release data changed during refused upgrade' }
  if (-not (Test-Path (Join-Path $install 'RDP Manager.exe'))) { throw 'Previous installation was removed' }
  Write-Host 'Real Windows installer and uninstaller preserved databases and refused unsafe legacy upgrade.'

} finally {
  # Only the explicitly guarded disposable runner service and directory are touched.
  if (Get-Service -Name RDPManagerServer -ErrorAction SilentlyContinue) {
    Stop-Service -Name RDPManagerServer -Force -ErrorAction SilentlyContinue
    & sc.exe delete RDPManagerServer | Out-Null
  }
  Remove-Item $components -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue
}
