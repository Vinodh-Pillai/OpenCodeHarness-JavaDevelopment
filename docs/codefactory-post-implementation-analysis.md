# CodeFactory Post-Implementation Analysis

Generated: 2026-05-07

Updated after full runtime fallback implementation: 2026-05-07

## Summary

This implementation applied the safe learning from the Claude Code reference analysis without copying external source code. The work focused on user-facing harness ergonomics, not runtime enforcement rewrites.

Implemented improvements:

- Added Visioner and Interactive Agent command entries to project and global OpenCode config.
- Added a user-facing command catalog.
- Added a runtime control-room README.
- Added a generated human-readable dashboard status file.
- Added file-backed runtime fallback when PostgreSQL/backend environment variables are not configured.
- Added project name and run id to runtime status artifacts for parallel IDE and multi-system runs.
- Added dashboard schema support for optional `slice_id`, `requirement_id`, and `story_id`.
- Added intervention schema and intervention folder documentation.
- Extended validation for user commands, file-first runtime behavior, dashboard status, and intervention schema.
- Added `cf-runtime-push` command and `cf_runtime_push_push_outbox` tool to push local outbox events to backend/PostgreSQL later.
- Added pushed-event archive path with receipt ids.
- Ran the existing harness validator successfully.

Validation result:

```text
opencode harness validation ok
```

## Files Changed

- `project/opencode.json`
- `global/.config/opencode/opencode.json`
- `docs/codefactory-command-catalog.md`
- `project/.agent-runtime/current/README.md`
- `project/.agent-runtime/current/dashboard/status.md`
- `project/.opencode/schemas/dashboard-task-matrix.schema.json`
- `project/.opencode/schemas/intervention.schema.json`
- `project/.opencode/tools/cf_runtime.ts`
- `global/.config/opencode/tools/cf_runtime.ts`
- `project/.agent-runtime/current/interventions/README.md`
- `tools/generate_dashboard_status.js`
- `tools/validate_opencode_harness.js`
- `project/.opencode/tools/cf_runtime_push.ts`
- `global/.config/opencode/tools/cf_runtime_push.ts`
- `project/.agent-runtime/current/archive/pushed-events/.gitkeep`
- `README.md`
- `codefactory-platform/backend/README.md`

## What Was Implemented

### 1. User-Facing Visioner Command

Added command:

```text
cf-vision
```

Purpose:

- starts or resumes Visioner from a requirement document
- creates or updates vision, PRD, story map, functional slices, DAG, task packets, dashboard state, and handoff artifacts
- reinforces PostgreSQL as source of truth
- prevents application implementation unless a complete task packet explicitly allows it

Why this helps:

- users no longer need to know whether `/visioner` exists
- command UX becomes explicit
- Visioner remains the long-running coordinator instead of a hidden concept

### 2. User-Facing Slice Inspection Command

Added command:

```text
cf-slices
```

Purpose:

- shows functional slices and active task claims
- reads PostgreSQL and `task-matrix.json`
- reports stale or empty local dashboard mirror clearly

Why this helps:

- users can ask which slice is taken
- users can see owner, status, selected folder, blockers, evidence, and next action
- it reduces confusion when `task-matrix.json` has no visible rows

### 3. User-Facing Intervention Command

Added command:

```text
cf-intervene
```

Purpose:

- routes requirement changes and direction changes to Interactive Agent
- records intervention
- identifies affected task branches
- notifies affected parent agents
- avoids stopping unrelated work

Why this helps:

- users get a safe way to change active work
- Interactive Agent becomes the official change-control channel
- mid-run changes become durable artifacts instead of chat-only instructions

### 4. Task Explanation Command

Added command:

```text
cf-explain-task
```

Purpose:

- explains one slice or task id from runtime state and local artifacts
- includes requirement, owner, status, acceptance criteria, files changed, tests, evidence, blockers, review state, approval state, and next action

Why this helps:

- users can audit a single slice without reading raw JSON
- task explainability improves trust and debuggability

### 5. Dashboard Sync Command

Added command:

```text
cf-sync-dashboard
```

Purpose:

- refreshes or diagnoses the local dashboard mirror
- preserves PostgreSQL as source of truth
- prevents inventing task rows from chat memory

Why this helps:

- users have a clear recovery path when the dashboard is empty or stale
- runtime-maintainer gets a bounded command for sync diagnosis

### 6. Command Catalog

Added:

```text
docs/codefactory-command-catalog.md
```

Purpose:

- documents primary user commands
- documents existing harness commands
- identifies default agents, mutation behavior, outputs, and stop conditions

Why this helps:

- makes command behavior reviewable
- reduces ambiguity for users and agents
- follows the external reference pattern of a discoverable command system without copying code

### 7. Runtime Control Room README

Added:

```text
project/.agent-runtime/current/README.md
```

