$env:CODEFACTORY_PG_URL = "postgresql://codefactory@192.168.4.102:30432/codefactory"
$env:CODEFACTORY_PG_READONLY_URL = "postgresql://codefactory@192.168.4.102:30432/codefactory"
$env:CODEFACTORY_API_TOKEN = "local-dev"
$out = "project/.agent-runtime/current/scheduler/logs/backend.stdout.log"
$err = "project/.agent-runtime/current/scheduler/logs/backend.stderr.log"
Start-Process -FilePath "python" -ArgumentList @("codefactory-platform/backend/app.py") -WorkingDirectory (Get-Location) -RedirectStandardOutput $out -RedirectStandardError $err -WindowStyle Hidden -PassThru
