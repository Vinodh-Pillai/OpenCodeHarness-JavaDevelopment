#!/usr/bin/env node
const fs = require("node:fs/promises")
const path = require("node:path")
const http = require("node:http")
const { execFile } = require("node:child_process")
const { promisify } = require("node:util")
const { Client } = require("pg")
const { root, selectedFolder, runtimeRoot, killProcessTree } = require("./runtime_paths")

const execFileAsync = promisify(execFile)
const selectedFolderPath = selectedFolder()
const runtime = runtimeRoot(selectedFolderPath)
const logDir = path.join(runtime, "scheduler/logs")
const watchdogLog = path.join(logDir, "runtime-watchdog.log")
const restartRequestFile = path.join(runtime, "scheduler/restart-request.json")
const intervalMs = Number(process.env.CODEFACTORY_WATCHDOG_INTERVAL_MS || 300000)
const spawnGraceSeconds = Number(process.env.CODEFACTORY_WATCHDOG_SPAWN_GRACE_SECONDS || 30)
const noProgressSeconds = Number(process.env.CODEFACTORY_WATCHDOG_NO_PROGRESS_SECONDS || 300)
const backendUrl = process.env.CODEFACTORY_BACKEND_URL || process.env.CODEFACTORY_API_URL || "http://127.0.0.1:8711"
const connectionString = process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL || "postgresql://codefactory@192.168.4.102:30432/codefactory"
const DEFAULT_MAX_RETRIES = Number(process.env.CODEFACTORY_SCHEDULER_DEFAULT_MAX_RETRIES || 10)

async function append(message, extra = {}) {
  await fs.mkdir(logDir, { recursive: true })
  const suffix = Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : ""
  await fs.appendFile(watchdogLog, `[runtime_watchdog] ${new Date().toISOString()} ${message}${suffix}\n`, "utf8")
}

function requestJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 5000 }, (res) => {
      let body = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => { body += chunk })
      res.on("end", () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(body || "{}") }) }
        catch (error) { reject(error) }
      })
    })
    req.on("timeout", () => req.destroy(new Error("request timeout")))
    req.on("error", reject)
  })
}

function isAlive(pid) {
  if (!pid) return false
  try { process.kill(Number(pid), 0); return true } catch { return false }
}

async function processAlive(pid) {
  if (isAlive(pid)) return true
  if (process.platform !== "win32" || !pid) return false
  try {
    const { stdout } = await execFileAsync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", timeout: 5000 })
    return stdout.includes(`"${pid}"`) || stdout.includes(String(pid))
  } catch {
    return false
  }
}

async function payloadLines(file) {
  try {
    const text = await fs.readFile(file, "utf8")
    return text.split(/\r?\n/).filter((line) => line.trim() && !line.startsWith("--- worker "))
  } catch {
    return []
  }
}

async function recordFailure(client, task, failureClass, summary, strategy, boundedLogs = "") {
  await client.query(
    "insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, last_progress_at, bounded_logs, recommended_strategy, artifacts) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'[]'::jsonb) on conflict do nothing",
    [`failure-${task.task_id}-${Date.now()}`, task.run_id, task.task_id, task.attempt || 0, failureClass, summary, task.heartbeat_at, task.last_progress_at || null, boundedLogs, strategy]
  )
  await client.query("insert into task_events(event_id, run_id, task_id, event_type, payload) values ($1,$2,$3,'watchdog_recovery',$4::jsonb) on conflict do nothing", [`evt-watchdog-${task.task_id}-${Date.now()}`, task.run_id, task.task_id, JSON.stringify({ failure_class: failureClass, summary, recommended_strategy: strategy })])
}

