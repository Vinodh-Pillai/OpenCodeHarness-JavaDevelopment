# Scheduler Runtime

CodeFactory scheduler mode makes PostgreSQL the authoritative runtime state. Parent agents enqueue durable handoffs/tasks; receiver worker must claim and start its own task before analysis or edits. Run-scoped `.agent-runtime/runs/<run_id>/current` stores prompts, logs, sessions, worker outboxes, handoffs, and dashboard evidence for the active run. Legacy `.agent-runtime/current` is compatibility-read fallback and local mirror evidence only.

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

Start or restart the scheduler through the daemon manager. On Windows, daemon `start` and `restart` must run in the background through the approved headless conhost wrapper:

```text
Start-Process -FilePath "conhost.exe" -ArgumentList @("--headless", "powershell.exe", "-WindowStyle", "Hidden", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "codefactory-platform/backend/runtime_daemons.ps1", "-Action", "start") -WorkingDirectory "<repo-root>" -WindowStyle Hidden
```

Use `restart` in the same wrapper when refreshing a running daemon set:

```text
Start-Process -FilePath "conhost.exe" -ArgumentList @("--headless", "powershell.exe", "-WindowStyle", "Hidden", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "codefactory-platform/backend/runtime_daemons.ps1", "-Action", "restart") -WorkingDirectory "<repo-root>" -WindowStyle Hidden
```

Verify after the background launch returns:

```text
python codefactory-platform/backend/runtime_daemons.py status
GET /api/scheduler
```

The global scheduler has a local/dev default database URL of `postgresql://codefactory@192.168.4.102:30432/codefactory`, matching the committed Kubernetes Postgres service. Override `CODEFACTORY_PG_URL` only when using a different database. Do not run `scheduler_python.py` or `runtime_daemons.py start|restart` as foreground long-running commands.

Stopping and status inspection may use the foreground daemon manager commands because they are bounded:

```text
python codefactory-platform/backend/runtime_daemons.py status
python codefactory-platform/backend/runtime_daemons.py stop
```

The Python scheduler and handoff router read `tasks`, `handoffs`, `worker_processes`, and `scheduler_state` from PostgreSQL. File artifacts are not authoritative, and there is no file-backed runtime fallback for scheduler-mode commands. `/cf-runtime-push` reports PostgreSQL-native status and does not push local outbox files. By default, the Python scheduler polls every 2 seconds; override with `CODEFACTORY_PY_SCHEDULER_POLL_SECONDS` only for local diagnostics.

Operator note: `python codefactory-platform/backend/scheduler_python.py` is the scheduler implementation entrypoint, but operators must not run it as a foreground daemon. Use the background daemon wrapper above for start/restart and reserve direct Python invocations for bounded diagnostics explicitly documented by the daemon tooling.

## Vertical Slice DAG Throughput Mode

Throughput mode uses the same PostgreSQL scheduler, claim, lock, worker-supervisor, and worker-outbox path as normal handoffs. It changes planning metadata and fan-out policy, not the runtime source of truth.

- `delivery_mode=throughput_parallel` means managers may enqueue multiple independent DAG worker units from the same active cohort.
- A node may run only when its `dag_node_status` is `ready_parallel` and the manager has proven `throughput_parallel_requires`: no dependency conflict, no overlapping edit scope, isolated validation evidence paths, no shared mutable runtime state, bounded worker unit packet, fan-in owner, conditional verifier policy, and PostgreSQL enqueue/claim authority.
- Worker units are DAG/work-unit branches with context-packet metadata. They write receipts only and never perform downstream handoffs. Receipt-only same-role shards and `cf_run_matrix_*` helpers are deprecated compatibility fallback only when DAG/work-unit APIs are unavailable.
- Manager agents perform fan-in. They merge worker receipts, resolve conflicts, wait for conditional verifier receipts, then create exactly one downstream handoff, retry, or blocker.
- Conditional verifiers are triggered by touched surfaces: security, database, integration, release, and UI validation run only when the DAG node risk or artifacts require them.
- Runtime prompts should prefer the actual aliases `cf_runtime_planning_compiler_enqueue`, `cf_runtime_planning_compiler_next_ready`, `cf_runtime_planning_compiler_start_cohort`, `cf_runtime_planning_compiler_fanin`, `cf_runtime_developer_work_units_create`, `cf_runtime_developer_work_units_batch_enqueue`, `cf_runtime_swarm_rollups_record`, and `cf_runtime_dag_node_status`; the existing `cf_runtime_dag_enqueue`, `cf_runtime_dag_next_ready`, `cf_runtime_dag_start_cohort`, `cf_runtime_dag_fanin`, `cf_runtime_dag_status`, `cf_runtime_work_units_create`, `cf_runtime_work_units_batch_enqueue`, and `cf_runtime_context_packets_create` tool names stay supported as compatibility names.
- Runtime status commands such as `/cf-dag-status` and `/cf-next-ready` must read PostgreSQL first and treat `.agent-runtime/current` as a mirror.

