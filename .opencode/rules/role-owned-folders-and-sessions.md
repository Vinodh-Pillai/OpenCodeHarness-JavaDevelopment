# Role-Owned Folders And Subsessions

## Folder Ownership

- `code/`: only `developer`, language build resolvers, refactor cleaner, and explicitly assigned implementation agents may edit source code.
- `architecture/`: only `architect`, `principal-engineer`, and architecture review agents may edit architecture artifacts.
- `product/`: only `visioner`, `product-owner`, `product-strategist`, `feature-extractor`, and `priority-council` may edit product artifacts.
- `tests/`: `tester`, `test-lead`, `ui-tester`, `e2e-runner`, and assigned developers may edit test artifacts when scoped.
- `docs/`: doc-updater and any agent may write task evidence or user-facing summaries when assigned.
- `selected_run_runtime_root`: run-scoped scheduler agents write their own session, handoff, retry, intervention, and status artifacts here. Legacy `.agent-runtime/current/` is compatibility-read fallback unless a non-run-scoped direct-mode task explicitly owns it.
- `.agent-dag/current/`: planner, principal-planner, runtime-maintainer, consensus-agent, and interactive-agent own DAG/task packet changes.

If a repository uses different physical folders, task packets must map logical role folders to concrete paths before work starts.

## Visioner Mission Loop Rule

The visioner starts the process, delegates the next implementable scope to `primary-planner`, and stops until PostgreSQL records product-owner scope closure. After closure, Visioner inspects mission state only and either enqueues the next `primary-planner` scope request or records mission completion. Downstream parent agents own same-role shards and merge for their workflow stage. Visioner must not coordinate child histories, inspect application files, or plan implementation details.

## Subsession Rule

Subagents run inside the same selected project workspace as their parent. Parent agents must pass only project-relative paths to subagents. Use `selected_folder: "."` for the active project root, and express session artifacts, handoff paths, read scopes, edit scopes, evidence, and validation outputs relative to that root. Absolute paths are not valid subagent context unless an explicit consensus-gated external-path artifact is included.

Native OpenCode subagents preserve context by doing bounded local-session work only. The main agent delegates bounded inspection, implementation, validation, review, and log-analysis units first when branches are independent, remains merge owner, and uses compact receipts instead of pulling all context into the main session. Native subagent depth is capped at two levels (`native_subagent_max_depth: 2`): level-1 subagents may split only oversized independent non-overlapping work, and level-2 subagents cannot delegate; level-2 subagents must not delegate. Native subagents must not perform CodeFactory cross-role handoffs, dashboard mutation, workflow advancement, or PostgreSQL scheduler enqueue; those remain parent-owned and PostgreSQL-authoritative.

Every non-vision task must create a subsession artifact under:

`selected_run_runtime_root/sessions/<task_id>/<agent>.json`

The artifact must include task id, parent task id, immediate parent agent, selected folder, role folder, status, read/edit scope, required action, evidence, and next handoff. Native subagent receipts must compactly state changed/read files, commands run, validation or review result, risks, and recommended next action.

Same-role shards must create artifacts under `selected_run_runtime_root/shards/<parent_task_id>/<shard_id>/`. Shard artifacts include `task.json` and `receipt.json`; parent rollup lives at `selected_run_runtime_root/shards/<parent_task_id>/rollup.json`. Shards are receipts-only and must not create downstream handoffs.

## No-Compaction Design

Agents must never rely on chat context for continuity. Store state in task matrix, session artifacts, handoffs, retries, and decisions. If context grows, read the compact artifacts instead of asking for compaction.

## Handoff Rule

Every scheduler-mode handoff must enqueue durable DB-backed work with `cf_runtime_enqueue_task` or a compatible scheduler enqueue API and include from agent, to agent, task id, summary, required action, evidence, blockers, and exact artifact paths. Direct mode may still use `cf_run_matrix_record_handoff_and_start` for compatibility only; PostgreSQL/runtime APIs are primary for runtime mutation.

Every handoff must use project-relative paths only. `selected_folder` must be `"."` for the active project root or a project-relative subfolder. Do not put Windows drive paths, POSIX absolute paths, UNC paths, home-relative paths, or copied absolute paths from search/file tools into handoff fields, task packets, or subagent prompts.

Handoffs are lifecycle artifacts, not permanent inbox clutter. Scheduler mode records a pending DB task and leaves `started: false`; only the receiving worker may claim and advance `ready|retrying -> claimed -> running` with `claim_id`, `worker_id`, `session_id`, lease, heartbeat, and session artifact evidence. Direct `cf_run_matrix_record_handoff_and_start` remains compatibility-only. Failed or superseded handoffs must move to `selected_run_runtime_root/handoffs/failed/<task_id>/` or archive with a recovery receipt. Agents must not delete handoff receipts from processed because they are audit evidence.

Agents must never record a handoff from `planned`. A planned task must first become `ready`, then `claimed`, then `running`; only a running sender may hand off.

## Retry Rule

When a child task fails, retry decision belongs to its immediate parent agent for that specific task branch. The immediate parent must record failure, new strategy, retry count, and whether siblings continue.

The immediate parent must restart or reinitiate the failed child branch itself while retry budget remains. It must not hand the failure upward to its own parent as a substitute for retry orchestration. Upward escalation is valid only after retries are exhausted, a policy/scope/secret/production safety condition blocks retry, or no allowed role-graph restart path exists. Replacement children must receive project-relative paths to prior session, handoff, shard, blocker, failure, and retry artifacts and continue from those artifacts.

## Dashboard Contract

The dashboard reads PostgreSQL-backed runtime state through the CodeFactory backend as the operational source of truth. `.agent-runtime/current/dashboard/task-matrix.json` is the local mirror for humans, restarts, and Git-reviewable evidence.

Agents must enqueue dashboard transitions on planned, ready, claimed, running, handoff, blocked, failed, retrying, review, done, and cancelled states. The backend persists the transition asynchronously and refreshes the dashboard mirror.

Agents must not manually edit `.agent-runtime/current/dashboard/task-matrix.json` with text replacement, oldString matching, or ad hoc file edits. Dashboard updates must go through PostgreSQL-backed runtime/backend sync tools first; `cf_run_matrix_upsert_task`, `cf_run_matrix_record_handoff_and_start`, and `cf_run_matrix_claim_handoff` are compatibility fallback helpers only and must not bypass PostgreSQL authority, scheduler claims, or runtime sync.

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

A spawned non-shard child that stops without a parent-return handoff file is a `missing_handoff` failure. The immediate parent must record `restart_required: true`, include the missing handoff evidence, allocate a new child session id, and respawn the child with prior session, handoff, blocker, failure, retry, and recovery artifacts. The parent must not treat a chat-only child response as completion evidence.

The immediate parent agent owns the restart decision. It must stop the stuck branch, record a `stuck_subagent` or `missing_handoff` recovery receipt with `restart_required`, `restart_reason`, `previous_session_id`, evidence, and sibling-continuation decision, then start a replacement subsession with a handoff that explains why the task was reinitiated and which artifacts are superseded.

Agents must not silently continue after detecting a stuck child. If restart cannot be performed safely, the immediate parent records a blocker and escalates to the next valid owner in the chain.
