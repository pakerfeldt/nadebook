# Installs (or updates) the Nadebook capture program for this Windows user:
#   %LOCALAPPDATA%\Nadebook          the program, next to its settings and outbox (which are kept)
#   a Start menu shortcut             so it is easy to find (it does not start with Windows)
# Run it with "Install Nadebook.cmd". The program also runs it itself to update: -WaitPid <its own
# process id> -Quiet, from a freshly downloaded and checked copy.
param([int]$WaitPid = 0, [switch]$Quiet)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$src = $PSScriptRoot
$dest = Join-Path $env:LOCALAPPDATA 'Nadebook'
$version = try { 'v' + (Get-Content (Join-Path $src 'app.json') -Raw | ConvertFrom-Json).version } catch { '' }
try {
  if ($WaitPid) { Wait-Process -Id $WaitPid -Timeout 30 -ErrorAction SilentlyContinue }
  # Stop a copy that is still running (it only holds its window and the outbox; nothing is lost).
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*-File*nadebook.ps1*' } |
    ForEach-Object { Invoke-CimMethod -InputObject $_ -MethodName Terminate | Out-Null }
  New-Item -ItemType Directory -Force (Join-Path $dest 'cfg') | Out-Null
  foreach ($f in 'nadebook.ps1', 'recorder.cs', 'nadebook.vbs', 'nadebook.ico', 'app.json', 'spawns.json') { Copy-Item (Join-Path $src $f) $dest -Force }
  Remove-Item (Join-Path $dest 'cfg\*') -Force -ErrorAction SilentlyContinue
  Copy-Item (Join-Path $src 'cfg\*') (Join-Path $dest 'cfg') -Force
  Get-ChildItem $dest -File -Recurse -Include *.ps1, *.cs, *.vbs, *.ico, *.json, *.cfg | Unblock-File -ErrorAction SilentlyContinue

  $vbs = Join-Path $dest 'nadebook.vbs'
  $sh = New-Object -ComObject WScript.Shell
  $lnk = $sh.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Programs')) 'Nadebook.lnk'))
  $lnk.TargetPath = 'wscript.exe'; $lnk.Arguments = "`"$vbs`""; $lnk.WorkingDirectory = $dest
  $lnk.Description = 'Nadebook: record CS2 lineups'; $lnk.IconLocation = "$(Join-Path $dest 'nadebook.ico'),0"; $lnk.Save()
  # Versions before v5 also started with Windows: take that shortcut away.
  Remove-Item (Join-Path ([Environment]::GetFolderPath('Startup')) 'Nadebook.lnk') -Force -ErrorAction SilentlyContinue
  Start-Process wscript.exe -ArgumentList "`"$vbs`""
  if (-not $Quiet) {
    [void][Windows.Forms.MessageBox]::Show("Nadebook $version is installed and running.`n`nStart it from the Start menu when you want to record lineups.", 'Nadebook', 'OK', 'Information')
  }
} catch {
  $msg = "Installing Nadebook $version failed: $($_.Exception.Message)"
  Add-Content (Join-Path $env:TEMP 'nadebook-install.log') "$(Get-Date -Format s) $msg"
  if (-not $Quiet) { [void][Windows.Forms.MessageBox]::Show($msg, 'Nadebook', 'OK', 'Error') }
  exit 1
}
