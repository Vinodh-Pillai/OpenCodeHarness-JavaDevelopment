#!/usr/bin/env node
const fs = require("node:fs/promises")
const path = require("node:path")
const { spawn } = require("node:child_process")
const { Client } = require("pg")

const root = path.resolve(process.env.CODEFACTORY_SELECTED_FOLDER || process.cwd())
const args = parseArgs(process.argv.slice(2))
const connectionString = process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL || "postgresql://codefactory@192.168.4.102:30432/codefactory"
const heartbeatMs = Number(process.env.CODEFACTORY_WORKER_HEARTBEAT_MS || 30000)
const leaseSeconds = Number(process.env.CODEFACTORY_WORKER_LEASE_SECONDS || 300)
const launcherTemplate = process.env.CODEFACTORY_OPENCODE_WORKER_COMMAND || ""
const logDir = path.join(root, "project/.agent-runtime/current/scheduler/logs")

function parseArgs(argv) {
  const values = {}
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (item.startsWith("--")) values[item.slice(2)] = argv[index + 1]
  }
  return values
}

function splitTemplate(template) {
  if (!template) return null
  return template.split(/\s+/).filter(Boolean).map((part) => part
    .replaceAll("{task_id}", args.task_id)
    .replaceAll("{role}", args.role)
    .replaceAll("{selected_folder}", args.selected_folder || ".")
    .replaceAll("{prompt_file}", args.prompt_file || ""))
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value, null, 2), "utf8")
}

async function openLogStreams() {
  await fs.mkdir(logDir, { recursive: true })
  const stdoutPath = path.join(logDir, `${args.worker_id}.stdout.log`)
  const stderrPath = path.join(logDir, `${args.worker_id}.stderr.log`)
  const stdout = await fs.open(stdoutPath, "a")
  const stderr = await fs.open(stderrPath, "a")
  await stdout.appendFile(`\n--- worker ${args.worker_id} ${new Date().toISOString()} stdout ---\n`)
  await stderr.appendFile(`\n--- worker ${args.worker_id} ${new Date().toISOString()} stderr ---\n`)
  return { stdout, stderr, stdoutPath, stderrPath }
}

async function claim(client) {
  const claimId = args.claim_id || `claim-${Date.now()}`
  const sessionId = args.session_id || `${args.role}-${Date.now()}`
  const result = await client.query(
    "with claimed as (update tasks set status='running', claim_id=$2::text, worker_id=$3::text, session_id=$4::text, attempt=attempt+1, lease_expires_at=now()+($5::text || ' seconds')::interval, heartbeat_at=now(), started_at=now(), updated_at=now(), metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{action_bias}', jsonb_build_object('execute_now', true, 'enqueue_independent_tasks_immediately', true)) where task_id=$1::text and role=$6::text and status in ('ready','retrying') returning *), inserted as (insert into task_attempts(attempt_id, run_id, task_id, attempt, claim_id, worker_id, session_id, status, heartbeat_at, last_progress_at, commands_run) select task_id || '-' || attempt::text, run_id, task_id, attempt, claim_id, worker_id, session_id, 'running', heartbeat_at, heartbeat_at, '[]'::jsonb from claimed on conflict (task_id, attempt) do update set heartbeat_at=excluded.heartbeat_at returning task_id) select task_id, run_id, attempt, claim_id, session_id from claimed",
    [args.task_id, claimId, args.worker_id, sessionId, String(leaseSeconds), args.role]
  )
  if (!result.rows[0]) throw new Error("claim failed or task already claimed")
  const sessionPath = path.join(root, "project/.agent-runtime/current/sessions", args.task_id, `${args.role}.json`)
  await writeJson(sessionPath, { task_id: args.task_id, run_id: result.rows[0].run_id, role: args.role, selected_folder: args.selected_folder || ".", status: "running", claim_id: claimId, worker_id: args.worker_id, session_id: sessionId, attempt: result.rows[0].attempt, started_at: new Date().toISOString(), heartbeat_owner: "worker_supervisor", source_of_truth: "postgres", file_role: "mirror_only" })
  return { ...result.rows[0], claim_id: claimId, session_id: sessionId }
}

