const fs = require("fs")
const path = require("path")

const root = path.resolve(__dirname, "..")
const hostGlobalRoot = path.join(process.env.USERPROFILE || process.env.HOME || "", ".config/opencode")

function readJson(relativePath) {
  return JSON.parse(readText(relativePath))
}

function readText(relativePath) {
  const filePath = path.join(root, relativePath)
  if (fs.existsSync(filePath)) return fs.readFileSync(filePath, "utf8")
  if (fs.existsSync(`${filePath}.txt`)) return fs.readFileSync(`${filePath}.txt`, "utf8")
  return fs.readFileSync(filePath, "utf8")
}

function exists(relativePath) {
  const filePath = path.join(root, relativePath)
  return fs.existsSync(filePath) || fs.existsSync(`${filePath}.txt`)
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function normalizeText(text) {
  return text.replace(/\r\n/g, "\n")
}

function collectValues(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectValues(item, out)
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectValues(item, out)
  } else if (typeof value === "string") {
    out.push(value)
  }
  return out
}

function validateConfig(relativePath) {
  const config = readJson(relativePath)
  for (const key of Object.keys(config.permission || {})) {
    assert(!/^cf_|^filesystem_|^git_|^github_|^playwright_|^context7_/.test(key), `${relativePath}: custom tool permission ${key} must not be a top-level permission key`)
  }
  assert(config.permission?.task === "allow", `${relativePath}: task permission must allow custom harness tool execution`)
  assert(!config.tools, `${relativePath}: autonomous sandbox config must not disable built-in tools through top-level tools`)
  assert(config.permission?.read?.["*.env"] === "allow", `${relativePath}: sandbox autonomy requires env reads to remain allowed; harness policy enforces safe use`)
  assert(config.permission?.read?.["*.env.*"] === "allow", `${relativePath}: sandbox autonomy requires env reads to remain allowed; harness policy enforces safe use`)
  assert(config.permission?.bash?.["kubectl delete*"] === "allow", `${relativePath}: sandbox autonomy requires kubectl delete leverage; release role gates enforce scope`)
  assert(config.permission?.bash?.["rm -rf*"] === "allow", `${relativePath}: sandbox autonomy requires cleanup leverage; harness path policy gates scope`)
  assert(config.model === "local-llm/sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP", `${relativePath}: default model must route to reachable local LLM`)
  assert(config.small_model === "local-llm/sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP", `${relativePath}: small_model must route to reachable local LLM`)
  assert(config.provider?.["local-llm"]?.options?.baseURL === "http://192.168.4.103:8000/v1", `${relativePath}: local-llm endpoint mismatch`)
  assert(config.provider?.["local-llm"]?.options?.timeout === 900000, `${relativePath}: local-llm timeout missing`)
  assert(config.provider?.["local-llm"]?.options?.chunkTimeout === 120000, `${relativePath}: local-llm chunkTimeout missing`)
  const localLlmModel = config.provider?.["local-llm"]?.models?.["sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP"]
  assert(localLlmModel?.name === "sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP", `${relativePath}: local-llm model missing`)
  assert(localLlmModel.tool_call === true, `${relativePath}: local-llm model must advertise tool calls`)
  assert(localLlmModel.reasoning === true, `${relativePath}: local-llm model must advertise reasoning support`)
  assert(config.provider?.["local-llm"]?.models?.["sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP"], `${relativePath}: Qwen3.6 text model must be registered under local-llm`)
  for (const [agentName, agentConfig] of Object.entries(config.agent || {})) {
    if (agentConfig?.model === "local-llm/sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP") {
      assert(agentConfig.reasoningEffort === "medium", `${relativePath}: ${agentName} must use medium reasoning effort for Qwen3.6 balance`)
      assert(agentConfig.textVerbosity === "low", `${relativePath}: ${agentName} must use low text verbosity for terse output`)
    }
  }
  if (config.provider?.["qwen-text"]) {
    assert(config.provider["qwen-text"].options?.baseURL === "http://192.168.4.103:8000/v1", `${relativePath}: qwen-text endpoint mismatch`)
    assert(config.provider["qwen-text"].options?.timeout === 900000, `${relativePath}: qwen-text timeout missing`)
    assert(config.provider["qwen-text"].options?.chunkTimeout === 120000, `${relativePath}: qwen-text chunkTimeout missing`)
    const qwenTextModel = config.provider["qwen-text"].models?.["sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP"]
    assert(qwenTextModel?.name === "Huihui Qwen3.6 27B Abliterated NVFP4 MTP", `${relativePath}: Qwen3.6 text model missing from qwen-text provider`)
    assert(qwenTextModel.tool_call === true, `${relativePath}: Qwen3.6 text model must advertise tool calls`)
    assert(qwenTextModel.reasoning === true, `${relativePath}: Qwen3.6 text model must advertise reasoning support`)
    assert(qwenTextModel.limit?.context === 128000, `${relativePath}: Qwen3.6 text model context limit missing`)
    assert(qwenTextModel.limit?.output === 32768, `${relativePath}: Qwen3.6 text model output limit missing`)
  }
  assert(config.provider?.["local-implementation"]?.options?.baseURL === "http://192.168.4.103:8000/v1", `${relativePath}: local implementation model endpoint mismatch`)
  assert(config.provider?.["local-implementation"]?.options?.timeout === 900000, `${relativePath}: local implementation timeout missing`)
  assert(config.provider?.["local-implementation"]?.options?.chunkTimeout === 120000, `${relativePath}: local implementation chunkTimeout missing`)
  assert(config.provider?.["local-implementation"]?.name === "Local Implementation Model", `${relativePath}: local implementation provider display name missing`)
  const localModel = config.provider?.["local-implementation"]?.models?.["sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP"]
  assert(localModel, `${relativePath}: local implementation model missing`)
  assert(localModel.name === "sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP", `${relativePath}: local implementation model display name missing`)
  assert(localModel.tool_call === true, `${relativePath}: local implementation model must advertise tool calls`)
  assert(localModel.reasoning === true, `${relativePath}: local implementation model must advertise reasoning support`)
  assert(config.provider?.["local-implementation"]?.models?.["sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP"], `${relativePath}: Qwen3.6 text model must be registered under local-implementation provider`)
  // assert(config.modelRouting?.intelligence === "openai/gpt-5.5", `${relativePath}: intelligence routing must use GPT-5.5`)
  // assert(config.modelRouting?.implementation === "local-implementation/sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP", `${relativePath}: implementation routing must use local model`)
  // assert(config.modelRouting?.verification === "openai/gpt-5.5", `${relativePath}: verification routing must use GPT-5.5`)
  assert(config.mcp?.playwright?.enabled === true, `${relativePath}: playwright MCP must be enabled`)
  assert(!config.mcp?.maven, `${relativePath}: maven MCP must not be configured`)
  assert(
    config.command?.["cf-factory"]?.template?.includes("factory-orchestration"),
    `${relativePath}: cf-factory must use factory-orchestration`
  )
  assert(
    config.command?.["cf-factory"]?.template?.includes("Do not implement application features"),
    `${relativePath}: cf-factory must preserve harness-only guard`
  )
  for (const command of ["cf-vision", "cf-slices", "cf-intervene", "cf-explain-task", "cf-sync-dashboard", "cf-runtime-push"]) {
    assert(config.command?.[command], `${relativePath}: missing ${command} command`)
    assert(config.command[command].description, `${relativePath}: ${command} missing description`)
    assert(config.command[command].template, `${relativePath}: ${command} missing template`)
    assert(config.command[command].agent, `${relativePath}: ${command} missing agent`)
  }
  assert(config.command["cf-vision"].agent === "visioner", `${relativePath}: cf-vision must route to visioner`)
  assert(config.command["cf-vision"].template.includes("intake artifact only"), `${relativePath}: cf-vision must keep Visioner intake-only`)
  assert(config.command["cf-vision"].template.includes("delegate to primary-planner"), `${relativePath}: cf-vision must delegate to primary-planner`)
  assert(config.command["cf-vision"].template.includes("Visioner must not create a plan"), `${relativePath}: cf-vision must forbid Visioner planning`)
  assert(config.command["cf-vision"].template.includes("hand off once, then stop"), `${relativePath}: cf-vision must force one-shot Visioner behavior`)
  assert(config.command["cf-vision"].template.includes("existing-PII detection"), `${relativePath}: cf-vision must push existing PII detection downstream`)
  assert(!config.command["cf-vision"].template.includes("Create or update vision, PRD"), `${relativePath}: cf-vision must not let Visioner create PRD/slices/DAGs`)
  assert(config.command["cf-slices"].agent === "interactive-agent", `${relativePath}: cf-slices must route to interactive-agent`)
  assert(config.command["cf-intervene"].agent === "interactive-agent", `${relativePath}: cf-intervene must route to interactive-agent`)
  assert(config.command["cf-explain-task"].agent === "interactive-agent", `${relativePath}: cf-explain-task must route to interactive-agent`)
  assert(config.command["cf-sync-dashboard"].agent === "runtime-maintainer", `${relativePath}: cf-sync-dashboard must route to runtime-maintainer`)
  assert(config.command["cf-runtime-push"].agent === "runtime-maintainer", `${relativePath}: cf-runtime-push must route to runtime-maintainer`)
  assert(config.command["cf-factory"].agent === "primary-planner", `${relativePath}: cf-factory must route to primary-planner`)
  assert(config.command["cf-review"].agent === "staff-engineer", `${relativePath}: cf-review must route to staff-engineer`)
  assert(config.command["cf-design-review"].agent === "staff-engineer", `${relativePath}: cf-design-review must route to staff-engineer`)

  const values = collectValues(config)
  assert(!values.some((item) => /cf_maven|maven/i.test(item)), `${relativePath}: active config still references Maven`)
}

