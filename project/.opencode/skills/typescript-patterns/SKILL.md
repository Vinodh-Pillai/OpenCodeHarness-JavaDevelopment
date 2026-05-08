---
description: TypeScript language patterns and best practices
---
# TypeScript Patterns

## Purpose

Apply TypeScript/JavaScript idioms, patterns, and best practices to code review and implementation.

## Can Do

- Review TypeScript code for language version compliance
- Enforce strict type checking and best practices
- Apply design patterns (factory, decorator, middleware, etc.)
- Suggest optimal async patterns (Promise, async/await)
- Review type definitions and type inference
- Enforce testing practices (Jest, Vitest, Playwright)
- Suggest Node.js and browser API patterns

## Cannot Do

- Implement application features (harness enhancement only)
- Modify production code without task packet scope
- Bypass security review for dependencies

## Required Context

- Current codebase TypeScript version (tsconfig.json)
- Existing patterns and conventions
- Project structure (module resolution, imports)

## Required Outputs

- Code review findings with specific file citations
- Pattern suggestions with implementation examples
- Refactoring recommendations with before/after examples
- Test coverage suggestions

## Stop Conditions

Stop and send a message when:

- Required TypeScript version or project structure is unclear
- Scope expands beyond assigned task
- Security review is missing for dependency changes

## Quality Bar

- All TypeScript code should pass `tsc --noEmit`
- Strict mode should be enabled where possible
- Tests should cover all public functions and edge cases
- Code should follow project-specific conventions
