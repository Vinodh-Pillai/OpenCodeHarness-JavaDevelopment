# CodeFactory Vertical Slice DAG Engine

Vertical slice DAG throughput mode lets CodeFactory run multiple independent slice nodes in parallel without bypassing the strict role chain.

## Delivery Modes

- `incremental_pii`: default. One active slice/PII, closure before next activation.
- `parallel_pii_cohorts`: bounded cohort of independent PIIs with proven dependency, edit-scope, validation, and runtime-state isolation.
- `throughput_parallel`: bounded cohort of independent DAG nodes. Managers fan out worker units, collect receipts, run conditional verifiers, and fan in to one downstream handoff.

## DAG Node Statuses

Use the statuses from `project/.opencode/config/chain-of-command.json`: `provisional`, `blocked`, `waiting_on_completed_dependency`, `waiting_on_started_sibling`, `ready_parallel`, `queued`, `claimed`, `running`, `fan_in_pending`, `verifier_pending`, `done`, `rejected`, and `cancelled`.

Only `ready_parallel` nodes can be queued for throughput execution.

## Parallel Safety

Before a manager starts a cohort or node, it must prove:

- Same run id and selected folder.
- Explicit throughput delivery mode.
- `ready_parallel` node status.
- No dependency conflict.
- No overlapping edit scope.
- Isolated validation evidence paths.
- No shared mutable runtime state.
- Bounded worker unit packet.
- Named fan-in manager.
- Conditional verifier policy applied.
- PostgreSQL enqueue and claim remain authoritative.

## Role Modes

- Manager: selects nodes, creates worker units, monitors receipts, resolves conflicts, waits for required verifiers, and records one downstream handoff, retry, or blocker.
- Worker: executes one bounded unit and writes a receipt. Workers do not activate nodes, hand off downstream, or close product acceptance.
- Conditional verifier: runs only when node risk or touched files require specialist evidence.

## Command Flow

1. `/cf-plan-slices`: create or refresh vertical slices and delivery mode.
2. `/cf-plan-dag`: produce DAG nodes, dependencies, scopes, statuses, and verifier triggers.
3. `/cf-start-cohort` or `/cf-parallel`: start only safe `ready_parallel` nodes.
4. `/cf-implement-cohort`: staff-engineer fans out developer-ready worker units.
5. `/cf-dag-status` and `/cf-next-ready`: inspect PostgreSQL runtime state without inventing state from files; `.agent-runtime/current` is mirror evidence only.
6. `/cf-fanin`: merge worker and verifier receipts.
7. `/cf-ship`: product-owner closes only after all required evidence exists.

## Required Receipts

Worker receipts must include `run_id`, `cohort_id`, `dag_node_id`, `worker_unit_id`, role, status, files changed or reviewed, evidence paths, validation or review result, blockers, risks, and recommended manager action.

Fan-in receipts must include accepted receipts, rejected receipts, conflicts, missing verifiers, dependency changes, final node status, and the next valid handoff or blocker.
