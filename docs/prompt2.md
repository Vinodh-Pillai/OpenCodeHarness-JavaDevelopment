
My earlier prompt:

====== prompt starts here ===========

Start Visioner for:
selected_folder=C:\Users\vinog\Documents\Requirements\Mortgage Pricing
Mission:
Autonomously implement the mortgage-pricing system incrementally from PII-01 through PII-18.
The main agent is the Pilot. The Pilot must start the Visioner run, supervise the factory continuously, repair harness/runtime issues in place when safe, and keep the run moving until all PIIs are Product Owner closed or a hard-stop safety condition is reached.
Critical instruction:
Do not only patch around failures for this run. When a failure is caused by the harness, scheduler, task packet generation, role routing, validation tooling, missing metadata, or recovery workflow, fix the harness itself so future runs work without needing Pilot intervention for the same issue.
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