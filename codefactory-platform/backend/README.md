# CodeFactory Backend

This lightweight backend enforces chain-of-command rules server-side for local harness runtime endpoints.

## Start

```powershell
$env:CODEFACTORY_API_TOKEN="dev-token"
python codefactory-platform/backend/app.py
```

Tools should set:

```powershell
$env:CODEFACTORY_API_URL="http://127.0.0.1:8711"
$env:CODEFACTORY_API_TOKEN="dev-token"
```

## Current Persistence

The OpenCode harness runs in PostgreSQL-backed mode. Runtime tools call the backend API, and the backend persists accepted async events in the `runtime_outbox_events` table.

The backend also writes local mirror artifacts for human inspection, including:

`.agent-runtime/current/dashboard/task-matrix.json`

## PostgreSQL Contract

`schema.sql` defines the PostgreSQL runtime tables. PostgreSQL is required for scheduler/runtime operation; `.agent-runtime/current` is a mirror for dashboard, session, prompt, and log evidence only.

## Optional Redis Acceleration

Redis is optional and non-authoritative. Enable it for faster scheduler wakeups and UI/event fanout after PostgreSQL commits:

```powershell
$env:CODEFACTORY_REDIS_ENABLED="1"
$env:CODEFACTORY_REDIS_URL="redis://192.168.4.102:30379"
```

Redis is deployed in the same local/dev Kubernetes environment as PostgreSQL through `codefactory-platform/kubernetes/redis-dev.yaml`. PostgreSQL remains the source of truth for tasks, handoffs, claims, locks, retries, and audit history. Redis publish failures are recorded as skipped acceleration and do not make an accepted PostgreSQL enqueue fail. If Redis is unavailable, the scheduler continues through PostgreSQL `LISTEN/NOTIFY` and polling fallback.
