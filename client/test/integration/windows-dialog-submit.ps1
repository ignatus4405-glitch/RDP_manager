# Disposable CI only: submit the prefilled value in the test prompt.
param([int]$ProcessId, [string]$Title)
$ErrorActionPreference='Stop'
if (-not $env:CI -or -not $env:RUNNER_TEMP -or $Title -ne (-join @(0x412,0x432,0x43e,0x434,0x20,0x43d,0x430,0x20,0x432,0x435,0x431,0x2d,0x441,0x430,0x439,0x442,0x435 | ForEach-Object {[char]$_}))) { throw 'Disposable fixture required' }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class PromptFocus {
 public delegate bool Callback(IntPtr h, IntPtr p);
 [DllImport("user32.dll")] public static extern bool EnumWindows(Callback f,IntPtr p);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint id);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h,StringBuilder text,int length);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$script:target=[IntPtr]::Zero
$callback=[PromptFocus+Callback]{param($h,$unused)
 [uint32]$owner=0;[void][PromptFocus]::GetWindowThreadProcessId($h,[ref]$owner)
 if($owner -eq $ProcessId -and [PromptFocus]::IsWindowVisible($h)){
  $text=New-Object System.Text.StringBuilder 1024;[void][PromptFocus]::GetWindowText($h,$text,$text.Capacity)
  if($text.ToString() -eq $Title){$script:target=$h}
 }
 return $true
}
[void][PromptFocus]::EnumWindows($callback,[IntPtr]::Zero)
if($script:target -eq [IntPtr]::Zero){throw 'Fixture prompt not visible'}
[void][PromptFocus]::SetForegroundWindow($script:target)
Start-Sleep -Milliseconds 500
if([PromptFocus]::GetForegroundWindow() -ne $script:target){throw 'Fixture prompt did not receive focus'}
[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
