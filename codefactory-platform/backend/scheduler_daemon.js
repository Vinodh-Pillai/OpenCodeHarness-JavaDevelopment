#!/usr/bin/env node
const fs = require("node:fs/promises")
const path = require("node:path")
const { spawn } = require("node:child_process")
const { Client } = require("pg")
const { root, runtimeRoot, runtimeRelative, killProcessTree } = require("./runtime_paths")

const runtime = runtimeRoot()
const promptDir = path.join(runtime, "scheduler/prompts")
const workerOutboxDir = path.join(runtime, "worker-outbox")
const projectRegistryPath = path.join(runtime, "project-registry.json")
const config = {
  pollMs: Number(process.env.CODEFACTORY_SCHEDULER_POLL_MS || 5000),
  globalConcurrency: Number(process.env.CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY || 4),
  roleConcurrency: JSON.parse(process.env.CODEFACTORY_SCHEDULER_ROLE_CONCURRENCY || "{}"),
  launcherTemplate: process.env.CODEFACTORY_OPENCODE_WORKER_COMMAND || "opencode run --agent build --dir {resolved_selected_folder} --format json Read {prompt_file} and delegate to CodeFactory role {role} using the durable scheduler contract for Vision-loop handoffs; native OpenCode sub-agent delegation remains for prompt-scoped plan/build parallelism; follow the prompt exactly.",
  postgresUrl: process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL || "postgresql://codefactory@192.168.4.102:30432/codefactory",
  once: process.argv.includes("--once")
}

const schedulerId = "agent-orchestrator"
const staleSchedulerSeconds = Number(process.env.CODEFACTORY_SCHEDULER_STALE_SECONDS || 300)

async function buildPrompt(task) {
  const retryContext = task.metadata?.retry_context || null
  const taskRuntime = runtimeRoot(task.selected_folder)
  const outboxPath = path.posix.join(".agent-runtime/current/worker-outbox", `${task.task_id}.json`)
  return [
    "CodeFactory scheduler worker bootstrap.",
    `task_id: ${task.task_id}`,
    `role: ${task.role}`,
    "worker_runner_agent: build",
    `delegate_role: ${task.role}`,
    `selected_folder: ${task.selected_folder}`,
    `resolved_selected_folder: ${await resolveSelectedFolder(task.selected_folder)}`,
    `run_id: ${task.run_id}`,
    `visioner_task_id: ${task.visioner_task_id || ""}`,
    `iteration: ${task.iteration || 1}`,
    "runtime_reference: postgres tasks/handoffs tables",
    "artifact_mirror_root: .agent-runtime/current",
    "Artifact paths are relative to the selected application folder.",
    "Write .agent-runtime artifacts under resolved_selected_folder only; do not write runtime artifacts in the harness repo.",
    `session_reference: .agent-runtime/current/sessions/${task.task_id}/${task.role}.json`,
    "The worker_supervisor has already claimed this DB task before launching you.",
    "Supervisor owns heartbeat, lease extension, and output-based progress detection. Do not call heartbeat tools.",
    "Do not call cf_runtime_enqueue_task from this worker. Core delegation is handled by worker_supervisor after it reads your worker-outbox artifact.",
    `worker_outbox_path: ${outboxPath}`,
    "Write exactly one worker-outbox JSON artifact before exit. Use type=handoff to continue to the next role, type=result for terminal evidence, or type=blocker for a safe stop.",
    "For type=handoff include next_role, workflow_stage, next_workflow_stage, summary, required_action, acceptance_criteria, read_scope, edit_scope, execute_scope, and artifacts.",
    "For primary-planner product work, the next valid role is principal-product-owner; do not mark done while product work remains.",
    "Finish only after the worker-outbox artifact exists. The supervisor will mutate PostgreSQL and enqueue the next task deterministically.",
    retryContext ? `retry_context: ${JSON.stringify(retryContext)}` : "retry_context: none",
  ].join("\n")
}

