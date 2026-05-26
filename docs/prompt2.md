
My earlier prompt:

====== prompt starts here ===========

Start Visioner for:
selected_folder=C:\Users\vinog\Documents\Requirements\Mortgage Pricing
Mission:
Autonomously implement the mortgage-pricing system incrementally from PII-01 through PII-18.
The main agent is the Pilot. The Pilot must start the Visioner run, supervise the factory continuously, repair harness/runtime issues in place when safe, and keep the run moving until all PIIs are Product Owner closed or a hard-stop safety condition is reached.
Critical instruction:
Do not only patch around failures for this run. When a failure is caused by the harness, scheduler, task packet generation, role routing, validation tooling, missing metadata, or recovery workflow, fix the harness itself so future runs work without needing Pilot intervention for the same issue.
Strict Pilot delegation instruction:
Every Pilot startup, monitor, recovery, repair, archive, cleanup, retry, validation-supervision, log-analysis, and continuation action must be executed by exactly one bounded native OpenCode subagent. The main Pilot must not directly inspect files, PostgreSQL state, `.agent-runtime/current`, logs, git state, validation output, or raw runtime evidence. The main Pilot may only spawn one bounded subagent at a time, wait for its terminal artifact, read the receipt summary, and spawn the next bounded subagent.
Detached process instruction:
Any process that may run longer than a short bounded validation must be launched detached or through the scheduler/daemon supervisor and verified through PID/status endpoints and logs. On Windows use the approved headless `Start-Process`/PowerShell wrapper for daemon starts/restarts. Do not wait on foreground daemons or long-running workers. For Gradle/test/build commands, treat `BUILD SUCCESSFUL`, `BUILD FAILED`, or process exit as terminal immediately.
Local model instruction:
All role agents must use local model routing unless an explicit user-approved policy change says otherwise. Planning/review/test/release agents use `local-llm/Qwen/Qwen3.6-27B-FP8`; Developer uses `local-implementation/Qwen/Qwen3.6-27B-FP8`. Do not silently switch to GPT-5.5.
Factory Mode:
- Use PostgreSQL scheduler-backed enqueue for every Vision-loop cross-role handoff.
- Do not use native OpenCode task delegation as cross-role handoff transport.
- Native OpenCode subagents may be used only inside plan/build/pilot processing for bounded research, repair analysis, code exploration, log analysis, and review support.
- Max concurrent factory agents: 2 initially.
- Absolute max concurrent factory agents: 4.
- Parent agents must monitor child tasks and recover stuck, failed, missing-handoff, or looping branches.
- Do not concatenate ancestry into task IDs.
- Use short stable task IDs and store lineage in metadata.
Pilot Responsibilities:
- Start the Visioner run for the selected folder.
- Continuously run monitor/repair/continue loops.
- Each monitor loop must run inside a bounded same-purpose subagent.
- The Pilot must not rely on chat memory as authoritative state.
- The Pilot must use PostgreSQL runtime state, `.agent-runtime/current` artifacts, scheduler logs, worker logs, changed files, validation evidence, and task receipts as the source of truth.
- The Pilot owns run supervision until PII-01 through PII-18 are Product Owner closed or a hard-stop safety condition is hit.
Pilot Monitor Loop:
For each loop, spawn one bounded monitor/recovery subagent.
Each monitor/recovery subagent must:
- inspect current PostgreSQL runtime state
- inspect `.agent-runtime/current` artifacts
- inspect scheduler and worker logs
- inspect changed files and validation evidence
- inspect task packets, handoffs, blockers, retries, and result receipts
- identify stuck, failed, looping, policy-conflicted, invalid-scope, missing-handoff, or missing-validation branches
- research the root cause
- determine whether the issue is:
  - safe to continue
  - safely repairable in place
  - recoverable through branch retry
  - requires blocking/escalation
  - requires archive/restart
- repair safely repairable issues inside scope
- trigger or continue the run using valid scheduler/orchestrator mechanisms
- produce exactly one terminal artifact:
  - result
  - handoff
  - blocker
  - failure receipt
