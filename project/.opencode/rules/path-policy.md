# CodeFactory Path Policy

## Canonical Paths

All task packets must use project-root-relative paths with forward slashes. Agents and tools must normalize requested paths before reads, writes, or command execution.

Examples:

- Use `src/api/users.ts`.
- Use `project/.opencode/skills/factory-orchestration/SKILL.md`.
- Do not use `C:\repo\src\api\users.ts` in task packets.
- Do not mix `src\\api\\users.ts` and `src/api/users.ts`.

## Path Resolution Rules

1. Resolve the project root once from the OpenCode working directory or the task packet `project_root` field.
2. Convert absolute in-root paths to project-root-relative canonical paths before comparing scopes.
3. Reject absolute out-of-root paths unless the user explicitly registered an additional project root.
4. Reject `..`, drive-root shortcuts, UNC paths, symlink/junction escapes, shell globs in edit targets, and hidden secret paths.
5. Compare paths after normalizing case on case-insensitive filesystems.
6. Store only canonical project-root-relative paths in DAGs, task packets, results, and reviews.

## Scope Matching

Read scope and edit scope are separate. Read access never implies edit access.

OpenCode `edit` permission is generic because agents must write planning, handoff, runtime, review, and evidence artifacts. It must not be interpreted as permission for every role to write application source code.

Application source writes are additionally role-gated by `cf_policy.ts`:

- `developer` may write application paths when the task packet edit scope allows the target.
- Non-developer roles may write harness, planning, handoff, runtime, review, documentation, and evidence artifacts inside scope.
- Non-developer roles may read application paths for planning, architecture, testing, and review when read scope allows it.
- Non-developer application source writes require an explicit approval artifact and must still pass edit scope.

Valid scope examples:

- `src/**`
- `tests/**`
- `package.json`
- `docs/requirements.md`

Invalid scope examples:

- `**` for edit scope unless the Product Owner and Architect explicitly approve a whole-repo mechanical change.
- `/tmp/**` unless registered as an external sandbox artifact root.
- `../other-repo/**`.

## Command Working Directory

Commands must run from an explicit project-root-relative working directory. Agents should prefer tool or shell workdir parameters over `cd` inside command strings.

## Conflict Handling

If two ready tasks can edit the same canonical path or overlapping glob, the planner must add a dependency. Parallel work is allowed only when edit scopes do not overlap.
