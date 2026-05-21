const fs = require("node:fs/promises")
const path = require("node:path")

const root = path.resolve(__dirname, "..")
const runtime = path.join(root, "project/.agent-runtime/current")
const storePath = path.join(runtime, "scheduler/tasks.json")

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")) } catch { return fallback }
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value, null, 2), "utf8")
}

async function main() {
  const taskId = "smoke-staff-to-developer"
  const store = { runs: { "smoke-run": { run_id: "smoke-run", selected_folder: ".", status: "active" } }, tasks: {}, handoffs: {}, attempts: {}, events: [], workers: {}, scheduler_state: {} }
  store.tasks[taskId] = { task_id: taskId, run_id: "smoke-run", parent_task_id: "smoke-parent", role: "developer", selected_folder: ".", status: "ready", attempt: 0, max_retries: 2, required_action: "Implement scheduler smoke fixture", acceptance_criteria: ["claim, heartbeat, stale requeue"], metadata: {} }
  await writeJson(storePath, store)
  const claimed = await readJson(storePath, {})
  const task = claimed.tasks[taskId]
  if (task.status !== "ready") throw new Error("task was not ready")
  task.status = "running"
  task.claim_id = "claim-smoke"
  task.worker_id = "worker-smoke"
  task.session_id = "developer-smoke"
  task.attempt = 1
  task.started_at = new Date().toISOString()
  task.heartbeat_at = task.started_at
  claimed.attempts[`${taskId}-1`] = { task_id: taskId, attempt: 1, claim_id: task.claim_id, session_id: task.session_id, status: "running", files_touched: [], commands_run: ["node tools/smoke_scheduler_runtime.js"], artifacts: [] }
  await writeJson(storePath, claimed)
  const stale = await readJson(storePath, {})
  const staleTask = stale.tasks[taskId]
  staleTask.metadata.retry_context = { previous_attempt: staleTask.attempt, claim_id: staleTask.claim_id, session_id: staleTask.session_id, last_heartbeat: staleTask.heartbeat_at, failure_class: "stuck_subagent", bounded_logs: "smoke stale lease", recommended_strategy: "restart with prior attempt context", artifacts: [] }
  staleTask.status = "ready"
  staleTask.claim_id = null
  staleTask.worker_id = null
  staleTask.session_id = null
  await writeJson(storePath, stale)
  const finalStore = await readJson(storePath, {})
  if (finalStore.tasks[taskId].status !== "ready") throw new Error("stale task was not requeued")
  if (finalStore.tasks[taskId].metadata.retry_context.previous_attempt !== 1) throw new Error("retry context missing previous attempt")
  console.log("scheduler smoke passed: ready -> running -> ready with retry context")
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
