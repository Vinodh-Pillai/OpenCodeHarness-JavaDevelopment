import { tool } from "@opencode-ai/plugin"
import { requireHarnessPath } from "./lib/cf_path"
import { mkdir, rename } from "node:fs/promises"
import path from "node:path"

type MatrixTask = {
  task_id: string
  parent_task_id?: string
  session_id: string
  agent: string
  persona?: string
  status: "planned" | "ready" | "claimed" | "running" | "handoff" | "blocked" | "failed" | "retrying" | "review" | "done" | "cancelled"
  selected_folder: string
  role_folder: string
  read_scope: string[]
  edit_scope: string[]
  required_action: string
  acceptance_criteria: string[]
  evidence: string[]
  retry_count: number
  immediate_parent_agent?: string
  updated_at?: string
  is_shard?: boolean
  shard_id?: string
  merge_owner?: string
  orchestration_receipt?: string
}

type Status = MatrixTask["status"] | "rejected"
type WorkflowStage = "intake" | "delegated_to_primary_planner" | "requirement_enrichment" | "pii_planning" | "team_and_scope_design" | "pir_initiation" | "story_enrichment" | "team_lld" | "principal_technical_review" | "developer_ready_story" | "implementation" | "staff_implementation_review" | "code_review" | "functional_test" | "ui_ux_test" | "product_owner_closure" | "scope_change_review" | "closed"

const stateTransitions: Record<Status, Status[]> = {
  planned: ["ready", "cancelled"],
  ready: ["claimed", "blocked", "cancelled"],
  claimed: ["running", "blocked", "cancelled"],
  running: ["handoff", "review", "blocked", "failed"],
  handoff: ["claimed", "running", "review", "blocked"],
  review: ["done", "rejected", "blocked"],
  rejected: ["retrying", "blocked", "cancelled"],
  failed: ["retrying", "blocked", "cancelled"],
  retrying: ["ready", "blocked", "cancelled"],
  blocked: ["ready", "cancelled"],
  done: [],
  cancelled: [],
}

const allowedHandoffs: Record<string, string[]> = {
  visioner: ["primary-planner"],
  "primary-planner": ["principal-product-owner"],
  "principal-product-owner": ["principal-planner"],
  "principal-planner": ["principal-engineer"],
  "principal-engineer": ["principal-planner", "pir-initiator", "staff-engineer", "security-reviewer", "database-reviewer", "integration-agent", "release-agent"],
  "pir-initiator": ["product-owner", "runtime-maintainer"],
  "product-owner": ["staff-engineer", "principal-product-owner", "principal-engineer"],
  "staff-engineer": ["product-owner", "principal-engineer", "developer", "code-reviewer"],
  developer: ["staff-engineer", "code-reviewer", "tester", "ui-tester"],
  "code-reviewer": ["developer", "staff-engineer"],
  tester: ["developer", "ui-tester", "product-owner", "test-lead"],
  "ui-tester": ["developer", "product-owner", "test-lead"],
  "e2e-runner": ["tester", "developer", "test-lead"],
  "test-lead": ["product-owner", "tester", "ui-tester", "developer"],
  "security-reviewer": ["principal-engineer", "staff-engineer", "developer"],
  "database-reviewer": ["principal-engineer", "staff-engineer", "developer"],
  "integration-agent": ["principal-engineer", "staff-engineer", "developer"],
  "release-agent": ["principal-engineer", "runtime-maintainer"],
  "runtime-maintainer": ["primary-planner", "pir-initiator", "product-owner", "interactive-agent"],
  "interactive-agent": ["primary-planner", "principal-product-owner", "principal-planner", "principal-engineer", "product-owner", "staff-engineer"],
}

const routeGuidance: Record<string, string> = {
  "primary-planner": "Primary Planner must hand off to principal-product-owner with next_workflow_stage=requirement_enrichment. Put runtime/deployment/release needs in required_action and scope; do not create release-agent/developer/tester handoffs.",
  "principal-product-owner": "Principal Product Owner must hand off to principal-planner with next_workflow_stage=pii_planning.",
  "principal-planner": "Principal Planner must hand off to principal-engineer with next_workflow_stage=team_and_scope_design.",
  "principal-engineer": "Principal Engineer chooses the next valid technical owner: pir-initiator, principal-planner, staff-engineer, or specialist reviewer/release-agent when approved by stage and scope.",
}

const shardCapableRoles = new Set([
  "primary-planner", "principal-product-owner", "principal-planner", "principal-engineer",
  "product-owner", "staff-engineer", "developer", "code-reviewer", "tester", "ui-tester",
  "test-lead", "security-reviewer", "database-reviewer", "integration-agent", "runtime-maintainer", "release-agent",
])

const noShardRoles = new Set(["visioner", "pir-initiator", "interactive-agent"])

const stageTransitions: Record<WorkflowStage, WorkflowStage[]> = {
  intake: ["delegated_to_primary_planner"],
  delegated_to_primary_planner: ["requirement_enrichment"],
  requirement_enrichment: ["pii_planning"],
  pii_planning: ["team_and_scope_design"],
  team_and_scope_design: ["pii_planning", "pir_initiation"],
  pir_initiation: ["story_enrichment"],
  story_enrichment: ["team_lld", "scope_change_review"],
  team_lld: ["principal_technical_review", "story_enrichment"],
  principal_technical_review: ["team_lld", "developer_ready_story"],
  developer_ready_story: ["implementation"],
  implementation: ["staff_implementation_review"],
  staff_implementation_review: ["implementation", "code_review"],
  code_review: ["implementation", "functional_test"],
  functional_test: ["implementation", "ui_ux_test"],
  ui_ux_test: ["implementation", "product_owner_closure"],
  product_owner_closure: ["closed", "team_lld", "scope_change_review"],
  scope_change_review: ["requirement_enrichment", "pii_planning"],
  closed: [],
}

const workflowStageValues = ["intake", "delegated_to_primary_planner", "requirement_enrichment", "pii_planning", "team_and_scope_design", "pir_initiation", "story_enrichment", "team_lld", "principal_technical_review", "developer_ready_story", "implementation", "staff_implementation_review", "code_review", "functional_test", "ui_ux_test", "product_owner_closure", "scope_change_review", "closed"] as const

async function ensureDir(path: string) {
  await mkdir(path, { recursive: true })
}

function resolveProjectRoot(selectedFolder: string) {
  const raw = String(selectedFolder || "").trim()
  const cwd = process.cwd()
  if (!raw || raw === "/" || raw === "." || raw === "./") return cwd
  if (raw === "project" && !cwd.endsWith(`${path.sep}project`)) {
    const nestedProject = path.resolve(cwd, "project")
    if (Bun.file(path.resolve(nestedProject, ".agent-runtime/current/runtime-config.json")).size !== undefined) return nestedProject
  }
  return path.resolve(requireHarnessPath(raw, cwd))
}

