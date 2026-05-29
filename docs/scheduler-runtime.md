# Scheduler Runtime

CodeFactory scheduler mode makes PostgreSQL the authoritative runtime state. Parent agents enqueue durable handoffs/tasks; receiver worker must claim and start its own task before analysis or edits. `.agent-runtime/current` is a mirror for prompts, logs, sessions, and dashboard evidence only.

## Runtime Setup

Run local/dev Postgres in the connected Kubernetes cluster only after singleton preflight proves no existing Postgres deployment or pods are present:

```text
node tools/preflight_kubernetes_singleton.js postgres
kubectl apply -f codefactory-platform/kubernetes/postgres-dev.yaml
```

If preflight reports an existing `codefactory-postgres` deployment or pod, inspect or repair that resource instead of applying another manifest. The committed dev manifest must remain `replicas: 1`.

The committed dev manifest stores `/var/lib/postgresql/data` on the `codefactory-postgres-data` PersistentVolumeClaim, not `emptyDir`, so pod restarts do not discard scheduler/runtime rows. The PVC depends on the cluster's default storage class or an equivalent dynamically provisioned volume; deleting the PVC, deleting the namespace, or losing the underlying cluster storage still deletes the database data.

The default database URL is `postgresql://codefactory@192.168.4.102:30432/codefactory`, exposed by the `codefactory-postgres` NodePort service in the `codefactory-dev` namespace. Set `CODEFACTORY_PG_READONLY_URL` to the same value for read-only inspection tools unless a separate read-only database user is provisioned.

For isolated offline development, explicitly override `CODEFACTORY_PG_URL` to another PostgreSQL instance:

Run local setup. If no database URL is configured, the bootstrap uses the Kubernetes default `postgresql://codefactory@192.168.4.102:30432/codefactory`:

```text
python codefactory-platform/backend/runtime_bootstrap.py
```

The bootstrap applies `codefactory-platform/backend/schema.sql` through `psycopg`; it does not require local `psql`.

The committed Kubernetes manifest is local/dev-only and uses Postgres trust auth on the exposed dev NodePort. Use a locked-down override for shared machines.

## Scheduler

Start the lightweight Python scheduler daemon:

```text
python codefactory-platform/backend/scheduler_python.py
```

For a global OpenCode install, use the mirrored scheduler script and point it at the selected project folder:

```text
CODEFACTORY_SELECTED_FOLDER=. python ~/.config/opencode/scheduler/scheduler_python.py
```

The global scheduler has a local/dev default database URL of `postgresql://codefactory@192.168.4.102:30432/codefactory`, matching the committed Kubernetes Postgres service. Override `CODEFACTORY_PG_URL` only when using a different database.

Run it continuously in a separate terminal before or during a factory run:

```text
python ~/.config/opencode/scheduler/scheduler_python.py
```

The Python scheduler and handoff router read `tasks`, `handoffs`, `worker_processes`, and `scheduler_state` from PostgreSQL. File artifacts are not authoritative. By default, the Python scheduler polls every 30 seconds; override with `CODEFACTORY_PY_SCHEDULER_POLL_SECONDS` only for local diagnostics.

On Windows, run daemon `start` and `restart` in the background with `Start-Process -FilePath "conhost.exe" -ArgumentList @("--headless", "powershell.exe", "-WindowStyle", "Hidden", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "codefactory-platform/backend/runtime_daemons.ps1", "-Action", "restart") -WorkingDirectory "<repo-root>" -WindowStyle Hidden`. Verify with `python codefactory-platform/backend/runtime_daemons.py status` and `GET /api/scheduler` after the background launch returns.

Redis acceleration is opt-in for local/dev. Enable only with `CODEFACTORY_REDIS_ENABLED=1` and `CODEFACTORY_REDIS_URL=redis://192.168.4.102:30379`. Before any Kubernetes Redis apply, run `node tools/preflight_redis_kubernetes.js`; if a `codefactory-redis` deployment or pod already exists, inspect/repair the existing resource instead of creating another pod. Redis is Kubernetes-only for the shared local/dev setup and is deployed by `codefactory-platform/kubernetes/redis-dev.yaml` in the `codefactory-dev` namespace through release-agent tooling only. Redis carries wakeup/event hints only. A task is successful only after PostgreSQL commits; scheduler claims, locks, retries, and recovery still happen in PostgreSQL. If Redis is down or misses an event, scheduler `LISTEN/NOTIFY` and polling continue to recover from PostgreSQL. `scheduler_state.metadata.redis_acceleration` reports `enabled`, `url_configured`, cheap `reachable` status when known, `last_error` after listener/publish failures, and `authoritative: false`.

