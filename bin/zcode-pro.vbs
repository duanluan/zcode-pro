' ZCode Pro silent launcher (Windows)
' Runs zcode-pro.cmd with a hidden window: shortcut launches leave no console window
' behind while the helper/injection processes keep the enhancements alive.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = """" & dir & "\zcode-pro.cmd"""
If WScript.Arguments.Count > 0 Then
  Dim parts()
  ReDim parts(WScript.Arguments.Count - 1)
  For i = 0 To WScript.Arguments.Count - 1
    ' Strip double quotes from arguments (Windows file names cannot contain them):
    ' quotes pasted into cmd /c close early and the rest runs as commands
    parts(i) = """" & Replace(WScript.Arguments(i), """", "") & """"
  Next
  cmd = cmd & " " & Join(parts, " ")
End If
' Run the batch through cmd.exe: wscript running a .cmd directly misbehaves on some machines (issue #1)
sh.Run "cmd.exe /d /c " & cmd, 0, False
