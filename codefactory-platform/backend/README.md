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