function validateJsonFile(relativePath, requiredKeys) {
  const value = readJson(relativePath)
  for (const key of requiredKeys) {
    assert(Object.prototype.hasOwnProperty.call(value, key), `${relativePath}: missing required key ${key}`)
  }
  return value
}

function validateNoRuntimeHardcodedDefaults(relativePath) {
  const text = readText(relativePath)
  assert(!text.includes("export * from"), `${relativePath}: must be self-contained; global installs cannot re-export project modules`)
  assert(!text.includes('|| "http://localhost:8711"'), `${relativePath}: must not hardcode default API URL`)
  assert(!text.includes('|| "dev-token"'), `${relativePath}: must not hardcode default API token`)
  assert(text.includes('mode: "file"'), `${relativePath}: missing file-backed fallback mode`)
  assert(text.includes('mode: "postgres"'), `${relativePath}: missing optional postgres mode`)
  assert(text.includes("postgres_push_pending"), `${relativePath}: missing later PostgreSQL push marker`)
  assert(text.includes("/runtime/outbox"), `${relativePath}: runtime writes must use async outbox endpoint`)
  assert(text.includes('write_mode: "async"'), `${relativePath}: runtime writes must declare async write mode`)
  assert(text.includes("requireOrchestrationReceipt"), `${relativePath}: runtime result/review/approval/failure writes must require orchestrator receipt`)
  assert(text.includes("cf_orchestrator receipt is required"), `${relativePath}: missing orchestrator receipt failure message`)
}

function validatePolicyTool(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "deny-by-default",
    "classifyTarget",
    "SECRET_PATH",
    "APPLICATION_PATH",
    "objective_type",
    "operational mutation requires local/dev environment proof",
    "APP_WRITE_ROLES",
    "application code writes require developer role or explicit approval artifact",
    "policy_event_required",
  ]) {
    assert(text.includes(required), `${relativePath}: missing policy behavior ${required}`)
  }
}

function validateOrchestratorTool(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "allowedHandoffs",
    "stateTransitions",
    "stageTransitions",
    "evaluate_transition",
    "visioner may only delegate to primary-planner",
    "developer implementation must use Ram local implementation model",
    "retry decision must be made by immediate parent role",
    "developer cannot close its own implementation",
    "runtime-maintainer cannot make review or closure decisions",
    "orchestration_event_required",
    "Valid recipients:",
    "Valid transitions:",
  ]) {
    assert(text.includes(required), `${relativePath}: missing orchestrator behavior ${required}`)
  }
}

function validateRunMatrixOrchestratorWiring(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "cf_orchestrator denied transition",
    "cf_orchestrator denied handoff",
    "cf_orchestrator denied workflow stage",
    "requireTransition",
    "requireHandoff",
    "routeGuidance",
    "allowed next role(s)",
    "Primary Planner must hand off to principal-product-owner",
    "do not create release-agent/developer/tester handoffs",
    "requireStageTransition",
    "workflow_stage",
    "next_workflow_stage",
    "team_id",
    "artifact_paths",
    "retry decision must be made by immediate parent role",
    "retry count exceeds or equals max retries",
    "previous_status",
    "override_artifact",
    "claim_handoff",
    "handoffs/pending",
    "handoffs/processed",
    "lifecycle_status",
    "received_by",
    "planned -> ready -> claimed -> running before recording handoff",
    "resolveProjectRoot",
    "toRuntimePath",
    "normalizeRuntimeArtifactPath",
    "runtime artifact must be project-relative under .agent-runtime/current",
    'raw === "/"',
    "isHandoffPath",
    "legacy root handoff json",
    "processedPathFor",
    "record_handoff_and_start",
    "const claimId = args.claim_id || `auto-${Date.now()}`",
    "processedPathFor(projectRoot, args.task_id, handoffBody)",
    "received_by: args.to_agent",
    "resulting_task_status: \"running\"",
    "handoff_path: processedPath",
    "create_shard",
    "create_shard_and_start",
    "record_shard_result",
    "rollup_shards",
    "no_downstream_handoff",
    "shard tasks must write shard receipts only",
    "parent task owns downstream handoff",
    "developer shard edit_scope overlaps",
    "requireOrchestrationReceipt",
    "orchestration_receipt from cf_orchestrator_evaluate_transition is required before runtime mutation",
    "orchestration_receipt: tool.schema.string()",
  ]) {
    assert(text.includes(required), `${relativePath}: missing orchestrator wiring ${required}`)
  }
}

function validateMessageTool(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "CODEFACTORY_RUNTIME_MODE",
    "CODEFACTORY_MESSAGE_MODE",
    "runtime_mode: \"file\"",
    "queued_file",
    "backend unavailable",
    "AbortController",
    "opencode-file-backed-message-router",
  ]) {
    assert(text.includes(required), `${relativePath}: missing file-backed message fallback ${required}`)
  }
  assert(!text.includes('|| "http://localhost:8711"'), `${relativePath}: message tool must not default to localhost backend`)
  assert(!text.includes('|| "dev-token"'), `${relativePath}: message tool must not default to dev token`)
}

function validateSafetyNet(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "cf_orchestrator_evaluate_transition",
    "cf_run_matrix_record_handoff",
    "cf_run_matrix_record_handoff_and_start",
    "blocked invalid handoff route",
    "may hand off only to",
    "blocked shard delegation",
    "cf_run_matrix_record_shard_result",
    "cf_run_matrix_create_shard_and_start",
    "may not create same-role shards",
  ]) {
    assert(text.includes(required), `${relativePath}: missing handoff route safety-net check ${required}`)
  }
}

function validateBackendEnforcement() {
  const app = readText("codefactory-platform/backend/app.py")
  for (const required of [
    "validate_orchestration",
    "RECEIPT_REQUIRED_EVENTS",
    "orchestration_receipt is required",
    "orchestrator denied handoff",
    "orchestrator denied transition",
    "/runtime/outbox",
    "/tasks/claim",
    "CODEFACTORY_API_TOKEN is required",
  ]) {
    assert(app.includes(required), `backend/app.py: missing server-side enforcement ${required}`)
  }

  const schema = readText("codefactory-platform/backend/schema.sql")
  for (const table of ["runtime_outbox_events", "orchestration_events", "task_claims", "edit_locks", "evidence_receipts"]) {
    assert(schema.includes(table), `backend/schema.sql: missing ${table}`)
  }
}

