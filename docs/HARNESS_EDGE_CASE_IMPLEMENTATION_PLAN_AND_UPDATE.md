# Harness Edge-Case Implementation Plan And Update

Generated: 2026-05-07

## Objective

Implement the feasible harness-level recommendations from `docs/CODEFACTORY_HARNESS_CAPABILITY_GAP_REPORT.md` and document what is now enforced locally versus what still requires backend/PostgreSQL implementation.

## Implementation Summary

The harness has been updated from prose-only recommendations toward executable contracts, schemas, validation, and deterministic preflight policy checks.

Implemented locally:

- Chain-of-command rule, schema, config, and executable orchestrator preflight.
- Runtime policy preflight tool for deterministic allow/deny decisions.
- Async PostgreSQL runtime/outbox contract through `cf_runtime.ts`.
- Machine-readable schemas for task packets, dashboard state, evidence receipts, policy events, recovery receipts, lock records, and edge-case test matrix.
- Local dashboard mirror at `.agent-runtime/current/dashboard/task-matrix.json`.
- Edge-case matrix artifact at `.agent-runtime/current/tests/edge-case-test-matrix.json`.
- Validator checks for policy tool presence, schema completeness, dashboard mirror, no runtime hardcoded defaults, edge-case contract, operational gates, metadata, and critical edge-case categories.
- OpenCode permission entries for `cf_policy_*`.
- OpenCode permission entries for `cf_orchestrator_*`.

## Chain-Of-Command Implementation

Status: executable preflight, local/runtime wiring, and lightweight server-side enforcement implemented. PostgreSQL persistence driver still requires environment-specific database configuration.

Implemented:

- Added `project/.opencode/rules/chain-of-command.md`.
- Added `project/.opencode/schemas/chain-of-command.schema.json`.
- Added `project/.opencode/config/chain-of-command.json`.
- Added `project/.opencode/tools/cf_orchestrator.ts`.
- Added `cf_orchestrator_*` permission to project and global OpenCode config.
- Extended dashboard schema with current loop step, allowed next roles, parent role, retry owner, review owner, approval owner, and escalation owner.
- Extended validator to reject missing chain-of-command rule/config/tool or invalid developer-to-release handoff.
- Wired `cf_run_matrix.ts` handoff, retry, and dashboard task upsert paths to local orchestrator transition checks.
- Wired `cf_runtime.ts` task result, review, approval, and failure events to require an orchestration receipt before async PostgreSQL enqueue.
- Extended validator to fail if run-matrix writes stop checking transitions/handoffs or runtime writes stop requiring orchestration receipts.
- Added `codefactory-platform/backend/app.py` with server-side orchestration enforcement for `/runtime/outbox` and `/tasks/claim`.
- Added `codefactory-platform/backend/schema.sql` for PostgreSQL runtime tables.
- Added backend validation checks so server-side enforcement cannot silently disappear.

The orchestrator validates:

- allowed role-to-role handoffs
- allowed task state transitions
- immediate-parent retry ownership
- retry limit exhaustion
- developer self-closure prevention
- tester product-closure prevention
- runtime-maintainer review/closure prevention
- receipt requirement for review and closure
- principal-engineer override only when an override artifact is supplied

Remaining:

- Wire the backend to a configured PostgreSQL connection and replace file-backed event mirroring with database-backed persistence plus file mirror fallback.
- Dashboard materialization must show the current loop step and next legal owners from PostgreSQL.
- Add unit tests that exercise both allowed and denied orchestrator transitions.

## Gap Closure Status

### 1. Runtime Enforcement Must Match Written Policy

Status: partially implemented locally, backend integration still required.

Implemented:

- Added `project/.opencode/tools/cf_policy.ts`.
- The policy tool classifies targets as `secret`, `external`, `harness`, `application`, or `unknown`.
- The policy tool denies by default for missing context, secrets, external paths, application edits during harness-only objectives, scope mismatch, and unapproved operational mutation.
- The policy result requires a follow-up policy event.

Remaining:

- All mutating tools must call `cf_policy_evaluate` before execution.
- Backend should enforce the same policy server-side so tools cannot bypass it.
- Policy decisions should be persisted asynchronously to PostgreSQL.

### 2. Dashboard Contract Must Be Fully Materialized

Status: local mirror and schema implemented, backend population still required.

Implemented:

- Added dashboard schema: `project/.opencode/schemas/dashboard-task-matrix.schema.json`.
- Added local mirror: `project/.agent-runtime/current/dashboard/task-matrix.json`.
- Validator checks source of truth, sync status, and task array shape.

Remaining:

- Backend must refresh dashboard state from PostgreSQL after outbox persistence.
- Runtime tools must enqueue all planned, ready, claimed, running, handoff, blocked, failed, retrying, review, done, and cancelled transitions.

### 3. Concurrency And Locking Need Hard Guarantees

Status: schema and contract implemented, database transaction logic still required.

Implemented:

- Added lock record schema: `project/.opencode/schemas/lock-record.schema.json`.
- Role/session rules now require atomic PostgreSQL task claims and edit locks.

Remaining:

- Backend must implement atomic claims using PostgreSQL transactions or advisory locks.
- Backend must detect overlapping edit scopes and stale locks.
- Mutating tools must require active lock proof before writes.

### 4. Edge-Case Regression Matrix Is Incomplete

Status: initial matrix and schema implemented, full automated test suite still required.

Implemented:

- Added edge-case test matrix schema.
- Added initial local matrix with secret, boundary, and domain-data cases.
- Validator requires critical edge-case categories.

Remaining:

- Add executable tests for path normalization, task packet schema, scope separation, disabled tools, missing config, concurrent claims, stale locks, retry exhaustion, forbidden secrets, operational mutations, application boundary, and no-hardcoded domain data.

