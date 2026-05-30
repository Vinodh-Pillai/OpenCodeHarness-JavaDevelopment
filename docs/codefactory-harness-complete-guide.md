# CodeFactory Harness Complete Guide

This document describes the current CodeFactory/OpenCode harness: what it can do, how it works, how work moves through the system, how parallel execution is controlled, and how the runtime stays observable and recoverable.

## Purpose

The harness turns OpenCode into an autonomous, multi-role code factory. It is designed to take a user request, route it through product/planning/engineering/development/review/test/closure roles, execute independent work in parallel when safe, and keep all important state durable outside chat memory.

The harness is biased toward action in a local/dev sandbox, but it does not rely only on prompts for control. PostgreSQL, schemas, runtime tools, orchestrator checks, scheduler claims, worker supervisors, locks, handoff contracts, and validation scripts enforce the operational boundary.

## Core Capabilities

- Durable multi-agent workflow using PostgreSQL as the source of truth.
- Strict role graph and workflow-stage routing.
- Scheduler-backed cross-role handoffs with receiver-owned task claims.
- Native OpenCode subagents for fast interactive exploration and review inside a single session.
- Bounded same-role sharding for independent work branches.
- Worker supervision for leases, heartbeats, logs, outbox handling, process cleanup, stale recovery, and retries.
- PostgreSQL `LISTEN/NOTIFY` scheduler wakeups with polling fallback.
- Concurrency controls by global cap, role cap, spawn burst cap, and active task locks.
- Deterministic worker prompts with slim role-specific context manifests.
- Dashboard/task-matrix mirror for human inspection.
- Compact dashboard summary endpoint for fast status polling.
- Failure classification, retry context, blocker context, and recovery metadata.
- Local/dev Docker, Kubernetes, Gradle, OpenAPI, Kafka, PostgreSQL, security, test, and browser validation through scoped tools.
- Host/project/global harness replication checks for critical config and schema files.
- Final harness validation with `node tools/validate_opencode_harness.js`.
- Vertical slice DAG throughput mode with manager/worker fan-out, conditional verifiers, and fan-in receipts.

## High-Level Architecture

The harness has four major layers.

### 1. OpenCode Configuration Layer

This layer lives mainly under:

- `project/.opencode/`
- `global/.config/opencode/`
- host global config under `~/.config/opencode/`

It defines agents, rules, tools, skills, schemas, fixtures, and chain-of-command configuration. The project copy is the primary in-repo source. Some files are mirrored into `global/.config/opencode/` and host global config so OpenCode can run with the same contracts outside the repository-local config path.

Important files:

- `project/.opencode/config/chain-of-command.json`
- `project/.opencode/rules/*.md`
- `project/.opencode/agents/*.md`
- `project/.opencode/tools/*.ts`
- `project/.opencode/schemas/*.json`
- `project/.opencode/context/*.json`
- `project/.opencode/context/roles/*.json`

### 2. PostgreSQL Runtime Layer

This layer is defined by `codefactory-platform/backend/schema.sql`. PostgreSQL is authoritative for tasks, runs, handoffs, claims, worker processes, task attempts, failures, locks, events, evidence, and archives.

Important tables include:

- `runs`
- `tasks`
- `handoffs`
- `task_attempts`
- `task_events`
- `task_failures`
- `task_artifacts`
- `runtime_outbox_events`
- `orchestration_events`
- `worker_processes`
- `scheduler_state`
- `task_locks`
- `edit_locks`
- `parent_return_locks`
- `run_archives`

### 3. Backend API Layer

The backend lives in `codefactory-platform/backend/app.py`. It exposes local runtime APIs, performs server-side validation, writes PostgreSQL rows, and mirrors dashboard state to files when requested.

Important capabilities:

- Runtime enqueue, claim, heartbeat, complete, failure, review, approval, archive, and state APIs.
- Orchestration validation for role/status/stage-sensitive transitions.
- Dashboard HTML and JSON APIs.
- Compact `/api/dashboard/summary` endpoint.
- Local mirror refresh through `/runtime/state`.
- Scheduler wakeup notification via PostgreSQL `pg_notify`.

### 4. Scheduler And Worker Layer

This layer is implemented by:

- `codefactory-platform/backend/scheduler_python.py`
- `codefactory-platform/backend/worker_supervisor_python.py`
- `codefactory-platform/backend/runtime_daemons.py`
- `codefactory-platform/backend/handoff_router.js`
- `codefactory-platform/backend/runtime_watchdog_python.py`

The scheduler finds ready work in PostgreSQL, reserves it, creates a deterministic worker prompt, launches a worker supervisor, and lets the supervisor manage the OpenCode worker process. The LLM worker does not own leases, heartbeats, or final PostgreSQL mutations. It writes one worker-outbox artifact, and the supervisor validates and persists the result.

## Source Of Truth

PostgreSQL is the operational source of truth. Files under `.agent-runtime/current` are local mirrors, prompts, logs, session artifacts, and evidence for humans and restart/debug inspection.

Authoritative state:

- PostgreSQL tables in `schema.sql`.

Mirror/evidence state:

- `.agent-runtime/current/dashboard/task-matrix.json`
- `.agent-runtime/current/dashboard/status.md`
- `.agent-runtime/current/sessions/<task_id>/<agent>.json`
- `.agent-runtime/current/scheduler/prompts/*.md`
- `.agent-runtime/current/scheduler/logs/*.log`
- `.agent-runtime/current/worker-outbox/<task_id>.json`
- `.agent-runtime/current/shards/**`
- `selected_run_runtime_root/assumptions/**`

If PostgreSQL and files disagree, PostgreSQL wins. The local mirror may temporarily show `sync_pending` after hot-path state changes until `/runtime/state` refreshes it.

## Role Model

The role graph is defined in `project/.opencode/config/chain-of-command.json`. Roles are not interchangeable. Each role has a bounded responsibility and allowed next roles.

Main roles:

- `visioner`: one-shot intake dispatcher. Captures user request, delegates only to `primary-planner`, then stops until product closure returns.
- `primary-planner`: starts chain after Visioner. Creates run envelope and routes requirement enrichment.
- `principal-product-owner`: enriches top-level requirements and business scope.
- `principal-planner`: creates PIIs, slices, dependency order, and DAG candidates.
- `principal-engineer`: owns broad technical scope, team topology, and cross-team approval.
- `pir-initiator`: starts and tracks PIR after planning/engineering approval.
- `product-owner`: owns team story enrichment and product closure.
- `staff-engineer`: owns team-level LLD, developer-ready context, and implementation alignment.
- `developer`: implements concrete scoped work through the local implementation model.
- `code-reviewer`: independent code quality/review evidence.
- `tester`: backend/functional validation.
- `ui-tester`: UI/UX validation.
- `e2e-runner`: end-to-end validation branch.
- `test-lead`: test expectation and defect triage ownership.
- `security-reviewer`: security, secrets, permissions, dependency, and deployment risk review.
- `database-reviewer`: database/schema/query review.
- `integration-agent`: API/event/contract/integration review.
- `release-agent`: Docker/local-dev deployment validation and Kubernetes/Docker mutation gates.
- `runtime-maintainer`: runtime routing and maintenance, not product/architecture decisions.
- `interactive-agent`: records user interventions and routes affected work back to valid owners.

## Required Role Flow

The primary workflow is:

```text
visioner -> primary-planner -> principal-product-owner -> principal-planner -> principal-engineer -> pir-initiator -> product-owner -> staff-engineer -> principal-engineer -> staff-engineer -> product-owner -> developer -> staff-engineer -> code-reviewer -> developer -> tester -> developer -> ui-tester -> developer -> product-owner -> parent_return_to_owning_planner_branch -> next_scope_or_mission_completed
```