async function requeueOrBlock(client, task, failureClass, summary, strategy, boundedLogs = "") {
  const alreadyTerminal = await client.query("select 1 from task_attempts where task_id=$1 and status in ('handoff','done','review','blocked','failed','cancelled') limit 1", [task.task_id])
  if (alreadyTerminal.rows[0]) {
    await client.query("update tasks set status=coalesce((select status from task_attempts where task_id=$1 and status in ('handoff','done','review','blocked','failed','cancelled') order by finished_at desc nulls last, started_at desc nulls last limit 1), status), claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, updated_at=now() where task_id=$1", [task.task_id])
    await client.query("update worker_processes set status='stopped', stopped_at=coalesce(stopped_at, now()) where task_id=$1 and status in ('supervisor_spawned','running')", [task.task_id])
    await append("skipped requeue for terminal attempt", { task_id: task.task_id, failure_class: failureClass, summary })
    return
  }
  await recordFailure(client, task, failureClass, summary, strategy, boundedLogs)
  const workerRows = (await client.query("select pid, metadata from worker_processes where task_id=$1 and status in ('supervisor_spawned','running')", [task.task_id])).rows
  for (const worker of workerRows) {
    const metadata = worker.metadata || {}
    killProcessTree(metadata.child_pid || worker.pid)
    if (metadata.supervisor_pid) killProcessTree(metadata.supervisor_pid)
  }
  const context = { failure_class: failureClass, summary, recommended_strategy: strategy, watchdog: true }
  if (Number(task.attempt || 0) < Number(task.max_retries || DEFAULT_MAX_RETRIES)) {
    await client.query("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', $2::jsonb), updated_at=now() where task_id=$1", [task.task_id, JSON.stringify(context)])
    await client.query("update handoffs set lifecycle_status='pending', claimed_at=null where task_id=$1 and lifecycle_status='claimed'", [task.task_id])
    await client.query("update worker_processes set status='stale', stopped_at=coalesce(stopped_at, now()) where task_id=$1 and status in ('supervisor_spawned','running')", [task.task_id])
    await append("requeued task", { task_id: task.task_id, failure_class: failureClass, summary })
  } else {
    await client.query("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', $2::jsonb), updated_at=now() where task_id=$1", [task.task_id, JSON.stringify(context)])
    await client.query("update handoffs set lifecycle_status='failed', completed_at=coalesce(completed_at, now()) where task_id=$1 and lifecycle_status in ('pending','claimed')", [task.task_id])
    await client.query("update worker_processes set status='blocked', stopped_at=coalesce(stopped_at, now()) where task_id=$1 and status in ('supervisor_spawned','running')", [task.task_id])
    await append("blocked task", { task_id: task.task_id, failure_class: failureClass, summary })
  }
}

async function checkBackend() {
  try {
    const response = await requestJson(`${backendUrl}/api/scheduler`)
    await append("checked /api/scheduler", { status: response.status, tasks: response.body.tasks?.length || 0, workers: response.body.workers?.length || 0 })
  } catch (error) {
    await append("backend scheduler check failed", { error: error.message, action: "daemon down; runtime_daemons restart required" })
  }
}

async function checkRestartRequest() {
  const request = await fs.readFile(restartRequestFile, "utf8").then(JSON.parse).catch(() => null)
  if (!request) return
  await fs.rm(restartRequestFile, { force: true })
  await append("restart requested", { reason: request.reason || "no reason", action: "external operator should restart daemons" })
}

