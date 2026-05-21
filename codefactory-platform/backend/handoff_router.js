#!/usr/bin/env node
const fs = require("node:fs/promises")
const path = require("node:path")
const { spawn } = require("node:child_process")

const root = path.resolve(process.env.CODEFACTORY_SELECTED_FOLDER || process.cwd())
const runtime = path.join(root, ".agent-runtime/current")
const storePath = path.join(runtime, "scheduler/tasks.json")
const promptDir = path.join(runtime, "scheduler/prompts")
const statePath = path.join(runtime, "scheduler/router-state.json")
const chainPath = process.env.CODEFACTORY_CHAIN_CONFIG || path.join(root, "global/.config/opencode/config/chain-of-command.json")
const config = {
  once: process.argv.includes("--once"),
  pollMs: Number(process.env.CODEFACTORY_ROUTER_POLL_MS || 2000),
  launcherTemplate: process.env.CODEFACTORY_OPENCODE_WORKER_COMMAND || "opencode run --agent {role} --dir {selected_folder} --format json -f {prompt_file} run-scheduler-worker",
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")) } catch { return fallback }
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

function nextRoleFromArtifact(artifact, chain) {
  if (artifact.to_agent || artifact.to_role || artifact.role) return artifact.to_agent || artifact.to_role || artifact.role
  const from = artifact.from_agent || artifact.from_role
  const stage = artifact.workflow_stage || artifact.from_workflow_stage
  const nextStage = artifact.next_workflow_stage || artifact.to_workflow_stage
  const route = (chain.route_contracts || []).find((item) => item.from_role === from && (!stage || item.from_workflow_stage === stage) && (!nextStage || item.to_workflow_stage === nextStage))
  if (route) return route.to_role
  const allowed = chain.allowed_handoffs?.[from] || []
  return allowed[0]
}

function workerPrompt(task, handoff) {
  return [
    "CodeFactory routed worker bootstrap.",
    `task_id: ${task.task_id}`,
    `role: ${task.role}`,
    `selected_folder: ${task.selected_folder || "."}`,
    "First action: claim this task with cf_runtime_claim_task before analysis or edits.",
    "Use the handoff artifact below as source of truth; do not ask the previous agent to restate context.",
    `handoff: ${JSON.stringify(handoff)}`,
  ].join("\n")
}

async function enqueueFromPendingHandoffs(store, chain) {
  const pendingRoot = path.join(runtime, "handoffs/pending")
  let created = 0
  let dirs = []
  try { dirs = await fs.readdir(pendingRoot, { withFileTypes: true }) } catch { return 0 }
  for (const dirent of dirs) {
    if (!dirent.isDirectory()) continue
    const dir = path.join(pendingRoot, dirent.name)
    for (const file of await fs.readdir(dir)) {
      if (!file.endsWith(".json")) continue
      const handoffPath = path.join(dir, file)
      const handoff = await readJson(handoffPath, null)
      if (!handoff || handoff.router_enqueued) continue
      const role = nextRoleFromArtifact(handoff, chain)
      if (!role) continue
      const taskId = handoff.receiver_task_id || `${handoff.task_id || dirent.name}-${role}`
      if (!store.tasks?.[taskId]) {
        store.tasks = store.tasks || {}
        store.tasks[taskId] = {
          task_id: taskId,
          run_id: handoff.run_id || "local-run",
          parent_task_id: handoff.task_id,
          role,
          selected_folder: handoff.selected_folder || ".",
          status: "ready",
          workflow_stage: handoff.workflow_stage,
          next_workflow_stage: handoff.next_workflow_stage,
          read_scope: handoff.read_scope || [],
          edit_scope: handoff.edit_scope || [],
          execute_scope: handoff.execute_scope || [],
          required_action: handoff.required_action || handoff.summary || "Process routed handoff artifact.",
          acceptance_criteria: handoff.acceptance_criteria || [],
          attempt: 0,
          max_retries: handoff.max_retries || 2,
          metadata: { handoff_path: path.relative(root, handoffPath).replaceAll("\\", "/"), handoff },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }
        created += 1
      }
      handoff.router_enqueued = true
      await writeJson(handoffPath, handoff)
    }
  }
  return created
}

async function spawnReadyTask(task, store) {
  const existing = Object.values(store.workers || {}).find((worker) => worker.task_id === task.task_id && ["router_spawned", "running", "supervisor_spawned"].includes(worker.status))
  if (existing) return null
  const promptPath = path.join(promptDir, `${task.task_id}-${task.role}-router.md`)
  await writeJson(promptPath, workerPrompt(task, task.metadata?.handoff || {}))
  const promptRelative = path.relative(root, promptPath).replaceAll("\\", "/")
  const argv = argvFromTemplate(config.launcherTemplate, task, promptRelative)
  const workerId = `router-${Date.now()}-${task.role}`
  const worker = { worker_id: workerId, run_id: task.run_id, task_id: task.task_id, role: task.role, selected_folder: task.selected_folder || ".", status: "router_spawned", command: argv, prompt_path: promptRelative, started_at: new Date().toISOString() }
  store.workers = store.workers || {}
  store.workers[workerId] = worker
  const proc = spawn(argv[0], argv.slice(1), { cwd: root, stdio: "ignore", detached: true, env: process.env })
  worker.pid = proc.pid
  proc.unref()
  return worker
}

async function poll() {
  const chain = await readJson(chainPath, {})
  const store = await readJson(storePath, { runs: {}, tasks: {}, handoffs: {}, attempts: {}, events: [], workers: {}, scheduler_state: {} })
  const created = await enqueueFromPendingHandoffs(store, chain)
  const spawned = []
  for (const task of Object.values(store.tasks || {})) {
    if (!["ready", "retrying"].includes(task.status)) continue
    const worker = await spawnReadyTask(task, store)
    if (worker) spawned.push(worker)
  }
  store.router_state = { status: "running", last_poll_at: new Date().toISOString(), created_tasks: created, spawned_workers: spawned.length, launcher_template: config.launcherTemplate }
  await writeJson(storePath, store)
  await writeJson(statePath, { ...store.router_state, spawned })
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
