# Background Daemon Operations

## Rule

Long-running harness services and workers must be started in the background and checked through status endpoints, PID files, or bounded logs. Agents must not wait on foreground daemon processes as if they were validation commands.

Pilot, monitor, recovery, repair, startup, archive, cleanup, retry, validation-supervision, review, and log-analysis loops must run as bounded native OpenCode subagents. The parent Pilot remains merge owner, delegates bounded inspection/validation/review/log units first, may only spawn one bounded subagent at a time, waits for a compact terminal receipt, reads the receipt summary, and then spawns the next bounded subagent if needed. Native subagent depth is capped at two levels (`native_subagent_max_depth: 2`); level-1 subagents may split only oversized independent non-overlapping work, and level-2 subagents cannot delegate; level-2 subagents must not delegate. Native subagents must not perform CodeFactory cross-role handoffs, dashboard mutation, workflow advancement, or PostgreSQL scheduler enqueue.

Long-running validation and worker-style processes must be launched detached or supervised by scheduler/daemon processes, then checked through logs/status. On Windows, daemon `start` and `restart` must use the approved headless conhost `Start-Process` wrapper around `codefactory-platform/backend/runtime_daemons.ps1`; direct foreground `runtime_daemons.py start` or `runtime_daemons.py restart` is forbidden. Agents must treat completed command output such as `BUILD SUCCESSFUL`, `BUILD FAILED`, or a process exit code as terminal immediately and must not keep waiting after completion.

## Required Pattern

- On Windows, start or restart only through the PowerShell wrapper in a headless conhost background launch: `Start-Process -FilePath "conhost.exe" -ArgumentList @("--headless", "powershell.exe", "-WindowStyle", "Hidden", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "codefactory-platform/backend/runtime_daemons.ps1", "-Action", "start") -WorkingDirectory "<repo-root>" -WindowStyle Hidden` or the same command with `"restart"`.
- Use `python codefactory-platform/backend/runtime_daemons.py status` and `python codefactory-platform/backend/runtime_daemons.py stop` for foreground status/stop operations.
- Treat the background `Start-Process` call as successful when it returns; do not rerun it repeatedly because the terminal appears quiet.
- After start or restart, verify with `python codefactory-platform/backend/runtime_daemons.py status` and `GET /api/scheduler`.
- Do not prefix daemon `start` or `restart` with inline scheduler environment assignments. Configure scheduler concurrency through a scoped launcher/config path, then restart with the approved background `Start-Process` pattern.
- Diagnose failures from daemon status, backend API responses, and logs under `project/.agent-runtime/current/scheduler/logs/`.
- For worker agents, read stdout/stderr log files or `/api/logs?worker_id=<id>&stream=stdout|stderr`; do not push stdio into PostgreSQL just to display it.
- For active local-model workers, do not classify stuck based only on elapsed time. Inspect heartbeat, child PID/process status, stdout/stderr tail, tool/log progress, file changes, and worker-outbox/blocker state first. Use 5-10 minute monitor intervals for active developer/local-model work unless a terminal artifact appears earlier.

## Forbidden

- Starting backend, scheduler, worker supervisor, Docker, Kubernetes watches, or other daemons as foreground commands that block the agent loop.
- Running Pilot monitor/recovery/repair work directly in the parent session when it can be delegated to a bounded native OpenCode subagent.
- Running `python codefactory-platform/backend/runtime_daemons.py start` or `python codefactory-platform/backend/runtime_daemons.py restart` directly on Windows. The Python entrypoint rejects direct start/restart unless invoked by `runtime_daemons.ps1`.
- Running commands such as `$env:CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY=...; ...; python codefactory-platform/backend/runtime_daemons.py restart`.
- Re-running daemon start commands without first checking status.
- Treating lack of terminal output from a daemon manager as a stuck process when a PID/status endpoint is available.
