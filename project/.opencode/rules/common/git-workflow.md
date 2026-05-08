# Git Workflow Rules

## Commit Format

Use conventional commits:
- `feat:` - new feature
- `fix:` - bug fix
- `docs:` - documentation only
- `style:` - formatting, no code change
- `refactor:` - code restructuring
- `perf:` - performance improvement
- `test:` - adding tests
- `chore:` - maintenance

Example: `fix: handle null pointer in user service`

## Branch Naming

- `feat/feature-name` - new features
- `fix/issue-number` - bug fixes
- `refactor/what` - refactoring work
- `docs/what` - documentation changes
- `test/what` - test additions

## Pull Request Process

1. Create feature branch from main
2. Make changes in logical commits
3. Run tests locally: `npm test`
4. Run lint: `npm run lint`
5. Open PR with clear description
6. Request review from appropriate team members
7. Address feedback with additional commits
8. Squash and merge when approved

## Code Review Checklist

- [ ] Tests pass and cover new code
- [ ] Lint errors fixed
- [ ] Type definitions correct
- [ ] Documentation updated
- [ ] Breaking changes documented
- [ ] Security review (if applicable)

## Quick Link

This defines git workflow defaults.
Language-specific workflows go in `../typescript/`, `../python/`, etc.

