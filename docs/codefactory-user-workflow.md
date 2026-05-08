# CodeFactory User Workflow Guide

Generated: 2026-05-07

## Purpose

This guide explains how a user should start and control a CodeFactory OpenCode project.

The intended user workflow is simple:

- The user starts Visioner to begin or resume a project.
- The user gives Visioner a requirement document or a requirement statement.
- Visioner coordinates planning, slicing, delegation, validation, and closure.
- The user starts Interactive Agent only when they need to change direction, clarify behavior, pause work, enforce a decision, or correct the run.
- The user does not manually start Developer, Tester, Architect, Product Owner, or Release Agent for normal product delivery.

## Should Project Config Copy Global Config?

Do not copy every global OpenCode configuration file into every project by default.

Use this rule:

- Keep shared defaults in the global OpenCode configuration.
- Put only project-specific rules, agents, hooks, skills, scopes, and conventions inside the project.
- Copy global config into the project only when the project must carry that behavior with the repository.

Global configuration is best for stable defaults that apply to many projects, such as common agent roles, safety rules, general skills, and personal or team defaults.

Project configuration is best for project-owned behavior, such as:

- project-specific `AGENTS.md` rules
- project-specific `.opencode/agents/*` overrides
- project-specific `.opencode/rules/*`
- required validation commands
- task packet conventions
- allowed folders and selected folder rules
- repo-specific skills
- repo-specific hooks
- product or harness-specific governance rules

Avoid duplicating identical global files into the project because duplicated config becomes harder to maintain. If a global rule changes, a copied project version can silently drift and agents may follow the wrong rule.

Copy or override only when there is a clear project reason.

## Recommended Project Layout

A typical project should have a small local governance layer:

```text
project/
  AGENTS.md
  .opencode/
    agents/
    rules/
    skills/
    hooks/
    config/
  .agent-runtime/
    current/
      vision.md
      pi.json
      pir.json
      dag.json
      run.json
      status.json
      decisions.md
      dashboard/
        task-matrix.json
```

The important distinction is:

- `.opencode` contains project instructions and behavior.
- `.agent-runtime/current` contains the active run mirror, handoffs, decisions, dashboard state, and evidence.
- PostgreSQL is the operational source of truth when the runtime backend is enabled.

## How To Start Visioner With A Requirement Document

Start Visioner with the requirement document as the primary input. The requirement document can be a Markdown file, PDF, issue text, product brief, or pasted request.

Use a prompt like this:

```text
Visioner, start a new CodeFactory run for this project.

Requirement document:
<path-to-requirement-document>

Create or update the vision, product requirements, story map, functional slices, DAG, task packets, dashboard state, and handoff artifacts.

Use PostgreSQL as the operational source of truth and mirror durable artifacts under .agent-runtime/current.

Do not implement application code unless a complete task packet explicitly assigns implementation scope.
```

If the requirement is still informal, use this prompt:

```text
Visioner, start a new project from this requirement statement:

<paste requirement here>

First turn it into a clear requirement document. Ask me only for missing decisions that block planning. Then create the story map, functional slices, execution DAG, task packets, and dashboard state.
```

If the project is already running, use:

```text
Visioner, resume the current run from PostgreSQL and .agent-runtime/current.

Use the latest requirement document and continue from the active task matrix. Do not rely on chat memory as the source of truth.
```

## What Visioner Does

Visioner is the long-running coordinator.

Visioner is responsible for:

- reading the requirement document
- creating or updating `vision.md`
- requesting requirement enrichment from Product Strategist or Product Owner when needed
- asking Principal Planner to create PI, PIR, stories, and functional slices
- ensuring each implementation task has a complete task packet
- ensuring task packets define read scope, edit scope, execute scope, acceptance criteria, validation, artifacts, review owner, risk, and stop condition
- coordinating downstream agents as subsessions
- keeping durable artifacts in `.agent-runtime/current`
- keeping dashboard status visible
- routing implementation to the correct bounded worker
- ensuring independent testing and review happen before acceptance
- requesting final approval before closure

Visioner should not behave like a free-form coding assistant. It should coordinate governed delivery.

## What Interactive Agent Is For

Interactive Agent is the user's control channel during an active run.

Use Interactive Agent when you need to change anything after the run starts.

Examples:

- change priority
- add a new requirement
- remove a requirement
- clarify expected behavior
- pause a slice
- cancel a slice
- approve a tradeoff
- reject a direction
- enforce a policy decision
- tell agents to stop touching a folder
- ask why a slice is blocked
- request a status summary

Use a prompt like this:

```text
Interactive Agent, apply this mid-run change:

<change request>

Affected tasks or slices:
<task ids, slice ids, or unknown>

Record the intervention, update runtime state, update the task matrix, and notify affected agents without stopping unrelated work.
```

If you do not know the task id, say so. Interactive Agent should locate the affected slice from runtime state and the dashboard.

## Where To See Which Functional Slice Is Taken

The runtime source of truth is PostgreSQL.

The local user-visible mirror is:

```text
project/.agent-runtime/current/dashboard/task-matrix.json
```

That file should show the active task rows. Each task row should identify:

- task id
- parent task id
- agent role
- status
- selected folder
- read scope
- edit scope
- required action
- acceptance criteria
- evidence
- retry count
- immediate parent agent
- previous status
- review or approval status when available

Common statuses:

