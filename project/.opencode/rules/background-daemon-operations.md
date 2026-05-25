# Background Daemon Operations

## Rule

Long-running harness services and workers must be started in the background and checked through status endpoints, PID files, or bounded logs. Agents must not wait on foreground daemon processes as if they were validation commands.

## Required Pattern

- On Windows, start or restart through a background PowerShell launch: `Start-Process -FilePath "python" -ArgumentList @("codefactory-platform/backend/runtime_daemons.py", "start") -WorkingDirectory "<repo-root>" -WindowStyle Hidden` or the same command with `"restart"`.
- Use `python codefactory-platform/backend/runtime_daemons.py status` and `python codefactory-platform/backend/runtime_daemons.py stop` for foreground status/stop operations.
- Treat `start` or `restart` as successful when the launcher returns `helper_pid`; do not wait for daemon stdout and do not rerun it repeatedly because the terminal appears quiet.
- After start or restart, verify with `python codefactory-platform/backend/runtime_daemons.py status` and `GET /api/scheduler`.
- Diagnose failures from daemon status, backend API responses, and logs under `project/.agent-runtime/current/scheduler/logs/`.
- For worker agents, read stdout/stderr log files or `/api/logs?worker_id=<id>&stream=stdout|stderr`; do not push stdio into PostgreSQL just to display it.

## Forbidden

- Starting backend, scheduler, worker supervisor, Docker, Kubernetes watches, or other daemons as foreground commands that block the agent loop.
- Re-running daemon start commands without first checking status.
- Treating lack of terminal output from a daemon manager as a stuck process when a PID/status endpoint is available.