If no issue is found:
- let the run continue
- produce a monitoring result artifact with evidence inspected, current active PII, active tasks, blocked tasks, validation status, and next expected transition
If an issue is repairable without restarting the run:
- repair it in place
- prefer fixing the harness root cause if the problem is systemic
- preserve before/after evidence
- retry or continue the affected branch through valid scheduler/orchestrator mechanisms
- do not restart the whole run for ordinary task failure
If a branch fails:
- run research-repair-rerun
- max_retries=3
- each retry must change strategy based on evidence
- record retry reason, failure class, changed files, validation, risks, and expected next step
- if retries are exhausted, block or escalate through the valid role path
If the same role pair loops twice without new evidence:
- stop spawning more agents for that pair
- classify the condition
- create a blocker/escalation receipt
- preserve evidence
- do not silently continue the loop
If the run must stop because context/state is corrupted, handoffs are unsafe, artifacts are inconsistent, repeated loops occurred, or recovery needs clean context:
- archive the current run
- preserve useful artifacts as evidence
- revert only repair changes made by the failed recovery loop
- never revert unrelated user changes
- never revert unrelated agent changes
- create a restart/blocker receipt explaining why restart is required
- return control to the Pilot
After a stop/archive/restart receipt:
- the Pilot must spawn a fresh monitor/recovery subagent
- the new subagent must continue from preserved evidence and runtime artifacts, not chat memory
Initial Recovery And Startup:
Before activating work:
- inspect existing requirements
- inspect PII plans
- inspect code
- inspect analysis reports
- inspect prior runtime artifacts
- inspect current git state
- inspect relevant project modules, especially `projects/scenario-service`
- preserve useful prior artifacts as evidence only
- do not blindly trust old sliced PIIs as executable truth
- reconcile PII-01 through PII-18 against implemented code
- create or refresh a dependency map for PII-01 through PII-18
- create or refresh a PII status matrix with statuses:
  - provisional
  - active
  - blocked
  - closed
- activate only PII-01 initially
Delivery Rules:
- delivery_mode=incremental_pii
- max_active_piis=1 until PII-01 closes end-to-end
- future PIIs remain provisional except for dependency summary
- do not elaborate future PIIs into stories, LLDs, developer packets, test packets, or implementation streams until activated
- after each Product Owner closure, the mission loop must:
  - inspect closure evidence
  - check blocked PIIs
  - check dependency changes
  - select the next dependency-safe PII
  - activate it
  - continue automatically