- `planned`: slice or task exists but is not ready to run
- `ready`: task is ready to be claimed
- `claimed`: an agent session has claimed it
- `running`: work is in progress
- `handoff`: work has been handed to another role
- `blocked`: work cannot continue without a decision or dependency
- `failed`: task failed
- `retrying`: parent approved a retry
- `review`: implementation is waiting for review or validation
- `done`: task is complete
- `cancelled`: task was intentionally stopped

If `task-matrix.json` has an empty `tasks` array, no local mirrored task rows are currently visible. In that case, ask Visioner or Interactive Agent for a runtime status sync.

Use this prompt:

```text
Interactive Agent, show me the current functional slices and active task claims.

Read PostgreSQL runtime state and .agent-runtime/current/dashboard/task-matrix.json. If the local dashboard mirror is stale or empty, refresh it or report why it cannot be refreshed.
```

## How To Understand How A Slice Is Getting Done

A functional slice should be traceable through these artifacts:

- requirement or story that created the slice
- task packet for the slice
- task matrix row
- handoff records
- implementation evidence
- validation evidence
- review verdict
- approval or closure record

The task packet explains what the agent is allowed to do. It should include:

- objective
- selected folder
- read scope
- edit scope
- execute scope
- acceptance criteria
- validation commands
- required artifacts
- review owner
- risk level
- consensus needs
- stop condition

The task matrix shows who has the task and what state it is in.

Evidence shows what was changed and how it was validated.

Review verdicts show whether the task was approved or rejected.

## The Normal Delivery Flow

The normal flow is:

1. User starts Visioner with a requirement document.
2. Visioner writes or updates the project vision.
3. Product roles clarify goals and acceptance expectations.
4. Principal Planner creates functional slices and a dependency DAG.
5. Architect reviews boundaries and contracts.
6. Visioner or the planner creates complete task packets.
7. Developer performs only the bounded implementation assigned in the task packet.
8. Tester validates functional behavior.
9. UI Tester validates UI behavior when relevant.
10. Integration Agent validates contracts when relevant.
11. Security Reviewer checks sensitive surfaces when relevant.
12. Architect or Principal Engineer reviews higher-risk technical changes.
13. Product Owner approves expected behavior.
14. Visioner closes the slice and updates the run state.

As the user, you normally interact only at steps 1 and 14, or through Interactive Agent when you need to change something mid-run.

## What Good Slice Evidence Looks Like

A completed functional slice should have evidence such as:

- files changed
- tests run
- validation command output or receipt
- screenshots or traces for UI work
- API contract validation for integration work
- security scan or review for sensitive work
- review verdict
- product approval when behavior changed

A slice should not be considered done just because code was written. It should be considered done only when acceptance criteria and validation evidence match.

## How To Ask For Status

Use this prompt:

```text
Interactive Agent, give me a user-level status report.

Show active functional slices, claimed tasks, blocked tasks, completed tasks, current owners, evidence collected, and decisions needed from me.
```

For a specific slice:

```text
Interactive Agent, explain this slice:

<slice id or task id>

Tell me the requirement it came from, who owns it, what has been done, what evidence exists, what remains, and whether it is blocked.
```

## How To Change Requirements Mid-Run

Use Interactive Agent, not Developer.

Prompt:

```text
Interactive Agent, change the requirement as follows:

<new requirement or correction>

Update affected functional slices, task packets, dashboard rows, and handoff records. Tell me which active work is impacted and which work can continue safely.
```

Interactive Agent should record the intervention and route updates to the right roles.

## When To Stop And Ask The User

Agents should stop and ask the user when:

- scope is unclear
- the requirement is missing a blocking decision
- a requested edit is outside the task packet scope
- secret or `.env` access is required
- deployment target is not local or dev
- Kubernetes changes would affect shared or production environments
- application implementation is requested while the active goal is harness enhancement only
- external repository assimilation could weaken safety, licensing clarity, or review gates

## Practical User Rules

Use these rules during normal work:

- Start with Visioner.
- Change direction with Interactive Agent.
- Do not manually assign Developer unless you are debugging the harness itself.
- Keep project config minimal and project-specific.
- Look at `project/.agent-runtime/current/dashboard/task-matrix.json` for the local task matrix mirror.
- Ask Interactive Agent to refresh or summarize runtime status if the dashboard looks empty or stale.
- Treat PostgreSQL as the source of truth when there is a mismatch between files and runtime.
- Require evidence before accepting a slice as complete.

## Quick Start Prompt

Use this when beginning a new project:

```text
Visioner, start a new CodeFactory project from this requirement document:

<path or pasted requirement>

Create the vision, PRD, story map, functional slices, DAG, task packets, and dashboard state. Use PostgreSQL as the operational source of truth and mirror durable artifacts under .agent-runtime/current. Ask me only for blocking decisions. Do not implement application code until each implementation task has a complete task packet.
```

## Quick Status Prompt

Use this after work has started:

```text
Interactive Agent, show me which functional slice is currently taken and how it is getting done.

Include task id, owner agent, status, selected folder, acceptance criteria, files changed, tests run, evidence, blockers, and next action.
```

## Quick Change Prompt

Use this to alter a running project:

```text
Interactive Agent, apply this change to the active run:

<change>

Record the intervention, identify affected slices, update task packets and dashboard state, notify affected agents, and do not stop unrelated work.
```
