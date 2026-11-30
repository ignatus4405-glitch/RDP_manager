# The v1.4.38 uninstaller invokes a helper from the installed app. Its helper
# references ServiceController without loading its .NET assembly. Replace ONLY
# the exact known helper with the corrected version, after the path safety check
# and before the old uninstaller is invoked. Do not modify unknown scripts.
$ErrorActionPreference = 'Stop'
try {
  $target = Join-Path $env:RDP_INSTALL_DIR 'server\prepare-server-service.ps1'
  if (-not [IO.File]::Exists($target)) { exit 0 }
  $legacy = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'prepare-server-service-legacy.ps1')).Replace("`r`n", "`n")
  $current = [IO.File]::ReadAllText($target).Replace("`r`n", "`n")
  if (-not [String]::Equals($current, $legacy, [StringComparison]::Ordinal)) { exit 0 }
  $updated = [IO.File]::ReadAllBytes((Join-Path $PSScriptRoot 'prepare-server-service-fixed.ps1'))
  $temporary = Join-Path (Split-Path -Parent $target) ('.rdp-service-helper-' + [Guid]::NewGuid().ToString('N') + '.tmp')
  $backup = $temporary + '.backup'
  try {
    [IO.File]::WriteAllBytes($temporary, $updated)
    [IO.File]::Replace($temporary, $target, $backup)
  } finally {
    if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    if ([IO.File]::Exists($backup)) { [IO.File]::Delete($backup) }
  }
} catch {
  [Console]::Error.WriteLine('Cannot safely update previous service helper.')
  exit 1
}
