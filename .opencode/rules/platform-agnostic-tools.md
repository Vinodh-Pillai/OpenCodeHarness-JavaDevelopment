# Platform Agnostic Tooling

## Goal

Harness agents must use tools and direct argument-vector execution instead of shell-specific command strings so runs behave consistently on Windows, macOS, and Linux.

## Required Pattern

- Prefer first-class CodeFactory tools over `bash` for git, runtime, handoff, Docker, Kubernetes, Gradle, OpenAPI, tests, security scans, and dashboard updates.
- Use only tools visible in the current tool list. There is no standalone `list` tool in this harness; use `glob` for file discovery, `read` for directory/file reads, and `grep` for content search.
- Tool implementations must call executables with argv arrays through `Bun.spawn([executable, ...args])` or the shared `runProcess`/`runRequired` helper in `tools/lib/cf_process.ts`.
- Use `node:fs/promises` for filesystem operations such as `mkdir`, `rename`, copy, archive, and delete; do not shell out for filesystem mutation.
- Use project-root-relative paths and normalize with `requireHarnessPath` before file or command use.
- Dashboard updates must use `cf_run_matrix_*` or runtime tools, never direct text replacement.

## Forbidden In Harness Tools

- `bash -lc`, `sh -c`, `cmd.exe /c`, or `powershell -Command` wrappers for normal tool execution.
- Shell interpolation of user-provided paths, selectors, namespaces, service names, tags, or commands.
- Platform utilities for core behavior: `mkdir -p`, `rm -rf`, `cp`, `mv`, `find`, `grep`, `sed`, `cat`.
- `cd` or `Set-Location` inside command strings.
- Calling unavailable tool aliases such as `list`; invalid-tool failures must be recorded once and retried with the supported replacement tool, not repeated.

## Exceptions

- A tool may wrap an external platform CLI directly when the CLI is the purpose of the tool, for example `docker`, `kubectl`, `git`, `gh`, `psql`, `trivy`, or `syft`; it must still use argv arrays and validate scope.
- `cf_test_run_command` may split an approved local validation command into argv tokens after allow-list validation, but must not execute through a shell.
