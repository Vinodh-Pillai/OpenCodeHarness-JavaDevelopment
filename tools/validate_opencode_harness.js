const fs = require("fs")
const path = require("path")

const root = path.resolve(__dirname, "..")

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), "utf8"))
}

function readText(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8")
}

function exists(relativePath) {
  return fs.existsSync(path.join(root, relativePath))
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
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
  assert(config.permission?.["cf_run_matrix_*"] === "allow", `${relativePath}: missing cf_run_matrix_* allow`)
  assert(config.permission?.["cf_runtime_push_*"] === "allow", `${relativePath}: missing cf_runtime_push_* allow`)
  assert(config.permission?.["cf_gradle_*"] === "allow", `${relativePath}: missing cf_gradle_* allow`)
  assert(config.permission?.["cf_orchestrator_*"] === "allow", `${relativePath}: missing cf_orchestrator_* allow`)
  assert(config.permission?.["cf_policy_*"] === "allow", `${relativePath}: missing cf_policy_* allow`)
  assert(config.model === "local-llm/saricles/Qwen3-Coder-Next-NVFP4-GB10", `${relativePath}: default model must route to reachable local LLM`)
  assert(config.small_model === "local-llm/saricles/Qwen3-Coder-Next-NVFP4-GB10", `${relativePath}: small_model must route to reachable local LLM`)
  assert(config.provider?.["local-llm"]?.options?.baseURL === "http://192.168.4.103:8000/v1", `${relativePath}: local-llm endpoint mismatch`)
  assert(config.provider?.["local-llm"]?.options?.timeout === 900000, `${relativePath}: local-llm timeout missing`)
  assert(config.provider?.["local-llm"]?.options?.chunkTimeout === 120000, `${relativePath}: local-llm chunkTimeout missing`)
  assert(config.provider?.["local-llm"]?.models?.["saricles/Qwen3-Coder-Next-NVFP4-GB10"]?.name === "saricles/Qwen3-Coder-Next-NVFP4-GB10", `${relativePath}: local-llm model missing`)
  assert(config.provider?.["local-implementation"]?.options?.baseURL === "http://192.168.4.103:8000/v1", `${relativePath}: local implementation model endpoint mismatch`)
  assert(config.provider?.["local-implementation"]?.options?.timeout === 900000, `${relativePath}: local implementation timeout missing`)
  assert(config.provider?.["local-implementation"]?.options?.chunkTimeout === 120000, `${relativePath}: local implementation chunkTimeout missing`)
  assert(config.provider?.["local-implementation"]?.name === "Local Implementation Model", `${relativePath}: local implementation provider display name missing`)
  const localModel = config.provider?.["local-implementation"]?.models?.["saricles/Qwen3-Coder-Next-NVFP4-GB10"]
  assert(localModel, `${relativePath}: local implementation model missing`)
  assert(localModel.name === "saricles/Qwen3-Coder-Next-NVFP4-GB10", `${relativePath}: local implementation model display name missing`)
  // assert(config.modelRouting?.intelligence === "openai/gpt-5.5", `${relativePath}: intelligence routing must use GPT-5.5`)
  // assert(config.modelRouting?.implementation === "local-implementation/saricles/Qwen3-Coder-Next-NVFP4-GB10", `${relativePath}: implementation routing must use local model`)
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
  assert(config.command["cf-slices"].agent === "interactive-agent", `${relativePath}: cf-slices must route to interactive-agent`)
  assert(config.command["cf-intervene"].agent === "interactive-agent", `${relativePath}: cf-intervene must route to interactive-agent`)
  assert(config.command["cf-explain-task"].agent === "interactive-agent", `${relativePath}: cf-explain-task must route to interactive-agent`)
  assert(config.command["cf-sync-dashboard"].agent === "runtime-maintainer", `${relativePath}: cf-sync-dashboard must route to runtime-maintainer`)
  assert(config.command["cf-runtime-push"].agent === "runtime-maintainer", `${relativePath}: cf-runtime-push must route to runtime-maintainer`)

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
    "evaluate_transition",
    "retry decision must be made by immediate parent role",
    "developer cannot close its own implementation",
    "runtime-maintainer cannot make review or closure decisions",
    "orchestration_event_required",
  ]) {
    assert(text.includes(required), `${relativePath}: missing orchestrator behavior ${required}`)
  }
}

function validateRunMatrixOrchestratorWiring(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "cf_orchestrator denied transition",
    "cf_orchestrator denied handoff",
    "requireTransition",
    "requireHandoff",
    "retry decision must be made by immediate parent role",
    "retry count exceeds or equals max retries",
    "previous_status",
    "override_artifact",
  ]) {
    assert(text.includes(required), `${relativePath}: missing orchestrator wiring ${required}`)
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
  for (const required of ["Role Hierarchy", "Required Loop", "Allowed Handoffs", "Forbidden Handoffs", "State Machine", "Completion Rule", "cf_orchestrator_*"]) {
    assert(rule.includes(required), `chain-of-command.md: missing ${required}`)
  }

  const config = validateJsonFile("project/.opencode/config/chain-of-command.json", ["roles", "allowed_handoffs", "state_transitions", "forbidden_actions", "completion_requirements"])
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
  assert(!text.includes('Bun.spawn(["rm"'), `${relativePath}: must not use Unix rm for cleanup`)
}

