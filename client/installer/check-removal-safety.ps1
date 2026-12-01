# Conservative preflight for electron-builder's recursive removal. KEEP means
# preserve the whole installation directory; uncertainty never permits deletion.
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class RdpPhysicalPath {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder output, uint length, uint flags);
  public static string Get(string path) {
    using (var handle = CreateFile(path, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new IOException("Cannot open path for verification");
      var output = new StringBuilder(32768);
      uint size = GetFinalPathNameByHandle(handle, output, (uint)output.Capacity, 1); // VOLUME_NAME_GUID
      if (size == 0 || size >= output.Capacity) throw new IOException("Cannot identify path volume");
      return output.ToString();
    }
  }
}
'@
  function Normalize-SafePath([string]$path) {
    if (-not $path -or $path -notmatch '^[A-Za-z]:\\') { throw 'Path is not a local absolute path' }
    $full = [IO.Path]::GetFullPath($path).TrimEnd('\')
    if ($full.Length -le 2) { throw 'Root path is unsafe' }
    $root = [IO.Path]::GetPathRoot($full)
    if ((New-Object IO.DriveInfo($root)).DriveType -ne [IO.DriveType]::Fixed) { throw 'Non-fixed volume' }
    # Examine every existing ancestor without following junctions/symlinks.
    $parts = $full.Substring($root.Length).Split('\')
    $current = $root
    $suffix = New-Object 'System.Collections.Generic.List[string]'
    $missing = $false
    foreach ($part in $parts) {
      if ($missing) { $suffix.Add($part); continue }
      $next = Join-Path $current $part
      try { $attr = [IO.File]::GetAttributes($next) }
      catch [IO.FileNotFoundException] { $missing = $true; $suffix.Add($part); continue }
      catch [IO.DirectoryNotFoundException] { $missing = $true; $suffix.Add($part); continue }
      if (($attr -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Reparse point in path' }
      $current = $next
    }
    # Volume GUID plus final physical path also detects SUBST drive aliases.
    $result = [RdpPhysicalPath]::Get($current).TrimEnd('\')
    foreach ($part in $suffix) { $result += '\' + $part }
    return $result.TrimEnd('\')
  }
  $install = Normalize-SafePath $env:RDP_INSTALL_DIR
  $data = Normalize-SafePath $env:RDP_INSTALL_DATA
  # The service XML may have been edited independently of the registry. Never
  # trust a single location if the two disagree or the XML cannot be parsed.
  $serviceXml = Join-Path ([IO.Path]::GetFullPath($env:RDP_INSTALL_DIR)) 'server\RDPManagerServer.xml'
  $xmlItem = $null
  try { $xmlItem = Get-Item -LiteralPath $serviceXml -Force -ErrorAction Stop }
  catch [System.Management.Automation.ItemNotFoundException] { }
  if ($null -ne $xmlItem) {
    $xml = New-Object System.Xml.XmlDocument
    $xml.XmlResolver = $null
    $xml.Load($serviceXml)
    $entries = @($xml.SelectNodes('/service/env[@name="RDP_MANAGER_DATA"]'))
    if ($entries.Count -ne 1) { throw 'Service data directory missing or ambiguous in XML' }
    $xmlPath = [Environment]::ExpandEnvironmentVariables($entries[0].GetAttribute('value'))
    if (-not $xmlPath -or $xmlPath.Contains('%')) { throw 'Cannot resolve service data path' }
    $actual = Normalize-SafePath $xmlPath
    if (-not $actual.Equals($data, [StringComparison]::OrdinalIgnoreCase)) { throw 'Service and registry data paths differ' }
  } elseif ([IO.File]::Exists((Join-Path (Split-Path -Parent $serviceXml) 'RDPManagerServer.exe'))) {
    throw 'Service executable exists without its configuration'
  }
  $cmp = [StringComparison]::OrdinalIgnoreCase
  if ($data.Equals($install, $cmp) -or $data.StartsWith($install + '\', $cmp) -or $install.StartsWith($data + '\', $cmp)) { throw 'Paths overlap' }
  $installPath = [IO.Path]::GetFullPath($env:RDP_INSTALL_DIR)
  if (-not [IO.Directory]::Exists($installPath)) { throw 'Install directory missing' }
  # A junction anywhere in the tree could direct recursive removal elsewhere.
  # Do not follow links; on any enumeration/permission failure keep everything.
  $pending = New-Object 'System.Collections.Generic.Stack[string]'
  $pending.Push($installPath)
  while ($pending.Count -gt 0) {
    $dir = $pending.Pop()
    foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($dir)) {
      $attr = [IO.File]::GetAttributes($entry)
      if (($attr -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Reparse point in install tree' }
      if (($attr -band [IO.FileAttributes]::Directory) -ne 0) { $pending.Push($entry) }
    }
  }
  [Console]::Out.WriteLine('SAFE')
} catch {
  [Console]::Out.WriteLine('KEEP')
}
