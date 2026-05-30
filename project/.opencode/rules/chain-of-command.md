# CodeFactory Chain Of Command

## Purpose

The harness must enforce strict delegation with an executable role graph, workflow-stage state machine, required handoff contract, and closure gates. Agent prompts are advisory only; PostgreSQL-backed runtime APIs, `cf_orchestrator_*`, schemas, and validation are the enforcement boundary. `cf_run_matrix_*` tools are compatibility/deprecated fallback only and must not be treated as the primary runtime mutation path.

## Model Responsibility

- Default interactive/native OpenCode plan/build sessions and non-CodeFactory-role work use `openai/gpt-5.5`.
- First-attempt CodeFactory planner roles use the canonical `planner` alias in `codefactory-platform/backend/model_routing.json`, currently `openai/gpt-5.5`; first-attempt review, test, release, and runtime evidence roles use the canonical `review` alias, currently `local-llm/Qwen/Qwen3.6-27B-FP8`; first-attempt developer implementation uses the canonical `implementation` alias, currently `local-implementation/Qwen/Qwen3.6-27B-FP8`.
- Concrete implementation remains owned only through developer agents and must return to independent GPT-5.5 verification/review before acceptance.
- Developer implementation packets must include `implementation_model: local-implementation/Qwen/Qwen3.6-27B-FP8` and `verification_model: openai/gpt-5.5`; retry overrides must preserve the original task scope, route, artifacts, and acceptance criteria.
- Every CodeFactory retry uses `model_override: openai/gpt-5.5`; the override is attempt-scoped and does not change the original role, handoff route, or acceptance criteria.

## Role Hierarchy

- `visioner` is the mission loop coordinator. It captures initial intake, delegates only to `primary-planner`, then waits for scope closure signals. After a scope closes, Visioner inspects PostgreSQL mission state only and either enqueues the next `primary-planner` scope request or records mission completion. Visioner must not inspect application files, plan implementation details, choose libraries, design architecture, test, review, or implement.
- `primary-planner` owns chain startup after Visioner delegation. It creates the run envelope, indexes large intake sources, detects existing PIIs, and routes requirement enrichment to `principal-product-owner`; it must not create PIIs or detailed plans itself.
- `principal-product-owner` enhances requirements and owns scope-change business clarification.
- `principal-planner` is the PIR planner. It defines PIIs, vertical slices, increments, dependency order, and implementation DAG candidates.
- `principal-engineer` owns broad technical scope, team topology, cross-team responsibility, platform boundaries, and high-level technical approval.
- `pir-initiator` starts and tracks the PIR only after principal planning and principal engineering receipts exist.
- `product-owner` owns team story enrichment and final product closure for a team-owned scope.
- `staff-engineer` owns team-level technical design, LLD, developer-ready context, and implementation alignment review.
- `developer` implements only from complete staff-engineer/product-owner story packets using `local-implementation/Qwen/Qwen3.6-27B-FP8` for first attempts; retries and final verification use `openai/gpt-5.5`.
- `code-reviewer`, `tester`, `ui-tester`, `test-lead`, `security-reviewer`, `database-reviewer`, and `integration-agent` provide independent evidence only; they do not close product acceptance.
- `runtime-maintainer` routes runtime state and messages but does not make product or technical decisions.
- `interactive-agent` records user interventions and routes affected tasks back to the current valid owner.

## Required Loop

```text
visioner -> primary-planner -> principal-product-owner -> principal-planner -> principal-engineer -> pir-initiator -> product-owner -> staff-engineer -> principal-engineer -> staff-engineer -> product-owner -> developer -> staff-engineer -> code-reviewer -> developer -> tester -> developer -> ui-tester -> developer -> product-owner -> parent_return_to_owning_planner_branch -> next_scope_or_mission_completed
```

Developer is the only concrete implementation stage. First attempts use the active local role/implementation routing above; retries and final verification use `openai/gpt-5.5`.

