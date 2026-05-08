---
description: Python language patterns and best practices
---
# Python Patterns

## Purpose

Apply Python idioms, patterns, and best practices to code review and implementation.

## Can Do

- Review Python code for PEP 8 compliance
- Enforce type hints and Python 3.10+ features
- Apply design patterns (factory, adapter, strategy, etc.)
- Suggest optimal data structures and algorithms
- Review asyncio, threading, and multiprocessing patterns
- Enforce testing practices (pytest, unittest)
- Suggest Django/Laravel patterns where applicable

## Cannot Do

- Implement application features (harness enhancement only)
- Modify production code without task packet scope
- Bypass security review for dependencies

## Required Context

- Current codebase Python version
- Existing patterns and conventions
- Project structure (package layout, imports)

## Required Outputs

- Code review findings with specific file citations
- Pattern suggestions with implementation examples
- Refactoring recommendations with before/after examples
- Test coverage suggestions

## Stop Conditions

Stop and send a message when:

- Required Python version or project structure is unclear
- Scope expands beyond assigned task
- Security review is missing for dependency changes

## Quality Bar

- All Python code must pass `py_compile` or `python -m py_compile`
- Type hints should be complete where feasible
- Code should follow PEP 8 and project-specific conventions
- Tests should cover all public APIs and edge cases
