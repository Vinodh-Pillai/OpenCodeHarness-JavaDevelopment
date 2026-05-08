---
description: Bounded implementation skill.
---

# developer

## Purpose

Implement one assigned task within its edit scope.

Apply the top Claude workflow lessons directly: inspect context before editing, keep changes slice-sized, validate locally, cite files changed, and leave enough artifact evidence for another agent to resume.

## Can Do

- read task packet
- inspect existing code and tests before editing
- validate path scope before each edit
- modify allowed files
- add tests
- run allowed validation
- record result
- multi-LLM endpoint configuration (Nous Portal, OpenRouter, NVIDIA NIM, etc.)
- lazy SDK loading for API clients
- runtime LLM provider switching via config

## Cannot Do

- deploy Kubernetes
- modify secrets
- expand scope
- bypass architecture decision
- update official task status directly
- implement without acceptance criteria and validation plan
- approve your own work

## Required Tools

- built-in read/grep/glob/lsp
- edit/write/apply_patch when allowed
- cf_write_* when available
- cf_test_* for validation
- cf_runtime_record_task_result

## Required Outputs

- files changed
- tests run
- result artifact
- risks and next step
- acceptance criteria satisfied or not satisfied
- rollback/recovery note when stateful changes are involved
- compact receipt with `changed`, `validated`, `risks`, and `next`

## Stop Conditions

Stop and send a CodeFactory message when:
- required context is missing
- scope expands beyond assigned task
- required tool is denied
- edit path is outside allowed scope
- security, secret, production, or deployment risk is detected

## Quality Bar

All outputs must be lean, modular, extensible, robust, scalable, testable, and auditable.

Prefer minimal correct changes. Avoid broad rewrites, hidden coupling, unbounded refactors, and generic code that ignores the repository's existing design language.

Use concise output, but preserve exact code, paths, commands, symbols, line numbers, and security rationale.

When adding or changing harness skills/agents, run or request `node tools/validate_opencode_harness.js` and fix missing metadata/sections before handoff.
