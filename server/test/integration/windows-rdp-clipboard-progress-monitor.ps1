# Disposable CI console only: observe visible Explorer windows while a slow
# paste is underway. A missing marker is inconclusive, not a proof of no UI.
param([string]$WorkDir)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class ExplorerProgressProbe {
  public delegate bool Callback(IntPtr h, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback callback, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Callback callback, IntPtr data);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder name, int length);
  static string Class(IntPtr h) { var name = new StringBuilder(256); GetClassName(h, name, name.Capacity); return name.ToString(); }
  public static string Inspect(int[] ids) {
    var matches = new HashSet<uint>(); foreach (int id in ids) matches.Add((uint)id);
    bool explorer = false, operation = false, bar = false;
    EnumWindows((h, data) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!matches.Contains(pid) || !IsWindowVisible(h)) return true;
      string cls = Class(h);
      if (cls == "CabinetWClass" || cls == "ExploreWClass") explorer = true;
      if (cls == "OperationStatusWindow") {
        operation = true;
        EnumChildWindows(h, (child, unused) => {
          if (IsWindowVisible(child) && Class(child) == "msctls_progress32") bar = true;
          return true;
        }, IntPtr.Zero);
      }
      return true;
    }, IntPtr.Zero);
    return String.Format("explorer={0};operation={1};progressbar={2}", explorer, operation, bar);
  }
}
'@
$session = (Get-Process -Id $PID).SessionId
Set-Content -LiteralPath (Join-Path $WorkDir 'monitor-ready') -Value 'ready'
$everExplorer = $false; $everOperation = $false; $everBar = $false; $samples = 0
$deadline = [DateTime]::UtcNow.AddSeconds(150)
while ([DateTime]::UtcNow -lt $deadline -and -not (Test-Path -LiteralPath (Join-Path $WorkDir 'monitor-stop'))) {
  # Only observations between the keystroke and completed paste count.
  if ((Test-Path -LiteralPath (Join-Path $WorkDir 'progress-paste-start')) -and
      -not (Test-Path -LiteralPath (Join-Path $WorkDir 'progress-paste-finished'))) {
    $ids = @(Get-Process explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session } | ForEach-Object { $_.Id })
    $state = [ExplorerProgressProbe]::Inspect([int[]]$ids)
    $everExplorer = $everExplorer -or ($state -match 'explorer=True')
    $everOperation = $everOperation -or ($state -match 'operation=True')
    $everBar = $everBar -or ($state -match 'progressbar=True')
    $samples++
  }
  Start-Sleep -Milliseconds 200
}
Set-Content -LiteralPath (Join-Path $WorkDir 'monitor-result') -Value "explorer=$everExplorer;operation=$everOperation;progressbar=$everBar;samples=$samples"
