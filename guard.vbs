' WanXiangJuHe - run guard.ps1 fully hidden (no console flash every 5 min)
' Task Scheduler runs this via wscript.exe; wscript has no console window.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = dir & "\guard.ps1"
If Not fso.FileExists(ps1) Then WScript.Quit 0
sh.Run "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """", 0, False