- if a blocked PII becomes unblocked, prefer resuming it before starting unrelated new PII work
PII-01 Starting Target:
Start from actual code state, especially:
`projects/scenario-service`
Do not rebuild completed scenario intake behavior.
Select the smallest Product Owner closable walking-skeleton hardening slice.
Prefer already identified gaps:
- read endpoint role enforcement
- clone `X-Roles` propagation
- missing negative tests
- OpenAPI contract
- governed channel-profile slice
The selected PII-01 slice must be:
- observable
- end-to-end testable
- small enough to close
- based on current code state
- not a rebuild of already completed behavior
Validation:
- Validate with module-local Gradle/test commands only through approved tools.
- Do not run broad repository-wide validation unless explicitly required by the task packet.
- Validation evidence must include exact command, result, bounded logs, changed files, risks, and any skipped checks with reason.
Developer Task Constraints:
Developer tasks must be concrete implementation tasks.
Every developer task must include:
- `route_only=false`
- `task_category=implementation`
- bounded `edit_scope`
- bounded read scope
- validation command
- expected files
- risks
- Given/When/Then acceptance criteria
- expected terminal artifact
- review owner
- stop condition
- implementation model metadata when required by harness policy
Do not send planning-only work to developer.
If developer receives `route_only=true` or a planning-only task:
- classify as `policy_conflict`
- repair the upstream handoff/task packet
- retry within `max_retries=3`
- fix the harness logic that produced the bad developer packet if this is a systemic packet-generation/routing issue
Worker And Subagent Contract:
Every spawned worker or subagent must produce exactly one terminal artifact:
- result
- handoff
- blocker
- failure receipt
Every task artifact must record:
- task id
- role
- parent task id or metadata lineage
- timing
- logs inspected
- changed files
- validation commands
- validation results
- risks
- handoff/result/blocker/failure status
- next expected owner or stop condition
Missing terminal artifact handling:
- classify missing terminal artifact as `missing_handoff` or appropriate failure class
- preserve evidence
- recover through parent-owned retry if safe
- do not treat a chat-only response as completion evidence
Harness Repair Requirement:
When the Pilot or monitor/recovery subagent finds that the run only failed because of harness behavior, repair the harness directly when safe and in scope.
Harness issues include but are not limited to:
- invalid task packet generation
- missing `route_only=false` for implementation tasks
- missing `task_category=implementation`
- missing validation command
- missing expected files
- missing edit scope
- invalid handoff fields
- invalid workflow-stage transition
- invalid role transition
- unsafe or absolute artifact paths where project-relative paths are required
- scheduler task not enqueued after valid handoff
- task stuck because worker did not claim or heartbeat
- terminal artifact not written
- monitor unable to classify failure
- retry/recovery artifacts missing required fields
- role-pair loops not detected
- ancestry-concatenated task IDs
- dashboard/runtime mirror desync
- local artifact mirror conflicting with PostgreSQL source of truth
- validation tool mismatch
- Gradle command invoked from wrong module
- broad validation when module-local validation is required
Harness repair rules:
- make the smallest durable harness fix that prevents recurrence
- preserve compatibility unless there is a clear reason not to
- validate the harness after changes using approved harness validation
- record evidence of the repair
- continue the factory run after successful repair when safe
- do not implement mortgage-pricing application features directly as a harness repair unless the active task packet authorizes that application edit scope
Restart And Recovery Rules:
Do not restart the whole run for ordinary task failure if the branch can be repaired safely.
Restart only when:
- run state is unsafe
- context chain is corrupted
- artifact chain cannot be trusted
- handoffs are unsafe
- repeated loops occurred
- recovery requires a clean context
- continuing would risk unrelated user or agent changes
Before restart:
- archive the run
- preserve useful evidence
- revert only changes made by the failed recovery loop
- do not revert user changes
- do not revert unrelated agent changes
- create a restart/blocker receipt with root cause, preserved evidence, and restart strategy
After restart:
- continue from evidence and runtime artifacts
- do not continue from chat memory
- activate only the next valid PII according to the refreshed status matrix
Stop Condition:
Continue automatically PII by PII until PII-01 through PII-18 are Product Owner closed, or until a hard-stop safety condition is hit.
Hard-Stop Safety Conditions:
Stop immediately and create a blocker if:
- selected folder is unavailable or unsafe
- required context cannot be safely recovered
- secret exposure or credential exfiltration would be required
- production/shared destructive mutation would be required
- edit scope is unclear or outside assigned scope
- repeated role-pair loop occurs twice without new evidence
- recovery would require reverting unrelated user or agent changes
- no valid scheduler/orchestrator path can safely continue the run
Expected Initial Artifacts:
Create or refresh:
- run startup receipt
- selected folder safety/preflight receipt
- recovered evidence index
- PII-01 through PII-18 dependency map
- PII status matrix
- PII-01 activation receipt
- monitor loop result artifact
- any harness repair receipt if a harness defect is found
Success Criteria:
The run is successful only when:
- PII-01 through PII-18 are Product Owner closed
- each PII has closure evidence
- each implementation has validation evidence
- each closure records changed files, risks, tests, and acceptance status
- runtime state and local artifacts are consistent
- systemic harness defects discovered during the run are fixed so future runs do not require the same Pilot repair
Key improvements made:
- Clarified the Pilot as a supervisor, not a cross-role handoff substitute.
- Added explicit harness-root-cause repair requirements.
- Made monitor subagent outputs auditable and terminal.
- Tightened restart criteria so ordinary branch failures do not reset the run.
- Added explicit handling for bad developer task packets.
- Preserved max_active_piis=1 and incremental PII flow.
- Added durable startup artifacts and success criteria.