Allowed loops exist for planning/engineering feedback, implementation review, code review fixes, functional defects, UI defects, and scope changes. The exact allowed role routes and stage transitions live in `chain-of-command.json`.

## Workflow Stages

The main workflow stages are:

```text
intake -> delegated_to_primary_planner -> requirement_enrichment -> pii_planning -> team_and_scope_design -> pir_initiation -> story_enrichment -> team_lld -> principal_technical_review -> developer_ready_story -> implementation -> staff_implementation_review -> code_review -> functional_test -> ui_ux_test -> product_owner_closure -> parent_return_resume -> delegated_to_primary_planner | mission_completed
```

The runtime status and workflow stage are separate concepts. Runtime status tells whether a task is ready, claimed, running, blocked, done, etc. Workflow stage tells where the work sits in the business/process chain.

## Vertical Slice DAG Throughput

The harness supports three delivery modes in `project/.opencode/config/chain-of-command.json`:

- `incremental_pii`: one active vertical slice or PII at a time.
- `parallel_pii_cohorts`: multiple active PIIs only when a dependency-safe cohort policy proves isolation.
- `throughput_parallel`: a bounded cohort of independent DAG nodes fans out to same-role worker units and fans in through a manager.

Throughput mode is not a shortcut around the chain. Managers still use orchestrator validation and PostgreSQL scheduler enqueue. Workers still claim their own tasks and write terminal receipts. Product closure still requires all implementation, review, test, UI, and conditional verifier evidence.

Manager responsibilities:

- Select active cohort and `ready_parallel` nodes.
- Prove `throughput_parallel_requires` before fan-out.
- Create bounded `same_role_worker_units` with project-relative scopes.
- Track running, `fan_in_pending`, and `verifier_pending` nodes.
- Merge receipts and produce exactly one downstream handoff, retry, or blocker.

Worker responsibilities:

- Execute one assigned `dag_node_id`/worker unit.
- Stay inside read/edit/execute scope and avoid sibling nodes.
- Write receipt-only evidence with files changed or reviewed, validation or review result, risks, blockers, and recommended manager action.

Conditional verifiers run only when triggered by touched surfaces: security, database, integration, release, or UI behavior. A manager must not mark fan-in complete while a required verifier is pending.

## Runtime Status Machine

Common statuses:

- `planned`
- `ready`
- `claimed`
- `running`
- `handoff`
- `review`
- `done`
- `blocked`
- `failed`
- `retrying`
- `rejected`
- `cancelled`

Important transitions:

- Parent enqueue creates receiver work as `ready`.
- Scheduler reserves work as `claimed` before launching a supervisor.
- Supervisor atomically claims and starts the receiver as `running`.
- Worker-outbox handoff moves sender to `handoff` and creates receiver work.
- Worker-outbox result moves task to `done` or another terminal/handled status.
- Worker-outbox blocker moves task to `blocked`.
- Stale workers can become `ready` again while retry budget remains.

## Two Delegation Modes

The harness has two different forms of delegation.

### PostgreSQL Scheduler Handoffs

Use this for Vision-loop, cross-role factory continuation. A parent records ready work in PostgreSQL. The scheduler launches a receiver worker. The receiver must claim its own task before it starts.

Characteristics:

- Durable.
- Cross-process.
- Survives chat loss.
- Enforced by role/stage/status validation.
- Uses `cf_runtime_enqueue_task` or compatible scheduler enqueue.
- Requires `spawn_required: true` except direct parent-return evidence.

### Native OpenCode Subagents

Use this for interactive plan/build session parallelism. These are not durable cross-role handoffs. They are useful for bounded exploration, review, log analysis, docs lookup, or independent implementation-support branches inside the current user session.

Characteristics:

- Fast local parallelism.
- Not authoritative runtime state.
- Does not replace scheduler enqueue.
- Does not advance the Vision-loop role chain.
- Parent session merges returned summaries.