async function checkDatabase() {
  const client = new Client({ connectionString })
  await client.connect()
  try {
    await client.query("insert into scheduler_state(scheduler_id, status, last_poll_at, heartbeat_at, metadata, updated_at) values ('runtime-watchdog','running',now(),now(),$1::jsonb,now()) on conflict (scheduler_id) do update set status='running', last_poll_at=now(), heartbeat_at=now(), metadata=excluded.metadata, updated_at=now()", [JSON.stringify({ interval_ms: intervalMs, source_of_truth: "postgres" })])

    const expired = (await client.query("select t.*, a.last_progress_at from tasks t left join task_attempts a on a.task_id=t.task_id and a.claim_id=t.claim_id where t.status in ('claimed','running') and t.lease_expires_at is not null and t.lease_expires_at < now() order by t.updated_at limit 100")).rows
    for (const task of expired) await requeueOrBlock(client, task, "stuck_subagent", "task heartbeat older than lease", "restart with prior attempt context")

    const noProgress = (await client.query("select t.*, a.last_progress_at from tasks t left join task_attempts a on a.task_id=t.task_id and a.claim_id=t.claim_id where t.status='running' and coalesce(a.last_progress_at, t.heartbeat_at, t.started_at) < now() - ($1::text || ' seconds')::interval order by t.updated_at limit 100", [String(noProgressSeconds)])).rows
    for (const task of noProgress) await requeueOrBlock(client, task, "stuck_subagent", "running task has no progress heartbeat", "restart with prior attempt context")

    const workers = (await client.query("select w.*, t.attempt, t.max_retries, t.status as task_status, t.heartbeat_at as task_heartbeat_at, t.lease_expires_at, t.run_id as task_run_id from worker_processes w left join tasks t on t.task_id=w.task_id where w.status in ('supervisor_spawned','running') order by w.started_at limit 200")).rows
    for (const worker of workers) {
      const ageSeconds = Math.max(0, Math.floor((Date.now() - new Date(worker.started_at).getTime()) / 1000))
      const metadata = worker.metadata || {}
      const selected = worker.selected_folder || selectedFolderPath
      const stdout = await payloadLines(path.join(selected, metadata.stdout_log || `.agent-runtime/current/scheduler/logs/${worker.worker_id}.stdout.log`))
      const stderr = await payloadLines(path.join(selected, metadata.stderr_log || `.agent-runtime/current/scheduler/logs/${worker.worker_id}.stderr.log`))
      const alive = await processAlive(worker.pid)
      const task = { task_id: worker.task_id, run_id: worker.task_run_id || worker.run_id, attempt: worker.attempt || 0, max_retries: worker.max_retries || DEFAULT_MAX_RETRIES, heartbeat_at: worker.task_heartbeat_at }
      if (["done", "handoff", "review", "blocked", "failed", "cancelled"].includes(worker.task_status)) {
        const metadata = worker.metadata || {}
        killProcessTree(metadata.child_pid || worker.pid)
        if (metadata.supervisor_pid) killProcessTree(metadata.supervisor_pid)
        await client.query("update worker_processes set status='stopped', stopped_at=coalesce(stopped_at, now()) where worker_id=$1 and status in ('supervisor_spawned','running')", [worker.worker_id])
        await append("worker terminal cleanup", { worker_id: worker.worker_id, task_id: worker.task_id, task_status: worker.task_status, alive })
      } else if (worker.status === "supervisor_spawned" && ageSeconds > spawnGraceSeconds) {
        await requeueOrBlock(client, task, "stuck_subagent", "worker row stuck at supervisor_spawned", "restart supervisor and preserve prompt context")
      } else if (ageSeconds > spawnGraceSeconds && stdout.length === 0 && stderr.length <= 1) {
        await requeueOrBlock(client, task, "stuck_subagent", "header-only stdout/stderr logs after spawn grace period", "restart with visible supervisor lifecycle logging")
      } else if (!alive) {
        await requeueOrBlock(client, task, "stuck_subagent", "worker process exited without terminal result", "restart with prior attempt context")
      } else {
        await append("worker healthy or waiting", { worker_id: worker.worker_id, task_id: worker.task_id, status: worker.status, age_seconds: ageSeconds, alive, stdout_lines: stdout.length, stderr_lines: stderr.length })
      }
    }

    const blocked = (await client.query("select * from tasks where status='blocked' and metadata->'blocked_context'->>'failure_class' in ('dependency_unavailable','stuck_subagent','missing_handoff','timeout','unknown') limit 100")).rows
    for (const task of blocked) {
      const context = task.metadata?.blocked_context || {}
      if (Number(task.attempt || 0) < Number(task.max_retries || DEFAULT_MAX_RETRIES)) await requeueOrBlock(client, task, context.failure_class || "unknown", `blocked recoverable infrastructure failure: ${context.summary || 'no summary'}`, "retry after watchdog recovery")
      else {
        await client.query("update handoffs set lifecycle_status='failed', completed_at=coalesce(completed_at, now()) where task_id=$1 and lifecycle_status in ('pending','claimed')", [task.task_id])
        await append("remaining blocker", { task_id: task.task_id, failure_class: context.failure_class || "unknown", summary: context.summary || "no summary" })
      }
    }

    const claimedHandoffs = (await client.query("select h.*, t.status as task_status, t.parent_task_id, t.attempt, t.max_retries from handoffs h join tasks t on t.task_id=h.task_id where h.lifecycle_status in ('pending','claimed') and t.status in ('running','handoff','ready','retrying') limit 200")).rows
    for (const handoff of claimedHandoffs) {
      if (handoff.task_status === "handoff") {
        await client.query("update handoffs set lifecycle_status='processed', completed_at=coalesce(completed_at, now()) where task_id=$1 and lifecycle_status in ('pending','claimed')", [handoff.task_id])
        continue
      }
      const payload = handoff.payload || {}
      const selected = payload.selected_folder || payload.resolved_selected_folder || selectedFolderPath
      const sessionPath = path.join(selected, ".agent-runtime/current/sessions", handoff.task_id, `${handoff.to_agent}.json`)
      const exists = await fs.stat(sessionPath).then(() => true).catch(() => false)
      if (handoff.lifecycle_status === "claimed" && !exists) {
        await requeueOrBlock(client, { task_id: handoff.task_id, run_id: handoff.run_id, attempt: handoff.attempt || 0, max_retries: handoff.max_retries || DEFAULT_MAX_RETRIES }, "missing_handoff", "missing child/parent handoff or session artifact", "restart child with prior handoff context")
      }
    }
  } finally {
    await client.end()
  }
}

async function runOnce() {
  await append("watchdog check started")
  await checkRestartRequest()
  await checkBackend()
  await checkDatabase()
  await append("watchdog check completed")
}

(async () => {
  await append("runtime watchdog started", { pid: process.pid, interval_ms: intervalMs })
  do {
    try { await runOnce() } catch (error) { await append("watchdog check failed", { error: error.stack || error.message }) }
    if (process.argv.includes("--once")) break
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  } while (true)
})()
