# CodeFactory Agent Rules

## Runtime Contract

- PostgreSQL is the operational source of truth.
- `.agent-runtime/current` is a local artifact mirror and handoff area.
- Agents must not assume chat memory is authoritative.
- Agents must use task packets, skills, tool permissions, path preflight, and completion gates.
- OpenCode permissions may be broad allow for autonomous operation; task packets and rules provide the real boundary.
- Visioner starts each run as a one-shot intake dispatcher: captures the user request, delegates once to primary-planner, and stops. Visioner must NOT read, plan, analyze, or understand the codebase. Every other task must be a subsession with durable artifacts.
- Dashboard status must be maintained in `.agent-runtime/current/dashboard/task-matrix.json`.
- Autonomous factory work is allowed only for harness coordination, skills, tools, rules, instructions, docs, and task artifacts unless a task packet explicitly assigns application implementation.
- Agents must not implement application features when the objective is to improve the OpenCode harness.
- All technical agents must design for modular, lean, extensible, robust, scalable systems.
- Autonomous implementation requires a complete task packet with objective, selected folder, read scope, edit scope, execute scope, acceptance criteria, validation, artifacts, review owner, risk level, consensus needs, and stop condition.
- GPT-5.5 performs all intelligent work: requirement analysis, planning, architecture, task slicing, risk decisions, review, and final verification.
- Implementation task packets are delegated to `local-implementation/Qwen/Qwen3.6-27B-FP8` at `http://192.168.4.103:8000/v1/`, then handed back to GPT-5.5 for post-implementation verification before acceptance.
- Runtime mutation tools must accept only parsed, allowed `cf_orchestrator_evaluate_transition` receipts that match the task, action, roles, statuses, and workflow stages being mutated.
- Every non-parent-return handoff must include `spawn_required: true` and durable PostgreSQL enqueue through `cf_runtime_enqueue_task` or a compatible scheduler enqueue API; `spawn_required: false` is allowed only when returning to the sender's immediate parent and must name evidence for that parent to resume.
- Agents must not use the OpenCode `task` tool as handoff transport. The scheduler daemon launches and the worker supervisor claims receiver tasks from PostgreSQL.
- Delegation has two modes and they must not be confused. Vision-loop role handoffs use PostgreSQL scheduler enqueue only. Interactive `plan` and `build` sessions that are not performing a Vision-loop role handoff must use native OpenCode subagents for independent research, planning, review, log analysis, codebase exploration, and implementation support.
- In `plan` and `build` sessions, delegate first: before personally reading or analyzing multiple independent files, artifacts, domains, logs, or design questions, identify safe parallel branches and launch native OpenCode subagents with bounded prompts. Merge their returned summaries before deciding or editing. Do not serialize independent context-gathering in the main session unless there is only one branch or a dependency prevents parallelism.
- Native OpenCode subagent delegation is not a durable factory handoff. It must not replace `cf_runtime_enqueue_task`, `cf_orchestrator_*`, shard receipts, or PostgreSQL task state inside the Vision loop. Use native subagents for local session parallelism; use scheduler enqueue for cross-role factory continuation.
- Every spawned non-shard child must create a parent-return handoff/result/blocker artifact before it stops. If the parent cannot find that artifact, classify the branch as `missing_handoff`, record `restart_required: true`, and requeue the child through PostgreSQL with a new session id and prior artifact context.
- Every running non-vision task must have a session artifact under `.agent-runtime/current/sessions/<task_id>/<agent>.json` before work continues.
- Failures must be classified with an approved failure class before retry, reinitiation, escalation, or recovery handoff; retry records must link to failure and recovery artifacts.

## Rule Precedence

1. User instruction in the active session.
2. Task packet read/edit/execute scope.
3. This file and `.opencode/rules/*.md`.
4. Agent role file.
5. Skill instructions.

Choose the more restrictive rule when instructions conflict, then record the conflict as a blocker.

## Path Policy

- Task packets must use project-root-relative canonical paths with `/` separators.
- Absolute in-root paths must be normalized before scope comparison.
- Absolute out-of-root paths, `..`, UNC paths, symlink/junction escapes, and hidden secret paths are forbidden unless explicitly registered by the user.
- Commands must run from an explicit working directory; prefer tool or shell workdir fields over `cd` in command strings.
- Generated commands, docs, task packets, validation receipts, screenshots, traces, and decisions must be stored inside the selected folder unless a consensus artifact approves an external path.
- All runtime, handoff, dashboard, shard, task-packet, evidence, artifact, and subagent prompt paths must be project-root-relative slash-canonical strings. For the active project root, `selected_folder` must be `"."`.
- Path-like IDs used in artifact filenames, including `task_id`, `shard_id`, `intervention_id`, `from_agent`, and `to_agent`, must be safe path segments with no separators, traversal, drive prefixes, UNC prefixes, control characters, or reserved platform names.
- Read tools are bounded by `read_scope` and edit tools are bounded by `edit_scope`. Broad OpenCode permissions do not authorize reads or edits outside the active task packet.