## Task Lifecycle

The scheduler lifecycle is:

1. Parent role creates a task/handoff in PostgreSQL with `status='ready'` and `spawn_required=true`.
2. Backend validates route, status, spawn requirement, and selected folder rules.
3. Backend emits a scheduler wakeup notification with `pg_notify`.
4. Scheduler wakes through `LISTEN/NOTIFY` or the polling fallback.
5. Scheduler obtains an advisory lock so multiple daemon instances do not overspawn.
6. Scheduler reaps stale claimed/running tasks before counting active capacity.
7. Scheduler applies global concurrency, per-role concurrency, and spawn burst limits.
8. Scheduler skips tasks with active task locks.
9. Scheduler reserves a task by setting `status='claimed'`, `worker_id`, `claim_id`, and `spawned_at`.
10. Scheduler writes a deterministic prompt under `.agent-runtime/current/scheduler/prompts/`.
11. Scheduler launches `worker_supervisor_python.py` detached from the scheduler loop.
12. Supervisor verifies selected folder and atomically transitions its reserved task to `running` using the matching `worker_id` and `claim_id`.
13. Supervisor writes a session artifact.
14. Supervisor starts heartbeats for task, attempt, locks, and worker process rows.
15. Supervisor launches the OpenCode worker command.
16. LLM worker does role-specific work and writes exactly one worker-outbox JSON artifact.
17. Supervisor detects the outbox, validates it, and performs PostgreSQL mutations.
18. Supervisor releases locks and terminates the child process tree when appropriate.
19. Scheduler continues with downstream ready tasks.

## Scheduler Daemon

The scheduler daemon is `codefactory-platform/backend/scheduler_python.py`.

Capabilities:

- Polls PostgreSQL for ready/retrying spawned tasks.
- Uses PostgreSQL `LISTEN/NOTIFY` channel `codefactory_scheduler_wakeup` for low-latency wakeups.
- Keeps polling fallback so missed notifications are safe.
- Uses `pg_try_advisory_lock` per poll to avoid overspawn from multiple scheduler instances.
- Enforces `CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY`.
- Enforces role concurrency via `CODEFACTORY_SCHEDULER_ROLE_CONCURRENCY` or defaults.
- Enforces `CODEFACTORY_SCHEDULER_MAX_SPAWN_PER_POLL`.
- Reaps stale claimed/running tasks and requeues within retry budget.
- Writes scheduler state into `scheduler_state`.
- Writes worker prompts and launches the worker supervisor.

Important environment variables:

- `CODEFACTORY_PG_URL`
- `DATABASE_URL`
- `CODEFACTORY_SCHEDULER_POLL_MS`
- `CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY`
- `CODEFACTORY_SCHEDULER_ROLE_CONCURRENCY`
- `CODEFACTORY_SCHEDULER_MAX_SPAWN_PER_POLL`
- `CODEFACTORY_SCHEDULER_WAKEUP_CHANNEL`
- `CODEFACTORY_SCHEDULER_NOTIFY`
- `CODEFACTORY_OPENCODE_WORKER_COMMAND`
- `CODEFACTORY_SELECTED_FOLDER`

## Worker Supervisor

The worker supervisor is `codefactory-platform/backend/worker_supervisor_python.py`.

The supervisor is intentionally non-LLM. It owns process and runtime mechanics so the LLM worker can focus on task reasoning.

Capabilities:

- Claims only the task reserved for its `worker_id` and `claim_id`.
- Writes session artifact under `.agent-runtime/current/sessions/<task_id>/<role>.json`.
- Creates active `task_locks`.
- Sends regular heartbeats for task, attempt, lock, and worker process rows.
- Launches the OpenCode worker command.
- Pipes child stdout/stderr to scheduler logs.
- Watches `.agent-runtime/current/worker-outbox/<task_id>.json`.
- Transaction-wraps worker-outbox mutations.
- Validates worker-outbox handoff route and workflow stage against `chain-of-command.json`.
- Emits scheduler wakeup notifications for downstream handoffs/retries.
- Releases locks on terminal result, handoff, blocker, spawn failure, stale failure, or outbox failure.
- Handles malformed outbox recovery as `missing_handoff`.
- Prevents outbox double-processing races.
- Prevents duplicate handoffs from reopening processed handoffs or resurrecting active/done tasks.
- Kills the child process tree when the worker already produced durable output.

