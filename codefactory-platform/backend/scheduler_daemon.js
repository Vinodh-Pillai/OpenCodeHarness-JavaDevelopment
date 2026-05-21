#!/usr/bin/env node
const fs = require("node:fs/promises")
const path = require("node:path")
const { spawn } = require("node:child_process")
const { Client } = require("pg")

const root = path.resolve(process.env.CODEFACTORY_SELECTED_FOLDER || process.cwd())
const runtime = path.join(root, ".agent-runtime/current")
const promptDir = path.join(runtime, "scheduler/prompts")
const statePath = path.join(runtime, "scheduler/daemon-state.json")
const pidFile = path.join(runtime, "scheduler/scheduler.pid")
const config = {
  pollMs: Number(process.env.CODEFACTORY_SCHEDULER_POLL_MS || 5000),
  globalConcurrency: Number(process.env.CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY || 4),
  roleConcurrency: JSON.parse(process.env.CODEFACTORY_SCHEDULER_ROLE_CONCURRENCY || "{}"),
  launcherTemplate: process.env.CODEFACTORY_OPENCODE_WORKER_COMMAND || "opencode run --agent {role} --dir {selected_folder} --format json -f {prompt_file} run-scheduler-worker",
  postgresUrl: process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL || "postgresql://codefactory@127.0.0.1:55432/codefactory",
  once: process.argv.includes("--once")
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value, null, 2), "utf8")
}

function buildPrompt(task) {
  const retryContext = task.metadata?.retry_context || null
  return [
    "CodeFactory scheduler worker bootstrap.",
    `task_id: ${task.task_id}`,
    `role: ${task.role}`,
    `selected_folder: ${task.selected_folder || "."}`,
    "runtime_reference: postgres tasks/handoffs tables",
    `session_reference: project/.agent-runtime/current/sessions/${task.task_id}/${task.role}.json`,
    "Required first action: call cf_runtime_claim_task for this task and role before analysis or edits.",
    "Then write heartbeat/progress with cf_runtime_heartbeat_task and finish with result, handoff, blocker, or failure artifact.",
    retryContext ? `retry_context: ${JSON.stringify(retryContext)}` : "retry_context: none",
  ].join("\n")
}

async function spawnWorker(client, task) {
  const workerId = `worker-${Date.now()}-${task.role}`
  const promptPath = path.join(promptDir, `${task.task_id}-${task.role}.md`)
  await fs.mkdir(promptDir, { recursive: true })
  await fs.writeFile(promptPath, buildPrompt(task), "utf8")
  const promptRelative = path.relative(root, promptPath).replaceAll("\\", "/")
  const supervisorScript = process.env.CODEFACTORY_WORKER_SUPERVISOR || path.join(__dirname, "worker_supervisor.js")
  const supervisorArgv = [process.execPath, supervisorScript, "--task_id", task.task_id, "--role", task.role, "--worker_id", workerId, "--selected_folder", task.selected_folder || ".", "--prompt_file", promptRelative]
  await client.query("insert into worker_processes(worker_id, run_id, task_id, role, selected_folder, command, status, metadata) values ($1,$2,$3,$4,$5,$6::jsonb,'supervisor_spawned',$7::jsonb) on conflict (worker_id) do update set status='supervisor_spawned', metadata=excluded.metadata", [workerId, task.run_id, task.task_id, task.role, task.selected_folder || ".", JSON.stringify(supervisorArgv), JSON.stringify({ heartbeat_owner: "worker_supervisor", prompt_path: promptRelative })])
  const proc = spawn(supervisorArgv[0], supervisorArgv.slice(1), { cwd: root, stdio: "ignore", detached: true, env: process.env })
  await client.query("update worker_processes set pid=$2, heartbeat_at=now() where worker_id=$1", [workerId, proc.pid])
  proc.unref()
  return { worker_id: workerId, run_id: task.run_id, task_id: task.task_id, role: task.role, status: "supervisor_spawned", pid: proc.pid, prompt_path: promptRelative }
}

async function poll() {
  const client = new Client({ connectionString: config.postgresUrl })
  await client.connect()
  try {
    const activeResult = await client.query("select role, count(*)::int as count from worker_processes where status in ('supervisor_spawned','running') group by role")
    const roleActive = Object.fromEntries(activeResult.rows.map((row) => [row.role, row.count]))
    const totalActive = activeResult.rows.reduce((sum, row) => sum + row.count, 0)
    let available = Math.max(0, config.globalConcurrency - totalActive)
    const tasks = (await client.query("select * from tasks where status in ('ready','retrying') order by created_at limit 100")).rows
    const spawned = []
    for (const task of tasks) {
      if (available <= 0) break
      const roleLimit = Number(config.roleConcurrency[task.role] || 1)
      if ((roleActive[task.role] || 0) >= roleLimit) continue
      spawned.push(await spawnWorker(client, task))
      roleActive[task.role] = (roleActive[task.role] || 0) + 1
      available -= 1
    }
    const state = { scheduler_id: "local-scheduler", status: "running", last_poll_at: new Date().toISOString(), global_concurrency: config.globalConcurrency, role_concurrency: config.roleConcurrency, launcher_configured: Boolean(config.launcherTemplate), source_of_truth: "postgres" }
    await client.query("insert into scheduler_state(scheduler_id, status, last_poll_at, heartbeat_at, global_concurrency, role_concurrency, metadata, updated_at) values ($1,'running',now(),now(),$2,$3::jsonb,$4::jsonb,now()) on conflict (scheduler_id) do update set status='running', last_poll_at=now(), heartbeat_at=now(), global_concurrency=excluded.global_concurrency, role_concurrency=excluded.role_concurrency, metadata=excluded.metadata, updated_at=now()", [state.scheduler_id, config.globalConcurrency, JSON.stringify(config.roleConcurrency), JSON.stringify({ source_of_truth: "postgres", spawned })])
    await writeJson(statePath, { ...state, spawned })
    await fs.mkdir(path.dirname(pidFile), { recursive: true })
    await fs.writeFile(pidFile, String(process.pid), "utf8")
    return spawned
  } finally {
    await client.end()
  }
}

(async () => {
  do {
    await poll()
    if (config.once) break
    await new Promise((resolve) => setTimeout(resolve, config.pollMs))
  } while (true)
})().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
