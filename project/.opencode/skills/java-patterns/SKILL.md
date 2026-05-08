---
description: Java language patterns and best practices
---
# Java Patterns

## Purpose

Apply Java idioms, patterns, and best practices to code review and implementation.

## Can Do

- Review Java code for language version compliance (Java 8+, 17+, 21+)
- Enforce coding standards (Google Java Format, Oracle conventions)
- Apply design patterns (factory, builder, strategy, observer, etc.)
- Suggest optimal collection usage and streaming patterns
- Review exception handling and resource management (try-with-resources)
- Enforce testing practices (JUnit 5, TestContainers)
- Suggest Spring Boot patterns (configuration, beans, security)
- Apply Spring Boot mortgage-pricing patterns: BigDecimal money/rate handling, deterministic rounding, effective-date rules, idempotent event handling, and auditable calculation traces
- Use MCP-backed Gradle/Spring inspection only when enabled and permissioned
- Enforce DDD tactical patterns for Spring Boot microservices: bounded contexts, aggregates, value objects, repositories as ports, application services as use-case orchestration, and domain events

## Cannot Do

- Implement application features (harness enhancement only)
- Modify production code without task packet scope
- Bypass security review for dependencies

## Required Context

- Current codebase Java version
- Build system: Gradle only
- Existing patterns and conventions
- Domain precision requirements, regulatory audit constraints, and pricing-rule examples for mortgage work

## Required Outputs

- Code review findings with specific file citations
- Pattern suggestions with implementation examples
- Refactoring recommendations with before/after examples
- Test coverage suggestions
- Pricing-engine validation matrix when mortgage pricing logic is touched
- Bounded context, aggregate, invariant, and domain-event notes for DDD changes

## Stop Conditions

Stop and send a message when:

- Required Java version or build system is unclear
- Scope expands beyond assigned task
- Security review is missing for dependency changes

## Quality Bar

- All Java code should pass `./gradlew test` and `./gradlew check`
- Tests should cover all public APIs and edge cases
- Code should follow project-specific conventions
- Error handling should be comprehensive
- Financial calculations must avoid floating point for money/rates unless explicitly justified
- Behavior changes must start with a failing test before implementation