function validateChainOfCommand() {
  const rule = readText("project/.opencode/rules/chain-of-command.md")
  for (const required of ["Role Hierarchy", "Required Loop", "Agent Startup Contract", "required inputs", "expected outputs", "downstream next_role", "stop condition", "Context Budget And Parallelization", "A handoff artifact alone is not delegation", "cf_run_matrix_record_handoff_and_start", "cf_run_matrix_create_shard_and_start", "actual OpenCode `task` spawn", "subagent_type` equal to the handoff `to_agent`", "processed `handoff_path`", "Agents must not rely on a passive receiver polling pending handoffs", "subagents are not assumed to be running", "Agents must never start roles outside their direct command", "Retries are parent-owned", "Replacement subagents must factor previous work", "After the pending handoff is recorded", "only the immediate parent may start the allowed direct child role", "otherwise the handoff is incomplete", "Existing PII artifacts take precedence", "bounded same-role shards", "Shards produce receipts only", "Same-role sharding is mandatory", "orchestrator/merge-owner", "Large scope is never a blocker", "SSE disconnect", "Analysis-only exits are forbidden", "last valid artifact owner", "no_downstream_handoff: true", "Allowed Handoffs", "Forbidden Handoffs", "Workflow Stage Machine", "Completion Rule", "cf_orchestrator_*", "Visioner must not", "Developer(Ram local implementation)", "This artifact replaces user-facing clarification questions", "evidence inspected", "rejected alternatives"]) {
    assert(rule.includes(required), `chain-of-command.md: missing ${required}`)
  }

  const allActiveAgents = ["project/.opencode/agents/visioner.md", "project/.opencode/agents/primary-planner.md", "project/.opencode/agents/principal-product-owner.md", "project/.opencode/agents/principal-planner.md", "project/.opencode/agents/principal-engineer.md", "project/.opencode/agents/pir-initiator.md", "project/.opencode/agents/product-owner.md", "project/.opencode/agents/staff-engineer.md", "project/.opencode/agents/developer.md", "project/.opencode/agents/code-reviewer.md", "project/.opencode/agents/tester.md", "project/.opencode/agents/ui-tester.md", "project/.opencode/agents/e2e-runner.md", "project/.opencode/agents/test-lead.md", "project/.opencode/agents/security-reviewer.md", "project/.opencode/agents/database-reviewer.md", "project/.opencode/agents/integration-agent.md", "project/.opencode/agents/release-agent.md", "project/.opencode/agents/runtime-maintainer.md", "project/.opencode/agents/interactive-agent.md", "project/.opencode/agents/consensus-agent.md", "project/.opencode/agents/feature-extractor.md", "project/.opencode/agents/product-strategist.md", "project/.opencode/agents/priority-council.md", "project/.opencode/agents/build-error-resolver.md", "project/.opencode/agents/cpp-build-resolver.md", "project/.opencode/agents/cpp-reviewer.md", "project/.opencode/agents/doc-updater.md", "project/.opencode/agents/docs-lookup.md", "project/.opencode/agents/go-build-resolver.md", "project/.opencode/agents/go-reviewer.md", "project/.opencode/agents/harness-optimizer.md", "project/.opencode/agents/java-build-resolver.md", "project/.opencode/agents/java-reviewer.md", "project/.opencode/agents/loop-operator.md", "project/.opencode/agents/python-reviewer.md", "project/.opencode/agents/python-reviewer-alt.md", "project/.opencode/agents/refactor-cleaner.md", "project/.opencode/agents/rust-reviewer.md", "project/.opencode/agents/tdd-guide.md"]
  for (const agentPath of allActiveAgents) {
    const agent = readText(agentPath)
    assert(agent.includes("## Decisive Action Budget"), `${agentPath}: missing Decisive Action Budget section`)
    assert(agent.includes("**8 exploration operations**"), `${agentPath}: missing 8-exploration budget`)
    assert(new RegExp("do not retry a denied transition", "i").test(agent), `${agentPath}: missing denial guidance`)
    assert(agent.includes("Hand off to the next valid recipient"), `${agentPath}: missing valid recipient handoff guidance`)
    assert(agent.includes("Do not create duplicate markdown summary artifacts"), `${agentPath}: missing no-duplicate-summary rule`)
    assert(agent.includes(".agent-runtime/current/assumptions/"), `${agentPath}: missing assumption artifact guidance`)
    assert(agent.includes("hand off forward through the valid chain"), `${agentPath}: missing handoff-forward guidance`)
    assert(agent.includes("Do not block or stop for ordinary ambiguity"), `${agentPath}: missing no-block-for-ambiguity rule`)
    assert(agent.includes("Only block when"), `${agentPath}: missing limited-block-conditions rule`)
  }
  for (const agentPath of ["project/.opencode/agents/primary-planner.md", "project/.opencode/agents/principal-product-owner.md", "project/.opencode/agents/principal-planner.md", "project/.opencode/agents/principal-engineer.md", "project/.opencode/agents/product-owner.md", "project/.opencode/agents/staff-engineer.md", "project/.opencode/agents/developer.md", "project/.opencode/agents/tester.md"]) {
    const agent = readText(agentPath)
    assert(agent.includes("immediately spawn the receiver with the OpenCode task tool"), `${agentPath}: missing required subagent spawn instruction`)
    assert(agent.includes("subagent_type equal to to_agent"), `${agentPath}: missing subagent_type route enforcement`)
    assert(agent.includes("processed handoff_path"), `${agentPath}: missing processed handoff path prompt requirement`)
    assert(agent.includes("do not claim handoff success"), `${agentPath}: missing failed-spawn blocker requirement`)
  }

  const config = validateJsonFile("project/.opencode/config/chain-of-command.json", ["roles", "allowed_handoffs", "workflow_stages", "stage_transitions", "state_transitions", "required_handoff_fields", "suggested_handoff_fields", "forbidden_actions", "completion_requirements", "model_responsibilities", "enforcement"])
  for (const role of ["visioner", "primary-planner", "principal-product-owner", "principal-planner", "principal-engineer", "pir-initiator", "product-owner", "staff-engineer", "developer", "code-reviewer", "tester", "ui-tester"]) {
    assert(config.roles.includes(role), `chain-of-command.json: missing role ${role}`)
  }
  assert(!config.roles.includes("architect"), "chain-of-command.json: architect must not be in strict role graph")
  assert(config.allowed_handoffs.visioner.length === 1 && config.allowed_handoffs.visioner[0] === "primary-planner", "chain-of-command.json: visioner must only hand off to primary-planner")
  assert(config.allowed_handoffs["primary-planner"].length === 1 && config.allowed_handoffs["primary-planner"][0] === "principal-product-owner", "chain-of-command.json: primary-planner must only hand off to principal-product-owner")
  assert(config.allowed_handoffs["principal-planner"].includes("principal-engineer"), "chain-of-command.json: principal-planner must hand off to principal-engineer")
  assert(config.allowed_handoffs["staff-engineer"].includes("developer"), "chain-of-command.json: staff-engineer must hand off to developer")
  assert(config.stage_transitions.intake.includes("delegated_to_primary_planner"), "chain-of-command.json: intake must delegate to primary planner")
  assert(config.stage_transitions.implementation.includes("staff_implementation_review"), "chain-of-command.json: implementation must return to staff review")
  assert(config.model_responsibilities.planning_and_validation === "gpt-5.5", "chain-of-command.json: planning/validation must be GPT-5.5")
  assert(config.model_responsibilities.implementation.includes("local-implementation"), "chain-of-command.json: implementation must use local Ram model")
  for (const action of ["task_spawn", "handoff", "handoff_claim", "retry", "review", "closure", "task_result", "same_role_shard_create", "same_role_shard_result", "same_role_shard_rollup"]) {
    assert(config.enforcement.orchestration_receipt_required_for.includes(action), `chain-of-command.json: enforcement must require orchestration receipt for ${action}`)
  }
  assert(config.enforcement.raw_task_without_orchestration_receipt === "invalid_non_closable", "chain-of-command.json: raw task bypass must be invalid/non-closable")
  assert(config.enforcement.receiver_missing_handoff_failure_class === "missing_handoff", "chain-of-command.json: receivers must block as missing_handoff")
  assert(config.enforcement.policy_default === "deny", "chain-of-command.json: policy default must be deny")
  assert(config.enforcement.postgres_is_authoritative === true, "chain-of-command.json: PostgreSQL must remain authoritative")
  assert(config.enforcement.planning_read_budget === 8, "chain-of-command.json: planning_read_budget must be 8")
  assert(config.enforcement.assumption_before_block === true, "chain-of-command.json: assumption_before_block must be true")
  assert(config.enforcement.denial_guides_handoff === true, "chain-of-command.json: denial_guides_handoff must be true")
  assert(config.enforcement.direct_parent_spawn_required === true, "chain-of-command.json: direct_parent_spawn_required must be true")
  for (const field of ["workflow_stage", "next_workflow_stage", "team_id", "scope", "expectations", "artifact_paths", "acceptance_criteria"]) {
    assert(config.required_handoff_fields.includes(field), `chain-of-command.json: missing required handoff field ${field}`)
  }
  for (const field of ["contracts", "happy_paths", "edge_cases", "reinitiation_reason"]) {
    assert(config.suggested_handoff_fields.includes(field), `chain-of-command.json: missing suggested handoff field ${field}`)
  }
  for (const field of ["contracts", "happy_paths", "edge_cases", "reinitiation_reason"]) {
    assert(!config.required_handoff_fields.includes(field), `chain-of-command.json: ${field} must not be in required_handoff_fields (move to suggested_handoff_fields)`)
  }
  assert(config.allowed_handoffs.developer.includes("tester"), "chain-of-command.json: developer must hand off to tester")
  assert(!config.allowed_handoffs.developer.includes("release-agent"), "chain-of-command.json: developer must not hand off directly to release-agent")
  assert(config.state_transitions.running.includes("review"), "chain-of-command.json: running must transition to review")
  assert(config.state_transitions.review.includes("done"), "chain-of-command.json: review must transition to done")
}

