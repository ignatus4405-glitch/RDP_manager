param([int]$ProcessId, [string]$Title)
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class DialogWindows {
  public delegate bool Callback(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Callback f, IntPtr p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint id);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
}
'@
$script:found = $false
$callback = [DialogWindows+Callback] {
  param($window, $unused)
  [uint32]$owner = 0
  [void][DialogWindows]::GetWindowThreadProcessId($window, [ref]$owner)
  if ($owner -eq $ProcessId -and [DialogWindows]::IsWindowVisible($window)) {
    $text = New-Object System.Text.StringBuilder 1024
    [void][DialogWindows]::GetWindowText($window, $text, $text.Capacity)
    if ($text.ToString() -eq $Title) { $script:found = $true }
  }
  return $true
}
[void][DialogWindows]::EnumWindows($callback, [IntPtr]::Zero)
if ($script:found) { exit 0 } else { exit 1 }
