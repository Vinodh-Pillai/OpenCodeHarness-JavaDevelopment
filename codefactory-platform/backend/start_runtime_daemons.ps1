$root = Resolve-Path -LiteralPath "."
$env:CODEFACTORY_PG_URL = "postgresql://codefactory@192.168.4.102:30432/codefactory"
$env:CODEFACTORY_PG_READONLY_URL = "postgresql://codefactory@192.168.4.102:30432/codefactory"
$logDir = Join-Path $root "project/.agent-runtime/current/scheduler/logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

Start-Process -FilePath "conhost.exe" -ArgumentList @("--headless", "powershell.exe", "-WindowStyle", "Hidden", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "codefactory-platform/backend/runtime_daemons.ps1", "-Action", "start") -WorkingDirectory $root -WindowStyle Hidden
