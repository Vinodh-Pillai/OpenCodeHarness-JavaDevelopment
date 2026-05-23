# Claude-Derived Engineering Rules

These rules directly apply the useful patterns learned from the top 100 Claude skills, agents, commands, and workflow repositories sorted by stars and forks.

## Directly Adopted Patterns

- Persistent markdown planning and resumable task state.
- Context-first work before edits.
- Requirement-first and spec-first slicing.
- Role-scoped agents with bounded read/edit/execute permissions.
- Independent test, review, security, integration, and release gates.
- Local deterministic validation before broader integration.
- File-cited audit findings and artifact evidence.
- Agent observability through status, results, reviews, and telemetry files.
- Parallelism only when edit scopes do not overlap or DAG dependencies/locks exist.
- Native OpenCode subagent delegation for interactive `plan` and `build` sessions: split independent research, planning, review, log, and codebase exploration branches into bounded subagents and merge concise results.
- Mistake-ledger and retrospective loops that never override current task scope.
- Skill metadata with trigger, can/cannot-do, tools, outputs, validation, and stop conditions.
- Command contracts that are outcome-oriented, mapped to one default agent, and bounded by permissions.

## Non-Adopted Patterns

- Blind source-code copying from external repositories.
- Unsafe YOLO permissions.
- Using native OpenCode subagents as a substitute for PostgreSQL-backed Vision-loop handoffs, orchestration receipts, or durable scheduler state.
- Production/shared deployment mutation without explicit release gates.
- Secret access, credential login, destructive cleanup, force push, or unreviewed external publishing.
- Dual-use security, scraping, reverse-engineering, or browser automation without explicit authorization.

## Required Task Packet Fields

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
- `review_owner`
- `risk_level`
- `rollback_or_recovery`
- `stop_condition`

## Top-100 Application Rule

The applied repository-by-repository learning log lives at `docs/CLAUDE_TOP_100_REPO_IMPLEMENTATION_LOG.md`. Future harness changes must preserve these direct learnings unless a user explicitly requests a different policy.

Before changing implementation workflow, permissions, tools, plugins, or agents, check whether the change conflicts with:

- persistent planning
- context-first execution
- bounded task packets
- canonical path safety
- command validation
- independent validation/review
- security and dual-use gates
- design-spec-first UI work
- artifact evidence
- dashboard-reconstructable state
