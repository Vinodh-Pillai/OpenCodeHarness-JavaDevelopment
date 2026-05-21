#!/usr/bin/env node
const fs = require("node:fs/promises")
const path = require("node:path")
const { spawn } = require("node:child_process")
const { Client } = require("pg")

const root = path.resolve(process.env.CODEFACTORY_SELECTED_FOLDER || process.cwd())
const runtime = path.join(root, ".agent-runtime/current")
const promptDir = path.join(runtime, "scheduler/prompts")
const statePath = path.join(runtime, "scheduler/router-state.json")
const config = {
  once: process.argv.includes("--once"),
  pollMs: Number(process.env.CODEFACTORY_ROUTER_POLL_MS || 2000),
  launcherTemplate: process.env.CODEFACTORY_OPENCODE_WORKER_COMMAND || "opencode run --agent {role} --dir {selected_folder} --format json -f {prompt_file} run-scheduler-worker",
  postgresUrl: process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL || "postgresql://codefactory@127.0.0.1:55432/codefactory",
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value, null, 2), "utf8")
}

function argvFromTemplate(template, task, promptPath) {
  return template.split(/\s+/).filter(Boolean).map((part) => part
    .replaceAll("{task_id}", task.task_id)
    .replaceAll("{role}", task.role)
    .replaceAll("{selected_folder}", task.selected_folder || ".")
    .replaceAll("{prompt_file}", promptPath.replaceAll("\\", "/")))
}

function workerPrompt(task, handoff) {
  return [
    "CodeFactory routed worker bootstrap.",
    `task_id: ${task.task_id}`,
    `role: ${task.role}`,
    `selected_folder: ${task.selected_folder || "."}`,
    "First action: claim this task with cf_runtime_claim_task before analysis or edits.",
    "Use the Postgres handoff payload below as source of truth; do not ask the previous agent to restate context.",
    `handoff: ${JSON.stringify(handoff || {})}`,
  ].join("\n")
}

async function spawnReadyTask(client, task) {
  const existing = await client.query("select worker_id from worker_processes where task_id=$1 and status in ('router_spawned','supervisor_spawned','running') limit 1", [task.task_id])
  if (existing.rows[0]) return null
  const handoff = await client.query("select * from handoffs where task_id=$1 order by created_at desc limit 1", [task.task_id])
  const promptPath = path.join(promptDir, `${task.task_id}-${task.role}-router.md`)
  await writeJson(promptPath, workerPrompt(task, handoff.rows[0]?.payload || {}))
  const promptRelative = path.relative(root, promptPath).replaceAll("\\", "/")
  const argv = argvFromTemplate(config.launcherTemplate, task, promptRelative)
  const workerId = `router-${Date.now()}-${task.role}`
  await client.query("insert into worker_processes(worker_id, run_id, task_id, role, selected_folder, command, status, metadata) values ($1,$2,$3,$4,$5,$6::jsonb,'router_spawned',$7::jsonb)", [workerId, task.run_id, task.task_id, task.role, task.selected_folder || ".", JSON.stringify(argv), JSON.stringify({ prompt_path: promptRelative, source_of_truth: "postgres" })])
  const proc = spawn(argv[0], argv.slice(1), { cwd: root, stdio: "ignore", detached: true, env: process.env })
  await client.query("update worker_processes set pid=$2, heartbeat_at=now() where worker_id=$1", [workerId, proc.pid])
  proc.unref()
  return { worker_id: workerId, run_id: task.run_id, task_id: task.task_id, role: task.role, status: "router_spawned", pid: proc.pid, prompt_path: promptRelative }
}

async function poll() {
  const client = new Client({ connectionString: config.postgresUrl })
  await client.connect()
  try {
    const tasks = (await client.query("select * from tasks where status in ('ready','retrying') order by created_at limit 100")).rows
    const spawned = []
    for (const task of tasks) {
      const worker = await spawnReadyTask(client, task)
      if (worker) spawned.push(worker)
    }
    const state = { status: "running", last_poll_at: new Date().toISOString(), spawned_workers: spawned.length, launcher_template: config.launcherTemplate, source_of_truth: "postgres" }
    await writeJson(statePath, { ...state, spawned })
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