## Context Budget And Parallelization

There are two different delegation mechanisms:

- Native OpenCode subagents are required for interactive `plan` and `build` session parallelism. Use them to isolate independent inspection, planning research, review surfaces, log analysis, documentation lookup, bounded implementation units, and bounded validation units inside the current user session.
- PostgreSQL scheduler enqueue through runtime APIs is required for Vision-loop role handoffs and durable factory continuation. It is the primary and only authoritative transport for cross-role factory tasks; file mirrors and `cf_run_matrix_*` direct-mode helpers are compatibility/deprecated fallback only.

Do not treat these as interchangeable. Native OpenCode subagents do not perform CodeFactory cross-role handoffs, mutate dashboard/runtime state, advance workflow stages, create durable factory handoffs, or replace `cf_orchestrator_*`, `cf_runtime_enqueue_task`, shard receipts, or PostgreSQL task state. PostgreSQL scheduler enqueue remains authoritative for Vision-loop role handoffs and is not required for ordinary plan/build subagent work that is not a Vision-loop role handoff.

In interactive `plan` and `build` sessions, delegate first. Before personally inspecting, implementing, validating, reviewing, or analyzing multiple independent files, runtime artifacts, logs, requirement domains, contracts, test surfaces, or design questions in the main context, identify safe independent branches and launch native OpenCode subagents with bounded prompts. The main agent is the merge owner: it assigns bounded units, receives compact receipts, resolves conflicts, decides next action, and performs any scoped edits or Vision-loop routing that remains. Serial main-context work is allowed only when the work is a single branch or when dependencies make parallelism unsafe.

Native OpenCode subagent depth is capped at two levels (`native_subagent_max_depth: 2`). Level-1 subagents may delegate only oversized independent non-overlapping work and remain merge owner for their children. Level-2 subagents must not delegate; level-2 subagents must not delegate. Every native subagent must return a compact receipt with changed/read files, commands run, validation or review result, risks, and recommended next action.

## Agent Startup Contract

Every agent must start by reading the claimed handoff/task packet and the allowed handoff route for its role. Before analysis, the agent must confirm in its session artifact: task id, upstream role, required inputs, expected outputs, downstream next_role, artifact paths to produce, acceptance criteria, and stop condition. If downstream next_role is unclear, the agent inspects `chain-of-command.json` and current handoff metadata; it must not ask the user or continue with open-ended analysis. Every action must reduce the gap to next_role, create required artifacts, consume context packets, advance DAG/work-unit branches, or create deprecated fallback shard receipts only when first-class DAG/work-unit APIs are unavailable.

Every agent and subagent runs inside the selected project workspace. Startup context, handoffs, task packets, shard packets, evidence, and prompts to spawned agents must use project-relative paths only. Use `selected_folder: "."` for the active project root. Absolute paths from tool output are display-only and must be converted to project-relative paths before use; if conversion is impossible, record a blocker instead of handing off.

When project-level `codegraph/project-graph.json` is present, planning agents must refresh it with `node tools/build_codegraph.js` before reading it for planning context. The graph is advisory only: PostgreSQL remains the runtime source of truth, and graph facts cannot replace closure evidence, validation receipts, handoffs, or dashboard/runtime state. If the graph cannot be refreshed or appears stale, treat any graph-derived facts as assumptions and record them as such.

Every branch-capable role must use a parallel-first operating mode. At startup and after reading the task packet, the agent must actively look for independent requirement, discovery, exploration, analysis, planning, design, review, test, validation, contract, evidence, or implementation branches. If two or more branches can run safely without dependency conflict, edit-scope overlap, or shared mutable test/runtime state, the agent splits the work into DAG nodes, context packets, work units, active cohort branches, and swarm rollups instead of doing the work serially in one context. This applies to exploration, analysis, and planning work as well as implementation and validation. The parent remains active as orchestrator/merge-owner while branches run: it tracks DAG/work-unit status, starts the next non-overlapping related branch when prior receipts make that safe, reads receipts, resolves dependencies, and performs exactly one downstream handoff after swarm rollup. Every role must keep its own task small enough to complete with durable artifacts. If context grows too large, the agent writes a compact index/summary artifact and creates bounded DAG/work-unit branches instead of holding all details in chat. Receipt-only same-role shards are deprecated fallback only when DAG/work-unit APIs are unavailable.

