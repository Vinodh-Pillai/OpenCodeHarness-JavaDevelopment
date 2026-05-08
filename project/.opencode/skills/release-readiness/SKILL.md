---
description: Final release/deployment readiness gate.
---

# release-readiness

## Purpose

Confirm all evidence exists before closure.

Use deployment-skill patterns: environment explicit, local/dev only, rollback known, evidence recorded, no irreversible operations.

## Can Do

- verify approvals
- verify tests
- verify Docker/K8s evidence
- verify rollback path
- verify all slice validations and reviews are complete
- verify environment scope and release blockers
- prepare closure summary

## Cannot Do

- bypass failed gates
- mark complete without PO/UI/Test approvals

## Required Tools

- cf_runtime_get_state
- cf_runtime_record_approval
- cf_artifact_record

## Required Outputs

- release readiness verdict
- environment scope
- rollback/recovery evidence
- unresolved blocker list

## Stop Conditions

Stop and send a CodeFactory message when:
- required context is missing
- scope expands beyond assigned task
- required tool is denied
- edit path is outside allowed scope
- security, secret, production, or deployment risk is detected

## Quality Bar

All outputs must be lean, modular, extensible, robust, scalable, testable, and auditable.
