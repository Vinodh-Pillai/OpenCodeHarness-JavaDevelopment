# Common Coding Style Rules

## Immutability First

- Default to immutable data structures
- Avoid side effects when possible
- Prefer pure functions for business logic
- Use const/readonly declarations

## KISS (Keep It Simple, Stupid)

- Prefer simple solutions over complex ones
- Avoid premature optimization
- One thing at a time - focus on clarity
- Break complex operations into smaller functions

## DRY (Don't Repeat Yourself)

- Extract common patterns into reusable components
- Avoid copy-paste code
- Use abstraction when patterns emerge 3+ times
- Document shared patterns clearly

## File Organization

- Group by feature, not by type
- Single source of truth for each concept
- Clear file boundaries: one responsibility per file
- Consistent naming conventions: kebab-case for files, PascalCase for components

## Change Policy

- Never edit code without understanding context
- Test before and after changes
- Run relevant test suite after edits
- Document breaking changes explicitly

## Style Standards

- Run `npm run lint` before commits
- Run `npm test` before merging
- Format with `npm run format` automatically
- Type-check with `tsc --noEmit` for TypeScript

## Quick Link

Common rules are defined here.
Language-specific rules override in `../typescript/`, `../python/`, etc.

