# Role-Owned Folders And Subsessions

## Folder Ownership

- `code/`: only `developer`, language build resolvers, refactor cleaner, and explicitly assigned implementation agents may edit source code.
- `architecture/`: only `architect`, `principal-engineer`, and architecture review agents may edit architecture artifacts.
- `product/`: only `visioner`, `product-owner`, `product-strategist`, `feature-extractor`, and `priority-council` may edit product artifacts.
- `tests/`: `tester`, `test-lead`, `ui-tester`, `e2e-runner`, and assigned developers may edit test artifacts when scoped.
- `docs/`: doc-updater and any agent may write task evidence or user-facing summaries when assigned.
- `.agent-runtime/current/`: all agents may write their own session, handoff, retry, intervention, and status artifacts.
- `.agent-dag/current/`: planner, principal-planner, runtime-maintainer, consensus-agent, and interactive-agent own DAG/task packet changes.

If a repository uses different physical folders, task packets must map logical role folders to concrete paths before work starts.

## Visioner One-Shot Rule

The visioner starts the process, delegates once to `primary-planner`, and stops. Downstream parent agents own same-role shards and merge for their workflow stage. Visioner must not coordinate child histories after intake.

## Subsession Rule

Every non-vision task must create a subsession artifact under:

`.agent-runtime/current/sessions/<task_id>/<agent>.json`

The artifact must include task id, parent task id, immediate parent agent, selected folder, role folder, status, read/edit scope, required action, evidence, and next handoff.

Same-role shards must create artifacts under `.agent-runtime/current/shards/<parent_task_id>/<shard_id>/`. Shard artifacts include `task.json` and `receipt.json`; parent rollup lives at `.agent-runtime/current/shards/<parent_task_id>/rollup.json`. Shards are receipts-only and must not create downstream handoffs.

## No-Compaction Design

Agents must never rely on chat context for continuity. Store state in task matrix, session artifacts, handoffs, retries, and decisions. If context grows, read the compact artifacts instead of asking for compaction.

## Handoff Rule

Every handoff must use `cf_run_matrix_record_handoff` and include from agent, to agent, task id, summary, required action, evidence, blockers, and exact artifact paths.

Handoffs are lifecycle artifacts, not permanent inbox clutter. `cf_run_matrix_record_handoff` writes only to `.agent-runtime/current/handoffs/pending/<task_id>/` after the sender is verified as `running` and the transition is `running -> handoff`. The receiving agent must call `cf_run_matrix_claim_handoff` before continuing; claiming moves the artifact to `.agent-runtime/current/handoffs/processed/<task_id>/`, records `received_by`, `received_at`, `claim_id`, and advances the receiver through `ready|handoff -> claimed -> running`. Failed or superseded handoffs must move to `.agent-runtime/current/handoffs/failed/<task_id>/` or archive with a recovery receipt. Agents must not delete handoff receipts from pending/processed because they are audit evidence.

Agents must never record a handoff from `planned`. A planned task must first become `ready`, then `claimed`, then `running`; only a running sender may hand off.

## Retry Rule

When a child task fails, retry decision belongs to its immediate parent agent for that specific task branch. The immediate parent must record failure, new strategy, retry count, and whether siblings continue.

## Dashboard Contract

The dashboard reads PostgreSQL-backed runtime state through the CodeFactory backend as the operational source of truth. `.agent-runtime/current/dashboard/task-matrix.json` is the local mirror for humans, restarts, and Git-reviewable evidence.

Agents must enqueue dashboard transitions on planned, ready, claimed, running, handoff, blocked, failed, retrying, review, done, and cancelled states. The backend persists the transition asynchronously and refreshes the dashboard mirror.

Agents must not manually edit `.agent-runtime/current/dashboard/task-matrix.json` with text replacement, oldString matching, or ad hoc file edits. Dashboard updates must go through `cf_run_matrix_upsert_task`, `cf_run_matrix_record_handoff`, `cf_run_matrix_claim_handoff`, or runtime/backend sync tools so concurrent changes and line endings do not corrupt the mirror.

The task matrix must include run id, task id, parent task id, status, owner role, session id, selected folder, read/edit/execute scope summaries, risk level, retry count, blocker id, validation receipt paths, review decision paths, last event id, last updated time, and sync status.

Allowed sync statuses are `synced`, `sync_pending`, and `sync_failed`. `sync_failed` must create a blocker and recovery artifact.

## Concurrency And Locking Contract

Task claims and edit locks must be atomic in PostgreSQL. File mirrors cannot be used for authoritative claiming because two agents can write files concurrently.

Required lock behavior:

- A task can have only one active claim.
- A canonical edit path or overlapping edit glob can have only one active lock unless the planner added an explicit dependency or consensus artifact.
- Locks must include run id, task id, agent role, session id, selected folder, canonical scope, lease expiration, heartbeat time, and recovery owner.
- Stale locks must move to `stale_lock` failure classification before reassignment.
- Agents must not bypass locks because OpenCode permissions are broad.

## Failure Recovery Contract

Failures must be classified before retry or handoff. Valid failure classes are `invalid_tool`, `permission_denied`, `path_denied`, `missing_context`, `validation_failed`, `flaky_test`, `timeout`, `dependency_unavailable`, `model_failure`, `conflicting_edit`, `stale_lock`, `policy_conflict`, `stuck_subagent`, `missing_handoff`, and `unknown`.

Every failure record must include task id, failure class, retry count, max retries, immediate parent owner, escalation owner, recovery artifact, and whether sibling branches may continue.

Retries must be bounded. When retries are exhausted, the task must move to blocked or rejected with a machine-readable recovery receipt.

## Stuck Subagent Restart Contract

A subagent is stuck when it exceeds the task packet idle limit, produces no required handoff/blocker/escalation artifact before exit, loses required context, loops on the same failing tool, or violates the strict chain without a valid recovery artifact.

The immediate parent agent owns the restart decision. It must stop the stuck branch, record a `stuck_subagent` or `missing_handoff` recovery receipt with `restart_required`, `restart_reason`, `previous_session_id`, evidence, and sibling-continuation decision, then start a replacement subsession with a handoff that explains why the task was reinitiated and which artifacts are superseded.

Agents must not silently continue after detecting a stuck child. If restart cannot be performed safely, the immediate parent records a blocker and escalates to the next valid owner in the chain.
