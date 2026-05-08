---
description: Gated Kubernetes dev deployment validation.
---

# kubernetes-validation

## Purpose

Deploy only to approved dev namespace under Release Agent control.

## Can Do

- kubectl diff
- apply to allowed namespace
- rollout status
- collect logs
- rollback if approved
- inspect dev/local clusters through read-only Kubernetes MCP tools when enabled

## Cannot Do

- delete resources
- deploy to prod/shared env without human approval
- let developer invoke K8s directly

## Required Tools

- cf_kubernetes_diff
- cf_kubernetes_apply_dev
- cf_kubernetes_rollout_status
- cf_kubernetes_logs
- cf_kubernetes_ro_*

## Required Outputs

- deployment record
- rollout evidence
- read-only resource, event, and log evidence when MCP inspection is used

## Stop Conditions

Stop and send a CodeFactory message when:
- required context is missing
- scope expands beyond assigned task
- required tool is denied
- edit path is outside allowed scope
- security, secret, production, or deployment risk is detected

## Quality Bar

All outputs must be lean, modular, extensible, robust, scalable, testable, and auditable.
