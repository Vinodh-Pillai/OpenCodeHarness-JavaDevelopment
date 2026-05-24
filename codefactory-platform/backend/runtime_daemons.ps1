param(
  [ValidateSet("start", "restart")]
  [string]$Action = "start"
)

$ErrorActionPreference = "Stop"
$Root = Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..")
$SelectedFolder = if ($env:CODEFACTORY_SELECTED_FOLDER) { $env:CODEFACTORY_SELECTED_FOLDER } else { "C:\Users\vinog\Documents\projects\StickAnimation" }
$Runtime = Join-Path $SelectedFolder ".agent-runtime\current\scheduler"
$LogDir = Join-Path $Runtime "logs"
$PidFile = Join-Path $Runtime "daemons.json"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Get-CodeFactoryDaemonProcesses {
  Get-CimInstance Win32_Process |
    Where-Object {
      $cmd = ($_.CommandLine -replace '\\','/')
      $cmd -like '*codefactory-platform/backend/app.py*' -or
      $cmd -like '*codefactory-platform/backend/scheduler_daemon.js*' -or
      $cmd -like '*codefactory-platform/backend/runtime_watchdog.js*'
    }
}

function Stop-CodeFactoryDaemons {
  $killed = @()
  foreach ($proc in Get-CodeFactoryDaemonProcesses) {
    try {
      Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop
      $killed += @{ pid = $proc.ProcessId; command = $proc.CommandLine }
    } catch {}
  }
  @{ ok = $true; action = "stop"; killed = $killed } | ConvertTo-Json -Depth 8
}

function Start-CodeFactoryDaemons {
  $env:CODEFACTORY_SELECTED_FOLDER = $SelectedFolder
  $env:CODEFACTORY_PG_URL = "postgresql://codefactory@192.168.4.102:30432/codefactory"
  $env:CODEFACTORY_PG_READONLY_URL = "postgresql://codefactory@192.168.4.102:30432/codefactory"
  $backend = Start-Process -FilePath "python" -ArgumentList @("codefactory-platform/backend/app.py") -WorkingDirectory $Root -WindowStyle Hidden -PassThru
  $scheduler = Start-Process -FilePath "node" -ArgumentList @("codefactory-platform/backend/scheduler_daemon.js") -WorkingDirectory $Root -WindowStyle Hidden -PassThru
  $watchdog = Start-Process -FilePath "node" -ArgumentList @("codefactory-platform/backend/runtime_watchdog.js") -WorkingDirectory $Root -WindowStyle Hidden -PassThru
  $state = @{
    backend_pid = $backend.Id
    agent_orchestrator_pid = $scheduler.Id
    runtime_watchdog_pid = $watchdog.Id
    selected_folder = $SelectedFolder
    updated_at = (Get-Date).ToUniversalTime().ToString("o")
  }
  [System.IO.File]::WriteAllText($PidFile, ($state | ConvertTo-Json -Depth 8), [System.Text.UTF8Encoding]::new($false))
  @{ ok = $true; action = "start"; backend_pid = $backend.Id; agent_orchestrator_pid = $scheduler.Id; runtime_watchdog_pid = $watchdog.Id } | ConvertTo-Json -Depth 8
}

if ($Action -eq "restart") {
  Stop-CodeFactoryDaemons
}
Start-CodeFactoryDaemons
