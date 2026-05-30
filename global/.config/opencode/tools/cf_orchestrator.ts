import { tool } from "@opencode-ai/plugin"

type Status = "planned" | "ready" | "claimed" | "running" | "handoff" | "blocked" | "failed" | "retrying" | "review" | "rejected" | "done" | "cancelled"
type WorkflowStage =
  | "intake"
  | "delegated_to_primary_planner"
  | "requirement_enrichment"
  | "pii_planning"
  | "team_and_scope_design"
  | "pir_initiation"
  | "story_enrichment"
  | "team_lld"
  | "principal_technical_review"
  | "developer_ready_story"
  | "implementation"
  | "staff_implementation_review"
  | "code_review"
  | "functional_test"
  | "ui_ux_test"
  | "product_owner_closure"
  | "scope_change_review"
  | "parent_return_resume"
  | "closed"
  | "mission_completed"

const allowedHandoffs: Record<string, string[]> = {
  visioner: ["primary-planner"],
  "primary-planner": ["principal-product-owner"],
  "principal-product-owner": ["principal-planner"],
  "principal-planner": ["principal-engineer"],
  "principal-engineer": ["principal-planner", "pir-initiator", "staff-engineer", "security-reviewer", "database-reviewer", "integration-agent", "release-agent"],
  "pir-initiator": ["product-owner", "runtime-maintainer"],
  "product-owner": ["staff-engineer", "principal-product-owner", "principal-engineer", "pir-initiator", "principal-planner", "primary-planner"],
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
  product_owner_closure: ["parent_return_resume", "team_lld", "scope_change_review"],
  scope_change_review: ["requirement_enrichment", "pii_planning"],
  parent_return_resume: ["delegated_to_primary_planner", "mission_completed"],
  closed: [],
  mission_completed: [],
}

const closureReceipts = [
  "principal_product_owner_requirement_receipt",
  "principal_planner_pii_plan_receipt",
  "principal_engineer_team_scope_receipt",
  "pir_initiator_run_receipt",
  "product_owner_story_receipt",
  "staff_engineer_lld_receipt",
  "developer_ram_implementation_receipt",
  "staff_engineer_implementation_review_receipt",
  "code_review_receipt",
  "functional_test_receipt",
  "ui_ux_test_receipt",
  "product_owner_closure_receipt",
]

function canHandoff(fromRole: string, toRole: string, overrideArtifact?: string) {
  if (overrideArtifact && fromRole === "principal-engineer") return true
  return (allowedHandoffs[fromRole] || []).includes(toRole)
}

function canTransition(fromStatus: Status, toStatus: Status, overrideArtifact?: string, actorRole?: string) {
  if (overrideArtifact && actorRole === "principal-engineer") return true
  return (stateTransitions[fromStatus] || []).includes(toStatus)
}

function canStageTransition(fromStage: WorkflowStage | undefined, toStage: WorkflowStage | undefined, overrideArtifact?: string, actorRole?: string) {
  if (!fromStage || !toStage) return true
  if (overrideArtifact && actorRole === "principal-engineer") return true
  return (stageTransitions[fromStage] || []).includes(toStage)
}

function requireReceipts(receipts: string[] | undefined, action: string, toStage?: WorkflowStage) {
  if ((action === "record_review" || action === "close_task") && (!receipts || receipts.length === 0)) {
    return ["completion or review requires machine-readable receipt evidence"]
  }
  if (action !== "close_task" && toStage !== "closed") return []
  const present = new Set(receipts || [])
  return closureReceipts.filter((receipt) => !present.has(receipt)).map((receipt) => `missing closure receipt: ${receipt}`)
}

function decision(allowed: boolean, reasons: string[], extra: Record<string, unknown>) {
  return JSON.stringify({
    allowed,
    decision: allowed ? "allow" : "deny",
    reasons,
    orchestration_event_required: true,
    strict_chain: true,
    planning_and_validation_model: "gpt-5.5",
    implementation_model: "local-implementation/Qwen/Qwen3.6-27B-FP8",
    ...extra,
  }, null, 2)
}

const statusValues = ["planned", "ready", "claimed", "running", "handoff", "blocked", "failed", "retrying", "review", "rejected", "done", "cancelled"] as const
const stageValues = ["intake", "delegated_to_primary_planner", "requirement_enrichment", "pii_planning", "team_and_scope_design", "pir_initiation", "story_enrichment", "team_lld", "principal_technical_review", "developer_ready_story", "implementation", "staff_implementation_review", "code_review", "functional_test", "ui_ux_test", "product_owner_closure", "scope_change_review", "parent_return_resume", "closed", "mission_completed"] as const

