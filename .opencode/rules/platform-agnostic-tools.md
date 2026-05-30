# Platform Agnostic Tooling

## Goal

Harness agents must use tools and direct argument-vector execution instead of shell-specific command strings so runs behave consistently on Windows, macOS, and Linux.

## Required Pattern

- Prefer first-class CodeFactory tools over `bash` for git, runtime, handoff, Docker, Kubernetes, Gradle, OpenAPI, tests, security scans, and dashboard updates.
- Use only tools visible in the current tool list. There is no standalone `list` tool in this harness; use `glob` for file discovery, `read` for directory/file reads, and `grep` for content search.
- Tool implementations must call executables with argv arrays through `Bun.spawn([executable, ...args])` or the shared `runProcess`, `runRequired`, or `runBackgroundProcess` helper in `tools/lib/cf_process.ts`.
- Build-like tools such as Gradle, Docker build/compose, and approved validation commands must use `runBackgroundProcess` so the harness drains logs while the process runs and returns `pid`, `running`, `code`, and `log_tail`. Agents must treat `running: false` plus non-zero `code`, `BUILD FAILED`, or `FAILURE: Build failed` in `log_tail` as immediate failure evidence, and must not continue waiting after completion is detected.
- Use `node:fs/promises` for filesystem operations such as `mkdir`, `rename`, copy, archive, and delete; do not shell out for filesystem mutation.
- Use project-root-relative paths and normalize with `requireHarnessPath` before file or command use.
- Scheduler enqueue may receive an absolute `selected_folder` because the backend must launch workers in the selected project workspace. `cf_run_matrix_*`, dashboard, task-matrix, shard, artifact, evidence, read-scope, edit-scope, execute-scope, and downstream handoff fields must remain project-relative. When the run is already inside the selected project, use `selected_folder: "."`; otherwise pass the user-selected absolute project folder only in the top-level scheduler enqueue field.
- Safety-net hooks must reject absolute Windows, POSIX, UNC, and home-relative paths in handoff fields, runtime tool inputs, shard packets, evidence arrays, and subagent prompts unless a consensus-gated external-path artifact is supplied.
- Dashboard updates must use PostgreSQL-backed runtime tools first. `cf_run_matrix_*` dashboard helpers are compatibility/deprecated fallback only for legacy direct-mode mirrors; never use direct text replacement.
- Gradle and module build tools must run with an explicit project-relative module working directory. Do not invoke `gradlew.bat` or `gradlew` by absolute path from the selected project root when the build lives under a module such as `projects/rate-feed-service`; set the tool `module_path` or command workdir to that module. A non-zero build exit, `BUILD FAILED`, or `FAILURE: Build failed` is terminal for that command and must be recorded immediately as failure evidence, not waited on.
- Harness files with global/project mirrors must be synchronized before validation passes. Edit the source-of-truth file, run `node tools/sync_harness_mirrors.js`, then run `node tools/validate_opencode_harness.js`. Mirror pairs are defined in `tools/harness_mirrors.json`; stale mirrors are validation failures.

## Forbidden In Harness Tools

- `bash -lc`, `sh -c`, `cmd.exe /c`, or `powershell -Command` wrappers for normal tool execution.
- Shell interpolation of user-provided paths, selectors, namespaces, service names, tags, or commands.
- Passing absolute filesystem paths from tool output into runtime, handoff, dashboard, task-matrix, or subagent prompts without first converting them to project-relative paths.
- Running Gradle from the selected project root when the Gradle build files live in a submodule, or waiting after Gradle has already returned a non-zero exit/build-failed output.
- Platform utilities for core behavior: `mkdir -p`, `rm -rf`, `cp`, `mv`, `find`, `grep`, `sed`, `cat`.
- `cd` or `Set-Location` inside command strings.
- Shell composition such as `&&`, `||`, `;`, pipes, redirects, backticks, and `$()` in validation commands.
- Calling unavailable tool aliases such as `list`; invalid-tool failures must be recorded once and retried with the supported replacement tool, not repeated.

## Exceptions

- A tool may wrap an external platform CLI directly when the CLI is the purpose of the tool, for example `docker`, `kubectl`, `git`, `gh`, `psql`, `trivy`, or `syft`; it must still use argv arrays and validate scope.
- `cf_test_run_command` may split an approved local validation command into argv tokens after allow-list validation, but must not execute through a shell.
