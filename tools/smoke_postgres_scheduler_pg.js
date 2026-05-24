const fs = require("node:fs/promises")
const { Client } = require("pg")

const connectionString = process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL || "postgresql://codefactory@127.0.0.1:55432/codefactory"

const runId = "smoke-pg-run"
const taskId = "smoke-pg-staff-to-developer"
const claimId = "claim-smoke-pg"
const workerId = "worker-smoke-pg"
const sessionId = "developer-smoke-pg"
const selectedFolder = process.cwd()

async function main() {
  const client = new Client({ connectionString })
  await client.connect()
  const schema = await fs.readFile("codefactory-platform/backend/schema.sql", "utf8")
  await client.query(schema)
  await client.query("delete from task_attempts where task_id=$1", [taskId])
  await client.query("delete from task_events where task_id=$1", [taskId])
  await client.query("delete from task_failures where task_id=$1", [taskId])
  await client.query("delete from handoffs where task_id=$1", [taskId])
  await client.query("delete from tasks where task_id=$1", [taskId])
  await client.query("insert into runs(run_id, selected_folder, status) values ($1, $2, 'active') on conflict (run_id) do update set resumed_at=now(), selected_folder=excluded.selected_folder", [runId, selectedFolder])
  await client.query(
    "insert into tasks(task_id, run_id, parent_task_id, role, selected_folder, status, workflow_stage, next_workflow_stage, required_action, acceptance_criteria, max_retries, metadata) values ($1, $2, 'smoke-parent', 'developer', $3, 'ready', 'principal_technical_review', 'developer_ready_story', 'spawn_required: true - smoke developer task', $4::jsonb, 10, $5::jsonb)",
    [taskId, runId, selectedFolder, JSON.stringify(["Given ready task When worker claims Then task is running"]), JSON.stringify({ route_only: false })]
  )
  await client.query(
    "insert into handoffs(handoff_id, run_id, task_id, from_agent, to_agent, workflow_stage, next_workflow_stage, payload) values ($1, $2, $3, 'staff-engineer', 'developer', 'principal_technical_review', 'developer_ready_story', $4::jsonb)",
    [`handoff-${taskId}`, runId, taskId, JSON.stringify({ started: false })]
  )
  const claim = await client.query(
    "with claimed as (update tasks set status='running', claim_id=$2::text, worker_id=$3::text, session_id=$4::text, attempt=attempt+1, lease_expires_at=now()+interval '30 seconds', heartbeat_at=now(), started_at=now(), updated_at=now() where task_id=$1::text and role='developer' and status in ('ready','retrying') returning *) insert into task_attempts(attempt_id, run_id, task_id, attempt, claim_id, worker_id, session_id, status, heartbeat_at, last_progress_at, commands_run) select $5::text, run_id, task_id, attempt, claim_id, worker_id, session_id, 'running', heartbeat_at, heartbeat_at, $6::jsonb from claimed returning task_id",
    [taskId, claimId, workerId, sessionId, `${taskId}-1`, JSON.stringify(["claim smoke"])]
  )
  if (claim.rows[0]?.task_id !== taskId) throw new Error("claim failed")
  await client.query("update tasks set heartbeat_at=now(), lease_expires_at=now()+interval '30 seconds' where task_id=$1 and claim_id=$2", [taskId, claimId])
  await client.query("update task_attempts set heartbeat_at=now(), last_progress_at=now(), files_touched=$2::jsonb, commands_run=$3::jsonb where task_id=$1 and attempt=1", [taskId, JSON.stringify(["project/.opencode/tools/cf_runtime.ts"]), JSON.stringify(["heartbeat smoke"])])
  await client.query(
    "insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, commands_run, bounded_logs, recommended_strategy, artifacts) select $1::text, run_id, task_id, attempt, 'stuck_subagent', 'smoke stale lease', heartbeat_at, $2::jsonb, 'bounded smoke log', 'restart with prior attempt context', '[]'::jsonb from tasks where task_id=$3::text on conflict do nothing",
    [`failure-${taskId}-1`, JSON.stringify(["heartbeat smoke"]), taskId]
  )
  await client.query(
    "update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_build_object('retry_context', jsonb_build_object('previous_attempt', 1, 'claim_id', $2::text, 'session_id', $3::text, 'failure_class', 'stuck_subagent', 'recommended_strategy', 'restart with prior attempt context')) where task_id=$1::text and attempt < max_retries",
    [taskId, claimId, sessionId]
  )
  const final = await client.query("select status, selected_folder, max_retries, metadata->'retry_context'->>'previous_attempt' as previous_attempt from tasks where task_id=$1", [taskId])
  await client.end()
  if (final.rows[0]?.status !== "ready" || final.rows[0]?.previous_attempt !== "1") throw new Error(`unexpected final state ${JSON.stringify(final.rows[0])}`)
  if (final.rows[0]?.selected_folder === "." || Number(final.rows[0]?.max_retries) !== 10) throw new Error(`unexpected selected_folder/max_retries ${JSON.stringify(final.rows[0])}`)
  console.log("postgres scheduler smoke passed: ready -> running -> heartbeat -> stale requeue with retry context")
}

main().catch(async (error) => {
  console.error(error.message)
  process.exit(1)
})
