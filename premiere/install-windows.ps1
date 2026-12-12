# Installs the Sidecut panel for Premiere Pro (current Windows user only).
# Run from this folder:  powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $env:APPDATA 'Adobe\CEP\extensions\com.sidecut.panel'
if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item (Join-Path $PSScriptRoot 'CSXS') $dest -Recurse
Copy-Item (Join-Path $PSScriptRoot 'host.jsx') $dest
Copy-Item (Join-Path $PSScriptRoot '.debug') $dest
foreach ($f in 'desk.html','common.js','native.js','base.css') { Copy-Item (Join-Path $repo $f) $dest }
Copy-Item (Join-Path $repo 'vendor') $dest -Recurse
Copy-Item (Join-Path $repo 'icons') $dest -Recurse
# Let Premiere load an unsigned panel (per-user setting, CEP 9 to 12).
foreach ($v in 9..12) {
  $key = "HKCU:\Software\Adobe\CSXS.$v"
  New-Item -Path $key -Force | Out-Null
  Set-ItemProperty -Path $key -Name 'PlayerDebugMode' -Value '1' -Type String
}
Write-Host "Sidecut panel installed to $dest"
Write-Host "Restart Premiere Pro, then open Window > Extensions > Sidecut."