Worker-outbox types:

- `handoff`: create a downstream task/handoff.
- `result`: complete or mark task with a terminal result status.
- `blocker`: block task with evidence/context.

## Handoff Contract

Every non-parent-return scheduler handoff must include:

- `selected_folder`
- `task_id`
- `from_agent`
- `to_agent`
- `summary`
- `required_action`
- `workflow_stage`
- `next_workflow_stage`
- `team_id`
- `scope`
- `expectations`
- `artifact_paths`
- `acceptance_criteria`
- `contracts`
- `happy_paths`
- `edge_cases`
- `spawn_required: true`

Task packets and shard rollups now require scheduler transport through `cf_runtime_enqueue_task`. Legacy direct handoff-and-start is no longer valid for these schemas.

## Chain Enforcement

Enforcement happens in multiple places:

- `chain-of-command.json` defines roles, allowed handoffs, stages, route contracts, state transitions, sharding rules, completion requirements, and model responsibilities.
- Backend `app.py` validates enqueue, claim, orchestration events, and runtime transitions.
- Worker supervisor validates outbox handoffs against `chain-of-command.json` before writing downstream tasks.
- `cf_orchestrator_*` tools validate handoff/retry/review/closure transitions before runtime mutation tools record them.
- JSON schemas validate task packets, shard tasks, shard receipts, shard rollups, evidence, lock records, recovery receipts, policy events, and chain config.
- `tools/validate_opencode_harness.js` checks config, schema, role prompts, runtime behavior strings, platform-agnostic execution, replication, dashboard mirror shape, and edge-case contracts.

## Parallelism And Sharding

The harness supports parallelism in two ways.

### Scheduler Parallelism

The scheduler can run multiple ready tasks concurrently, bounded by:

- Global concurrency cap.
- Per-role concurrency cap.
- Spawn-per-poll cap.
- Active task locks.
- PostgreSQL advisory scheduler lock.
- Role graph/stage readiness.

### Same-Role Shards

Shard-capable roles may split independent work into same-role child shards when branches do not conflict. Shards produce receipts only. They do not hand off downstream. The parent merges shard receipts into a rollup and performs exactly one downstream handoff.

Shard artifacts live under:

- `.agent-runtime/current/shards/<parent_task_id>/<shard_id>/task.json`
- `.agent-runtime/current/shards/<parent_task_id>/<shard_id>/receipt.json`
- `.agent-runtime/current/shards/<parent_task_id>/rollup.json`

## Context Management

The harness avoids loading every rule, agent, skill, and tool description into every worker by generating slim context manifests.

Generated by:

- `tools/generate_context_manifest.js`

Generated files:

- `project/.opencode/context/manifest.json`
- `project/.opencode/context/role-capabilities.json`
- `project/.opencode/context/tool-groups.json`
- `project/.opencode/context/roles/<role>.json`

Worker prompts point first to:

```text
.opencode/context/roles/<role>.json
```

Fallback:

```text
.opencode/context/manifest.json
```

Role slices include:

- Primary agent file.
- Task category.
- Required rules.
- Tool groups.
- Handoff targets.
- Route contracts.
- Context budget.
- Read-first guidance.
- Defer-until-needed guidance.

This keeps workers task-focused while preserving capability.

## Tooling Strategy

The harness prefers first-class CodeFactory tools over raw shell commands. Tool groups are reflected in context manifests.

Major tool groups:

