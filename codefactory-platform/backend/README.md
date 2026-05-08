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

The OpenCode harness can run in two modes.

### File-Backed Mode

If `CODEFACTORY_API_URL` or `CODEFACTORY_API_TOKEN` is not configured, runtime tools do not repeatedly attempt backend or PostgreSQL calls. They use local files under:

`.agent-runtime/current`

This is the default offline/local mode. Events are written to local outbox files with `postgres_push_pending: true` so they can be pushed to PostgreSQL later.

### Backend/PostgreSQL Mode

If both `CODEFACTORY_API_URL` and `CODEFACTORY_API_TOKEN` are configured, runtime tools call the backend. The backend durably mirrors accepted async events into:

`.agent-runtime/current/outbox/*.json`

It also updates:

`.agent-runtime/current/dashboard/task-matrix.json`

## PostgreSQL Contract

`schema.sql` defines the PostgreSQL tables expected for the production persistence layer. PostgreSQL is optional for local operation. When database connection configuration is absent, the harness should continue file-backed and preserve push-ready outbox artifacts for later synchronization.