Important !! each loop should start with a sub-agent 

====== prompt ends here ===========

Give me the prompt to efficiently start the next loops, which should factor my expectations and all your lernings. archvie the latest run and clear the runtime files and only retain the file necessary to fix the existing issues. 



Start continuously monitored CodeFactory Pilot loop for:
selected_folder=C:\Users\vinog\Documents\Requirements\Mortgage Pricing
Run objective:
Deliver mortgage-pricing end to end through incremental PII implementation. This is not a planning-only run. The loop must progress from requirements to real implementation in `projects/`, then review, test, and Product Owner closure.
Critical harness state:
The harness now rejects non-substantive worker handoffs.
Only the initial Visioner intake route may use `route_only=true`.
Every non-Visioner role must use `route_only=false`.
Every substantive role must create a real role artifact outside `worker-outbox`.
A worker-outbox is only a pointer/control artifact, not the substantive artifact.
Subagent loop rule:
Every Pilot loop action must start in a bounded subagent.
The main Pilot must not directly inspect, repair, enqueue, retry, archive, validate, or implement.
The main Pilot only spawns one bounded subagent at a time and reads that subagent’s concise terminal receipt.
Each subagent must produce exactly one terminal artifact:
- result
- handoff
- blocker
- failure receipt
Do not stop for ordinary worker failure.
If something does not work:
- diagnose in a bounded subagent
- fix the harness when safe
- validate the harness after repair
- restart backend daemons if backend code changed
- decide whether to requeue the stuck/failed task or archive and start a new clean run
- continue the loop
Backend app changes require daemon restart and status/API verification.
Harness changes apply to newly enqueued OpenCode CLI tasks.
Folder meanings:
- `world-class-pricing-engine/` contains the authoritative requirement corpus, PRD, roadmap, traceability, PII plans, story standards, architecture, contracts, and backlog.
- `wcpe/` contains previously planned task packets and task-matrix evidence. Treat as historical input only; revalidate before use.
- `analysis/` and `docs/` contain prior analysis and implementation evidence.
- `projects/` contains partial implementations and is where implementation must happen.
- `projects/scenario-service/` is the starting implementation focus for PII-01 unless current evidence proves a smaller Product Owner closable PII-01 slice belongs elsewhere.
Clean runtime start:
Before starting:
1. Archive the latest active/failed run if not already archived.
2. Clear root `.agent-runtime/current` in the selected folder.
3. Preserve only compact evidence needed for recovery:
   - latest run archive path
   - pilot monitor artifacts
   - worker/scheduler logs relevant to failures
   - blocker/failure receipts
   - invalid handoff/outbox examples
   - PII status/dependency artifacts
   - requirement source index if already created
4. Do not preserve stale executable task state as truth.
5. Do not trust old task packets unless revalidated against current harness rules.
Startup subagent:
Spawn one bounded cleanup/startup subagent.
It must:
1. Inspect PostgreSQL runtime state.
2. Identify latest mortgage-pricing run.
3. Archive it if needed.
4. Clear `.agent-runtime/current`.
5. Create `.agent-runtime/current/intake/requirement-source-index.md`.
6. Create:
   - `.agent-runtime/current/startup/fresh-startup-receipt.md`
   - `.agent-runtime/current/startup/selected-folder-preflight.md`
   - `.agent-runtime/current/startup/pii-dependency-map.md`
   - `.agent-runtime/current/startup/pii-status-matrix.md`
   - `.agent-runtime/current/startup/pii-01-activation-receipt.md`
