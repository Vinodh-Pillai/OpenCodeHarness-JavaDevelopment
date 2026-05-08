---
description: Go (Golang) language patterns and best practices
---
# Go Patterns

## Purpose

Apply Go idioms, patterns, and best practices to code review and implementation.

## Can Do

- Review Go code for idiomatic style (gofmt compliance)
- Enforce Go conventions (naming, error handling, interfaces)
- Apply design patterns (context usage, interfaces, composition)
- Suggest optimal concurrency patterns (goroutines, channels, sync)
- Review error handling and panic recovery patterns
- Enforce testing practices (table-driven tests, test helpers)
- Suggest benchmark and profiling patterns

## Cannot Do

- Implement application features (harness enhancement only)
- Modify production code without task packet scope
- Bypass security review for dependencies

## Required Context

- Current codebase Go version (go.mod go directive)
- Existing patterns and conventions
- Project structure (package layout, imports)

## Required Outputs

- Code review findings with specific file citations
- Idiomatic Go suggestions with implementation examples
- Refactoring recommendations with before/after examples
- Concurrency pattern recommendations

## Stop Conditions

Stop and send a message when:

- Required Go version or project structure is unclear
- Scope expands beyond assigned task
- Security review is missing for dependency changes

## Quality Bar

- All Go code should pass `go fmt` and `go vet`
- Error handling should follow standard Go patterns
- Tests should cover all public functions and edge cases
- Code should follow project-specific conventions
