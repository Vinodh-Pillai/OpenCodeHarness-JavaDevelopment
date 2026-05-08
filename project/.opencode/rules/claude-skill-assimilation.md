# Claude Skill Assimilation Rules

## Purpose

These rules encode the essential development and design patterns extracted from the 100 GitHub repositories recorded in `docs/CLAUDE_SKILLS_100_REPO_AUDIT.md`.

## Skill Quality Contract

Every harness skill must define:

- purpose
- when to use
- can do
- cannot do
- required inputs
- allowed tools
- required outputs
- validation or review method
- stop conditions
- artifact paths

Skills without clear trigger conditions or output contracts are not production-ready.

## Agent Quality Contract

Every agent must define:

- one primary responsibility
- allowed read scope
- allowed edit scope
- allowed execute scope
- escalation path
- stop conditions
- evidence it must produce

Generated or imported agents must pass the role matrix in `docs/AGENT_ROLE_MATRIX.md` before use.

## Command Quality Contract

Every command must be:

- named by outcome
- mapped to one default agent
- tied to one or more skills
- bounded by permissions
- deterministic enough to resume from artifacts
- explicit about whether it may edit, execute, or only plan

## Assimilation Policy

When learning from external repositories:

1. Extract principles, workflows, schemas, and safety patterns.
2. Do not copy source code, private content, secrets, or license-sensitive material.
3. Record the repository, signal reviewed, extracted value, and local file updated.
4. Prefer patterns that improve reliability, safety, observability, and implementation quality.
5. Reject patterns that require bypassing permissions, hidden state, unsafe autonomous deployment, or unreviewed external side effects.
6. Run the harness validator after adding or changing skills, agents, commands, permissions, or tools.
7. Treat linter/security-scan repositories as a requirement for executable checks, not only prose policy.

## Airtight Implementation Gates

Before any implementation task starts, the harness must have:

- product brief or requirement slice
- architecture boundary
- canonical path scope
- allowed command scope
- validation plan
- review owner
- rollback or recovery note when stateful changes are involved

Before any task is accepted, the harness must have:

- files changed list
- validation evidence
- reviewer verdict
- unresolved risk list
- artifact references
- next task or completion decision

## Design And UI Gates

Design-related work must be spec-first. The design spec must state:

- visual language
- layout constraints
- responsive behavior
- accessibility requirements
- interaction states
- evidence needed for review

Do not generate generic UI without a design spec or existing design-system context.

## Security And Dual-Use Gates

Security, reverse engineering, scraping, browser automation, external publishing, model delegation, and deployment skills require explicit authorization in the task packet. Deny by default when authorization, target scope, or legal/ethical purpose is unclear.

## Continuous Improvement Gates

Mistake logs and retrospectives may improve future tasks, but they never override current user instructions, task scope, permissions, or safety rules.

## Stuck Process Recovery

After two failed calls with the same tool, invalid tool name, path error, or permission mismatch:

- stop retrying that exact call
- diagnose the failed tool name or path
- record the failure, attempted arguments, and likely cause in the task artifact
- return to planner with a different allowed strategy
- prefer read-only inspection or validator output before another mutating operation
