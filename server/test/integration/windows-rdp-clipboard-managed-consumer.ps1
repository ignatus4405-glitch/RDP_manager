# Diagnostic only, in the disposable CI user's local Windows session.
param([string]$Reader, [string]$OutputPath)
$ErrorActionPreference = 'Stop'
Add-Type -Path $Reader
[RdpClipboardTestReader]::CopyFirstFile($OutputPath)
