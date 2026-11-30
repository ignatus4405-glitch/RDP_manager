# Disposable Windows CI runner only: create a temporary ordinary local user,
# impersonate its real token, then delete it. Uses only synthetic test data.
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:ProgramData ('rdp-acl-ci-' + [Guid]::NewGuid().ToString('N'))
$username = 'rdpac' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$password = 'Test9!' + [Guid]::NewGuid().ToString('N')
$createdUser = $false
try {
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class RdpAclProbe {
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool LogonUser(string user, string domain, string password, int type, int provider, out IntPtr token);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static void Check(string user, string password, string publicDir, string privateDir) {
    IntPtr token;
    if (!LogonUser(user, ".", password, 2, 0, out token)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    try {
      using (var identity = new WindowsIdentity(token))
      using (var context = identity.Impersonate()) {
        if (File.ReadAllText(Path.Combine(publicDir, "control.txt")) != "control") throw new Exception("Control read failed");
        File.WriteAllText(Path.Combine(publicDir, "user-write.txt"), "control");
        bool readDenied = false, writeDenied = false;
        try { File.ReadAllText(Path.Combine(privateDir, "secret.txt")); } catch (UnauthorizedAccessException) { readDenied = true; }
        try { File.WriteAllText(Path.Combine(privateDir, "user-write.txt"), "control"); } catch (UnauthorizedAccessException) { writeDenied = true; }
        if (!readDenied || !writeDenied) throw new Exception("Ordinary user unexpectedly accessed protected data");
      }
    } finally { CloseHandle(token); }
  }
}
'@
  New-Item -ItemType Directory -Path $root | Out-Null
  # Ensure ordinary users can traverse the test root, but not control children.
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  foreach ($sid in @('S-1-5-18','S-1-5-32-544','S-1-5-32-545')) {
    $rights = if ($sid -eq 'S-1-5-32-545') { [Security.AccessControl.FileSystemRights]::ReadAndExecute } else { [Security.AccessControl.FileSystemRights]::FullControl }
    $identity = New-Object Security.Principal.SecurityIdentifier($sid)
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($identity, $rights, $inherit, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
    $acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $root -AclObject $acl
  $public = Join-Path $root 'public'; New-Item -ItemType Directory -Path $public | Out-Null
  $publicAcl = Get-Acl -LiteralPath $public
  $users = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')
  $rule = New-Object Security.AccessControl.FileSystemAccessRule($users, [Security.AccessControl.FileSystemRights]::Modify, $inherit, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
  $publicAcl.AddAccessRule($rule); Set-Acl -LiteralPath $public -AclObject $publicAcl
  [IO.File]::WriteAllText((Join-Path $public 'control.txt'), 'control')
  $private = Join-Path $root 'protected'
  $env:RDP_INSTALL_DATA = $private
  $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File client/installer/prepare-data-directory.ps1 2>&1
  if ($LASTEXITCODE -ne 0 -or ($out -join '').Trim() -ne 'PROTECTED') { throw 'New data directory was not protected' }
  [IO.File]::WriteAllText((Join-Path $private 'secret.txt'), 'test-only')
  $securePassword = ConvertTo-SecureString $password -AsPlainText -Force
  New-LocalUser -Name $username -Password $securePassword -PasswordNeverExpires -UserMayNotChangePassword | Out-Null
  $createdUser = $true
  # Explicitly make the test identity a normal local user, not an administrator.
  Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $username -ErrorAction SilentlyContinue
  [RdpAclProbe]::Check($username, $password, $public, $private)
  Write-Host 'Ordinary Windows user accessed control files but was denied protected data read/write.'
} finally {
  if ($createdUser) { Remove-LocalUser -Name $username -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item Env:RDP_INSTALL_DATA -ErrorAction SilentlyContinue
  $password = $null
}