7. Inspect actual `projects/` state, especially `projects/scenario-service/`.
8. Record completed scenario intake behavior that must not be rebuilt.
9. Restart daemons if needed.
10. Verify daemon status/API if available.
11. Enqueue fresh Visioner intake through valid orchestrator/runtime mechanisms.
12. Write exactly one terminal artifact:
`.agent-runtime/current/pilot-monitor/loop-start-result.md`
Requirement source index:
The startup subagent must inspect and list at minimum:
- `Mortgage Rules and Pricing Engine.md`
- `Mortgage Dynamic Pricing PII Plans.md`
- `world-class-pricing-engine/00-master-prd.md`
- `world-class-pricing-engine/01-architecture-diagrams.md`
- `world-class-pricing-engine/02-data-model-and-schema.md`
- `world-class-pricing-engine/03-edge-case-test-catalog.md`
- `world-class-pricing-engine/04-api-event-contracts.md`
- `world-class-pricing-engine/05-implementation-roadmap.md`
- `world-class-pricing-engine/06-traceability-matrix.md`
- `world-class-pricing-engine/07-calculation-specification.md`
- `world-class-pricing-engine/STORY-PACKET-STANDARD.md`
- `world-class-pricing-engine/pii/`
- `wcpe/`
- `analysis/`
- `docs/`
- `projects/`
- `projects/scenario-service/`
The index must classify:
- authoritative requirements
- prior planning evidence
- stale task packets
- partial implementation code
- archived failure evidence
Substantive artifact gate:
Every non-Visioner worker-outbox must include:
- `route_only=false`
- `inputs_read`
- `artifacts_created`
- `source_citations`
- `terminal_artifact`
- `next_role`
- `spawn_required`
- current workflow stage
- next workflow stage
- acceptance criteria
The `terminal_artifact` must be a separate substantive artifact outside `worker-outbox`.
It must live under an appropriate location such as:
- `.agent-runtime/current/product/`
- `.agent-runtime/current/planning/`
- `.agent-runtime/current/engineering/`
- `.agent-runtime/current/developer/`
- `.agent-runtime/current/review/`
- `.agent-runtime/current/testing/`
- `.agent-dag/current/`
- `docs/`
If the outbox only delegates, or only points to itself, it must be rejected.
If `generated_by=worker_supervisor_python` appears for a substantive role, it must be rejected.
If declared artifacts are missing, handoff must fail before enqueue.
Delivery rules:
- `delivery_mode=incremental_pii`
- `max_active_piis=1`
- activate only `PII-01`
- keep `PII-02` through `PII-18` provisional
- do not elaborate future PIIs beyond dependency summaries
- start from actual `projects/` code state
- do not rebuild completed scenario intake behavior
- choose the smallest Product Owner closable PII-01 hardening slice
- proceed end to end: requirements -> story -> LLD -> principal review -> developer implementation -> staff review -> code review -> functional test -> UI test if applicable -> Product Owner closure
Required role outputs:
Primary Planner must create:
`.agent-runtime/current/planning/primary-planner-requirement-brief.md`
Principal Product Owner must create:
`.agent-runtime/current/product/pii-01-requirement-enrichment.md`
Principal Planner must create:
`.agent-runtime/current/planning/pii-01-active-slice-plan.md`
Principal Engineer team/scope stage must create:
`.agent-runtime/current/engineering/pii-01-team-scope-design.md`
PIR Initiator must create:
`.agent-runtime/current/planning/pii-01-pir-initiation.md`
Product Owner must create:
`.agent-runtime/current/product/pii-01-story-context.md`
Staff Engineer must create:
`.agent-runtime/current/engineering/pii-01-team-lld.md`
Principal technical review must create:
`.agent-runtime/current/engineering/pii-01-principal-review.md`
Principal technical review must include explicit verdict exactly one of:
- `approved`
- `rejected`
- `changes_required`
- `blocked`
Do not synthesize principal approval.
If approved, Staff Engineer must create a developer-ready packet:
`.agent-runtime/current/engineering/pii-01-developer-ready-packet.md`
Developer task constraints:
Developer task must include:
- `route_only=false`
- `task_category=implementation`
- bounded read scope
- bounded edit scope under `projects/`
- module-local validation command
- expected files
- risks
- Given/When/Then acceptance criteria
- expected terminal artifact
- review owner
- stop condition
- implementation model metadata:
  - `implementation_model=local-implementation/Qwen/Qwen3.6-27B-FP8`
  - `implementation_endpoint=http://192.168.4.103:8000/v1/`
  - `verification_model=openai/gpt-5.5`
