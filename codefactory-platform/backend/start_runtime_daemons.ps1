$root = Resolve-Path -LiteralPath "."
$env:CODEFACTORY_PG_URL = "postgresql://codefactory@192.168.4.102:30432/codefactory"
$env:CODEFACTORY_PG_READONLY_URL = "postgresql://codefactory@192.168.4.102:30432/codefactory"
$logDir = Join-Path $root "project/.agent-runtime/current/scheduler/logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$backendOut = Join-Path $logDir "backend.stdout.log"
$backendErr = Join-Path $logDir "backend.stderr.log"
$orchestratorOut = Join-Path $logDir "agent-orchestrator.stdout.log"
$orchestratorErr = Join-Path $logDir "agent-orchestrator.stderr.log"

$backend = Start-Process -FilePath "python" -ArgumentList @("codefactory-platform/backend/app.py") -WorkingDirectory $root -RedirectStandardOutput $backendOut -RedirectStandardError $backendErr -WindowStyle Hidden -PassThru
$agentOrchestrator = Start-Process -FilePath "node" -ArgumentList @("codefactory-platform/backend/scheduler_daemon.js") -WorkingDirectory $root -RedirectStandardOutput $orchestratorOut -RedirectStandardError $orchestratorErr -WindowStyle Hidden -PassThru

@{
  backend_pid = $backend.Id
  agent_orchestrator_pid = $agentOrchestrator.Id
  backend_stdout = "project/.agent-runtime/current/scheduler/logs/backend.stdout.log"
  backend_stderr = "project/.agent-runtime/current/scheduler/logs/backend.stderr.log"
  agent_orchestrator_stdout = "project/.agent-runtime/current/scheduler/logs/agent-orchestrator.stdout.log"
  agent_orchestrator_stderr = "project/.agent-runtime/current/scheduler/logs/agent-orchestrator.stderr.log"
} | ConvertTo-Json
