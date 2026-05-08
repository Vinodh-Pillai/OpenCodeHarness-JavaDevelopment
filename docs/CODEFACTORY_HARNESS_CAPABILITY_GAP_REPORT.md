# CodeFactory OpenCode Harness Capability And Gap Report

Generated: 2026-05-07

## Executive Summary

The CodeFactory OpenCode harness is a governed agentic runtime for turning OpenCode sessions into bounded task workers. Its strongest capabilities are role separation, task-packet based scope control, tool permissioning, path safety rules, PostgreSQL-backed runtime intelligence, local artifact handoff, model-routing separation, and validation-oriented workflow gates.

The harness should use Git-tracked files as the governance and review source for rules, agents, tools, schemas, task packet templates, and durable human-readable artifacts. PostgreSQL should be used for async runtime intelligence, synthetic datasets, scenario coverage, task claims, locks, dashboard indexing, policy events, receipts, and replay metadata.

The key remaining challenge is enforcement depth. The harness must make written rules executable through runtime policy checks, machine-readable receipts, dashboard synchronization, concurrency-safe locking, edge-case regression tests, and no-hardcoding controls.

## What The Harness Is

The harness upgrades CodeFactory from isolated agents and skills into a governed runtime.

Core principles:

- PostgreSQL stores queryable operational and test intelligence.
- Files under `.agent-runtime/current` are local mirrors and handoff artifacts.
- Git-tracked files remain the governance source for rules, tools, schemas, and reviews.
- Agents must not rely on chat memory as authoritative state.
- Every autonomous implementation requires a complete task packet.
- Every mutating action must be tied to a task packet and checked against runtime scope.
- GPT-5.5 owns requirements analysis, planning, architecture, risk decisions, review, and final verification.
- Local LLM workers may perform implementation and async runtime calls, but final acceptance returns to GPT-5.5.

## Current Capability

### Governance And Role Separation

The harness defines specialized roles for product, planning, architecture, development, testing, UI testing, integration, security, release, database review, documentation, and runtime maintenance. This reduces the risk that one agent implements and approves its own work.

### Task Packet Discipline

Autonomous work is bounded by task packets containing objective, selected folder, read scope, edit scope, execute scope, acceptance criteria, validation, artifacts, review owner, risk level, consensus needs, and stop condition.

### Path Safety

The harness requires canonical project-root-relative paths. It rejects traversal, out-of-root paths, UNC paths, hidden secret paths, and ambiguous edit targets unless explicitly registered and approved.

### Tool And Permission Model

The harness uses custom tools and MCP tools for runtime state, messages, artifacts, context, writes, tests, Docker, Kubernetes, PostgreSQL, Kafka, Gradle, Spring inspection, Git/GitHub read-only operations, OpenAPI, security scans, product flows, scope audit, vision UI, and run matrices.

### Async PostgreSQL Runtime Intelligence

PostgreSQL should store runtime and test intelligence without slowing agents down. Local LLM workers and agents enqueue events through a runtime outbox. The backend persists events asynchronously and refreshes dashboard state.

PostgreSQL should store:

- synthetic datasets and generation seeds
- test scenarios and edge-case catalogs
- requirements-to-scenario coverage
- task claims and edit locks
- policy events
- validation, review, approval, and recovery receipt indexes
- dashboard state
- failure analytics
- observability events and replay metadata

### Local Artifact Mirror

`.agent-runtime/current` remains useful for local handoff, audit evidence, restart inspection, and Git-reviewable artifacts. It should mirror the important PostgreSQL state but should not be the only runtime coordination mechanism when concurrency matters.

### Model Routing

The harness separates intelligence, implementation, and verification. GPT-5.5 handles high-judgment work and final verification. Local implementation models can perform bounded work and enqueue runtime updates.

### Validation Orientation

The harness includes validation scripts and should continue evolving toward linter-style validation for rules, agents, tools, schemas, permissions, task packets, receipts, and edge-case coverage.

## What Is Missing For Efficient Edge-Case Coverage

### 1. Runtime Enforcement Must Match Written Policy

Written rules are not enough. Every mutating tool must call a central policy layer before execution.

Required:

- mandatory `run_id` and `task_id` for mutating operations
- scope checks for read, write, execute, external access, Docker, Kubernetes, database, Kafka, browser, and filesystem actions
- deny-by-default when task context is missing or ambiguous
- policy events recorded asynchronously to PostgreSQL

### 2. Dashboard Contract Must Be Fully Materialized

The dashboard needs a complete task matrix, not just prose status.

Required:

- run id, task id, parent task id, status, owner role, session id, selected folder, risk level, retry count, blocker id, validation receipts, review decisions, last event id, updated time, and sync status
- sync states: `synced`, `sync_pending`, `sync_failed`
- automatic blocker creation on sync failure

### 3. Concurrency And Locking Need Hard Guarantees

Files alone cannot safely prevent two agents from claiming or editing the same work.

Required:

- atomic PostgreSQL task claims
- edit locks by canonical path or overlapping glob
- lease expiration and heartbeat tracking
- stale lock recovery
- conflict detection before writes

### 4. Edge-Case Regression Matrix Is Incomplete

The harness needs automated negative and adversarial tests.