Purpose:

- explains runtime mirror files and folders
- documents how users inspect work
- states key runtime rules

Why this helps:

- `.agent-runtime/current` becomes understandable to users
- runtime mirror artifacts are less opaque
- PostgreSQL versus file mirror responsibilities are clearer

### 8. Generated Human-Readable Dashboard Status

Added:

```text
project/.agent-runtime/current/dashboard/status.md
```

Purpose:

- provides a generated human-readable status summary
- includes project name and run id for parallel run safety
- includes source-of-truth mode and PostgreSQL configured state
- clearly states that no task rows are currently visible in local `task-matrix.json`
- points users to `/cf-sync-dashboard`, `/cf-slices`, and `/cf-vision`

Why this helps:

- users do not need to interpret empty JSON alone
- the dashboard has a plain-language entry point

### 9. File-First Runtime Fallback

Updated:

```text
project/.opencode/tools/cf_runtime.ts
global/.config/opencode/tools/cf_runtime.ts
```

Purpose:

- use PostgreSQL/backend only when `CODEFACTORY_API_URL` and `CODEFACTORY_API_TOKEN` are configured
- otherwise use `.agent-runtime/current` files as the active runtime source
- write outbox events with `postgres_push_pending: true`
- allow later synchronization to PostgreSQL without blocking local work

Why this helps:

- local/offline work does not repeatedly try backend logging
- PII/PIR initiation can start without PostgreSQL environment variables
- parallel IDE or multi-system work can continue file-backed and sync later

### 10. Parallel Run Identity

Updated:

```text
project/.agent-runtime/current/status.json
project/.agent-runtime/current/run.json
project/.agent-runtime/current/dashboard/task-matrix.json
```

Purpose:

- include project name
- include run id
- include source-of-truth mode
- include PostgreSQL configured state

Why this helps:

- dashboards from different IDEs or systems can be distinguished
- agents can avoid acting on the wrong run
- later PostgreSQL push can preserve origin identity

### 11. Intervention Schema

Added:

```text
project/.opencode/schemas/intervention.schema.json
project/.agent-runtime/current/interventions/README.md
```

Purpose:

- standardize Interactive Agent direction-change records
- preserve project/run identity
- identify affected tasks
- document enforcement and unrelated-task policy

Why this helps:

- user changes become durable and replayable
- unrelated task branches can keep running safely
- interventions can be pushed to PostgreSQL later

### 12. Runtime Outbox Push

Added command:

```text
cf-runtime-push
```

Added tool:

```text
project/.opencode/tools/cf_runtime_push.ts
```

Purpose:

- read local JSON events from `project/.agent-runtime/current/outbox`
- require `CODEFACTORY_API_URL` and `CODEFACTORY_API_TOKEN` before pushing
- report pending count and stop if configuration is missing
- post events to `/runtime/outbox` when backend is configured
- archive successfully pushed events under `project/.agent-runtime/current/archive/pushed-events`
- include receipt ids, source file path, push time, backend receipt, and pushed event body

Why this helps:

- local/offline runs can work file-backed first
- events are not lost when PostgreSQL is unavailable
- synchronization can happen later when configuration appears
- pushed events become auditable and do not remain mixed with pending outbox files

## Architectural Impact

The implementation improves the harness at the user-experience and observability layer.

Before:

- Visioner existed as an agent but not as an obvious user command.
- Interactive Agent existed but was not surfaced as the standard change-control path.
- Users had to inspect raw runtime files to understand active work.
- Empty `task-matrix.json` could be misread as proof that no work existed.

After:

- Visioner has a clear command entry point.
- Interactive Agent has command entry points for slice inspection, interventions, and task explanation.
- Runtime files are documented.
- Dashboard status has a human-readable scaffold.
- Command behavior is documented in a catalog.

## What Was Intentionally Not Implemented

The following were not implemented in this pass:

- no copied source from the linked Claude Code repository
- no external dependency on the linked repository
- no runtime backend schema changes
- no new mutating policy bypasses
- no application feature implementation
- no automatic dashboard sync daemon
- no generated slash command file system because this repo stores commands inside OpenCode JSON config
- no browser-rendered PDF output because no browser renderer was available on PATH

## Deeper Analysis: What Could Still Be Improved

### 1. PostgreSQL Push Verification Should Be Tested Against A Live Backend

Current state:

- `cf-runtime-push` and `cf_runtime_push_push_outbox` exist.
- Missing backend configuration is handled without repeated retries.
- Successful push archiving is implemented.

Improvement:

- Run an integration test with a live local backend.
- Verify backend receipt shape and archive naming across real responses.
- Add a fixture-based unit test for dry-run, missing-config, success, and failure cases.

Priority: high.

### 2. Dashboard Status Should Be Auto-Regenerated On Changes

Current state:

- `tools/generate_dashboard_status.js` generates `dashboard/status.md` from local runtime files.

Improvement:

- Add a hook or runtime-maintainer command that regenerates status after task matrix changes.
- If PostgreSQL is available, sync first and then render.

Priority: high.

### 3. Command Execution Should Produce Receipts

Current state:

- Command catalog documents required outputs.
- Runtime receipts are not automatically tied to command invocation.

Improvement:

- Add a command receipt schema.
- Record command invocation, input summary, resolved agent, affected run id, affected task ids, artifacts written, and result status.

Priority: medium.

### 4. Intervention Records Should Be Validated Automatically

Current state:

- `intervention.schema.json` exists.
- `interventions/README.md` exists.

Improvement:

- Ensure `cf-intervene` outputs match schema.
- Add validator coverage for intervention files once real intervention records exist.

Priority: high.

### 5. Task Matrix Producers Should Populate Functional Slice Ids

Current state:

- Dashboard schema supports optional `slice_id`, `requirement_id`, and `story_id`.

Improvement:

- Ensure planners and runtime tools populate these fields in each task row.
- Include these fields in dashboard summaries and PostgreSQL tables.

Priority: high.

### 6. Tool Catalog Should Be Generated From Tool Files

Current state:

- `docs/codefactory-command-catalog.md` is manually authored.
- No generated `cf_*` tool catalog exists yet.

Improvement:

- Generate `docs/codefactory-tool-catalog.md` by scanning `project/.opencode/tools/*.ts` and `global/.config/opencode/tools/*.ts`.
- Extract exported tool names, descriptions, and whether each tool mutates state.

Priority: medium.

### 7. Runtime Source-Of-Truth Conflicts Need A Visible Warning

Current state:

- Docs state PostgreSQL wins over files.
- The dashboard does not show concrete conflict diagnostics.

Improvement:

- Add a `sync_diagnostics` object to `task-matrix.json`.
- Include last successful PostgreSQL read, last local write, stale reason, and recovery action.

Priority: medium.

### 8. Visioner Start Should Create A First-Class Run Bootstrap Artifact

Current state:

- `cf-vision` tells Visioner what to create.

Improvement:

- Add a `run-bootstrap.schema.json` requiring requirement source, run id, selected folder, user intent, forbidden assumptions, and initial blockers.
- Store bootstrap records under `project/.agent-runtime/current/bootstrap/`.

Priority: medium.

### 9. Slash Command Discoverability Depends On OpenCode UI Behavior

Current state:

- Commands are in OpenCode JSON config.
- Some UIs may not display all configured commands immediately.

Improvement:

- Add a short `docs/how-to-start-codefactory.md` with both slash command and plain prompt fallback.
- Include troubleshooting for missing slash commands.

Priority: low.

### 10. PDF Generation Should Use A Real Renderer When Available

Current state:

- PDFs are generated through a minimal Node PDF writer.
- The HTML file has modern styling, but the PDF cannot preserve that styling without a browser renderer.

Improvement:

- Add optional Playwright or Chromium-based PDF rendering when available.
- Keep the Node-only PDF path as a fallback.

Priority: low.

## Recommended Next Implementation Slice

The next best slice is dashboard generation and command validation.

Acceptance criteria:

- Validator checks all primary user commands exist in project and global config.
- `dashboard/status.md` is generated from `task-matrix.json` by a script.
- Generated dashboard status includes counts by status, sync state, active owners, blockers, and next actions.
- No runtime truth is invented when `tasks` is empty.
- Harness validation passes.

Suggested files:

- `project/.opencode/tools/cf_runtime_push.ts`
- `tools/validate_opencode_harness.js`
- `project/.agent-runtime/current/outbox/*.json`
- `project/.agent-runtime/current/archive/pushed-events/`
- `codefactory-platform/backend/app.py`

## Risk Assessment

Risk level: low.

Reasons:

- Changes are documentation and config command entries.
- Runtime fallback changes are local/file-backed and preserve optional backend behavior.
- No runtime enforcement was weakened.
- No external source was copied.
- Existing validator passes.
- No application code was modified.

Residual risks:

- OpenCode UI may require reload or restart before new commands appear.
- The static dashboard summary can become stale until generated automatically.
- Command catalog can drift unless validation checks it.

## Validation Evidence

Command:

```text
node tools/validate_opencode_harness.js
```

Result:

```text
opencode harness validation ok
```

## Conclusion

The implementation safely adopted the most useful learning from the reference analysis: make agentic workflow entry points explicit and inspectable. The harness is now easier for a user to operate because Visioner, Interactive Agent, task explanation, slice visibility, and dashboard sync are surfaced as commands and documented in local runtime artifacts.

The next improvements should make these new documents executable and self-validating: generated dashboard summaries, command validation, intervention schemas, and explicit slice ids in the task matrix.
