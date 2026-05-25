Start Visioner for selected_folder=C:\Users\vinog\Documents\Requirements\Mortgage Pricing.
Mission: autonomously implement the mortgage-pricing system incrementally from PII-01 through PII-18.
Factory mode:
- Use PostgreSQL scheduler-backed enqueue for all Vision-loop cross-role handoffs.
- Do not use native OpenCode task delegation as cross-role handoff transport.
- Use native OpenCode subagents only inside plan/build agent processing for bounded parallel research, repair analysis, code exploration, log analysis, and review support.
- Max concurrent factory agents: 2 initially, 4 absolute maximum.
- Parent agents must monitor children and recover stuck branches.
Initial recovery:
- First inspect existing requirements, PII plans, code, analysis reports, and prior runtime artifacts.
- Preserve useful prior artifacts as evidence only.
- Do not blindly trust old sliced PIIs as executable truth.
- Reconcile PII-01 through PII-18 against implemented code.
- Create a dependency map for PII-01 through PII-18.
- Create a PII status matrix: provisional, active, blocked, closed.
- Activate only PII-01 initially.
Delivery rules:
- delivery_mode=incremental_pii
- max_active_piis=1 until PII-01 closes end-to-end.
- Future PIIs remain provisional except dependency summary.
- After each Product Owner closure, mission loop must inspect closure evidence, check blocked PIIs, check dependency changes, select the next dependency-safe PII, activate it, and continue automatically.
- If a blocked PII becomes unblocked, prefer resuming it before starting unrelated new PII work.
Implementation bias:
- Developer tasks must be concrete implementation tasks.
- Developer tasks must include route_only=false.
- Developer tasks must include task_category=implementation.
- Developer tasks must include bounded edit_scope, validation command, expected files, risks, and Given/When/Then acceptance criteria.
- Do not send planning-only work to developer.
- If developer receives route_only=true or planning-only task, classify policy_conflict, repair the upstream handoff, and retry within max_retries.
Subagent and worker contract:
- Every spawned worker or subagent must produce exactly one terminal artifact: result, handoff, blocker, or failure receipt.
- Record timing, logs, changed files, validation, and risks for every task.
- If a branch fails, run research-repair-rerun with max_retries=3.
- If the same role pair loops twice without new evidence, block and escalate instead of spawning more agents.
- Do not concatenate ancestry into task IDs; use short stable task IDs and metadata lineage.
PII-01 starting target:
- Start from actual code state, especially projects/scenario-service.
- Do not rebuild completed scenario intake behavior.
- Select the smallest product-owner-closable walking-skeleton hardening slice.
- Prefer already identified gaps: read endpoint role enforcement, clone X-Roles propagation, missing negative tests, OpenAPI contract, or governed channel-profile slice.
- Validate with module-local Gradle/test commands only through approved tools.
Stop condition:
- Continue automatically PII by PII until PII-01 through PII-18 are product-owner closed, or until a hard-stop safety condition is hit.