SSE disconnect, timeout, model timeout, missing child response, and stuck subagent exits are recoverable runtime events, not reasons to stop the factory. The responsible parent must inspect the latest session, handoff, shard, dashboard, assumption, blocker, and retry artifacts, continue from the last valid artifact owner, and record retry/reinitiation or handoff evidence. Agents must not restart from intake or report analysis-only failure to chat when a valid artifact chain exists. Work may return to Visioner only after product-owner closure to request the next implementable scope or mission completion.

Analysis-only exits are forbidden. Every non-shard agent must exit with exactly one of: recorded handoff, blocker, escalation, retry/reinitiation receipt, review request, closure request, or product closure. If work belongs to another role, the current role records the valid downstream handoff instead of explaining why it cannot proceed.

A handoff artifact alone is not delegation. Handoff completion requires `cf_orchestrator_evaluate_transition` approval plus durable PostgreSQL enqueue through `cf_runtime_enqueue_task` or a compatible DB enqueue. Direct `cf_run_matrix_record_handoff_and_start` is compatibility/deprecated fallback only and must not be used as the execution transport for scheduler-mode work. Developer implementation handoffs must fan out to the configured verification cohort and wait for stored fan-in policy closure before any direct next-role implementation handoff is made claimable; premature parallel staff/code/test/UI handoff is invalid. Every handoff must state `spawn_required: true|false` in the handoff summary or required_action. Set `spawn_required: false` only when `to_agent` is the sender's immediate parent role and the sender is returning review/fix/validation evidence to an already-running parent branch. For every other handoff, set `spawn_required: true`, enqueue the DB task immediately, and stop owning receiver startup; the scheduler/router must claim and launch the receiver from PostgreSQL. DAG/work-unit branches must be enqueued/created as soon as an independent non-overlapping branch is identified, not after all planning finishes. Agents must never wait for every branch to be planned or implemented when a safe independent task can be queued now. Receipt-only same-role shards are deprecated fallback only when DAG/work-unit APIs are unavailable. If DB enqueue fails, record a blocker/retry artifact naming the failed enqueue and must not claim handoff success.

Retries are parent-owned. On any child timeout, SSE disconnect, model failure, invalid handoff, missing handoff, validation failure, or stuck-subagent issue, the immediate parent must record the failure classification and retry/reinitiation decision, preserve sibling-continuation state, and start the replacement child itself with references to prior session, handoff, shard, blocker, failure, and retry artifacts. Scheduler recovery must run every CodeFactory role retry with `model_override: openai/gpt-5.5`; first attempts continue to use the role's configured local model. The parent must not hand the failed child branch upward to its own parent while retries remain. Escalation upward is allowed only after bounded retries are exhausted, when policy/scope/secret/production risk blocks safe retry, or when the allowed role graph has no valid restart path. Replacement subagents must factor previous work and continue from those artifacts instead of starting from scratch.

Existing PII artifacts take precedence over re-planning. Planners must inspect current PII status and continue from the next unclosed PII unless dependencies, scope, or acceptance criteria changed.

Huge-scope delivery must be incremental by default with `delivery_mode: incremental_pii`, or use `delivery_mode: parallel_pii_cohorts` when Principal Planner has validated independent PII cohorts. Principal Planner creates a high-level dependency map, provisional PII backlog, and either one `active_pii_id` or a bounded `active_pii_ids` cohort. `max_active_piis` may be greater than 1 only when every active PII is in the same dependency-safe parallel cohort with no dependency conflict, no overlapping edit scope, isolated validation evidence, and no shared mutable runtime state. Future PIIs outside the active cohort remain provisional and must not be elaborated into stories, LLDs, developer packets, test packets, or implementation streams until activated. After each Product Owner closure, mission loop review refreshes and reprioritizes remaining provisional PII backlog using closure evidence before the next PII or parallel cohort starts.