function validateSchemaCatalog() {
  const schemas = {
    "project/.opencode/schemas/task-packet.schema.json": ["run_id", "task_id", "objective", "selected_folder", "read_scope", "edit_scope", "execute_scope", "acceptance_criteria", "validation", "artifacts", "review_owner", "risk_level", "consensus_needs", "stop_condition"],
    "project/.opencode/schemas/dashboard-task-matrix.schema.json": ["run_id", "source_of_truth", "sync_status", "updated_at", "tasks"],
    "project/.opencode/schemas/intervention.schema.json": ["intervention_id", "project_name", "run_id", "affected_tasks", "instruction", "enforcement", "created_by", "created_at", "status"],
    "project/.opencode/schemas/evidence-receipt.schema.json": ["receipt_id", "run_id", "task_id", "receipt_type", "status", "summary", "evidence", "created_at"],
    "project/.opencode/schemas/policy-event.schema.json": ["event_id", "run_id", "task_id", "operation", "decision", "reason", "created_at"],
    "project/.opencode/schemas/recovery-receipt.schema.json": ["receipt_id", "run_id", "task_id", "failure_class", "retry_count", "max_retries", "escalation_owner", "summary", "created_at"],
    "project/.opencode/schemas/lock-record.schema.json": ["lock_id", "run_id", "task_id", "agent_role", "session_id", "selected_folder", "canonical_scope", "lease_expires_at", "heartbeat_at", "recovery_owner", "status"],
    "project/.opencode/schemas/edge-case-test-matrix.schema.json": ["matrix_id", "updated_at", "cases"],
    "project/.opencode/schemas/chain-of-command.schema.json": ["roles", "allowed_handoffs", "state_transitions", "forbidden_actions", "completion_requirements"],
  }
  for (const [schemaPath, required] of Object.entries(schemas)) {
    const schema = validateJsonFile(schemaPath, ["$schema", "title", "type", "required", "properties"])
    assert(schema.type === "object", `${schemaPath}: schema type must be object`)
    for (const key of required) {
      assert(schema.required.includes(key), `${schemaPath}: required array missing ${key}`)
    }
  }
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
    const text = readText(relativePath)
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
  for (const required of ["sync_pending", "sync_failed", "Task claims and edit locks must be atomic in PostgreSQL", "Failures must be classified before retry or handoff"]) {
    assert(roles.includes(required), `role-owned-folders-and-sessions.md: missing dashboard/lock/failure contract ${required}`)
  }
}

function validateAgent(relativePath) {
  const text = readText(relativePath)
  assert(text.includes('"cf_run_matrix_*": "allow"'), `${relativePath}: missing cf_run_matrix_* permission`)
  assert(!/"ask"|"deny"/.test(text), `${relativePath}: contains ask/deny permission strings`)
}

for (const config of ["project/opencode.jsonc", "global/.config/opencode/opencode.jsonc"]) {
  validateConfig(config)
}

for (const required of [
  "project/.opencode/tools/cf_run_matrix.ts",
  "global/.config/opencode/tools/cf_run_matrix.ts",
  "project/.opencode/rules/role-owned-folders-and-sessions.md",
  "global/.config/opencode/rules/role-owned-folders-and-sessions.md",
  "project/.opencode/agents/interactive-agent.md",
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
validatePolicyTool("project/.opencode/tools/cf_policy.ts")
validateOrchestratorTool("project/.opencode/tools/cf_orchestrator.ts")
validateRunMatrixOrchestratorWiring("project/.opencode/tools/cf_run_matrix.ts")
validateBackendEnforcement()
validateChainOfCommand()
validateEdgeCaseContract("project/.opencode/rules/edge-case-ready-harness.md")
validateDashboardMirror("project/.agent-runtime/current/dashboard/task-matrix.json")
validateDashboardStatus("project/.agent-runtime/current/dashboard/status.md")
validateSchemaCatalog()
validateEdgeCaseMatrix("project/.agent-runtime/current/tests/edge-case-test-matrix.json")
validateAgentMetadataCompleteness()
validateOperationalAndBoundaryRules()

for (const agent of ["visioner", "developer", "architect"]) {
  validateAgent(`project/.opencode/agents/${agent}.md`)
  validateAgent(`global/.config/opencode/agents/${agent}.md`)
}

const runtimeRule = readText("project/.opencode/rules/role-owned-folders-and-sessions.md")
assert(runtimeRule.includes("Visioner Long-Running Rule"), "runtime rule missing visioner long-running section")
assert(runtimeRule.includes("Dashboard Contract"), "runtime rule missing dashboard contract section")
assert(runtimeRule.includes("immediate parent agent"), "runtime rule missing immediate parent retry ownership")

for (const rulePath of ["project/.opencode/rules/multi-llm-support.md", "global/.config/opencode/rules/multi-llm-support.md"]) {
  const rule = readText(rulePath)
  assert(rule.includes("GPT-5.5 owns"), `${rulePath}: missing GPT-5.5 intelligence ownership rule`)
  assert(rule.includes("saricles/Qwen3-Coder-Next-NVFP4-GB10"), `${rulePath}: missing local implementation model rule`)
  assert(rule.includes("post-implementation verification"), `${rulePath}: missing GPT-5.5 verification return rule`)
}

console.log("opencode harness validation ok")
