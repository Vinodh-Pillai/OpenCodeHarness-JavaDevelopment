param(
  [ValidateSet("start", "restart", "service-install", "service-uninstall", "service-status", "service-start")]
  [string]$Action = "start",
  [string]$OpFile = "",
  [string]$TaskName = "CodeFactory Runtime"
)

$ErrorActionPreference = "Stop"
$Root = Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..")
Set-Location -LiteralPath $Root
$SelectedFolder = if ($env:CODEFACTORY_SELECTED_FOLDER) { $env:CODEFACTORY_SELECTED_FOLDER } else { (Get-Location).Path }
$RuntimeHome = if ($env:CODEFACTORY_RUNTIME_HOME) { $env:CODEFACTORY_RUNTIME_HOME } elseif ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "CodeFactory" } else { Join-Path $env:USERPROFILE "AppData\Local\CodeFactory" }
$Runtime = Join-Path $RuntimeHome "service\scheduler"
$LogDir = Join-Path $Runtime "logs"
$PidFile = Join-Path $Runtime "daemons.json"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Write-JsonResult($value) {
  $value | ConvertTo-Json -Depth 12
}

function Get-CodeFactoryDaemonProcesses {
  Get-CimInstance Win32_Process |
    Where-Object {
      $cmd = ($_.CommandLine -replace '\\','/')
      $cmd -like '*codefactory-platform/backend/app.py*' -or
      $cmd -like '*codefactory-platform/backend/scheduler_python.py*' -or
      $cmd -like '*codefactory-platform/backend/runtime_watchdog_python.py*' -or
      $cmd -like '*codefactory-platform/backend/scheduler_daemon.js*' -or
      $cmd -like '*codefactory-platform/backend/runtime_watchdog.js*'
    }
}

function Stop-CodeFactoryDaemons {
  $killed = @()
  foreach ($proc in Get-CodeFactoryDaemonProcesses) {
    try {
      & taskkill.exe /PID $proc.ProcessId /T /F | Out-Null
      $killed += @{ pid = $proc.ProcessId; command = $proc.CommandLine }
    } catch {}
  }
  Write-JsonResult @{ ok = $true; action = "stop"; killed = $killed }
}

function Start-CodeFactoryDaemons {
  $env:CODEFACTORY_SELECTED_FOLDER = $SelectedFolder
  $env:CODEFACTORY_DAEMON_POWERSHELL_CHILD = "1"
  $stdout = Join-Path $LogDir "runtime_daemons.wrapper.stdout.log"
  $stderr = Join-Path $LogDir "runtime_daemons.wrapper.stderr.log"
  if ($OpFile) {
    $proc = Start-Process -FilePath "node" -ArgumentList @("codefactory-platform/backend/restart_supervisor.js", "--op-file", $OpFile, "--action", $Action) -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru -Wait
  } else {
    # Preserve validated launcher intent: py -u "codefactory-platform/backend/runtime_daemons.py" start
    $proc = Start-Process -FilePath "py" -ArgumentList @("-u", "codefactory-platform/backend/runtime_daemons.py", "start") -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru -Wait
  }
  if (Test-Path -LiteralPath $stdout) { Get-Content -LiteralPath $stdout -Raw }
  if ($proc.ExitCode -ne 0) {
    if (Test-Path -LiteralPath $stderr) { Get-Content -LiteralPath $stderr -Raw | Write-Error }
    exit $proc.ExitCode
  }
}

function Get-CodeFactoryScheduledTask {
  Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}

function Install-CodeFactoryScheduledTask {
  # Windows Task Scheduler is intentionally not used as the runtime owner.
  Write-JsonResult @{ ok = $false; action = "service-install"; deprecated = $true; error = "Windows Task Scheduler integration is disabled. Start the backend with -Action start; Visioner/bootstrap can start it when stopped."; runtime_home = $RuntimeHome; root = $Root }
  exit 2
}

function Uninstall-CodeFactoryScheduledTask {
  Write-JsonResult @{ ok = $false; action = "service-uninstall"; deprecated = $true; error = "Windows Task Scheduler integration is disabled." }
  exit 2
}

function Get-CodeFactoryScheduledTaskStatus {
  Write-JsonResult @{ ok = $true; action = "service-status"; deprecated = $true; scheduler_task_used = $false; runtime_home = $RuntimeHome }
}

function Start-CodeFactoryScheduledTask {
  Write-JsonResult @{ ok = $false; action = "service-start"; deprecated = $true; error = "Windows Task Scheduler integration is disabled. Use -Action start." }
  exit 2
}

if ($Action -eq "service-install") {
  Install-CodeFactoryScheduledTask
  exit 0
}
if ($Action -eq "service-uninstall") {
  Uninstall-CodeFactoryScheduledTask
  exit 0
}
if ($Action -eq "service-status") {
  Get-CodeFactoryScheduledTaskStatus
  exit 0
}
if ($Action -eq "service-start") {
  Start-CodeFactoryScheduledTask
  exit 0
}

if ($Action -eq "restart") {
  Stop-CodeFactoryDaemons
}
Start-CodeFactoryDaemons
