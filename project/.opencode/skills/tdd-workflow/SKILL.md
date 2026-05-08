---
description: Test-Driven Development workflow and best practices
---
# TDD Workflow

## Purpose

Apply test-driven development methodology to ensure code quality and maintainability.

## Can Do

- Review test coverage and test quality
- Enforce TDD patterns (Red-Green-Refactor)
- Suggest test design patterns (mocking, stubbing, test doubles)
- Review test organization and structure
- Suggest test fixtures and test data patterns
- Apply property-based testing where applicable
- Review test execution performance

## Cannot Do

- Implement application features (harness enhancement only)
- Modify production code without task packet scope
- Bypass security review for dependencies

## Required Context

- Current test framework (Jest, pytest, JUnit, etc.)
- Test coverage targets and reporting
- Existing test patterns and conventions

## Required Outputs

- Test coverage analysis with specific results
- Refactoring suggestions with before/after examples
- Test organization recommendations
- Test quality audit findings

## Stop Conditions

Stop and send a message when:

- Test framework or coverage targets are unclear
- Scope expands beyond assigned task
- Security review is missing for dependency changes

## Quality Bar

- Tests should cover all public APIs and edge cases
- Test execution time should be optimized
- Test independence and determinism should be maintained
- Code coverage should meet project targets
