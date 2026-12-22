' Starts nadebook.ps1 without a window (run by the scheduled task "NadebookWatch").
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Nadebook\nadebook.ps1""", 0, False
