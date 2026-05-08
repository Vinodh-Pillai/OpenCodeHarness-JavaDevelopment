import { tool } from "@opencode-ai/plugin"
import { requireHarnessPath } from "./cf_path"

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
}

type Status = MatrixTask["status"] | "rejected"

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
  visioner: ["product-owner", "planner", "principal-planner", "runtime-maintainer", "interactive-agent"],
  "product-owner": ["planner", "architect", "tester", "ui-tester", "visioner"],
  planner: ["architect", "developer", "tester", "runtime-maintainer", "principal-planner"],
  "principal-planner": ["planner", "architect", "developer", "tester", "runtime-maintainer", "visioner"],
  architect: ["developer", "integration-agent", "security-reviewer", "database-reviewer", "principal-engineer", "planner"],
  developer: ["tester", "code-reviewer", "architect"],
  tester: ["test-lead", "code-reviewer", "developer", "product-owner"],
  "code-reviewer": ["developer", "architect", "security-reviewer", "database-reviewer", "integration-agent", "product-owner"],
  "principal-engineer": ["visioner", "product-owner", "planner", "architect", "developer", "tester", "code-reviewer", "security-reviewer", "database-reviewer", "integration-agent", "release-agent", "runtime-maintainer"],
  "runtime-maintainer": ["visioner", "product-owner", "planner", "architect", "developer", "tester", "code-reviewer", "interactive-agent"],
  "interactive-agent": ["visioner", "product-owner", "planner", "architect", "developer", "tester", "runtime-maintainer"],
}

async function ensureDir(path: string) {
  await Bun.spawn(["mkdir", "-p", path]).exited
}

async function readJson(path: string, fallback: unknown) {
  try { return JSON.parse(await Bun.file(path).text()) } catch { return fallback }
}

function requireTransition(fromStatus: Status, toStatus: Status, actorRole: string, overrideArtifact?: string) {
  if (overrideArtifact && actorRole === "principal-engineer") return
  if (!(stateTransitions[fromStatus] || []).includes(toStatus)) {
    throw new Error(`cf_orchestrator denied transition ${fromStatus} -> ${toStatus}`)
  }
}

function requireHandoff(fromRole: string, toRole: string, overrideArtifact?: string) {
  if (overrideArtifact && fromRole === "principal-engineer") return
  if (!(allowedHandoffs[fromRole] || []).includes(toRole)) {
    throw new Error(`cf_orchestrator denied handoff ${fromRole} -> ${toRole}`)
  }
}

