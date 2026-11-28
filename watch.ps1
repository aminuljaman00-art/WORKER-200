# watch.ps1 - second-window live log for the PortPos -> Nagad fleet.
#
#   Start menu / Run:   powershell -NoExit -ExecutionPolicy Bypass -File "<this folder>\watch.ps1"
#   Or: double-click the desktop shortcut "PortPos Logs".
#
# Tails logs\runner.log (which is the full console mirror: runner events + every worker line)
# and colours the important ones. Ctrl+C stops watching; the fleet keeps running.

param(
    [int]$Tail = 40,
    [string]$Log
)

$ErrorActionPreference = 'SilentlyContinue'
if (-not $Log) { $Log = Join-Path $PSScriptRoot 'logs\runner.log' }

try { $Host.UI.RawUI.WindowTitle = 'PortPos Nagad - live log' } catch {}

Clear-Host
Write-Host ''
Write-Host '  ==================================================' -ForegroundColor DarkGray
Write-Host '   PortPos -> Nagad  |  LIVE LOG' -ForegroundColor Cyan
Write-Host "   $Log" -ForegroundColor DarkGray
Write-Host '   DATA = row delivered | JOB = worker stage | red = problem' -ForegroundColor DarkGray
Write-Host '   Ctrl+C shudhu ei window bondho kore - fleet cholu thake.' -ForegroundColor DarkGray
Write-Host '  ==================================================' -ForegroundColor DarkGray
Write-Host ''

while (-not (Test-Path $Log)) {
    Write-Host "  waiting for $Log ..." -ForegroundColor DarkYellow
    Start-Sleep -Milliseconds 800
}

Get-Content -Path $Log -Tail $Tail -Wait -Encoding UTF8 | ForEach-Object {
    $line = $_
    # runner.log lines look like: [2026-11-28T17:12:03.123Z] [09:12:03] text  -> keep the short time only
    $shown = [regex]::Replace($line, '^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\]\s*', '')

    if ($shown -match '>>> DATA|RAW HIT|JOB start|SUCCESS|invoice ') {
        Write-Host $shown -ForegroundColor Green
    }
    elseif ($shown -match 'FAIL|failed|error|Error|!!|crash|timeout|NO_REPORT|declined') {
        Write-Host $shown -ForegroundColor Red
    }
    elseif ($shown -match 'dispatch seen|otp|pin|account|checkout|parked again|queued') {
        Write-Host $shown -ForegroundColor Yellow
    }
    elseif ($shown -match 'poll alive|=====|tab w') {
        Write-Host $shown -ForegroundColor DarkGray
    }
    else {
        Write-Host $shown
    }
}
