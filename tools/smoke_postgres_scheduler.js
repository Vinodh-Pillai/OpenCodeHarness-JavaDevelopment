const { spawnSync } = require("node:child_process")

const url = process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL
if (!url) {
  console.error("CODEFACTORY_PG_URL or DATABASE_URL is required")
  process.exit(1)
}

function runSql(sql) {
  const proc = spawnSync("psql", [url, "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], { encoding: "utf8" })
  if (proc.status !== 0) {
    console.error(proc.stderr.slice(-2000))
    process.exit(proc.status || 1)
  }
  return proc.stdout.trim()
}

function runFile(file) {
  const proc = spawnSync("psql", [url, "-v", "ON_ERROR_STOP=1", "-f", file], { encoding: "utf8" })
  if (proc.status !== 0) {
    console.error(proc.stderr.slice(-2000))
    process.exit(proc.status || 1)
  }
}

const runId = "smoke-pg-run"
const taskId = "smoke-pg-staff-to-developer"
const claimId = "claim-smoke-pg"
const workerId = "worker-smoke-pg"
const sessionId = "developer-smoke-pg"
const selectedFolderSql = process.cwd().replace(/'/g, "''")

runFile("codefactory-platform/backend/schema.sql")
runSql(`delete from task_attempts where task_id='${taskId}'; delete from task_events where task_id='${taskId}'; delete from task_failures where task_id='${taskId}'; delete from handoffs where task_id='${taskId}'; delete from tasks where task_id='${taskId}'; insert into runs(run_id, selected_folder, status) values ('${runId}', '${selectedFolderSql}', 'active') on conflict (run_id) do update set resumed_at=now(), selected_folder=excluded.selected_folder; insert into tasks(task_id, run_id, parent_task_id, role, selected_folder, status, workflow_stage, next_workflow_stage, required_action, acceptance_criteria, max_retries, metadata) values ('${taskId}', '${runId}', 'smoke-parent', 'developer', '${selectedFolderSql}', 'ready', 'principal_technical_review', 'developer_ready_story', 'spawn_required: true - smoke developer task', '["Given ready task When worker claims Then task is running"]'::jsonb, 10, '{"route_only":false}'::jsonb); insert into handoffs(handoff_id, run_id, task_id, from_agent, to_agent, workflow_stage, next_workflow_stage, payload) values ('handoff-${taskId}', '${runId}', '${taskId}', 'staff-engineer', 'developer', 'principal_technical_review', 'developer_ready_story', '{"started":false}'::jsonb);`)

const claimed = runSql(`with claimed as (update tasks set status='running', claim_id='${claimId}', worker_id='${workerId}', session_id='${sessionId}', attempt=attempt+1, lease_expires_at=now()+interval '30 seconds', heartbeat_at=now(), started_at=now(), updated_at=now() where task_id='${taskId}' and role='developer' and status in ('ready','retrying') returning *) insert into task_attempts(attempt_id, run_id, task_id, attempt, claim_id, worker_id, session_id, status, heartbeat_at, last_progress_at, commands_run) select '${taskId}-1', run_id, task_id, attempt, claim_id, worker_id, session_id, 'running', heartbeat_at, heartbeat_at, '["claim smoke"]'::jsonb from claimed returning task_id;`)
if (claimed !== taskId) throw new Error("claim failed")

runSql(`update tasks set heartbeat_at=now(), lease_expires_at=now()+interval '30 seconds' where task_id='${taskId}' and claim_id='${claimId}'; update task_attempts set heartbeat_at=now(), last_progress_at=now(), files_touched='["project/.opencode/tools/cf_runtime.ts"]'::jsonb, commands_run='["heartbeat smoke"]'::jsonb where task_id='${taskId}' and attempt=1;`)

runSql(`insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, commands_run, bounded_logs, recommended_strategy, artifacts) select 'failure-${taskId}-1', run_id, task_id, attempt, 'stuck_subagent', 'smoke stale lease', heartbeat_at, '["heartbeat smoke"]'::jsonb, 'bounded smoke log', 'restart with prior attempt context', '[]'::jsonb from tasks where task_id='${taskId}' on conflict do nothing; update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_build_object('retry_context', jsonb_build_object('previous_attempt', 1, 'claim_id', '${claimId}', 'session_id', '${sessionId}', 'failure_class', 'stuck_subagent', 'recommended_strategy', 'restart with prior attempt context')) where task_id='${taskId}' and attempt < max_retries;`)

const result = runSql(`select status || ':' || (metadata->'retry_context'->>'previous_attempt') || ':' || case when selected_folder='.' then 'dot' else 'path' end || ':' || max_retries::text from tasks where task_id='${taskId}';`)
if (result !== "ready:1:path:10") throw new Error(`unexpected final state ${result}`)
console.log("postgres scheduler smoke passed: ready -> running -> heartbeat -> stale requeue with retry context")
