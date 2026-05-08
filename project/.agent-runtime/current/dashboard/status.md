# CodeFactory Dashboard Status

Generated: 2026-05-08T02:59:14.135Z

## Runtime Identity

- Project name: `codefactory-opencode-100x`
- Run id: `RUN-LOCAL-001`
- Runtime status: `running`
- Active PIR: `PIR-001`
- Source of truth: `files`
- PostgreSQL configured: `false`
- Local mirror sync status: `sync_pending`

## Parallel Run Safety

Project name and run id are included so parallel runs from different IDEs or systems can identify the correct runtime context. If multiple dashboards exist, compare both values before acting.

## Task Counts By Status

- none

## Task Counts By Owner

- none

## Active Functional Slices And Tasks

No task rows are currently visible in the local dashboard mirror.

## Blockers

No blocked task rows are currently visible.

## In Review

No task rows are currently in review.

## Sync Diagnostics

- Last event id: `bootstrap`
- Last PostgreSQL read: `not configured`
- Last file write: `2026-05-07T00:00:00Z`
- Stale reason: postgres environment is not configured; file-backed runtime mirror is active
- Recovery action: configure CODEFACTORY_API_URL and CODEFACTORY_API_TOKEN later to push or sync runtime events to PostgreSQL

## What To Do Next

Use one of these commands:

`/cf-sync-dashboard` refreshes or diagnoses the local dashboard mirror.

`/cf-slices` shows functional slices, owners, statuses, blockers, evidence, and next actions.

`/cf-vision <requirement-document>` starts or resumes Visioner from a requirement document.

## Dashboard Contract

This file is generated from local runtime files. It must not invent task rows. If PostgreSQL is configured and disagrees with this file, PostgreSQL wins after sync. If PostgreSQL is not configured, files are the active runtime source and queued events can be pushed later.
