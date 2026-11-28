# start.ps1 - opens the dedicated automation Chrome, 15 worker tabs, then runs the fleet.
# Desktop shortcut -> powershell -NoExit -File start.ps1 -> node runner.js (this window).
# Closing this window sends CTRL_CLOSE -> node exits -> its child Chrome is killed.
#
# Fleet: worker ids 51..65 only (no mirror ids), poll /api/get-data every 5 s.
# Logs: every event is printed here (and mirrored to logs\runner.log) plus a live status line.

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = 'C:\Program Files\OpenClawDesk\resources\node\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }

try { $Host.UI.RawUI.WindowTitle = 'PortPos Nagad - 15 workers (51..65)' } catch {}
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

Write-Host ''
Write-Host '  ========================================================' -ForegroundColor DarkGray
Write-Host '   PortPos -> Nagad   |   15 workers  |  ids 51..65 only' -ForegroundColor Cyan
Write-Host '   Tabs site khola thakbe; get-data theke row ashlei kaj shuru.' -ForegroundColor DarkGray
Write-Host '   Protita row age disk e freeze hoy (jobs\) tarpor portal.' -ForegroundColor DarkGray
Write-Host ''
Write-Host '   LIVE: nicher line protita pass e update hoy -' -ForegroundColor DarkGray
Write-Host '     chrome :9333 | parked 15/15 | running N | polls N | hits N' -ForegroundColor DarkGray
Write-Host '   DATA / JOB / invoice / FAIL line gulo tar upore print hoy.' -ForegroundColor DarkGray
Write-Host ''
Write-Host '   Pura log file: logs\runner.log   (2nd window: watch.ps1)' -ForegroundColor DarkGray
Write-Host '   Ei window bondho korle script + Chrome dui tai theme jabe.' -ForegroundColor DarkGray
Write-Host '  ========================================================' -ForegroundColor DarkGray
Write-Host ''

Push-Location $here
try {
    & $node (Join-Path $here 'runner.js') @args
    $code = $LASTEXITCODE
}
finally {
    Pop-Location
}
Write-Host ''
Write-Host "  runner exited (code $code). Window khola ache; abar chalate ei shortcut-i double-click koro." -ForegroundColor DarkYellow
