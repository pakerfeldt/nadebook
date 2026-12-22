$out = "$env:LOCALAPPDATA\Temp\cs2cap\clip.txt"
New-Item -ItemType Directory -Force (Split-Path $out) | Out-Null
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Clipboard]::GetText() | Set-Content -Encoding UTF8 $out
