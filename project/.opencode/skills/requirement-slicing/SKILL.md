---
description: Convert requirement documents into vertical functional slices and DAG-ready task packets.
---

# requirement-slicing

## Purpose

Transform local requirement documents into a sequence of independently valuable functional slices that can be implemented iteratively.

## Can Do

- Extract goals, actors, workflows, constraints, and acceptance criteria.
- Identify missing decisions and assumptions.
- Group requirements into vertical slices.
- Define dependencies, read scope, edit scope, validation, and reviewer gates.
- Produce DAG-ready task packet drafts.
- Use `cf_product_build_prd`, `cf_product_build_story_map`, and `cf_product_build_slice_packet` to force structured PRD/story/slice output when available.

## Cannot Do

- Implement code.
- Invent product behavior when the requirement is ambiguous.
- Skip acceptance criteria.
- Merge unrelated functionality into one implementation task.

## Required Inputs

- requirement document path or user request
- project root
- known constraints and non-goals
- existing product/architecture context when available

## Required Outputs

- product brief summary
- PRD skeleton with open questions and assumptions
- story map with walking-skeleton MVP slice
- vertical functional slices
- dependencies
- read/edit/execute scopes
- validation commands or checklists
- review gates and stop conditions

## Slice Template

```md
# Functional Slice

## Slice ID
SLICE-XXX

## Outcome
One user-visible or system-visible outcome.

## Requirements Covered
- requirement ids or source bullets

## Acceptance Criteria
- pass/fail criteria

## Dependencies
- slice ids or none

## Implementation Scope
- data
- api
- backend
- ui
- tests
- docs

## Read Allowed
- canonical project-root-relative paths

## Edit Allowed
- canonical project-root-relative paths

## Execute Allowed
- exact local commands or none

## Validation
- command or checklist

## Review Gates
- product
- architecture
- test
- security/integration/release when applicable
```

## Quality Bar

Slices must be small enough to review independently and complete enough to validate without relying on chat memory. The first slice must be a walking skeleton that proves an end-to-end path, not infrastructure-only setup.

## Anti-Fluff Rules

- Do not produce generic phases like "build backend" or "create UI".
- Every slice must name the actor, trigger, observable outcome, bounded context, files likely touched, and validation evidence.
- Every story must be testable as Given/When/Then.
- Ambiguity becomes an open question or assumption, not invented behavior.

## Stop Conditions

Stop when requirement intent is ambiguous, acceptance criteria cannot be derived, required context is outside read scope, or implementation would require denied permissions.
