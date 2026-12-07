# Runs in the disposable CI user's local desktop to read the application's
# native OLE clipboard provider, not the remote Windows RDP session.
param([string]$Reader, [string]$OutputPath)
$ErrorActionPreference = 'Stop'
Add-Type -Path $Reader
[RdpClipboardTestReader]::CopyFirstFile($OutputPath)
