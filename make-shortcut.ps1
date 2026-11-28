# make-shortcut.ps1 — creates the desktop shortcut "PortPos Nagad 15" that runs start.ps1.
# Closing the terminal window stops the whole script (and the dedicated Chrome).
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$ps1  = Join-Path $here 'start.ps1'
if (-not (Test-Path $ps1)) { throw "start.ps1 missing at $ps1" }

$desktop = [Environment]::GetFolderPath('Desktop')
$lnk     = Join-Path $desktop 'PortPos Nagad 15.lnk'

$shell = New-Object -ComObject WScript.Shell
$sc = $shell.CreateShortcut($lnk)
$sc.TargetPath       = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$sc.Arguments        = "-NoExit -NoLogo -ExecutionPolicy Bypass -File `"$ps1`""
$sc.WorkingDirectory = $here
$sc.IconLocation     = "$env:SystemRoot\System32\shell32.dll,137"
$sc.Description      = 'PortPos -> Nagad automation, 15 workers (51-65)'
$sc.WindowStyle      = 1
$sc.Save()

Write-Host "shortcut created: $lnk"