function validateEdgeCaseContract(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "Every mutating action is tied to a valid task packet",
    "Every path and command is checked against runtime scope before execution",
    "Every task claim is atomic and conflict-safe",
    "Every important edge case has an automated regression test",
    "No Hardcoded Domain Decisions",
    "Operational Mutation Gates",
    "Observability And Replay",
  ]) {
    assert(text.includes(required), `${relativePath}: missing edge-case contract text: ${required}`)
  }
}

function validateDashboardMirror(relativePath) {
  const dashboard = validateJsonFile(relativePath, ["project_name", "run_id", "source_of_truth", "sync_status", "updated_at", "tasks"])
  assert(["files", "postgres"].includes(dashboard.source_of_truth), `${relativePath}: dashboard must identify files or postgres source of truth`)
  assert(typeof dashboard.project_name === "string" && dashboard.project_name.length > 0, `${relativePath}: missing project_name`)
  assert(["synced", "sync_pending", "sync_failed"].includes(dashboard.sync_status), `${relativePath}: invalid sync_status`)
  assert(Array.isArray(dashboard.tasks), `${relativePath}: tasks must be an array`)
  assert(dashboard.orchestration?.loop?.includes("primary-planner"), `${relativePath}: dashboard loop must include strict primary-planner role`)
  assert(!dashboard.orchestration?.loop?.includes("planner"), `${relativePath}: dashboard loop must not advertise legacy planner role`)
  assert(!dashboard.orchestration?.loop?.includes("architect"), `${relativePath}: dashboard loop must not advertise disabled architect role`)
  assert(dashboard.orchestration?.handoff_lifecycle?.includes("processed"), `${relativePath}: dashboard must describe processed handoff lifecycle`)
}

function validateDashboardStatus(relativePath) {
  const text = readText(relativePath)
  for (const required of ["Project name", "Run id", "Parallel Run Safety", "PostgreSQL configured", "Dashboard Contract"]) {
    assert(text.includes(required), `${relativePath}: missing dashboard status text ${required}`)
  }
}

function validateRuntimePushTool(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "push_outbox",
    "runtime-config.json",
    "backend.enabled=true",
    "backend_enabled: false",
    "CODEFACTORY_API_URL",
    "CODEFACTORY_API_TOKEN",
    "/runtime/outbox",
    "archive/pushed-events",
    "receipt_id",
    "postgres_push_pending: false",
  ]) {
    assert(text.includes(required), `${relativePath}: missing runtime push behavior ${required}`)
  }
  assert(!text.includes("export * from"), `${relativePath}: must be self-contained; global installs cannot re-export project modules`)
  assert(!text.includes('Bun.spawn(["find"'), `${relativePath}: must not use Unix find for outbox listing`)
  assert(!text.includes('Bun.spawn(["mkdir"'), `${relativePath}: must not use Unix mkdir for directory creation`)
  assert(!text.includes('Bun.spawn(["rm"'), `${relativePath}: must not use Unix rm for cleanup`)
}

function validateNoShellMkdirInTools() {
  for (const base of [".opencode/tools", "project/.opencode/tools", "global/.config/opencode/tools"]) {
    const dir = path.join(root, base)
    if (!fs.existsSync(dir)) continue
    const files = fs.readdirSync(dir).filter((name) => name.endsWith(".ts"))
    for (const file of files) {
      const relativePath = `${base}/${file}`
      const text = readText(relativePath)
      assert(!text.includes('Bun.spawn(["mkdir"'), `${relativePath}: use node:fs/promises mkdir, not shell mkdir`)
      assert(!text.includes('"mkdir", "-p"'), `${relativePath}: use node:fs/promises mkdir, not mkdir -p`)
    }
  }
}

function validatePlatformAgnosticTools() {
  for (const rulePath of ["project/.opencode/rules/platform-agnostic-tools.md", "global/.config/opencode/rules/platform-agnostic-tools.md"]) {
    const text = readText(rulePath)
    for (const required of ["direct argument-vector execution", "Bun.spawn([executable, ...args])", "node:fs/promises", "Dashboard updates must use `cf_run_matrix_*`", "bash -lc", "There is no standalone `list` tool", "use `glob` for file discovery", "invalid-tool failures must be recorded once"]) {
      assert(text.includes(required), `${rulePath}: missing platform-agnostic tooling rule ${required}`)
    }
  }
  for (const base of ["project/.opencode/tools", "global/.config/opencode/tools"]) {
    const dir = path.join(root, base)
    if (!fs.existsSync(dir)) continue
    const files = fs.readdirSync(dir).filter((name) => name.endsWith(".ts"))
    for (const file of files) {
      const relativePath = `${base}/${file}`
      const text = readText(relativePath)
      assert(!text.includes('["bash", "-lc"'), `${relativePath}: must not execute through bash -lc`)
      assert(!text.includes('["sh", "-c"'), `${relativePath}: must not execute through sh -c`)
      assert(!text.includes('["cmd.exe", "/c"'), `${relativePath}: must not execute through cmd.exe /c`)
      assert(!text.includes('"powershell.exe", "-NoProfile"'), `${relativePath}: must not execute through powershell command wrapper`)
    }
  }
  for (const toolPath of ["project/.opencode/tools/cf_gradle.ts", "project/.opencode/tools/cf_docker.ts", "project/.opencode/tools/cf_kubernetes.ts", "project/.opencode/tools/cf_openapi.ts", "project/.opencode/tools/cf_test.ts"]) {
    const text = readText(toolPath)
    assert(text.includes("./lib/cf_process"), `${toolPath}: must use shared process helper`)
  }
}