- Runtime/orchestration: `cf_runtime_*`, `cf_run_matrix_*`, `cf_orchestrator_*`.
- Read-only research: `glob`, `grep`, `read`, `cf_git_ro_*`, `cf_context_*`.
- Implementation validation: `cf_test_*`, `cf_gradle_*`, `cf_scope_audit_*`.
- Release: `cf_docker_*`, `cf_kubernetes_*`, `cf_kubernetes_ro_*`.
- Security: `cf_security_scan_*`, policy recording tools.
- Contracts: `cf_openapi_*`, `cf_postgres_*`, `cf_kafka_*`.
- Browser/UI: `playwright_browser_*`, `cf_vision_ui_*`.

Command execution rules:

- Prefer first-class tools.
- Use argv-style process execution in tools.
- Avoid shell wrappers such as `bash -lc`, `sh -c`, `cmd.exe /c`, or PowerShell command wrappers in harness tools.
- Avoid command composition in validation commands.
- Use explicit working directories.
- Keep paths project-relative in task packets, handoffs, runtime tools, and dashboard updates.

## Model Routing

The harness separates intelligence, implementation, and verification responsibilities.

- Planning, requirements, architecture, slicing, risk decisions, review, and final verification: GPT-5.5.
- Concrete implementation task packets: local implementation model `local-implementation/Qwen/Qwen3.6-27B-FP8` through the configured OpenAI-compatible endpoint.
- Post-implementation verification: GPT-5.5.

The implementation model is intentionally not used for planning or acceptance decisions.

## Dashboard And Observability

The dashboard system has both PostgreSQL-backed runtime state and local mirror artifacts.

Important files:

- `.agent-runtime/current/dashboard/task-matrix.json`
- `.agent-runtime/current/dashboard/status.md`

Important endpoints:

- `/`
- `/sessions`
- `/runtime/state`
- `/api/scheduler`
- `/api/dashboard/summary`
- `/api/sessions`
- `/api/logs?worker_id=<id>&stream=stdout|stderr`

The compact dashboard summary includes:

- Task counts by status.
- Active runs.
- Completed runs.
- Active workers by role.
- Blocked tasks.
- Retry summary.
- Daemon health.

The local mirror includes or supports:

- Teams.
- Active subagents.
- Daemons.
- Retry summary.
- Blocker summary.
- Throughput.
- Task details.
- Sync diagnostics.

Hot-path state mutations mark the mirror `sync_pending` rather than synchronously regenerating the entire mirror. `/runtime/state` refreshes the local mirror on demand.

## Background Daemons

Use `codefactory-platform/backend/runtime_daemons.py` to manage long-running harness daemons.

The harness tracks daemon state in PostgreSQL through `scheduler_state` and exposes it in dashboard summaries.

Daemon-related components:

- Scheduler daemon.
- Agent orchestrator.
- Handoff router.
- Runtime watchdog.
- Worker supervisor processes.

Daemon health is classified by status and heartbeat age.

## Failure And Retry Model

Failures must be classified before retry, reinitiation, escalation, or recovery handoff.

Common failure classes:

- `invalid_tool`
- `permission_denied`
- `path_denied`
- `missing_context`
- `validation_failed`
- `flaky_test`
- `timeout`
- `dependency_unavailable`
- `model_failure`
- `conflicting_edit`
- `stale_lock`
- `policy_conflict`
- `stuck_subagent`
- `missing_handoff`
- `unknown`

Parent-owned retry rules:

- Immediate parent owns retry decisions.
- Retry budget is bounded.
- Replacement child branches receive prior session, handoff, blocker, failure, retry, and recovery artifact context.
- Upward escalation happens only after retry exhaustion, policy/scope/secret/production risk, or no valid restart route.

Stale recovery:

- Scheduler finds expired claimed/running tasks.
- It records failure evidence.
- It marks worker rows stale.
- It marks task/edit/parent-return locks stale.
- It requeues tasks while retry budget remains or blocks when exhausted.

