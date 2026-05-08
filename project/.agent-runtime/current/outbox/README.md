# Runtime Outbox

Runtime tools enqueue PostgreSQL-bound events with `write_mode: async`.

When backend configuration is present, tools can post directly to `/runtime/outbox`.

When `project/.agent-runtime/current/runtime-config.json` has `backend.enabled: false`, or when `CODEFACTORY_API_URL` / `CODEFACTORY_API_TOKEN` are not configured, runtime tools write local JSON events here with `postgres_push_pending: true`. This file-backed mode is intentional and should not attempt backend logging.

Later, run:

```text
/cf-runtime-push
```

That command uses `cf_runtime_push_push_outbox` to push local JSON events to the backend only when `backend.enabled` is true and required environment variables exist. Successful events are archived under:

```text
project/.agent-runtime/current/archive/pushed-events/
```

Archived records include receipt ids, source file paths, push time, backend receipt payload, and the pushed event with `postgres_push_pending: false`.
