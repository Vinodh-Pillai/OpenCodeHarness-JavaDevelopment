# CodeFactory Backend

This lightweight backend enforces chain-of-command rules server-side for local harness runtime endpoints.

## Start

```powershell
$env:CODEFACTORY_API_TOKEN="dev-token"
python codefactory-platform/backend/app.py
```

## Backend Runtime

The legacy Windows Task Scheduler integration is disabled. Start the backend, PostgreSQL scheduler, worker supervisor, and watchdog through the daemon manager, or let Visioner/bootstrap start the backend when it is stopped:

```powershell
Start-Process -FilePath "conhost.exe" -ArgumentList @("--headless", "powershell.exe", "-WindowStyle", "Hidden", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "codefactory-platform/backend/runtime_daemons.ps1", "-Action", "start") -WorkingDirectory "C:\path\to\codefactory-opencode-100x" -WindowStyle Hidden
Start-Process -FilePath "conhost.exe" -ArgumentList @("--headless", "powershell.exe", "-WindowStyle", "Hidden", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "codefactory-platform/backend/runtime_daemons.ps1", "-Action", "restart") -WorkingDirectory "C:\path\to\codefactory-opencode-100x" -WindowStyle Hidden
python codefactory-platform/backend/runtime_daemons.py bootstrap
python codefactory-platform/backend/runtime_daemons.py status
```

On Windows, invoke `start` and `restart` only through the headless conhost `runtime_daemons.ps1` wrapper so the caller never blocks on daemon lifecycle work. Verify with `status` and `/api/scheduler` after the background launch returns.

The daemon manager returns immediately after spawning background processes. `bootstrap` first checks backend health and starts the runtime only when the backend is stopped, which is the intended Visioner/harness entrypoint behavior. Service PID/log state lives under `CODEFACTORY_RUNTIME_HOME` or the default user-local runtime home.

`CODEFACTORY_RUNTIME_HOME` defaults to `%LOCALAPPDATA%\CodeFactory` on Windows and `~/.local/state/codefactory` on Linux/macOS.

The scheduler also imports durable common inbox requests from:

`<runtime-home>/inbox/pending/<shard>/<request_id>.json`

Imported request files move to `processing/<shard>/<request_id>.pid-<pid>.json`, then `done/<run_id>/<request_id>.json` or `failed/<run_id-or-unknown>/<request_id>.json`. Runtime artifacts are stored under `runs/<run_id>`.

Tools should set:

```powershell
$env:CODEFACTORY_API_URL="http://127.0.0.1:8711"
$env:CODEFACTORY_API_TOKEN="dev-token"
```

## Current Persistence

The OpenCode harness runs in PostgreSQL-backed mode. Runtime tools call the backend API, and the backend persists accepted async events in the `runtime_outbox_events` table.

The backend also writes local mirror artifacts for human inspection under the common runtime home, including:

`runs/<run_id>/dashboard/task-matrix.json`

## PostgreSQL Contract

`schema.sql` defines the PostgreSQL runtime tables. PostgreSQL is required for scheduler/runtime operation; `CODEFACTORY_RUNTIME_HOME/runs/<run_id>` is a mirror for dashboard, session, prompt, and log evidence only.

## Optional Redis Acceleration

Redis is optional and non-authoritative. Enable it for faster scheduler wakeups and UI/event fanout after PostgreSQL commits:

```powershell
$env:CODEFACTORY_REDIS_ENABLED="1"
$env:CODEFACTORY_REDIS_URL="redis://192.168.4.102:30379"
```

Redis is deployed in the same local/dev Kubernetes environment as PostgreSQL through `codefactory-platform/kubernetes/redis-dev.yaml`, but only after `node tools/preflight_redis_kubernetes.js` proves no existing `codefactory-redis` deployment or pods are present. If Redis already exists, inspect or repair that resource instead of applying another manifest. PostgreSQL remains the source of truth for tasks, handoffs, claims, locks, retries, and audit history. Redis publish failures are recorded as skipped acceleration and do not make an accepted PostgreSQL enqueue fail. If Redis is unavailable, the scheduler continues through PostgreSQL `LISTEN/NOTIFY` and polling fallback.
