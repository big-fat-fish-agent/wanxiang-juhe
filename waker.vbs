' Start the waker in background (no window). ASCII only: VBS on Chinese Windows
' is read as GBK, so keep this file free of non-ASCII text.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir

exe = ""
If fso.FileExists(dir & "\runtime\node.exe") Then
  exe = """" & dir & "\runtime\node.exe"""
Else
  On Error Resume Next
  rc = sh.Run("cmd /c where node >nul 2>nul", 0, True)
  On Error Goto 0
  If rc = 0 Then
    exe = "node"
  ElseIf fso.FileExists("C:\Program Files\nodejs\node.exe") Then
    exe = """C:\Program Files\nodejs\node.exe"""
  ElseIf fso.FileExists("C:\Program Files (x86)\nodejs\node.exe") Then
    exe = """C:\Program Files (x86)\nodejs\node.exe"""
  End If
End If

If exe = "" Then
  MsgBox "Node.js not found. Install Node.js first, or run the installer.", 16, "WanXiang"
  WScript.Quit 1
End If

sh.Run exe & " """ & dir & "\waker.mjs""", 0, False