Developer must implement only from a complete Staff Engineer/Product Owner packet.
Developer must create:
`.agent-runtime/current/developer/pii-01-implementation-result.md`
Developer implementation must touch actual files under `projects/` and run module-local validation.
Monitoring loop:
After startup, keep spawning one bounded monitor/recovery subagent at a time.
Each monitor/recovery subagent must:
1. Inspect PostgreSQL runtime state.
2. Inspect `.agent-runtime/current`.
3. Inspect scheduler prompts, logs, sessions, worker-outboxes, blockers, and retries.
4. Verify the current task created a real substantive terminal artifact.
5. Verify requirement citations and implementation/code-state evidence.
6. Identify stuck, failed, invalid-scope, missing-handoff, missing-validation, synthetic-route misuse, or missing-substantive-artifact branches.
7. Repair harness root cause when safe.
8. Validate harness after repair.
9. Restart daemons if backend changed.
10. Requeue through valid scheduler/orchestrator mechanisms or archive/start fresh if unrecoverable.
11. Write exactly one terminal artifact under `.agent-runtime/current/pilot-monitor/`.
    Before writing, list existing `.agent-runtime/current/pilot-monitor/monitor-repair-*.md` receipts, choose a filename timestamp that is strictly greater than the latest existing receipt timestamp, and set `prior_terminal_artifact` to that latest existing receipt only. If the current clock would produce a duplicate or earlier timestamp, add a monotonic numeric suffix such as `-01` rather than reusing or backdating a filename.
Monitor terminal artifact must include:
- current run id
- current task id
- current role
- current workflow stage
- whether output was substantive or rejected
- exact requirement/code inputs cited
- artifact paths verified
- issue/progress
- recovery action
- next task id
- next monitor target
Hard stops only:
- selected folder unsafe
- required context cannot be recovered
- secret exposure required
- production/shared destructive mutation required
- recovery requires reverting unrelated user/agent changes
- no valid scheduler/orchestrator path can continue safely even after repair/archive
Do not stop for:
- ordinary worker failure
- missing handoff
- invalid outbox
- missing substantive artifact
- stale claim
- no terminal artifact
- principal verdict failure
Instead classify, repair/requeue/archive-start, and continue.
Completion target:
Continue until PII-01 is Product Owner closed with implementation, review, and test evidence. Then refresh provisional backlog and continue PII-02 through PII-18 one active PII at a time until all are Product Owner closed or a hard stop is reached. 


Delivery policy:
delivery_mode=incremental_pii
active_pii_id=PII-01
max_active_piis=1
PII-02 through PII-18 remain provisional until Product Owner closure evidence activates the next scope.
Runtime policy:
Every Pilot loop action must start in a bounded scheduler worker/subagent.
Each worker must write exactly one terminal worker-outbox artifact: handoff, result, blocker, or failure receipt.
Every non-Visioner substantive role must also create a separate role artifact outside worker-outbox.
Do not use route_only=true except for initial visioner -> primary-planner dispatch.
Do not stop at planning; continue through implementation, staff review, code review, functional test, UI validation if applicable, and Product Owner closure.
Implementation policy:
Developer task must include route_only=false, task_category=implementation, bounded read/edit scope, module-local validation command, expected files, risks, Given/When/Then acceptance criteria, terminal artifact, review owner, stop condition, implementation_model=local-implementation/Qwen/Qwen3.6-27B-FP8, implementation_endpoint=http://192.168.4.103:8000/v1/, verification_model=openai/gpt-5.5.
Initial routing:
visioner -> primary-planner -> principal-product-owner -> principal-planner -> principal-engineer -> pir-initiator -> product-owner -> staff-engineer -> developer -> staff-engineer -> code-reviewer -> developer if needed -> tester -> developer if needed -> ui-tester if applicable -> product-owner closure.
