# Nadebook capture program. Runs on the gaming PC inside the logged-in desktop session
# (as the scheduled task "NadebookWatch"). It connects to the lineup server the player sets up
# in its window (URL + app key) and sends its finished lineups there.
#
# Follows CS2's console.log (launch option -condebug) and reacts to the markers that
# nades.cfg prints ("Unknown command: csn_<action>"), to getpos output and to the server
# log lines CS2 echoes for each grenade throw (log on + sv_logecho 1).
#
# Output: %LOCALAPPDATA%\Nadebook\
#   status.json             live state, polled by the laptop
#   work\<id>\              screenshots of the lineup being recorded
#   ready\<id>~<n>\         outbox: a saved lineup or an update to it (lineup.json + new .png files), or its
#                           clip (clip.json + clip.mp4), uploaded to the server
#   clip\                   clips being recorded
#   imported\               uploaded, about to be removed; failed\: what the server refused, kept for 30 days
#   settings.json           CS2 folder, server URL and the app key (DPAPI-encrypted for this Windows user)

$ErrorActionPreference = 'Continue'
$root = Join-Path $env:LOCALAPPDATA 'Nadebook'
# This program's version: one whole number that goes up with every release (app.json next to it).
# The server says which one goes with it. Older "1.0.0"-style versions count as 0.
function Version-Number($v) { $s = "$v".Trim().TrimStart('v'); if ($s -match '^\d+$') { [int]$s } else { 0 } }
$appJson = try { Get-Content (Join-Path $PSScriptRoot 'app.json') -Raw | ConvertFrom-Json } catch { $null }
$APP_VERSION = Version-Number $appJson.version
# Where this program gets its updates: built in, and never changed by a server. See "updates" below.
$APP_SOURCE = "$($appJson.updates)".TrimEnd('/')
foreach ($d in 'work', 'ready', 'imported', 'clip') { New-Item -ItemType Directory -Force (Join-Path $root $d) | Out-Null }

# One watcher at a time.
$mutex = New-Object System.Threading.Mutex($false, 'Local\nadebook-watch')
if (-not $mutex.WaitOne(0)) { exit 0 }

Add-Type -AssemblyName System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Collections.Generic;
public class CsnWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint f);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int val, int size);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static IntPtr Largest(uint pid) {
    IntPtr best = IntPtr.Zero; long bestArea = 0;
    EnumWindows((h, x) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h)) { RECT r; GetWindowRect(h, out r); long a = (long)(r.R - r.L) * (r.B - r.T); if (a > bestArea) { bestArea = a; best = h; } }
      return true; }, IntPtr.Zero);
    return best;
  }
}
"@
[CsnWin]::SetProcessDPIAware() | Out-Null

function Save-Shot([string]$path) {
  $p = Get-Process cs2 -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $p) { return $false }
  $h = [CsnWin]::Largest([uint32]$p.Id)
  if ($h -eq [IntPtr]::Zero) { return $false }
  $r = New-Object CsnWin+RECT; [CsnWin]::GetWindowRect($h, [ref]$r) | Out-Null
  $w = $r.R - $r.L; $hh = $r.B - $r.T
  if ($w -le 0 -or $hh -le 0) { return $false }
  $bmp = New-Object System.Drawing.Bitmap $w, $hh
  $g = [System.Drawing.Graphics]::FromImage($bmp); $hdc = $g.GetHdc()
  $ok = [CsnWin]::PrintWindow($h, $hdc, 2)
  $g.ReleaseHdc($hdc); $g.Dispose()
  if ($ok) { $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png) }
  $bmp.Dispose()
  return $ok
}

# --- clips ----------------------------------------------------------------------------------
# A video from F5 until a second after the throw (recorder.cs). Without one everything else still works.
# When the throw takes long, it is only the last part: every 10 seconds another recording starts, and the
# oldest is dropped at 20. So two run at a time, and the throw is always in one of at least 10 seconds.
$script:recs = @()          # being recorded: @{ lineup; r; file; stopAt; drop }
$script:recNo = 0
$script:doneShown = $null   # the countdown as last drawn
$script:canFilm = $false
$script:filmError = ''      # said once, not after every F5
$REC_MAX = 20               # seconds before the throw, at most
$REC_NEXT = 10              # seconds until the next recording starts
$REC_GIVEUP = 180           # seconds without a throw

function Load-Recorder {
  Get-ChildItem (Join-Path $root 'clip') -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
  try {
    $fw = [Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory(); $wm = Join-Path $env:WINDIR 'System32\WinMetadata'
    $cp = New-Object CodeDom.Compiler.CompilerParameters
    $cp.GenerateInMemory = $true; $cp.CompilerOptions = '/optimize'
    $refs = @('System.Runtime.dll', 'System.Runtime.InteropServices.WindowsRuntime.dll' | ForEach-Object { Join-Path $fw $_ }) + @('Windows.Foundation.winmd', 'Windows.Graphics.winmd' | ForEach-Object { Join-Path $wm $_ })
    foreach ($x in @('System.dll') + $refs) { [void]$cp.ReferencedAssemblies.Add($x) }
    $res = (New-Object Microsoft.CSharp.CSharpCodeProvider).CompileAssemblyFromFile($cp, (Join-Path $PSScriptRoot 'recorder.cs'))
    if ($res.Errors.HasErrors) { throw "$($res.Errors[0])" }
    [void]$res.CompiledAssembly
    $script:canFilm = $true
  } catch { Film-Failed "$_" }
}

function Film-Failed([string]$why) {
  Add-Content (Join-Path $root 'watch.log') "$(Get-Date -Format o) no video: $why"
  $script:filmError = $why
}

function Start-Rec($c) {
  # A clip whose grenade is thrown runs to its end; one that never got a throw is started over.
  foreach ($x in $script:recs) { if (-not $x.stopAt) { Stop-Rec $x $true } }
  $c.filmFrom = Get-Date
  Add-Rec $c
}

function Add-Rec($c) {
  if (-not $script:canFilm) { return }
  $p = Get-Process cs2 -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $p) { return }
  $script:recNo++
  $x = @{ lineup = $c; r = (New-Object NbRecorder); file = (Join-Path $root "clip\$($c.id)-$script:recNo.mp4"); at = (Get-Date); stopAt = $null; drop = $false; next = $false }
  $x.r.Start([CsnWin]::Largest([uint32]$p.Id).ToInt64(), $x.file, 1080, 60, 10000000)
  $script:recs = @($script:recs) + $x
}

function Stop-Rec($x, [bool]$drop) { if ($drop) { $x.drop = $true }; $x.r.Stop() }

# The throw: its longest recording goes on for another second, the other one isn't needed.
function End-Rec($c) {
  $mine = @($script:recs | Where-Object { [object]::ReferenceEquals($_.lineup, $c) -and -not $_.drop -and -not $_.r.Finished })
  if (@($mine | Where-Object { $_.stopAt }).Count) { return }
  for ($i = 0; $i -lt $mine.Count; $i++) { if ($i) { Stop-Rec $mine[$i] $true } else { $mine[$i].stopAt = (Get-Date).AddSeconds(1) } }
}

function Drop-Clip($c) {
  foreach ($x in $script:recs) { if ([object]::ReferenceEquals($x.lineup, $c)) { Stop-Rec $x $true } }
  if ($c.clip) { Remove-Item -LiteralPath $c.clip -Force -ErrorAction SilentlyContinue; $c.clip = $null }
}

# From the timer: ends clips when it's time, and takes care of the finished ones.
function Rec-Tick {
  if (-not $script:recs.Count) { return }
  $now = Get-Date
  foreach ($x in @($script:recs)) {
    if (-not $x.r.Finished) {
      if ($x.stopAt) { if ($now -ge $x.stopAt) { Stop-Rec $x $false } }
      elseif (-not $x.drop) {
        $age = ($now - $x.at).TotalSeconds
        if (($now - $x.lineup.filmFrom).TotalSeconds -ge $REC_GIVEUP) { Stop-Rec $x $true; Say 'No video: waited too long. F5 starts over.' }
        elseif ($age -ge $REC_NEXT -and -not $x.next) { $x.next = $true; Add-Rec $x.lineup }
        elseif ($age -ge $REC_MAX) { Stop-Rec $x $true }
      }
      continue
    }
    $script:recs = @($script:recs | Where-Object { -not [object]::ReferenceEquals($_, $x) })
    if ($x.r.Error -and -not $x.drop) {
      $new = -not $script:filmError
      Film-Failed "$($x.r.Error) [$($x.r.Tried)]"
      if ($new) { Say 'No video: could not record CS2.' }
    }
    if ($x.drop -or $x.r.Error) { Remove-Item -LiteralPath $x.file -Force -ErrorAction SilentlyContinue; continue }
    $x.lineup.clip = $x.file
    if ($x.lineup.saved) { Publish-Clip $x.lineup }      # otherwise when the grenade lands
  }
}

# Into the outbox, after the lineup itself.
function Publish-Clip($c) {
  if (-not $c.clip) { return }
  $c.n++
  $stage = Join-Path $root "work\$($c.id)~$($c.n)"
  New-Item -ItemType Directory -Force $stage | Out-Null
  Move-Item -Force -LiteralPath $c.clip (Join-Path $stage 'clip.mp4')
  $c.clip = $null
  [IO.File]::WriteAllText((Join-Path $stage 'clip.json'), (@{ id = $c.id; map = $c.map } | ConvertTo-Json))
  Move-Item -Force $stage (Join-Path $root "ready\$($c.id)~$($c.n)")
}

$styles = 'regular', 'crouch', 'walk', 'run', 'jump', 'crouchjump', 'walkjump', 'runjump'
$nadeTypes = @{ smokegrenade = 'smoke'; flashbang = 'flash'; hegrenade = 'he'; molotov = 'molotov'; incgrenade = 'incendiary'; decoy = 'decoy' }
$inv = [Globalization.CultureInfo]::InvariantCulture

$state = @{
  map = $null; side = $null; lastPos = $null
  cur = $null          # lineup being recorded (or just saved, while F7 and F8 can still change it)
  style = 'regular'
  message = 'Type nade_capture_on in the CS2 console.'
  lastSaved = $null
  seq = 0
}

function Write-Status {
  $c = $state.cur
  $s = [ordered]@{
    updated   = (Get-Date).ToString('o')
    map       = $state.map
    side      = $state.side
    style     = $state.style
    message   = $state.message
    seq       = $state.seq
    lastSaved = $state.lastSaved
    recording = $null
    scripts   = $script:inst.state
    capture   = [bool]$script:capOn
  }
  if ($c) {
    $s.recording = [ordered]@{
      id = $c.id; map = $c.map; side = $c.side; type = $c.type
      position = [bool]$c.position; aim = [bool]$c.aim; landed = [bool]$c.to; saved = [bool]$c.saved; result = [bool]$c.result
    }
  }
  $script:statusObj = $s
  $json = $s | ConvertTo-Json -Depth 5
  $tmp = Join-Path $root 'status.tmp'
  [IO.File]::WriteAllText($tmp, $json)
  Move-Item -Force $tmp (Join-Path $root 'status.json')
  if (Get-Command Update-Ui -ErrorAction SilentlyContinue) { Update-Ui }
}

function Say([string]$m) { $state.message = $m; $state.seq++; Write-Status }

function Num([string]$s) { [double]::Parse($s, $inv) }

# --- finding CS2 and installing the cfg files -----------------------------------------------
# The cfg files ship next to this script (cfg\). They are copied into CS2's cfg folder, and
# autoexec.cfg gets one line (exec nade_capture) so nade_capture_on / _off exist in every session.
$cfgSrc = Join-Path $root 'cfg'
$settingsFile = Join-Path $root 'settings.json'
$script:settings = @{ cs2 = $null; server = $null; serverName = $null; secret = $null; keepApp = $null }
if (Test-Path $settingsFile) {
  try { $j = [IO.File]::ReadAllText($settingsFile) | ConvertFrom-Json; foreach ($k in @($script:settings.Keys)) { if ($j.$k) { $script:settings[$k] = [string]$j.$k } } } catch { }
}
function Save-Settings {
  $o = [ordered]@{ cs2 = $script:settings.cs2; server = $script:settings.server; serverName = $script:settings.serverName; secret = $script:settings.secret; keepApp = $script:settings.keepApp }
  [IO.File]::WriteAllText($settingsFile, ($o | ConvertTo-Json))
}
$script:cs2Root = $null
$script:cs2Cfg = $null
$noLog = Join-Path $root 'no-cs2-yet.log'   # placeholder until CS2 is found
$logFile = $noLog