async function resolveSelectedFolder(selectedFolder) {
  if (!selectedFolder) throw new Error("selected_folder is required")
  const value = selectedFolder
  if (path.isAbsolute(value)) {
    const stat = await fs.stat(value).catch(() => null)
    if (!stat?.isDirectory()) throw new Error(`selected_folder does not exist or is not a directory: ${value}`)
    return value
  }
  try {
    const registry = JSON.parse(await fs.readFile(projectRegistryPath, "utf8"))
    const resolved = registry.projects?.[value]?.path || registry[value]
    if (resolved) {
      const absolute = path.resolve(resolved)
      const stat = await fs.stat(absolute).catch(() => null)
      if (!stat?.isDirectory()) throw new Error(`registered selected_folder does not exist or is not a directory: ${absolute}`)
      return absolute
    }
  } catch {}
  throw new Error(`selected_folder must be absolute or registered alias: ${value}`)
}

async function spawnWorker(client, task) {
  const workerId = `worker-${Date.now()}-${task.role}`
  const workerCwd = await resolveSelectedFolder(task.selected_folder)
  const taskRuntime = runtimeRoot(workerCwd)
  const taskPromptDir = path.join(taskRuntime, "scheduler/prompts")
  const taskOutboxDir = path.join(taskRuntime, "worker-outbox")
  const promptPath = path.join(taskPromptDir, `${task.task_id}-${task.role}.md`)
  await fs.mkdir(taskPromptDir, { recursive: true })
  await fs.mkdir(taskOutboxDir, { recursive: true })
  for (const file of await fs.readdir(taskPromptDir).catch(() => [])) {
    if (file.endsWith(`-${task.role}.md`) && file !== path.basename(promptPath)) await fs.rm(path.join(taskPromptDir, file), { force: true })
  }
  await fs.rm(path.join(taskOutboxDir, `${task.task_id}.json`), { force: true })
  await fs.writeFile(promptPath, await buildPrompt(task), "utf8")
  const promptRelative = runtimeRelative(promptPath, workerCwd)
  const supervisorScript = process.env.CODEFACTORY_WORKER_SUPERVISOR || path.join(__dirname, "worker_supervisor.js")
  const supervisorArgv = [process.execPath, supervisorScript, "--task_id", task.task_id, "--role", task.role, "--worker_id", workerId, "--selected_folder", task.selected_folder, "--prompt_file", promptPath, "--worker_cwd", workerCwd]
  await client.query("insert into worker_processes(worker_id, run_id, task_id, role, selected_folder, command, status, metadata) values ($1,$2,$3,$4,$5,$6::jsonb,'supervisor_spawned',$7::jsonb) on conflict (worker_id) do update set status='supervisor_spawned', metadata=excluded.metadata", [workerId, task.run_id, task.task_id, task.role, task.selected_folder, JSON.stringify(supervisorArgv), JSON.stringify({ heartbeat_owner: "worker_supervisor", supervisor_pid: null, prompt_path: promptRelative, prompt_file: promptPath, resolved_selected_folder: workerCwd, runtime_root: taskRuntime, visioner_task_id: task.visioner_task_id || null, iteration: task.iteration || 1 })])
  const supervisorEnv = { ...process.env, CODEFACTORY_SELECTED_FOLDER: workerCwd }
  const proc = spawn(supervisorArgv[0], supervisorArgv.slice(1), { cwd: root, stdio: "ignore", detached: true, env: supervisorEnv })
  await client.query("update worker_processes set pid=$2, heartbeat_at=now() where worker_id=$1", [workerId, proc.pid])
  proc.unref()
  return { worker_id: workerId, run_id: task.run_id, task_id: task.task_id, role: task.role, status: "supervisor_spawned", pid: proc.pid, prompt_path: promptRelative }
}

