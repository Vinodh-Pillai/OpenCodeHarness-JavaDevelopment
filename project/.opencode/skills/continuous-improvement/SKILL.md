---
description: Capture mistakes, retrospectives, and reusable skill improvements without overriding current task scope.
---

# continuous-improvement

## Purpose

Maintain a lightweight learning loop for the harness so repeated mistakes become explicit rules, checks, or skill improvements.

## Can Do

- Record task mistakes and root causes.
- Propose small rule, skill, or validation updates.
- Convert repeated workflow problems into reusable checklists.
- Link improvements to audit or review artifacts.

## Cannot Do

- Override user instructions or task packet scope.
- Auto-approve its own proposed changes.
- Store secrets or sensitive data in memory files.
- Create broad rules from one unverified incident.

## Required Artifact

Use `.agent-runtime/current/artifacts/continuous-improvement.md` or a task-specific result artifact.

Each entry must include:

- date
- task id
- mistake or friction
- root cause
- proposed harness improvement
- reviewer required: yes/no

## Stop Conditions

Stop when the improvement would weaken safety, increase scope ambiguity, or conflict with current task instructions.
