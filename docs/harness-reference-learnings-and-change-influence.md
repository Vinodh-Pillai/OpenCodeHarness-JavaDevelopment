# Harness Reference Learnings And Change Influence

This document records what the harness improvement loops learned from the referenced agent frameworks, catalogs, and internal exploration passes, and how those learnings influenced concrete CodeFactory/OpenCode harness changes.

The goal was not to copy any external project or fundamentally rewrite the harness. The goal was to identify durable orchestration patterns that improve speed, parallel execution, handoff reliability, context efficiency, and observability while preserving the current CodeFactory architecture.

## User Direction That Shaped The Work

The improvement work followed these priorities:

- Bias toward action in a sandboxed environment.
- Preserve current capability and avoid fundamental rewrites.
- Make the harness faster and more parallel.
- Avoid prompt-only control where deterministic tooling can enforce behavior.
- Reduce irrelevant context and tool loading.
- Prevent runaway reactive loops such as repeatedly creating resources when validation appears to fail.
- Treat a single iteration as multiple teams where independent work can run in parallel.
- Make dashboard/session state show teams, subagents, background daemons, retries, blockers, and user steering.
- Use subagents for exploration and decision branches to avoid overloading one context.

## Referenced Sources

The exploration considered patterns from:

- `https://github.com/langchain-ai/langgraph`
- `https://github.com/microsoft/autogen`
- `https://github.com/crewaiinc/crewai`
- `https://github.com/code-yeongyu/oh-my-openagent`
- `https://github.com/bradAGI/awesome-cli-coding-agents`
- `https://github.com/langchain-ai/deepagents`
- `https://github.com/CesarAyalaDev/Claude-code-leaked-official`
- `https://github.com/Picrew/awesome-agent-harness`
- `https://github.com/hesreallyhim/awesome-claude-code`

The exploration also used local harness sources:

- `codefactory-platform/backend/scheduler_python.py`
- `codefactory-platform/backend/worker_supervisor_python.py`
- `codefactory-platform/backend/app.py`
- `codefactory-platform/backend/schema.sql`
- `project/.opencode/config/chain-of-command.json`
- `project/.opencode/rules/*.md`
- `project/.opencode/agents/*.md`
- `tools/validate_opencode_harness.js`
- `tools/generate_dashboard_status.js`

## Main External Patterns Learned

### Deterministic Graphs Beat Prompt-Only Routing

Frameworks such as LangGraph emphasize explicit state graphs, resumable nodes, controlled transitions, and durable state. The important lesson was that long-running agent systems should not depend on an LLM remembering which role or stage comes next.

Influence on the harness:

- Strengthened use of `chain-of-command.json` as the route/stage source.
- Added worker-outbox route validation against `chain-of-command.json`.
- Tightened cross-role outbox transitions to require exact route contracts instead of generic stage fallback.
- Kept PostgreSQL as authoritative state rather than chat memory or local files.
- Preserved runtime status and workflow stage as separate state dimensions.

Concrete changes:

- `codefactory-platform/backend/worker_supervisor_python.py` validates outbox handoff role/stage routes before DB mutation.
- `project/.opencode/schemas/task-packet.schema.json` now requires scheduler enqueue.
- `project/.opencode/schemas/shard-rollup.schema.json` now requires scheduler enqueue and declares scheduler transport.
- `tools/validate_opencode_harness.js` validates these route/transport constraints.

### Supervisor-Orchestrator Separation Improves Reliability

AutoGen, CrewAI, and multi-agent harness catalogs show the value of separating agent reasoning from orchestration and process control. LLM workers should not be responsible for low-level leases, heartbeats, process cleanup, or core state mutation when deterministic code can own those operations.

Influence on the harness:

- Kept the worker supervisor as the runtime owner.
- Made the LLM worker write one worker-outbox artifact instead of directly mutating core runtime state.
- Shifted handoff/result/blocker persistence to supervisor code.
- Added better outbox transaction handling and failure recovery.

Concrete changes:

- `worker_supervisor_python.py` transaction-wraps worker-outbox DB changes.
- `worker_supervisor_python.py` handles malformed outbox as bounded `missing_handoff` recovery.
- `worker_supervisor_python.py` prevents watcher/main-exit double-processing.
- `worker_supervisor_python.py` releases locks on handoff/result/blocker/failure paths.
- `worker_supervisor_python.py` prevents duplicate handoffs from resurrecting active/done work or reopening processed handoffs.

