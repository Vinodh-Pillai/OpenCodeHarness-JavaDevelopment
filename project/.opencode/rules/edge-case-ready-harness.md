# Edge-Case Ready Harness Contract

## Priority Order

1. Make policy runtime-enforced.
2. Complete runtime state and dashboard contracts.
3. Add edge-case regression coverage.
4. Standardize machine-readable evidence receipts.
5. Harden operational and secret boundaries.
6. Improve observability and replay.

## Acceptance Definition

The harness is efficient and edge-case-ready only when all of these are true:

- Every mutating action is tied to a valid task packet.
- Every path and command is checked against runtime scope before execution.
- Every task claim is atomic and conflict-safe.
- Every failure is classified, retried within bounds, escalated correctly, and recorded durably.
- Every acceptance criterion has machine-readable evidence.
- Every reviewer decision is independently reproducible.
- Every operational mutation has environment proof, approval, and rollback evidence.
- Every secret or external path access is denied unless explicitly registered.
- Every run can be resumed from PostgreSQL and artifacts without chat memory.
- Every important edge case has an automated regression test.

## Edge-Case Regression Matrix

The harness validator must cover these classes before release acceptance:

- path normalization for relative, absolute in-root, absolute out-of-root, Windows drive, UNC, home, traversal, glob edit target, hidden secret, symlink, and junction paths
- task packet schema completeness and invalid selected-folder handling
- read/edit/execute scope separation
- disabled tool and unknown tool diagnostics
- missing environment configuration without source-code defaults
- concurrent task claims and overlapping edit locks
- stale lock recovery
- retry exhaustion and parent-owned recovery
- dashboard mirror existence, schema, and sync status
- machine-readable validation, review, approval, policy, and recovery receipts
- operational mutation gates for Docker, Kubernetes, PostgreSQL, Kafka, filesystem, browser, and external network actions
- secret exposure/exfiltration denial for credentials, keys, tokens, browser profiles, cloud credentials, and secret stores; local `.env`-style reads inside sandbox scope are allowed only for validation and must not be printed or leaked
- product/application boundary checks during harness-only objectives
- no hardcoded domain constants where configuration or reference data is required

## Multi-Layer Verification

Every accepted slice must pass the strongest available relevant layers:

- static harness lint for agents, tools, rules, commands, skills, permissions, and metadata
- schema validation for task packets, dashboard state, receipts, approvals, policy events, and recovery notes
- unit tests for path policy, policy decisions, tool diagnostics, and receipt parsing
- integration tests for backend runtime state, async outbox persistence, task claiming, dashboard refresh, and lock handling
- negative tests for forbidden secrets, external roots, disabled tools, unapproved operational mutation, and application edits during harness-only objectives
- end-to-end dry run for Product Owner -> Planner -> Architect -> Worker -> Tester -> Reviewer -> Leader Decision

## Operational Mutation Gates

Docker, Kubernetes, PostgreSQL, Kafka, filesystem, browser, and external network mutation must default to read-only unless the task packet authorizes mutation and supplies evidence.

Required evidence for operational mutation:

- local/dev environment proof
- task packet mutation scope
- approval artifact when risk is medium or high
- dry-run or preview when supported
- rollback plan
- validation receipt after mutation
- policy event with allow decision

Production, shared, cloud, or unknown deployment targets must deny by default.

## No Hardcoded Domain Decisions

Domain constants, rates, thresholds, pricing rules, regulatory values, model endpoints, credentials, ports, and environment targets must come from configuration files, PostgreSQL reference/configuration tables, approved task packets, synthetic dataset metadata, or explicit user-provided requirement artifacts.

If required configuration is missing, the agent must record a blocker. It must not invent plausible values.

## Observability And Replay

Every event must include correlation IDs for run, task, session, tool call, policy decision, artifact, and receipt. PostgreSQL stores queryable events; artifact files store human-readable and Git-reviewable evidence.

A new agent must be able to replay a run by reading PostgreSQL state plus `.agent-runtime/current` artifacts without depending on chat memory.