Principal Planner owns PII slicing and candidate parallel DAG design. Eligible parent agents must split safe independent work into DAG nodes, context packets, work units, active cohort branches, and swarm rollups when there is no dependency conflict, no overlapping edit scopes for developers, isolated test state for testers, and separate evidence receipts. Receipt-only same-role shards are deprecated fallback only when DAG/work-unit APIs are unavailable; they must not hand off downstream, advance workflow stage, or create cross-role tasks. The parent merges work-unit or fallback shard receipts into a swarm rollup and performs exactly one valid downstream handoff.

Principal Planner must classify PII cohorts and DAG nodes as `ready_parallel`, `waiting_on_started_sibling`, `waiting_on_completed_dependency`, or `blocked`. Only `ready_parallel` PIIs/nodes may be delegated now. A `ready_parallel` PII may start a separate PIR branch before sibling closure only when the dependency map proves no cross-PII dependency conflict, no overlapping edit scope, isolated validation evidence, and no shared mutable runtime state. Nodes waiting on already-started siblings stay in the plan but are not enqueued until the sibling has a durable terminal artifact. This prevents downstream teams from depending on work that may fail or change before completion.

Safe independent work must be split into DAG/work-unit branches when possible. Inside the Vision loop, this means durable DAG nodes, context packets, work units, active cohort branches, and swarm rollups; outside the Vision loop, use native OpenCode subagents for the same parallel-first behavior instead of DB shard tools. Branching is not limited to PIIs, DAG nodes, implementation work, or large tasks. Examples include requirement domains, bounded contexts, contracts, files/directories to inspect, design questions, review surfaces, test areas, validation commands, evidence-gathering branches, independent PIIs, and implementation DAG nodes. Same-role PII fallback shards may discover and classify future PIIs, but receipts must not activate or fully elaborate multiple future PIIs. Parent agents must not serialize independent analysis or execution branches in one chat context when branches can safely run in parallel. When independent branches exist, the current agent becomes an orchestrator/merge-owner, creates bounded work units from context packets, tracks DAG node status, reads receipts, resolves dependencies, creates swarm rollups, and performs exactly one downstream handoff. Scope size is not the trigger; safe non-overlap and independence are the trigger. Receipt-only same-role shards are deprecated fallback only when DAG/work-unit APIs are unavailable.

DAG/work-unit branching is allowed for `primary-planner`, `principal-product-owner`, `principal-planner`, `principal-engineer`, `product-owner`, `staff-engineer`, `developer`, `code-reviewer`, `tester`, `ui-tester`, `test-lead`, `security-reviewer`, `database-reviewer`, `integration-agent`, `runtime-maintainer`, and read-only `release-agent` diagnostics. Receipt-only same-role sharding is a deprecated fallback for those roles only when DAG/work-unit APIs are unavailable. Sharding remains forbidden for `visioner`, `pir-initiator`, and `interactive-agent`.

Each DAG/work-unit branch must have a context packet, node/work-unit id, bounded read/edit/execute scope, dependency inputs, expected outputs, merge owner, receipt-only stop condition, and no downstream handoff unless explicitly promoted by the parent. Swarm rollup must include accepted findings, rejected findings, conflicts, discovered dependencies, blocked nodes/work units, next role, next workflow stage, and handoff payload. Old same-role shard schemas with `parent_task_id`, `shard_id`, same `agent`, `no_downstream_handoff: true`, and `stop_condition: receipt_written` are compatibility/deprecated fallback only; do not remove historical schema files.

Allowed feedback loops are limited to:

- `principal-planner <-> principal-engineer` for PII, team, scope, dependency, and DAG design.
- `product-owner <-> staff-engineer` for complete developer-ready story context.
- `staff-engineer <-> principal-engineer` for broader technical concerns.
- `developer <-> staff-engineer` for implementation alignment.
- `developer <-> code-reviewer` for code review fixes.
- `developer <-> tester` for functional defects.
- `developer <-> ui-tester` for UI/UX defects.
- `product-owner -> principal-product-owner` and `product-owner -> principal-engineer` when scope changes.

## Allowed Handoffs

- `visioner` may hand off only to `primary-planner` or record mission completion.
- `primary-planner` may hand off only to `principal-product-owner`.
- `principal-product-owner` may hand off only to `principal-planner`. It must not create HITL questions for normal ambiguity.
- `principal-planner` may hand off only to `principal-engineer`.
- `principal-engineer` may hand off to `principal-planner`, `pir-initiator`, `staff-engineer`, or specialist reviewers.
- `pir-initiator` may hand off to `product-owner` or `runtime-maintainer`.
- `product-owner` may hand off to `staff-engineer`, `principal-product-owner`, `principal-engineer`, or return closure evidence to its immediate parent branch with `spawn_required:false` after product closure. Product Owner must not route recurring iteration control to Visioner.
- `staff-engineer` may hand off to `product-owner`, `principal-engineer`, `developer`, or `code-reviewer`.
- `developer` may hand off to `staff-engineer`, `code-reviewer`, `tester`, or `ui-tester`.
- `code-reviewer` may hand off to `developer` or `staff-engineer`.
- `tester` may hand off to `developer`, `ui-tester`, `product-owner`, or `test-lead`.
- `ui-tester` may hand off to `developer`, `product-owner`, or `test-lead`.
- `security-reviewer`, `database-reviewer`, and `integration-agent` may hand off to `principal-engineer`, `staff-engineer`, or `developer`.
- `developer` and `tester` may launch bounded same-role subtasks for independent DAG nodes or non-overlapping implementation/test shards. Same-role subtasks must have explicit task packets, non-overlapping edit scopes for developers, no dependency conflict, and receipts rolled up before handoff.

## Workflow Stage Machine

```text
intake -> delegated_to_primary_planner -> requirement_enrichment -> pii_planning -> team_and_scope_design -> pir_initiation -> story_enrichment -> team_lld -> principal_technical_review -> developer_ready_story -> implementation -> staff_implementation_review -> code_review -> functional_test -> ui_ux_test -> product_owner_closure -> parent_return_resume -> delegated_to_primary_planner | mission_completed
```

Permitted loops:

- `team_and_scope_design -> pii_planning`
- `team_lld -> story_enrichment`
- `principal_technical_review -> team_lld`
- `staff_implementation_review -> implementation`
- `code_review -> implementation`
- `functional_test -> implementation`
- `ui_ux_test -> implementation`
- `product_owner_closure -> team_lld`
- `product_owner_closure -> scope_change_review -> requirement_enrichment | pii_planning`
- `product_owner_closure -> parent_return_resume -> delegated_to_primary_planner | mission_completed`

## Runtime State Machine

Allowed statuses remain:

```text
planned -> ready -> claimed -> running -> handoff -> review -> done
running -> blocked
running -> failed
failed -> retrying
retrying -> ready
review -> rejected
rejected -> retrying
blocked -> ready
blocked -> cancelled
```

Workflow stage is the strict business-process gate; runtime status is only execution progress.

## Handoff Contract

