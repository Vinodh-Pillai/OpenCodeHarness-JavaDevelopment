#!/usr/bin/env node
const fs = require("node:fs/promises")
const path = require("node:path")
const { spawn } = require("node:child_process")

const root = path.resolve(process.env.CODEFACTORY_SELECTED_FOLDER || process.cwd())
const runtime = path.join(root, ".agent-runtime/current")
const storePath = path.join(runtime, "scheduler/tasks.json")
const statePath = path.join(runtime, "scheduler/daemon-state.json")
const promptDir = path.join(runtime, "scheduler/prompts")
const pidFile = path.join(runtime, "scheduler/scheduler.pid")

const config = {
  pollMs: Number(process.env.CODEFACTORY_SCHEDULER_POLL_MS || 5000),
  globalConcurrency: Number(process.env.CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY || 4),
  roleConcurrency: JSON.parse(process.env.CODEFACTORY_SCHEDULER_ROLE_CONCURRENCY || "{}"),
  launcherTemplate: process.env.CODEFACTORY_OPENCODE_WORKER_COMMAND || "",
  postgresUrl: process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL || "postgresql://codefactory@127.0.0.1:55432/codefactory",
  once: process.argv.includes("--once")
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")) } catch { return fallback }
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value, null, 2), "utf8")
}

function buildPrompt(task, retryContext) {
  return [
    `CodeFactory scheduler worker bootstrap.`,
    `task_id: ${task.task_id}`,
    `role: ${task.role}`,
    `selected_folder: ${task.selected_folder || "."}`,
    `runtime_reference: project/.agent-runtime/current/scheduler/tasks.json`,
    `session_reference: project/.agent-runtime/current/sessions/${task.task_id}/${task.role}.json`,
    `Required first action: call cf_runtime_claim_task for this task and role before analysis or edits.`,
    `Then write heartbeat/progress with cf_runtime_heartbeat_task and finish with result, handoff, blocker, or failure artifact.`,
    retryContext ? `retry_context: ${JSON.stringify(retryContext)}` : `retry_context: none`
  ].join("\n")
}

function splitTemplate(template, task, promptPath) {
  if (!template) return null
  return template.split(/\s+/).filter(Boolean).map((part) => part
    .replaceAll("{task_id}", task.task_id)
    .replaceAll("{role}", task.role)
    .replaceAll("{selected_folder}", task.selected_folder || ".")
    .replaceAll("{prompt_file}", promptPath.replaceAll("\\", "/")))
}

async function spawnWorker(task, store) {
  const workerId = `worker-${Date.now()}-${task.role}`
  const promptPath = path.join(promptDir, `${task.task_id}-${task.role}.md`)
  await fs.mkdir(promptDir, { recursive: true })
  await fs.writeFile(promptPath, buildPrompt(task, task.metadata?.retry_context), "utf8")
  const promptRelative = path.relative(root, promptPath).replaceAll("\\", "/")
  const supervisorScript = process.env.CODEFACTORY_WORKER_SUPERVISOR || path.join(__dirname, "worker_supervisor.js")
  const supervisorArgv = [process.execPath, supervisorScript, "--task_id", task.task_id, "--role", task.role, "--worker_id", workerId, "--selected_folder", task.selected_folder || ".", "--prompt_file", promptRelative]
  const argv = splitTemplate(config.launcherTemplate, task, path.relative(root, promptPath))
  const worker = { worker_id: workerId, run_id: task.run_id, task_id: task.task_id, role: task.role, selected_folder: task.selected_folder || ".", command: supervisorArgv, child_command: argv || [], status: "supervisor_spawned", started_at: new Date().toISOString(), prompt_path: promptRelative, heartbeat_owner: "worker_supervisor" }
  if (config.launcherTemplate) {
    const proc = spawn(supervisorArgv[0], supervisorArgv.slice(1), { cwd: root, stdio: "ignore", detached: true, env: process.env })
    worker.pid = proc.pid
    proc.unref()
  } else {
    worker.status = "launcher_unconfigured"
  }
  store.workers = store.workers || {}
  store.workers[workerId] = worker
  return worker
}

function roleCount(store, role) {
  return Object.values(store.workers || {}).filter((w) => w.role === role && ["spawned", "running"].includes(w.status)).length
}

async function poll() {
  const store = await readJson(storePath, { tasks: {}, workers: {}, events: [] })
  const active = Object.values(store.workers || {}).filter((w) => ["spawned", "running"].includes(w.status)).length
  let available = Math.max(0, config.globalConcurrency - active)
  const spawned = []
  for (const task of Object.values(store.tasks || {})) {
    if (available <= 0) break
    if (!["ready", "retrying"].includes(task.status)) continue
    const roleLimit = Number(config.roleConcurrency[task.role] || 1)
    if (roleCount(store, task.role) >= roleLimit) continue
    spawned.push(await spawnWorker(task, store))
    available -= 1
  }
  store.scheduler_state = { scheduler_id: "local-scheduler", status: "running", last_poll_at: new Date().toISOString(), global_concurrency: config.globalConcurrency, role_concurrency: config.roleConcurrency, launcher_configured: Boolean(config.launcherTemplate) }
  await writeJson(storePath, store)
  await writeJson(statePath, { ...store.scheduler_state, spawned })
  await fs.mkdir(path.dirname(pidFile), { recursive: true })
  await fs.writeFile(pidFile, String(process.pid), "utf8")
  return spawned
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