function validateSchemaCatalog() {
  const schemas = {
    "project/.opencode/schemas/task-packet.schema.json": ["run_id", "task_id", "agent", "immediate_parent_agent", "objective", "selected_folder", "read_scope", "edit_scope", "execute_scope", "workflow_stage", "next_role", "next_workflow_stage", "acceptance_criteria", "validation", "artifacts", "expected_handoff_artifacts", "handoff_contract", "review_owner", "risk_level", "consensus_needs", "stop_condition", "stuck_detection", "restart_policy"],
    "project/.opencode/schemas/dashboard-task-matrix.schema.json": ["run_id", "source_of_truth", "sync_status", "updated_at", "tasks"],
    "project/.opencode/schemas/intervention.schema.json": ["intervention_id", "project_name", "run_id", "affected_tasks", "instruction", "enforcement", "created_by", "created_at", "status"],
    "project/.opencode/schemas/evidence-receipt.schema.json": ["receipt_id", "run_id", "task_id", "receipt_type", "status", "summary", "evidence", "created_at"],
    "project/.opencode/schemas/policy-event.schema.json": ["event_id", "run_id", "task_id", "operation", "decision", "reason", "created_at"],
    "project/.opencode/schemas/recovery-receipt.schema.json": ["receipt_id", "run_id", "task_id", "failure_class", "retry_count", "max_retries", "immediate_parent_owner", "escalation_owner", "restart_required", "restart_reason", "summary", "created_at"],
    "project/.opencode/schemas/lock-record.schema.json": ["lock_id", "run_id", "task_id", "agent_role", "session_id", "selected_folder", "canonical_scope", "lease_expires_at", "heartbeat_at", "recovery_owner", "status"],
    "project/.opencode/schemas/edge-case-test-matrix.schema.json": ["matrix_id", "updated_at", "cases"],
    "project/.opencode/schemas/chain-of-command.schema.json": ["roles", "allowed_handoffs", "route_contracts", "state_transitions", "forbidden_actions", "completion_requirements"],
    "project/.opencode/schemas/shard-task.schema.json": ["parent_task_id", "shard_id", "agent", "objective", "read_scope", "edit_scope", "execute_scope", "dependency_inputs", "expected_outputs", "merge_owner", "no_downstream_handoff", "stop_condition"],
    "project/.opencode/schemas/shard-receipt.schema.json": ["parent_task_id", "shard_id", "agent", "status", "summary", "evidence", "findings", "dependencies_discovered", "blockers", "recommended_parent_action", "no_downstream_handoff"],
    "project/.opencode/schemas/shard-rollup.schema.json": ["parent_task_id", "agent", "accepted_findings", "rejected_findings", "conflicts", "dependencies_discovered", "blocked_shards", "workflow_stage", "next_role", "next_workflow_stage", "handoff_payload"],
  }
  for (const [schemaPath, required] of Object.entries(schemas)) {
    const schema = validateJsonFile(schemaPath, ["$schema", "title", "type", "required", "properties"])
    assert(schema.type === "object", `${schemaPath}: schema type must be object`)
    for (const key of required) {
      assert(schema.required.includes(key), `${schemaPath}: required array missing ${key}`)
    }
    if (schemaPath.endsWith("task-packet.schema.json")) {
      const handoff = schema.properties?.handoff_contract
      assert(handoff?.properties?.required_tool?.const === "cf_run_matrix_record_handoff_and_start", `${schemaPath}: handoff_contract must require atomic handoff-and-start tool`)
      assert(handoff?.properties?.orchestrator_action?.const === "record_handoff", `${schemaPath}: handoff_contract must require record_handoff orchestration action`)
      assert(schema.properties?.agent?.description?.includes("handoff_contract.from_agent"), `${schemaPath}: agent must document equality with handoff_contract.from_agent`)
      assert(schema.properties?.next_role?.description?.includes("handoff_contract.to_agent"), `${schemaPath}: next_role must document equality with handoff_contract.to_agent`)
      assert(schema.properties?.workflow_stage?.description?.includes("handoff_contract.workflow_stage"), `${schemaPath}: workflow_stage must document equality with handoff_contract.workflow_stage`)
      assert(schema.properties?.next_workflow_stage?.description?.includes("handoff_contract.next_workflow_stage"), `${schemaPath}: next_workflow_stage must document equality with handoff_contract.next_workflow_stage`)
    }
    if (schemaPath.endsWith("shard-rollup.schema.json")) {
      const payload = schema.properties?.handoff_payload
      assert(payload?.required?.includes("required_tool"), `${schemaPath}: handoff_payload must require required_tool`)
      assert(payload?.properties?.required_tool?.const === "cf_run_matrix_record_handoff_and_start", `${schemaPath}: handoff_payload must require atomic handoff-and-start tool`)
      assert(payload?.properties?.orchestrator_action?.const === "record_handoff", `${schemaPath}: handoff_payload must require record_handoff orchestration action`)
      assert(schema.properties?.agent?.description?.includes("handoff_payload.from_agent"), `${schemaPath}: agent must document equality with handoff_payload.from_agent`)
      assert(schema.properties?.workflow_stage?.description?.includes("handoff_payload.workflow_stage"), `${schemaPath}: workflow_stage must document equality with handoff_payload.workflow_stage`)
      assert(schema.properties?.next_role?.description?.includes("handoff_payload.to_agent"), `${schemaPath}: next_role must document equality with handoff_payload.to_agent`)
      assert(schema.properties?.next_workflow_stage?.description?.includes("handoff_payload.next_workflow_stage"), `${schemaPath}: next_workflow_stage must document equality with handoff_payload.next_workflow_stage`)
    }
  }
}

function validateRouteEqualityFixtures() {
  const chain = readJson("project/.opencode/config/chain-of-command.json")
  const validTask = readJson("project/.opencode/fixtures/valid-task-packet.json")
  assertTaskPacketRouteEquality(validTask, "valid-task-packet.json")
  assertRouteLegality(validTask.agent, validTask.next_role, validTask.workflow_stage, validTask.next_workflow_stage, chain, "valid-task-packet.json")

  const invalidTask = readJson("project/.opencode/fixtures/invalid-task-packet-route-mismatch.json")
  assertThrows(() => assertTaskPacketRouteEquality(invalidTask, "invalid-task-packet-route-mismatch.json"), "invalid task packet route mismatch")
  const invalidTaskRoute = readJson("project/.opencode/fixtures/invalid-task-packet-illegal-route.json")
  assertTaskPacketRouteEquality(invalidTaskRoute, "invalid-task-packet-illegal-route.json")
  assertThrows(() => assertRouteLegality(invalidTaskRoute.agent, invalidTaskRoute.next_role, invalidTaskRoute.workflow_stage, invalidTaskRoute.next_workflow_stage, chain, "invalid-task-packet-illegal-route.json"), "invalid task packet illegal route")
  const invalidTaskRouteTuple = readJson("project/.opencode/fixtures/invalid-task-packet-illegal-route-tuple.json")
  assertTaskPacketRouteEquality(invalidTaskRouteTuple, "invalid-task-packet-illegal-route-tuple.json")
  assertThrows(() => assertRouteLegality(invalidTaskRouteTuple.agent, invalidTaskRouteTuple.next_role, invalidTaskRouteTuple.workflow_stage, invalidTaskRouteTuple.next_workflow_stage, chain, "invalid-task-packet-illegal-route-tuple.json"), "invalid task packet illegal route tuple")

  const validRollup = readJson("project/.opencode/fixtures/valid-shard-rollup.json")
  assertShardRollupRouteEquality(validRollup, "valid-shard-rollup.json")
  assertRouteLegality(validRollup.agent, validRollup.next_role, validRollup.workflow_stage, validRollup.next_workflow_stage, chain, "valid-shard-rollup.json")

  const invalidRollup = readJson("project/.opencode/fixtures/invalid-shard-rollup-route-mismatch.json")
  assertThrows(() => assertShardRollupRouteEquality(invalidRollup, "invalid-shard-rollup-route-mismatch.json"), "invalid shard rollup route mismatch")
  const invalidRollupRoute = readJson("project/.opencode/fixtures/invalid-shard-rollup-illegal-route.json")
  assertShardRollupRouteEquality(invalidRollupRoute, "invalid-shard-rollup-illegal-route.json")
  assertThrows(() => assertRouteLegality(invalidRollupRoute.agent, invalidRollupRoute.next_role, invalidRollupRoute.workflow_stage, invalidRollupRoute.next_workflow_stage, chain, "invalid-shard-rollup-illegal-route.json"), "invalid shard rollup illegal route")
}

function validateHostGlobalReplication() {
  if (!hostGlobalRoot || !fs.existsSync(hostGlobalRoot)) return
  for (const relativePath of [
    "config/chain-of-command.json",
    "schemas/task-packet.schema.json",
    "schemas/shard-rollup.schema.json",
    "schemas/chain-of-command.schema.json",
    "fixtures/valid-task-packet.json",
    "fixtures/invalid-task-packet-route-mismatch.json",
    "fixtures/invalid-task-packet-illegal-route.json",
    "fixtures/invalid-task-packet-illegal-route-tuple.json",
    "fixtures/valid-shard-rollup.json",
    "fixtures/invalid-shard-rollup-route-mismatch.json",
    "fixtures/invalid-shard-rollup-illegal-route.json",
  ]) {
    const projectPath = path.join(root, "project/.opencode", relativePath)
    const globalPath = path.join(root, "global/.config/opencode", relativePath)
    const hostPath = path.join(hostGlobalRoot, relativePath)
    assert(fs.existsSync(projectPath), `project/.opencode/${relativePath}: replicated source missing`)
    assert(fs.existsSync(globalPath), `global/.config/opencode/${relativePath}: replicated mirror missing`)
    assert(fs.existsSync(hostPath), `${hostPath}: host global replica missing`)
    const projectText = normalizeText(fs.readFileSync(projectPath, "utf8"))
    assert(normalizeText(fs.readFileSync(globalPath, "utf8")) === projectText, `${relativePath}: in-repo global replica differs from project`)
    assert(normalizeText(fs.readFileSync(hostPath, "utf8")) === projectText, `${relativePath}: host global replica differs from project`)
  }
}