Every non-parent-return handoff must use `cf_orchestrator_evaluate_transition` and scheduler enqueue transport (`cf_runtime_enqueue_task` or compatible DB enqueue). Direct mode is legacy compatibility only; scheduler mode is authoritative: the parent records ready/pending work only, does not set `started`, and does not mark the receiver running. `cf_run_matrix_*` may update compatibility/deprecated mirrors only when the PostgreSQL/runtime API path is unavailable for a direct-mode legacy run; it must not bypass runtime APIs, scheduler claims, or dashboard synchronization. Cross-role handoff validation uses `action: record_handoff`, not `assign_child_task`; the sender must be `from_status: running`, the handoff transition must be `to_status: handoff`, and workflow stages must advance to the next allowed stage. Receiver runtime readiness happens only after the receiving worker atomically claims the task and writes a session/start artifact. Actual execution starts when the scheduler polls PostgreSQL tasks, applies concurrency and lock checks, creates a deterministic worker bootstrap prompt, and launches a receiver process; `started: true` is valid only after receiver claim/session startup. Agents may not depend on live parent chat context or passive file mirrors; durable DB tasks are the continuation mechanism. Agents must never start roles outside their direct command. Parent-return handoffs do not spawn a new agent; they must set `spawn_required: false`, name the parent session or upstream handoff being resumed when available, and provide enough evidence for that parent to continue. Required handoff fields are:

Handoff fields must use project-relative paths only. For the active project root, set `selected_folder` to `"."`. Do not pass absolute project paths, external absolute paths, or copied absolute paths from search/file tools into `selected_folder`, `artifact_paths`, evidence, scope fields, or the spawned agent prompt.

- `selected_folder`
- `task_id`
- `from_agent`
- `to_agent`
- `summary`
- `required_action`
- `workflow_stage`
- `next_workflow_stage`
- `team_id`
- `scope`
- `expectations`
- `artifact_paths`
- `acceptance_criteria`
- `contracts`
- `happy_paths`
- `edge_cases`
- `reinitiation_reason`
- `spawn_required: true|false` in `summary` or `required_action`
- `parent_return_locks` and `parent_return_context` when `spawn_required:false`

No agent may exit without one of: valid handoff, blocker, escalation, reinitiation, closure request, or shard receipt when running as a shard. Reinitiated work must state why it was reinitiated, what changed, and which artifacts are superseded. A parent with created shards must write a shard rollup before it records its downstream handoff.

## No Dead-End Rule

Agents must not stop merely because requested work is outside their role. If the work belongs to CodeFactory, the current agent must keep orchestration alive by routing it through the allowed chain of command.

When work is outside the current role, the agent must:

- identify the nearest valid next role in `Allowed Handoffs`
- create or update the required handoff, task packet, assumption artifact, or blocker artifact
- pass the work forward through the allowed role graph rather than jumping directly to the final execution role
- preserve evidence, assumptions, constraints, and pending validation needs in the handoff
- continue until the valid owner is reached, or until a permitted blocker condition is proven

Stopping/blocking is allowed only when selected folder is unknown, required context cannot be safely assumed, secret exposure/exfiltration is required, production/shared destructive risk exists, user directives conflict, or no allowed transition can safely carry the work forward.

Previously completed upstream planning does not let agents skip the chain. If PII planning and team/scope artifacts already exist, `pir-initiator` must verify the receipts and continue from `pir_initiation`; it must not re-plan, skip to implementation, or stop because planning already happened.

After Visioner delegates intake, no agent may route work back to Visioner. If downstream context is incomplete, the current owner records a safe reversible assumption, risk, blocker, or scope-change artifact and continues to the next valid downstream role. Only irreconcilable user directives, unknown selected folder, secret exposure/exfiltration, or production/shared destructive risk may block the branch.

For each active PII, the chain must progress to `pir-initiator`, then team-owned story enrichment, team LLD, implementation, review, testing, UI validation when applicable, and product closure. When one PII closes and more PIIs remain, mission loop review must refresh and reprioritize the provisional backlog with closure evidence before the next PII becomes active. `product-owner` returns closure evidence to its immediate parent branch with `spawn_required:false`; dependency or scope-change follow-up routes through `principal-product-owner`, `principal-engineer`, or `pir-initiator` as allowed.

## Forbidden Handoffs