function Steam-Dir {
  $p = (Get-ItemProperty 'HKCU:\Software\Valve\Steam' -ErrorAction SilentlyContinue).SteamPath
  if (-not $p) { $p = (Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Valve\Steam' -ErrorAction SilentlyContinue).InstallPath }
  if ($p) { return ($p -replace '/', '\') }
  if ($script:cs2Root -and $script:cs2Root -match '^(.*)\\steamapps\\common\\') { return $Matches[1] }
  return 'C:\Program Files (x86)\Steam'
}

function Test-Cs2Root([string]$r) { $r -and (Test-Path -LiteralPath (Join-Path $r 'game\csgo\gameinfo.gi')) }

# Accepts the CS2 folder itself, a folder inside it, a Steam library or the Steam folder.
function Resolve-Cs2Root([string]$p) {
  if (-not $p) { return $null }
  $d = $p.TrimEnd('\')
  for ($i = 0; $i -lt 5 -and $d; $i++) {
    if (Test-Cs2Root $d) { return $d }
    $c = Join-Path $d 'steamapps\common\Counter-Strike Global Offensive'; if (Test-Cs2Root $c) { return $c }
    $c = Join-Path $d 'common\Counter-Strike Global Offensive'; if (Test-Cs2Root $c) { return $c }
    $d = Split-Path $d
  }
  return $null
}

function Find-Cs2 {
  if (Test-Cs2Root $script:settings.cs2) { return $script:settings.cs2 }
  $p = Get-Process cs2 -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($p -and $p.Path) { $r = Resolve-Cs2Root (Split-Path $p.Path); if ($r) { return $r } }
  $steam = Steam-Dir
  $libs = @($steam)
  $vdf = Join-Path $steam 'steamapps\libraryfolders.vdf'
  if (Test-Path -LiteralPath $vdf) {
    foreach ($l in [IO.File]::ReadAllLines($vdf)) { if ($l -match '^\s*"path"\s+"([^"]+)"') { $libs += ($Matches[1] -replace '\\\\', '\') } }
  }
  foreach ($lib in ($libs | Select-Object -Unique)) {
    $c = Join-Path $lib 'steamapps\common\Counter-Strike Global Offensive'
    if (Test-Cs2Root $c) { return $c }
  }
  return $null
}

function Ask-Cs2 {
  $dlg = New-Object Windows.Forms.FolderBrowserDialog
  $dlg.Description = 'Where is Counter-Strike 2 installed? Pick the "Counter-Strike Global Offensive" folder (in Steam\steamapps\common), or your Steam library folder.'
  $dlg.ShowNewFolderButton = $false
  if (Test-Path 'C:\Program Files (x86)\Steam') { $dlg.SelectedPath = 'C:\Program Files (x86)\Steam' }
  while ($true) {
    if ($dlg.ShowDialog($form) -ne 'OK') { return $false }
    $r = Resolve-Cs2Root $dlg.SelectedPath
    if ($r) { Set-Cs2 $r; return $true }
    [void][Windows.Forms.MessageBox]::Show($form, "Counter-Strike 2 was not found in:`n$($dlg.SelectedPath)`n`nPick the folder called ""Counter-Strike Global Offensive"" (it has a ""game"" folder inside).", 'Nadebook', 'OK', 'Warning')
  }
}

function Set-Cs2([string]$r) {
  $script:cs2Root = $r
  $script:cs2Cfg = Join-Path $r 'game\csgo\cfg'
  $script:logFile = Join-Path $r 'game\csgo\console.log'
  $script:pos = if (Test-Path -LiteralPath $script:logFile) { (Get-Item -LiteralPath $script:logFile).Length } else { 0L }
  $script:buf = ''
  if ($script:settings.cs2 -ne $r) {
    $script:settings.cs2 = $r
    Save-Settings
  }
  if (Get-Command Check-Install -ErrorAction SilentlyContinue) { Check-Install }
  if (Get-Command Update-Ui -ErrorAction SilentlyContinue) { Update-Ui }
}

# The app ships its cfg files with manifest.json (a SHA-256 hash per file). Installed files are
# compared with it and with installed.json (what this app last wrote into CS2):
#   ok        same as the app's version
#   missing   not in CS2's cfg folder (or the autoexec.cfg line is missing)
#   outdated  still what the app wrote earlier, and the app has a newer version
#   modified  changed since the app wrote it (by the player): Re-install replaces it and keeps a .bak copy
# None of these are written into CS2 unless the player clicks Install / Update / Re-install. (Two small files
# are kept up to date without asking: nade_capture_restore.cfg and nade_capture_crosshair.cfg.)
$manifestFile = Join-Path $cfgSrc 'manifest.json'
$installedFile = Join-Path $root 'installed.json'
$script:inst = @{ state = 'unknown'; files = @{}; autoexec = $false; version = ''; record = @{}; checked = [datetime]::MinValue }
if (Test-Path $installedFile) {
  try { $j = [IO.File]::ReadAllText($installedFile) | ConvertFrom-Json; foreach ($pr in $j.files.PSObject.Properties) { $script:inst.record[$pr.Name] = [string]$pr.Value } } catch { }
}
$autoexecLine = '(?m)^\s*exec\s+"?nade_capture"?\s*(//.*)?$'

function Sha256File([string]$p) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { -join ($sha.ComputeHash([IO.File]::ReadAllBytes($p)) | ForEach-Object { $_.ToString('x2') }) } finally { $sha.Dispose() }
}

function Save-InstallRecord {
  $o = [ordered]@{ cs2 = $script:cs2Root; files = $script:inst.record }
  [IO.File]::WriteAllText($installedFile, ($o | ConvertTo-Json -Depth 4))
}

# name -> hash of the version this app ships
function Bundle-Hashes {
  $m = $null
  if (Test-Path $manifestFile) { try { $m = [IO.File]::ReadAllText($manifestFile) | ConvertFrom-Json } catch { } }
  $script:inst.version = if ($m -and $m.version) { [string]$m.version } else { '' }
  $out = [ordered]@{}
  foreach ($f in Get-ChildItem (Join-Path $cfgSrc '*.cfg') -ErrorAction SilentlyContinue | Sort-Object Name) {
    $h = Sha256File $f.FullName
    $want = if ($m -and $m.files.($f.Name)) { [string]$m.files.($f.Name) } else { $h }
    if ($want -ne $h) { Add-Content (Join-Path $root 'watch.log') "$(Get-Date -Format o) $($f.Name) does not match manifest.json; using the file as shipped" }
    $out[$f.Name] = $h
  }
  $out
}

function Check-Install {
  $script:inst.checked = Get-Date
  $prev = $script:inst.state
  if (-not $script:cs2Cfg) { $script:inst.state = 'unknown'; $script:inst.files = @{} }
  else {
    $files = @{}; $recordChanged = $false
    foreach ($e in (Bundle-Hashes).GetEnumerator()) {
      $dst = Join-Path $script:cs2Cfg $e.Key
      if (-not (Test-Path -LiteralPath $dst)) { $files[$e.Key] = 'missing'; continue }
      $h = Sha256File $dst
      if ($h -eq $e.Value) {
        $files[$e.Key] = 'ok'
        if ($script:inst.record[$e.Key] -ne $h) { $script:inst.record[$e.Key] = $h; $recordChanged = $true }
      }
      elseif ($script:inst.record[$e.Key] -eq $h) { $files[$e.Key] = 'outdated' }
      else { $files[$e.Key] = 'modified' }
    }
    if ($recordChanged) { Save-InstallRecord }
    $auto = Join-Path $script:cs2Cfg 'autoexec.cfg'
    $script:inst.autoexec = (Test-Path -LiteralPath $auto) -and ([IO.File]::ReadAllText($auto) -match $autoexecLine)
    $script:inst.files = $files
    $v = @($files.Values)
    $script:inst.state = if ($v -contains 'modified') { 'modified' }
                         elseif (($v -contains 'missing') -or -not $script:inst.autoexec) { 'missing' }
                         elseif ($v -contains 'outdated') { 'outdated' }
                         else { 'ok' }
  }
  if (Get-Command Sync-Crosshair -ErrorAction SilentlyContinue) { Sync-Crosshair }
  if ($prev -ne $script:inst.state) {
    Write-Status
    if (Get-Command Update-Ui -ErrorAction SilentlyContinue) { Update-Ui }
  }
}

function Modified-Files { @($script:inst.files.GetEnumerator() | Where-Object { $_.Value -eq 'modified' } | ForEach-Object Key | Sort-Object) }

# Only ever called from the Install / Update / Re-install button.
function Install-Cfg {
  if (-not $script:cs2Cfg) { return }
  try {
    New-Item -ItemType Directory -Force $script:cs2Cfg | Out-Null
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backups = @()
    foreach ($e in (Bundle-Hashes).GetEnumerator()) {
      $dst = Join-Path $script:cs2Cfg $e.Key
      if ($script:inst.files[$e.Key] -eq 'ok') { continue }
      if ($script:inst.files[$e.Key] -eq 'modified') {
        $bak = "$dst.$stamp.bak"; Copy-Item -LiteralPath $dst $bak -Force; $backups += (Split-Path $bak -Leaf)
      }
      [IO.File]::WriteAllBytes($dst, [IO.File]::ReadAllBytes((Join-Path $cfgSrc $e.Key)))
      $script:inst.record[$e.Key] = $e.Value
    }
    Save-InstallRecord
    # Files from before the rename to nade_capture.
    foreach ($old in 'nades.cfg', 'nades_look.cfg', 'nades_restore.cfg') { Remove-Item -LiteralPath (Join-Path $script:cs2Cfg $old) -ErrorAction SilentlyContinue }
    # One line at the end of autoexec.cfg (CS2 runs it at startup). The rest of the file is left alone.
    $auto = Join-Path $script:cs2Cfg 'autoexec.cfg'
    $text = if (Test-Path -LiteralPath $auto) { [IO.File]::ReadAllText($auto) } else { '' }
    $addedLine = $text -notmatch $autoexecLine
    if ($addedLine) {
      $add = "// Nadebook capture (added by the capture program): makes nade_capture_on / nade_capture_off available`r`nexec nade_capture`r`n"
      if ($text -and -not $text.EndsWith("`n")) { $add = "`r`n" + $add }
      [IO.File]::AppendAllText($auto, $add)
    }
    if ($script:look.values.Count -gt 0) { Write-RestoreCfg }
    Sync-Crosshair
    Check-Install
    $m = 'CS2 scripts installed.'
    if ($backups) { $m += " Your version was kept as $($backups -join ', ')." }
    if ($addedLine -and (Get-Process cs2 -ErrorAction SilentlyContinue)) { $m += ' Type exec nade_capture once in CS2.' }
    Say $m
  } catch {
    Add-Content (Join-Path $root 'watch.log') "$(Get-Date -Format o) install: $_"
    Say "Install failed: $_"
  }
}

# The button. Re-install over changed files happens straight away: Install-Cfg keeps a .bak copy.
function Install-Clicked { Check-Install; Install-Cfg }

# --- practice look: save and restore the player's own crosshair, HUD setting and keys -------
# nade_capture_on runs host_writeconfig and prints csn_saveuser before it changes anything,
# so the settings files on disk still hold the player's own values at that point.
$lookFile = Join-Path $root 'look.json'
$lookVars = @(
  'cl_teamcounter_playercount_instead_of_avatars',
  'cl_crosshairstyle', 'cl_crosshaircolor_r', 'cl_crosshaircolor_g', 'cl_crosshaircolor_b', 'cl_crosshaircolor_a',
  'cl_crosshairalpha', 'cl_crosshairdot', 'cl_crosshair_drawoutline',
  'cl_crosshairoutline_r', 'cl_crosshairoutline_g', 'cl_crosshairoutline_b', 'cl_crosshairoutline_a',
  'cl_crosshairsize', 'cl_crosshairthickness', 'cl_crosshair_gap', 'cl_crosshair_length', 'cl_crosshair_thickness',
  'cl_crosshair_t', 'cl_crosshair_recoil', 'cl_crosshair_screen_height', 'cl_crosshair_dynamic_spread_limit',
  'cl_crosshair_dynamic_splitdist', 'cl_crosshair_dynamic_splitalpha_innermod', 'cl_crosshair_dynamic_splitalpha_outermod',
  'cl_crosshair_dynamic_maxdist_splitratio')
$lookKeys = @('F5', 'F6', 'F7', 'F8', 'F9', 'F10')
# The HUD setting is in another settings file than the crosshair. When a file leaves a setting out, it
# has this value.
$hudVar = 'cl_teamcounter_playercount_instead_of_avatars'
$hudDefault = 'false'
# In look.binds: '' = the key does nothing; $STANDARD_KEY = CS2's own standard for that key (CS2's
# settings file only lists keys that differ from it).
$STANDARD_KEY = '(standard)'
$script:look = @{ on = $false; values = @{}; binds = @{}; applied = @(); earlier = @(); oldKeys = $false; stoppedAt = $null }
if (Test-Path $lookFile) {
  try {
    $j = [IO.File]::ReadAllText($lookFile) | ConvertFrom-Json
    $script:look.on = [bool]$j.on
    foreach ($pr in $j.values.PSObject.Properties) { $script:look.values[$pr.Name] = [string]$pr.Value }
    if ($j.binds) { foreach ($pr in $j.binds.PSObject.Properties) { $script:look.binds[$pr.Name] = [string]$pr.Value } }
    $script:look.applied = @($j.applied | Where-Object { $_ })
    $script:look.earlier = @($j.earlier | Where-Object { $_ })
    $script:look.oldKeys = [bool]$j.oldKeys
    if (-not $j.format) {
      # Before v13, '' was also saved for a key on its standard setting, and nade_capture_off then
      # cleared it. Give those their standard back.
      foreach ($k in @($script:look.binds.Keys)) {
        if ($script:look.binds[$k] -eq '') { $script:look.binds[$k] = $STANDARD_KEY; $script:look.oldKeys = $true }
        elseif ($script:look.binds[$k] -eq '<unbound>') { $script:look.binds[$k] = '' }
      }
    }
  } catch { }
}

function Save-LookState {
  $o = [ordered]@{ format = 2; on = $script:look.on; values = $script:look.values; binds = $script:look.binds; applied = @($script:look.applied); earlier = @($script:look.earlier); oldKeys = $script:look.oldKeys }
  [IO.File]::WriteAllText($lookFile, ($o | ConvertTo-Json -Depth 4))
}

function User-Vcfg([string]$name) {
  Get-ChildItem (Join-Path (Steam-Dir) "userdata\*\730\local\cfg\$name") -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
}

function Read-Vcfg([string]$path) {
  $vals = @{}
  foreach ($l in [IO.File]::ReadAllLines($path)) {
    if ($l -match '^\s*"([^"]+)"\s+"([^"]*)"\s*$') { $vals[$Matches[1]] = $Matches[2] }
  }
  $vals
}

# CS2's standard command for a key, or ''.
function Standard-Bind([string]$key) {
  if (-not $script:cs2Cfg) { return '' }
  $f = Join-Path $script:cs2Cfg 'user_keys_default.vcfg'
  if (-not (Test-Path -LiteralPath $f)) { return '' }
  [string](Read-Vcfg $f)[$key]
}

# --- the practice crosshair: chosen by the server's admin ---
# The server sends numbers and on/off values with its ping. They are checked here, and the CS2 commands
# are written here: a server can never get a command of its own into the game.
$crossFile = Join-Path $root 'crosshair.json'
# Lowest and highest value of each, the same as LIMITS in server/src/crosshair.rs.
$crossLimits = [ordered]@{
  r = 0, 255; g = 0, 255; b = 0, 255; a = 0, 255; gap = -3840, 3840; length = 0, 255; thickness = 0, 32; outline = 0, 2; style = 0, 9
  outlineR = 0, 255; outlineG = 0, 255; outlineB = 0, 255; outlineA = 0, 255
  spreadLimit = 0, 255; splitDistance = 0, 127; splitInner = 0, 100; splitOuter = 30, 100; splitRatio = 0, 100; screenHeight = 240, 65535
}

# The crosshair with only known, checked values, or $null.
function Clean-Crosshair($o) {
  if (-not $o) { return $null }
  $out = [ordered]@{}
  foreach ($k in $crossLimits.Keys) {
    $n = $o.$k
    if (-not ($n -is [int] -or $n -is [long]) -or $n -lt $crossLimits[$k][0] -or $n -gt $crossLimits[$k][1]) { return $null }
    $out[$k] = [int]$n
  }
  foreach ($k in 'dot', 'tShape', 'recoil') { if ($o.$k -isnot [bool]) { return $null }; $out[$k] = $o.$k }
  $out
}

# The settings a crosshair changes, as CS2 console values.
function Cross-Vars($c) {
  $part = { param($n) ([int]$n / 100).ToString($inv) }
  [ordered]@{
    cl_crosshaircolor_r = $c.r; cl_crosshaircolor_g = $c.g; cl_crosshaircolor_b = $c.b
    cl_crosshair_gap = $c.gap; cl_crosshair_length = $c.length; cl_crosshair_thickness = $c.thickness
    cl_crosshairdot = [int]$c.dot; cl_crosshair_drawoutline = [int]$c.outline
    # New ones go last: look.applied has shorter lists from before they were added.
    cl_crosshairstyle = $c.style; cl_crosshaircolor_a = $c.a; cl_crosshair_t = [int]$c.tShape; cl_crosshair_recoil = [int]$c.recoil
    cl_crosshairoutline_r = $c.outlineR; cl_crosshairoutline_g = $c.outlineG; cl_crosshairoutline_b = $c.outlineB; cl_crosshairoutline_a = $c.outlineA
    cl_crosshair_screen_height = $c.screenHeight; cl_crosshair_dynamic_spread_limit = $c.spreadLimit; cl_crosshair_dynamic_splitdist = $c.splitDistance
    cl_crosshair_dynamic_splitalpha_innermod = & $part $c.splitInner; cl_crosshair_dynamic_splitalpha_outermod = & $part $c.splitOuter
    cl_crosshair_dynamic_maxdist_splitratio = & $part $c.splitRatio
  }
}
function Cross-Key($c) { (Cross-Vars $c).Values -join ' ' }

$script:cross = $null      # this server's crosshair; $null = the standard one in nade_capture_look.cfg
if (Test-Path $crossFile) { try { $script:cross = Clean-Crosshair ([IO.File]::ReadAllText($crossFile) | ConvertFrom-Json) } catch { } }

# Practice crosshairs this program may have put on: the standard ones of every version, and the ones
# from servers (look.applied).
$crossStandard = [ordered]@{
  r = 255; g = 166; b = 26; a = 255; gap = 14; length = 12; thickness = 2; outline = 1; style = 4
  outlineR = 0; outlineG = 0; outlineB = 0; outlineA = 255
  spreadLimit = 255; splitDistance = 3; splitInner = 100; splitOuter = 30; splitRatio = 0; screenHeight = 1080
  dot = $false; tShape = $false; recoil = $false
}
$crossKnown = @('255 166 26 14 12 2 0 1', '255 166 26 14 12 4 0 1', '255 166 26 14 12 2 0 2', '255 0 255 14 12 2 0 1', '255 0 255 -1 14 2 1 1', '255 0 255 7 14 2 0 1')

# CS2 converts these to the player's screen when a crosshair was made for another screen height, and
# then saves the converted, rounded values.
$crossMax = @{ cl_crosshair_gap = 3840; cl_crosshair_length = 255; cl_crosshair_thickness = 32; cl_crosshair_dynamic_spread_limit = 255; cl_crosshair_dynamic_splitdist = 127 }
$crossPixels = @($crossMax.Keys)

# Whether CS2's settings hold one of our crosshairs, and not the player's own.
function Is-PracticeCross([hashtable]$v) {
  $names = @((Cross-Vars $crossStandard).Keys)
  $hi = [array]::IndexOf($names, 'cl_crosshair_screen_height')
  $height = 0.0
  if ($v.ContainsKey('cl_crosshair_screen_height')) { [void][double]::TryParse($v['cl_crosshair_screen_height'], [Globalization.NumberStyles]::Float, $inv, [ref]$height) }
  foreach ($key in @($crossKnown) + @($script:look.applied)) {
    $want = $key -split ' '
    $made = if ($want.Count -gt $hi) { Num $want[$hi] } else { 1080 }
    $scales = @(1.0); if ($height -gt 0 -and $height -ne $made) { $scales += $height / $made }
    foreach ($scale in $scales) {
      $seen = 0; $same = $true
      for ($i = 0; $i -lt $names.Count -and $i -lt $want.Count; $i++) {
        if (-not $v.ContainsKey($names[$i])) { continue }     # left out by CS2: can't tell, look at the others
        if ($scale -ne 1 -and $i -eq $hi) { continue }
        $seen++
        $have = $v[$names[$i]] -replace '^true$', '1' -replace '^false$', '0'
        $n = 0.0; $w = Num $want[$i]; $slack = 0.001
        if ($scale -ne 1 -and $crossPixels -contains $names[$i]) { $w = [Math]::Min($w * $scale, $crossMax[$names[$i]]); $slack = 1.001 }
        if (-not [double]::TryParse($have, [Globalization.NumberStyles]::Float, $inv, [ref]$n) -or [Math]::Abs($n - $w) -gt $slack) { $same = $false; break }
      }
      if ($same -and $seen -ge 3) { return $true }
    }
  }
  return $false
}

# Keeps nade_capture_crosshair.cfg in CS2's cfg folder as the server wants it. Only once the player has
# installed the scripts, which load it.
function Sync-Crosshair {
  if (-not $script:cross -or -not $script:cs2Cfg) { return }
  if (-not (Test-Path -LiteralPath (Join-Path $script:cs2Cfg 'nade_capture_look.cfg'))) { return }
  $lines = @('// Written by the Nadebook capture program: the practice crosshair of the server it is connected to.',
             '// It is kept up to date by itself, so changes made here are lost.')
  $vars = Cross-Vars $script:cross
  foreach ($n in $vars.Keys) { $lines += "$n $($vars[$n])" }
  $text = ($lines -join "`r`n") + "`r`n"
  $dst = Join-Path $script:cs2Cfg 'nade_capture_crosshair.cfg'
  # Remember it before CS2 can load it.
  $key = Cross-Key $script:cross
  if ($script:look.applied -notcontains $key) { $script:look.applied = @(@($script:look.applied) + $key | Select-Object -Last 20); Save-LookState }
  if (-not (Test-Path -LiteralPath $dst) -or [IO.File]::ReadAllText($dst) -ne $text) { [IO.File]::WriteAllText($dst, $text) }
}

# From the server's ping. A server from before this setting sends nothing: the standard one then.
function Take-Crosshair($o) {
  $new = Clean-Crosshair $o
  if (-not $new) { $new = $crossStandard }
  if ($script:cross -and (Cross-Key $script:cross) -eq (Cross-Key $new)) { return }
  $script:cross = $new
  [IO.File]::WriteAllText($crossFile, ($new | ConvertTo-Json))
  Sync-Crosshair
  if ($script:capOn) { Say 'New practice crosshair: type nade_capture_on to see it.' }
}

function Is-OurBind([string]$v) { $v -match '^(nades_|nade_capture_)' }

function Write-RestoreCfg {
  if (-not $script:cs2Cfg) { return }
  $lines = @('// Written by the Nadebook capture program: your own crosshair, HUD setting and F5-F10 binds.',
             '// nade_capture_off (exec nade_capture_restore) puts them back.')
  foreach ($n in $lookVars) { if ($script:look.values.ContainsKey($n)) { $lines += "$n `"$($script:look.values[$n])`"" } }
  foreach ($k in $lookKeys) {
    if (-not $script:look.binds.ContainsKey($k)) { continue }
    $b = $script:look.binds[$k]
    if ($b -eq $STANDARD_KEY) { $b = Standard-Bind $k }
    if ($b) { $lines += "bind $k `"$b`"" } else { $lines += "unbind $k" }
  }
  $lines += 'sv_ignoregrenaderadio 0'   # nade_capture_on turns the grenade messages in the chat off
  $lines += 'csn_look_off'
  [IO.File]::WriteAllLines((Join-Path $script:cs2Cfg 'nade_capture_restore.cfg'), $lines)
}

# Whether what CS2 has now is (partly) the practice look. One sign is enough: a crosshair we don't recognise
# says nothing when the keys are still ours.
function Is-PracticeOn([hashtable]$v, [hashtable]$keys) {
  if ($script:capOn) { return $true }
  foreach ($k in $lookKeys) { if ($keys.ContainsKey($k) -and (Is-OurBind $keys[$k])) { return $true } }
  Is-PracticeCross $v
}

function Look-Text([hashtable]$h) { @($lookVars | Where-Object { $h.ContainsKey($_) } | ForEach-Object { "$_ $($h[$_])" }) -join '; ' }

# Saves the player's crosshair, HUD setting and keys: all of it, or nothing when the practice look is on already.
function Save-UserLook {
  $f = User-Vcfg 'cs2_user_convars_0_slot0.vcfg'
  if (-not $f) { Say 'CS2 settings not found: your crosshair was not saved.'; return }
  $v = Read-Vcfg $f.FullName
  $kf = User-Vcfg 'cs2_user_keys_0_slot0.vcfg'
  $kv = if ($kf) { Read-Vcfg $kf.FullName } else { @{} }
  if (Is-PracticeOn $v $kv) {
    # Keys never saved before: ours can't be the player's, so CS2's standard.
    foreach ($k in $lookKeys) {
      if ($kf -and -not $script:look.binds.ContainsKey($k)) { $script:look.binds[$k] = if ($kv.ContainsKey($k) -and -not (Is-OurBind $kv[$k])) { $kv[$k] -replace '^<unbound>$', '' } else { $STANDARD_KEY } }
    }
    # Settings an older version didn't save, because its practice look didn't change them.
    if ($script:look.values.Count) { foreach ($n in $lookVars) { if ($n -ne $hudVar -and -not $script:look.values.ContainsKey($n) -and $v.ContainsKey($n)) { $script:look.values[$n] = $v[$n] } } }
    else { Say 'The practice crosshair was already on: yours could not be saved.' }
  } else {
    $vals = @{}
    foreach ($n in $lookVars) { if ($n -ne $hudVar -and $v.ContainsKey($n)) { $vals[$n] = $v[$n] } }
    $mf = User-Vcfg 'cs2_machine_convars.vcfg'
    $hud = if ($mf) { (Read-Vcfg $mf.FullName)[$hudVar] } else { $null }
    $vals[$hudVar] = if ($hud) { $hud } else { $hudDefault }
    # The last few it replaces are kept, for "Older" in the details.
    $old = Look-Text $script:look.values
    if ($old -and $old -ne (Look-Text $vals)) { $script:look.earlier = @(@($script:look.earlier | Where-Object { $_ -ne $old }) + $old | Select-Object -Last 5) }
    $script:look.values = $vals
    if ($kf) {
      foreach ($k in $lookKeys) {
        $b = if ($kv.ContainsKey($k)) { $kv[$k] } else { $STANDARD_KEY }
        if ($b -eq '<unbound>') { $b = '' }
        # Cleared by an older version of this program, not by the player.
        if ($b -eq '' -and $script:look.oldKeys -and $script:look.binds[$k] -eq $STANDARD_KEY) { continue }
        $script:look.binds[$k] = $b
      }
      $script:look.oldKeys = $false
    }
  }
  Write-RestoreCfg
  $script:look.on = $true
  Save-LookState
  Write-Status
}

# Takes the copy saved before this one as the player's own. Again: the one before that, and so on, round and round.
function Use-OlderLook {
  $all = @($script:look.earlier)
  if (-not $all.Count) { return }
  $vals = @{}
  foreach ($p in $all[-1] -split '; ') { $n, $x = $p -split ' ', 2; if ($lookVars -contains $n) { $vals[$n] = $x } }
  $now = Look-Text $script:look.values
  $script:look.earlier = @(@($now) + @($all | Select-Object -SkipLast 1) | Where-Object { $_ })
  $script:look.values = $vals
  Write-RestoreCfg
  Save-LookState
  if (Get-Process cs2 -ErrorAction SilentlyContinue) { Say 'Type nade_capture_off in CS2 to use it.' }
  else { Restore-VcfgAfterExit; Say 'Start CS2 to see it.' }
}

# Changes these settings in one of CS2's settings files. $STANDARD_KEY takes the line out.
function Patch-Vcfg([string]$path, [hashtable]$vals) {
  $text = [IO.File]::ReadAllText($path)
  foreach ($n in $vals.Keys) {
    $val = $vals[$n]
    $pat = '("' + [regex]::Escape($n) + '"\s+")[^"]*(")'
    if ($val -eq $STANDARD_KEY) { $text = [regex]::Replace($text, '(?m)^[ \t]*' + $pat + '[ \t]*\r?\n', '') }
    else { $text = [regex]::Replace($text, $pat, { param($m) $m.Groups[1].Value + $val + $m.Groups[2].Value }) }
  }
  [IO.File]::WriteAllText($path, $text)
}

# CS2 saves its settings (and uploads them to Steam Cloud) when it closes. If it closed with the
# practice look on, put the player's own values back into the settings files.
function Restore-VcfgAfterExit {
  $f = User-Vcfg 'cs2_user_convars_0_slot0.vcfg'
  if ($f -and $script:look.values.Count -gt 0) { Patch-Vcfg $f.FullName $script:look.values }
  $mf = User-Vcfg 'cs2_machine_convars.vcfg'
  if ($mf -and $script:look.values.ContainsKey($hudVar)) { Patch-Vcfg $mf.FullName @{ $hudVar = $script:look.values[$hudVar] } }
  $kf = User-Vcfg 'cs2_user_keys_0_slot0.vcfg'
  if ($kf -and $script:look.binds.Count -gt 0) {
    $cur = Read-Vcfg $kf.FullName
    $fix = @{}
    foreach ($k in $script:look.binds.Keys) { if ($cur.ContainsKey($k) -and (Is-OurBind $cur[$k])) { $fix[$k] = if ($script:look.binds[$k]) { $script:look.binds[$k] } else { '<unbound>' } } }
    if ($fix.Count) { Patch-Vcfg $kf.FullName $fix }
  }
  $script:look.on = $false
  Save-LookState
  Say 'CS2 closed: your crosshair and keys were put back.'
}

# --- whose throws -------------------------------------------------------------------------
# The Steam account on this PC, as in the server log's [U:1:<number>]: other people on the same
# practice server throw grenades too. 0 = unknown: then every human player counts.
$script:myId = 0L
function Read-MyId {
  $v = (Get-ItemProperty 'HKCU:\Software\Valve\Steam\ActiveProcess' -ErrorAction SilentlyContinue).ActiveUser
  $script:myId = if ($v) { [long]$v -band 4294967295L } else { 0L }
}
# Other players' names and chat may end up in the log too. So a line only counts when it is, from its start,
# exactly what CS2 writes: never when that text is somewhere in the middle.
$reTime = '^(?:\d\d/\d\d \d\d:\d\d:\d\d )?'
$reMark = $reTime + "(?:Annotation: Error loading file\s*: Missing file '')?Unknown command: "    # CS2 forgets the line break after that one
$rePlayer = $reTime + '(?:\[Server\] )?L \d\d/\d\d/\d{4} - \d\d:\d\d:\d\d(?:\.\d+)?: "[^"]*<\d+><\[U:1:(\d+)\]><(CT|TERRORIST)>" '
$reTeam = $reTime + '(?:\[Server\] )?L \d\d/\d\d/\d{4} - \d\d:\d\d:\d\d(?:\.\d+)?: "[^"]*<\d+><\[U:1:(\d+)\]>" switched from team <\w+> to <(CT|TERRORIST)>'
$reMap = $reTime + '(?:\[Client\] Map: "([^"<]+)"|Loading map "([^"]+)")'
function Is-OtherPlayer([string]$line) {
  $script:myId -and $line -match $rePlayer -and [long]$Matches[1] -ne $script:myId
}

# The side the player just switched to, or $null when the line says something else.
function New-Side([string]$line) {
  if ($line -match $reTeam -and (-not $script:myId -or [long]$Matches[1] -eq $script:myId)) { if ($Matches[2] -eq 'CT') { 'CT' } else { 'T' } }
}

# --- recording ----------------------------------------------------------------------------
function Set-From($c) {
  $p = $state.lastPos
  if (-not $p) { return $false }
  $c.from = [ordered]@{ x = [math]::Round($p.x, 2); y = [math]::Round($p.y, 2); z = [math]::Round($p.z, 2) }
  $c.angle = [ordered]@{ pitch = [math]::Round($p.pitch, 4); yaw = [math]::Round($p.yaw, 4) }
  $c.setpos = $p.raw
  $c.feet = $p.feet
  return $true
}

# --- how it was thrown ---
# CS2 logs where a grenade left the hand and how fast (sv_throw_...). Its speed is the throw itself, in
# the direction of the aim (675 for left click, less for the others), plus 1.25 times the player's own
# speed. So with the aim from F6, what is left over tells how the player moved.
$clicks = [ordered]@{ left = 675.0; both = 438.75; right = 202.5 }
$JUMP_SPEED = 301.99; $GRAVITY = 800.0

# The same without the aim, for when the player turned after F6: finds the aim for which the height above
# the feet and the upward speed belong to the same moment of a jump (or to standing on the ground),
# taking the player to move the way they look. $null when nothing fits.
# $only: the mouse button, when known; then only jumps are looked at.
function Solve-Throw([double]$feet, [double]$z, [double]$across, [double]$vz, [string]$only = '') {
  $best = $null
  foreach ($k in $clicks.Keys) {
    if ($only -and $k -ne $only) { continue }
    $v = $clicks[$k]; $lower = 12 * (675 - $v) / 472.5
    for ($i = $(if ($only) { 0 } else { -1 }); $i -le 500; $i++) {
      $t = [Math]::Max($i, 0) * 0.001
      $up = if ($i -lt 0) { 0 } else { $JUMP_SPEED - $GRAVITY * $t }
      $dz = ($vz - 1.25 * $up) / $v
      if ([Math]::Abs($dz) -gt 0.999) { continue }
      $flat = [Math]::Sqrt(1 - $dz * $dz)
      $side = ($across - $v * $flat) / 1.25
      if ($side -lt -8 -or $side -gt 255) { continue }
      $eyes = $z - 16 * $dz - $feet + $lower
      if ($i -ge 0) { $eyes -= $JUMP_SPEED * $t - $GRAVITY / 2 * $t * $t }
      $offHeight = [Math]::Abs($eyes - 63.5)
      if ($side -lt 40) { $offHeight = [Math]::Min($offHeight, [Math]::Abs($eyes - 46)) }
      if ($offHeight -gt 2.5) { continue }
      # Several can fit: left click and letting go about 0.1 s after the jump are by far the most common.
      $off = $offHeight + $(if ($k -eq 'left') { 0 } else { 4 }) + $(if ($i -lt 0) { 0 } else { 20 * [Math]::Abs($t - 0.1) })
      if (-not $best -or $off -lt $best.off) { $best = @{ off = $off; click = $k; side = [Math]::Abs($side); jump = $i -ge 0; eyes = $eyes; flat = $flat; t = $t } }
    }
  }
  $best
}

# @{ style; click }, or $null when it can't be told.
# $moved: how far from the F6 spot it left the hand, seen from above.
function Get-ThrowStyle([double]$pitch, [double]$yaw, $feet, [double]$z, [double]$vx, [double]$vy, [double]$vz, $moved = $null) {
  $rad = [Math]::PI / 180
  # CS2 throws a little above the aim: 10 degrees when looking level, 0 straight up or down.
  $p = ($pitch - (90 - [Math]::Abs($pitch)) / 9) * $rad
  $dx = [Math]::Cos($p) * [Math]::Cos($yaw * $rad); $dy = [Math]::Cos($p) * [Math]::Sin($yaw * $rad); $dz = -[Math]::Sin($p)
  $best = $null
  foreach ($k in $clicks.Keys) {
    $ux = ($vx - $clicks[$k] * $dx) / 1.25; $uy = ($vy - $clicks[$k] * $dy) / 1.25; $up = ($vz - $clicks[$k] * $dz) / 1.25
    $side = [Math]::Sqrt($ux * $ux + $uy * $uy)
    # How far from anything a player can do: on the ground or just after a jump; still, walking or running.
    $offGround = [Math]::Abs($up)
    $offJump = if ($up -lt 130) { 130 - $up } elseif ($up -gt $JUMP_SPEED) { $up - $JUMP_SPEED } else { 0 }
    # Eye height above the feet as it left the hand, the height of the jump taken off: 64 standing, 46
    # crouched. Less than a full left click leaves up to 12 lower.
    $eyes = $null; $eyesJump = $null
    if ($null -ne $feet) {
      $eyes = $z - 16 * $dz - $feet + 12 * (675 - $clicks[$k]) / 472.5
      $t = ($JUMP_SPEED - $up) / $GRAVITY
      $eyesJump = $eyes - ($JUMP_SPEED * $t - $GRAVITY / 2 * $t * $t)
      # Also right later in the jump, when the height fits. A height that doesn't fit counts a little
      # against it: the ground may be higher or lower where it was thrown.
      $offHeight = [Math]::Abs($eyesJump - 64)
      if ($side -lt 40) { $offHeight = [Math]::Min($offHeight, [Math]::Abs($eyesJump - 46)) }
      $offJump = if ([Math]::Abs($up) -le $JUMP_SPEED + 1 -and ($eyes -gt 70 -or $up -ge 130)) { [Math]::Min($offHeight, 15 + $offJump) } else { 15 + $offJump }
    }
    $offMove = if ($side -lt 40) { $side / 2 } elseif ($side -le 250) { 12 } else { 12 + ($side - 250) }
    $off = [Math]::Min($offGround, $offJump) + $offMove
    if (-not $best -or $off -lt $best.off) { $best = @{ off = $off; click = $k; side = $side; jump = $offJump -lt $offGround; eyes = $(if ($offJump -lt $offGround) { $eyesJump } else { $eyes })
                                                      flat = [Math]::Cos($p); t = ($JUMP_SPEED - $up) / $GRAVITY } }
  }
  $total = [Math]::Sqrt($vx * $vx + $vy * $vy + $vz * $vz)
  $still = $clicks.Keys | Where-Object { [Math]::Abs($clicks[$_] - $total) -lt 1 } | Select-Object -First 1
  if ($still) {
    # Standing still: needs no aim.
    $eyes = if ($null -ne $feet) { $z - 16 * $vz / $total - $feet + 12 * (675 - $clicks[$still]) / 472.5 } else { $null }
    $best = @{ off = 0; click = $still; side = 0; jump = $false; eyes = $eyes }
  }
  if ($best.off -gt 45) {
    if ($null -eq $feet) { return $null }
    $best = Solve-Throw $feet $z ([Math]::Sqrt($vx * $vx + $vy * $vy)) $vz
    if (-not $best) { return $null }
  } elseif ($best.jump -and $best.side -gt 3 -and $null -ne $feet) {
    # The aim moved a little between F6 and the throw: this way is more exact, if the two roughly agree.
    $exact = Solve-Throw $feet $z ([Math]::Sqrt($vx * $vx + $vy * $vy)) $vz $best.click
    if ($exact -and [Math]::Abs($exact.side - $best.side) -lt 40) { $best = $exact }
  }
  # Walking tops out at 127. After a short run-up running can be slower than that too, but it got there in
  # less distance (about 700 of speed squared per two units, walking about 300).
  # In the air CS2 lets you gain no more than 30: then W was pressed while jumping, not before.
  $move = if ($best.jump -and $best.side -ge 12 -and $best.side -lt 40) { 'run' } elseif ($best.side -lt 40) { '' } elseif ($best.side -gt 140) { 'run' } else { 'walk' }
  if ($move -eq 'walk' -and $null -ne $moved) {
    $ground = $moved - 16 * $best.flat - $(if ($best.jump) { $best.side * $best.t } else { 0 })
    if ($ground -lt 40 -and $best.side * $best.side -gt 2 * 450 * [Math]::Max($ground, 1)) { $move = 'run' }
  }
  $crouch = $null -ne $best.eyes -and $best.eyes -lt 55
  $style = if ($best.jump) { if ($move) { "${move}jump" } elseif ($crouch) { 'crouchjump' } else { 'jump' } }
           elseif ($crouch) { 'crouch' } elseif ($move) { $move } else { 'regular' }
  @{ style = $style; click = $best.click }
}

# Sets style and mouse button from the throw just logged. A style picked with F8 stays.
function Detect-Throw($c) {
  if (-not $c.aim -or -not $c.angle) { return }
  $n = @($c.throwCmd -split '\s+' | Select-Object -Skip 1)
  if ($n.Count -lt 9) { return }
  try { $r = Get-ThrowStyle $c.angle.pitch $c.angle.yaw $c.feet (Num $n[2]) (Num $n[6]) (Num $n[7]) (Num $n[8]) ([Math]::Sqrt([Math]::Pow((Num $n[0]) - $c.from.x, 2) + [Math]::Pow((Num $n[1]) - $c.from.y, 2))) } catch { return }
  $c.click = if ($r) { $r.click } else { $null }
  # Not known: no style, instead of one that may be wrong. F8 or Edit on the site sets it.
  if (-not $c.styleByHand) { $state.style = if ($r) { $r.style } else { $null } }
  Write-Status
}

# Removes an unfinished lineup, unless its grenade is still in the air: that one is saved when it lands.
function Drop-Unsaved($c) {
  if ($c -and -not $c.saved -and -not $c.thrown) { Drop-Clip $c; Remove-Item -Recurse -Force $c.dir -ErrorAction SilentlyContinue }
}

function New-Lineup {
  $script:details = $false
  $id = (Get-Date).ToString('yyyyMMdd-HHmmss')
  $dir = Join-Path $root "work\$id"
  New-Item -ItemType Directory -Force $dir | Out-Null
  if ($state.cur) { $state.cur.style = $state.style }
  $state.style = 'regular'
  $state.cur = @{
    id = $id; dir = $dir; map = $state.map; side = $state.side; type = 'smoke'
    title = "New lineup $((Get-Date).ToString('HH:mm'))"
    from = $null; angle = $null; setpos = $null
    position = $false; aim = $false; result = $false; to = $null; throwCmd = $null
    saved = $false; n = 0; click = $null; clip = $null; airTime = $null; feet = $null; styleByHand = $false; filmFrom = $null; landedAt = $null
    style = 'regular'      # once another lineup is being recorded; $state.style until then
    thrown = $false        # in the air or landed
    unsent = New-Object System.Collections.Generic.HashSet[string]
  }
  return $state.cur
}

# A saved lineup stays in the window for as long as a smoke lasts, for F7 and F8. Then the next one can start.
$SMOKE_SECONDS = 20
function Done-Left($c) { if ($c -and $c.saved -and $c.landedAt) { [int][Math]::Max(0, [Math]::Ceiling($SMOKE_SECONDS - ((Get-Date) - $c.landedAt).TotalSeconds)) } else { $null } }
function Done-Tick {
  $c = $state.cur; $left = Done-Left $c
  if ($left -eq $script:doneShown) { return }
  $script:doneShown = $left
  if ($left -eq 0) {
    $c.style = $state.style
    $state.cur = $null; $state.style = 'regular'; $script:doneShown = $null
    Say 'Ready for the next lineup.'
    Write-Status
  }
  Update-Ui
}

# Puts the lineup (or an update to it) in the outbox: a complete folder is moved into ready\ in one step,
# and the server connection uploads it from there.
# The CS2 build the lineup is recorded on, from game\csgo\steam.inf (PatchVersion=1.42.0.2 etc.).
function Get-GameVersion {
  if (-not $script:cs2Root) { return $null }
  $f = Join-Path $script:cs2Root 'game\csgo\steam.inf'
  if (-not (Test-Path -LiteralPath $f)) { return $null }
  $v = @{}
  foreach ($line in [IO.File]::ReadAllLines($f)) { if ($line -match '^\s*(\w+)\s*=\s*(.+?)\s*$') { $v[$Matches[1]] = $Matches[2] } }
  if (-not $v.PatchVersion) { return $null }
  [ordered]@{ version = $v.PatchVersion; build = $v.ClientVersion; date = $v.VersionDate }
}

function Publish($c) {
  $c.n++
  $o = [ordered]@{
    id = $c.id; map = $c.map; title = $c.title; side = $c.side; type = $c.type; throw = $(if ([object]::ReferenceEquals($c, $state.cur)) { $state.style } else { $c.style }); click = $c.click
    from = $c.from; angle = $c.angle; setpos = $c.setpos; to = $c.to; throwCmd = $c.throwCmd; airTime = $c.airTime
    captured = $(if ($c.captured) { $c.captured } else { (Get-Date).ToString('o') })
    game = Get-GameVersion
  }
  $stage = Join-Path $root "work\$($c.id)~$($c.n)"
  New-Item -ItemType Directory -Force $stage | Out-Null
  foreach ($f in @($c.unsent)) { Move-Item -Force (Join-Path $c.dir $f) $stage -ErrorAction SilentlyContinue }
  $c.unsent.Clear()
  [IO.File]::WriteAllText((Join-Path $stage 'lineup.json'), ($o | ConvertTo-Json -Depth 5))
  Move-Item -Force $stage (Join-Path $root "ready\$($c.id)~$($c.n)")
  $c.saved = $true
  $state.lastSaved = @{ id = $c.id; map = $c.map; title = $c.title }
  Publish-Clip $c
}

function Shot($c, [string]$name) {
  $ok = Save-Shot (Join-Path $c.dir "$name.png")
  if ($ok) { [void]$c.unsent.Add("$name.png") }
  return $ok
}

# --- capture on / off -------------------------------------------------------------------------
# Nothing is captured unless nade_capture_on has run in the current game. It is taken as off again
# after nade_capture_off, a map change, leaving the server (main menu) or CS2 closing: a new map or
# server also drops the practice settings and server log that capture needs.
$script:capOn = $false
$script:flying = @()        # grenades in the air: @{ lineup; kind; at; aimed }
$HINT_OFF = 'Type nade_capture_on in the CS2 console.'
$HINT_NOCS2 = 'CS2 is not running.'
$HINT_NOMAP = 'Start a practice map, then type nade_capture_on.'
$HINT_ON = 'nade_capture_off to exit capturing.'
function Set-Capture([bool]$on, [string]$why = '') {
  if ($script:capOn -eq $on) { return }
  $script:capOn = $on
  if (-not $on) {
    # A lineup not saved yet cannot be finished any more.
    foreach ($f in $script:flying) { if ($f.lineup) { $f.lineup.thrown = $false; Drop-Unsaved $f.lineup } }
    $script:flying = @()
    Drop-Unsaved $state.cur
    $state.cur = $null
    $state.style = 'regular'
  }
  Say $(if ($on) { $HINT_ON } elseif ($why) { "$why $HINT_OFF" } else { $HINT_OFF })
}


function On-Mark([string]$what) {
  if (-not $script:capOn -and $what -match '^(pos|aim|result|cancel|style_\w+)$') {
    Say 'Capture is off. Type nade_capture_on first.'
    return
  }
  switch -Regex ($what) {
    '^pos$' {
      # F5: reference view for where to stand. Always starts a new lineup.
      Drop-Unsaved $state.cur
      $c = New-Lineup
      $script:lastUp = $null
      [void](Set-From $c)
      Start-Rec $c
      $c.position = Shot $c 'position'
      if ($c.position) { Say 'Position saved.' } else { Say 'Screenshot failed. Press F5 again.' }
    }
    '^aim$' {
      # F6: the aim. Starts a lineup if F5 was skipped.
      $c = $state.cur
      if (-not $c -or $c.saved -or $c.thrown) { $c = New-Lineup }
      if (-not (Set-From $c)) { Say 'No position from CS2. Press F6 again.'; return }
      $c.aim = Shot $c 'aim'
      if ($c.aim) { $c.missedAim = $false; Say 'Aim saved.' } else { Say 'Screenshot failed. Press F6 again.' }
    }
    '^result$' {
      # F7, optional: a view of the smoke, added to the lineup just saved.
      $c = $state.cur
      if (-not $c) { Say 'Record a lineup first.'; return }
      $c.result = Shot $c 'result'
      if (-not $c.result) { Say 'Screenshot failed. Press F7 again.'; return }
      if ($c.saved) { Publish $c; Say 'Result shot added.' }
      else { Say 'Result shot taken.' }
    }
    '^cancel$' {
      if ($state.cur -and -not $state.cur.saved) {
        # Also when it is in the air: its landing is then nobody's.
        foreach ($f in $script:flying) { if ([object]::ReferenceEquals($f.lineup, $state.cur)) { $f.lineup = $null } }
        $state.cur.thrown = $false
        Drop-Unsaved $state.cur; Say 'Cancelled.'
      }
      elseif ($state.cur) { Say 'Stopped. The saved lineup stays.' }
      $state.cur = $null
      $state.style = 'regular'
      Write-Status
    }
    '^style_next$' {
      $i = [array]::IndexOf($styles, [string]$state.style)
      $state.style = $styles[($i + 1) % $styles.Count]
      if ($state.cur) { $state.cur.styleByHand = $true }
      if ($state.cur -and $state.cur.saved) { Publish $state.cur }
      Say "Throw style: $($state.style)"
    }
    '^saveuser$' { Save-UserLook }
    '^look_on$' {
      if (-not $script:look.on) { $script:look.on = $true; Save-LookState }
      if ($state.map) { Set-Capture $true } else { Say $HINT_NOMAP }
      Update-Ui
    }
    '^look_off$' {
      $script:look.on = $false; Save-LookState
      Set-Capture $false
      Say 'Capture off. Your crosshair and keys are back.'
    }
    '^stand$' {
      # Only the old nades.cfg sends this: CS2 still has the previous key bindings loaded.
      Say 'Old key bindings loaded. Type nade_capture_on.'
    }
    '^style_(\w+)$' {
      if ($styles -contains $Matches[1]) {
        $state.style = $Matches[1]
        if ($state.cur) { $state.cur.styleByHand = $true }
        if ($state.cur -and $state.cur.saved) { Publish $state.cur }
        Say "Throw style: $($state.style)"
      }
    }
  }
}

function Is-CaptureEnd([string]$line) {
  $line -match ($reTime + '(?:Loading map "|\[Client\] Disconnecting from server|ChangeGameUIState: \w+ -> CSGO_GAME_UI_STATE_MAINMENU)')
}

function On-Line([string]$line) {
  if (Is-CaptureEnd $line) {
    if ($line -match 'MAINMENU') { $state.map = $null }
    Set-Capture $false $(if ($line -match 'Loading map') { 'New map.' } else { 'Left the server.' })
  }
  if ($line -match $reMap) {
    $m = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
    if ($state.map -ne $m) { $state.map = $m; Write-Status; Update-Ui }
    return
  }
  if ($line -match ($reTime + '(?<raw>setpos (-?[\d.]+) (-?[\d.]+) (-?[\d.]+);setang (-?[\d.]+) (-?[\d.]+) (-?[\d.]+))\s*$')) {
    $state.lastPos = @{ x = (Num $Matches[1]); y = (Num $Matches[2]); z = (Num $Matches[3]); pitch = (Num $Matches[4]); yaw = (Num $Matches[5]); raw = $Matches.raw }
    return
  }
  if ($line -match ($reTime + 'setpos_exact (-?[\d.]+) (-?[\d.]+) (-?[\d.]+);setang_exact [-\d. ]+$')) {
    # The feet; plain getpos gives the eyes. Tells standing from crouching.
    if ($state.lastPos) { $state.lastPos.feet = Num $Matches[3] }
    return
  }
  if ($line -match ($reMark + 'csn_(\w+)!?\s*$')) { On-Mark $Matches[1]; return }
  if ($line -match ($reMark + 'nade_capture_(on|off)!?\s*$')) {
    $f = if ($Matches[1] -eq 'on') { 'nade_capture_on' } else { 'nade_capture_restore' }
    if ($script:inst.state -eq 'missing') { Say 'Click Install below first.'; return }
    Say "Type exec $f once in CS2 first."
    return
  }
  $s = New-Side $line
  if ($s) { if ($state.side -ne $s) { $state.side = $s; Write-Status }; return }
  if (Is-OtherPlayer $line) { return }
  # Server log lines from a human player (bots have <BOT>):
  if ($line -match ($rePlayer + 'sv_throw_(\w+) ([-+\w. ]+)$')) {
    $state.side = if ($Matches[2] -eq 'CT') { 'CT' } else { 'T' }
    $c = $state.cur; $thrown = $Matches
    # One throw makes the lineup. Later ones are other grenades, until F5 or F6 starts a new one.
    if ($c -and ($c.saved -or @($script:flying | Where-Object { $_.aimed -and [object]::ReferenceEquals($_.lineup, $c) -and ((Get-Date) - $_.at).TotalSeconds -lt 40 }).Count)) { $c = $null }
    $script:flying = @($script:flying | Where-Object { ((Get-Date) - $_.at).TotalSeconds -lt 40 }) + @{ lineup = $c; kind = $Matches[3]; at = Get-Date; aimed = [bool]($c -and $c.aim) }
    if ($c -and $c.aim) {
      $c.thrown = $true
      End-Rec $c
    }
    if ($c) { $c.throwCmd = "sv_throw_$($thrown[3]) $($thrown[4].Trim())"; $c.side = $state.side; Detect-Throw $c }
    return
  }
  if ($line -match ($rePlayer + 'threw (\w+) \[(-?\d+) (-?\d+) (-?\d+)\]')) {
    $state.side = if ($Matches[2] -eq 'CT') { 'CT' } else { 'T' }
    # The lineup this grenade was thrown for: another one may have been started while it was in the air.
    # A rethrow (F10) isn't logged as a throw, and changes nothing.
    $kind = $Matches[3]; $spot = $Matches
    $f = $script:flying | Where-Object { $_.kind -eq $kind } | Select-Object -First 1
    if (-not $f -and $script:flying.Count) { $f = $script:flying[0] }
    $air = $null
    if ($f) {
      $c = $f.lineup
      # CS2 writes this line when the grenade goes off. Its own times are whole seconds, so ours are used.
      if ($script:flying.Count -eq 1 -or $f.kind -eq $kind) { $air = [math]::Round(((Get-Date) - $f.at).TotalSeconds, 2) }
      $script:flying = @($script:flying | Where-Object { -not [object]::ReferenceEquals($_, $f) })
      if ($c -and $c.aim -and -not $f.aimed) { return }      # thrown before F6
    } else {
      $c = $state.cur
      if ($c -and $c.aim -and -not $c.thrown) { return }
    }
    if ($c -and $c.saved) { return }
    if ($c -and $c.from -and -not $c.aim) {
      # Thrown before F6: not saved. The F6 row turns amber until the aim is recorded.
      $c.missedAim = $true
      Say 'Not saved.'
      return
    }
    if ($c -and $c.from) {
      $c.airTime = $air
      $t = $nadeTypes[$kind]; if ($t) { $c.type = $t }
      $c.side = $state.side
      $c.to = [ordered]@{ x = [int]$spot[4]; y = [int]$spot[5]; z = [int]$spot[6] }
      # When the lineup was recorded: this throw. Later updates (F7, F8) keep it.
      $c.captured = (Get-Date).ToString('o')
      $c.landedAt = Get-Date
      Publish $c
      Say 'Saved.'
    }
    return
  }
  if ($line -match $rePlayer) {
    $s = if ($Matches[2] -eq 'CT') { 'CT' } else { 'T' }
    if ($state.side -ne $s) { $state.side = $s; Write-Status }
  }
}

# --- server connection --------------------------------------------------------------------
# The program connects FROM this PC TO the lineup server the player entered (URL + secret).
# Until that is set up it makes no network connections at all. The secret is stored encrypted
# for this Windows user (DPAPI). Saved lineups wait in ready\ (the outbox) until they are uploaded.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$script:srv = @{
  url = $script:settings.server; secret = $null; name = $script:settings.serverName
  state = 'setup'          # setup | connecting | online | offline | denied
  error = ''; nextTry = [datetime]::MinValue; lastStatus = [datetime]::MinValue; lastOk = $null
}
if ($script:settings.secret) {
  try {
    $ss = ConvertTo-SecureString $script:settings.secret
    $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($ss)
    try { $script:srv.secret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
  } catch { $script:srv.secret = $null }
}

# Whether an address is on the player's own network: only there may the connection be without encryption.
function Is-Local([string]$name) {
  $ip = $null
  if ($name -match '^[\d.]+$|:' -and [Net.IPAddress]::TryParse($name.Trim('[', ']'), [ref]$ip)) {
    $b = $ip.GetAddressBytes()
    if ($b.Length -eq 16) { return [Net.IPAddress]::IsLoopback($ip) -or $ip.IsIPv6LinkLocal -or ($b[0] -band 0xfe) -eq 0xfc }
    return $b[0] -in @(10, 127) -or ($b[0] -eq 192 -and $b[1] -eq 168) -or ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) -or
           ($b[0] -eq 100 -and $b[1] -ge 64 -and $b[1] -le 127) -or ($b[0] -eq 169 -and $b[1] -eq 254)
  }
  # "mypc", "nas.local": names that only exist on a local network.
  $name -match '^[\w-]+$|\.(local|lan|home|internal|home\.arpa)$'
}
function Normalize-Url([string]$u) {
  $u = $u.Trim().TrimEnd('/')
  if (-not $u) { return '' }
  if ($u -notmatch '^https?://') {
    $parsed = $null
    $local = [uri]::TryCreate("http://$u", 'Absolute', [ref]$parsed) -and (Is-Local $parsed.Host)
    $u = $(if ($local) { 'http://' } else { 'https://' }) + $u
  }
  $u
}
# Over http:// anyone on the way could read the app key and swap an update, so not across the internet.
function Is-SafeUrl([string]$u) {
  $parsed = $null
  [uri]::TryCreate($u, 'Absolute', [ref]$parsed) -and ($parsed.Scheme -eq 'https' -or ($parsed.Scheme -eq 'http' -and (Is-Local $parsed.Host)))
}

if ($script:srv.url -and $script:srv.secret) {
  if (Is-SafeUrl $script:srv.url) { $script:srv.state = 'connecting' }
  else { $script:srv.secret = $null; $script:srv.error = 'Use https:// for this server.' }
}

# One HTTP request to the server. Returns @{ code; body; error } (code 0 = no answer).
function Api([string]$method, [string]$path, $body, [int]$timeoutSec = 5, [string]$url = $script:srv.url, [string]$secret = $script:srv.secret, [string]$file = '') {
  try {
    $req = [Net.HttpWebRequest]::Create($url + $path)
    $req.Method = $method
    $req.Timeout = $timeoutSec * 1000; $req.ReadWriteTimeout = $timeoutSec * 1000
    $req.UserAgent = 'nadebook-capture'
    $req.Headers.Add('Authorization', "Bearer $secret")
    if ($null -ne $body) {
      $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Depth 8 -Compress))
      $req.ContentType = 'application/json; charset=utf-8'; $req.ContentLength = $bytes.Length
      $s = $req.GetRequestStream(); $s.Write($bytes, 0, $bytes.Length); $s.Close()
    }
    if ($file) {
      $in = [IO.File]::OpenRead($file)
      try {
        $req.ContentType = 'video/mp4'; $req.ContentLength = $in.Length; $req.AllowWriteStreamBuffering = $false
        $s = $req.GetRequestStream(); $in.CopyTo($s); $s.Close()
      } finally { $in.Close() }
    }
    $resp = $req.GetResponse()
  } catch [Net.WebException] {
    $resp = $_.Exception.Response
    if (-not $resp) { return @{ code = 0; body = $null; error = $_.Exception.InnerException.Message + $_.Exception.Message } }
  } catch {
    return @{ code = 0; body = $null; error = "$_" }
  }
  $code = [int]$resp.StatusCode
  $rd = New-Object IO.StreamReader($resp.GetResponseStream()); $text = $rd.ReadToEnd(); $rd.Close(); $resp.Close()
  $parsed = $null; try { $parsed = $text | ConvertFrom-Json } catch { }
  $err = if ($code -ge 400) { if ($parsed -and $parsed.error) { [string]$parsed.error } else { "HTTP $code" } } else { '' }
  @{ code = $code; body = $parsed; error = $err }
}

# From the setup form: check URL + secret with the server, and only keep them if they work.
function Connect-Server([string]$url, [string]$secret) {
  $url = Normalize-Url $url; $secret = $secret.Trim()
  if (-not $url -or -not $secret) { return 'Enter both the server URL and your secret.' }
  if (-not (Is-SafeUrl $url)) { return 'Use https:// for this server.' }
  $r = Api 'GET' '/api/capture/ping' $null 6 $url $secret
  if ($r.code -eq 401) { return 'The server did not accept that app key.' }
  if ($r.code -ne 200 -or -not $r.body.ok) {
    if ($r.code -eq 0) { return "Could not reach $url" }
    return "$url answered, but not like a lineup server ($($r.error))."
  }
  $script:srv.url = $url; $script:srv.secret = $secret; $script:srv.name = [string]$r.body.name
  $script:srv.state = 'online'; $script:srv.error = ''; $script:srv.nextTry = [datetime]::MinValue
  $script:settings.server = $url; $script:settings.serverName = $script:srv.name
  $script:settings.secret = ConvertTo-SecureString $secret -AsPlainText -Force | ConvertFrom-SecureString
  Save-Settings
  Say "Connected to $url as $($script:srv.name)."
  return ''
}

# Forget the secret and go back to the setup form (the URL stays filled in). $reason is shown there.
function Logout-Server([string]$reason) {
  $script:srv.secret = $null; $script:srv.name = $null
  $script:upd = $null; $script:otherApp = ''; $script:updAsked = 0; $script:updText = ''; $script:updNext = [datetime]::MinValue
  $script:delWant = $null
  $script:srv.state = 'setup'; $script:srv.error = $reason
  $script:settings.secret = $null; $script:settings.serverName = $null
  Save-Settings
  Show-Setup $true
  Update-Ui
}

function Jpeg-Base64([string]$png) {
  $img = [Drawing.Image]::FromFile($png)
  try {
    $enc = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
    $p = New-Object Drawing.Imaging.EncoderParameters(1)
    $p.Param[0] = New-Object Drawing.Imaging.EncoderParameter([Drawing.Imaging.Encoder]::Quality, [long]90)
    $ms = New-Object IO.MemoryStream
    $img.Save($ms, $enc, $p)
    [Convert]::ToBase64String($ms.ToArray())
  } finally { $img.Dispose() }
}

function Set-Offline([string]$err, [int]$retrySec = 5) {
  $was = $script:srv.state
  $script:srv.state = 'offline'; $script:srv.error = $err; $script:srv.nextTry = (Get-Date).AddSeconds($retrySec)
  if ($was -ne 'offline') { Update-Ui }
}

function Set-Online {
  $was = $script:srv.state
  $script:srv.state = 'online'; $script:srv.error = ''; $script:srv.lastOk = Get-Date
  if ($was -ne 'online') { Update-Ui }
}

# Requests that happen by themselves (pings, uploads, update checks) and deleting run on a second thread,
# one at a time. The window's thread also takes the screenshots, and those must not wait for a slow
# server: the player would have moved on. Net-Done handles the answer, back on the window's thread.
$netRunspace = [runspacefactory]::CreateRunspace(); $netRunspace.Open()
$netCode = "param(`$method, `$path, `$dir, `$timeoutSec, `$url, `$secret)
function Api {
${function:Api}
}
function Jpeg-Base64 {
${function:Jpeg-Base64}
}
" + @'
$ErrorActionPreference = 'Stop'
$body = $null; $file = ''
if ($dir -and (Test-Path -LiteralPath (Join-Path $dir 'clip.json'))) {
  try {
    $about = [IO.File]::ReadAllText((Join-Path $dir 'clip.json')) | ConvertFrom-Json
    if (-not $about.id -or -not $about.map) { throw 'clip.json is empty' }
    $file = Join-Path $dir 'clip.mp4'
    if (-not (Test-Path -LiteralPath $file)) { throw 'clip.mp4 is missing' }
    $method = 'PUT'; $path = "/api/capture/clip/$([uri]::EscapeDataString($about.map))/$([uri]::EscapeDataString($about.id))"; $timeoutSec = 300
  } catch { return @{ code = -1; body = $null; error = "$_" } }
}
elseif ($dir) {
  # A lineup from the outbox. Code -1: something in its folder cannot be read.
  try {
    Add-Type -AssemblyName System.Drawing
    $lineup = [IO.File]::ReadAllText((Join-Path $dir 'lineup.json')) | ConvertFrom-Json
    if (-not $lineup) { throw 'lineup.json is empty' }
    $images = @{}
    foreach ($f in Get-ChildItem (Join-Path $dir '*.png')) {
      # As it is: JPEG takes the colour out of thin lines, such as the crosshair. Only very large ones (4K) are
      # sent as JPEG: the server takes 32 MB at a time, and their lines are thicker.
      if ($f.Length -le 7MB) { $images[$f.Name] = [Convert]::ToBase64String([IO.File]::ReadAllBytes($f.FullName)) }
      else { $images[$f.BaseName + '.jpg'] = Jpeg-Base64 $f.FullName }
    }
    $body = @{ name = (Split-Path $dir -Leaf); lineup = $lineup; images = $images }
  } catch { return @{ code = -1; body = $null; error = "$_" } }
}
Api $method $path $body $timeoutSec $url $secret $file
'@
$script:net = $null        # the request under way: @{ kind; item; url; secret; ps; handle }
$script:delWant = $null    # an uploaded lineup to delete, when the current request is done
$script:hold = @{}         # lineup id -> @{ n; until }: uploads that failed, tried again later

function Start-Net([string]$kind, [string]$method, [string]$path, [int]$timeoutSec, $item = $null, [string]$dir = '') {
  $ps = [PowerShell]::Create(); $ps.Runspace = $netRunspace
  [void]$ps.AddScript($netCode).AddArgument($method).AddArgument($path).AddArgument($dir).AddArgument($timeoutSec).AddArgument($script:srv.url).AddArgument($script:srv.secret)
  $script:net = @{ kind = $kind; item = $item; url = $script:srv.url; secret = $script:srv.secret; ps = $ps; handle = $ps.BeginInvoke() }
}

# --- updates ---------------------------------------------------------------------------------
# The server says which version of the program goes with it, and where that one gets its updates (GET
# /api/app). This program only ever downloads from the address built into it: a GitHub repository's
# releases, or the site it was made for. When the server uses another program, there is no update: the
# player can get that one from the site, if they trust it.
$script:upd = $null                        # @{ version } when a newer version is out
$script:otherApp = ''                      # the update address of the server's program, when it isn't ours
$script:updAsked = 0                       # the version in the server's last answer
$script:updNext = [datetime]::MinValue     # next time to ask the server
$script:updBusy = $false

function Update-Url([int]$version) {
  if ($APP_SOURCE -match '^https://github\.com/[\w.-]+/[\w.-]+$') { return "$APP_SOURCE/releases/download/app-v$version/Nadebook-v$version.zip" }
  if (Is-SafeUrl $APP_SOURCE) { return "$APP_SOURCE/api/app/download" }
  return ''
}

# The answer to GET /api/app, asked at most every 30 minutes: is there a newer version of this program?
function Offer-AppUpdate($r) {
  $new = $null; $other = ''
  if ($r.code -eq 200) {
    $script:updAsked = Version-Number $r.body.version
    $source = "$($r.body.updates)".TrimEnd('/')
    if ($source -and $source -ne $APP_SOURCE) { $other = $source }
    elseif ($source -and $script:updAsked -gt $APP_VERSION) { $new = @{ version = $script:updAsked } }
  }
  $changed = $other -ne $script:otherApp -or ($null -eq $new) -ne ($null -eq $script:upd) -or ($new -and $new.version -ne $script:upd.version)
  if ($changed -and -not $script:updBusy) { $script:upd = $new; $script:otherApp = $other; $script:updText = ''; Update-Ui }
}

# "Keep this app": don't mention the server's own program again, unless it changes.
function Keep-Key { "$($script:srv.url) $($script:otherApp)" }

# Downloads the new version from our own address, checks that it is what it should be, and hands over to
# its installer, which waits for this program to exit, replaces it and starts the new one.
function Start-AppUpdate {
  if (-not $script:upd -or $script:updBusy) { return }
  $script:updBusy = $true
  $script:updText = 'Downloading...'; Update-Ui; $form.Refresh()
  $dir = Join-Path $env:TEMP 'nadebook-update'
  $zipFile = Join-Path $dir 'nadebook.zip'
  try {
    $url = Update-Url $script:upd.version
    if (-not $url) { throw 'this app has no address to update from' }
    Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force $dir | Out-Null
    # Without the app key: that is only for the server we are connected to.
    $req = [Net.HttpWebRequest]::Create($url)
    $req.Timeout = 60000; $req.ReadWriteTimeout = 60000; $req.UserAgent = 'nadebook-capture'
    try { $resp = $req.GetResponse() } catch {
      $e = $_.Exception; while ($e.InnerException -and $e -isnot [Net.WebException]) { $e = $e.InnerException }
      if ($e -is [Net.WebException] -and $e.Response -and [int]$e.Response.StatusCode -eq 404) { throw "v$($script:upd.version) can't be downloaded yet" }
      throw
    }
    $in = $resp.GetResponseStream(); $out = [IO.File]::Create($zipFile)
    try {
      if (-not (Is-SafeUrl $resp.ResponseUri.AbsoluteUri)) { throw 'the download came from an unsafe address' }
      $in.CopyTo($out)
    } finally { $out.Close(); $in.Close(); $resp.Close() }
    try { Expand-Archive $zipFile (Join-Path $dir 'new') -Force -ErrorAction Stop } catch { throw 'the download is damaged' }
    $installer = Get-ChildItem (Join-Path $dir 'new') -Recurse -Filter 'install.ps1' | Select-Object -First 1
    if (-not $installer) { throw 'the download has no installer' }
    $got = [IO.File]::ReadAllText((Join-Path $installer.DirectoryName 'app.json')) | ConvertFrom-Json
    if ("$($got.updates)".TrimEnd('/') -ne $APP_SOURCE) { throw 'the download is a different app' }
    if ((Version-Number $got.version) -le $APP_VERSION) { throw 'the download is not a newer version' }
    Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$($installer.FullName)`"", '-WaitPid', $PID, '-Quiet')
    $script:updText = 'Restarting...'; Update-Ui; $form.Refresh()
    [Windows.Forms.Application]::Exit()
  } catch {
    $script:updBusy = $false
    $script:updText = 'Update failed'
    Say "Update failed: $($_.Exception.Message)"
    Update-Ui
  }
}

# Called from the timer. Starts the next request, one at a time: a delete the player asked for, a ping
# every 5 s, an update check, then the oldest lineup in the outbox.
function Server-Tick {
  if ($script:net) {
    if (-not $script:net.handle.IsCompleted) { return }
    $job = $script:net; $script:net = $null
    try { $r = @($job.ps.EndInvoke($job.handle))[-1] } catch { $r = $null }
    $job.ps.Dispose()
    if (-not $r) { $r = @{ code = 0; body = $null; error = 'the request failed' } }
    Net-Done $job $r
  }
  if ($script:srv.state -in @('setup', 'denied')) { return }
  if ((Get-Date) -lt $script:srv.nextTry) { return }
  if ($script:delWant) {
    Start-Net 'delete' 'DELETE' "/api/capture/lineup/$($script:delWant.map)/$($script:delWant.id)" 10 $script:delWant
    $script:delWant = $null
    return
  }
  # Often only while the server doesn't answer, to notice soon that it's back.
  if (((Get-Date) - $script:srv.lastStatus).TotalSeconds -ge $(if ($script:srv.state -eq 'online') { 30 } else { 5 })) {
    $script:srv.lastStatus = Get-Date
    Start-Net 'ping' 'GET' '/api/capture/ping' 5
    return
  }
  if ($script:srv.state -ne 'online') { return }
  if ((Get-Date) -ge $script:updNext) {
    $script:updNext = (Get-Date).AddMinutes(30)
    Start-Net 'app' 'GET' '/api/app' 5
    return
  }
  # A lineup that is on hold keeps its own later updates waiting too (they must arrive in order), but not
  # other lineups.
  $next = Get-ChildItem (Join-Path $root 'ready') -Directory -ErrorAction SilentlyContinue |
    Sort-Object @{ e = { $_.Name.Split('~')[0] } }, @{ e = { [int]($_.Name.Split('~')[1]) } } |
    Where-Object { $h = $script:hold[$_.Name.Split('~')[0]]; -not $h -or (Get-Date) -ge $h.until } | Select-Object -First 1
  if ($next) { Start-Net 'upload' 'POST' '/api/capture/lineup' 180 @{ name = $next.Name; dir = $next.FullName } $next.FullName }
}

function Net-Done($job, $r) {
  # The player changed server or key meanwhile: only remember that the lineup did arrive.
  $stale = $job.url -ne $script:srv.url -or $job.secret -ne $script:srv.secret
  if ($job.kind -eq 'upload') { Upload-Done $job.item $r $stale; return }
  if ($stale) { return }
  if ($r.code -eq 401) { Logout-Server 'The server no longer accepts your app key. Enter a new one.'; return }
  switch ($job.kind) {
    'ping' {
      if ($r.code -ne 200) { Set-Offline $(if ($r.code) { $r.error } else { 'no answer' }); return }
      Set-Online
      Take-Crosshair $r.body.crosshair
      # The ping says which version goes with the server: ask about it as soon as that is newer than us
      # and than its last answer, and in any case every 30 minutes.
      if ((Version-Number $r.body.app) -gt [Math]::Max($APP_VERSION, $script:updAsked)) { $script:updNext = [datetime]::MinValue }
    }
    'app' { Offer-AppUpdate $r }
    'delete' { Delete-Done $job.item $r }
  }
}

function Upload-Done($item, $r, [bool]$stale) {
  if (-not (Test-Path -LiteralPath $item.dir)) { return }
  $id = $item.name.Split('~')[0]
  $what = if (Test-Path -LiteralPath (Join-Path $item.dir 'clip.json')) { 'video' } else { 'lineup' }
  if ($r.code -eq 200) {
    # Out of the outbox in one step, so it can't be sent twice; then the files can go.
    $done = Join-Path $root "imported\$($item.name)"
    Move-Item -Force $item.dir $done
    Remove-Item -Recurse -Force -LiteralPath $done -ErrorAction SilentlyContinue
    $script:hold.Remove($id)
    if ($stale) { return }
    if ($what -eq 'lineup' -and $r.body -and $r.body.map -and $r.body.id) {
      $script:lastUp = @{ map = "$($r.body.map)"; id = "$($r.body.id)"; appId = $id
                          link = "$($script:srv.url)/#/$($r.body.map)/$($r.body.id)" }
      # A contributor's new lineup waits for an admin or publisher on the site.
      if ($r.body.created -and "$($r.body.status)" -eq 'pending') { Say 'Sent for review.' }
    }
    Set-Online
    Update-Ui
    return
  }
  if ($stale) { return }
  if ($r.code -eq 401) { Logout-Server 'The server no longer accepts your app key. Enter a new one.'; return }
  # No answer, or the server (or a proxy in front of it) is busy or restarting: everything waits.
  if ($r.code -in @(0, 408, 429, 502, 503, 504)) { Set-Offline $(if ($r.code) { $r.error } else { 'no answer' }) 10; return }
  $n = 1 + $(if ($script:hold[$id]) { $script:hold[$id].n } else { 0 })
  if ($r.code -ge 500 -or ($r.code -lt 0 -and $n -lt 3)) {
    # Something is wrong with this one: try it again later (10 s, 20 s, ... at most 10 minutes) and go on with the others.
    $script:hold[$id] = @{ n = $n; until = (Get-Date).AddSeconds([math]::Min(600, 10 * [math]::Pow(2, [math]::Min($n, 10) - 1))) }
    if ($n -eq 1) { Say "A $what could not be sent, trying again: $($r.error)" }
    return
  }
  # Refused by the server (unknown map, someone else's lineup...), or its files are damaged: set it aside, keep going.
  $script:hold.Remove($id)
  New-Item -ItemType Directory -Force (Join-Path $root 'failed') | Out-Null
  Move-Item -Force $item.dir (Join-Path $root "failed\$($item.name)")
  Say $(if ($r.code -lt 0) { "A $what's files are damaged, moved to failed: $($r.error)" } else { "Server refused the $what`: $($r.error)" })
}

# --- window -------------------------------------------------------------------------------
# A small always-on-top window: is CS2 connected, which throw style, and what to do next.
# (Pure ASCII source: PowerShell 5.1 reads BOM-less scripts as ANSI, so symbols are built from char codes.)
Add-Type -AssemblyName System.Windows.Forms
[Windows.Forms.Application]::EnableVisualStyles()
$CHECK = [string][char]0x2713; $ARROW = [string][char]0x2192; $TODO = [string][char]0x25CB; $DOT = [string][char]0x25CF; $WARN = [string][char]0x26A0

$COL = @{
  bg = [Drawing.Color]::FromArgb(22, 26, 32); bg2 = [Drawing.Color]::FromArgb(36, 42, 52)
  text = [Drawing.Color]::FromArgb(231, 233, 238); muted = [Drawing.Color]::FromArgb(139, 147, 161)
  line = [Drawing.Color]::FromArgb(31, 36, 44)
  green = [Drawing.Color]::FromArgb(74, 222, 128); red = [Drawing.Color]::FromArgb(248, 113, 113); warn = [Drawing.Color]::FromArgb(224, 179, 65)
}
$fontUi = New-Object Drawing.Font('Segoe UI', 10)
$fontBold = New-Object Drawing.Font('Segoe UI', 10, [Drawing.FontStyle]::Bold)
$fontBig = New-Object Drawing.Font('Segoe UI', 14, [Drawing.FontStyle]::Bold)
$fontSmall = New-Object Drawing.Font('Segoe UI', 8.5)

$form = New-Object Windows.Forms.Form
$iconFile = Join-Path $PSScriptRoot 'nadebook.ico'
if (Test-Path $iconFile) { try { $form.Icon = New-Object Drawing.Icon($iconFile) } catch { } }
$form.Text = 'Nadebook'
$form.FormBorderStyle = 'FixedSingle'; $form.MaximizeBox = $false
$form.TopMost = $true
$form.BackColor = $COL.bg; $form.ForeColor = $COL.text; $form.Font = $fontUi
$form.ClientSize = New-Object Drawing.Size(340, 542)
$form.StartPosition = 'Manual'

function New-Label([int]$y, [int]$h, $font, $color) {
  $l = New-Object Windows.Forms.Label
  $l.Location = New-Object Drawing.Point(14, $y); $l.Size = New-Object Drawing.Size(312, $h)
  $l.Font = $font; $l.ForeColor = $color; $l.AutoEllipsis = $true
  $form.Controls.Add($l); return $l
}
$ui = @{
  conn  = New-Label 10 22 $fontUi $COL.muted
  where = New-Label 44 20 $fontUi $COL.muted
  styleCap = New-Label 72 18 $fontSmall $COL.muted
  style = New-Label 89 28 $fontBig $COL.text
  steps = @()
  keys  = New-Label 328 18 $fontSmall $COL.muted
  msg   = New-Label 348 38 $fontUi $COL.text
}
$ui.styleCap.Text = 'THROW STYLE'
$ui.keys.Text = "F8 throw style      F9 cancel lineup      F10 rethrow"
$ui.conn.Width = 150
$stepDefs = @(
  @{ key = 'F5'; name = 'Position'; hint = 'Aim at something that shows where to stand' },
  @{ key = 'F6'; name = 'Aim'; hint = 'Aim at what you line the throw up on' },
  @{ key = 'Throw'; name = ''; hint = '' },
  @{ key = 'F7'; name = 'Result (optional)'; hint = 'Move to where you can see the smoke' }
)
$rowY = 126
for ($i = 0; $i -lt 4; $i++) {
  $rowH = if ($stepDefs[$i].hint) { 48 } else { 28 }
  $p = New-Object Windows.Forms.Panel
  $p.Location = New-Object Drawing.Point(8, $rowY); $p.Size = New-Object Drawing.Size(324, $rowH)
  $rowY += $rowH + 4
  $t = New-Object Windows.Forms.Label; $t.Location = New-Object Drawing.Point(8, 4); $t.Size = New-Object Drawing.Size(310, 20); $t.Font = $fontBold
  $h = New-Object Windows.Forms.Label; $h.Location = New-Object Drawing.Point(26, 24); $h.Size = New-Object Drawing.Size(292, 20); $h.Font = $fontSmall
  $p.Controls.Add($t); $p.Controls.Add($h); $form.Controls.Add($p)
  $ui.steps += @{ panel = $p; title = $t; hint = $h }
}
# Dim separators: under the status line and under the key hints.
function New-Sep([int]$y) {
  $l = New-Object Windows.Forms.Label; $l.Location = New-Object Drawing.Point(14, $y); $l.Size = New-Object Drawing.Size(312, 1)
  $l.BackColor = $COL.line; $form.Controls.Add($l)
}
New-Sep 38
$ui.keys.Top = $rowY + 8
New-Sep ($ui.keys.Top + 22)
$ui.msg.Top = $ui.keys.Top + 30
# Top right, next to the CS2 status.
$srvLink = New-Object Windows.Forms.Label
$srvLink.Location = New-Object Drawing.Point(150, 10); $srvLink.Size = New-Object Drawing.Size(176, 22)
$srvLink.Font = $fontUi; $srvLink.TextAlign = 'TopRight'; $srvLink.ForeColor = $COL.muted
$form.Controls.Add($srvLink)
$srvTip = New-Object Windows.Forms.ToolTip

# After an upload: open that lineup on the site, or delete it straight away if it was a mistake.
$upOpen = New-Object Windows.Forms.Button
$upOpen.Location = New-Object Drawing.Point(14, ($ui.msg.Top + 42)); $upOpen.Size = New-Object Drawing.Size(150, 28); $upOpen.Text = 'Open in browser'
$upOpen.FlatStyle = 'Flat'; $upOpen.FlatAppearance.BorderSize = 0; $upOpen.Font = $fontBold; $upOpen.BackColor = $COL.green; $upOpen.ForeColor = $COL.bg
$upOpen.Visible = $false
$upOpen.Add_Click({ if ($script:lastUp) { Start-Process $script:lastUp.link } })
$upDel = New-Object Windows.Forms.Button
$upDel.Location = New-Object Drawing.Point(172, ($ui.msg.Top + 42)); $upDel.Size = New-Object Drawing.Size(90, 28); $upDel.Text = 'Delete'
$upDel.FlatStyle = 'Flat'; $upDel.FlatAppearance.BorderSize = 1; $upDel.FlatAppearance.BorderColor = $COL.red; $upDel.Font = $fontBold
$upDel.BackColor = $COL.bg; $upDel.ForeColor = $COL.red; $upDel.Visible = $false
$upDel.Add_Click({ Delete-LastUpload })
$form.Controls.Add($upOpen); $form.Controls.Add($upDel)

function Delete-LastUpload {
  if (-not $script:lastUp) { return }
  $script:delWant = $script:lastUp
  $script:lastUp = $null
  Say 'Deleting...'
}

function Delete-Done($u, $r) {
  if ($r.code -eq 200 -or $r.code -eq 404) {
    # Updates still waiting to upload (an F7 shot, F8) would bring it back: drop them too.
    Get-ChildItem (Join-Path $root 'ready') -Directory -Filter "$($u.appId)~*" -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
    foreach ($x in $script:recs) { if ($x.lineup.id -eq $u.appId) { Stop-Rec $x $true } }
    if ($state.cur -and $state.cur.id -eq $u.appId) { $state.cur = $null; $state.style = 'regular' }
    if ($script:lastUp -and $script:lastUp.appId -eq $u.appId) { $script:lastUp = $null }
    Say 'Deleted.'
  } else {
    if (-not $script:lastUp) { $script:lastUp = $u }
    Say "Could not delete: $(if ($r.code) { $r.error } else { 'no answer from the server' })"
  }
}

# Shown instead of style, steps and key hints while capture is off.
$idle = New-Object Windows.Forms.Panel
$idle.Location = New-Object Drawing.Point(0, 66); $idle.Size = New-Object Drawing.Size(340, 330); $idle.BackColor = $COL.bg
$idleText = New-Object Windows.Forms.Label
$idleText.Location = New-Object Drawing.Point(14, 110); $idleText.Size = New-Object Drawing.Size(312, 64)
$idleText.Font = $fontBig; $idleText.ForeColor = $COL.text; $idleText.TextAlign = 'MiddleCenter'
$idleText.Text = 'Type nade_capture_on in the CS2 console to get started.'
$idleSub = New-Object Windows.Forms.Label
$idleSub.Location = New-Object Drawing.Point(14, 178); $idleSub.Size = New-Object Drawing.Size(312, 20)
$idleSub.Font = $fontSmall; $idleSub.ForeColor = $COL.muted; $idleSub.TextAlign = 'MiddleCenter'
$idleBtn = New-Object Windows.Forms.Button
$idleBtn.Location = New-Object Drawing.Point(105, 206); $idleBtn.Size = New-Object Drawing.Size(130, 34); $idleBtn.Text = 'Start CS2'
$idleBtn.FlatStyle = 'Flat'; $idleBtn.FlatAppearance.BorderSize = 0; $idleBtn.Font = $fontBold; $idleBtn.BackColor = $COL.green; $idleBtn.ForeColor = $COL.bg
$idleBtn.Add_Click({ Start-Cs2 })
$idle.Controls.Add($idleText); $idle.Controls.Add($idleSub); $idle.Controls.Add($idleBtn)
$script:cs2Starting = [datetime]::MinValue

# Starts CS2 through Steam with -condebug (console log), which capture needs. Steam's own launch
# options for CS2 are left as they are.
function Start-Cs2 {
  $exe = Join-Path (Steam-Dir) 'steam.exe'
  try {
    if (Test-Path -LiteralPath $exe) { Start-Process -FilePath $exe -ArgumentList '-applaunch', '730', '-condebug' }
    else { Start-Process 'steam://rungameid/730'; Say 'steam.exe not found: add -condebug to CS2 launch options.' }
    $script:cs2Starting = Get-Date
  } catch { Say "Could not start CS2: $_" }
  Update-Ui
}
$form.Controls.Add($idle)

# Setup form, shown inside the window (first start, or "change"): server URL + secret.
$setup = New-Object Windows.Forms.Panel
$setup.Location = New-Object Drawing.Point(0, 66); $setup.Size = New-Object Drawing.Size(340, 360); $setup.BackColor = $COL.bg
function Add-SetupLabel([int]$y, [int]$h, $font, $color, [string]$text) {
  $l = New-Object Windows.Forms.Label
  $l.Location = New-Object Drawing.Point(14, $y); $l.Size = New-Object Drawing.Size(312, $h); $l.Font = $font; $l.ForeColor = $color; $l.Text = $text
  $setup.Controls.Add($l); $l
}
function Add-SetupBox([int]$y, [bool]$secret) {
  $t = New-Object Windows.Forms.TextBox
  $t.Location = New-Object Drawing.Point(14, $y); $t.Size = New-Object Drawing.Size(312, 26)
  $t.BackColor = $COL.bg2; $t.ForeColor = $COL.text; $t.BorderStyle = 'FixedSingle'; $t.Font = $fontUi
  if ($secret) { $t.UseSystemPasswordChar = $true }
  $setup.Controls.Add($t); $t
}
[void](Add-SetupLabel 6 24 $fontBig $COL.text 'Connect to your lineup server')
[void](Add-SetupLabel 36 54 $fontSmall $COL.muted 'Lineups you record are sent to this server. Sign in on the site, make an app key on your account page, and paste it here.')
[void](Add-SetupLabel 96 18 $fontSmall $COL.muted 'SERVER URL')
$setupUrl = Add-SetupBox 114 $false
[void](Add-SetupLabel 150 18 $fontSmall $COL.muted 'APP KEY')
$setupSecret = Add-SetupBox 168 $true
$setupErr = Add-SetupLabel 204 40 $fontSmall $COL.red ''
$setupGo = New-Object Windows.Forms.Button
$setupGo.Location = New-Object Drawing.Point(14, 248); $setupGo.Size = New-Object Drawing.Size(110, 30); $setupGo.Text = 'Connect'
$setupGo.FlatStyle = 'Flat'; $setupGo.FlatAppearance.BorderSize = 0; $setupGo.Font = $fontBold; $setupGo.BackColor = $COL.green; $setupGo.ForeColor = $COL.bg
$setupCancel = New-Object Windows.Forms.Button
$setupCancel.Location = New-Object Drawing.Point(132, 248); $setupCancel.Size = New-Object Drawing.Size(90, 30); $setupCancel.Text = 'Cancel'
$setupCancel.FlatStyle = 'Flat'; $setupCancel.FlatAppearance.BorderSize = 0; $setupCancel.Font = $fontUi; $setupCancel.BackColor = $COL.bg2; $setupCancel.ForeColor = $COL.text
[void](Add-SetupLabel 290 40 $fontSmall $COL.muted 'Nothing is sent anywhere until you connect. The app key is stored encrypted for your Windows account.')
$setup.Controls.Add($setupGo); $setup.Controls.Add($setupCancel)
$form.Controls.Add($setup); $setup.BringToFront()
$form.AcceptButton = $setupGo

function Show-Setup([bool]$show) {
  if ($show) {
    $script:details = $false
    $setupUrl.Text = if ($script:srv.url) { $script:srv.url } else { '' }
    $setupSecret.Text = ''
    $setupErr.ForeColor = $COL.red; $setupErr.Text = $script:srv.error
    $setupCancel.Visible = $false
    $setup.Visible = $true; $setup.BringToFront()
    if ($setupUrl.Text) { [void]$setupSecret.Focus() } else { [void]$setupUrl.Focus() }
  } else { $setup.Visible = $false }
  if (Get-Command Update-Ui -ErrorAction SilentlyContinue) { Update-Ui }
}
$setupGo.Add_Click({
  $setupGo.Enabled = $false; $setupErr.ForeColor = $COL.muted; $setupErr.Text = 'Connecting...'; $form.Refresh()
  $err = Connect-Server $setupUrl.Text $setupSecret.Text
  $setupGo.Enabled = $true
  if ($err) { $setupErr.ForeColor = $COL.red; $setupErr.Text = $err } else { $setupSecret.Text = ''; Show-Setup $false; Update-Ui }
})
$setupCancel.Add_Click({ Show-Setup $false })

# "Details", at the bottom: what rarely matters while recording. Shown inside the window, like the setup form.
$script:details = $false
$det = New-Object Windows.Forms.Panel
$det.Location = New-Object Drawing.Point(0, 40); $det.Size = New-Object Drawing.Size(340, 384); $det.BackColor = $COL.bg; $det.Visible = $false
function Add-DetLabel([int]$x, [int]$y, [int]$w, $font, $color, [string]$text) {
  $l = New-Object Windows.Forms.Label
  $l.Location = New-Object Drawing.Point($x, $y); $l.Size = New-Object Drawing.Size($w, 20); $l.Font = $font; $l.ForeColor = $color; $l.Text = $text
  $l.AutoEllipsis = $true; $l.UseMnemonic = $false
  $det.Controls.Add($l); $l
}
function New-Link($parent, [int]$x, [int]$y, [int]$w, [string]$text, [string]$align) {
  $l = New-Object Windows.Forms.LinkLabel
  $l.Location = New-Object Drawing.Point($x, $y); $l.Size = New-Object Drawing.Size($w, 20); $l.Font = $fontUi; $l.Text = $text; $l.TextAlign = $align
  $l.LinkColor = $COL.muted; $l.ActiveLinkColor = $COL.text; $l.LinkBehavior = 'HoverUnderline'; $l.AutoEllipsis = $true; $l.UseMnemonic = $false
  $parent.Controls.Add($l); $l
}
[void](Add-DetLabel 14 12 200 $fontSmall $COL.muted 'SERVER')
$detServer = New-Link $det 14 32 244 '' 'TopLeft'
$detServer.LinkColor = $COL.text
$detServer.Add_LinkClicked({ if ($script:srv.url) { Start-Process $script:srv.url } })
$detServerSet = New-Link $det 262 32 64 'Change' 'TopRight'
$detServerSet.Add_LinkClicked({ Logout-Server '' })
[void](Add-DetLabel 14 58 200 $fontSmall $COL.muted 'CS2 FOLDER')
$detCs2 = Add-DetLabel 14 78 244 $fontUi $COL.text ''
$detCs2Set = New-Link $det 262 78 64 'Change' 'TopRight'
$detCs2Set.Add_LinkClicked({ [void](Ask-Cs2); Update-Ui })
[void](Add-DetLabel 14 104 200 $fontSmall $COL.muted 'VERSIONS')
[void](Add-DetLabel 14 124 312 $fontUi $COL.text $(if ($APP_VERSION) { "App v$APP_VERSION" } else { 'App' }))
$detScripts = Add-DetLabel 14 144 312 $fontUi $COL.text ''
[void](Add-DetLabel 14 170 200 $fontSmall $COL.muted 'APP UPDATES FROM')
[void](Add-DetLabel 14 190 312 $fontUi $COL.text $(if ($APP_SOURCE) { $APP_SOURCE -replace '^https?://', '' } else { 'Nowhere' }))
# What nade_capture_off puts back, in its colour.
[void](Add-DetLabel 14 216 200 $fontSmall $COL.muted 'YOUR CROSSHAIR')
$detCrossColor = Add-DetLabel 14 239 12 $fontUi $COL.text ''
$detCrossColor.Height = 12
$detCross = Add-DetLabel 32 236 226 $fontUi $COL.text ''
$detCrossOlder = New-Link $det 262 236 64 'Older' 'TopRight'
$detCrossOlder.Add_LinkClicked({ Use-OlderLook; Update-Ui })
# Only when the server uses another program than this one.
$detOther = Add-DetLabel 14 268 312 $fontUi $COL.warn ''
$detOther.Height = 66
$detOtherGo = New-Link $det 14 340 100 'Open site' 'TopLeft'
$detOtherGo.LinkColor = $COL.text
$detOtherGo.Add_LinkClicked({ if ($script:srv.url) { Start-Process $script:srv.url } })
$detOtherKeep = New-Link $det 122 340 140 'Keep this app' 'TopLeft'
$detOtherKeep.Add_LinkClicked({ $script:settings.keepApp = Keep-Key; Save-Settings; $script:details = $false; Update-Ui })
$form.Controls.Add($det)

# Spawns of the map and side being played. A button only copies the console command that goes there:
# the player pastes it, the app sends nothing to CS2. The points come from the map files
# (tools/import_spawns.py), as the feet, so with setpos_exact.
$script:spawns = try { Get-Content (Join-Path $PSScriptRoot 'spawns.json') -Raw -ErrorAction Stop | ConvertFrom-Json } catch { $null }
$script:spawnKey = ''; $script:spawnAt = -1
$spawnBox = New-Object Windows.Forms.Panel
$spawnBox.Location = New-Object Drawing.Point(14, 428); $spawnBox.Size = New-Object Drawing.Size(312, 74); $spawnBox.Visible = $false
$spawnCap = New-Object Windows.Forms.Label
$spawnCap.Location = New-Object Drawing.Point(0, 0); $spawnCap.Size = New-Object Drawing.Size(312, 18); $spawnCap.Font = $fontSmall; $spawnCap.ForeColor = $COL.muted
$spawnBox.Controls.Add($spawnCap)
$spawnBtns = @(for ($i = 0; $i -lt 16; $i++) {
  $b = New-Object Windows.Forms.Button
  $b.Location = New-Object Drawing.Point((($i % 8) * 39), (19 + [Math]::Floor($i / 8) * 28)); $b.Size = New-Object Drawing.Size(36, 25)
  $b.Text = "$($i + 1)"; $b.Tag = $i; $b.Font = $fontSmall; $b.FlatStyle = 'Flat'; $b.FlatAppearance.BorderSize = 0; $b.TabStop = $false
  $b.Add_Click({ Copy-Spawn $this.Tag })
  $spawnBox.Controls.Add($b); $b
})
$form.Controls.Add($spawnBox)

function Get-Spawns {
  if ($script:spawns -and $state.map -and $state.side) { $m = $script:spawns.($state.map); if ($m) { return $m.($state.side) } }
}
function Spawn-Command($p) { [string]::Format($inv, 'setpos_exact {0} {1} {2};setang_exact 0 {3} 0', $p[0], $p[1], $p[2], $p[3]) }
function Copy-Spawn([int]$i) {
  $all = @(Get-Spawns)
  if ($i -ge $all.Count) { return }
  # Tries a few times: another program can be holding the clipboard.
  try { [Windows.Forms.Clipboard]::SetDataObject((Spawn-Command $all[$i]), $true, 5, 50); $script:spawnAt = $i }
  catch { $script:spawnAt = -1; Say 'Could not copy. Try again.' }
  Update-Spawns
}
function Update-Spawns {
  $key = "$($state.map) $($state.side)"
  if ($script:spawnKey -ne $key) { $script:spawnKey = $key; $script:spawnAt = -1 }
  $n = @(Get-Spawns).Count
  $spawnBox.Visible = $n -and $script:capOn -and -not $setup.Visible -and -not $script:details
  if (-not $n) { return }
  $spawnCap.Text = if ($script:spawnAt -ge 0) { "$($state.side) SPAWN $($script:spawnAt + 1) COPIED, PASTE IN CONSOLE" } else { "COPY $($state.side) SPAWN" }
  foreach ($b in $spawnBtns) {
    $b.Visible = $b.Tag -lt $n
    $on = $b.Tag -eq $script:spawnAt
    $b.BackColor = if ($on) { $COL.green } else { $COL.bg2 }
    $b.ForeColor = if ($on) { $COL.bg } else { $COL.text }
  }
}

# The bottom line: the version, or the one thing that needs the player, with its button.
$bar = New-Object Windows.Forms.Panel
$bar.Location = New-Object Drawing.Point(8, 504); $bar.Size = New-Object Drawing.Size(324, 32)
$barText = New-Object Windows.Forms.Label
$barText.Location = New-Object Drawing.Point(6, 6); $barText.Size = New-Object Drawing.Size(166, 20); $barText.Font = $fontSmall; $barText.TextAlign = 'MiddleLeft'; $barText.AutoEllipsis = $true
$barBtn = New-Object Windows.Forms.Button
$barBtn.Location = New-Object Drawing.Point(174, 3); $barBtn.Size = New-Object Drawing.Size(84, 26); $barBtn.FlatStyle = 'Flat'; $barBtn.FlatAppearance.BorderSize = 0
$barBtn.Font = $fontBold; $barBtn.ForeColor = $COL.bg; $barBtn.Visible = $false
$bar.Controls.Add($barText); $bar.Controls.Add($barBtn); $form.Controls.Add($bar)
$barMore = New-Link $bar 260 6 58 'Details' 'MiddleRight'
$barMore.Font = $fontSmall
$barMore.Add_LinkClicked({ $script:details = -not $script:details; Update-Ui })
$script:updText = ''
$script:barDo = ''
$barBtn.Add_Click({
  switch ($script:barDo) {
    'cs2'     { [void](Ask-Cs2); Update-Ui }
    'app'     { Start-AppUpdate }
    'scripts' { Install-Clicked }
  }
})

# What the bottom line says: the most important thing first, one at a time.
function Bar-State {
  if ($script:cs2.state -eq 'notfound') { return @{ do = 'cs2'; text = 'CS2 not found'; btn = 'Choose'; color = $COL.warn } }
  if ($script:upd -and $script:srv.state -ne 'setup') {
    return @{ do = 'app'; text = $(if ($script:updText) { $script:updText } else { 'New version available' }); btn = $(if ($script:updBusy) { '' } else { 'Update' }); color = $COL.green }
  }
  switch ($script:inst.state) {
    'missing'  { return @{ do = 'scripts'; text = 'CS2 scripts not installed'; btn = 'Install'; color = $COL.warn } }
    'outdated' { return @{ do = 'scripts'; text = 'New CS2 scripts'; btn = 'Update'; color = $COL.warn } }
    'modified' { return @{ do = 'scripts'; text = 'CS2 scripts were changed'; btn = 'Re-install'; color = $COL.warn } }
  }
  # Not highlighted: it isn't something the player has to do.
  if ($script:otherApp -and $script:settings.keepApp -ne (Keep-Key)) { return @{ do = ''; text = 'This site uses a different app'; btn = ''; color = $COL.muted } }
  return @{ do = ''; text = $(if ($APP_VERSION) { "v$APP_VERSION" } else { '' }); btn = ''; color = $COL.muted }
}

$script:cs2 = @{ state = 'unknown'; pid = 0; condebug = $null }   # running | stopped | nolog

function Update-Ui {
  $pending = @(Get-ChildItem (Join-Path $root 'ready') -Directory -ErrorAction SilentlyContinue).Count
  $online = $script:srv.state -eq 'online'
  $srvLink.Text = if ($online) { "$DOT  Connected to server" } elseif ($script:srv.state -eq 'connecting') { "$DOT  Connecting to server" } else { "$DOT  Disconnected from server" }
  $srvLink.Width = [Windows.Forms.TextRenderer]::MeasureText($srvLink.Text, $srvLink.Font).Width + 4
  $srvLink.Left = 326 - $srvLink.Width
  $srvLink.ForeColor = if ($online) { $COL.green } elseif ($script:srv.state -eq 'connecting') { $COL.muted } else { $COL.red }
  $tip = switch ($script:srv.state) {
    'setup'      { 'Not set up yet: enter the server URL and your secret.' }
    'connecting' { "Connecting to $($script:srv.url)..." }
    'online'     { "$($script:srv.url) as $($script:srv.name)" }
    'offline'    { "$($script:srv.url) is not answering ($($script:srv.error)), retrying." }
    'denied'     { 'The server no longer accepts your secret.' }
  }
  if ($pending) { $tip += "`n$pending lineup update(s) waiting to upload." }
  $srvTip.SetToolTip($srvLink, $tip)
  $b = Bar-State
  $script:barDo = $b.do
  $barText.Text = $b.text; $barText.ForeColor = if ($b.do) { $COL.text } else { $COL.muted }
  $bar.BackColor = if ($b.do) { $COL.bg2 } else { $COL.bg }
  $barText.Width = if ($b.btn) { 166 } else { 250 }
  $barBtn.Visible = [bool]$b.btn; $barBtn.Text = $b.btn; $barBtn.BackColor = $b.color
  $srvTip.SetToolTip($barText, $(if ($script:inst.state -eq 'modified' -and $b.do -eq 'scripts') { "Changed: $((Modified-Files) -join ', '). Re-install puts the app's version back and keeps yours as .bak." } else { '' }))
  $barMore.Text = if ($script:details) { 'Back' } else { 'Details' }
  $barMore.Visible = -not $setup.Visible
  if ($script:details) {
    $detServer.Text = if ($script:srv.url) { $script:srv.url -replace '^https?://', '' } else { '' }
    $folder = [string]$script:cs2Root
    # The end of the path says the most.
    while ($folder.Length -gt 8 -and [Windows.Forms.TextRenderer]::MeasureText($folder, $detCs2.Font).Width -gt 240) { $folder = '...' + $folder.Substring(4) }
    $detCs2.Text = if ($folder) { $folder } else { 'Not found' }
    $srvTip.SetToolTip($detCs2, [string]$script:cs2Root)
    $detCs2Set.Text = if ($folder) { 'Change' } else { 'Choose' }
    $v = $script:look.values
    $rgb = @('r', 'g', 'b' | ForEach-Object { $n = 0; if ([int]::TryParse([string]$v["cl_crosshaircolor_$_"], [ref]$n)) { [Math]::Max(0, [Math]::Min(255, $n)) } })
    $detCrossColor.Visible = $rgb.Count -eq 3
    if ($detCrossColor.Visible) { $detCrossColor.BackColor = [Drawing.Color]::FromArgb($rgb[0], $rgb[1], $rgb[2]) }
    $detCross.Text = if ($v.Count) { "Gap $($v.cl_crosshair_gap), length $($v.cl_crosshair_length)$(if ($v.cl_crosshairdot -in '1', 'true') { ', dot' })" } else { 'Not saved yet' }
    $detCrossOlder.Visible = @($script:look.earlier).Count -gt 0
    $other = [bool]$script:otherApp
    $detOther.Visible = $other; $detOtherGo.Visible = $other; $detOtherKeep.Visible = $other -and $script:settings.keepApp -ne (Keep-Key)
    $detOther.Text = 'This site uses a different version of the app. Only install it if you trust the people who run the site: it can do anything on your PC.'
    $detScripts.Text = 'CS2 scripts: ' + $(switch ($script:inst.state) { 'ok' { 'up to date' } 'missing' { 'not installed' } 'outdated' { 'update available' } 'modified' { 'changed by you' } default { 'unknown' } })
  }

  switch ($script:cs2.state) {
    'notfound' { $ui.conn.Text = "$DOT  CS2 not found"; $ui.conn.ForeColor = $COL.warn }
    'running' { $ui.conn.Text = "$DOT  Connected to CS2"; $ui.conn.ForeColor = $COL.green }
    'nolog'   { $ui.conn.Text = "$DOT  CS2 not started from here"; $ui.conn.ForeColor = $COL.warn }
    default   { $ui.conn.Text = "$DOT  CS2 is not running"; $ui.conn.ForeColor = $COL.muted }
  }
  $c = $state.cur
  if ($c -and -not $c.saved) { $ui.conn.Text = "$DOT  Recording"; $ui.conn.ForeColor = $COL.red }
  $m = if ($state.map -and $script:cs2.state -in @('running', 'nolog')) { $state.map -replace '^(de|cs|ar)_', '' } else { '' }
  $ui.where.Text = if ($m) { ($m.Substring(0, 1).ToUpper() + $m.Substring(1)) + $(if ($state.side) { ", $($state.side)" } else { '' }) } else { '' }
  $ui.style.Text = if (-not $state.style) { 'Unknown (F8)' } else { @{ regular = 'Regular'; crouch = 'Crouch'; walk = 'Walk'; run = 'Run'; jump = 'Jump'; crouchjump = 'Crouch + jump'; walkjump = 'Walk + jump'; runjump = 'Run + jump' }[$state.style] }
  $click = if ($c -and $c.click) { @{ left = 'LEFT CLICK'; right = 'RIGHT CLICK'; both = 'BOTH BUTTONS' }[$c.click] } else { '' }
  $ui.styleCap.Text = if ($click) { "THROW STYLE, $click" } else { 'THROW STYLE' }

  $done = @(
    [bool]($c -and $c.position),
    [bool]($c -and $c.aim),
    [bool]($c -and $c.saved),
    [bool]($c -and $c.result)
  )
  # The step to do next: the first one not done (after a save, the optional result).
  $next = if ($script:capOn) { 0 } else { -1 }
  if ($c) { $next = -1; for ($i = 0; $i -lt 4; $i++) { if (-not $done[$i]) { $next = $i; break } } }
  for ($i = 0; $i -lt 4; $i++) {
    $s = $ui.steps[$i]; $d = $stepDefs[$i]
    $label = if ($d.name) { "$($d.key)  $($d.name)" } else { $d.key }
    if ($done[$i]) { $s.title.Text = "$CHECK  $label"; $s.title.ForeColor = $COL.green; $s.hint.ForeColor = $COL.muted; $s.panel.BackColor = $COL.bg }
    elseif ($i -eq 1 -and $c -and $c.missedAim) { $s.title.Text = "$WARN  $label"; $s.title.ForeColor = $COL.warn; $s.hint.ForeColor = $COL.warn; $s.panel.BackColor = $COL.bg2 }
    elseif ($i -eq $next) { $s.title.Text = "$ARROW  $label"; $s.title.ForeColor = $COL.text; $s.hint.ForeColor = $COL.text; $s.panel.BackColor = $COL.bg2 }
    else { $s.title.Text = "$TODO  $label"; $s.title.ForeColor = $COL.muted; $s.hint.ForeColor = $COL.muted; $s.panel.BackColor = $COL.bg }
    $s.hint.Text = $d.hint
    if ($i -eq 1 -and $c -and $c.missedAim -and -not $c.aim) { $s.hint.Text = 'Not saved: press F6, then throw again' }
  }
  $left = Done-Left $c
  $ui.msg.Text = if ($left) { "$($state.message) Starts over in $left s." } else { $state.message }
  $idle.Visible = (-not $script:capOn) -and -not $setup.Visible -and -not $script:details
  $det.Visible = $script:details
  Update-Spawns
  if ($script:details) { $det.BringToFront() }
  # Only for the lineup in the window: gone when its time is up, also when the upload is done later.
  $upOpen.Visible = $script:lastUp -and $c -and $script:lastUp.appId -eq $c.id -and $script:capOn -and -not $setup.Visible
  $upDel.Visible = $upOpen.Visible
  if ($idle.Visible) {
    $starting = ((Get-Date) - $script:cs2Starting).TotalSeconds -lt 60
    switch ($script:cs2.state) {
      'running' {
        $idleText.Text = if ($state.map) { 'Type nade_capture_on in the CS2 console to get started.' } else { 'Start a practice map, then type nade_capture_on in the CS2 console.' }
        $idleSub.Top = 178
        $idleSub.Text = ''; $idleBtn.Visible = $false
      }
      'nolog' {
        $idleText.Text = 'Close CS2, then start it from here.'
        $idleSub.Top = 178; $idleSub.Text = ''; $idleBtn.Visible = $false
      }
      'notfound' {
        $idleText.Text = 'Counter-Strike 2 was not found on this PC.'
        $idleSub.Text = 'Choose its folder below.'; $idleBtn.Visible = $false
      }
      default {
        # The top line already says CS2 is not running: just the button.
        $idleText.Text = ''
        $idleSub.Text = ''
        $idleBtn.Text = if ($starting) { 'Starting...' } else { 'Start CS2' }
        $idleBtn.Visible = $true; $idleBtn.Enabled = -not $starting
        $idleBtn.Top = 128
      }
    }
    $idleText.Visible = [bool]$idleText.Text
    $idle.BringToFront()
  }
}

# Place it on a screen CS2 is not on (bottom right), or where it was last left.
$posFile = Join-Path $root 'window.json'
function Place-Window {
  $saved = $null
  if (Test-Path $posFile) { try { $saved = Get-Content $posFile -Raw | ConvertFrom-Json } catch {} }
  if ($saved) {
    $pt = New-Object Drawing.Point([int]$saved.x, [int]$saved.y)
    if ([Windows.Forms.Screen]::AllScreens | Where-Object { $_.WorkingArea.Contains($pt) }) { $form.Location = $pt; return }
  }
  $screen = [Windows.Forms.Screen]::PrimaryScreen
  $p = Get-Process cs2 -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($p) {
    $h = [CsnWin]::Largest([uint32]$p.Id)
    $r = New-Object CsnWin+RECT
    if ($h -ne [IntPtr]::Zero -and [CsnWin]::GetWindowRect($h, [ref]$r)) {
      $center = New-Object Drawing.Point([int](($r.L + $r.R) / 2), [int](($r.T + $r.B) / 2))
      $other = [Windows.Forms.Screen]::AllScreens | Where-Object { -not $_.Bounds.Contains($center) } | Select-Object -First 1
      if ($other) { $screen = $other }
    }
  }
  $wa = $screen.WorkingArea
  $form.Location = New-Object Drawing.Point(($wa.Right - $form.Width - 24), ($wa.Bottom - $form.Height - 24))
}
$form.Add_Move({ if ($form.WindowState -eq 'Normal') { [IO.File]::WriteAllText($posFile, (@{ x = $form.Left; y = $form.Top } | ConvertTo-Json -Compress)) } })
# The close button quits. Anything not yet uploaded stays in the outbox and goes out next time it runs.
$form.Add_FormClosing({ $timer.Stop() })

function Check-Cs2 {
  $p = Get-Process cs2 -ErrorAction SilentlyContinue | Select-Object -First 1
  $was = $script:cs2.state
  if (-not $script:cs2Root -and $p) { $r = Find-Cs2; if ($r) { Set-Cs2 $r } }
  if (-not $script:cs2Root) { $script:cs2.state = 'notfound' }
  elseif (-not $p) {
    $script:cs2.state = 'stopped'
    if ($script:capOn) { Set-Capture $false }
    if ($was -ne 'stopped') { Say $HINT_NOCS2 }
    # Wait a few seconds after CS2 is gone, so its own save on exit has finished.
    if ($script:look.on) {
      if (-not $script:look.stoppedAt) { $script:look.stoppedAt = Get-Date }
      elseif (((Get-Date) - $script:look.stoppedAt).TotalSeconds -ge 5) { Restore-VcfgAfterExit; $script:look.stoppedAt = $null }
    }
  }
  else {
    # Was it started with -condebug? Read its command line once per CS2 process, so the right
    # state shows straight away (not only after the log stays silent for a while).
    if ($script:cs2.pid -ne $p.Id) {
      $script:cs2.pid = $p.Id
      Read-MyId
      $cl = (Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)" -ErrorAction SilentlyContinue).CommandLine
      $script:cs2.condebug = if ($cl) { [bool]($cl -match '(^|\s)-condebug(\s|$)') } else { $null }
    }
    $logTime = if (Test-Path $logFile) { (Get-Item $logFile).LastWriteTime } else { [datetime]::MinValue }
    $age = ((Get-Date) - $p.StartTime).TotalSeconds
    $script:look.stoppedAt = $null
    $script:cs2.state = if ($script:cs2.condebug -eq $true -or $logTime -ge $p.StartTime) { 'running' }
                        elseif ($script:cs2.condebug -eq $false -or $age -gt 30) { 'nolog' }
                        else { 'running' }
  }
  if ($was -ne $script:cs2.state) {
    if ($script:cs2.state -eq 'running' -and -not $script:capOn -and $was -ne 'unknown') { Say $HINT_OFF }
    Update-Ui
  }
}

# --- find CS2 and install --------------------------------------------------------------------
$script:pos = 0L
$script:needAsk = $false
$script:lastUp = $null
Read-MyId
# Nothing may pile up on the player's disk. What is left here is uploaded, or was never finished.
# (The outbox, ready\, is never cleaned: those lineups are only here.)
Get-ChildItem (Join-Path $root 'imported'), (Join-Path $root 'work') -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
Get-ChildItem (Join-Path $root 'failed') -Directory -ErrorAction SilentlyContinue |
  Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
Get-Item (Join-Path $root 'watch.log') -ErrorAction SilentlyContinue | Where-Object { $_.Length -gt 1MB } | Remove-Item -Force -ErrorAction SilentlyContinue
Load-Recorder
$found = Find-Cs2
if ($found) { Set-Cs2 $found } else { $script:needAsk = $true }

# --- follow console.log -------------------------------------------------------------------
if (Test-Path $logFile) {
  # Pick up map and side from what is already in the log, without acting on old markers.
  $len = (Get-Item $logFile).Length
  $start = [math]::Max(0, $len - 4MB)
  $fs = [IO.File]::Open($logFile, 'Open', 'Read', 'ReadWrite,Delete')
  $fs.Seek($start, 'Begin') | Out-Null
  $sr = New-Object IO.StreamReader($fs)
  while ($null -ne ($l = $sr.ReadLine())) {
    if (Is-CaptureEnd $l) { $script:capOn = $false; if ($l -match 'MAINMENU') { $state.map = $null } }
    if ($l -match ($reMark + 'csn_look_on!?\s*$')) { $script:capOn = $true }
    elseif ($l -match ($reMark + 'csn_look_off!?\s*$')) { $script:capOn = $false }
    if ($l -match $reMap) { $state.map = if ($Matches[1]) { $Matches[1] } else { $Matches[2] } }
    elseif ($s = New-Side $l) { $state.side = $s }
    elseif (-not (Is-OtherPlayer $l) -and $l -match $rePlayer) { $state.side = if ($Matches[2] -eq 'CT') { 'CT' } else { 'T' } }
  }
  $sr.Close()
  $script:pos = $len
  # The log only covers CS2's current run if CS2 is running now.
  if (-not (Get-Process cs2 -ErrorAction SilentlyContinue) -or -not $state.map) { $script:capOn = $false }
  $state.message = if ($script:capOn) { $HINT_ON } else { $HINT_OFF }
}
if (-not (Get-Process cs2 -ErrorAction SilentlyContinue)) {
  $state.message = $HINT_NOCS2
}
$script:buf = ''
$script:lastBeat = Get-Date
$script:lastSrv = Get-Date

function Poll-Log {
  try {
    Rec-Tick
    if (Test-Path $logFile) {
      $len = (Get-Item $logFile).Length
      if ($len -lt $script:pos) { $script:pos = 0; $script:buf = '' }       # CS2 restarted and truncated the log
      if ($len -gt $script:pos) {
        $fs = [IO.File]::Open($logFile, 'Open', 'Read', 'ReadWrite,Delete')
        $fs.Seek($script:pos, 'Begin') | Out-Null
        $bytes = New-Object byte[] ($len - $script:pos)
        $n = $fs.Read($bytes, 0, $bytes.Length)
        $fs.Close()
        $script:pos += $n
        $script:buf += [Text.Encoding]::UTF8.GetString($bytes, 0, $n)
        $parts = $script:buf -split "`r?`n"
        $script:buf = $parts[-1]
        if ($parts.Count -gt 1) { foreach ($l in $parts[0..($parts.Count - 2)]) { if ($l) { On-Line $l } } }
      }
    }
    if (((Get-Date) - $script:lastBeat).TotalSeconds -ge 2) { Check-Cs2; Write-Status; $script:lastBeat = Get-Date }
    if (((Get-Date) - $script:inst.checked).TotalSeconds -ge 5) { Check-Install }
    if (((Get-Date) - $script:lastSrv).TotalMilliseconds -ge 500) { $script:lastSrv = Get-Date; Server-Tick }
  } catch {
    Add-Content (Join-Path $root 'watch.log') "$(Get-Date -Format o) $_"
  }
}

# Covers the whole window while the first state is worked out, so nothing half-known shows.
$loading = New-Object Windows.Forms.Label
$loading.Dock = 'Fill'; $loading.BackColor = $COL.bg; $loading.ForeColor = $COL.muted
$loading.Font = $fontUi; $loading.TextAlign = 'MiddleCenter'; $loading.Text = 'Loading...'
$form.Controls.Add($loading); $loading.BringToFront()

foreach ($b in @($idleBtn, $setupGo, $setupCancel, $barBtn, $upOpen, $upDel) + $spawnBtns) { $b.Cursor = [Windows.Forms.Cursors]::Hand }

$timer = New-Object Windows.Forms.Timer
$timer.Interval = 80
$script:shown = $false
$timer.Add_Tick({
  $timer.Stop()
  # The program is started hidden (no console window), and Windows applies that to the first
  # window it shows, so show the form again explicitly. 4 = SW_SHOWNOACTIVATE: don't take focus from CS2.
  if (-not $script:shown) {
    $script:shown = $true
    $dark = 1; [void][CsnWin]::DwmSetWindowAttribute($form.Handle, 20, [ref]$dark, 4)   # dark title bar
    [void][CsnWin]::ShowWindow($form.Handle, 4); $form.TopMost = $true
    $loading.BringToFront(); $form.Refresh()
    if ($script:srv.state -eq 'setup') { Show-Setup $true }
    else { $script:srv.lastStatus = [datetime]::MinValue; Server-Tick }
    Check-Cs2; Check-Install; Update-Ui
    $form.Controls.Remove($loading); $loading.Dispose()
    $form.Refresh()
    if ($script:srv.state -ne 'setup' -and $script:needAsk) { $script:needAsk = $false; Check-Cs2; if (-not $script:cs2Root) { [void](Ask-Cs2) } }
  }
  Poll-Log
  Done-Tick
  $timer.Start()
})

Show-Setup $false
Check-Cs2
Write-Status
Place-Window
Update-Ui
$timer.Start()
[Windows.Forms.Application]::Run($form)
# Don't wait for a request that is still under way: an unfinished upload stays in the outbox.
[Environment]::Exit(0)
