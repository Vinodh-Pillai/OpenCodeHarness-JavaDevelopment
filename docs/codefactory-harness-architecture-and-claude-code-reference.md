# CodeFactory Harness Architecture And Claude Code Reference Analysis

Generated: 2026-05-07

## Executive Summary

This repository is a governed OpenCode configuration and runtime harness. It is not just a collection of agents. It turns OpenCode sessions into scoped, auditable, replaceable task workers controlled by task packets, role boundaries, runtime state, and validation gates.

The linked `tanbiralam/claude-code` repository should not be copied or assimilated because it describes itself as leaked Anthropic source. It can still be used as a high-level architecture reference. The safe value is not code. The safe value is learning from the public description of mature agentic CLI patterns: command UX, tool registries, permission hooks, skills, plugins, task management, context compression, IDE bridges, feature flags, and runtime observability.

The strongest opportunity for this harness is to combine CodeFactory governance with a clearer user-facing command and dashboard experience. The user should start Visioner, intervene through Interactive Agent, and inspect functional slices through the runtime dashboard. All other roles should remain delegated workers behind task packets.

## What This Local Repository Contains

The local repository is organized around three layers.

### Global OpenCode Layer

Path: `global/.config/opencode`

This layer contains shared defaults:

- global `AGENTS.md`
- global agent role files
- global rules
- shared skills
- shared tools
- hooks
- OpenCode package metadata
- common CodeFactory safety and runtime conventions

Use this layer for behavior that should apply across many projects.

### Project OpenCode Layer

Path: `project/.opencode`

This layer contains project-owned overrides and project-specific governance:

- `project/.opencode/agents/*`
- `project/.opencode/rules/*`
- `project/.opencode/tools/*`
- `project/.opencode/schemas/*`
- `project/.opencode/config/chain-of-command.json`
- `project/.opencode/plugins/codefactory-safety-net.js`
- `project/.opencode/hooks/hooks.json`

Use this layer only for project-specific behavior. Do not copy the whole global config into every project unless the project must own those exact rules.

### Runtime Mirror Layer

Path: `project/.agent-runtime/current`

This layer is the local visible mirror of runtime state:

- `vision.md`
- `pi.json`
- `pir.json`
- `dag.json`
- `run.json`
- `status.json`
- `decisions.md`
- `dashboard/task-matrix.json`
- `tasks/`
- `claims/`
- `reviews/`
- `results/`
- `artifacts/`
- `inbox/`
- `outbox/`

PostgreSQL is the operational source of truth. Files under `.agent-runtime/current` are the local mirror and audit surface.

## How The Harness Helps

The harness helps by replacing informal agent work with governed delivery.

Instead of one assistant reading a request and editing freely, the harness enforces this model:

- requirements become product artifacts
- product artifacts become functional slices
- slices become DAG nodes
- DAG nodes become task packets
- task packets define read, edit, execute, validation, artifact, review, risk, and stop boundaries
- implementation is isolated to scoped agents
- testing and review are independent
- completion requires evidence
- runtime state is recorded outside chat memory

This turns agent work into a controlled factory process.

## User Control Model

The user should normally operate through two roles.

### Visioner

Visioner starts or resumes a project. It is the only long-running coordinator.

Visioner should:

- read the requirement document
- create or update the vision
- coordinate product clarification
- request functional slicing
- create or supervise DAG planning
- ensure each task has a complete task packet
- spawn child roles as subsessions
- avoid becoming the implementation context
- keep durable artifacts updated
- close only when evidence and approvals exist

Start Visioner with a prompt like:

```text
Use the visioner agent to start a new CodeFactory run from this requirement document:

<path-to-requirement-document>

Create the vision, PRD, story map, functional slices, DAG, task packets, dashboard state, and handoff artifacts. Use PostgreSQL as the source of truth and mirror artifacts under .agent-runtime/current.
```

### Interactive Agent

Interactive Agent is the user's mid-run control channel.

Use it for:

- changing requirements
- changing priority
- pausing work
- cancelling a slice
- clarifying expected behavior
- applying a policy intervention
- asking what is active
- asking what is blocked
- refreshing or explaining dashboard state

Use a prompt like:

```text
Use the interactive-agent to apply this mid-run change:

<change request>

Identify affected tasks, update runtime state, notify affected parent agents, and do not stop unrelated work.
```

## Functional Slice Visibility

The user-visible file for active work is:

```text
project/.agent-runtime/current/dashboard/task-matrix.json
```

That file should show task rows with fields such as:

- task id
- parent task id
- status
- owner role
- session id
- selected folder
- risk level
- retry count
- validation receipts
- review decisions
- current loop step
- allowed next roles
- immediate parent role
- retry owner
- review owner
- approval owner
- escalation owner
- sync status

Current status values include:

- `planned`
- `ready`
- `claimed`
- `running`
- `handoff`
- `blocked`
- `failed`
- `retrying`
- `review`
- `done`
- `cancelled`

If `tasks` is empty, the local mirror does not currently show active slices. Ask Interactive Agent to refresh or summarize runtime state from PostgreSQL.

Recommended prompt:

```text
Use the interactive-agent to show active functional slices and task claims. Read PostgreSQL runtime state and project/.agent-runtime/current/dashboard/task-matrix.json. If the local mirror is stale or empty, refresh it or explain why it cannot be refreshed.
```

## Delivery Flow

The intended delivery flow is:

1. User gives Visioner a requirement document.
2. Visioner creates or updates the vision.
3. Product roles clarify goals and acceptance criteria.
4. Principal Planner creates functional slices and a dependency DAG.
5. Architect validates boundaries, contracts, and technical direction.
6. Developer implements only a bounded task packet.
7. Tester validates behavior against acceptance criteria.
8. UI Tester validates UI behavior when relevant.
9. Integration Agent validates contracts when relevant.
10. Security Reviewer reviews sensitive surfaces when relevant.
11. Code Reviewer or Architect reviews implementation quality.
12. Product Owner approves expected behavior.
13. Visioner closes the slice and updates state.

The important rule is separation of duties. Developer does not approve its own implementation. Tester does not close product acceptance. Runtime Maintainer routes state but does not make product, architecture, security, or release decisions.

## Safety Architecture

The harness contains several safety mechanisms.

### Task Packet Schema

Path: `project/.opencode/schemas/task-packet.schema.json`

Every autonomous implementation must define:

- run id
- task id
- objective
- selected folder
- read scope
- edit scope
- execute scope
- acceptance criteria
- validation
- artifacts
- review owner
- risk level
- consensus needs
- stop condition

This prevents vague autonomous work.

### Policy Tool

Path: `project/.opencode/tools/cf_policy.ts`

The policy tool classifies targets and denies unsafe operations by default. It blocks secret paths, external paths, out-of-scope reads and writes, application edits during harness-only objectives, and medium or high risk operational mutations without approval.

### Orchestrator Tool

Path: `project/.opencode/tools/cf_orchestrator.ts`

The orchestrator validates role handoffs, status transitions, retries, review, and closure. It prevents forbidden transitions such as developer self-approval and runtime-maintainer product decisions.

### Safety Net Plugin

Path: `project/.opencode/plugins/codefactory-safety-net.js`

The safety net blocks dangerous commands such as:

- force push
- hard reset
- production Kubernetes apply
- Kubernetes delete
- Docker login
- destructive cleanup
- absolute drive directory changes

### Tool Guard

Path: `project/.opencode/tools/cf_tool_guard.ts`

The tool guard diagnoses invalid tool names and gives recovery guidance instead of allowing repeated failing calls.

## What The Claude Code Reference Suggests

The linked repository describes a mature agentic coding CLI with these architecture concepts:

- slash command system
- typed tool registry
- permission checks before tool execution
- sub-agent spawning
- skill execution
- plugin system
- MCP integration
- LSP integration
- task creation and update tools
- context compression
- memory directory
- IDE bridge
- terminal UI
- feature flags
- remote sessions

These concepts are useful as architectural references, not as source code.

## Safe Lessons To Adopt

The following patterns can help this harness without copying external code.

### User-Facing Commands

Add command aliases or documented commands for common workflows:

- `/cf-vision` to start or resume Visioner
- `/cf-status` to summarize slices and task claims
- `/cf-slices` to show functional slices
- `/cf-intervene` to route a change through Interactive Agent
- `/cf-sync-dashboard` to refresh the local task matrix mirror
- `/cf-explain-task` to explain one task id or slice id

These commands should route to governed agents. They should not bypass task packets.

### Tool Registry Documentation

Add a generated tool catalog that lists each `cf_*` tool, its purpose, mutating behavior, required context, and allowed roles.

### Permission Hook Mental Model

Keep broad OpenCode permissions possible, but enforce real boundaries through task packets, policy checks, scope validation, and runtime receipts.

### Context Compression

Add a documented rule for compressing old runtime context into durable summaries without losing task ids, decisions, evidence, or blockers.

### Better Task UX