export const evaluate_transition = tool({
  description: "Validate strict CodeFactory delegation, role handoff, workflow-stage transition, retry, reinitiation, escalation, review, or closure before it is recorded.",
  args: {
    run_id: tool.schema.string(),
    task_id: tool.schema.string(),
    action: tool.schema.enum(["assign_child_task", "record_handoff", "request_review", "record_review", "retry", "reinitiate", "scope_change", "escalate", "close_task", "cancel_task"]),
    actor_role: tool.schema.string(),
    from_role: tool.schema.string(),
    to_role: tool.schema.string().optional(),
    from_status: tool.schema.enum(statusValues),
    to_status: tool.schema.enum(statusValues),
    from_workflow_stage: tool.schema.enum(stageValues).optional(),
    to_workflow_stage: tool.schema.enum(stageValues).optional(),
    immediate_parent_role: tool.schema.string().optional(),
    retry_count: tool.schema.number().optional(),
    max_retries: tool.schema.number().optional(),
    receipt_artifacts: tool.schema.array(tool.schema.string()).optional(),
    blocker_artifacts: tool.schema.array(tool.schema.string()).optional(),
    override_artifact: tool.schema.string().optional(),
    implementation_model: tool.schema.string().optional(),
  },
  async execute(args) {
    const reasons: string[] = []
    const toRole = args.to_role || args.from_role

    if (!canHandoff(args.from_role, toRole, args.override_artifact)) {
      const validRecipients = (allowedHandoffs[args.from_role] || []).join(', ')
      reasons.push(`${args.from_role} cannot hand off to ${toRole}. Valid recipients: ${validRecipients}`)
    }
    if (!canTransition(args.from_status as Status, args.to_status as Status, args.override_artifact, args.actor_role)) {
      const validTransitions = (stateTransitions[args.from_status as Status] || []).join(', ')
      reasons.push(`invalid status transition ${args.from_status} -> ${args.to_status}. Valid transitions: ${validTransitions}`)
    }
    if (!canStageTransition(args.from_workflow_stage as WorkflowStage | undefined, args.to_workflow_stage as WorkflowStage | undefined, args.override_artifact, args.actor_role)) {
      const validStageTransitions = (args.from_workflow_stage ? (stageTransitions[args.from_workflow_stage as WorkflowStage] || []) : []).join(', ')
      reasons.push(`invalid workflow stage transition ${args.from_workflow_stage} -> ${args.to_workflow_stage}. Valid transitions: ${validStageTransitions}`)
    }

    if (args.from_role === "visioner" && toRole !== "primary-planner") reasons.push("visioner may only delegate to primary-planner")
    if (args.from_role === "primary-planner" && toRole !== "principal-product-owner") reasons.push("primary-planner must delegate requirements to principal-product-owner")
    if (args.from_role === "product-owner" && args.from_workflow_stage === "product_owner_closure" && args.to_workflow_stage !== "parent_return_resume") reasons.push("product-owner closure must return to the owning parent branch through parent_return_resume")
    if (args.from_role === "pir-initiator" && ["pii_planning", "team_and_scope_design"].includes(String(args.to_workflow_stage))) reasons.push("pir-initiator must not plan or design")
    if (args.actor_role === "developer" && args.implementation_model && args.implementation_model !== "local-implementation/Qwen/Qwen3.6-27B-FP8") reasons.push("developer implementation must use local-implementation/Qwen/Qwen3.6-27B-FP8")

    if (args.action === "retry") {
      if (args.actor_role !== args.immediate_parent_role) reasons.push("retry decision must be made by immediate parent role")
      if ((args.retry_count || 0) >= (args.max_retries || 0)) reasons.push("retry count exceeds or equals max retries")
    }

    if (args.action === "close_task" && args.actor_role !== "product-owner") reasons.push("only product-owner can close product scope")
    if (args.action === "close_task" && args.actor_role === "developer") reasons.push("developer cannot close its own implementation")
    if (args.action === "close_task" && ["tester", "ui-tester"].includes(args.actor_role)) reasons.push("test roles cannot close product acceptance")
    if (args.actor_role === "runtime-maintainer" && ["record_review", "close_task"].includes(args.action)) reasons.push("runtime-maintainer cannot make review or closure decisions")

    reasons.push(...requireReceipts(args.receipt_artifacts, args.action, args.to_workflow_stage as WorkflowStage | undefined))

    return decision(reasons.length === 0, reasons, {
      run_id: args.run_id,
      task_id: args.task_id,
      action: args.action,
      actor_role: args.actor_role,
      from_role: args.from_role,
      to_role: toRole,
      from_status: args.from_status,
      to_status: args.to_status,
      from_workflow_stage: args.from_workflow_stage,
      to_workflow_stage: args.to_workflow_stage,
    })
  },
})
