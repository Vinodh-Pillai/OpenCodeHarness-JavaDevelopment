# CodeFactory Chain Of Command

## Purpose

The harness must not rely on informal agent cooperation. Role hierarchy, handoffs, reviews, retries, escalations, and closure must be validated by an executable orchestration state machine.

## Role Hierarchy

- `visioner` starts each run and remains the only long-running coordinator.
- `product-owner` owns requirements clarification and product acceptance.
- `planner` and `principal-planner` own slicing, DAG creation, dependency ordering, and task packet completeness.
- `architect` owns architecture acceptance before implementation and technical escalation before Principal Engineer.
- `developer` and implementation agents own bounded implementation only.
- `tester`, `ui-tester`, `e2e-runner`, and `test-lead` own validation evidence.
- `code-reviewer`, language reviewers, `security-reviewer`, `database-reviewer`, and `integration-agent` own independent review within their domain.
- `release-agent` owns deployment readiness and release gates only after review acceptance.
- `principal-engineer` owns technical override decisions.
- `runtime-maintainer` routes runtime state and messages but does not make product or technical decisions.
- `interactive-agent` handles mid-run user intervention and rule changes without stopping unrelated task branches.

## Required Loop

The default autonomous loop is:

```text
visioner -> product-owner -> planner -> architect -> developer -> tester -> code-reviewer -> product-owner -> done
```

Specialized branches may insert security, database, integration, UI, e2e, or release review gates when the task packet risk or touched surface requires them.

## Allowed Handoffs

- `visioner` may hand off to `product-owner`, `planner`, `principal-planner`, `runtime-maintainer`, or `interactive-agent`.
- `product-owner` may hand off to `planner`, `architect`, `tester`, `ui-tester`, or `visioner`.
- `planner` may hand off to `architect`, `developer`, `tester`, `runtime-maintainer`, or `principal-planner`.
- `principal-planner` may hand off to `planner`, `architect`, `developer`, `tester`, `runtime-maintainer`, or `visioner`.
- `architect` may hand off to `developer`, `integration-agent`, `security-reviewer`, `database-reviewer`, `principal-engineer`, or `planner`.
- `developer` may hand off to `tester`, `code-reviewer`, `architect`, or its immediate parent for blocker handling.
- `tester` may hand off to `test-lead`, `code-reviewer`, `developer`, or `product-owner`.
- `ui-tester` may hand off to `product-owner`, `architect`, `developer`, or `test-lead`.
- `test-lead` may hand off to `product-owner`, `developer`, `architect`, or `code-reviewer`.
- `code-reviewer` may hand off to `developer`, `architect`, `security-reviewer`, `database-reviewer`, `integration-agent`, or `product-owner`.
- `security-reviewer`, `database-reviewer`, and `integration-agent` may hand off to `architect`, `developer`, `principal-engineer`, or `code-reviewer`.
- `release-agent` may hand off to `product-owner`, `principal-engineer`, or `runtime-maintainer`.
- `principal-engineer` may hand off to any role with a decision artifact.
- `runtime-maintainer` may route to the next valid owner but may not approve implementation, product, security, or release outcomes.
- `interactive-agent` may update enforcement and route affected tasks back to their current valid owner.

## Forbidden Handoffs

- An implementation agent must not approve its own implementation.
- A tester must not close product acceptance.
- A developer must not hand off directly to release unless the task packet explicitly includes release scope and review receipts.
- Runtime maintainer must not make product, architecture, security, or release decisions.
- A child task must not choose its own retry strategy after failure; retry ownership belongs to the immediate parent.

## State Machine

Allowed statuses:

```text
planned -> ready -> claimed -> running -> handoff -> review -> done
running -> blocked
running -> failed
failed -> retrying
retrying -> ready
review -> rejected
rejected -> retrying
review -> done
blocked -> ready
blocked -> cancelled
```

Any transition outside this state machine must be rejected unless `principal-engineer` supplies an override decision artifact.

## Completion Rule

A task may move to `done` only when all required acceptance criteria have machine-readable evidence receipts, required reviews are approved, blockers are resolved, and the task packet stop condition is satisfied.

## Orchestrator Requirement

Agents must use `cf_orchestrator_*` tools for handoff, retry, escalation, review requests, and closure. Direct dashboard edits are only mirrors and must not bypass orchestration validation.