## Locks And Concurrency Safety

The harness uses several lock concepts.

### Task Locks

`task_locks` records active ownership of a task by a worker claim. The scheduler skips ready tasks with active task locks. Workers release locks on terminal result, handoff, blocker, or failure.

### Edit Locks

`edit_locks` exists for scoped edit conflict control. The current harness maintains the table and stale/release paths. Full overlap-aware edit scheduling remains a future hardening area.

### Parent Return Locks

`parent_return_locks` serializes parent-return evidence by parent task, workflow stage, and artifact path. Stale recovery marks parent-return locks stale for failed child tasks.

### Scheduler Advisory Lock

The scheduler takes a PostgreSQL advisory lock during each poll. This prevents multiple scheduler daemon instances from overspawning beyond configured concurrency limits.

## Selected Folder And Path Policy

The selected folder is the active project workspace. In this repo, active project handoffs should generally use:

```text
selected_folder: "."
```

Rules:

- Task packets use project-root-relative paths with `/` separators.
- Runtime/handoff/dashboard tools receive project-relative paths.
- Absolute paths from search/read tools are display-only unless normalized.
- `..`, UNC paths, drive-prefix escapes, symlink/junction escapes, and hidden secret paths are denied unless explicitly registered/approved.
- Generated artifacts stay inside the selected folder unless a consensus-gated external path decision exists.

Scheduler selected-folder resolution supports:

- Absolute existing directories.
- Registered project aliases from `.agent-runtime/current/project-registry.json`.
- Safe in-root relative paths such as `.`.

## Security And Sandbox Posture

The harness is action-biased for local/dev sandbox operation, but it keeps deterministic guardrails.

Allowed by design:

- Autonomous local/dev runtime work.
- Parallel read-only exploration.
- Scoped implementation through task packets.
- Local/dev Docker and Kubernetes through the correct release role/tools.
- Reading local secret-like files only when scoped validation requires it, without printing or exfiltrating values.

Still forbidden without explicit approval:

- Secret exposure or credential exfiltration.
- Production/shared destructive infrastructure mutation.
- Unscoped destructive cleanup.
- Force-push/destructive git history rewrites.
- Unreviewed external publishing.
- Bypassing task packet scope or path policy.

## Interactive Steering

The `interactive-agent` exists to record mid-run user interventions and route affected tasks back to valid owners without stopping unrelated branches. It is part of the role graph and can hand off to planning, product, engineering, and staff roles according to `chain-of-command.json`.

Dashboard and runtime artifacts can represent interventions as events or summaries. The intended model is that user steering becomes durable runtime state, not an ephemeral chat-only instruction.

## Runtime APIs

The backend exposes local HTTP APIs used by CodeFactory tools. Important categories:

- Task enqueue.
- Task claim.
- Task heartbeat.
- Task completion.
- Failure record.
- Review record.
- Approval record.
- Runtime state.
- Scheduler stale reap.
- Run archive.
- Dashboard summary.
- Logs.

The API token defaults to `local-dev` unless `CODEFACTORY_API_TOKEN` is set.

## Important Commands

Start backend:

```text
python codefactory-platform/backend/app.py
```

Bootstrap runtime schema:

```text
python codefactory-platform/backend/runtime_bootstrap.py
```

Start or restart scheduler daemons in the background on Windows:

```text
Start-Process -FilePath "conhost.exe" -ArgumentList @("--headless", "powershell.exe", "-WindowStyle", "Hidden", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "codefactory-platform/backend/runtime_daemons.ps1", "-Action", "start") -WorkingDirectory "<repo-root>" -WindowStyle Hidden
Start-Process -FilePath "conhost.exe" -ArgumentList @("--headless", "powershell.exe", "-WindowStyle", "Hidden", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "codefactory-platform/backend/runtime_daemons.ps1", "-Action", "restart") -WorkingDirectory "<repo-root>" -WindowStyle Hidden
```

