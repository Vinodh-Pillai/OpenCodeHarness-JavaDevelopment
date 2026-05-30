# CodeFactory Command Catalog

Generated: 2026-05-07

## Purpose

This catalog documents the user-facing CodeFactory commands configured in `.opencode/opencode.jsonc` and mirrored into `project/opencode.jsonc` and `global/.config/opencode/opencode.jsonc` when harness mirrors are synced.

Commands are convenience entry points. They do not replace task packets, runtime policy, role boundaries, validation, review, or PostgreSQL runtime truth.

## Primary User Commands

### `cf-vision`

- Default agent: `visioner`
- Purpose: start or resume a CodeFactory run from a requirement document or request.
- Mutates runtime state: yes, through `cf_orchestrator_evaluate_transition` and PostgreSQL scheduler enqueue with `spawn_required:true`.
- May implement application code: no, unless a complete task packet explicitly assigns application implementation.
- Required output: one ready PostgreSQL task for `primary-planner`.
- Stop condition: enqueue success reported as `handoff: run_id=<id> task_id=<id> status=ready source=postgres`, or bounded runtime retries fail and a blocker is recorded.

### `cf-slices`

- Default agent: `interactive-agent`
- Purpose: show functional slices and active task claims.
- Mutates runtime state: no by default, except allowed dashboard sync or intervention artifacts when explicitly needed.
- Required sources: PostgreSQL runtime state and `project/.agent-runtime/current/dashboard/task-matrix.json`.
- Required output: task ids, owners, statuses, selected folders, blockers, validation evidence, review state, and next actions.
- Stop condition: runtime state unavailable and local dashboard mirror is stale or empty.

### `cf-intervene`

- Default agent: `interactive-agent`
- Purpose: apply a user direction change to the active run.
- Mutates runtime state: yes.
- Required output: intervention record, affected task list, enforcement instruction, notifications to affected parent agents, and dashboard update.
- Stop condition: new instruction invalidates scope, acceptance criteria, security posture, or architecture decision for an active branch.

### `cf-explain-task`

- Default agent: `interactive-agent`
- Purpose: explain one functional slice or task id.
- Mutates runtime state: no by default.
- Required output: source requirement, owner role, status, selected folder, acceptance criteria, files changed, tests run, evidence, blockers, review state, approval state, and next action.
- Stop condition: task id is unknown in both PostgreSQL and local artifacts.

### `cf-sync-dashboard`

- Default agent: `runtime-maintainer`
- Purpose: refresh or diagnose the local dashboard mirror.
- Mutates runtime state: may update local mirror artifacts only when allowed by runtime state.
- Required source: PostgreSQL runtime state.
- Required output: sync result, stale fields, refreshed artifacts, or reason sync cannot complete.
- Stop condition: PostgreSQL runtime is unreachable or sync would require inventing state from chat memory.

### `cf-runtime-push`

- Default agent: `runtime-maintainer`
- Purpose: report PostgreSQL-native runtime status.
- Mutates runtime state: no.
- Required configuration: PostgreSQL-backed runtime defaults or `CODEFACTORY_PG_URL` override.
- If configuration is missing or disabled: report that PostgreSQL runtime is unreachable.
- Required output: runtime mode, selected folder, PostgreSQL reachability/status, pushed `0`, archived `0`, pending `0`, and confirmation that file-backed push is disabled because runtime writes are PostgreSQL-native.
- Stop condition: status reported or PostgreSQL runtime is unreachable.

## Fast Lane Commands

These commands run in the current OpenCode session only. They do not start Visioner, the full factory chain, or PostgreSQL scheduler handoffs.

### `cf-implement`

- Default agent: `developer`
- Purpose: implement one bounded code change from a minimal direct task packet.
- Required guard: if the request is broad, product-scoped, unsafe, or lacks an edit boundary, stop and direct the user to `/cf-vision`.

### `cf-fix`

- Default agent: `developer`
- Purpose: fix one bounded defect or validation failure.
- Required guard: if the defect needs product decisions, new scope, or multi-role acceptance, stop and direct the user to `/cf-vision`.

### `cf-test`

- Default agent: `tester`
- Purpose: run or author bounded functional validation.
- Required guard: if validation needs product closure or broad factory evidence, stop and direct the user to `/cf-vision`.

### `cf-ui-check`

- Default agent: `ui-tester`
- Purpose: perform bounded UI validation.
- Required guard: if the check requires product closure, release mutation, or broad factory evidence, stop and direct the user to `/cf-vision`.

## Vertical Slice DAG Throughput Commands

### `cf-plan-slices`

- Default agent: `principal-planner`
- Purpose: plan vertical slices and select `incremental_pii`, `parallel_pii_cohorts`, or `throughput_parallel`.
- Required output: active/provisional slices, acceptance criteria, dependencies, risks, delivery mode, and evidence paths.

### `cf-plan-dag`