## Fairness, Capacity, And Metrics

The scheduler applies capacity gates before spawning workers:

- Run fairness quota prevents one active run from consuming all global slots when other runs have ready work.
- Model-pool capacity limits local role models, local implementation models, GPT retry/verification capacity, and unknown pools independently.
- Cohort capacity limits active DAG/PII cohorts so dependency-safe parallel work stays bounded.
- Priority lanes allow urgent repair, retry, or unblock tasks to move before normal ready work without bypassing claim/lock checks.

`GET /api/scheduler` exposes the runtime observability surface used by the dashboard:

- `pii_lanes` and `parallel_pii_summary` for active PII/cohort lanes.
- `dag_observability` with DAG nodes, active cohorts, work units, context packets, swarm rollups, and merged defect packets.
- `scheduler_metrics.model_pool_utilization` for active/capacity/available/saturation by model pool.
- `scheduler_metrics.timing` for average queue wait, spawn latency, and runtime.
- `scheduler_metrics.per_cohort_wait_time` for waiting tasks and max/average wait by cohort.

Worker supervisors record first child stdout/stderr progress into `worker_processes.metadata.first_output_at`. Dashboard timing derives first-output latency from that metadata plus task/attempt timestamps.

On Windows, run daemon `start` and `restart` in the background with `Start-Process -FilePath "conhost.exe" -ArgumentList @("--headless", "powershell.exe", "-WindowStyle", "Hidden", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "codefactory-platform/backend/runtime_daemons.ps1", "-Action", "restart") -WorkingDirectory "<repo-root>" -WindowStyle Hidden`. Verify with `python codefactory-platform/backend/runtime_daemons.py status` and `GET /api/scheduler` after the background launch returns.

Redis acceleration is opt-in for local/dev. Enable only with `CODEFACTORY_REDIS_ENABLED=1` and `CODEFACTORY_REDIS_URL=redis://192.168.4.102:30379`. Before any Kubernetes Redis apply, run `node tools/preflight_redis_kubernetes.js`; if a `codefactory-redis` deployment or pod already exists, inspect/repair the existing resource instead of creating another pod. Redis is Kubernetes-only for the shared local/dev setup and is deployed by `codefactory-platform/kubernetes/redis-dev.yaml` in the `codefactory-dev` namespace through release-agent tooling only. Redis carries wakeup/event hints only. A task is successful only after PostgreSQL commits; scheduler claims, locks, retries, and recovery still happen in PostgreSQL. If Redis is down or misses an event, scheduler `LISTEN/NOTIFY` and polling continue to recover from PostgreSQL. `scheduler_state.metadata.redis_acceleration` reports `enabled`, `url_configured`, cheap `reachable` status when known, `last_error` after listener/publish failures, and `authoritative: false`.

Set `CODEFACTORY_OPENCODE_WORKER_COMMAND` to an argv-style template to override the default worker launch command. Supported placeholders are `{task_id}`, `{role}`, `{selected_folder}`, `{resolved_selected_folder}`, and `{prompt_file}`. If unset, the worker supervisor uses `opencode run --agent build --dir {resolved_selected_folder} --format json Follow-attached-CodeFactory-worker-bootstrap --file {prompt_file}`. Before launch, the supervisor provisions the selected folder with the CodeFactory OpenCode catalog from `project/.opencode` and `project/opencode.jsonc`. CodeFactory role files may remain native `mode: subagent`; the primary build wrapper receives the explicit CodeFactory role in the bootstrap prompt and the supervisor supplies the role model. First-attempt non-developer roles use `local-llm/Qwen/Qwen3.6-27B-FP8`, developer first attempts use `local-implementation/Qwen/Qwen3.6-27B-FP8`, and retry overrides use `openai/gpt-5.5`. Overrides are sanitized to keep `--agent build` so subagent role files are not launched as primary CLI agents.

