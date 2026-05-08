# CodeFactory Requirement Slicing Rules

## Input Contract

A requirement document must be converted into a product brief before implementation starts. The brief must include:

- User-visible goals.
- Non-goals.
- Personas or actors.
- Functional requirements.
- Non-functional requirements.
- Acceptance criteria.
- Risks, assumptions, and open questions.

## Slice Definition

A functional slice is the smallest vertical increment that can be implemented, validated, reviewed, and demonstrated independently.

Each slice should include the relevant subset of:

- Data model or persistence change.
- API or event contract.
- Backend behavior.
- UI behavior.
- Tests and validation.
- Observability or audit artifact.
- Documentation or operator note.

## Slice Quality Bar

Every slice must have:

- One clear user or system outcome.
- Explicit acceptance criteria.
- Dependencies on earlier slices.
- Read scope and edit scope.
- Validation command or validation checklist.
- Reviewer role and release impact.
- Rollback or recovery note when stateful changes are involved.

## Iteration Rule

The factory must not batch unrelated requirements into one large implementation node. It must implement, validate, review, and decide each slice before advancing, unless the planner proves that a preparatory foundation slice is required.
