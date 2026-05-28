const fs = require("fs")
const path = require("path")

const root = path.resolve(__dirname, "..")

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8")
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const supervisor = read("codefactory-platform/backend/worker_supervisor_python.py")
assert(supervisor.includes("spawn_required:false is a parent-return resume"), "supervisor must distinguish parent-return handoffs")
assert(supervisor.includes("parent_return_locks"), "supervisor must acquire parent-return locks")
assert(supervisor.includes("parent_return_context"), "supervisor must persist parent return context")
assert(supervisor.includes("worker_outbox_parent_return"), "supervisor must emit child parent-return event")
assert(supervisor.includes("parent_task_requeued_from_return"), "supervisor must emit parent resume event")
assert(!supervisor.includes("insert into tasks") || supervisor.indexOf("if not spawn_required:") < supervisor.indexOf("insert into tasks"), "parent-return branch must run before child task insertion")

const app = read("codefactory-platform/backend/app.py")
assert(app.includes("pii_lanes"), "dashboard mirror must expose pii_lanes")
assert(app.includes("parallel_pii_summary"), "dashboard mirror must expose parallel_pii_summary")
assert(app.includes("active_pii_id"), "dashboard mirror must expose active_pii_id")
assert(app.includes("cohort_id"), "dashboard mirror must expose cohort_id")
assert(app.includes('lane_key = f"{run_id}::{cohort_id}::{pii_id}"'), "PII lane key must include run_id, cohort_id, and active PII id")
assert(app.includes('"done_lanes"'), "parallel PII summary must expose done_lanes")
assert(app.includes('"active_task_count": sum'), "parallel PII summary must aggregate active task count")
assert(app.includes('"blocked_task_count": sum'), "parallel PII summary must aggregate blocked task count")
assert(app.includes('"done_task_count": sum'), "parallel PII summary must aggregate done task count")
assert(!app.includes('"product-owner": ["staff-engineer", "principal-product-owner", "principal-engineer", "visioner"]'), "backend must not route recurring product-owner closure to visioner")

const chain = JSON.parse(read("project/.opencode/config/chain-of-command.json"))
assert(!chain.allowed_handoffs["product-owner"].includes("visioner"), "chain config must not route product-owner closure to visioner")
assert(chain.stage_transitions.product_owner_closure.includes("parent_return_resume"), "product closure must support parent_return_resume")
assert(chain.stage_transitions.parent_return_resume.includes("mission_completed"), "parent return resume must support mission completion")

const schema = JSON.parse(read("project/.opencode/schemas/task-packet.schema.json"))
assert(schema.properties.delivery_mode.enum.includes("parallel_pii_cohorts"), "task packet schema must support parallel_pii_cohorts")
assert(schema.properties.active_pii_ids, "task packet schema must support active_pii_ids")
assert(schema.properties.parallel_pii_policy, "task packet schema must support parallel_pii_policy")
assert(schema.properties.parallel_pii_policy.required.includes("safety_proof_artifact"), "parallel PII policy must require safety proof")
assert(schema.properties.handoff_contract.properties.parent_return_locks, "parent-return handoff must require locks when spawn_required:false")
assert(schema.properties.handoff_contract.properties.parent_return_context, "parent-return handoff must require resume context when spawn_required:false")

const dashboardSchema = JSON.parse(read("project/.opencode/schemas/dashboard-task-matrix.schema.json"))
const laneRequired = dashboardSchema.properties.pii_lanes.items.required
assert(laneRequired.includes("done_task_count"), "dashboard lane schema must require done_task_count")
assert(laneRequired.includes("active_pii_id"), "dashboard lane schema must require active_pii_id")
const summaryRequired = dashboardSchema.properties.parallel_pii_summary.required
assert(summaryRequired.includes("done_lanes"), "dashboard summary schema must require done_lanes")
assert(summaryRequired.includes("active_task_count"), "dashboard summary schema must require active task aggregate")
assert(summaryRequired.includes("blocked_task_count"), "dashboard summary schema must require blocked task aggregate")
assert(summaryRequired.includes("done_task_count"), "dashboard summary schema must require done task aggregate")

const dashboardUi = read("codefactory-platform/backend/dashboard_ui.py")
assert(dashboardUi.includes("done_lanes"), "dashboard UI must display summary done lanes")
assert(dashboardUi.includes("done_task_count"), "dashboard UI must display done task counts")

console.log("parent-return and parallel PII static smoke ok")
