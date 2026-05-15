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

## Visioner Long-Running Rule

The visioner starts the process and remains the only long-running coordinating task. Visioner keeps minimal context by reading dashboard/status artifacts, not full child histories.

## Subsession Rule

Every non-vision task must create a subsession artifact under:

`.agent-runtime/current/sessions/<task_id>/<agent>.json`

The artifact must include task id, parent task id, immediate parent agent, selected folder, role folder, status, read/edit scope, required action, evidence, and next handoff.

## No-Compaction Design

Agents must never rely on chat context for continuity. Store state in task matrix, session artifacts, handoffs, retries, and decisions. If context grows, read the compact artifacts instead of asking for compaction.

## Handoff Rule

Every handoff must use `cf_run_matrix_record_handoff` and include from agent, to agent, task id, summary, required action, evidence, blockers, and exact artifact paths.

## Retry Rule

When a child task fails, retry decision belongs to its immediate parent agent for that specific task branch. The immediate parent must record failure, new strategy, retry count, and whether siblings continue.

## Dashboard Contract

The dashboard reads PostgreSQL-backed runtime state through the CodeFactory backend as the operational source of truth. `.agent-runtime/current/dashboard/task-matrix.json` is the local mirror for humans, restarts, and Git-reviewable evidence.

Agents must enqueue dashboard transitions on planned, ready, claimed, running, handoff, blocked, failed, retrying, review, done, and cancelled states. The backend persists the transition asynchronously and refreshes the dashboard mirror.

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
