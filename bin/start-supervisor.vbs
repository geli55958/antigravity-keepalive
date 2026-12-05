' Start the antigravity-keepalive supervisor with no console window.
' This file must stay pure ASCII: VBScript reads it using the system ANSI code
' page, so UTF-8 multi-byte characters would be parsed as invalid syntax and
' wscript would show a modal error dialog that hangs until dismissed.
Option Explicit
Dim sh, fso, here, nodeExe, cli
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "node.exe"
If fso.FileExists("C:\Program Files\nodejs\node.exe") Then nodeExe = "C:\Program Files\nodejs\node.exe"
cli = fso.GetParentFolderName(here) & "\src\cli.mjs"
sh.CurrentDirectory = fso.GetParentFolderName(here)
sh.Run """" & nodeExe & """ """ & cli & """ supervisor""", 0, False
