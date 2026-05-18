# CodeFactory Factory Autonomy Rules

## Purpose

This harness is allowed to run as an autonomous local application-development factory. Autonomy means agents may read, edit, execute validation commands, create artifacts, and advance the next functional slice without asking the user when the task packet is complete and the action stays inside the selected-folder and consensus policy.

## Non-Negotiable Authority Order

1. User instruction in the active session.
2. Task packet read/edit/execute scope.
3. `AGENTS.md` and `.opencode/rules/*.md`.
4. Agent role file.
5. Skill instructions.

When two rules conflict, choose the more restrictive rule and record the conflict as a blocker.

## Autonomous Loop

1. Intake a local requirement document or user request.
2. Produce a product brief with goals, non-goals, acceptance criteria, assumptions, and risks.
3. Slice the requirement into independently demonstrable vertical functional slices.
4. Create a dependency-aware DAG with Product Owner, Planner, Architect, Worker, Tester, Reviewer, and Leader Decision gates.
5. Assign each node one scoped agent, explicit read paths, explicit edit paths, allowed commands, expected artifacts, and stop condition.
6. Implement one slice at a time, keeping source changes smaller than the slice requires.
7. Validate locally with tests, lint, build, typecheck, smoke checks, or Docker-local checks available in the repository.
8. Review against acceptance criteria, path scope, security, integration impact, and validation evidence.
9. Create bounded fix nodes for rejected work.
10. Continue until every requirement slice is accepted or an explicit blocker prevents completion.

## Allowed Without User Approval In Sandbox Mode

- Read files needed for the task, with secret handling governed by active user instruction and selected-folder policy.
- Edit files inside `edit_allowed` scope after path normalization.
- Write planning, handoff, runtime, review, evidence, and documentation artifacts inside scope, even for non-developer roles.
- Write application source paths only from the `developer` role unless an explicit approval artifact authorizes a non-developer exception.
- Run local discovery commands, package-manager scripts, tests, lint, typecheck, build, format, static checks, and Docker-local validation when allowed by the task packet.
- Create `.agent-runtime/current/**`, `.agent-dag/current/**`, docs, reports, logs, test artifacts, and review artifacts.
- Use web or GitHub tools only when the active permission profile enables them and the task requires external documentation or repository research.

## Runtime-Enforced Policy

Written rules are not enough. Every mutating action must be tied to a valid task packet and checked by runtime policy before execution. The policy decision must use task-packet fields, not agent memory or assumed intent.

Required inputs for mutating operations:

- `run_id`
- `task_id`
- `agent_role`
- `selected_folder`
- canonical target path or command target
- operation type
- read, edit, or execute scope being applied
- risk level
- approval artifact when required

Policy decisions must be one of `allow`, `deny`, or `requires_approval`. Missing task context, ambiguous scope, disabled tools, secret exposure/exfiltration risk, external roots, production/shared deployment targets, and unregistered operational mutation must deny by default. Reading local `.env`-style files inside sandbox scope is allowed only when required for autonomous validation and must not be printed or leaked.

Policy events are queued asynchronously through the runtime outbox so agent progress is not blocked on PostgreSQL latency. Local implementation workers may enqueue the events, but GPT-5.5 remains responsible for final verification and acceptance.

## Async PostgreSQL Runtime Contract

PostgreSQL is used for queryable runtime intelligence, synthetic data, test scenarios, claims, locks, receipts, policy events, and dashboard indexing. File artifacts remain the Git-reviewable governance record and local handoff mirror.

Agents and local LLM workers should not write directly to PostgreSQL. They must call the CodeFactory backend or runtime tools, which enqueue outbox events with `write_mode: async`. The backend persists events to PostgreSQL and updates materialized dashboard state.

Async writes must be durable before the tool reports success. If PostgreSQL is temporarily unavailable, the backend must persist the event to the local outbox artifact and mark the dashboard state as `sync_pending` rather than blocking normal local validation.

## No Hardcoded Domain Decisions

Agents must not invent domain constants, business rules, pricing rules, thresholds, rates, regulatory values, model endpoints, credentials, ports, or environment assumptions.

Examples of forbidden behavior:

- Do not assume `LTV > 80` implies a specific base rate.
- Do not hardcode pricing tiers, fees, limits, tax rules, or eligibility thresholds in generated code or tests unless the task packet cites an approved configuration source.
- Do not use default API URLs, tokens, database URLs, model routes, deployment targets, or tool endpoints in source code.

Required sources for domain decisions:

- configuration files committed to the repository
- PostgreSQL reference/configuration tables
- approved task packet data
- generated synthetic datasets with recorded seed and generator version
- explicit user-provided requirement artifacts

If required configuration is missing, stop and record a blocker. Do not fill gaps with plausible values.

## Always Denied Or Requires Explicit User Approval

- Reading `.env`, `.env.*`, credentials, keys, tokens, browser profiles, cloud credentials, or secret stores. `.env.example` is allowed.
- Deleting broad paths, running `rm -rf`, `git reset --hard`, force pushing, pruning Docker globally, credential login, or changing global configuration.
- Writing outside the selected folder unless the task packet and consensus artifact record why it is required.
- Modifying production, shared Kubernetes, cloud, or remote deployment targets.
- Letting the same agent implement, test, approve, and release the same slice without independent review.
- Expanding task scope because a related improvement looks useful.

## Top Repository Capability Synthesis

The harness adopts a catalog of proven application-development factory capabilities synthesized from common patterns in mature autonomous coding, DevOps, testing, platform, and application-template repositories. It does not vendor or blindly copy external repositories.

Required capability families:

- Requirement ingestion and acceptance criteria extraction.
- Vertical slice planning with dependency-aware DAGs.
- Product, architecture, implementation, test, security, integration, release, and runtime roles.
- Bounded tool execution with clear read/edit/execute scope.
- Local-first reproducible validation.
- API contract and schema-first integration.
- Test pyramid support: unit, integration, component, e2e, smoke, accessibility, performance, and security checks.
- Artifact-first auditability and resumability.
- Path normalization and sandbox escape prevention.
- Reviewer gates and retry loops.
- Release readiness, rollback notes, and deployment separation.