export const upsert_task = tool({
  description: "Upsert a dashboard-readable task row under the selected folder.",
  args: {
    selected_folder: tool.schema.string(),
    task: tool.schema.object({
      task_id: tool.schema.string(),
      parent_task_id: tool.schema.string().optional(),
      session_id: tool.schema.string(),
      agent: tool.schema.string(),
      persona: tool.schema.string().optional(),
      status: tool.schema.enum(["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "done", "cancelled"]),
      selected_folder: tool.schema.string(),
      role_folder: tool.schema.string(),
      read_scope: tool.schema.array(tool.schema.string()),
      edit_scope: tool.schema.array(tool.schema.string()),
      required_action: tool.schema.string(),
      acceptance_criteria: tool.schema.array(tool.schema.string()),
      evidence: tool.schema.array(tool.schema.string()).default([]),
      retry_count: tool.schema.number().default(0),
      immediate_parent_agent: tool.schema.string().optional(),
      previous_status: tool.schema.enum(["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "done", "cancelled"]).optional(),
      actor_role: tool.schema.string().optional(),
      override_artifact: tool.schema.string().optional(),
    }),
  },
  async execute(args) {
    const root = requireHarnessPath(args.selected_folder)
    const dir = `${root}/.agent-runtime/current/dashboard`
    await ensureDir(dir)
    const matrixPath = `${dir}/task-matrix.json`
    const matrix = await readJson(matrixPath, { tasks: [] }) as { tasks: MatrixTask[] }
    const task = { ...args.task, updated_at: new Date().toISOString() } as MatrixTask
    const previous = args.task.previous_status || matrix.tasks.find((row) => row.task_id === task.task_id)?.status
    if (previous) requireTransition(previous as Status, task.status, args.task.actor_role || task.agent, args.task.override_artifact)
    const idx = matrix.tasks.findIndex((row) => row.task_id === task.task_id)
    if (idx >= 0) matrix.tasks[idx] = task
    else matrix.tasks.push(task)
    await Bun.write(matrixPath, JSON.stringify(matrix, null, 2))
    return JSON.stringify({ path: matrixPath, task_count: matrix.tasks.length, task }, null, 2)
  },
})

export const record_handoff = tool({
  description: "Record a structured handoff between agents under the selected folder.",
  args: {
    selected_folder: tool.schema.string(),
    task_id: tool.schema.string(),
    from_agent: tool.schema.string(),
    to_agent: tool.schema.string(),
    summary: tool.schema.string(),
    required_action: tool.schema.string(),
    evidence: tool.schema.array(tool.schema.string()).default([]),
    blockers: tool.schema.array(tool.schema.string()).default([]),
    from_status: tool.schema.enum(["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "done", "cancelled"]).default("running"),
    to_status: tool.schema.enum(["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "done", "cancelled"]).default("handoff"),
    override_artifact: tool.schema.string().optional(),
  },
  async execute(args) {
    requireHandoff(args.from_agent, args.to_agent, args.override_artifact)
    requireTransition(args.from_status, args.to_status, args.from_agent, args.override_artifact)
    const root = requireHarnessPath(args.selected_folder)
    const dir = `${root}/.agent-runtime/current/handoffs/${args.task_id}`
    await ensureDir(dir)
    const path = `${dir}/${Date.now()}-${args.from_agent}-to-${args.to_agent}.json`
    const body = { ...args, created_at: new Date().toISOString() }
    await Bun.write(path, JSON.stringify(body, null, 2))
    return JSON.stringify({ path, body }, null, 2)
  },
})

export const record_retry = tool({
  description: "Record a retry decision from the immediate parent agent for a failed task.",
  args: {
    selected_folder: tool.schema.string(),
    task_id: tool.schema.string(),
    failed_agent: tool.schema.string(),
    immediate_parent_agent: tool.schema.string(),
    failure: tool.schema.string(),
    new_strategy: tool.schema.string(),
    retry_count: tool.schema.number(),
    max_retries: tool.schema.number(),
    actor_role: tool.schema.string(),
    from_status: tool.schema.enum(["failed", "rejected"]).default("failed"),
  },
  async execute(args) {
    if (args.actor_role !== args.immediate_parent_agent) throw new Error("cf_orchestrator denied retry: retry decision must be made by immediate parent role")
    if (args.retry_count >= args.max_retries) throw new Error("cf_orchestrator denied retry: retry count exceeds or equals max retries")
    requireTransition(args.from_status, "retrying", args.actor_role)
    const root = requireHarnessPath(args.selected_folder)
    const dir = `${root}/.agent-runtime/current/retries/${args.task_id}`
    await ensureDir(dir)
    const path = `${dir}/retry-${args.retry_count}.json`
    const body = { ...args, created_at: new Date().toISOString() }
    await Bun.write(path, JSON.stringify(body, null, 2))
    return JSON.stringify({ path, body }, null, 2)
  },
})

export const record_intervention = tool({
  description: "Record an interactive mid-run intervention without stopping unrelated tasks.",
  args: {
    selected_folder: tool.schema.string(),
    intervention_id: tool.schema.string(),
    affected_tasks: tool.schema.array(tool.schema.string()),
    instruction: tool.schema.string(),
    enforcement: tool.schema.string(),
    created_by: tool.schema.string().default("interactive-agent"),
  },
  async execute(args) {
    const root = requireHarnessPath(args.selected_folder)
    const dir = `${root}/.agent-runtime/current/interventions`
    await ensureDir(dir)
    const path = `${dir}/${args.intervention_id}.json`
    const body = { ...args, status: "active", created_at: new Date().toISOString() }
    await Bun.write(path, JSON.stringify(body, null, 2))
    return JSON.stringify({ path, body }, null, 2)
  },
})
