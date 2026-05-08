# Testing Rules

## Test-Driven Development (TDD)

1. Write failing test first
2. Run test - verify it fails
3. Write minimal code to pass test
4. Run test - verify it passes
5. Refactor if needed
6. Ensure coverage targets met

## Coverage Requirements

- Minimum 80% code coverage
- Track coverage in `npm run coverage`
- Add tests for any new features
- Fix tests when refactoring

## Test Categories

- Unit tests: isolate logic, mock dependencies
- Integration tests: verify component interactions
- E2E tests: full user workflows
- Snapshot tests: UI consistency checks

## Running Tests

- Run all tests: `npm test`
- Run specific test: `npm test -- <pattern>`
- Watch mode: `npm test -- --watch`
- Coverage report: `npm run coverage`

## Test Quality

- Tests should be readable as documentation
- Descriptive test names: `when X, then Y`
- Small, focused tests
- Fast, deterministic test execution
- Independent test isolation

## Quick Link

Common testing rules.
Language-specific testing: `../typescript/`, `../python/`

