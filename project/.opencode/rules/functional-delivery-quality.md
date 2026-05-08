# Functional Delivery Quality

## Goal

Prefer complete, thin, end-to-end functional slices over broad incomplete layers. The harness should produce working behavior, not planning theater.

## Required Gates

- PRD or product brief before slicing.
- Story map with a walking-skeleton first slice.
- Given/When/Then acceptance criteria before implementation.
- Scope preflight before editing.
- Strict TDD for behavior changes.
- Contract/schema review for API or event changes.
- Completion gate before claiming done.
- Independent review evidence before acceptance.

## Definition Of Done

A slice is done only when:

- changed files are recorded
- acceptance criteria are satisfied or explicitly failed
- validation evidence exists
- scope did not expand silently
- security/data/contract risks are recorded
- UI work has screenshot/accessibility/vision evidence when applicable

## Anti-Patterns

- Infrastructure-only first slice without observable user/system behavior.
- Generic stories that cannot be tested.
- Agent claims based on intent instead of evidence.
- Missing-file assumptions instead of preflight checks.
- Repeated tool-call retries without changing strategy.
- Long status chatter that does not alter decisions.
