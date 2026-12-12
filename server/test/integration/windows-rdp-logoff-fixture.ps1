# Disposable CI fixture only: log off sessions belonging to the temporary user.
param([Parameter(Mandatory=$true)][string]$UserName)
$ErrorActionPreference = 'Stop'
if (-not $env:CI -or -not $env:RUNNER_TEMP -or $UserName -ne 'rdps06ci') { throw 'Disposable RDP fixture required' }
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class FixtureSessions {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Session { public int Id; public IntPtr Station; public int State; }
    [DllImport("wtsapi32.dll", SetLastError=true, ExactSpelling=true)] static extern bool WTSEnumerateSessionsW(IntPtr server, int reserved, int version, out IntPtr sessions, out int count);
    [DllImport("wtsapi32.dll", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)] static extern bool WTSQuerySessionInformationW(IntPtr server, int id, int info, out IntPtr buffer, out int bytes);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr p);
    [DllImport("wtsapi32.dll", SetLastError=true)] static extern bool WTSLogoffSession(IntPtr server, int id, bool wait);
    public static int Logoff(string user) {
        IntPtr sessions; int count, loggedOff=0;
        if (!WTSEnumerateSessionsW(IntPtr.Zero,0,1,out sessions,out count)) throw new Win32Exception();
        try {
            int size=Marshal.SizeOf(typeof(Session));
            for(int i=0;i<count;i++) {
                Session s=(Session)Marshal.PtrToStructure(IntPtr.Add(sessions,i*size),typeof(Session));
                IntPtr buffer; int bytes;
                if (!WTSQuerySessionInformationW(IntPtr.Zero,s.Id,5,out buffer,out bytes)) throw new Win32Exception();
                string name;
                try { name=Marshal.PtrToStringUni(buffer); } finally { WTSFreeMemory(buffer); }
                if (!String.Equals(name,user,StringComparison.OrdinalIgnoreCase)) continue;
                if (!WTSLogoffSession(IntPtr.Zero,s.Id,true)) throw new Win32Exception();
                loggedOff++;
            }
        } finally { WTSFreeMemory(sessions); }
        return loggedOff;
    }
}
'@
$count = [FixtureSessions]::Logoff($UserName)
Write-Host "Logged off $count disposable RDP fixture session(s) before subsequent tests"
