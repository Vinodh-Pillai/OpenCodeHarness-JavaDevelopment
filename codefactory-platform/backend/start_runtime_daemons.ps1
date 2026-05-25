$root = Resolve-Path -LiteralPath "."
$env:CODEFACTORY_PG_URL = "postgresql://codefactory@192.168.4.102:30432/codefactory"
$env:CODEFACTORY_PG_READONLY_URL = "postgresql://codefactory@192.168.4.102:30432/codefactory"
$logDir = Join-Path $root "project/.agent-runtime/current/scheduler/logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

python codefactory-platform/backend/runtime_daemons.py start
