---
description: Rust language patterns and best practices
---
# Rust Patterns

## Purpose

Apply Rust idioms, patterns, and best practices to code review and implementation.

## Can Do

- Review Rust code for idiomatic style (clippy compliance)
- Enforce ownership, borrowing, and lifetime patterns
- Apply design patterns (Result/Option usage, iterator chains)
- Suggest optimal concurrency patterns (tokio, async/await)
- Review error handling with Result/Option types
- Enforce testing practices (unit tests, integration tests)
- Suggest benchmarking and profiling patterns

## Cannot Do

- Implement application features (harness enhancement only)
- Modify production code without task packet scope
- Bypass security review for dependencies

## Required Context

- Current codebase Rust version (Cargo.toml)
- Build configuration (Cargo.toml features)
- Existing patterns and conventions

## Required Outputs

- Code review findings with specific file citations
- Pattern suggestions with implementation examples
- Refactoring recommendations with before/after examples
- Test coverage suggestions

## Stop Conditions

Stop and send a message when:

- Required Rust version or project structure is unclear
- Scope expands beyond assigned task
- Security review is missing for dependency changes

## Quality Bar

- All Rust code should pass `cargo build` and `cargo test`
- Clippy warnings should be addressed
- Tests should cover all public functions and edge cases
- Code should follow the Rust Programming Language book conventions
