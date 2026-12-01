# Creates only a new directory with protected inheritable ACLs. Existing
# directories are never changed; their owner must review their permissions.
$ErrorActionPreference = 'Stop'
try {
  $path = $env:RDP_INSTALL_DATA
  if (-not $path -or -not [IO.Path]::IsPathRooted($path)) { throw 'Invalid data directory' }
  if ([IO.Directory]::Exists($path)) {
    [Console]::Out.WriteLine('EXISTING')
    exit 0
  }
  if ([IO.File]::Exists($path)) { throw 'Data path is a file' }
  $security = New-Object System.Security.AccessControl.DirectorySecurity
  $security.SetAccessRuleProtection($true, $false)
  $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  $propagate = [Security.AccessControl.PropagationFlags]::None
  $allow = [Security.AccessControl.AccessControlType]::Allow
  foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {
    $identity = New-Object Security.Principal.SecurityIdentifier($sid)
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($identity, [Security.AccessControl.FileSystemRights]::FullControl, $inherit, $propagate, $allow)
    $security.AddAccessRule($rule)
  }
  # The framework passes the security descriptor to CreateDirectory; do not
  # first create an inheriting directory and repair its ACL afterwards.
  $null = [IO.Directory]::CreateDirectory($path, $security)
  # A racing creator may have made the directory before CreateDirectory.
  # Never alter its ACL; classify anything not exactly protected as existing.
  $acl = [IO.Directory]::GetAccessControl($path)
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  $expected = @('S-1-5-18', 'S-1-5-32-544')
  $actual = @($rules | ForEach-Object { $_.IdentityReference.Value })
  if (-not $acl.AreAccessRulesProtected -or $rules.Count -ne 2 -or
      @($expected | Where-Object { $_ -notin $actual }).Count -ne 0 -or
      @($rules | Where-Object { $_.AccessControlType -ne $allow -or $_.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or $_.InheritanceFlags -ne $inherit -or $_.PropagationFlags -ne $propagate }).Count -ne 0) {
    throw 'New directory did not receive the required protected ACL'
  } else { [Console]::Out.WriteLine('PROTECTED') }
} catch {
  [Console]::Error.WriteLine('Cannot safely prepare the server data directory.')
  exit 1
}
