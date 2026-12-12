$dest = Join-Path $env:APPDATA 'Adobe\CEP\extensions\com.sidecut.panel'
if (Test-Path $dest) { Remove-Item $dest -Recurse -Force; Write-Host 'Sidecut panel removed. Restart Premiere Pro.' } else { Write-Host 'Sidecut panel was not installed.' }
