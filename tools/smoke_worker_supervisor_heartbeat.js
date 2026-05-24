const fs = require("node:fs/promises")
const { spawn } = require("node:child_process")
const { Client } = require("pg")

const connectionString = process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL || "postgresql://codefactory@127.0.0.1:55432/codefactory"

const runId = "smoke-supervisor-run"
const taskId = "smoke-supervisor-heartbeat"
const workerId = "worker-supervisor-smoke"
const selectedFolder = process.cwd()

async function setup(client) {
  const schema = await fs.readFile("codefactory-platform/backend/schema.sql", "utf8")
  await client.query(schema)
  await client.query("alter table task_locks add column if not exists worker_id text")
  await client.query("alter table task_locks add column if not exists claim_id text")
  await client.query("delete from task_attempts where task_id=$1", [taskId])
  await client.query("delete from task_events where task_id=$1", [taskId])
  await client.query("delete from task_failures where task_id=$1", [taskId])
  await client.query("delete from task_locks where task_id=$1", [taskId])
  await client.query("delete from worker_processes where task_id=$1 or worker_id=$2", [taskId, workerId])
  await client.query("delete from handoffs where task_id=$1", [taskId])
  await client.query("delete from tasks where task_id=$1", [taskId])
  await client.query("insert into runs(run_id, selected_folder, status) values ($1, $2, 'active') on conflict (run_id) do update set resumed_at=now(), selected_folder=excluded.selected_folder", [runId, selectedFolder])
  await client.query("insert into tasks(task_id, run_id, parent_task_id, role, selected_folder, status, workflow_stage, next_workflow_stage, required_action, acceptance_criteria, max_retries, metadata) values ($1, $2, 'smoke-parent', 'developer', $3, 'ready', 'principal_technical_review', 'developer_ready_story', 'spawn_required: true - supervisor heartbeat smoke', $4::jsonb, 10, $5::jsonb)", [taskId, runId, selectedFolder, JSON.stringify(["Supervisor heartbeats without LLM action"]), JSON.stringify({ route_only: false })] )
}

async function main() {
  const client = new Client({ connectionString })
  await client.connect()
  await setup(client)
  const env = {
    ...process.env,
    CODEFACTORY_WORKER_HEARTBEAT_MS: "500",
    CODEFACTORY_WORKER_LEASE_SECONDS: "5",
    CODEFACTORY_OPENCODE_WORKER_COMMAND: "node tools/supervisor_child_smoke.js",
    SUPERVISOR_CHILD_SMOKE_MS: "1800"
  }
  const child = spawn(process.execPath, ["codefactory-platform/backend/worker_supervisor.js", "--task_id", taskId, "--role", "developer", "--worker_id", workerId, "--selected_folder", selectedFolder, "--prompt_file", "project/.agent-runtime/current/scheduler/prompts/smoke-supervisor.md"], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] })
  let stderr = ""
  child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
  const code = await new Promise((resolve) => child.on("exit", (exitCode) => resolve(exitCode ?? 0)))
  if (code !== 0) throw new Error(`supervisor exited ${code}: ${stderr.slice(-1000)}`)
  const result = await client.query("select t.status, t.attempt, t.selected_folder, t.max_retries, t.heartbeat_at is not null as task_heartbeat, wp.heartbeat_at is not null as worker_heartbeat, exists(select 1 from task_failures where task_id=t.task_id) as failure_recorded from tasks t left join worker_processes wp on wp.worker_id=$2 where t.task_id=$1", [taskId, workerId])
  await client.end()
  const row = result.rows[0]
  if (!row?.task_heartbeat || !row?.worker_heartbeat || !row?.failure_recorded || row.status !== "ready" || Number(row.attempt) !== 1) throw new Error(`unexpected supervisor state ${JSON.stringify(row)}`)
  if (row.selected_folder === "." || Number(row.max_retries) !== 10) throw new Error(`unexpected supervisor selected_folder/max_retries ${JSON.stringify(row)}`)
  console.log("worker supervisor heartbeat smoke passed: supervisor claimed, heartbeated, detected missing terminal result, and requeued")
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
