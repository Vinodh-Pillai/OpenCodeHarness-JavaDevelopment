# /setup-pm Command

Configure package manager for the current project.

## Usage

```
/setup-pm [package-manager]
```

## Package Managers

Supported managers:
- `npm` - Node.js default
- `pnpm` - Fast, disk-space efficient
- `yarn` - Yarn 1.x compatibility
- `bun` - Bun runtime

## Configuration

Settings stored in:
- Project: `.claude/package-manager.json`
- Global: `~/.claude/package-manager.json`

## Environment Override

Set `CLAUDE_PACKAGE_MANAGER` to override detection.

## Detection Priority

1. Environment variable: `CLAUDE_PACKAGE_MANAGER`
2. Project config: `.claude/package-manager.json`
3. package.json: `packageManager` field
4. Lock file detection
5. Global config

## Quick Link

See also: `/package-manager`, `/install`
'