## Lifecycle

1. Parent records an enqueue-only handoff/task with status `ready` and `started: false`.
2. Python scheduler polls role inboxes and concurrency limits.
3. Scheduler writes a deterministic worker prompt under the run runtime root and names project-relative artifact paths for the selected folder.
4. Scheduler launches `codefactory-platform/backend/worker_supervisor_python.py`, a non-LLM wrapper.
5. The supervisor claims atomically, provisions the selected folder catalog, writes session/start artifact, and heartbeats task, attempt, worker, and edit-lock leases on a timer. The LLM worker must not call heartbeat tools.
6. The LLM worker runs through the primary build wrapper with an explicit assigned-role bootstrap and writes exactly one worker-outbox artifact under `.agent-runtime/runs/<run_id>/current/worker-outbox/` with `role`, `type=handoff|result|blocker`, `inputs_read`, `artifacts_created`, `source_citations`, `role_decisions`, and `terminal_artifact`. Developer outboxes must also name `implementation_target` and `verification_plan` before implementation can advance.
7. The supervisor reads the worker-outbox artifact and performs PostgreSQL handoff/result/blocker mutation directly, avoiding LLM-owned heartbeat and core enqueue calls. If the exact expected outbox file is missing beyond `CODEFACTORY_WORKER_MISSING_OUTBOX_SECONDS`, the supervisor records a bounded `missing_handoff` retry/blocker instead of waiting indefinitely.
   - Non-parent-return handoffs must use `spawn_required:true` and create a new scheduler-backed receiver task.
   - Parent-return handoffs must use `spawn_required:false`, target the immediate parent role, name a substantive return artifact, acquire `parent_return_locks`, mark the child done, store `parent_return_context`, and requeue the persisted parent branch with `spawn_required:true`. They must not create a Visioner loop or duplicate child task.
   - Parallel PII cohorts use run-scoped metadata: `delivery_mode=parallel_pii_cohorts`, `active_pii_ids`, `cohort_id`, `parallel_pii_policy`, and isolated validation paths. Dashboard lanes group tasks by `run_id`, `active_pii_id`, and `cohort_id`; `.agent-runtime/current` is only a mirror.
8. The supervisor keeps raw stdout/stderr logs and writes a readable chat transcript beside them at `.agent-runtime/runs/<run_id>/current/scheduler/logs/<worker_id>.chat.log`. Legacy `.agent-runtime/current/scheduler/logs/` is not the scheduler-mode write target.
8. Each research-and-repair loop that intentionally starts fresh must use scoped cleanup only: archive or remove task-owned generated artifacts under `.agent-runtime/**`, `.agent-dag/**`, and other explicitly named run artifact paths, clear local runtime mirror state through approved runtime cleanup tools, and clear only the targeted CodeFactory PostgreSQL runtime/orchestration rows for that run before enqueueing a fresh Visioner task. PostgreSQL remains the source of truth throughout cleanup. It must not imply or perform broad selected-folder deletion, source-code deletion, schema/database drops, or cleanup of unrelated external data.
9. Worker completes with result, next handoff, blocker, or failure.
10. Scheduler reaps stale workers, records retry context, releases locks, and requeues while retries remain.
11. Worker process rows record supervisor and child PIDs; stop/reap paths terminate the child process tree so stopped loops do not leave orphaned OpenCode workers.

## Run Archive

Use `cf_runtime_archive_run` or `POST /runtime/archive-run` after a run has a final outcome. The archive action marks the PostgreSQL `runs` row as `status=completed` with `outcome=success|failure`, writes a `run_archives` row, records a `run_archive` outbox event, and moves selected-folder directories matching `.agent-*` into `.agent-archive/<success|failure>/<run_id>/<timestamp>/`.

Old runs remain in PostgreSQL for analysis. The command deck groups them as `Active Run`, `Completed Run - Success`, and `Completed Run - Failure` collapsed panels so failed and successful histories stay available without cluttering the active-run view.
