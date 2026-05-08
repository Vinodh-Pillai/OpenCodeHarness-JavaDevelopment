---
description: Spring Boot mortgage pricing engine development with PostgreSQL, Kafka, Kubernetes, and MCP-backed inspection.
---

# spring-mortgage-pricing-stack

## Purpose

Guide safe implementation and review of Gradle-based Java Spring Boot microservices for mortgage pricing: bounded domains, strict TDD, DDD aggregates, rate ingestion, eligibility rules, pricing calculations, auditability, persistence, eventing, and deployment validation.

## Can Do

- Inspect Spring Boot structure, Gradle dependencies, Actuator health, and test wiring.
- Enforce strict TDD: failing test first, minimal implementation, refactor with tests green.
- Enforce DDD: bounded contexts, aggregates, value objects, domain services only where necessary, domain events, anti-corruption layers, and ubiquitous language.
- Review PostgreSQL schema, indexes, migrations, query plans, locks, and read-only operational health through approved MCP tools.
- Review Kafka topics, schemas, consumer groups, lag, replay/idempotency, and DLQ design through approved MCP tools.
- Review Kubernetes manifests, pod logs, rollout state, service discovery, ConfigMaps, and resource requests through read-only MCP or gated `cf_kubernetes_*` tools.
- Require deterministic pricing tests for APR/rate/fee/LLPA/product-rule scenarios, rounding, effective dates, and edge-case borrower profiles.
- Require contract tests for REST/OpenAPI, Kafka events, and schema compatibility.

## Cannot Do

- Access production borrower data, secrets, or credentials.
- Mutate PostgreSQL, Kafka, or Kubernetes unless an explicit task packet and permission approval allow it.
- Deploy to production or shared clusters.
- Treat AI-generated pricing logic as correct without executable examples and business-rule traceability.

## Required Tools

- `cf_spring_inspector_*` when enabled for Spring Boot Actuator inspection.
- `cf_gradle_*` when enabled for dependency, test, check, and Spring Boot compatibility checks.
- `cf_openapi_*` for API contract validation and summaries.
- `cf_git_ro_*` and `cf_github_ro_*` for read-only source/repo context.
- `cf_security_scan_*` for ask-gated SBOM, vulnerability, secret, and misconfiguration scans.
- `cf_postgres_*` only with explicit approval and read-only/default-safe database credentials.
- `cf_kafka_*` only with explicit approval and local/dev brokers.
- `cf_kubernetes_ro_*` for read-only cluster inspection when enabled.
- `cf_test_*`, `cf_docker_*`, and gated `cf_kubernetes_*` for local validation and controlled dev rollout evidence.

## Required Inputs

- Java and Spring Boot versions.
- Gradle module path and wrapper availability.
- Bounded context, aggregate boundaries, ubiquitous language, and domain invariants.
- PostgreSQL connection policy and migration tool.
- Kafka broker/schema registry policy.
- Kubernetes namespace and environment classification.
- Mortgage pricing business rules, rounding policy, audit requirements, and acceptance examples.

## Required Outputs

- Pricing-rule traceability matrix from requirement to failing test to domain implementation.
- Bounded-context map and aggregate/invariant summary.
- Files changed and affected modules.
- Migration/event/API compatibility assessment.
- Validation evidence: compile, unit, integration, contract, container, and read-only ops checks as applicable.
- Risk list covering compliance, audit, data privacy, precision/rounding, replay/idempotency, and rollback.

## Stop Conditions

Stop when production data access is required, pricing rules are ambiguous, bounded context or aggregate ownership is unclear, a failing test has not been written first for behavior changes, secrets are needed, MCP server credentials are missing or unsafe, cluster namespace is not dev/local, or validation cannot prove the pricing behavior.
