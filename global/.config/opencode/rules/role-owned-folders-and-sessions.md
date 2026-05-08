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

The dashboard reads `.agent-runtime/current/dashboard/task-matrix.json` as the current task status source. Agents must update it on planned, ready, claimed, running, handoff, blocked, failed, retrying, review, done, and cancelled transitions.