function assertTaskPacketRouteEquality(packet, label) {
  assert(packet.agent === packet.handoff_contract?.from_agent, `${label}: agent must equal handoff_contract.from_agent`)
  assert(packet.next_role === packet.handoff_contract?.to_agent, `${label}: next_role must equal handoff_contract.to_agent`)
  assert(packet.workflow_stage === packet.handoff_contract?.workflow_stage, `${label}: workflow_stage must equal handoff_contract.workflow_stage`)
  assert(packet.next_workflow_stage === packet.handoff_contract?.next_workflow_stage, `${label}: next_workflow_stage must equal handoff_contract.next_workflow_stage`)
}

function assertShardRollupRouteEquality(rollup, label) {
  assert(rollup.agent === rollup.handoff_payload?.from_agent, `${label}: agent must equal handoff_payload.from_agent`)
  assert(rollup.workflow_stage === rollup.handoff_payload?.workflow_stage, `${label}: workflow_stage must equal handoff_payload.workflow_stage`)
  assert(rollup.next_role === rollup.handoff_payload?.to_agent, `${label}: next_role must equal handoff_payload.to_agent`)
  assert(rollup.next_workflow_stage === rollup.handoff_payload?.next_workflow_stage, `${label}: next_workflow_stage must equal handoff_payload.next_workflow_stage`)
}

function assertRouteLegality(fromAgent, toAgent, workflowStage, nextWorkflowStage, chain, label) {
  assert(chain.allowed_handoffs?.[fromAgent]?.includes(toAgent), `${label}: ${fromAgent} may not hand off to ${toAgent}`)
  assert(chain.stage_transitions?.[workflowStage]?.includes(nextWorkflowStage), `${label}: ${workflowStage} may not transition to ${nextWorkflowStage}`)
  assert(chain.route_contracts?.some((route) => route.from_role === fromAgent && route.to_role === toAgent && route.from_workflow_stage === workflowStage && route.to_workflow_stage === nextWorkflowStage), `${label}: ${fromAgent} ${workflowStage} may not hand off to ${toAgent} ${nextWorkflowStage}`)
}

function assertThrows(fn, label) {
  try {
    fn()
  } catch (_error) {
    return
  }
  throw new Error(`${label}: expected validation failure`)
}

function validateEdgeCaseMatrix(relativePath) {
  const matrix = validateJsonFile(relativePath, ["matrix_id", "updated_at", "cases"])
  assert(Array.isArray(matrix.cases), `${relativePath}: cases must be an array`)
  for (const category of ["secret", "boundary", "domain_data"]) {
    assert(matrix.cases.some((item) => item.category === category), `${relativePath}: missing ${category} case`)
  }
}

function validateAgentMetadataCompleteness() {
  const agentsDir = path.join(root, "project/.opencode/agents")
  const agents = fs.readdirSync(agentsDir).filter((name) => name.endsWith(".md"))
  for (const agent of agents) {
    const relativePath = `project/.opencode/agents/${agent}`
    const text = readText(relativePath).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
    assert(text.startsWith("---\n"), `${relativePath}: missing frontmatter start`)
    const end = text.indexOf("\n---", 4)
    assert(end > 0, `${relativePath}: missing frontmatter end`)
    const frontmatter = text.slice(4, end)
    for (const field of ["description:", "mode:", "permission:"]) {
      assert(frontmatter.includes(field), `${relativePath}: missing ${field} frontmatter`)
    }
  }
}

function validateOperationalAndBoundaryRules() {
  const autonomy = readText("project/.opencode/rules/factory-autonomy.md")
  for (const required of [
    "Missing task context",
    "deny by default",
    "No Hardcoded Domain Decisions",
    "PostgreSQL reference/configuration tables",
    "If required configuration is missing, stop and record a blocker",
  ]) {
    assert(autonomy.includes(required), `factory-autonomy.md: missing runtime boundary rule ${required}`)
  }

  const roles = readText("project/.opencode/rules/role-owned-folders-and-sessions.md")
  for (const required of ["sync_pending", "sync_failed", "Task claims and edit locks must be atomic in PostgreSQL", "Failures must be classified before retry or handoff", "Stuck Subagent Restart Contract", "stuck_subagent", "missing_handoff", "immediate parent agent owns the restart decision"]) {
    assert(roles.includes(required), `role-owned-folders-and-sessions.md: missing dashboard/lock/failure contract ${required}`)
  }
  assert(roles.includes("Visioner One-Shot Rule"), "role-owned-folders-and-sessions.md: must use one-shot Visioner rule")
  assert(!roles.includes("Visioner Long-Running Rule"), "role-owned-folders-and-sessions.md: must not describe Visioner as long-running")
  assert(roles.includes("Shards are receipts-only and must not create downstream handoffs"), "role-owned-folders-and-sessions.md: must define shard receipts-only contract")
  assert(roles.includes("must not manually edit `.agent-runtime/current/dashboard/task-matrix.json`"), "role-owned-folders-and-sessions.md: must forbid manual dashboard edits")
  assert(roles.includes("cf_run_matrix_upsert_task"), "role-owned-folders-and-sessions.md: must route dashboard updates through tools")
}

function validateSandboxAutonomyNoSecretHardStop() {
  for (const file of ["project/AGENTS.md", "global/.config/opencode/AGENTS.md", "project/.opencode/rules/factory-autonomy.md", "project/.opencode/rules/edge-case-ready-harness.md", ".opencode/rules/chain-of-command.md", "project/.opencode/rules/chain-of-command.md", "global/.config/opencode/rules/chain-of-command.md"]) {
    const text = readText(file)
    assert(!text.includes("Secret or `.env` access is required"), `${file}: must not hard-stop on sandbox env reads`)
    assert(!text.includes("secret access denial for `.env`"), `${file}: must not deny sandbox env reads categorically`)
    assert(!text.includes("disabled tools, secret access"), `${file}: must distinguish secret exposure from sandbox env reads`)
  }
}

function validateAgent(relativePath) {
  const text = readText(relativePath).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  assert(text.includes("permission:\n  read: allow"), `${relativePath}: agent permission frontmatter must be an object`)
  assert(!/"ask"|"deny"/.test(text), `${relativePath}: contains ask/deny permission strings`)
  assert(text.includes("## Startup Contract"), `${relativePath}: missing Startup Contract section`)
  assert(text.includes("required inputs"), `${relativePath}: startup contract must name required inputs`)
  assert(text.includes("expected outputs"), `${relativePath}: startup contract must name expected outputs`)
  assert(text.includes("downstream next_role"), `${relativePath}: startup contract must force known downstream next_role`)
  assert(text.includes("stop condition"), `${relativePath}: startup contract must name stop condition`)
  assert(text.includes("A handoff file is not delegation"), `${relativePath}: startup contract must forbid artifact-only handoff`)
  assert(text.includes("cf_run_matrix_record_handoff_and_start"), `${relativePath}: startup contract must require atomic handoff/start tool`)
  assert(text.includes("cf_run_matrix_create_shard_and_start"), `${relativePath}: startup contract must require atomic shard/start tool`)
  assert(text.includes("Never start agents outside your direct command"), `${relativePath}: startup contract must forbid out-of-chain starts`)
  assert(text.includes("Parent agents own retries"), `${relativePath}: startup contract must enforce parent-owned retries`)
  assert(text.includes("continue from there instead of starting from scratch"), `${relativePath}: restarted child must continue from previous artifacts`)
}

