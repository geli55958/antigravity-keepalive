' Launch Antigravity with the keepalive endpoint and the debug port Prism needs.
' This file must stay pure ASCII: VBScript reads it using the system ANSI code
' page, so UTF-8 multi-byte characters would be parsed as invalid syntax and
' wscript would show a modal error dialog that hangs until dismissed.
Option Explicit
Dim sh, fso, here, nodeExe, cli, rc
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "node.exe"
If fso.FileExists("C:\Program Files\nodejs\node.exe") Then nodeExe = "C:\Program Files\nodejs\node.exe"
cli = fso.GetParentFolderName(here) & "\src\cli.mjs"
sh.CurrentDirectory = fso.GetParentFolderName(here)
rc = sh.Run("""" & nodeExe & """ """ & cli & """ launch", 0, True)
If rc <> 0 Then
  MsgBox "Antigravity failed to start." & vbCrLf & vbCrLf & _
         "Run this for details:" & vbCrLf & _
         "  node src\cli.mjs doctor", 16, "antigravity-keepalive"
End If
