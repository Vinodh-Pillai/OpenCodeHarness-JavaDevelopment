# Autonomous Selected Folder Rules

## Selected Folder Contract

The selected folder is the project workspace for the current autonomous factory run. Store all generated commands, task packets, PRDs, story maps, validation receipts, screenshots, traces, review notes, and decisions under that selected folder unless a task packet explicitly names another artifact path.

The active OpenCode process must run from inside the selected project workspace when possible. In that mode, agents and subagents must treat the current working directory as the project root and use `selected_folder: "."` for the active project. When starting a Vision-loop scheduler task from a different harness/backend workspace, the top-level `cf_runtime_enqueue_task.selected_folder` may be the user-selected absolute project folder so the scheduler can launch workers there. Handoffs, task packets, shard packets, dashboard updates, read scopes, edit scopes, execute scopes, evidence paths, and artifact paths passed to subagents must be project-relative only. Agents must not pass absolute filesystem paths to `cf_run_matrix_*`, dashboard, handoff, task-matrix, shard, artifact, evidence, or scope fields.

Absolute paths returned by filesystem/search tools are display-only context. Before including any path in a handoff or subagent prompt, convert it to a project-relative path. If a path cannot be expressed relative to the active project root, record a blocker or consensus-gated external-path decision; do not continue by passing the absolute path.

Default artifact locations inside the selected folder:

- `selected_run_runtime_root` (`.agent-runtime/runs/<run_id>/current`) for active run state, receipts, and handoffs. Legacy `.agent-runtime/current/` is compatibility-read fallback, not a native write target for run-scoped workers.
- `.agent-dag/current/` for task packets, DAGs, decisions, and blockers.
- `docs/` for durable user-facing reports.
- `test-results/`, `playwright-report/`, or project-native report folders for UI/test evidence.

## Permission Model

The OpenCode permission profile is intentionally broad `allow` for autonomous factory operation. Real boundaries are enforced by these rules, task packets, path preflight tools, completion gates, and consensus review.

Agents may edit files outside the selected folder only when all are true:

- the task packet states the external path and why it is required
- the change is necessary for the selected folder's project to build, test, run, or integrate
- a consensus decision artifact records Product/Planner plus Architect or Principal Engineer agreement
- rollback/recovery instructions are recorded

## Consensus Gate

Before changing external configuration, shared machine configuration, global harness configuration, cloud configuration, or deployment configuration, create a consensus artifact containing:

- proposed path or command
- reason it is required
- expected project benefit
- risk and rollback
- approving roles
- validation command

## Still Forbidden Without Explicit User Instruction

Even in broad allow mode, do not intentionally expose secrets, exfiltrate credentials, mutate production/shared infrastructure, or destroy user data. If a tool technically allows it, stop and record a blocker unless the user explicitly requested that exact action.