Required tests:

- relative, absolute in-root, absolute out-of-root, Windows drive, UNC, home, traversal, glob, hidden secret, symlink, and junction paths
- missing task packet fields
- read/edit/execute scope separation
- disabled or unknown tools
- missing configuration
- concurrent claims and overlapping locks
- stale lock recovery
- retry exhaustion
- forbidden secrets
- unapproved operational mutation
- application edits during harness-only objectives
- hardcoded domain constants where configuration is required

### 5. Failure Recovery Must Be Systematic

Failures must be classified and retried within bounds.

Required failure classes:

- `invalid_tool`
- `permission_denied`
- `path_denied`
- `missing_context`
- `validation_failed`
- `flaky_test`
- `timeout`
- `dependency_unavailable`
- `model_failure`
- `conflicting_edit`
- `stale_lock`
- `policy_conflict`
- `unknown`

Every failure needs retry count, max retries, immediate parent owner, escalation owner, recovery artifact, and sibling-continuation decision.

### 6. Verification Must Be Multi-Layered

Required verification layers:

- static harness linting
- schema validation
- unit tests for policy and path logic
- integration tests for backend runtime state and async outbox persistence
- negative tests for forbidden actions
- end-to-end dry run of Product Owner -> Planner -> Architect -> Worker -> Tester -> Reviewer -> Leader Decision

### 7. Operational Tools Need Safer Mutation Gates

Docker, Kubernetes, PostgreSQL, Kafka, browser, filesystem, and external network mutation must default to read-only unless explicitly authorized.

Required evidence:

- local/dev environment proof
- task packet mutation scope
- approval artifact for medium/high risk
- dry-run or preview when supported
- rollback plan
- validation receipt after mutation
- policy allow event

### 8. Observability And Replay Are Under-Specified

Every event should include correlation IDs for run, task, session, tool call, policy decision, artifact, and receipt. A new agent should be able to replay the run from PostgreSQL plus artifacts without chat memory.

### 9. No Hardcoding Or Assumptions

Agents must not invent domain constants, pricing rules, thresholds, rates, regulatory values, model endpoints, credentials, ports, or environment assumptions.

Example: if `LTV > 80` affects `baseRate`, the value must come from a configuration file, PostgreSQL reference/configuration table, approved task packet, synthetic dataset metadata, or explicit requirement artifact. If the source is missing, the correct behavior is to record a blocker, not hallucinate a plausible value.

### 10. Acceptance Gates Need Machine-Readable Receipts

Acceptance should not depend only on prose summaries.

Required receipts:

- validation receipt
- review decision
- approval receipt
- policy event
- recovery receipt
- operational mutation receipt
- data configuration receipt

Each receipt should include run id, task id, receipt id, status, evidence paths, commands where applicable, configuration sources, and created time.

### 11. Skill And Agent Metadata Validation Needs Completion

Every agent and skill should have complete metadata: description, mode, permissions, trigger conditions, allowed tools, denied surfaces, output artifacts, and escalation owner.

### 12. Product/Application Boundary Needs Stronger Checks

When the objective is harness improvement, application source edits must be rejected unless a task packet explicitly authorizes application implementation.

Required:

- path classification for harness, docs, runtime artifacts, generated evidence, application source, dependency, secret, and external paths
- automated rejection of out-of-bound application edits
- consensus artifact before scope expansion

## Priority Roadmap

### Priority 1: Make Policy Runtime-Enforced

Route every mutating operation through a central policy engine. Deny by default when task context or configuration is missing.

### Priority 2: Complete Runtime State And Dashboard Contracts

Use PostgreSQL for operational state and `.agent-runtime/current/dashboard/task-matrix.json` as the local mirror.

### Priority 3: Add Edge-Case Regression Suite

Automate the edge-case matrix so policy, path, lock, receipt, secret, and operational boundaries are continuously tested.

### Priority 4: Standardize Evidence Receipts

Use JSON schemas for task packets, dashboard state, evidence receipts, policy events, and recovery receipts.

### Priority 5: Harden Operational And Secret Boundaries

Deny secrets and production/shared environment mutation by default. Require explicit registration, approval, and rollback evidence.

### Priority 6: Improve Observability And Replay

Add correlation IDs, structured event logs, metrics, and replay support.

## Definition Of An Efficient Edge-Case-Ready Harness

The harness is efficient and edge-case-ready when:

- every mutating action is tied to a valid task packet
- every path and command is checked against runtime scope before execution
- every task claim is atomic and conflict-safe
- every failure is classified, retried within bounds, escalated correctly, and recorded durably
- every acceptance criterion has machine-readable evidence
- every reviewer decision is independently reproducible
- every operational mutation has environment proof, approval, and rollback evidence
- every secret or external path access is denied unless explicitly registered
- every run can be resumed from PostgreSQL and artifacts without chat memory
- every important edge case has an automated regression test

## Bottom Line

The harness already has a strong governance model and useful role, tool, path, and validation concepts. To become efficient under edge cases, it needs executable policy enforcement, async PostgreSQL runtime intelligence, complete dashboard state, transaction-safe locks, systematic failure recovery, layered verification, no-hardcoding controls, machine-readable receipts, and stronger product/application boundary checks.
