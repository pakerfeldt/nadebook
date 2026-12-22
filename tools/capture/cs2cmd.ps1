# Types the console command in %LOCALAPPDATA%\Temp\cs2cmd.txt into CS2: opens console, types, Enter, closes console.
$ErrorActionPreference = 'Stop'
$log = "$env:LOCALAPPDATA\Temp\cs2cmd.log"
try {
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class K {
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct U { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public U u; }
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint n, INPUT[] i, int size);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  static void Send(ushort vk, ushort scan, uint flags) {
    var i = new INPUT[1]; i[0].type = 1; i[0].u.ki.wVk = vk; i[0].u.ki.wScan = scan; i[0].u.ki.dwFlags = flags;
    SendInput(1, i, Marshal.SizeOf(typeof(INPUT)));
  }
  public static void Scan(ushort sc) { Send(0, sc, 0x8); System.Threading.Thread.Sleep(30); Send(0, sc, 0x8 | 0x2); System.Threading.Thread.Sleep(30); }
  public static void Text(string s) { foreach (char c in s) { Send(0, c, 0x4); Send(0, c, 0x4 | 0x2); System.Threading.Thread.Sleep(8); } }
}
"@
$cmd = (Get-Content "$env:LOCALAPPDATA\Temp\cs2cmd.txt" -Raw).Trim()
$p = Get-Process cs2 | Where-Object MainWindowHandle -ne 0 | Select-Object -First 1
[K]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [K]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)   # Alt tap lets SetForegroundWindow succeed
[void][K]::SetForegroundWindow($p.MainWindowHandle)
Start-Sleep -Milliseconds 400
$fg = [K]::GetForegroundWindow() -eq $p.MainWindowHandle
if ($cmd -eq '!toggle') { [K]::Scan(0x29) } elseif ($cmd -like '!key:*') { [K]::Scan([Convert]::ToUInt16($cmd.Substring(5), 16)) } else {
[K]::Scan(0x29); Start-Sleep -Milliseconds 350     # ` / § = toggleconsole
for ($i=0; $i -lt 6; $i++) { [K]::Scan(0x0E) }     # Backspace: clear stray § from the toggle key
[K]::Text($cmd); Start-Sleep -Milliseconds 100
[K]::Scan(0x1C); Start-Sleep -Milliseconds 300     # Enter
[K]::Scan(0x29)                                    # close console
}
"$(Get-Date -Format o) fg=$fg sent: $cmd" | Add-Content $log
} catch { "$(Get-Date -Format o) ERROR $_" | Add-Content $log }