function validateNoUserClarificationPrompts() {
  const forbidden = [
    "Question for user",
    "Please clarify",
    "I need your clarification",
    "request clarification from the user",
    "ask me only",
    "ask only for blocking decisions",
    "blocking user clarification",
    "human clarification",
  ]
  const requiredRule = "This artifact replaces user-facing clarification questions"
  for (const base of [".opencode/agents", "project/.opencode/agents", "global/.config/opencode/agents"]) {
    const dir = path.join(root, base)
    if (!fs.existsSync(dir)) continue
    for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".md"))) {
      const relativePath = `${base}/${file}`
      const text = readText(relativePath)
      for (const phrase of forbidden) {
        assert(!text.includes(phrase), `${relativePath}: must not contain user-facing clarification prompt phrase: ${phrase}`)
      }
      if (!text.includes("disable: true")) {
        assert(text.includes("assumption") || text.includes("blocker") || text.includes("handoff"), `${relativePath}: active agents must route ambiguity through assumptions, blockers, or handoffs`)
      }
    }
  }
  for (const rulePath of [".opencode/rules/chain-of-command.md", "project/.opencode/rules/chain-of-command.md", "global/.config/opencode/rules/chain-of-command.md"]) {
    const text = readText(rulePath)
    assert(text.includes(requiredRule), `${rulePath}: missing global no-user-clarification assumption artifact rule`)
  }
}

function validateSameRoleShardingPrompts() {
  const shardAllowed = ["primary-planner","principal-product-owner","principal-planner","principal-engineer","product-owner","staff-engineer","developer","code-reviewer","tester","ui-tester","test-lead","security-reviewer","database-reviewer","integration-agent","runtime-maintainer","release-agent"]
  const shardDenied = ["visioner", "pir-initiator", "interactive-agent"]
  for (const base of [".opencode/agents", "project/.opencode/agents", "global/.config/opencode/agents"]) {
    for (const role of shardAllowed) {
      const file = `${base}/${role}.md`
      if (!exists(file)) continue
      const text = readText(file)
      assert(text.includes("## Same-Role Sharding"), `${file}: missing same-role sharding section`)
      assert(text.includes("cf_run_matrix_create_shard_and_start"), `${file}: shard-capable agent must use atomic create_shard_and_start tool`)
      assert(text.includes("cf_run_matrix_record_shard_result"), `${file}: shard-capable agent must use shard result tool`)
      assert(text.includes("cf_run_matrix_rollup_shards"), `${file}: shard-capable parent must roll up shards`)
      assert(text.includes("orchestrator/merge-owner"), `${file}: shard-capable agent must become orchestrator/merge-owner for large scope`)
      assert(text.includes("Large scope is not a blocker"), `${file}: large scope must not block; agent must shard`)
      assert(text.includes("create bounded same-role secondary agents"), `${file}: shard-capable agent must create secondary same-role agents`)
      assert(text.includes("exactly one valid downstream handoff"), `${file}: shard-capable parent must own one downstream handoff`)
    }
    for (const role of shardDenied) {
      const file = `${base}/${role}.md`
      if (!exists(file)) continue
      const text = readText(file)
      assert(text.includes("Do not create same-role shards"), `${file}: role must explicitly forbid sharding`)
    }
  }
}

function validateToolAvailabilityPrompts() {
  for (const base of ["project/.opencode/agents", "global/.config/opencode/agents"]) {
    const dir = path.join(root, base)
    if (!fs.existsSync(dir)) continue
    for (const fileName of fs.readdirSync(dir).filter((name) => name.endsWith(".md"))) {
      const file = `${base}/${fileName}`
      const text = readText(file)
      assert(text.includes("## Tool Availability"), `${file}: missing tool availability section`)
      assert(text.includes("Do not call an unavailable `list` tool"), `${file}: must forbid unavailable list tool`)
      assert(text.includes("use `glob` for file discovery"), `${file}: must specify glob replacement for list`) 
      assert(text.includes("Do not repeat the same unavailable tool call"), `${file}: must stop invalid-tool loops`)
    }
  }
}

for (const config of ["project/opencode.jsonc", "global/.config/opencode/opencode.jsonc"]) {
  validateConfig(config)
}

for (const required of [
  "project/.opencode/tools/cf_run_matrix.ts",
  "global/.config/opencode/tools/cf_run_matrix.ts",
  "project/.opencode/rules/role-owned-folders-and-sessions.md",
  "global/.config/opencode/rules/role-owned-folders-and-sessions.md",
  "project/.opencode/rules/platform-agnostic-tools.md",
  "global/.config/opencode/rules/platform-agnostic-tools.md",
  "project/.opencode/agents/interactive-agent.md",
  "project/.opencode/agents/primary-planner.md",
  "global/.config/opencode/agents/primary-planner.md",
  "project/.opencode/agents/principal-product-owner.md",
  "global/.config/opencode/agents/principal-product-owner.md",
  "project/.opencode/agents/staff-engineer.md",
  "global/.config/opencode/agents/staff-engineer.md",
  "global/.config/opencode/agents/interactive-agent.md",
  "project/.opencode/rules/edge-case-ready-harness.md",
  "project/.agent-runtime/current/dashboard/task-matrix.json",
  "project/.agent-runtime/current/dashboard/status.md",
  "project/.agent-runtime/current/runtime-config.json",
  "project/.agent-runtime/current/interventions/README.md",
  "tools/generate_dashboard_status.js",
  "docs/codefactory-command-catalog.md",
  "project/opencode.jsonc",
  "global/.config/opencode/opencode.jsonc",
  "project/.agent-runtime/current/outbox/README.md",
  "project/.opencode/tools/cf_policy.ts",
  "project/.opencode/tools/cf_runtime_push.ts",
  "global/.config/opencode/tools/cf_runtime_push.ts",
  "project/.opencode/tools/cf_orchestrator.ts",
  "project/.opencode/rules/chain-of-command.md",
  "project/.opencode/config/chain-of-command.json",
  "global/.config/opencode/config/chain-of-command.json",
  "project/.opencode/schemas/shard-task.schema.json",
  "project/.opencode/schemas/shard-receipt.schema.json",
  "project/.opencode/schemas/shard-rollup.schema.json",
  "project/.agent-runtime/current/tests/edge-case-test-matrix.json",
  "codefactory-platform/backend/app.py",
  "codefactory-platform/backend/schema.sql",
  "codefactory-platform/backend/README.md",
]) {
  assert(exists(required), `${required}: required harness file missing`)
}

validateNoRuntimeHardcodedDefaults("project/.opencode/tools/cf_runtime.ts")
validateNoRuntimeHardcodedDefaults("global/.config/opencode/tools/cf_runtime.ts")
validateRuntimePushTool("project/.opencode/tools/cf_runtime_push.ts")
validateRuntimePushTool("global/.config/opencode/tools/cf_runtime_push.ts")
validateNoShellMkdirInTools()
validatePlatformAgnosticTools()
validatePolicyTool("project/.opencode/tools/cf_policy.ts")
validateOrchestratorTool("project/.opencode/tools/cf_orchestrator.ts")
validateRunMatrixOrchestratorWiring("project/.opencode/tools/cf_run_matrix.ts")
validateMessageTool("project/.opencode/tools/cf_message.ts")
validateMessageTool("global/.config/opencode/tools/cf_message.ts")
validateSafetyNet("project/.opencode/plugins/codefactory-safety-net.js")
validateSafetyNet("global/.config/opencode/plugins/codefactory-safety-net.js")
validateBackendEnforcement()
validateChainOfCommand()
validateEdgeCaseContract("project/.opencode/rules/edge-case-ready-harness.md")
validateDashboardMirror("project/.agent-runtime/current/dashboard/task-matrix.json")
validateDashboardStatus("project/.agent-runtime/current/dashboard/status.md")
validateSchemaCatalog()
validateRouteEqualityFixtures()
validateHostGlobalReplication()
validateEdgeCaseMatrix("project/.agent-runtime/current/tests/edge-case-test-matrix.json")
validateAgentMetadataCompleteness()
validateOperationalAndBoundaryRules()
validateSandboxAutonomyNoSecretHardStop()
validateNoUserClarificationPrompts()
validateSameRoleShardingPrompts()
validateToolAvailabilityPrompts()

for (const agent of ["visioner", "developer", "primary-planner", "principal-product-owner", "principal-planner", "principal-engineer", "pir-initiator", "product-owner", "staff-engineer"]) {
  validateAgent(`project/.opencode/agents/${agent}.md`)
  validateAgent(`global/.config/opencode/agents/${agent}.md`)
}

