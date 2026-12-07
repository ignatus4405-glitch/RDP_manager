# Runs in the disposable CI user's local desktop to read the application's
# native OLE clipboard provider, not the remote Windows RDP session.
param([string]$Reader, [string]$OutputPath)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Path $Reader
try { [RdpClipboardTestReader]::CopyFirstFile($OutputPath) }
catch {
  $formats = try { [System.Windows.Forms.Clipboard]::GetDataObject().GetFormats() -join ',' } catch { $_.Exception.Message }
  throw "Local OLE reader failed: $($_.Exception.Message); clipboard formats=$formats"
}