### Event Wakeups Are Faster Than Polling Alone

Agent orchestration systems often use event loops, message queues, or state-change notifications. The local harness already used PostgreSQL, so the lowest-risk eventing improvement was PostgreSQL `LISTEN/NOTIFY` instead of adding a separate queue.

Influence on the harness:

- Added notification-based wakeups without removing polling fallback.
- Kept PostgreSQL as the only required runtime dependency.
- Avoided a new broker/mailbox service until there is evidence it is needed.

Concrete changes:

- `scheduler_python.py` polls PostgreSQL every 30 seconds and may consume scheduler wakeup hints when enabled.
- `app.py` notifies scheduler on enqueue/requeue.
- `worker_supervisor_python.py` records downstream work in PostgreSQL for the scheduler to pick up on the next poll.
- Polling remains fallback through `CODEFACTORY_SCHEDULER_POLL_MS`.

### Bounded Parallel Crews Need Backpressure

CrewAI-style crews and multi-agent catalogs highlight parallel specialist work, but uncontrolled parallelism creates resource contention and duplicate effort. The useful pattern was not “spawn everything”; it was “spawn independent bounded work with clear ownership and backpressure.”

Influence on the harness:

- Increased action bias while adding spawn caps and lock checks.
- Added role-specific concurrency defaults.
- Added scheduler advisory lock to prevent multiple daemon instances from overspawning.
- Added task locks and stale lock cleanup.

Concrete changes:

- `scheduler_python.py` default global concurrency is configurable.
- `scheduler_python.py` has per-role concurrency defaults.
- `scheduler_python.py` has `CODEFACTORY_SCHEDULER_MAX_SPAWN_PER_POLL`.
- `scheduler_python.py` reaps stale tasks per poll.
- `worker_supervisor_python.py` creates and releases `task_locks`.
- `schema.sql` includes active-task lock index and scheduler hot-path indexes.

### Context Retrieval Should Be Deterministic Before Vectorized

DeepAgents and agent-harness catalogs emphasize long-context management and selective retrieval. The useful local lesson was to start with deterministic role-specific context slices before introducing vector search or a separate index service.

Influence on the harness:

- Generated slim context manifests.
- Generated per-role context slices.
- Pointed workers to selected-folder-relative role context first.
- Added tool groups by role so agents know relevant tools without loading every tool description.

Concrete changes:

- Added `tools/generate_context_manifest.js`.
- Added `project/.opencode/context/manifest.json`.
- Added `project/.opencode/context/role-capabilities.json`.
- Added `project/.opencode/context/tool-groups.json`.
- Added `project/.opencode/context/roles/<role>.json` files.
- `scheduler_python.py` worker prompts preserve slim role/task context and delegate via `build` runner.

### Durable Outbox/Mailbox Contracts Matter More Than Chat Summaries

Agent harness catalogs and CLI coding agent references consistently show that long-running workflows need durable handoff artifacts. A chat-only subagent answer is not enough for restart, retry, or audit.

Influence on the harness:

- Preserved PostgreSQL scheduler handoffs for Vision-loop continuation.
- Kept native OpenCode subagents separate for local exploration only.
- Strengthened worker-outbox contract as the LLM/runtime boundary.
- Did not add a full DB-backed mailbox yet because immediate performance gains were better achieved through wakeups, claims, and locks.

Concrete changes:

- Worker outbox is the required handoff/result/blocker boundary for supervisor-launched workers.
- Worker outbox writes are validated and persisted by supervisor code.
- `spawn_required` is persisted into tasks and handoffs.
- Duplicate outbox/handoff conflict handling is safer.

### Observability Must Show Teams, Daemons, Retries, Blockers, And Throughput

Agent harness references often treat observability as a first-class capability. Multi-agent systems need a live view of who is doing what, what is blocked, what is retrying, and whether background daemons are healthy.

Influence on the harness:

- Expanded dashboard mirror shape.
- Added compact dashboard summary endpoint.
- Added daemon health classification.
- Added sync-pending mirror behavior for file consumers.
- Updated status generation to show teams/subagents/daemons/retries/blockers/throughput.

Concrete changes:

- `app.py` adds `/api/dashboard/summary`.
- `app.py` enriches dashboard mirror with teams, active subagents, daemons, retry summary, blocker summary, and throughput.
- `app.py` marks local mirror `sync_pending` after hot-path state changes.
- `tools/generate_dashboard_status.js` shows team, subagent, daemon, retry, blocker, and throughput summaries.
- `tools/generate_dashboard_status.js` respects `CODEFACTORY_SELECTED_FOLDER`.

### Validation Fixtures And Schemas Prevent Drift

Claude Code-oriented catalogs and harness examples highlight that prompts drift unless enforced by schemas and validation scripts. The useful pattern was to convert expectations into validator checks.

Influence on the harness:

- Expanded `tools/validate_opencode_harness.js` for new scheduler, supervisor, context, dashboard, and schema expectations.
- Tightened task packet and shard rollup schema transport rules.
- Synced project/global/host-global schema replicas where validation required exact replication.

Concrete changes:

- Validator checks scheduler wakeup, advisory lock, context role manifest path, duplicate-spawn guards, supervisor outbox guards, dashboard pending marker, context role slices, and scheduler-only schemas.
- Project and global schema replicas were updated for scheduler-only handoff transport.

## What Each Exploration Loop Learned

### Initial Exploration

Finding:

- The harness already had a strong PostgreSQL/scheduler foundation, but some behavior was still too prompt-driven and too much context could be loaded per task.

Influence:

- Chose additive runtime/tooling improvements instead of a framework rewrite.
- Focused on scheduler speed, worker-supervisor reliability, dashboard visibility, and context slicing.

### Loop 1

Finding:

- DB-backed mailboxes would improve reliability/auditability, but not immediate speed unless paired with wakeups.
- Faster wins were lower dispatch latency, outbox detection, indexes, and slimmer prompts.

Influence:

- Reduced scheduler poll default.
- Reduced worker outbox poll default.
- Added DB hot-path indexes.
- Added slim context manifest.
- Added bounded spawn/backpressure defaults.

### Loop 2

Finding:

- Worker-supervisor final log close ordering could leave workers falsely active.
- Tool groups in the context manifest needed role-specific accuracy.
- Dashboard needed a compact read-only summary endpoint.

Influence:

- Fixed final supervisor logging/exit ordering.
- Added role-specific tool groups.
- Added route contracts to context entries.
- Added `/api/dashboard/summary`.
- Added daemon health classification.

### Loop 3

Finding:

- Scheduler could spawn duplicate supervisors for the same task before the supervisor claimed it.
- Worker terminal detection could misclassify tasks that already completed through runtime APIs.
- Route context generation used the wrong route field names.

Influence:

- Scheduler now reserves tasks as `claimed` before spawning.
- Worker claim requires matching reservation data.
- Terminal detection now treats existing terminal DB state correctly.
- Route contracts now populate from `from_role` / `to_role`.

### Loop 4

Finding:

- Event wakeups, route validation, task locks, and per-role context slices were the next best improvements.

Influence:

- Added PostgreSQL `LISTEN/NOTIFY` wakeups.
- Added scheduler advisory lock.
- Added `worker_id`/`claim_id` reservation tokens.
- Added active task locks.
- Added worker-outbox route validation.
- Added per-role context slice files.

### Loop 5

Finding:

- Worker/claim IDs could collide if generated in the same millisecond.
- Generic stage fallback could allow invalid cross-role route combinations.
- Outbox failure recovery could leave active locks.

Influence:

- Added UUID entropy to worker/claim IDs.
- Cross-role outbox validation now requires exact route contracts.
- Outbox failure recovery releases locks immediately.
- Normal outbox handoffs persist `spawn_required`.

### Loop 6

Finding:

- `selected_folder: "."` needed to work without registry entries.
- Spawn failure could leave locks active.
- Dashboard mirroring on every hot mutation was a bottleneck.

Influence:

- Scheduler accepts safe in-root relative selected folders.
- Spawn failure releases locks.
- Hot-path mutations mark dashboard sync pending instead of regenerating the full mirror synchronously.

### Loops 7-8

Finding:

- File-based dashboard consumers needed visible sync-pending state.
- Duplicate outbox conflict handling could resurrect active/done work.
- Processed handoffs could be reopened by conflicts.
- Context slices were missing `role-owned-folders-and-sessions`.

Influence:

- Local dashboard mirror now records `sync_status: sync_pending` and diagnostics.
- Outbox task conflicts no longer reset active/done rows to ready.
- Handoff conflicts no longer reopen processed handoffs.
- Context common rules now include role-owned folder/session requirements.

### Loops 9-10

Finding:

- Scheduler notification resolver cleanup had a subtle stale resolver bug.
- Worker prompt context paths needed to be selected-folder-relative.
- Task packet and shard rollup schemas still allowed or required legacy direct handoff/start transport.

Influence:

- Fixed wakeup resolver cleanup.
- Changed prompt context path to `.opencode/context/...`.
- Tightened schemas to require `cf_runtime_enqueue_task` and scheduler transport.
- Synced schema replicas.

## Why DB-Backed Mailboxes Were Not Implemented First

The exploration specifically considered DB-backed mailboxes. The conclusion was:

- They help reliability, auditability, and explicit per-agent queues.
- They do not automatically improve speed if the scheduler still polls slowly.
- They can add DB overhead if used as another layer on top of existing `tasks`, `handoffs`, and `worker-outbox` tables.
- The immediate speed win was event wakeups, faster outbox detection, atomic reservation, and reduced dashboard hot-path work.

The harness already has a durable mailbox-like model through PostgreSQL `tasks`, `handoffs`, `task_events`, and worker-outbox artifacts. A dedicated mailbox table should be added only if paired with clear semantics for routing, retention, wakeups, replay, and recovery.

## What Was Deliberately Not Changed

- The fundamental Vision-loop role graph was preserved.
- PostgreSQL remained the source of truth.
- The scheduler/supervisor architecture was preserved.
- Native OpenCode subagents were not used as durable cross-role handoff transport.
- The implementation model split was preserved: GPT-5.5 for planning/review/verification, local implementation model for scoped implementation.
- Safety boundaries for secrets, production/shared infrastructure, and destructive actions were not removed.
- No external framework was imported or copied into the harness.

## Concrete Changed Areas

The reference and loop learnings influenced these files most directly:

- `codefactory-platform/backend/scheduler_python.py`
- `codefactory-platform/backend/worker_supervisor_python.py`
- `codefactory-platform/backend/app.py`
- `codefactory-platform/backend/schema.sql`
- `tools/generate_context_manifest.js`
- `tools/generate_dashboard_status.js`
- `tools/validate_opencode_harness.js`
- `project/.opencode/schemas/dashboard-task-matrix.schema.json`
- `project/.opencode/schemas/task-packet.schema.json`
- `project/.opencode/schemas/shard-rollup.schema.json`
- `global/.config/opencode/schemas/task-packet.schema.json`
- `global/.config/opencode/schemas/shard-rollup.schema.json`
- `project/.opencode/context/**`

## Resulting Design Direction

The harness moved closer to a deterministic, event-driven, parallel code-factory model:

- LLMs decide and create artifacts inside bounded roles.
- Deterministic code owns claims, heartbeats, locks, process control, and DB mutation.
- The scheduler starts work quickly through wakeups but remains safe through polling fallback and locks.
- Context is selected by role/task instead of loaded broadly.
- Dashboard surfaces operational state instead of relying on chat updates.
- Validation scripts enforce the contracts so future changes do not silently drift back to prompt-only control.

## Remaining Follow-Up Ideas

Future loops should be test-driven rather than broad exploration. The next useful work is to prove runtime behavior with smoke tests.

Recommended next validation slices:

- Enqueue -> notify -> scheduler reserve -> supervisor claim -> worker outbox -> downstream task.
- Duplicate scheduler daemon instance should not overspawn.
- Malformed outbox should record `missing_handoff`, release locks, and retry or block according to budget.
- Dashboard mirror should move from `sync_pending` to `synced` after `/runtime/state`.
- Per-role context slice should be readable by a worker launched from `selected_folder: "."`.
- Route-contract rejection should catch illegal worker-outbox handoffs.

Recommended future hardening:

- Full overlap-aware edit-lock scheduling.
- More complete route contracts for specialist and exceptional parent-return flows.
- Dedicated DB-backed shard mailbox only if it replaces a real bottleneck and uses `LISTEN/NOTIFY`.
- Wider fixture coverage for task packets, shard rollups, and worker outbox payloads.
- Automated propagation tool for project/global/host-global replicas.
