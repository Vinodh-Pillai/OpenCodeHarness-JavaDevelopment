# Stick Animation Research Repair Orchestration Report

Date: 2026-05-24
Run: `stick-animation-research-repair-20260524`
Selected folder observed: `C:\Users\vinog\Documents\projects\StickAnimation`

## Summary

The run did not reach implementation because scheduler workers failed before the chain produced a developer-ready packet. PostgreSQL runtime state showed retries exhausted on `missing_handoff` and `stuck_subagent` around `principal-planner` and `principal-engineer` tasks. The harness/backend fixes in this change focus on selected-folder propagation, retry budget, explicit route-only handling, artifact-gated handoff, parent-owned missing-handoff recovery, Redis acceleration, and regression coverage.

## What Failed

- Visioner completed intake and primary planning started.
- Downstream planner/engineering tasks reached `blocked` after retry exhaustion.
- Failure classes were dominated by `missing_handoff` and `stuck_subagent`.
- No `developer_ready_story` or `implementation` task was produced, so developer execution never started.

## Fixes Implemented

- `cf_runtime.ts` mirrors now pass a provided `selected_folder`, fall back to `process.cwd()` only when missing, reject unsafe paths, and never send literal `.`.
- Backend enqueue now canonicalizes selected folder before persistence and defaults `max_retries` to `10`.
- Schema default for `tasks.max_retries` is now `10`.
- `route_only` defaults false. Only the initial `visioner -> primary-planner` route may default true; other agents must set it explicitly.
- Worker supervisor deterministic routing now requires `metadata.route_only === true`.
- Backend enqueue validates declared `artifact_paths`, `artifacts`, and `expected_artifacts` for non-parent-return handoffs, and rejects missing declared files before accepting the handoff.
- Missing worker-outbox recovery is parent-owned: active parents receive missing-handoff context, inactive parents are requeued when retry budget remains, and child attempts are blocked/terminated rather than endlessly retried.
- Redis acceleration now defaults enabled unless explicitly disabled, remains non-authoritative, and reports scheduler metadata including enabled/configured/reachable/error state.
- Static and smoke test expectations were updated for selected-folder persistence, retry default, explicit route-only behavior, artifact-gated enqueue, and Redis defaults.

## Redis Status

Redis acceleration code and the Kubernetes manifest are present. Runtime state for the failed run showed Redis disabled (`enabled: false`, `url_configured: false`). The harness now defaults Redis acceleration on for local/dev using `redis://192.168.4.102:30379`, unless `CODEFACTORY_REDIS_ENABLED` is explicitly set to a disabled value. PostgreSQL remains the source of truth; Redis is only a wakeup/event hint layer.

## Selected Folder

The run used an absolute selected folder for `StickAnimation`, which is correct for persisted scheduler tasks. The fix keeps scheduler persistence canonical and absolute while preventing literal `.` from being stored. Runtime tools now use the passed selected folder from the Visioner/harness path, with `cwd` only as fallback.

## Backend Scheduler Behavior

The backend scheduler polls PostgreSQL, claims ready tasks, writes worker prompts under the selected folder, and launches `worker_supervisor_python.py`. The supervisor owns heartbeat, lease extension, worker logs, and final PostgreSQL mutation from worker-outbox artifacts. The fixed behavior strengthens the boundary: no accepted cross-role handoff without declared artifacts, and missing handoff returns recovery to the parent owner.

## Validation Checklist

- `python -m py_compile codefactory-platform/backend/app.py`
- `python -m py_compile codefactory-platform/backend/scheduler_python.py`
- `node --check codefactory-platform/backend/redis_accelerator.js`
- `python -m py_compile codefactory-platform/backend/runtime_watchdog_python.py`
- `python -m py_compile codefactory-platform/backend/worker_supervisor_python.py`
- `node --check tools/validate_opencode_harness.js`
- `node tools/sync_harness_mirrors.js`
- `node tools/validate_opencode_harness.js`
- `node tools/smoke_runtime_contract_static.js`

## Remaining Risks

- Existing active PostgreSQL tasks keep their current stored retry count unless re-enqueued or migrated.
- Redis availability still depends on the local/dev Kubernetes Redis service being reachable.
- Full end-to-end scheduler execution should be rerun against `StickAnimation` after daemon restart.
