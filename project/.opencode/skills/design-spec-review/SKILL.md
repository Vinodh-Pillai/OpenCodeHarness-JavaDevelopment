---
description: Review design and UI implementation readiness with spec-first constraints, accessibility, and evidence requirements.
---

# design-spec-review

## Purpose

Ensure UI/design work is grounded in a clear spec before implementation and validated with evidence after implementation.

## Can Do

- Review visual language, layout, interaction, accessibility, and responsive behavior.
- Check whether existing design-system patterns are preserved.
- Define screenshot, trace, or browser evidence required for review.
- Define vision-model review checklist using `cf_vision_ui_build_vision_checklist` when screenshots are available.
- Reject generic UI work that lacks a design spec.
- Validate framework compatibility (Tailwind, Bootstrap) from spec metadata.
- Assess WCAG accessibility grades and performance benchmarks from spec.

## Cannot Do

- Implement UI code directly when acting as reviewer.
- Override product acceptance criteria.
- Approve inaccessible or unvalidated UI work.

## Required Design Spec Fields

- user outcome
- visual language
- typography and spacing constraints
- typography pairings (with Google Fonts URLs and Tailwind config)
- layout behavior for desktop and mobile
- interaction states
- accessibility requirements
- framework compatibility (Tailwind, Bootstrap scores)
- accessibility grade (WCAG AA/AAA)
- performance grade (response time benchmarks)
- validation evidence
- vision review questions and screenshot-specific evidence requirements

## Review Output

- verdict: approved or rejected
- file/path references
- design risks
- accessibility risks
- required evidence
- required changes
- framework compatibility score
- accessibility and performance grade validation
- vision-model checklist verdict when used

## Stop Conditions

Stop when the design spec is missing, accessibility requirements are unclear, required evidence cannot be produced, or the task asks the reviewer to implement UI code.
