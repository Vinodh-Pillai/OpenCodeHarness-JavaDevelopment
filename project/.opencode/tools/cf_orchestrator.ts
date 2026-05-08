import { tool } from "@opencode-ai/plugin"

type Status = "planned" | "ready" | "claimed" | "running" | "handoff" | "blocked" | "failed" | "retrying" | "review" | "rejected" | "done" | "cancelled"

const allowedHandoffs: Record<string, string[]> = {
  visioner: ["product-owner", "planner", "principal-planner", "runtime-maintainer", "interactive-agent"],
  "product-owner": ["planner", "architect", "tester", "ui-tester", "visioner"],
  planner: ["architect", "developer", "tester", "runtime-maintainer", "principal-planner"],
  "principal-planner": ["planner", "architect", "developer", "tester", "runtime-maintainer", "visioner"],
  architect: ["developer", "integration-agent", "security-reviewer", "database-reviewer", "principal-engineer", "planner"],
  developer: ["tester", "code-reviewer", "architect"],
  tester: ["test-lead", "code-reviewer", "developer", "product-owner"],
  "ui-tester": ["product-owner", "architect", "developer", "test-lead"],
  "e2e-runner": ["test-lead", "developer", "code-reviewer"],
  "test-lead": ["product-owner", "developer", "architect", "code-reviewer"],
  "code-reviewer": ["developer", "architect", "security-reviewer", "database-reviewer", "integration-agent", "product-owner"],
  "security-reviewer": ["architect", "developer", "principal-engineer", "code-reviewer"],
  "database-reviewer": ["architect", "developer", "principal-engineer", "code-reviewer"],
  "integration-agent": ["architect", "developer", "principal-engineer", "code-reviewer"],
  "release-agent": ["product-owner", "principal-engineer", "runtime-maintainer"],
  "principal-engineer": ["visioner", "product-owner", "planner", "architect", "developer", "tester", "code-reviewer", "security-reviewer", "database-reviewer", "integration-agent", "release-agent", "runtime-maintainer"],
  "runtime-maintainer": ["visioner", "product-owner", "planner", "architect", "developer", "tester", "code-reviewer", "interactive-agent"],
  "interactive-agent": ["visioner", "product-owner", "planner", "architect", "developer", "tester", "runtime-maintainer"],
}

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

function canHandoff(fromRole: string, toRole: string, overrideArtifact?: string) {
  if (overrideArtifact && fromRole === "principal-engineer") return true
  return (allowedHandoffs[fromRole] || []).includes(toRole)
}

function canTransition(fromStatus: Status, toStatus: Status, overrideArtifact?: string, actorRole?: string) {
  if (overrideArtifact && actorRole === "principal-engineer") return true
  return (stateTransitions[fromStatus] || []).includes(toStatus)
}

function requireReceipts(receipts: string[] | undefined, action: string) {
  if ((action === "close_task" || action === "record_review") && (!receipts || receipts.length === 0)) {
    return "completion or review requires machine-readable receipt evidence"
  }
  return undefined
}

function decision(allowed: boolean, reasons: string[], extra: Record<string, unknown>) {
  return JSON.stringify({
    allowed,
    decision: allowed ? "allow" : "deny",
    reasons,
    orchestration_event_required: true,
    ...extra,
  }, null, 2)
}

export const evaluate_transition = tool({
  description: "Validate chain-of-command handoff, state transition, retry, escalation, review, or closure before it is recorded.",
  args: {
    run_id: tool.schema.string(),
    task_id: tool.schema.string(),
    action: tool.schema.enum(["assign_child_task", "record_handoff", "request_review", "record_review", "retry", "escalate", "close_task", "cancel_task"]),
    actor_role: tool.schema.string(),
    from_role: tool.schema.string(),
    to_role: tool.schema.string().optional(),
    from_status: tool.schema.enum(["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "rejected", "done", "cancelled"]),
    to_status: tool.schema.enum(["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "rejected", "done", "cancelled"]),
    immediate_parent_role: tool.schema.string().optional(),
    retry_count: tool.schema.number().optional(),
    max_retries: tool.schema.number().optional(),
    receipt_artifacts: tool.schema.array(tool.schema.string()).optional(),
    blocker_artifacts: tool.schema.array(tool.schema.string()).optional(),
    override_artifact: tool.schema.string().optional(),
  },
  async execute(args) {
    const reasons: string[] = []
    const toRole = args.to_role || args.from_role

    if (!canHandoff(args.from_role, toRole, args.override_artifact)) {
      reasons.push(`${args.from_role} cannot hand off to ${toRole}`)
    }

    if (!canTransition(args.from_status as Status, args.to_status as Status, args.override_artifact, args.actor_role)) {
      reasons.push(`invalid status transition ${args.from_status} -> ${args.to_status}`)
    }

    if (args.action === "retry") {
      if (args.actor_role !== args.immediate_parent_role) reasons.push("retry decision must be made by immediate parent role")
      if ((args.retry_count || 0) >= (args.max_retries || 0)) reasons.push("retry count exceeds or equals max retries")
    }

    if (args.action === "close_task" && args.actor_role === "developer") {
      reasons.push("developer cannot close its own implementation")
    }

    if (args.action === "close_task" && args.actor_role === "tester") {
      reasons.push("tester cannot close product acceptance")
    }

    if (args.actor_role === "runtime-maintainer" && ["record_review", "close_task"].includes(args.action)) {
      reasons.push("runtime-maintainer cannot make review or closure decisions")
    }

    const receiptIssue = requireReceipts(args.receipt_artifacts, args.action)
    if (receiptIssue) reasons.push(receiptIssue)

    return decision(reasons.length === 0, reasons, {
      run_id: args.run_id,
      task_id: args.task_id,
      action: args.action,
      actor_role: args.actor_role,
      from_role: args.from_role,
      to_role: toRole,
      from_status: args.from_status,
      to_status: args.to_status,
    })
  },
})