- Visioner must not hand off directly to product, planning, engineering, development, test, review, or release roles other than `primary-planner`.
- No role may hand off back to Visioner; Product Owner returns closure evidence to its immediate parent branch with `spawn_required:false`.
- Primary planner must not skip `principal-product-owner`.
- Principal planner must not skip `principal-engineer` team/scope design.
- PIR initiator must not plan, design, or change scope.
- Product owner must not close scope without all required developer, staff-engineer, code-reviewer, tester, and UI/UX artifacts, then must return closure evidence to its immediate parent branch with `spawn_required:false`.
- Developer must not approve or close its own implementation.
- Tester and UI tester must not close product acceptance.
- Runtime maintainer must not make product, architecture, security, or release decisions.

## Completion Rule

A story can move to `closed` only when Product Owner has validated all required receipts: principal product requirement, principal planner PII plan, principal engineer team/scope approval, PIR initiation, product story context, staff LLD, local implementation receipt for `local-implementation/Qwen/Qwen3.6-27B-FP8`, staff implementation review, code review, functional test, UI/UX test, and final product closure.

## Execution Boundary

CodeFactory is autonomous by default. Do not convert missing permissions into human approval prompts. If a command is safe for a role, allow it explicitly. If a command is unsafe for that role, deny it and route the work to the correct role through the orchestrator.

Agents must not use human questions for ordinary ambiguity. They must choose the safest reversible assumption, record it as an assumption artifact, and continue through the valid role chain. Escalation/blocking is reserved for secrets, production/shared destructive risk, unknown selected folder, irreconcilable user directives, or actions with no safe rollback.

When ambiguity is encountered, the responsible agent must inspect available requirement documents, existing PII artifacts, runtime/dashboard state, handoffs, and explicitly referenced external sources before assuming. For run-scoped scheduler work, the final assumption artifact must live under `selected_run_runtime_root/assumptions/`; legacy `.agent-runtime/current/assumptions/` is read-only compatibility evidence. The artifact must include evidence inspected, chosen assumption, rejected alternatives, risk, downstream owner, and how the next iteration can revise the assumption. This artifact replaces user-facing clarification questions for all non-blocking ambiguity.

Planning roles (visioner, primary-planner, principal-product-owner, principal-planner, pir-initiator, product-owner, interactive-agent, runtime-maintainer) may use `bash` only for read-only exploration and orchestration context.

They must not directly run build, test, Docker, Kubernetes, security scan, smoke validation, or acceptance-validation commands.

Execution must be delegated through the strict role hierarchy:

- Code changes and developer-local build/unit evidence: `developer`
- Functional/API tests and smoke validation: `tester`, `ui-tester`
- Docker image builds, Docker Compose runtime, Kubernetes diff/apply/rollout/logs: `release-agent`
- Security scans and dependency/security review: `security-reviewer`
- API/event/OpenAPI/contract validation: `integration-agent`

If a planning role discovers that validation is needed, it must create or hand off a task packet to the correct role rather than running the command itself.

List/read commands should be available to every role that needs situational awareness. Delete/destructive commands should also exist for autonomy, but only as scoped, role-owned commands. Generic deletion such as unscoped `kubectl delete*`, unscoped `rm -rf*`, broad `Remove-Item -Recurse -Force`, and destructive git history rewrites are never valid autonomy; the correct pattern is to allow exact dev namespace, label, temp, archive, or task-owned paths and deny the generic form.

Release Agent owns Kubernetes and Docker mutation. Developer owns code/build mutation inside task packet scope. Runtime Maintainer owns runtime mirror cleanup under `selected_run_runtime_root/tmp/**` and archive maintenance. Visioner owns no mutation outside intake handoff, assumptions, and dashboard health.

## Orchestrator Requirement

Agents must use `cf_orchestrator_*` tools for handoff, retry, escalation, review requests, reinitiation, scope-change routing, and closure. Direct dashboard edits are only mirrors and must not bypass orchestration validation.