Verify or stop daemons with bounded foreground commands:

```text
python codefactory-platform/backend/runtime_daemons.py status
python codefactory-platform/backend/runtime_daemons.py stop
```

On Windows, never run `scheduler_python.py` or daemon `start`/`restart` in the foreground and never concatenate scheduler environment assignments with daemon restart. Use the headless conhost `runtime_daemons.ps1` wrapper, then verify with `status` and `/api/scheduler`.

Generate dashboard status markdown:

```text
node tools/generate_dashboard_status.js
```

Generate slim context manifest:

```text
node tools/generate_context_manifest.js
```

Validate harness:

```text
node tools/validate_opencode_harness.js
```

Target a validation tier:

```text
node tools/validate_opencode_harness.js --tier=fast
node tools/validate_opencode_harness.js --tier=schemas
node tools/validate_opencode_harness.js --tier=tools
node tools/validate_opencode_harness.js --tier=agents
node tools/validate_opencode_harness.js --tier=runtime
```

## Validation And Quality Gates

`tools/validate_opencode_harness.js` is the primary harness validation script. It checks:

- Agent prompt completeness.
- Chain-of-command consistency.
- Scheduler/runtime enforcement strings.
- PostgreSQL schema/table/index expectations.
- Dashboard mirror shape.
- Host/global/project replication.
- Platform-agnostic tool rules.
- Edge-case contract files.
- Context manifest completeness.
- Scheduler-only task packet and shard rollup contracts.
- Safety/path/process hardening.

Tier behavior is explicit: `schemas`, `fast`, `tools`, `agents`, and `runtime` run their scoped checks and exit early; only `full` or no `--tier` runs the complete suite.

Run it after any harness change. Host-global validation is opt-in: `node tools/validate_opencode_harness.js --host-global` checks files under the user's OpenCode config. If that fails because host-global mirrors are stale, either run `node tools/sync_harness_mirrors.js --host-global` intentionally or fix only the in-repo mirror policy if the project should not sync host-global. Do not mutate `C:/Users/.../.config/opencode` implicitly.

## Current Optimizations

Recent optimization loops added or improved:

- Lower scheduler poll latency.
- Event-driven scheduler wakeups.
- Scheduler advisory lock.
- Atomic scheduler reservation.
- Claim-token matching.
- UUID worker/claim IDs.
- Worker outbox fast polling.
- Transaction-wrapped outbox persistence.
- Outbox route validation.
- Outbox double-processing guard.
- Malformed outbox bounded recovery.
- Active task locks.
- Stale lock cleanup.
- Dashboard summary endpoint.
- Dashboard sync-pending marker.
- Per-role context slices.
- Role-specific tool groups.
- Scheduler-only task packet/shard rollup schemas.

## What The Harness Does Not Do Yet

The current harness is strong but not complete in every possible area.

Known future hardening areas:

- Full overlap-aware edit-lock scheduling across different tasks.
- Dedicated DB-backed shard mailbox if paired with wakeups and clear recovery semantics.
- Broader route-contract coverage for every exceptional/specialist return path.
- More smoke tests for enqueue -> wakeup -> reserve -> claim -> outbox -> downstream task.
- Stronger dashboard UI panels for interventions and daemon liveness.
- More complete task-packet/rollup fixture coverage.
- Consolidated propagation tooling for project/global/host-global mirrors.

## Mental Model

Think of the harness as a deterministic state machine with LLM workers inside controlled task boxes.

- PostgreSQL is the state machine memory.
- The scheduler decides what can run now.
- The supervisor owns process/runtime safety.
- The LLM worker owns role reasoning and artifact creation.
- The worker outbox is the contract boundary between LLM output and runtime mutation.
- The orchestrator and schemas prevent invalid transitions.
- The dashboard shows current operational state, but does not own truth.

This design keeps the system action-oriented while avoiding the failure mode where prompts alone control a long-running autonomous factory.