async function heartbeat(client, claimInfo, childPid) {
  await client.query("update tasks set heartbeat_at=now(), lease_expires_at=now()+($3::text || ' seconds')::interval, updated_at=now() where task_id=$1::text and claim_id=$2::text", [args.task_id, claimInfo.claim_id, String(leaseSeconds)])
  await client.query("update task_attempts set heartbeat_at=now() where task_id=$1::text and claim_id=$2::text", [args.task_id, claimInfo.claim_id])
  await client.query("update task_locks set heartbeat_at=now(), lease_expires_at=now()+($3::text || ' seconds')::interval where task_id=$1::text and claim_id=$2::text and status='active'", [args.task_id, claimInfo.claim_id, String(leaseSeconds)])
  await client.query("insert into worker_processes(worker_id, run_id, task_id, role, selected_folder, pid, command, status, heartbeat_at, metadata) values ($1,$2,$3,$4,$5,$6,$7::jsonb,'running',now(),$8::jsonb) on conflict (worker_id) do update set heartbeat_at=now(), pid=excluded.pid, status='running'", [args.worker_id, claimInfo.run_id, args.task_id, args.role, args.selected_folder || ".", childPid || process.pid, JSON.stringify(splitTemplate(launcherTemplate) || []), JSON.stringify({ heartbeat_owner: "worker_supervisor", prompt_file: args.prompt_file || "", stdout_log: `project/.agent-runtime/current/scheduler/logs/${args.worker_id}.stdout.log`, stderr_log: `project/.agent-runtime/current/scheduler/logs/${args.worker_id}.stderr.log` })])
}

async function markExit(client, claimInfo, code, terminalFound) {
  await client.query("update worker_processes set status=$2, stopped_at=now(), exit_code=$3 where worker_id=$1", [args.worker_id, terminalFound ? "stopped" : "exited_without_terminal_result", code])
  if (!terminalFound) {
    await client.query("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, bounded_logs, recommended_strategy, artifacts) select $1, run_id, task_id, attempt, 'stuck_subagent', 'worker process exited without terminal result', heartbeat_at, $2, 'restart with prior attempt context', '[]'::jsonb from tasks where task_id=$3 on conflict do nothing", [`failure-${args.task_id}-${Date.now()}`, `exit_code=${code}`, args.task_id])
    await client.query("update tasks set status=case when attempt < max_retries then 'ready' else 'blocked' end, claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', jsonb_build_object('previous_attempt', attempt, 'failure_class', 'stuck_subagent', 'recommended_strategy', 'restart with prior attempt context')) where task_id=$1 and claim_id=$2", [args.task_id, claimInfo.claim_id])
  }
}

async function hasTerminalResult(client) {
  const result = await client.query("select status from tasks where task_id=$1", [args.task_id])
  return ["handoff", "review", "done", "blocked", "failed", "cancelled"].includes(result.rows[0]?.status)
}

async function main() {
  if (!args.task_id || !args.role || !args.worker_id) throw new Error("--task_id, --role, and --worker_id are required")
  const client = new Client({ connectionString })
  await client.connect()
  const claimInfo = await claim(client)
  const argv = splitTemplate(launcherTemplate)
  let child = null
  const logs = await openLogStreams()
  if (argv) child = spawn(argv[0], argv.slice(1), { cwd: root, stdio: ["ignore", logs.stdout.fd, logs.stderr.fd] })
  await heartbeat(client, claimInfo, child?.pid)
  const timer = setInterval(() => heartbeat(client, claimInfo, child?.pid).catch(() => {}), heartbeatMs)
  const code = child ? await new Promise((resolve) => child.on("exit", (exitCode) => resolve(exitCode ?? 0))) : 0
  clearInterval(timer)
  await logs.stdout.close()
  await logs.stderr.close()
  await heartbeat(client, claimInfo, child?.pid)
  await markExit(client, claimInfo, code, await hasTerminalResult(client))
  await client.end()
  process.exit(code)
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
