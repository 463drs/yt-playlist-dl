' Starts the app in the background (no console, no browser tab).
' For auto-start at login: Win+R -> shell:startup -> put a shortcut to this file there.
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = dir
sh.Run """" & dir & "\.venv\Scripts\pythonw.exe"" """ & dir & "\app.py"" --no-browser", 0, False