async function reapStale(client) {
  const result = await client.query("select * from tasks where status in ('claimed','running') and lease_expires_at is not null and lease_expires_at < now()")
  for (const task of result.rows) {
    const failure = { failure_class: "stuck_subagent", summary: "lease expired without recent heartbeat", recommended_strategy: "restart with prior attempt context" }
    const workerRows = (await client.query("select pid, metadata from worker_processes where task_id=$1 and status in ('supervisor_spawned','running')", [task.task_id])).rows
    for (const worker of workerRows) {
      const metadata = worker.metadata || {}
      killProcessTree(metadata.child_pid || worker.pid)
      if (metadata.supervisor_pid) killProcessTree(metadata.supervisor_pid)
    }
    await client.query("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, recommended_strategy, artifacts) values ($1,$2,$3,$4,'stuck_subagent',$5,$6,$7,'[]'::jsonb) on conflict do nothing", [`failure-${task.task_id}-${Date.now()}`, task.run_id, task.task_id, task.attempt, failure.summary, task.heartbeat_at, failure.recommended_strategy])
    await client.query("update worker_processes set status='stale', stopped_at=coalesce(stopped_at, now()) where task_id=$1 and status in ('supervisor_spawned','running')", [task.task_id])
    if (Number(task.attempt || 0) < Number(task.max_retries || 2)) {
      await client.query("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', $2::jsonb), updated_at=now() where task_id=$1", [task.task_id, JSON.stringify(failure)])
    } else {
      await client.query("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', $2::jsonb), updated_at=now() where task_id=$1", [task.task_id, JSON.stringify(failure)])
    }
  }
  return result.rows.map((task) => task.task_id)
}

async function poll() {
  const client = new Client({ connectionString: config.postgresUrl })
  await client.connect()
  try {
    await client.query("update scheduler_state set status='stale', updated_at=now() where scheduler_id <> $1 and status='running' and heartbeat_at < now() - ($2::text || ' seconds')::interval", [schedulerId, String(staleSchedulerSeconds)])
    const activeResult = await client.query("select role, count(*)::int as count from worker_processes where status in ('supervisor_spawned','running') group by role")
    const reaped = await reapStale(client)
    const roleActive = Object.fromEntries(activeResult.rows.map((row) => [row.role, row.count]))
    const totalActive = activeResult.rows.reduce((sum, row) => sum + row.count, 0)
    let available = Math.max(0, config.globalConcurrency - totalActive)
    const tasks = (await client.query("select * from tasks where status in ('ready','retrying') and spawn_required = true order by created_at limit 100")).rows
    const spawned = []
    for (const task of tasks) {
      if (available <= 0) break
      const roleLimit = Number(config.roleConcurrency[task.role] || 1)
      if ((roleActive[task.role] || 0) >= roleLimit) continue
      spawned.push(await spawnWorker(client, task))
      await client.query("update tasks set spawned_at=coalesce(spawned_at, now()), updated_at=now() where task_id=$1", [task.task_id])
      roleActive[task.role] = (roleActive[task.role] || 0) + 1
      available -= 1
    }
    const state = { scheduler_id: schedulerId, status: "running", last_poll_at: new Date().toISOString(), global_concurrency: config.globalConcurrency, role_concurrency: config.roleConcurrency, launcher_configured: Boolean(config.launcherTemplate), source_of_truth: "postgres" }
    await client.query("insert into scheduler_state(scheduler_id, status, last_poll_at, heartbeat_at, global_concurrency, role_concurrency, metadata, updated_at) values ($1,'running',now(),now(),$2,$3::jsonb,$4::jsonb,now()) on conflict (scheduler_id) do update set status='running', last_poll_at=now(), heartbeat_at=now(), global_concurrency=excluded.global_concurrency, role_concurrency=excluded.role_concurrency, metadata=excluded.metadata, updated_at=now()", [state.scheduler_id, config.globalConcurrency, JSON.stringify(config.roleConcurrency), JSON.stringify({ source_of_truth: "postgres", spawned, reaped })])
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
