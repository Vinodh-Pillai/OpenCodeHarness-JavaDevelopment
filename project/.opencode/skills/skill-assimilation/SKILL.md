---
description: Assimilate external Claude skill, agent, command, or workflow repository learnings into this OpenCode harness without copying source code.
---

# skill-assimilation

## Purpose

Review external Claude-related repositories and merge only durable, safe, implementation-improving patterns into local harness rules, skills, tools, instructions, and docs.

## Can Do

- Review repository metadata, README content, docs, and public skill descriptions.
- Extract workflows, schemas, safety controls, validation gates, and role boundaries.
- Update local harness rules, skills, docs, and audit files.
- Create a repo-by-repo audit trail.

## Cannot Do

- Copy repository source code into this project.
- Vendor external plugins or dependencies without explicit approval.
- Import secrets, credentials, private content, or license-sensitive material.
- Weaken existing safety gates.
- Implement application features.

## Required Output Per Repository

- repository name
- stars and forks
- signal reviewed
- essential value extracted
- local update made or reason no update was made

## Acceptance Criteria

- Repositories are sorted by stars descending and forks descending as tie-breaker.
- Every reviewed repository is represented in an audit Markdown file.
- Local changes are limited to harness skills, tools, agents, rules, instructions, permissions, and docs.
- Extracted patterns improve implementation reliability, safety, observability, design quality, or validation quality.

## Stop Conditions

Stop when a requested repository cannot be accessed, a pattern conflicts with safety rules, or the task would require copying external source code.
