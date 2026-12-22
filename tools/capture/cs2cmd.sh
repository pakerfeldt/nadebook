#!/bin/bash
# usage: runcmd.sh "<cs2 console command>"   -> types it into CS2 on the PC, prints new console.log lines
. "$(dirname "$0")/../../.env.local"   # CS_PC, CS_PC_KEY: see .env.example
K=(-i "$CS_PC_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o LogLevel=ERROR)
printf '%s' "$1" | ssh "${K[@]}" "$CS_PC" '$input | Set-Content -NoNewline "$env:LOCALAPPDATA\Temp\cs2cmd.txt"'
timeout 90 ssh "${K[@]}" "$CS_PC" '
$l="C:\Program Files (x86)\Steam\steamapps\common\Counter-Strike Global Offensive\game\csgo\console.log"
$n=(Get-Content $l).Count
$vbs = "$env:LOCALAPPDATA\Temp\cs2cmd.vbs"
$a = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbs`""
$pr = New-ScheduledTaskPrincipal -UserId "$env:USERNAME" -LogonType Interactive
Register-ScheduledTask -TaskName "ClaudeCS2Cmd" -Action $a -Principal $pr -Force | Out-Null
Start-ScheduledTask -TaskName "ClaudeCS2Cmd"
$t=0; do { Start-Sleep -Milliseconds 300; $t++ } while ((Get-ScheduledTask -TaskName ClaudeCS2Cmd).State -eq "Running" -and $t -lt 100)
Unregister-ScheduledTask -TaskName "ClaudeCS2Cmd" -Confirm:$false
Start-Sleep -Milliseconds '"${WAIT_MS:-1500}"'
"--- cmd log"; Get-Content "$env:LOCALAPPDATA\Temp\cs2cmd.log" -Tail 1
"--- console"; Get-Content $l | Select-Object -Skip $n'
