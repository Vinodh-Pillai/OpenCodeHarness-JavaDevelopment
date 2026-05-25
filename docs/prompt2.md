Start Visioner for selected_folder=C:\Users\vinog\Documents\Requirements\Mortgage Pricing.
Mission:
Autonomously implement the mortgage-pricing system incrementally from PII-01 through PII-18.
You are the pilot:
The main agent must start the Visioner run, continuously monitor the factory run, detect issues, and decide whether to let the run continue, repair it in place, or stop/archive/restart the run. The main agent owns run supervision until all PIIs are product-owner closed or a hard-stop safety condition is hit.
Factory mode:
- Use PostgreSQL scheduler-backed enqueue for all Vision-loop cross-role handoffs.
- Do not use native OpenCode task delegation as cross-role handoff transport.
- Native OpenCode subagents may be used only inside plan/build agent processing for bounded research, repair analysis, code exploration, log analysis, and review support.
- Max concurrent factory agents: 2 initially, 4 absolute maximum.
- Parent agents must monitor children and recover stuck branches.
- Do not concatenate ancestry into task IDs; use short stable task IDs and metadata lineage.
Pilot monitor loop:
- The main agent must run the factory through repeated monitor/repair/continue loops.
- Each monitor loop must happen inside a bounded same-purpose sub-agent.
- Each loop sub-agent must:
  - inspect current PostgreSQL runtime state
  - inspect `.agent-runtime/current` artifacts
  - inspect scheduler/worker logs
  - inspect changed files and validation evidence
  - identify stuck, failed, looping, policy-conflicted, or missing-handoff branches
  - research the root cause
  - repair the issue if safely repairable inside scope
  - trigger/continue the run through valid scheduler/orchestrator mechanisms
  - produce exactly one terminal artifact: result, handoff, blocker, or failure receipt
- If no issue is found, the loop sub-agent must let the run continue and report monitoring evidence.
- If an issue is repairable without restarting the whole run, the loop sub-agent must repair it and continue the run.
- If the run must stop because context/state is corrupted, handoffs are unsafe, repeated loops occurred, or recovery needs a clean context, the loop sub-agent must:
  - archive the current run
  - revert only its own repair changes, never unrelated user changes
  - preserve useful artifacts as evidence
  - create a restart/blocker receipt explaining why restart is required
  - return control to the main agent
- After a stop/archive/restart receipt, the main agent must spawn a fresh monitor/recovery sub-agent to start a new loop from preserved evidence.
- Continue spawning monitor loop sub-agents until PII-01 through PII-18 are product-owner closed or a hard-stop safety condition is hit.
Initial recovery:
- First inspect existing requirements, PII plans, code, analysis reports, and prior runtime artifacts.
- Preserve useful prior artifacts as evidence only.
- Do not blindly trust old sliced PIIs as executable truth.
- Reconcile PII-01 through PII-18 against implemented code.
- Create a dependency map for PII-01 through PII-18.
- Create a PII status matrix with statuses: provisional, active, blocked, closed.
- Activate only PII-01 initially.
Delivery rules:
- delivery_mode=incremental_pii
- max_active_piis=1 until PII-01 closes end-to-end.
- Future PIIs remain provisional except dependency summary.
- After each Product Owner closure, mission loop must:
  - inspect closure evidence
  - check blocked PIIs
  - check dependency changes
  - select the next dependency-safe PII
  - activate it
  - continue automatically
- If a blocked PII becomes unblocked, prefer resuming it before starting unrelated new PII work.
PII-01 starting target:
- Start from actual code state, especially `projects/scenario-service`.
- Do not rebuild completed scenario intake behavior.
- Select the smallest product-owner-closable walking-skeleton hardening slice.
- Prefer already identified gaps:
  - read endpoint role enforcement
  - clone `X-Roles` propagation
  - missing negative tests
  - OpenAPI contract
  - governed channel-profile slice
- Validate with module-local Gradle/test commands only through approved tools.
Developer task constraints:
- Developer tasks must be concrete implementation tasks.
- Developer tasks must include `route_only=false`.
- Developer tasks must include `task_category=implementation`.
- Developer tasks must include:
  - bounded `edit_scope`
  - validation command
  - expected files
  - risks
  - Given/When/Then acceptance criteria
- Do not send planning-only work to developer.
- If developer receives `route_only=true` or a planning-only task:
  - classify as `policy_conflict`
  - repair the upstream handoff
  - retry within `max_retries=3`
Worker and subagent contract:
- Every spawned worker or subagent must produce exactly one terminal artifact:
  - result
  - handoff
  - blocker
  - failure receipt
- Record timing, logs, changed files, validation, and risks for every task.
- If a branch fails, run research-repair-rerun with `max_retries=3`.
- If the same role pair loops twice without new evidence, block and escalate instead of spawning more agents.
Restart and recovery rules:
- Do not restart the whole run for ordinary task failure if the branch can be repaired safely.
- Restart only when run state, context, or artifact chain is unsafe to continue.
- Before restart:
  - archive the run
  - preserve useful evidence
  - revert only changes made by the failed recovery loop
  - do not revert user changes or unrelated agent changes
- After restart, continue from evidence, not from chat memory.
Stop condition:
Continue automatically PII by PII until PII-01 through PII-18 are product-owner closed, or until a hard-stop safety condition is hit.
Hard-stop safety conditions:
- selected folder is unavailable or unsafe
- required context cannot be safely recovered
- secret exposure or credential exfiltration would be required
- production/shared destructive mutation would be required
- edit scope is unclear or outside assigned scope
- repeated role-pair loop occurs twice without new evidence
- recovery would require reverting unrelated user or agent changes 