Make the task matrix easier for users to inspect by adding a human-readable dashboard summary generated from PostgreSQL and `task-matrix.json`.

### Feature Flags

Use feature flags for experimental harness capabilities such as automatic dashboard refresh, stricter lock checks, additional review gates, or local model delegation.

### IDE Bridge Pattern

The harness can eventually expose the same runtime state to OpenCode chat, VS Code, a web dashboard, and terminal commands.

## What Not To Adopt

Do not adopt these patterns from the external repository:

- leaked source code
- copied implementations
- license-unclear files
- internal vendor code
- unsafe bypass permission modes
- hidden state that cannot be audited
- production mutation without release gates
- unreviewed remote triggers
- autonomous secret access

The correct policy is capability learning, not source assimilation.

## Configuration Guidance

Do not copy all global OpenCode config into every project.

Use global config for shared defaults. Use project config for project-owned behavior.

Copy or override only when the project needs to carry that behavior with the repository.

Good project-local config examples:

- project `AGENTS.md`
- project-specific rules
- project-specific agent overrides
- project-specific tool wrappers
- project-specific validation commands
- project-specific task packet schemas
- project-specific dashboard schemas
- project-specific safety hooks

Bad project-local config examples:

- duplicated global files with no changes
- stale copies of global agents
- copied external repo source
- project rules that weaken global safety
- hidden local permissions that bypass task packet scope

## Recommended Enhancements For This Folder

### 1. Add User Command Documentation

Create a command catalog that tells users exactly how to start Visioner and Interactive Agent.

Suggested commands:

- `cf-vision-start`
- `cf-status`
- `cf-slices`
- `cf-intervene`
- `cf-task-explain`
- `cf-dashboard-sync`

### 2. Improve Dashboard Visibility

Generate a human-readable status file from `task-matrix.json`, for example:

```text
project/.agent-runtime/current/dashboard/status.md
```

This should show active, blocked, review, and done slices.

### 3. Add A Runtime Control Room README

Create:

```text
project/.agent-runtime/current/README.md
```

It should explain every runtime file and folder in user language.

### 4. Add A Tool Catalog

Create:

```text
docs/codefactory-tool-catalog.md
```

It should list each custom tool and whether it is read-only, mutating, policy-sensitive, or evidence-producing.

### 5. Add A Slice Lifecycle Diagram

Document the lifecycle from requirement to closed slice. This should be visible in docs and the dashboard.

### 6. Add Command-Level Guardrails

Each command should declare:

- default agent
- allowed tools
- whether it may edit
- whether it may execute commands
- required artifacts
- stop conditions

## Modern Operating Model

The target model is a control-room style system:

- User owns intent and decisions.
- Visioner owns run coordination.
- Interactive Agent owns mid-run changes.
- Product roles own behavior and acceptance.
- Planning roles own slicing and DAGs.
- Architecture roles own boundaries and contracts.
- Developer owns bounded implementation.
- Tester owns reproducible validation.
- Reviewers own independent review.
- Runtime tools own durable state.
- PostgreSQL owns operational truth.
- `.agent-runtime/current` owns local visibility.

## Practical Prompts

### Start A Project

```text
Use the visioner agent to start a new CodeFactory run from this requirement document:

<path>

Create the vision, PRD, story map, functional slices, DAG, task packets, dashboard state, and handoff artifacts. Use PostgreSQL as the source of truth and mirror artifacts under .agent-runtime/current. Ask only for blocking decisions.
```

### Show Active Work

```text
Use the interactive-agent to show which functional slice is currently taken and how it is getting done. Include task id, owner, status, selected folder, acceptance criteria, evidence, blockers, and next action.
```

### Change Direction

```text
Use the interactive-agent to apply this change:

<change>

Identify affected slices, update runtime state, notify affected agents, and do not stop unrelated work.
```

### Explain One Slice

```text
Use the interactive-agent to explain this slice:

<slice id or task id>

Show the source requirement, owner, status, files changed, tests run, evidence, blockers, and remaining work.
```

## Conclusion

This harness helps by converting AI coding from a chat-driven activity into a governed delivery runtime. The linked Claude Code reference reinforces the value of strong command UX, tool registries, permission hooks, skills, plugins, memory, task management, and IDE integration. The local CodeFactory harness adds stronger delivery governance: task packets, role boundaries, PostgreSQL runtime truth, local mirrors, policy checks, handoffs, evidence, and independent review.

The next best improvement is not copying external code. It is making this harness easier for users to operate by adding clear Visioner and Interactive Agent commands, a human-readable dashboard, a command catalog, and better runtime documentation.