Set `CODEFACTORY_OPENCODE_WORKER_COMMAND` to an argv-style template to override the default worker launch command. Supported placeholders are `{task_id}`, `{role}`, `{selected_folder}`, `{resolved_selected_folder}`, and `{prompt_file}`. If unset, the worker supervisor uses `opencode run --agent build --dir {resolved_selected_folder} --format json Follow-attached-CodeFactory-worker-bootstrap --file {prompt_file}`. Before launch, the supervisor provisions the selected folder with the CodeFactory OpenCode catalog from `project/.opencode` and `project/opencode.jsonc`. CodeFactory role files may remain native `mode: subagent`; the primary build wrapper receives the explicit CodeFactory role in the bootstrap prompt and the supervisor supplies the role model. First-attempt non-developer roles use `local-llm/Qwen/Qwen3.6-27B-FP8`, developer first attempts use `local-implementation/Qwen/Qwen3.6-27B-FP8`, and retry overrides use `openai/gpt-5.5`. Overrides are sanitized to keep `--agent build` so subagent role files are not launched as primary CLI agents.

## Lifecycle

1. Parent records an enqueue-only handoff/task with status `ready` and `started: false`.
2. Python scheduler polls role inboxes and concurrency limits.
3. Scheduler writes a deterministic worker prompt under the run runtime root and names project-relative artifact paths for the selected folder.
4. Scheduler launches `codefactory-platform/backend/worker_supervisor_python.py`, a non-LLM wrapper.
5. The supervisor claims atomically, provisions the selected folder catalog, writes session/start artifact, and heartbeats task, attempt, worker, and edit-lock leases on a timer. The LLM worker must not call heartbeat tools.
6. The LLM worker runs through the primary build wrapper with an explicit assigned-role bootstrap and writes exactly one worker-outbox artifact with `role`, `type=handoff|result|blocker`, `inputs_read`, `artifacts_created`, `source_citations`, `role_decisions`, and `terminal_artifact`. Developer outboxes must also name `implementation_target`.
7. The supervisor reads the worker-outbox artifact and performs PostgreSQL handoff/result/blocker mutation directly, avoiding LLM-owned heartbeat and core enqueue calls. If the exact expected outbox file is missing beyond `CODEFACTORY_WORKER_MISSING_OUTBOX_SECONDS`, the supervisor records a bounded `missing_handoff` retry/blocker instead of waiting indefinitely.
   - Non-parent-return handoffs must use `spawn_required:true` and create a new scheduler-backed receiver task.
   - Parent-return handoffs must use `spawn_required:false`, target the immediate parent role, name a substantive return artifact, acquire `parent_return_locks`, mark the child done, store `parent_return_context`, and requeue the persisted parent branch with `spawn_required:true`. They must not create a Visioner loop or duplicate child task.
   - Parallel PII cohorts use run-scoped metadata: `delivery_mode=parallel_pii_cohorts`, `active_pii_ids`, `cohort_id`, `parallel_pii_policy`, and isolated validation paths. Dashboard lanes group tasks by `run_id`, `active_pii_id`, and `cohort_id`; `.agent-runtime/current` is only a mirror.
8. The supervisor keeps raw stdout/stderr logs and writes a readable chat transcript beside them at `.agent-runtime/current/scheduler/logs/<worker_id>.chat.log`.
8. Each research-and-repair loop must begin from a clean local workspace and fresh runtime: delete files under the selected project folder, clear local runtime mirror state, and clear targeted CodeFactory PostgreSQL runtime/orchestration state before enqueueing a fresh Visioner task. PostgreSQL remains the source of truth during execution; cleanup must not drop schemas/databases or touch unrelated external data.
9. Worker completes with result, next handoff, blocker, or failure.
10. Scheduler reaps stale workers, records retry context, releases locks, and requeues while retries remain.
11. Worker process rows record supervisor and child PIDs; stop/reap paths terminate the child process tree so stopped loops do not leave orphaned OpenCode workers.

## Run Archive

Use `cf_runtime_archive_run` or `POST /runtime/archive-run` after a run has a final outcome. The archive action marks the PostgreSQL `runs` row as `status=completed` with `outcome=success|failure`, writes a `run_archives` row, records a `run_archive` outbox event, and moves selected-folder directories matching `.agent-*` into `.agent-archive/<success|failure>/<run_id>/<timestamp>/`.

Old runs remain in PostgreSQL for analysis. The command deck groups them as `Active Run`, `Completed Run - Success`, and `Completed Run - Failure` collapsed panels so failed and successful histories stay available without cluttering the active-run view.
