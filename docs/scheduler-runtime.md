# Scheduler Runtime

CodeFactory scheduler mode makes PostgreSQL the authoritative runtime state. Parent agents enqueue durable handoffs/tasks; receiver worker must claim and start its own task before analysis or edits. `.agent-runtime/current` is a mirror for prompts, logs, sessions, and dashboard evidence only.

## Runtime Setup

Run local Postgres from the harness Compose file:

```text
docker compose -f codefactory-platform/docker-compose.postgres.yml up -d postgres
```

Run local setup. If no database URL is configured, the bootstrap uses the local default `postgresql://codefactory@127.0.0.1:55432/codefactory`:

```text
python codefactory-platform/backend/runtime_bootstrap.py
```

If `CODEFACTORY_POSTGRES_COMPOSE=codefactory-platform/docker-compose.postgres.yml`, setup starts its `postgres` service before applying `codefactory-platform/backend/schema.sql`.

The committed Compose file is local-only and uses Postgres trust auth on the exposed dev port. Use a locked-down override for shared machines.

## Scheduler

Start the lightweight scheduler daemon:

```text
node codefactory-platform/backend/scheduler_daemon.js
```

For a global OpenCode install, use the mirrored scheduler script and point it at the selected project folder:

```text
CODEFACTORY_SELECTED_FOLDER=. node ~/.config/opencode/scheduler/scheduler_daemon.js
```

The global scheduler has a local default database URL of `postgresql://codefactory@127.0.0.1:55432/codefactory`, matching the committed local Postgres Compose service. Override `CODEFACTORY_PG_URL` only when using a different database.

Run it continuously in a separate terminal before or during a factory run:

```text
node ~/.config/opencode/scheduler/scheduler_daemon.js
```

The scheduler and handoff router read `tasks`, `handoffs`, `worker_processes`, and `scheduler_state` from PostgreSQL. File artifacts are not authoritative.

Set `CODEFACTORY_OPENCODE_WORKER_COMMAND` to an argv-style template to override the default worker launch command. Supported placeholders are `{task_id}`, `{role}`, `{selected_folder}`, and `{prompt_file}`. If unset, the scheduler uses `opencode run --agent {role} --dir {selected_folder} --format json -f {prompt_file} run-scheduler-worker`.

## Lifecycle

1. Parent records an enqueue-only handoff/task with status `ready` and `started: false`.
2. Scheduler polls role inboxes and concurrency limits.
3. Scheduler writes a deterministic worker prompt under `project/.agent-runtime/current/scheduler/prompts/`.
4. Scheduler launches `codefactory-platform/backend/worker_supervisor.js`, a non-LLM wrapper.
5. The supervisor claims atomically, writes session/start artifact, and heartbeats task, attempt, worker, and edit-lock leases on a timer.
6. Worker completes with result, next handoff, blocker, or failure.
7. Scheduler reaps stale workers, records retry context, releases locks, and requeues while retries remain.
