$ErrorActionPreference = 'Continue'
$out = "$env:LOCALAPPDATA\Temp\cs2cap"
New-Item -ItemType Directory -Force -Path $out | Out-Null
Start-Transcript -Path "$out\log.txt" -Force | Out-Null
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text; using System.Collections.Generic;
public class W {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint f);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static List<IntPtr> ForPid(uint pid) {
    var l = new List<IntPtr>();
    EnumWindows((h, x) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h)) l.Add(h); return true; }, IntPtr.Zero);
    return l;
  }
  public static string Title(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }
}
"@
[W]::SetProcessDPIAware() | Out-Null
$procs = Get-Process cs2 -ErrorAction SilentlyContinue
$i = 0
foreach ($p in $procs) {
  foreach ($h in [W]::ForPid([uint32]$p.Id)) {
    $r = New-Object W+RECT; [W]::GetWindowRect($h, [ref]$r) | Out-Null
    $w = $r.R - $r.L; $hh = $r.B - $r.T
    "window $i : '$([W]::Title($h))' rect=$($r.L),$($r.T) ${w}x$hh"
    if ($w -le 0 -or $hh -le 0) { continue }
    # PrintWindow with PW_RENDERFULLCONTENT
    $bmp = New-Object System.Drawing.Bitmap $w, $hh
    $g = [System.Drawing.Graphics]::FromImage($bmp); $hdc = $g.GetHdc()
    $ok = [W]::PrintWindow($h, $hdc, 2); $g.ReleaseHdc($hdc); $g.Dispose()
    $bmp.Save("$out\cs2_${i}_printwindow.png", [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
    "  printwindow ok=$ok"
    # Screen copy of the window's rectangle
    $bmp = New-Object System.Drawing.Bitmap $w, $hh
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($r.L, $r.T, 0, 0, $bmp.Size); $g.Dispose()
    $bmp.Save("$out\cs2_${i}_screen.png", [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
    "  screen copy done"
    $i++
  }
}
"windows captured: $i"
Stop-Transcript | Out-Null
