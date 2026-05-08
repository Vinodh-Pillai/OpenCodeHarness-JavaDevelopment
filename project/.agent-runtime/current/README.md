# CodeFactory Runtime Control Room

This folder is the local mirror and handoff area for the active CodeFactory run.

When PostgreSQL/backend configuration is present, PostgreSQL is the operational source of truth. When it is not configured, this folder is the file-backed runtime source. Files here make the run inspectable, resumable, auditable, and push-ready for later PostgreSQL synchronization.

Every status artifact should include project name and run id so parallel runs from different IDEs or systems do not get confused.

## Key Files

- `vision.md`: current product and architecture vision summary.
- `pi.json`: product increment metadata.
- `pir.json`: active product implementation request metadata.
- `dag.json`: dependency graph for functional slices and tasks.
- `run.json`: active run id, status, and active PIR.
- `status.json`: high-level runtime status.
- `decisions.md`: durable decision log.
- `dashboard/task-matrix.json`: machine-readable local task matrix mirror.
- `dashboard/status.md`: human-readable dashboard summary.

## Key Folders

- `tasks/`: task packets and task-specific work artifacts.
- `claims/`: local claim artifacts mirrored from runtime state.
- `reviews/`: review decisions and review evidence.
- `results/`: task result summaries and validation evidence.
- `artifacts/`: generated reports, logs, receipts, screenshots, traces, and validation files.
- `inbox/`: local incoming handoff messages.
- `outbox/`: local outgoing runtime events waiting for backend persistence or replay.
- `teams/`: team or multi-agent coordination artifacts.
- `archive/`: closed or superseded runtime artifacts.

## How Users Inspect Work

Use the command catalog in `docs/codefactory-command-catalog.md`.

Common commands:

- `/cf-vision <requirement>` starts or resumes Visioner.
- `/cf-slices` shows active functional slices.
- `/cf-status` summarizes runtime state.
- `/cf-explain-task <task-id>` explains one slice or task.
- `/cf-intervene <change>` applies a user direction change.
- `/cf-sync-dashboard` refreshes or diagnoses the local dashboard mirror.
- `/cf-runtime-push` pushes file-backed outbox events to PostgreSQL/backend later when configuration is available.

## Important Rules

- Do not treat chat history as runtime truth.
- Do not invent task rows when PostgreSQL is unavailable.
- Use project name and run id before acting on a dashboard from another IDE or machine.
- Do not mark a task done without validation evidence and review state.
- Do not let implementation agents approve their own work.
- Do not use this folder to bypass task packet read, edit, or execute scope.