function toRuntimePath(projectRoot: string, relativePath: string) {
  return path.resolve(projectRoot, relativePath)
}

function normalizeRuntimeArtifactPath(projectRoot: string, artifactPath: string) {
  let normalized = requireHarnessPath(artifactPath, projectRoot)
  normalized = normalized.replace(/^project\//, "")
  if (!normalized.startsWith(".agent-runtime/current/")) throw new Error("cf_orchestrator denied path: runtime artifact must be project-relative under .agent-runtime/current")
  return normalized
}

function requireProjectRelativeList(projectRoot: string, values: unknown, label: string) {
  if (!Array.isArray(values)) throw new Error(`cf_orchestrator denied path: ${label} must be an array of project-relative paths`)
  for (const value of values) requireHarnessPath(String(value), projectRoot)
}

function requireHandoffPayloadPaths(projectRoot: string, payload: Record<string, unknown>) {
  for (const label of ["artifact_paths", "evidence", "contracts", "validation_evidence"] as const) {
    if (payload[label] !== undefined) requireProjectRelativeList(projectRoot, payload[label], label)
  }
}

function receiptIncludes(receipt: string, expected: string) {
  return receipt.includes(`"${expected}"`) || receipt.includes(expected)
}

function isHandoffPath(relativePath: string) {
  return relativePath.startsWith(".agent-runtime/current/handoffs/pending/") || /^\.agent-runtime\/current\/handoffs\/[^/]+\.json$/.test(relativePath)
}

function processedPathFor(projectRoot: string, taskId: string, handoff: Record<string, unknown>) {
  const from = String(handoff.from_agent || "unknown")
  const to = String(handoff.to_agent || "unknown")
  return toRuntimePath(projectRoot, `.agent-runtime/current/handoffs/processed/${taskId}/${Date.now()}-${from}-to-${to}.json`)
}

function isTaskShard(matrix: { tasks: MatrixTask[] }, taskId: string) {
  return Boolean(findTask(matrix, taskId)?.is_shard)
}

function requireShardCapable(role: string) {
  if (noShardRoles.has(role) || !shardCapableRoles.has(role)) throw new Error(`cf_orchestrator denied shard: ${role} may not create same-role shards`)
}

function requireNoShardHandoff(matrix: { tasks: MatrixTask[] }, taskId: string) {
  if (isTaskShard(matrix, taskId)) throw new Error("cf_orchestrator denied handoff: shard tasks must write shard receipts only; parent task owns downstream handoff")
}

async function readJson(path: string, fallback: unknown) {
  try { return JSON.parse(await Bun.file(path).text()) } catch { return fallback }
}

function requireTransition(fromStatus: Status, toStatus: Status, actorRole: string, overrideArtifact?: string) {
  if (overrideArtifact && actorRole === "principal-engineer") return
  if (!(stateTransitions[fromStatus] || []).includes(toStatus)) {
    const recovery = fromStatus === "planned" && toStatus === "handoff"
      ? "; create/advance the task through planned -> ready -> claimed -> running before recording handoff"
      : ""
    throw new Error(`cf_orchestrator denied transition ${fromStatus} -> ${toStatus}${recovery}`)
  }
}

function requireHandoff(fromRole: string, toRole: string, overrideArtifact?: string) {
  if (overrideArtifact && fromRole === "principal-engineer") return
  const allowed = allowedHandoffs[fromRole] || []
  if (!allowed.includes(toRole)) {
    const guidance = routeGuidance[fromRole] ? ` ${routeGuidance[fromRole]}` : ""
    throw new Error(`cf_orchestrator denied handoff ${fromRole} -> ${toRole}; allowed next role(s): [${allowed.join(", ")}].${guidance}`)
  }
}

function requireStageTransition(fromStage: WorkflowStage, toStage: WorkflowStage, actorRole: string, overrideArtifact?: string) {
  if (overrideArtifact && actorRole === "principal-engineer") return
  if (!(stageTransitions[fromStage] || []).includes(toStage)) {
    throw new Error(`cf_orchestrator denied workflow stage ${fromStage} -> ${toStage}`)
  }
}

function requireNonEmpty(value: unknown, label: string) {
  const labelHints: Record<string, string> = {
    team_id: "string, e.g. \"wcpe\"",
    scope: "string describing work scope",
    expectations: "string describing success criteria",
    artifact_paths: "JSON array of project-relative paths, e.g. [\"docs/api.md\"]",
    acceptance_criteria: "JSON array of Given/When/Then criteria, e.g. [\"user can submit rate\"]",
    contracts: "JSON array of contract spec paths. Use [] if none. Example: [\"openapi:api/v1/rates.yaml\"]",
    happy_paths: "JSON array of happy-path descriptions. Use [] if none.",
    edge_cases: "JSON array of edge-case descriptions. Use [] if none.",
    reinitiation_reason: "string - required only for reinitiated tasks. Use \"\" for new work.",
  }
  if (Array.isArray(value) && value.length > 0) return
  if (typeof value === "string" && value.trim()) return
  if (label === "reinitiation_reason" && value === "") return
  const hint = labelHints[label] ? `. Expected format: ${labelHints[label]}.` : ""
  const got = Array.isArray(value) ? `empty array` : typeof value === "string" ? `empty string` : value === undefined || value === null ? `undefined` : `got type ${typeof value}`
  throw new Error(`cf_orchestrator denied handoff: ${label} is required but ${got}${hint} Required fields: team_id, scope, expectations, artifact_paths, acceptance_criteria. Optional (default []): contracts, happy_paths, edge_cases.`)
}

function requireOrchestrationReceipt(value: unknown, action: string, expected?: Record<string, string>) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`cf_orchestrator denied ${action}: orchestration_receipt from cf_orchestrator_evaluate_transition is required before runtime mutation`)
  const text = value.trim()
  if (!receiptIncludes(text, "allowed") || text.includes('"allowed":false')) throw new Error(`cf_orchestrator denied ${action}: orchestration_receipt must be a structured allowed receipt from cf_orchestrator_evaluate_transition`)
  for (const [field, expectedValue] of Object.entries(expected || {})) {
    if (!receiptIncludes(text, expectedValue)) throw new Error(`cf_orchestrator denied ${action}: orchestration_receipt does not match ${field}=${expectedValue}`)
  }
}

