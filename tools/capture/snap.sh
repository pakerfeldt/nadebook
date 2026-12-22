#!/bin/bash
# snap.sh <out.png> : capture CS2 window on the PC
. "$(dirname "$0")/../../.env.local"   # CS_PC, CS_PC_KEY: see .env.example
K=(-i "$CS_PC_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o LogLevel=ERROR)
timeout 60 ssh "${K[@]}" "$CS_PC" '
Remove-Item "$env:LOCALAPPDATA\Temp\cs2cap\cs2_*.png" -ErrorAction SilentlyContinue
$vbs = "$env:LOCALAPPDATA\Temp\cs2cap.vbs"
$a = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbs`""
$pr = New-ScheduledTaskPrincipal -UserId "$env:USERNAME" -LogonType Interactive
Register-ScheduledTask -TaskName "ClaudeCS2Cap" -Action $a -Principal $pr -Force | Out-Null
Start-ScheduledTask -TaskName "ClaudeCS2Cap"
$t=0; do { Start-Sleep -Milliseconds 500; $t++ } while ((Get-ScheduledTask -TaskName ClaudeCS2Cap).State -eq "Running" -and $t -lt 60)
Unregister-ScheduledTask -TaskName "ClaudeCS2Cap" -Confirm:$false' >/dev/null 2>&1
scp "${K[@]}" "$CS_PC":'AppData/Local/Temp/cs2cap/cs2_0_screen.png' "$1"
