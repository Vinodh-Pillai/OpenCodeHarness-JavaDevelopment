import { tool } from "@opencode-ai/plugin"
import { mkdir } from "node:fs/promises"

type RuntimeConfig = {
  api?: string
  token?: string
  mode: "file" | "postgres"
}

const runtimeRoot = "project/.agent-runtime/current"

function getConfig(): RuntimeConfig {
  const api = process.env.CODEFACTORY_API_URL
  const token = process.env.CODEFACTORY_API_TOKEN
  if (!api || !token) return { mode: "file" }
  return { api, token, mode: "postgres" }
}

async function request(path: string, body?: unknown) {
  const config = getConfig()
  if (config.mode !== "postgres") return undefined
  const res = await fetch(`${config.api}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${config.token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`CodeFactory API ${res.status}: ${text}`)
  try { return JSON.parse(text) } catch { return text }
}

async function ensureDir(path: string) {
  await mkdir(path, { recursive: true })
}

async function readJson(path: string, fallback: unknown) {
  try { return JSON.parse(await Bun.file(path).text()) } catch { return fallback }
}

async function writeJson(path: string, value: unknown) {
  const dir = path.split("/").slice(0, -1).join("/")
  await ensureDir(dir)
  await Bun.write(path, JSON.stringify(value, null, 2))
}

function runtimeModeSummary() {
  const config = getConfig()
  return {
    runtime_mode: config.mode,
    postgres_configured: config.mode === "postgres",
    file_runtime_root: runtimeRoot,
  }
}

async function enqueueRuntimeEvent(event: Record<string, unknown>, context: { sessionID?: string }) {
  const body = {
    ...event,
    session_id: event.session_id || context.sessionID,
    write_mode: "async",
    source: "opencode-local-llm-worker",
    created_at: new Date().toISOString(),
  }
  const remote = await request("/runtime/outbox", body)
  if (remote) return { ...runtimeModeSummary(), remote }

  const eventId = `${Date.now()}-${event.event_type || "runtime-event"}`
  const path = `${runtimeRoot}/outbox/${eventId}.json`
  await writeJson(path, body)
  return { ...runtimeModeSummary(), queued_file: path, event: body, postgres_push_pending: true }
}

function requireOrchestrationReceipt(args: { orchestration_receipt?: string }) {
  if (!args.orchestration_receipt) throw new Error("cf_orchestrator receipt is required before recording this runtime event")
}

export const get_state = tool({
  description: "Get current CodeFactory runtime state. Uses PostgreSQL backend when configured, otherwise reads local runtime files.",
  args: {
    pir_id: tool.schema.string().optional().describe("PIR id. If omitted, active local PIR is returned when file-backed."),
  },
  async execute(args) {
    const remote = await request(`/runtime/state${args.pir_id ? `?pir_id=${encodeURIComponent(args.pir_id)}` : ""}`)
    if (remote) return JSON.stringify({ ...runtimeModeSummary(), state: remote }, null, 2)

    const run = await readJson(`${runtimeRoot}/run.json`, {})
    const status = await readJson(`${runtimeRoot}/status.json`, {})
    const pi = await readJson(`${runtimeRoot}/pi.json`, {})
    const pir = await readJson(`${runtimeRoot}/pir.json`, {})
    const dag = await readJson(`${runtimeRoot}/dag.json`, {})
    const dashboard = await readJson(`${runtimeRoot}/dashboard/task-matrix.json`, { tasks: [] })
    return JSON.stringify({ ...runtimeModeSummary(), run, status, pi, pir, dag, dashboard }, null, 2)
  },
})

export const list_ready_tasks = tool({
  description: "List ready tasks, optionally filtered by agent role. Uses local dashboard when backend is not configured.",
  args: {
    role: tool.schema.string().optional().describe("Agent role such as developer, tester, ui-tester, release-agent."),
  },
  async execute(args) {
    const remote = await request(`/tasks/ready${args.role ? `?role=${encodeURIComponent(args.role)}` : ""}`)
    if (remote) return JSON.stringify({ ...runtimeModeSummary(), tasks: remote }, null, 2)

    const dashboard = await readJson(`${runtimeRoot}/dashboard/task-matrix.json`, { tasks: [] }) as { tasks?: Array<Record<string, unknown>> }
    const tasks = (dashboard.tasks || []).filter((task) => {
      const ready = task.status === "ready"
      const owner = task.owner_role || task.agent
      return ready && (!args.role || owner === args.role)
    })
    return JSON.stringify({ ...runtimeModeSummary(), tasks }, null, 2)
  },
})

export const claim_task = tool({
  description: "Claim one ready task. Backend prevents duplicate claims when configured; file mode records a local claim artifact.",
  args: {
    task_id: tool.schema.string().describe("Task id to claim."),
    agent_role: tool.schema.string().describe("Role claiming the task."),
    session_id: tool.schema.string().optional().describe("Optional OpenCode session id."),
  },
  async execute(args, context) {
    const body = { task_id: args.task_id, agent_role: args.agent_role, session_id: args.session_id || context.sessionID }
    const remote = await request("/tasks/claim", body)
    if (remote) return JSON.stringify({ ...runtimeModeSummary(), claim: remote }, null, 2)

    const path = `${runtimeRoot}/claims/${args.task_id}.json`
    const claim = { ...body, status: "claimed", claimed_at: new Date().toISOString(), postgres_push_pending: true }
    await writeJson(path, claim)
    return JSON.stringify({ ...runtimeModeSummary(), claim_file: path, claim }, null, 2)
  },
})

export const record_task_result = tool({
  description: "Queue task result evidence. Does not approve the task. File-backed when PostgreSQL backend is not configured.",
  args: {
    task_id: tool.schema.string(),
    status: tool.schema.enum(["completed", "blocked", "failed"]),
    summary: tool.schema.string(),
    files_changed: tool.schema.array(tool.schema.string()).optional(),
    tests_run: tool.schema.array(tool.schema.string()).optional(),
    artifacts: tool.schema.array(tool.schema.string()).optional(),
    risks: tool.schema.array(tool.schema.string()).optional(),
    orchestration_receipt: tool.schema.string().describe("Artifact or event id from cf_orchestrator_evaluate_transition."),
  },
  async execute(args, context) {
    requireOrchestrationReceipt(args)
    return JSON.stringify(await enqueueRuntimeEvent({ event_type: "task_result", ...args }, context), null, 2)
  },
})

export const record_review = tool({
  description: "Queue review verdict. File-backed when PostgreSQL backend is not configured.",
  args: {
    task_id: tool.schema.string(),
    reviewer_role: tool.schema.string(),
    verdict: tool.schema.enum(["approved", "rejected"]),
    summary: tool.schema.string(),
    required_changes: tool.schema.array(tool.schema.string()).optional(),
    artifacts: tool.schema.array(tool.schema.string()).optional(),
    orchestration_receipt: tool.schema.string().describe("Artifact or event id from cf_orchestrator_evaluate_transition."),
  },
  async execute(args, context) {
    requireOrchestrationReceipt(args)
    return JSON.stringify(await enqueueRuntimeEvent({ event_type: "review_decision", ...args }, context), null, 2)
  },
})

export const record_approval = tool({
  description: "Queue formal approval gate. File-backed when PostgreSQL backend is not configured.",
  args: {
    pir_id: tool.schema.string(),
    gate: tool.schema.string().describe("product_owner, ui_tester, test_lead, docker_validation, integration, security, release"),
    approver_role: tool.schema.string(),
    verdict: tool.schema.enum(["approved", "rejected"]),
    summary: tool.schema.string(),
    orchestration_receipt: tool.schema.string().describe("Artifact or event id from cf_orchestrator_evaluate_transition."),
  },
  async execute(args, context) {
    requireOrchestrationReceipt(args)
    return JSON.stringify(await enqueueRuntimeEvent({ event_type: "approval", ...args }, context), null, 2)
  },
})

export const record_policy_event = tool({
  description: "Queue a policy allow or deny event. File-backed when PostgreSQL backend is not configured.",
  args: {
    run_id: tool.schema.string(),
    task_id: tool.schema.string(),
    operation: tool.schema.string().describe("read, write, execute, external_access, secret_access, docker, kubernetes, database, browser"),
    decision: tool.schema.enum(["allow", "deny", "requires_approval"]),
    reason: tool.schema.string(),
    target: tool.schema.string().optional(),
    evidence_artifact: tool.schema.string().optional(),
  },
  async execute(args, context) {
    return JSON.stringify(await enqueueRuntimeEvent({ event_type: "policy_event", ...args }, context), null, 2)
  },
})

export const record_failure = tool({
  description: "Queue classified failure and recovery metadata. File-backed when PostgreSQL backend is not configured.",
  args: {
    run_id: tool.schema.string(),
    task_id: tool.schema.string(),
    failure_class: tool.schema.enum(["invalid_tool", "permission_denied", "path_denied", "missing_context", "validation_failed", "flaky_test", "timeout", "dependency_unavailable", "model_failure", "conflicting_edit", "stale_lock", "policy_conflict", "stuck_subagent", "missing_handoff", "unknown"]),
    retry_count: tool.schema.number(),
    max_retries: tool.schema.number(),
    escalation_owner: tool.schema.string(),
    summary: tool.schema.string(),
    recovery_artifact: tool.schema.string(),
    immediate_parent_owner: tool.schema.string().describe("Immediate parent that owns restart or escalation decision."),
    restart_required: tool.schema.boolean().describe("True when the subagent must be stopped and restarted."),
    restart_reason: tool.schema.string().describe("Why the subagent was considered stuck or why restart is not required."),
    previous_session_id: tool.schema.string().optional(),
    new_session_id: tool.schema.string().optional(),
    stuck_detection_evidence: tool.schema.array(tool.schema.string()).optional(),
    orchestration_receipt: tool.schema.string().describe("Artifact or event id from cf_orchestrator_evaluate_transition."),
  },
  async execute(args, context) {
    requireOrchestrationReceipt(args)
    return JSON.stringify(await enqueueRuntimeEvent({ event_type: "failure", ...args }, context), null, 2)
  },
})