- Default agent: `principal-planner`
- Purpose: convert active slices into dependency-aware DAG nodes.
- Required output: DAG node ids, `dag_node_statuses`, dependency edges, scopes, conditional verifier triggers, and `ready_parallel` classification.

### `cf-start-cohort`

- Default agent: `principal-planner`
- Purpose: start a dependency-safe throughput cohort.
- Required guard: every node must satisfy `throughput_parallel_requires` before scheduler enqueue.
- Required output: cohort policy, worker unit packets, queued nodes, and blockers.

### `cf-implement-cohort`

- Default agent: `staff-engineer`
- Purpose: fan out developer-ready implementation worker units for a started cohort.
- Required output: developer node packets, edit-scope isolation proof, verifier trigger list, and fan-in owner.

### `cf-dag-status`

- Default agent: `runtime-maintainer`
- Purpose: show cohort and DAG node status.
- Required output: delivery mode, cohort id, node counts by status, running workers, `fan_in_pending`, `verifier_pending`, blockers, and next manager action.

### `cf-next-ready`

- Default agent: `runtime-maintainer`
- Purpose: list ready parallel DAG nodes without claiming them.
- Required output: nodes with `ready_parallel` status and the safety checks that make them eligible.

### `cf-fanin`

- Default agent: `staff-engineer`
- Purpose: merge worker and verifier receipts for a cohort or DAG node.
- Required output: fan-in rollup, conflicts, required fixes, approved receipts, and one downstream handoff, retry, or blocker.

### `cf-dev`

- Default agent: `developer`
- Purpose: fast-lane alias for bounded current-session implementation.
- Required guard: use `/cf-vision`, `/cf-start-cohort`, or `/cf-implement-cohort` for product-scoped or DAG-throughput work.

### `cf-parallel`

- Default agent: `principal-planner`
- Purpose: plan and start safe `throughput_parallel` work.
- Required output: throughput safety proof, cohort metadata, queued worker units, blockers, and conditional verifier policy.

### `cf-ship`

- Default agent: `product-owner`
- Purpose: run final evidence review and closure routing for a cohort.
- Required output: product closure receipt or allowed-chain fix route. Shipping without developer, review, test, UI, and conditional verifier receipts is blocked.

## Existing Harness Commands

### `cf-status`

- Default agent: `runtime-maintainer`
- Purpose: inspect current runtime state.
- Required output: active PIR, ready tasks, blockers, approvals, and notable sync state.

### `cf-next`

- Default agent: `runtime-maintainer`
- Purpose: claim the next ready task for a role.
- Required guard: claim only through runtime claim tools; do not claim from chat memory.

### `cf-review`

- Default agent: `staff-engineer`
- Purpose: review a completed team-scoped implementation task, or route broader cross-team/platform review to `principal-engineer`.
- Required guard: review must use result artifacts and allowed validation, then record approval or rejection through orchestrator/runtime receipt tools. Do not route to `architect`; it is disabled in the strict chain.

### `cf-factory`

- Default agent: `principal-planner`
- Purpose: run the autonomous harness factory loop for requirements or harness improvements.
- Required guard: do not implement application features unless the task packet explicitly assigns application implementation.

### `cf-slice`

- Default agent: `principal-planner`
- Purpose: convert a requirement document into vertical functional slices.
- Required guard: produce slices and gates only; do not implement code.

### `cf-assimilate-skills`

- Default agent: `principal-planner`
- Purpose: assimilate external repository learnings into harness skills, tools, agents, rules, instructions, permissions, and docs.
- Required guard: extract principles only; do not copy external source code.

### `cf-design-review`

- Default agent: `staff-engineer`
- Purpose: review design readiness before UI implementation, routing broad/cross-team design questions to `principal-engineer`.
- Required guard: design work must be spec-first with responsive and accessibility evidence.

### `cf-retro`

- Default agent: `runtime-maintainer`
- Purpose: capture harness mistakes and improvement opportunities.
- Required guard: retrospectives do not override current task scope, permissions, or user instructions.

## User Quick Start

Start a project:

```text
/cf-vision <path-to-requirement-document>
```

Show active slices:

```text
/cf-slices
```

Change direction:

```text
/cf-intervene Change priority so checkout error handling is completed before UI polish.
```

Explain one task:

```text
/cf-explain-task PIE-123
```

Refresh dashboard mirror:

```text
/cf-sync-dashboard
```

Report PostgreSQL-native runtime status:

```text
/cf-runtime-push
```

## Safety Notes

- Commands route work to roles; they do not bypass role boundaries.
- PostgreSQL is the runtime source of truth. `.agent-runtime/current` is a local mirror and evidence/log area only.
- File-backed runtime push is disabled; `/cf-runtime-push` reports PostgreSQL runtime status and does not push local outbox files.
- Task packets remain mandatory for autonomous implementation.
- Evidence remains mandatory before review or closure.
- External repositories may inform patterns but must not be copied into the harness.
