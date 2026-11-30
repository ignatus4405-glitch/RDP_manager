# Local initial setup: password travels only through a private stdin pipe.
$ErrorActionPreference = 'Stop'
try {
  $exe = Join-Path $env:RDP_INSTALL_DIR 'server\rdp-manager-server.exe'
  if (-not $env:RDP_INSTALL_DATA -or -not (Test-Path -LiteralPath $exe)) { throw 'Setup paths missing' }
  function Invoke-Setup([string]$operation, [string]$password = '') {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $exe
    $info.Arguments = $operation
    $info.WorkingDirectory = Split-Path -Parent $exe
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.EnvironmentVariables['RDP_MANAGER_DATA'] = $env:RDP_INSTALL_DATA
    $child = New-Object System.Diagnostics.Process
    $child.StartInfo = $info
    if (-not $child.Start()) { throw 'Cannot start setup' }
    try {
      if ($operation -eq '--initial-setup-raw') {
        $bytes = [Text.Encoding]::UTF8.GetBytes($password)
        try { $child.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length) }
        finally { [Array]::Clear($bytes, 0, $bytes.Length) }
      }
      $child.StandardInput.Close()
      # The server returns fixed, short responses and no user input.
      $null = $child.StandardOutput.ReadToEnd()
      $null = $child.StandardError.ReadToEnd()
      $child.WaitForExit()
      return $child.ExitCode
    } finally { $child.Dispose() }
  }
  $status = Invoke-Setup '--initial-setup-status'
  if ($status -eq 0) { exit 0 }
  if ($status -ne 2) { throw 'Cannot inspect database' }
  if ($env:RDP_SETUP_SILENT -eq '1' -or -not [Environment]::UserInteractive) { throw 'Interactive setup required' }
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  [System.Windows.Forms.Application]::EnableVisualStyles()
  while ($true) {
    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'Первоначальная настройка RDP Manager'
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.MinimizeBox = $false; $form.MaximizeBox = $false
    $form.ClientSize = New-Object System.Drawing.Size(430, 195)
    $label = New-Object System.Windows.Forms.Label
    $label.Text = 'Задайте пароль администратора (не менее 12 символов).'
    $label.SetBounds(16, 14, 400, 25); $form.Controls.Add($label)
    $first = New-Object System.Windows.Forms.TextBox
    $first.UseSystemPasswordChar = $true; $first.MaxLength = 1024
    $first.SetBounds(16, 45, 398, 25); $form.Controls.Add($first)
    $label2 = New-Object System.Windows.Forms.Label
    $label2.Text = 'Повторите пароль:'; $label2.SetBounds(16, 80, 398, 20); $form.Controls.Add($label2)
    $second = New-Object System.Windows.Forms.TextBox
    $second.UseSystemPasswordChar = $true; $second.MaxLength = 1024
    $second.SetBounds(16, 103, 398, 25); $form.Controls.Add($second)
    $ok = New-Object System.Windows.Forms.Button
    $ok.Text = 'Продолжить'; $ok.SetBounds(220, 150, 90, 28)
    $ok.DialogResult = [System.Windows.Forms.DialogResult]::OK; $form.Controls.Add($ok)
    $cancel = New-Object System.Windows.Forms.Button
    $cancel.Text = 'Отмена'; $cancel.SetBounds(320, 150, 90, 28)
    $cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel; $form.Controls.Add($cancel)
    $form.AcceptButton = $ok; $form.CancelButton = $cancel
    try {
      $answer = $form.ShowDialog()
      if ($answer -ne [System.Windows.Forms.DialogResult]::OK) { exit 1 }
      $password = $first.Text
      $confirmed = $password -ceq $second.Text
      $first.Clear(); $second.Clear()
    } finally { $form.Dispose() }
    if (-not $confirmed) {
      $password = $null
      [System.Windows.Forms.MessageBox]::Show('Пароли не совпадают. Повторите ввод.', 'RDP Manager') | Out-Null
      continue
    }
    try { $result = Invoke-Setup '--initial-setup-raw' $password }
    finally { $password = $null }
    if ($result -eq 0) { exit 0 }
    if ($result -ne 3) { throw 'Cannot create administrator' }
    [System.Windows.Forms.MessageBox]::Show('Пароль не соответствует политике. Используйте не менее 12 символов и не используйте распространённые пароли.', 'RDP Manager') | Out-Null
  }
} catch {
  # Do not print exceptions: they can contain sensitive input.
  [Console]::Error.WriteLine('Initial administrator setup failed or was cancelled.')
  exit 1
}