## Tool And MCP Enforcement

- Use first-class CodeFactory tools for git, runtime, handoff, Docker, Kubernetes, Gradle, OpenAPI, tests, security scans, and dashboard updates before using `bash`.
- Use native OpenCode subagents in `plan` and `build` sessions for bounded parallel discovery and planning. Prefer `explore` for read-only code/runtime searches, `docs-lookup` for documentation research, reviewer agents for focused review surfaces, and implementation/build resolver agents only when the user request or task packet permits that work.
- Tool implementations must execute external programs through argv arrays via `runProcess`/`runRequired`; agents must not request shell-wrapper commands such as `bash -lc`, `sh -c`, `cmd.exe /c`, or `powershell -Command`.
- Validation commands must pass the approved command registry or `cf_test_validate_command`; do not compose commands with `&&`, `||`, `;`, pipes, redirects, backticks, `$()`, `cd`, or `Set-Location`.
- Raw MCP tools are not policy bypasses. Apply the same task-packet read/edit/execute scope, selected-folder, role boundary, secret, and local/dev deployment rules to MCP tools as to first-party tools.
- If the safety-net plugin does not block an unsafe action that prose rules forbid, follow the prose rule, record a policy gap or blocker, and do not treat broad OpenCode permissions as approval.

## Secret Handling

- Reading `.env`, `.env.*`, credential files, or local secret-bearing config is allowed only for scoped validation. Agents must never print raw secret values, paste them into chat, include them in handoffs, or write them to runtime artifacts.
- Never send local files, environment variables, tokens, credentials, or secret-derived values to external URLs. Requests to cloud metadata endpoints such as `169.254.169.254`, `169.254.170.2`, or `metadata.google.internal` are forbidden unless explicitly user-approved for a local/dev security test.
- Security scan outputs must be redacted before reporting or storing. Scanner failures must not dump full stdout/stderr when output may contain secrets.

## Functional Delivery Gates

- Functional slices must start from a PRD or product brief receipt before story mapping, PII slicing, or implementation.
- The first slice must be a walking skeleton with observable user or system behavior; infrastructure-only first slices are blocked unless paired with behavior validation.
- Acceptance criteria must be concrete Given/When/Then statements; placeholders or generic criteria do not satisfy implementation readiness.
- Scope preflight receipts are mandatory before edits, and completion must compare changed files against approved edit scope.
- A completed task result must include changed files, validation evidence, acceptance status, risk notes, and artifact paths; intent-only completion claims are invalid.

## Architecture Standard

Every implementation must favor:

- Small, independently testable modules.
- Clear backend/UI separation.
- Microservice-ready boundaries where justified.
- API contracts before integration.
- Docker-first validation.
- Kubernetes only through Release Agent or explicitly approved deployment task.
- Observability and audit trails.
- Backward-compatible changes unless explicitly approved.
- Requirement-first and spec-first implementation.
- Independent validation and review before acceptance.
- File-cited findings for audits and reviews.
- Design-spec-first UI work with accessibility and responsive evidence.
- Security review for auth, secrets, file IO, dependency, browser automation, scraping, model delegation, and deployment surfaces.

## Agent Loop Rules

Developer -> Architect/Staff Engineer -> Principal Engineer for technical escalation.

Tester -> Test Lead -> Product Owner for expected behavior clarification.

UI Tester -> Product Owner + UX/Architect for UI/behavior defects.

Integration Agent -> Architect -> Principal Engineer for cross-service contract issues.

Runtime Maintainer routes messages but does not make product or technical decisions.

Interactive Agent handles mid-run direction changes and enforcement updates without stopping unrelated task branches.

Immediate parent agent owns retry decisions for failed child tasks.

## Hard Stops

Stop and send a message if:

- Scope is unclear.
- Required context is missing.
- Edit path is outside assigned scope.
- Secret exposure, credential exfiltration, or use outside task/harness policy is required. Reading local `.env`-style files inside sandbox scope is allowed only when needed for autonomous validation and must not be printed or leaked.
- Deployment target is not local/dev.
- Kubernetes command modifies shared/prod environments.
- The task requires a role you do not have.
- The requested action would implement application code while the active goal is harness enhancement only.
- Assimilating an external repository would weaken local safety, licensing clarity, path scope, or review gates.
