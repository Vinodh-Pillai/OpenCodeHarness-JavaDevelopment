---
description: Run local-only validation for application-development slices inside the sandbox.
---

# local-sandbox-validation

## Purpose

Validate functional slices with deterministic local commands and artifact evidence.

## Can Do

- Select the smallest safe validation set that proves the slice.
- Run task-approved local validation commands.
- Record command, working directory, exit code, and bounded output evidence.
- Escalate when validation requires denied tools, network access, or production/shared targets.

## Cannot Do

- Deploy remotely or mutate production/shared infrastructure.
- Run destructive cleanup, credential login, force push, or commands outside the sandbox.
- Approve product behavior without acceptance criteria.
- Hide failing validation or omit untested risks.

## Preferred Validation Order

1. Static config parse or schema validation.
2. Formatter or lint check when already configured.
3. Typecheck or compile check when already configured.
4. Unit tests near changed code.
5. Integration or component tests for changed contracts.
6. E2E or UI smoke tests for user flows.
7. Docker-local build or compose validation when the slice touches service wiring.
8. Security scan or dependency audit when dependencies, auth, file IO, or deployment changes are involved.

## Allowed Command Families

- `npm`, `pnpm`, `yarn`, `bun` project scripts.
- `pytest`, `python -m pytest`, `ruff`, `mypy`, `pyright`.
- `go test`, `go vet`.
- `cargo test`, `cargo clippy`.
- `gradle test`, `./gradlew test`, `./gradlew check`.
- `dotnet test`, `dotnet build`.
- `docker build`, `docker compose config`, `docker compose build`, and local `docker compose up` when task-approved.
- `./gradlew test`, `./gradlew check`, `./gradlew dependencies`, and `./gradlew tasks` only for local/dev modules.
- `kubectl get`, `kubectl describe`, and read-only Kubernetes MCP inspection for local/dev namespaces.
- read-only `cf_postgres_*`/`cf_kafka_*` MCP-style inspection only with explicit local/dev credentials and task approval.

## Denied Command Families

- Global destructive cleanup.
- Credential login.
- Remote push/deploy.
- Production or shared cluster mutation.
- Commands that write outside the sandbox.

## Required Evidence

Record command, working directory, exit code, summary, relevant output tail, and artifact paths.

## Review Gates

- Unit/integration validation is required for changed behavior when tests exist.
- UI changes require screenshot, trace, accessibility, or browser-smoke evidence when tooling exists.
- Security-sensitive changes require security-review evidence.
- Refactors and renames require scoped diff evidence and no behavior-change note unless behavior intentionally changed.
- Deployment or packaging changes require Docker-local or config-parse evidence when tooling exists.
- Spring Boot mortgage-pricing changes require unit examples for calculation rules and integration evidence for PostgreSQL/Kafka boundaries when affected.
- Strict TDD is required for Java/Spring behavior changes: record failing test intent before implementation evidence.

## Stop Conditions

Stop when the validation command is unsafe, scope is unclear, required tooling is denied, or validation would write outside the sandbox.
