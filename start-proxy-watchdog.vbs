' Launches the resident proxy watchdog silently (no console window).
' Placed in the Windows Startup folder so it runs at every logon.
Option Explicit
Dim shell, script, ps
Set shell = CreateObject("WScript.Shell")
script = "C:\Users\13550\WorkBuddy\2026-12-07-11-42-29\proxy-watchdog-loop.ps1"
ps = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & script & """"
shell.Run ps, 0, False
