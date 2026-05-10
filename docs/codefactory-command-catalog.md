# CodeFactory Command Catalog

Generated: 2026-05-07

## Purpose

This catalog documents the user-facing CodeFactory commands configured in `project/opencode.json`, `project/opencode.jsonc`, `global/.config/opencode/opencode.json`, and `global/.config/opencode/opencode.jsonc`.

Commands are convenience entry points. They do not replace task packets, runtime policy, role boundaries, validation, review, or PostgreSQL runtime truth.

## Primary User Commands

### `cf-vision`

- Default agent: `visioner`
- Purpose: start or resume a CodeFactory run from a requirement document or request.
- Mutates runtime state: yes, through governed runtime artifacts and tools.
- May implement application code: no, unless a complete task packet explicitly assigns application implementation.
- Required output: vision, PRD or product brief, story map, functional slices, DAG, task packets, dashboard state, and handoff artifacts.
- Stop condition: blocking requirement decision, missing source document, unclear scope, unauthorized application implementation, or unsafe external assimilation.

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
- Purpose: push local file-backed outbox events to the backend/PostgreSQL path when configuration becomes available.
- Mutates runtime state: yes, by posting pending outbox JSON events and archiving successful pushes.
- Required configuration: `project/.agent-runtime/current/runtime-config.json` with `backend.enabled: true`, plus `CODEFACTORY_API_URL` and `CODEFACTORY_API_TOKEN`.
- If configuration is missing or disabled: report pending count and stop without backend/PostgreSQL calls.
- Required output: pushed count, archived count, failed count, pending count, archive paths, and receipt ids.
- Archive path: `project/.agent-runtime/current/archive/pushed-events/`.
- Stop condition: backend config missing, backend rejects an event, or local outbox cannot be read.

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

- Default agent: `architect`
- Purpose: review a completed task.
- Required guard: review must use result artifacts and allowed validation, then record approval or rejection.

### `cf-factory`

- Default agent: `principal-planner`
- Purpose: run the autonomous harness factory loop for requirements or harness improvements.
- Required guard: do not implement application features unless the task packet explicitly assigns application implementation.

### `cf-slice`

- Default agent: `product-owner`
- Purpose: convert a requirement document into vertical functional slices.
- Required guard: produce slices and gates only; do not implement code.

### `cf-assimilate-skills`

- Default agent: `principal-planner`
- Purpose: assimilate external repository learnings into harness skills, tools, agents, rules, instructions, permissions, and docs.
- Required guard: extract principles only; do not copy external source code.

### `cf-design-review`

- Default agent: `architect`
- Purpose: review design readiness before UI implementation.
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

Push file-backed outbox events later:

```text
/cf-runtime-push
```

## Safety Notes

- Commands route work to roles; they do not bypass role boundaries.
- PostgreSQL is used when backend configuration is present.
- If PostgreSQL is not configured, `.agent-runtime/current` is the file-backed runtime source.
- File-backed events should preserve enough data to push to PostgreSQL later.
- Task packets remain mandatory for autonomous implementation.
- Evidence remains mandatory before review or closure.
- External repositories may inform patterns but must not be copied into the harness.
