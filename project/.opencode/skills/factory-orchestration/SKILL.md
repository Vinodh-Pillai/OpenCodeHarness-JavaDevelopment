---
description: Run the autonomous application-development factory loop from requirements to accepted slices.
---

# factory-orchestration

## Purpose

Coordinate end-to-end application development from a requirement document through functional slices, bounded task packets, implementation, validation, review, and release readiness.

## Can Do

- Read local requirement documents and existing project context inside allowed scope.
- Create product briefs, DAGs, task packets, decisions, status, and artifacts.
- Route work to scoped agents.
- Use native OpenCode subagents for interactive `plan` and `build` session parallelism when the work is not a Vision-loop role handoff.
- Advance the next ready slice after validation and review pass.
- Create bounded fix nodes when review or validation fails.

## Cannot Do

- Implement code directly when acting as orchestrator.
- Approve its own implementation.
- Ignore task packet scope.
- Read secrets or write outside registered project roots.
- Deploy to shared, remote, or production targets.

## Required Flow

1. Visioner starts the run, creates the minimal vision artifact, and spawns subsession tasks.
2. Product Owner extracts goals, non-goals, acceptance criteria, constraints, and risks.
3. Planner converts the brief into dependency-aware functional slices.
4. Architect verifies boundaries, contracts, data flow, validation strategy, role-owned folder mapping, and path scope.
5. Scope preflight verifies all expected files and paths with `cf_scope_audit_preflight_files`.
6. Worker implements exactly one bounded node using strict TDD when behavior changes.
7. Tester validates the node with local allowed commands.
8. Completion gate checks changed files, acceptance criteria, validation evidence, and review evidence with `cf_scope_audit_completion_gate`.
9. Reviewer approves or rejects with evidence.
10. Leader Decision advances, creates a fix node, or blocks with a concrete reason.

## Delegation Modes

- For Vision-loop role handoffs, use PostgreSQL scheduler enqueue and orchestration receipts. Do not use native OpenCode subagents as handoff transport.
- For interactive `plan` and `build` work, use native OpenCode subagents before serial context gathering whenever there are two or more independent branches.
- Delegate independent codebase exploration to `explore`, documentation lookup to `docs-lookup`, focused reviews to reviewer agents, and implementation/build support to the narrowest applicable build or developer agent when scope permits.
- Each native subagent prompt must include objective, read/edit/execute bounds, expected return format, and explicit instruction to return a concise summary with file citations or artifacts. The parent merges results and owns final decisions.

## Repository-Derived Hardening

- Use persistent markdown planning artifacts for every non-trivial run.
- Keep context packets small and role-specific.
- Require locks or DAG dependencies before parallel agents can touch overlapping paths.
- Require independent review before acceptance.
- Require telemetry/artifacts sufficient for dashboard reconstruction.
- Use mistake logs only as suggestions; never let memory override task scope.
- Treat design, security, browser automation, external publishing, model delegation, and deployment as gated capabilities.
- Prefer one functional end-to-end slice over broad partial layers.
- Stop low-value chatter: status updates must be receipts, not narration.
- Update `.agent-runtime/current/dashboard/task-matrix.json` on every task state transition.
- Record handoffs, retries, and interventions as files under `.agent-runtime/current/`.

## Task Packet Requirements

Each packet must include:

- `task_id`
- `agent`
- `objective`
- `project_root`
- `read_allowed`
- `edit_allowed`
- `execute_allowed`
- `acceptance_criteria`
- `validation_command`
- `artifacts_expected`
- `stop_condition`
- `review_owner`
- `risk_level`
- `rollback_or_recovery`
- `parent_task_id`
- `immediate_parent_agent`
- `selected_folder`
- `role_folder`
- `subsession_artifact`
- `handoff_to`
- `retry_policy`

## Stop Conditions

Stop and record a blocker when:

- Requirement intent or acceptance criteria are unclear.
- A needed file is outside read scope.
- An edit target is outside edit scope.
- Validation requires denied tools or network access.
- A command may mutate outside the sandbox.
- A slice requires production, cloud, or shared-cluster access.
- Completion gate fails.