### 5. Failure Recovery Must Be Systematic

Status: schema, runtime event, and rule contract implemented.

Implemented:

- Added recovery receipt schema.
- `cf_runtime.ts` can enqueue classified failure events asynchronously.
- Rules define valid failure classes and bounded retry behavior.

Remaining:

- Backend must persist recovery events and enforce retry limits.
- Parent-agent retry ownership must be reflected in dashboard state.

### 6. Verification Must Be Multi-Layered

Status: harness validator expanded, deeper tests still required.

Implemented:

- `tools/validate_opencode_harness.js` now validates config, metadata, policy tool, schemas, dashboard mirror, edge-case matrix, async runtime outbox, and no hardcoded runtime defaults.

Remaining:

- Add unit tests for `cf_policy.ts` and path policy.
- Add integration tests for backend outbox persistence, dashboard refresh, claims, and locks.
- Add end-to-end dry-run validation for the full factory loop.

### 7. Operational Tools Need Safer Mutation Gates

Status: policy preflight implemented, enforcement wiring still required.

Implemented:

- `cf_policy.ts` denies operational mutation unless environment is `local` or `dev`.
- Medium/high risk operational mutation requires approval artifact.

Remaining:

- Docker, Kubernetes, PostgreSQL, Kafka, browser, filesystem, and external network tools must call policy preflight before mutation.
- Backend should require rollback and validation receipts for operational changes.

### 8. Observability And Replay Are Under-Specified

Status: schema direction implemented, event correlation still needs backend work.

Implemented:

- Receipts, policy events, recovery events, lock records, and dashboard state now have schemas.
- Runtime outbox contract records async events for PostgreSQL persistence.

Remaining:

- Add correlation IDs for run, task, session, tool call, policy event, artifact, and receipt to every runtime event.
- Backend should provide replay query endpoints.

### 9. No Hardcoding Or Assumptions

Status: implemented in rules and runtime validation.

Implemented:

- Factory autonomy rules forbid invented domain constants and runtime defaults.
- `cf_runtime.ts` no longer defaults to localhost API URL or dev token.
- Validator fails if hardcoded runtime defaults are reintroduced.
- Task packet and evidence receipt schemas support `configuration_sources`.

Remaining:

- Add static scanning for domain-like hardcoded constants in application implementation tasks.
- Add database-backed reference/config table contract for synthetic data and pricing/rule lookups.

### 10. Acceptance Gates Need Machine-Readable Receipts

Status: schemas implemented, full gate enforcement still required.

Implemented:

- Added evidence receipt, policy event, and recovery receipt schemas.

Remaining:

- Reviewers must reject work missing required receipts.
- Backend must index receipts and expose them to dashboard/replay.

### 11. Skill And Agent Metadata Validation Needs Completion

Status: initial validator enforcement implemented.

Implemented:

- Validator requires frontmatter, description, mode, and permission metadata for every project agent.

Remaining:

- Extend metadata validation to skills, trigger conditions, output artifacts, denied surfaces, and escalation owner.

### 12. Product/Application Boundary Needs Stronger Checks

Status: policy preflight implemented, tool wiring still required.

Implemented:

- `cf_policy.ts` classifies application and harness paths.
- Harness-only objectives deny application target edits.

Remaining:

- Mutating tools must call policy preflight before writes.
- Task packets should declare `objective_type` and path classifications.

## Files Updated

- `project/.opencode/tools/cf_policy.ts`
- `project/.opencode/tools/cf_orchestrator.ts`
- `project/.opencode/tools/cf_runtime.ts`
- `project/opencode.json`
- `global/.config/opencode/opencode.json`
- `project/.opencode/rules/factory-autonomy.md`
- `project/.opencode/rules/role-owned-folders-and-sessions.md`
- `project/.opencode/rules/edge-case-ready-harness.md`
- `project/.opencode/rules/chain-of-command.md`
- `project/.opencode/config/chain-of-command.json`
- `project/.opencode/schemas/task-packet.schema.json`
- `project/.opencode/schemas/dashboard-task-matrix.schema.json`
- `project/.opencode/schemas/evidence-receipt.schema.json`
- `project/.opencode/schemas/policy-event.schema.json`
- `project/.opencode/schemas/recovery-receipt.schema.json`
- `project/.opencode/schemas/lock-record.schema.json`
- `project/.opencode/schemas/edge-case-test-matrix.schema.json`
- `project/.opencode/schemas/chain-of-command.schema.json`
- `project/.agent-runtime/current/dashboard/task-matrix.json`
- `project/.agent-runtime/current/tests/edge-case-test-matrix.json`
- `tools/validate_opencode_harness.js`

## Next Implementation Plan

1. Wire `cf_policy_evaluate` into every mutating tool before writes, commands, Docker, Kubernetes, database, Kafka, browser, and external network mutation.
2. Configure backend PostgreSQL connectivity from environment and persist `/runtime/outbox` events into `runtime_outbox_events`.
3. Implement PostgreSQL-backed claim locking, stale lock recovery, policy event indexing, synthetic datasets, scenario catalog, and dashboard materialization.
4. Add unit tests for `cf_orchestrator.ts`, backend `validate_orchestration`, `cf_policy.ts`, path normalization, task packet parsing, and receipt validation.
5. Add integration tests for backend outbox, claim locking, stale lock recovery, dashboard refresh, chain-of-command enforcement, and receipt indexing.
6. Add static scanning for hardcoded domain constants in implementation tasks and require configuration source citations.
7. Extend metadata validation to all skills and commands.
8. Make reviewer gates reject missing receipts automatically.

## Validation Command

Run:

```powershell
node tools/validate_opencode_harness.js
```

Expected result:

```text
opencode harness validation ok
```
