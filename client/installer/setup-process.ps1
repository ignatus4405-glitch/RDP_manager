# Local, stdin-only bridge shared with the Windows setup wizard.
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
