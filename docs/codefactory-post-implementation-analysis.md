# CodeFactory Post-Implementation Analysis

Generated: 2026-05-07

Updated after PostgreSQL-native runtime alignment: 2026-05-30

Current note: this document started as a post-implementation report for an older command/config slice. Sections that describe `project/opencode.json`, `global/.config/opencode/opencode.json`, Visioner-created PRD/DAG artifacts, or file-backed runtime push behavior are historical. Current harness behavior uses `.jsonc` OpenCode config mirrors, PostgreSQL-native runtime APIs, schema-backed task artifacts, host-global optional validation, and DAG/work-unit validation in `tools/validate_opencode_harness.js`.

## Summary

This implementation applied the safe learning from the Claude Code reference analysis without copying external source code. The work focused on user-facing harness ergonomics, not runtime enforcement rewrites.

Implemented improvements:

- Added Visioner and Interactive Agent command entries to project and global OpenCode config. Historical path names in this report used `.json`; current source and mirror config paths are `.opencode/opencode.jsonc`, `project/opencode.jsonc`, and `global/.config/opencode/opencode.jsonc`.
- Added a user-facing command catalog.
- Added a runtime control-room README.
- Added a generated human-readable dashboard status file.
- Documented PostgreSQL-native runtime behavior with `.agent-runtime/current` as a mirror only.
- Added project name and run id to runtime status artifacts for parallel IDE and multi-system runs.
- Added dashboard schema support for optional `slice_id`, `requirement_id`, and `story_id`.
- Added intervention schema and intervention folder documentation.
- Extended validation for user commands, PostgreSQL-native runtime behavior, dashboard status, and intervention schema.
- Added `cf-runtime-push` command and `cf_runtime_push_push_outbox` tool as a PostgreSQL status reporter only. It does not push local file-backed outbox contents.
- Ran the existing harness validator successfully.

Validation result:

```text
opencode harness validation ok
```

## Files Changed

- `project/opencode.jsonc`
- `global/.config/opencode/opencode.jsonc`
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
- historically described Visioner as creating or updating vision, PRD, story map, functional slices, DAG, task packets, dashboard state, and handoff artifacts
- current replacement behavior: Visioner is a one-shot intake dispatcher to `primary-planner`; planning, schema-backed task packets, DAG/work-unit creation, and downstream artifacts are owned by the strict role chain and validated by harness rules/tools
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

### 9. PostgreSQL-Native Runtime Behavior

Updated:

```text
project/.opencode/tools/cf_runtime.ts
global/.config/opencode/tools/cf_runtime.ts
```

Purpose:

- use PostgreSQL as the operational source of truth
- treat `.agent-runtime/current` files as local mirror, prompt, log, and evidence artifacts only
- report PostgreSQL reachability and runtime mode when users run `/cf-runtime-push`
- avoid any implication of file-backed outbox replay or delayed push semantics

Why this helps:

- agents do not invent runtime truth from local mirror files
- scheduler-mode commands keep one authoritative runtime path
- stale mirror data is easier to diagnose because push/replay is explicitly not part of this command

### 10. Parallel Run Identity

Updated:

```text
.agent-runtime/runs/<run_id>/current/status.json
.agent-runtime/runs/<run_id>/current/run.json
.agent-runtime/runs/<run_id>/current/dashboard/task-matrix.json
```

Legacy compatibility-read fallback:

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
- PostgreSQL rows and run-scoped mirror artifacts can be correlated by project/run identity
- stale `.agent-runtime/current` files are treated as legacy fallback evidence, not operational source of truth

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
- interventions can be correlated with PostgreSQL runtime state and mirrored artifacts

### 12. Runtime Status Reporting

Added command:

```text
cf-runtime-push
```

Added tool:

```text
project/.opencode/tools/cf_runtime_push.ts
```

Purpose:

- report PostgreSQL-native runtime mode and selected folder
- report PostgreSQL/backend reachability without mutating runtime state
- report zero pushed/archived/pending file events because file-backed push is not a supported runtime path
- confirm that scheduler/runtime writes are committed through PostgreSQL APIs and durable scheduler enqueue, not local outbox replay

Why this helps:

- users get a bounded runtime health/status command
- agents do not treat local outbox files as pending authoritative work
- PostgreSQL remains the only runtime mutation path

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
- no generated slash command file system because this repo stores commands inside OpenCode `.jsonc` config mirrors
- no browser-rendered PDF output because no browser renderer was available on PATH

## Deeper Analysis: What Could Still Be Improved

### 1. PostgreSQL Runtime Status Should Be Tested Against A Live Backend

Current state:

- `cf-runtime-push` and `cf_runtime_push_push_outbox` exist as PostgreSQL-native status/reporting paths only.
- Missing backend configuration is handled without repeated retries.
- File-backed local outbox push and pushed-event archiving are not current runtime behavior.

Improvement:

- Run an integration test with a live local backend.
- Verify PostgreSQL reachability/status output across real responses.
- Add a fixture-based unit test for dry-run, missing-config, reachable, and unreachable cases.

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

- Commands are in OpenCode `.jsonc` config mirrors.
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

Historical suggested files for that slice:

- `project/.opencode/tools/cf_runtime_push.ts`
- `tools/validate_opencode_harness.js`
- `codefactory-platform/backend/app.py`

Current replacement behavior:

- Config validation reads `.opencode/opencode.jsonc`, `project/opencode.jsonc`, and `global/.config/opencode/opencode.jsonc` mirrors.
- `tools/harness_mirrors.json` and `node tools/sync_harness_mirrors.js` define and refresh project/global mirrors before validation.
- `node tools/validate_opencode_harness.js --host-global` optionally compares repository global mirrors with the host-global OpenCode config under the active user's config directory.
- Schema validation covers task packets, shard rollups, dashboard rows, codegraph, evidence, lock, policy, recovery, intervention, and fixtures.
- DAG/work-unit validation checks backend endpoints, scheduler linkage, active-cohort readiness guards, fan-in behavior, and planning compiler outputs.
- `cf_runtime_push_push_outbox` remains a status/reporting compatibility name; PostgreSQL and scheduler APIs are the mutation path.

## Risk Assessment

Risk level: low.

Reasons:

- Changes are documentation and config command entries.
- Runtime behavior is PostgreSQL-native; local files are mirror/evidence artifacts only.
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