for (const agentPath of ["project/.opencode/agents/visioner.md", "global/.config/opencode/agents/visioner.md"]) {
  const text = readText(agentPath)
  assert(text.includes("Delegate only to `primary-planner`"), `${agentPath}: visioner must delegate only to primary-planner`)
  assert(text.includes("one valid handoff to `primary-planner`"), `${agentPath}: visioner must perform one-shot handoff`)
  assert(text.includes("After successful handoff, stop"), `${agentPath}: visioner must stop after handoff`)
  assert(text.includes("Do not enhance requirements"), `${agentPath}: visioner must not enhance requirements`)
  assert(text.includes("Never launch or invoke developer"), `${agentPath}: visioner must not invoke developers or downstream roles`)
  assert(text.includes("Do not inspect task packets"), `${agentPath}: visioner must not inspect task packets or phases`)
  assert(text.includes("Maximum intake depth"), `${agentPath}: visioner must define shallow intake depth`)
  assert(text.includes("action: record_handoff"), `${agentPath}: visioner must use record_handoff action for delegation`)
  assert(text.includes("from_status: running"), `${agentPath}: visioner handoff must start from running status`)
  assert(text.includes("to_status: handoff"), `${agentPath}: visioner handoff must transition to handoff status`)
  assert(text.includes("Do not use `assign_child_task`"), `${agentPath}: visioner must not use assign_child_task for handoff`)
  assert(text.includes("No long reasoning prose"), `${agentPath}: visioner must force terse output`)
}

for (const agentPath of ["project/.opencode/agents/primary-planner.md", "global/.config/opencode/agents/primary-planner.md"]) {
  const text = readText(agentPath)
  assert(text.includes("Route card: `primary-planner` may hand off only to `principal-product-owner`"), `${agentPath}: primary-planner route card must name principal-product-owner`)
  assert(text.includes("never directly to `principal-engineer`"), `${agentPath}: primary-planner route card must forbid principal-engineer shortcut`)
  assert(text.includes("If the user or Visioner asks for a release-agent task"), `${agentPath}: primary-planner must route release-agent requests through PPO`)
  assert(text.includes("detects existing PII state"), `${agentPath}: primary-planner must detect existing PIIs`)
  assert(text.includes("compact index of requirement sources"), `${agentPath}: primary-planner must index large intake`)
  assert(text.includes("do not load everything into chat"), `${agentPath}: primary-planner must protect context budget`)
  assert(text.includes("continue to `principal-product-owner`"), `${agentPath}: primary-planner must continue forward instead of returning to Visioner`)
  assert(text.includes("Do not ask a clarifying question"), `${agentPath}: primary-planner must not ask user clarifying questions`)
  assert(text.includes("durable assumption/routing artifact"), `${agentPath}: primary-planner must write assumption/routing artifact`)
  assert(text.includes("SSE disconnect"), `${agentPath}: primary-planner must recover timeout/SSE artifacts`)
  assert(text.includes("last valid artifact owner"), `${agentPath}: primary-planner must resume from latest artifact owner`)
  assert(text.includes("cf_run_matrix_rollup_shards"), `${agentPath}: primary-planner must roll up shards before handoff`)
  assert(text.includes("dispatcher/merge owner"), `${agentPath}: primary-planner must dispatch secondary planner shards for huge scope`)
  assert(text.includes("secondary `primary-planner` shards"), `${agentPath}: primary-planner must create same-role secondary planner shards`)
  assert(text.includes("must not personally read every task packet or phase"), `${agentPath}: primary-planner must not consume the whole project context`)
  assert(text.includes("Do not stop after analysis"), `${agentPath}: primary-planner must not analysis-exit`)
  assert(text.includes("No long reasoning prose"), `${agentPath}: primary-planner must force terse output`)
  assert(!text.includes("Question for user"), `${agentPath}: must not contain user-question pattern`)
  assert(!text.includes("Please clarify"), `${agentPath}: must not contain clarification prompt pattern`)
}

for (const agentPath of ["project/.opencode/agents/principal-product-owner.md", "global/.config/opencode/agents/principal-product-owner.md"]) {
  const text = readText(agentPath)
  assert(text.includes("Route card: `principal-product-owner` may hand off only to `principal-planner`"), `${agentPath}: PPO route card must name principal-planner`)
  assert(text.includes("Do not hand back to Visioner"), `${agentPath}: principal-product-owner must not route clarification back to Visioner`)
  assert(text.includes("do not ask the user for normal ambiguity"), `${agentPath}: principal-product-owner must not ask user for normal ambiguity`)
  assert(text.includes(".agent-runtime/current/assumptions/"), `${agentPath}: principal-product-owner must record assumptions`) 
  assert(text.includes("SSE disconnect"), `${agentPath}: principal-product-owner must recover timeout/SSE artifacts`)
  assert(text.includes("cf_run_matrix_rollup_shards"), `${agentPath}: principal-product-owner must roll up shards before handoff`)
  assert(text.includes("Do not stop after producing analysis"), `${agentPath}: principal-product-owner must not analysis-exit`)
  assert(!text.includes("blocking user clarification"), `${agentPath}: must not contain blocking user clarification route`)
}

for (const agentPath of ["project/.opencode/agents/principal-planner.md", "global/.config/opencode/agents/principal-planner.md"]) {
  const text = readText(agentPath)
  assert(text.includes("Route card: `principal-planner` may hand off only to `principal-engineer`"), `${agentPath}: principal-planner route card must name principal-engineer`)
  assert(text.includes("Detect existing PIIs before creating new ones"), `${agentPath}: principal-planner must detect existing PIIs`)
  assert(text.includes("Oversized PIIs must be split"), `${agentPath}: principal-planner must split oversized PIIs`)
  assert(text.includes("parallelizable"), `${agentPath}: principal-planner must mark parallel DAG candidates`)
  assert(text.includes("SSE disconnect"), `${agentPath}: principal-planner must recover timeout/SSE artifacts`)
  assert(text.includes("last valid artifact owner"), `${agentPath}: principal-planner must resume from latest artifact owner`)
  assert(text.includes("cf_run_matrix_rollup_shards"), `${agentPath}: principal-planner must roll up shards before handoff`)
  assert(text.includes("only successful exit is a recorded handoff to `principal-engineer`"), `${agentPath}: principal-planner must hand off to principal-engineer`)
}

for (const agentPath of ["project/.opencode/agents/principal-engineer.md", "global/.config/opencode/agents/principal-engineer.md"]) {
  const text = readText(agentPath)
  assert(text.includes("SSE disconnect"), `${agentPath}: principal-engineer must recover timeout/SSE artifacts`)
  assert(text.includes("cf_run_matrix_rollup_shards"), `${agentPath}: principal-engineer must roll up shards before handoff`)
  assert(text.includes("Do not stop after technical analysis"), `${agentPath}: principal-engineer must not analysis-exit`)
  assert(text.includes("recorded handoff to `pir-initiator`"), `${agentPath}: principal-engineer must hand off toward PIR initiation`)
}

for (const agentPath of ["project/.opencode/agents/architect.md", "global/.config/opencode/agents/architect.md"]) {
  const text = readText(agentPath)
  assert(text.includes("disable: true"), `${agentPath}: architect must be disabled in strict chain`)
}

const runtimeRule = readText("project/.opencode/rules/role-owned-folders-and-sessions.md")
assert(runtimeRule.includes("Visioner One-Shot Rule"), "runtime rule missing visioner one-shot section")
assert(runtimeRule.includes("Dashboard Contract"), "runtime rule missing dashboard contract section")
assert(runtimeRule.includes("immediate parent agent"), "runtime rule missing immediate parent retry ownership")

for (const rulePath of ["project/.opencode/rules/multi-llm-support.md", "global/.config/opencode/rules/multi-llm-support.md"]) {
  const rule = readText(rulePath)
  assert(rule.includes("GPT-5.5 owns"), `${rulePath}: missing GPT-5.5 intelligence ownership rule`)
  assert(rule.includes("sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP"), `${rulePath}: missing local implementation model rule`)
  assert(rule.includes("post-implementation verification"), `${rulePath}: missing GPT-5.5 verification return rule`)
}

console.log("opencode harness validation ok")