function editScopesOverlap(left: string, right: string) {
  const a = left.replace(/\\/g, "/").replace(/\/+$/, "")
  const b = right.replace(/\\/g, "/").replace(/\/+$/, "")
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

function requireNoDeveloperShardOverlap(matrix: { tasks: MatrixTask[] }, parentTaskId: string, editScope: string[]) {
  for (const existing of matrix.tasks.filter((task) => task.parent_task_id === parentTaskId && task.is_shard && task.agent === "developer")) {
    const overlap = existing.edit_scope.some((existingScope) => editScope.some((scope) => editScopesOverlap(existingScope, scope)))
    if (overlap) throw new Error("cf_orchestrator denied shard: developer shard edit_scope overlaps an existing shard")
  }
}

function newSessionId(role: string) {
  return `${role}-${Date.now()}`
}

function findTask(matrix: { tasks: MatrixTask[] }, taskId: string) {
  return matrix.tasks.find((row) => row.task_id === taskId)
}

async function readMatrix(root: string) {
  const dir = toRuntimePath(root, ".agent-runtime/current/dashboard")
  await ensureDir(dir)
  const matrixPath = `${dir}/task-matrix.json`
  const matrix = await readJson(matrixPath, { tasks: [] }) as { tasks: MatrixTask[] }
  if (!Array.isArray(matrix.tasks)) matrix.tasks = []
  return { matrixPath, matrix }
}

async function writeMatrix(matrixPath: string, matrix: { tasks: MatrixTask[] }) {
  await Bun.write(matrixPath, JSON.stringify(matrix, null, 2))
}

function requireRunningForHandoff(matrix: { tasks: MatrixTask[] }, taskId: string, fromAgent: string, requestedFromStatus?: Status) {
  const current = findTask(matrix, taskId)
  const actual = current?.status as Status | undefined
  const from = requestedFromStatus || actual || "running"
  if (actual && requestedFromStatus && actual !== requestedFromStatus) {
    throw new Error(`cf_orchestrator denied handoff: requested from_status ${requestedFromStatus} does not match dashboard status ${actual}`)
  }
  if (actual && current?.agent !== fromAgent) {
    throw new Error(`cf_orchestrator denied handoff: task ${taskId} is owned by ${current.agent}, not ${fromAgent}`)
  }
  requireTransition(from, "handoff", fromAgent)
  if (current) current.status = "handoff"
  return from
}

export const upsert_task = tool({
  description: "Upsert a dashboard-readable task row under the selected folder. Requires orchestration_receipt from cf_orchestrator_evaluate_transition. Required nested fields: task_id, session_id, agent, status, selected_folder, role_folder, read_scope, edit_scope, required_action, acceptance_criteria.",
  args: {
    selected_folder: tool.schema.string().describe("Project-relative selected folder path."),
    task: tool.schema.object({
      task_id: tool.schema.string().describe("Unique task identifier. Required."),
      parent_task_id: tool.schema.string().optional().describe("Parent task id for subtask relationships."),
      session_id: tool.schema.string().describe("Session identifier. Required."),
      agent: tool.schema.string().describe("Role owning this task, e.g. \"developer\". Required."),
      persona: tool.schema.string().optional().describe("Optional sub-agent persona within the role."),
      status: tool.schema.enum(["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "done", "cancelled"]).describe("Task status. Required."),
      selected_folder: tool.schema.string().describe("Selected folder path. Required."),
      role_folder: tool.schema.string().describe("Role folder name matching agent. Required."),
      read_scope: tool.schema.array(tool.schema.string()).describe("JSON array of read-allowed path prefixes. Required."),
      edit_scope: tool.schema.array(tool.schema.string()).describe("JSON array of edit-allowed path prefixes. Required."),
      required_action: tool.schema.string().describe("What the agent must do. Required."),
      acceptance_criteria: tool.schema.array(tool.schema.string()).describe("JSON array of acceptance criteria. Required."),
      evidence: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of evidence artifact paths."),
      retry_count: tool.schema.number().default(0).describe("Number of retries attempted."),
      immediate_parent_agent: tool.schema.string().optional().describe("Immediate parent role for retry decisions."),
      previous_status: tool.schema.enum(["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "done", "cancelled"]).optional().describe("Previous status for transition validation."),
      actor_role: tool.schema.string().optional().describe("Role performing the update, for permission checks."),
      override_artifact: tool.schema.string().optional().describe("Consensus override artifact path."),
      orchestration_receipt: tool.schema.string().optional().describe("Receipt string from cf_orchestrator_evaluate_transition. Required."),
    }).describe("Task object with all required fields."),
  },
  async execute(args) {
    requireOrchestrationReceipt(args.task.orchestration_receipt, "task upsert", { task_id: args.task.task_id, action: "upsert_task" })
    const projectRoot = resolveProjectRoot(args.selected_folder)
    const { matrixPath, matrix } = await readMatrix(projectRoot)
    const task = { ...args.task, updated_at: new Date().toISOString() } as MatrixTask
    const previous = args.task.previous_status || matrix.tasks.find((row) => row.task_id === task.task_id)?.status
    if (previous) requireTransition(previous as Status, task.status, args.task.actor_role || task.agent, args.task.override_artifact)
    const idx = matrix.tasks.findIndex((row) => row.task_id === task.task_id)
    if (idx >= 0) matrix.tasks[idx] = task
    else matrix.tasks.push(task)
    await writeMatrix(matrixPath, matrix)
    return JSON.stringify({ path: matrixPath, task_count: matrix.tasks.length, task }, null, 2)
  },
})

export const record_handoff = tool({
  description: "Record a structured handoff between agents under the selected folder. Required fields: team_id, scope, expectations, artifact_paths, acceptance_criteria. Optional with [] default: contracts, happy_paths, edge_cases. Format arrays as JSON: [\"item1\", \"item2\"]. Always include orchestration_receipt from evaluate_transition.",
  args: {
    selected_folder: tool.schema.string().describe("Project-relative selected folder path. Example: \"project\"."),
    task_id: tool.schema.string().describe("Unique task identifier string."),
    from_agent: tool.schema.string().describe("Role of the agent sending the handoff, e.g. \"developer\"."),
    to_agent: tool.schema.string().describe("Role of the receiving agent, e.g. \"staff-engineer\"."),
    summary: tool.schema.string().describe("One-line summary of what was accomplished and why handoff is needed."),
    required_action: tool.schema.string().describe("What the receiver must do next, including scoping details."),
    evidence: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of artifact paths serving as evidence. Use [] if none. Example: [\"docs/api.md\", \"tests/results.xml\"]."),
    blockers: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of blocker descriptions. Use [] if none."),
    workflow_stage: tool.schema.enum(workflowStageValues).describe("Current workflow stage before transition, e.g. \"intake\"."),
    next_workflow_stage: tool.schema.enum(workflowStageValues).describe("Target workflow stage, e.g. \"delegated_to_primary_planner\"."),
    team_id: tool.schema.string().describe("Team identifier, e.g. \"wcpe\"."),
    scope: tool.schema.string().describe("Free-text scope summary of what this handoff covers."),
    expectations: tool.schema.string().describe("What success looks like for the receiver's work."),
    artifact_paths: tool.schema.array(tool.schema.string()).describe("JSON array of project-relative artifact paths. Required. Example: [\"docs/impl-plan.md\"]."),
    acceptance_criteria: tool.schema.array(tool.schema.string()).describe("JSON array of Given/When/Then acceptance criteria. Required."),
    contracts: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of contract spec paths. Default []. Example: [\"rate-feed-service REST API contract\"]. Omit or set [] if no contracts changed."),
    happy_paths: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of happy-path scenario descriptions. Default []. Omit or set [] if none."),
    edge_cases: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of edge-case descriptions. Default []. Omit or set [] if none."),
    reinitiation_reason: tool.schema.string().default("").describe("Machine-readable reason why this task was reinitiated. Use empty string \"\" for new work."),
    from_status: tool.schema.enum(["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "done", "cancelled"]).default("running").describe("Current status of the sender task. Default: \"running\"."),
    to_status: tool.schema.enum(["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "done", "cancelled"]).default("handoff").describe("Target status for the handoff. Default: \"handoff\"."),
    override_artifact: tool.schema.string().optional().describe("Consensus artifact path that overrides transition restrictions. Only for principal-engineer granted overrides."),
    orchestration_receipt: tool.schema.string().describe("Receipt string from cf_orchestrator_evaluate_transition. Required before every handoff."),
  },
  async execute(args) {
    requireOrchestrationReceipt(args.orchestration_receipt, "handoff", { task_id: args.task_id, action: "record_handoff", from_role: args.from_agent, to_role: args.to_agent })
    requireHandoff(args.from_agent, args.to_agent, args.override_artifact)
    const projectRoot = resolveProjectRoot(args.selected_folder)
    requireHandoffPayloadPaths(projectRoot, args as Record<string, unknown>)
    const { matrixPath, matrix } = await readMatrix(projectRoot)
    requireNoShardHandoff(matrix, args.task_id)
    const actualFromStatus = requireRunningForHandoff(matrix, args.task_id, args.from_agent, args.from_status as Status | undefined)
    requireTransition(actualFromStatus, args.to_status, args.from_agent, args.override_artifact)
    requireStageTransition(args.workflow_stage as WorkflowStage, args.next_workflow_stage as WorkflowStage, args.from_agent, args.override_artifact)
    for (const field of ["team_id", "scope", "expectations", "artifact_paths", "acceptance_criteria"] as const) requireNonEmpty(args[field], field)
    await writeMatrix(matrixPath, matrix)
    const dir = toRuntimePath(projectRoot, `.agent-runtime/current/handoffs/pending/${args.task_id}`)
    await ensureDir(dir)
    const path = `${dir}/${Date.now()}-${args.from_agent}-to-${args.to_agent}.json`
    const body = { ...args, from_status: actualFromStatus, lifecycle_status: "pending", created_at: new Date().toISOString() }
    await Bun.write(path, JSON.stringify(body, null, 2))
    return JSON.stringify({ path, body }, null, 2)
  },
})

export const record_handoff_and_start = tool({
  description: "Atomically record a handoff and advance the allowed direct receiver to running. Required fields: team_id, scope, expectations, artifact_paths, acceptance_criteria. Optional with [] default: contracts, happy_paths, edge_cases. Always include orchestration_receipt from evaluate_transition.",
  args: {
    selected_folder: tool.schema.string().describe("Project-relative selected folder path."),
    task_id: tool.schema.string().describe("Unique task identifier string."),
    from_agent: tool.schema.string().describe("Role of the agent sending the handoff."),
    to_agent: tool.schema.string().describe("Role of the receiving agent."),
    summary: tool.schema.string().describe("One-line summary of what was accomplished and why handoff is needed."),
    required_action: tool.schema.string().describe("What the receiver must do next."),
    evidence: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of artifact paths. Use [] if none."),
    blockers: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of blocker descriptions. Use [] if none."),
    workflow_stage: tool.schema.enum(workflowStageValues).describe("Current workflow stage before transition."),
    next_workflow_stage: tool.schema.enum(workflowStageValues).describe("Target workflow stage."),
    team_id: tool.schema.string().describe("Team identifier, e.g. \"wcpe\". Required."),
    scope: tool.schema.string().describe("Free-text scope summary. Required."),
    expectations: tool.schema.string().describe("Success expectations for the receiver. Required."),
    artifact_paths: tool.schema.array(tool.schema.string()).describe("JSON array of artifact paths. Required. Example: [\"docs/api.md\"]."),
    acceptance_criteria: tool.schema.array(tool.schema.string()).describe("JSON array of Given/When/Then criteria. Required."),
    contracts: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of contract spec paths. Default []. Omit or set [] if none."),
    happy_paths: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of happy-path descriptions. Default []."),
    edge_cases: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of edge-case descriptions. Default []."),
    reinitiation_reason: tool.schema.string().default("").describe("Reinitiation reason. Use \"\" for new work."),
    from_status: tool.schema.enum(["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "done", "cancelled"]).default("running").describe("Current sender status. Default: \"running\"."),
    to_status: tool.schema.enum(["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "done", "cancelled"]).default("handoff").describe("Target handoff status. Default: \"handoff\"."),
    receiver_session_id: tool.schema.string().optional().describe("Session id for the receiver. Auto-generated if omitted."),
    claim_id: tool.schema.string().optional().describe("Claim id for the receiver task. Auto-generated if omitted."),
    override_artifact: tool.schema.string().optional().describe("Consensus override artifact path. Only for principal-engineer."),
    orchestration_receipt: tool.schema.string().describe("Receipt string from cf_orchestrator_evaluate_transition. Required."),
  },
  async execute(args) {
    requireOrchestrationReceipt(args.orchestration_receipt, "handoff_and_start", { task_id: args.task_id, action: "record_handoff", from_role: args.from_agent, to_role: args.to_agent })
    requireHandoff(args.from_agent, args.to_agent, args.override_artifact)
    const projectRoot = resolveProjectRoot(args.selected_folder)
    requireHandoffPayloadPaths(projectRoot, args as Record<string, unknown>)
    const { matrixPath, matrix } = await readMatrix(projectRoot)
    requireNoShardHandoff(matrix, args.task_id)
    const claimId = args.claim_id || `auto-${Date.now()}`
    const existing = matrix.tasks.find((task) => task.task_id === args.task_id && task.status === "handoff")
    let handoffPath = ""
    let handoffBody: Record<string, unknown>
    if (existing) {
      const pendingDir = toRuntimePath(projectRoot, `.agent-runtime/current/handoffs/pending/${args.task_id}`)
      const glob = new Bun.Glob("*.json")
      const matches = [] as string[]
      for await (const file of glob.scan(pendingDir)) matches.push(file)
      const match = matches.find((file) => file.includes(`${args.from_agent}-to-${args.to_agent}`)) || matches[0]
      if (!match) throw new Error("cf_orchestrator denied handoff_and_start: task is already handoff but no pending handoff file exists")
      handoffPath = `${pendingDir}/${match}`
      handoffBody = await readJson(handoffPath, {}) as Record<string, unknown>
    } else {
      const actualFromStatus = requireRunningForHandoff(matrix, args.task_id, args.from_agent, args.from_status as Status | undefined)
      requireTransition(actualFromStatus, args.to_status, args.from_agent, args.override_artifact)
      requireStageTransition(args.workflow_stage as WorkflowStage, args.next_workflow_stage as WorkflowStage, args.from_agent, args.override_artifact)
      for (const field of ["team_id", "scope", "expectations", "artifact_paths", "acceptance_criteria"] as const) requireNonEmpty(args[field], field)
      const dir = toRuntimePath(projectRoot, `.agent-runtime/current/handoffs/pending/${args.task_id}`)
      await ensureDir(dir)
      handoffPath = `${dir}/${Date.now()}-${args.from_agent}-to-${args.to_agent}.json`
      handoffBody = { ...args, from_status: actualFromStatus, lifecycle_status: "pending", created_at: new Date().toISOString() }
      await Bun.write(handoffPath, JSON.stringify(handoffBody, null, 2))
    }

    let receiverTask = findTask(matrix, args.task_id)
    if (!receiverTask || receiverTask.agent === args.from_agent) {
      receiverTask = {
        task_id: args.task_id,
        parent_task_id: args.task_id,
        session_id: args.receiver_session_id || newSessionId(args.to_agent),
        agent: args.to_agent,
        status: "ready",
        selected_folder: args.selected_folder,
        role_folder: args.to_agent,
        read_scope: [],
        edit_scope: [],
        required_action: args.required_action,
        acceptance_criteria: args.acceptance_criteria,
        evidence: [],
        retry_count: 0,
        immediate_parent_agent: args.from_agent,
      }
      matrix.tasks.push(receiverTask)
    }
    if (receiverTask.agent !== args.to_agent) throw new Error(`cf_orchestrator denied handoff_and_start: receiver task owner is ${receiverTask.agent}, not ${args.to_agent}`)
    if (receiverTask.status === "ready") requireTransition("ready", "claimed", args.to_agent)
    else if (receiverTask.status === "handoff") requireTransition("handoff", "claimed", args.to_agent)
    else if (receiverTask.status !== "claimed" && receiverTask.status !== "running") requireTransition(receiverTask.status as Status, "claimed", args.to_agent)
    if (receiverTask.status !== "running") {
      receiverTask.status = "claimed"
      requireTransition("claimed", "running", args.to_agent)
      receiverTask.status = "running"
    }
    receiverTask.session_id = args.receiver_session_id || receiverTask.session_id || newSessionId(args.to_agent)
    receiverTask.updated_at = new Date().toISOString()
    await writeMatrix(matrixPath, matrix)

    const processedDir = toRuntimePath(projectRoot, `.agent-runtime/current/handoffs/processed/${args.task_id}`)
    await ensureDir(processedDir)
    const processedPath = processedPathFor(projectRoot, args.task_id, handoffBody)
    const processedBody = { ...handoffBody, lifecycle_status: "processed", received_by: args.to_agent, received_at: new Date().toISOString(), claim_id: claimId, resulting_task_status: "running", started: true }
    await Bun.write(handoffPath, JSON.stringify(processedBody, null, 2))
    await rename(handoffPath, processedPath)
    return JSON.stringify({ handoff_path: processedPath, handoff: processedBody, receiver_task: receiverTask, started: true, claim_id: claimId }, null, 2)
  },
})

export const create_shard = tool({
  description: "Create a same-role shard task. Shards produce receipts only; parent owns downstream handoff. Requires orchestration_receipt from evaluate_transition. Required fields: parent_task_id, shard_id, agent, session_id, objective, read_scope, expected_outputs, merge_owner, acceptance_criteria.",
  args: {
    selected_folder: tool.schema.string().describe("Project-relative selected folder path."),
    parent_task_id: tool.schema.string().describe("Parent task id that owns this shard. Required."),
    shard_id: tool.schema.string().describe("Unique shard identifier within the parent task. Required."),
    agent: tool.schema.string().describe("Same-role agent executing this shard. Must match parent role. Required."),
    session_id: tool.schema.string().describe("Session identifier. Required."),
    objective: tool.schema.string().describe("What this shard must accomplish. Required."),
    read_scope: tool.schema.array(tool.schema.string()).describe("JSON array of read-allowed path prefixes. Required."),
    edit_scope: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of edit-allowed path prefixes. Default []. Developer shards require non-overlapping edit_scope."),
    execute_scope: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of execute-allowed commands. Default []."),
    dependency_inputs: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of dependency artifact paths. Default []."),
    expected_outputs: tool.schema.array(tool.schema.string()).describe("JSON array of expected artifact outputs. Required."),
    merge_owner: tool.schema.string().describe("Same-role agent that will merge shard receipts. Must match agent. Required."),
    acceptance_criteria: tool.schema.array(tool.schema.string()).describe("JSON array of acceptance criteria. Required."),
    stop_condition: tool.schema.string().default("receipt_written").describe("Condition for shard completion. Default: \"receipt_written\"."),
    orchestration_receipt: tool.schema.string().describe("Receipt string from cf_orchestrator_evaluate_transition. Required."),
  },
  async execute(args) {
    requireOrchestrationReceipt(args.orchestration_receipt, "shard creation", { task_id: args.parent_task_id, action: "assign_child_task", from_role: args.agent, to_role: args.agent })
    requireShardCapable(args.agent)
    if (args.merge_owner !== args.agent) throw new Error("cf_orchestrator denied shard: merge_owner must match same-role parent agent")
    const projectRoot = resolveProjectRoot(args.selected_folder)
    const { matrixPath, matrix } = await readMatrix(projectRoot)
    const parent = findTask(matrix, args.parent_task_id)
    if (parent && parent.agent !== args.agent) throw new Error(`cf_orchestrator denied shard: parent owner is ${parent.agent}, not ${args.agent}`)
    if (args.agent === "developer") requireNoDeveloperShardOverlap(matrix, args.parent_task_id, args.edit_scope)
    const taskId = `${args.parent_task_id}::${args.shard_id}`
    const shardTask: MatrixTask = {
      task_id: taskId,
      parent_task_id: args.parent_task_id,
      session_id: args.session_id,
      agent: args.agent,
      status: "ready",
      selected_folder: args.selected_folder,
      role_folder: args.agent,
      read_scope: args.read_scope,
      edit_scope: args.edit_scope,
      required_action: args.objective,
      acceptance_criteria: args.acceptance_criteria,
      evidence: [],
      retry_count: 0,
      immediate_parent_agent: args.agent,
      is_shard: true,
      shard_id: args.shard_id,
      merge_owner: args.merge_owner,
      updated_at: new Date().toISOString(),
    }
    matrix.tasks.push(shardTask)
    await writeMatrix(matrixPath, matrix)
    const dir = toRuntimePath(projectRoot, `.agent-runtime/current/shards/${args.parent_task_id}/${args.shard_id}`)
    await ensureDir(dir)
    const body = { ...args, task_id: taskId, parent_agent: args.agent, same_role_shard: true, no_downstream_handoff: true, spawn_required: true, status: "ready", created_at: new Date().toISOString() }
    const path = `${dir}/task.json`
    await Bun.write(path, JSON.stringify(body, null, 2))
    return JSON.stringify({ path, task: shardTask }, null, 2)
  },
})

export const create_shard_and_start = tool({
  description: "Atomically create a same-role shard task and advance it to running. Requires orchestration_receipt from evaluate_transition. Required fields: parent_task_id, shard_id, agent, session_id, objective, read_scope, expected_outputs, merge_owner, acceptance_criteria.",
  args: {
    selected_folder: tool.schema.string().describe("Project-relative selected folder path."),
    parent_task_id: tool.schema.string().describe("Parent task id that owns this shard. Required."),
    shard_id: tool.schema.string().describe("Unique shard identifier within the parent task. Required."),
    agent: tool.schema.string().describe("Same-role agent executing this shard. Must match parent role. Required."),
    session_id: tool.schema.string().describe("Session identifier. Required."),
    objective: tool.schema.string().describe("What this shard must accomplish. Required."),
    read_scope: tool.schema.array(tool.schema.string()).describe("JSON array of read-allowed path prefixes. Required."),
    edit_scope: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of edit-allowed path prefixes. Default []."),
    execute_scope: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of execute-allowed commands. Default []."),
    dependency_inputs: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of dependency artifact paths. Default []."),
    expected_outputs: tool.schema.array(tool.schema.string()).describe("JSON array of expected artifact outputs. Required."),
    merge_owner: tool.schema.string().describe("Same-role agent that will merge shard receipts. Must match agent. Required."),
    acceptance_criteria: tool.schema.array(tool.schema.string()).describe("JSON array of acceptance criteria. Required."),
    stop_condition: tool.schema.string().default("receipt_written").describe("Condition for shard completion. Default: \"receipt_written\"."),
    orchestration_receipt: tool.schema.string().describe("Receipt string from cf_orchestrator_evaluate_transition. Required."),
  },
  async execute(args) {
    requireOrchestrationReceipt(args.orchestration_receipt, "shard creation", { task_id: args.parent_task_id, action: "assign_child_task", from_role: args.agent, to_role: args.agent })
    requireShardCapable(args.agent)
    if (args.merge_owner !== args.agent) throw new Error("cf_orchestrator denied shard: merge_owner must match same-role parent agent")
    const projectRoot = resolveProjectRoot(args.selected_folder)
    const { matrixPath, matrix } = await readMatrix(projectRoot)
    const parent = findTask(matrix, args.parent_task_id)
    if (parent && parent.agent !== args.agent) throw new Error(`cf_orchestrator denied shard: parent owner is ${parent.agent}, not ${args.agent}`)
    if (args.agent === "developer") requireNoDeveloperShardOverlap(matrix, args.parent_task_id, args.edit_scope)
    const taskId = `${args.parent_task_id}::${args.shard_id}`
    if (findTask(matrix, taskId)) throw new Error("cf_orchestrator denied shard: shard already exists")
    const shardTask: MatrixTask = {
      task_id: taskId,
      parent_task_id: args.parent_task_id,
      session_id: args.session_id,
      agent: args.agent,
      status: "running",
      selected_folder: args.selected_folder,
      role_folder: args.agent,
      read_scope: args.read_scope,
      edit_scope: args.edit_scope,
      required_action: args.objective,
      acceptance_criteria: args.acceptance_criteria,
      evidence: [],
      retry_count: 0,
      immediate_parent_agent: args.agent,
      is_shard: true,
      shard_id: args.shard_id,
      merge_owner: args.merge_owner,
      updated_at: new Date().toISOString(),
    }
    matrix.tasks.push(shardTask)
    await writeMatrix(matrixPath, matrix)
    const dir = toRuntimePath(projectRoot, `.agent-runtime/current/shards/${args.parent_task_id}/${args.shard_id}`)
    await ensureDir(dir)
    const body = { ...args, task_id: taskId, parent_agent: args.agent, same_role_shard: true, no_downstream_handoff: true, spawn_required: true, status: "running", created_at: new Date().toISOString(), started: true }
    const path = `${dir}/task.json`
    await Bun.write(path, JSON.stringify(body, null, 2))
    return JSON.stringify({ path, task: shardTask, started: true }, null, 2)
  },
})

export const record_shard_result = tool({
  description: "Record a same-role shard receipt. This does not hand off or advance workflow stage. Requires orchestration_receipt from evaluate_transition. Required: parent_task_id, shard_id, agent, status, summary, recommended_parent_action.",
  args: {
    selected_folder: tool.schema.string().describe("Project-relative selected folder path."),
    parent_task_id: tool.schema.string().describe("Parent task id that owns this shard. Required."),
    shard_id: tool.schema.string().describe("Shard identifier within parent task. Required."),
    agent: tool.schema.string().describe("Same-role agent that executed the shard. Required."),
    status: tool.schema.enum(["completed", "blocked", "failed"]).describe("Shard outcome. Required: \"completed\", \"blocked\", or \"failed\"."),
    summary: tool.schema.string().describe("One-line summary of shard results. Required."),
    evidence: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of evidence artifact paths. Default []."),
    findings: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of key findings discovered. Default []."),
    dependencies_discovered: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of new dependencies found. Default []."),
    blockers: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of blocker descriptions. Default []."),
    recommended_parent_action: tool.schema.enum(["continue", "split_more", "block", "handoff"]).describe("What the parent should do next. Required."),
    orchestration_receipt: tool.schema.string().describe("Receipt string from cf_orchestrator_evaluate_transition. Required."),
  },
  async execute(args) {
    requireOrchestrationReceipt(args.orchestration_receipt, "shard result", { task_id: args.parent_task_id, action: "record_review", from_role: args.agent, to_role: args.agent })
    const projectRoot = resolveProjectRoot(args.selected_folder)
    const { matrixPath, matrix } = await readMatrix(projectRoot)
    const taskId = `${args.parent_task_id}::${args.shard_id}`
    const task = findTask(matrix, taskId)
    if (!task?.is_shard) throw new Error("cf_orchestrator denied shard result: shard task not found")
    if (task.agent !== args.agent) throw new Error(`cf_orchestrator denied shard result: shard owner is ${task.agent}, not ${args.agent}`)
    task.status = args.status === "completed" ? "done" : args.status === "blocked" ? "blocked" : "failed"
    task.evidence = args.evidence
    task.updated_at = new Date().toISOString()
    await writeMatrix(matrixPath, matrix)
    const dir = toRuntimePath(projectRoot, `.agent-runtime/current/shards/${args.parent_task_id}/${args.shard_id}`)
    await ensureDir(dir)
    const path = `${dir}/receipt.json`
    const body = { ...args, task_id: taskId, validation_evidence: args.evidence, retry_metadata: { retry_count: 0, max_retries: 0 }, no_downstream_handoff: true, receipt_written: true, created_at: new Date().toISOString() }
    await Bun.write(path, JSON.stringify(body, null, 2))
    return JSON.stringify({ path, body }, null, 2)
  },
})

export const rollup_shards = tool({
  description: "Roll up same-role shard receipts before parent performs the one valid downstream handoff. Requires orchestration_receipt from evaluate_transition. Required: parent_task_id, agent, next_role, next_workflow_stage, handoff_payload.",
  args: {
    selected_folder: tool.schema.string().describe("Project-relative selected folder path."),
    parent_task_id: tool.schema.string().describe("Parent task id that owns the shards. Required."),
    agent: tool.schema.string().describe("Same-role agent performing the rollup. Required."),
    accepted_findings: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of accepted findings from shards."),
    rejected_findings: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of rejected findings."),
    conflicts: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of conflicts between shards."),
    dependencies_discovered: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of new dependencies found."),
    blocked_shards: tool.schema.array(tool.schema.string()).default([]).describe("JSON array of shard_ids that blocked."),
    next_role: tool.schema.string().describe("Downstream role for the next handoff. Required."),
    next_workflow_stage: tool.schema.enum(workflowStageValues).describe("Next workflow stage. Required."),
    handoff_payload: tool.schema.object({}).passthrough().describe("Structured payload for the downstream handoff. Must include from_agent, to_agent, workflow_stage, next_workflow_stage. Required."),
    orchestration_receipt: tool.schema.string().describe("Receipt string from cf_orchestrator_evaluate_transition. Required."),
  },
  async execute(args) {
    requireOrchestrationReceipt(args.orchestration_receipt, "shard rollup", { task_id: args.parent_task_id, action: "record_handoff", from_role: args.agent, to_role: args.next_role })
    const projectRoot = resolveProjectRoot(args.selected_folder)
    const { matrix } = await readMatrix(projectRoot)
    const parent = findTask(matrix, args.parent_task_id)
    if (parent && parent.agent !== args.agent) throw new Error(`cf_orchestrator denied shard rollup: parent owner is ${parent.agent}, not ${args.agent}`)
    requireHandoff(args.agent, args.next_role)
    if (args.handoff_payload.from_agent !== args.agent) throw new Error("cf_orchestrator denied shard rollup: handoff_payload.from_agent must match rollup agent")
    if (args.handoff_payload.to_agent !== args.next_role) throw new Error("cf_orchestrator denied shard rollup: handoff_payload.to_agent must match next_role")
    if (args.handoff_payload.next_workflow_stage !== args.next_workflow_stage) throw new Error("cf_orchestrator denied shard rollup: handoff_payload.next_workflow_stage must match next_workflow_stage")
    requireHandoffPayloadPaths(projectRoot, args.handoff_payload as Record<string, unknown>)
    const shards = matrix.tasks.filter((task) => task.parent_task_id === args.parent_task_id && task.is_shard)
    if (shards.length === 0) throw new Error("cf_orchestrator denied shard rollup: no shard receipts exist for parent task")
    const unfinished = shards.filter((task) => !["done", "blocked", "failed"].includes(task.status))
    if (unfinished.length) throw new Error(`cf_orchestrator denied shard rollup: unfinished shards ${unfinished.map((task) => task.shard_id).join(", ")}`)
    const dir = toRuntimePath(projectRoot, `.agent-runtime/current/shards/${args.parent_task_id}`)
    await ensureDir(dir)
    const path = `${dir}/rollup.json`
    const receiptPaths = shards.map((task) => `.agent-runtime/current/shards/${args.parent_task_id}/${task.shard_id}/receipt.json`)
    const body = { ...args, shard_count: shards.length, shard_ids: shards.map((task) => task.shard_id), receipt_paths: receiptPaths, all_shards_terminal: true, parent_handoff_allowed: true, created_at: new Date().toISOString() }
    await Bun.write(path, JSON.stringify(body, null, 2))
    return JSON.stringify({ path, body }, null, 2)
  },
})

export const claim_handoff = tool({
  description: "Claim a pending handoff, move it to processed, and advance the receiver task to running. Requires orchestration_receipt from evaluate_transition. Required: handoff_path, task_id, receiving_agent, session_id, claim_id.",
  args: {
    selected_folder: tool.schema.string().describe("Project-relative selected folder path."),
    handoff_path: tool.schema.string().describe("Path to the pending handoff JSON file under .agent-runtime/current/handoffs/pending/. Required."),
    task_id: tool.schema.string().describe("Task identifier matching the handoff. Required."),
    receiving_agent: tool.schema.string().describe("Role claiming the handoff. Must match handoff.to_agent. Required."),
    session_id: tool.schema.string().describe("Session identifier for the receiver. Required."),
    claim_id: tool.schema.string().describe("Unique claim identifier. Required."),
    orchestration_receipt: tool.schema.string().describe("Receipt string from cf_orchestrator_evaluate_transition. Required."),
  },
  async execute(args) {
    requireOrchestrationReceipt(args.orchestration_receipt, "handoff claim", { task_id: args.task_id, action: "record_handoff", to_role: args.receiving_agent })
    const projectRoot = resolveProjectRoot(args.selected_folder)
    const handoffRelativePath = normalizeRuntimeArtifactPath(projectRoot, args.handoff_path)
    if (!isHandoffPath(handoffRelativePath)) throw new Error("cf_orchestrator denied handoff claim: handoff must be under handoffs/pending or a legacy root handoff json")
    const handoffPath = toRuntimePath(projectRoot, handoffRelativePath)
    const handoff = await readJson(handoffPath, {}) as Record<string, unknown>
    if (handoff.task_id !== args.task_id) throw new Error("cf_orchestrator denied handoff claim: task_id mismatch")
    if (handoff.to_agent !== args.receiving_agent) throw new Error(`cf_orchestrator denied handoff claim: handoff targets ${handoff.to_agent}, not ${args.receiving_agent}`)

    const { matrixPath, matrix } = await readMatrix(projectRoot)
    let receiverTask = findTask(matrix, args.task_id)
    if (!receiverTask) {
      receiverTask = {
        task_id: args.task_id,
        parent_task_id: String(handoff.task_id || ""),
        session_id: args.session_id,
        agent: args.receiving_agent,
        status: "ready",
        selected_folder: args.selected_folder,
        role_folder: args.receiving_agent,
        read_scope: [],
        edit_scope: [],
        required_action: String(handoff.required_action || "claim handoff"),
        acceptance_criteria: Array.isArray(handoff.acceptance_criteria) ? handoff.acceptance_criteria as string[] : [],
        evidence: [],
        retry_count: 0,
        immediate_parent_agent: String(handoff.from_agent || ""),
      }
      matrix.tasks.push(receiverTask)
    }
    if (receiverTask.agent !== args.receiving_agent) throw new Error(`cf_orchestrator denied handoff claim: dashboard task owner is ${receiverTask.agent}`)

    if (receiverTask.status === "handoff") requireTransition("handoff", "claimed", args.receiving_agent)
    else requireTransition(receiverTask.status as Status, "claimed", args.receiving_agent)
    receiverTask.status = "claimed"
    requireTransition("claimed", "running", args.receiving_agent)
    receiverTask.status = "running"
    receiverTask.session_id = args.session_id
    receiverTask.updated_at = new Date().toISOString()
    await writeMatrix(matrixPath, matrix)

    const processedDir = toRuntimePath(projectRoot, `.agent-runtime/current/handoffs/processed/${args.task_id}`)
    await ensureDir(processedDir)
    const processedPath = processedPathFor(projectRoot, args.task_id, handoff)
    const processedBody = { ...handoff, lifecycle_status: "processed", received_by: args.receiving_agent, received_at: new Date().toISOString(), claim_id: args.claim_id, resulting_task_status: "running" }
    await Bun.write(handoffPath, JSON.stringify(processedBody, null, 2))
    await rename(handoffPath, processedPath)
    return JSON.stringify({ path: processedPath, task: receiverTask }, null, 2)
  },
})

export const record_retry = tool({
  description: "Record a retry decision from the immediate parent agent for a failed task. Requires orchestration_receipt from evaluate_transition. Required: task_id, failed_agent, immediate_parent_agent, failure, new_strategy, retry_count, max_retries, actor_role. actor_role must match immediate_parent_agent.",
  args: {
    selected_folder: tool.schema.string().describe("Project-relative selected folder path."),
    task_id: tool.schema.string().describe("Task identifier of the failed task. Required."),
    failed_agent: tool.schema.string().describe("Role of the agent that failed. Required."),
    immediate_parent_agent: tool.schema.string().describe("Role of the immediate parent authorizing the retry. Must match actor_role. Required."),
    failure: tool.schema.string().describe("Description of the failure. Required."),
    new_strategy: tool.schema.string().describe("What changes for the retry attempt. Required."),
    retry_count: tool.schema.number().describe("Current retry attempt number (0-based). Required."),
    max_retries: tool.schema.number().describe("Maximum retries allowed. Required. Error if retry_count >= max_retries."),
    actor_role: tool.schema.string().describe("Role performing the retry. Must match immediate_parent_agent. Required."),
    from_status: tool.schema.enum(["failed", "rejected"]).default("failed").describe("Source status. Default: \"failed\"."),
    orchestration_receipt: tool.schema.string().describe("Receipt string from cf_orchestrator_evaluate_transition. Required."),
  },
  async execute(args) {
    requireOrchestrationReceipt(args.orchestration_receipt, "retry", { task_id: args.task_id, action: "retry", from_role: args.failed_agent, to_role: args.failed_agent })
    if (args.actor_role !== args.immediate_parent_agent) throw new Error("cf_orchestrator denied retry: retry decision must be made by immediate parent role")
    if (args.retry_count >= args.max_retries) throw new Error("cf_orchestrator denied retry: retry count exceeds or equals max retries")
    requireTransition(args.from_status, "retrying", args.actor_role)
    const projectRoot = resolveProjectRoot(args.selected_folder)
    const dir = toRuntimePath(projectRoot, `.agent-runtime/current/retries/${args.task_id}`)
    await ensureDir(dir)
    const path = `${dir}/retry-${args.retry_count}.json`
    const body = { ...args, created_at: new Date().toISOString() }
    await Bun.write(path, JSON.stringify(body, null, 2))
    return JSON.stringify({ path, body }, null, 2)
  },
})

export const record_intervention = tool({
  description: "Record an interactive mid-run intervention without stopping unrelated tasks. Required: intervention_id, affected_tasks, instruction, enforcement.",
  args: {
    selected_folder: tool.schema.string().describe("Project-relative selected folder path."),
    intervention_id: tool.schema.string().describe("Unique intervention identifier. Required."),
    affected_tasks: tool.schema.array(tool.schema.string()).describe("JSON array of task_ids affected by this intervention. Required."),
    instruction: tool.schema.string().describe("What changed directionally. Required."),
    enforcement: tool.schema.string().describe("How the change is enforced (soft, strict, override). Required."),
    created_by: tool.schema.string().default("interactive-agent").describe("Role that created the intervention. Default: \"interactive-agent\"."),
  },
  async execute(args) {
    const projectRoot = resolveProjectRoot(args.selected_folder)
    const dir = toRuntimePath(projectRoot, ".agent-runtime/current/interventions")
    await ensureDir(dir)
    const path = `${dir}/${args.intervention_id}.json`
    const body = { ...args, status: "active", created_at: new Date().toISOString() }
    await Bun.write(path, JSON.stringify(body, null, 2))
    return JSON.stringify({ path, body }, null, 2)
  },
})
