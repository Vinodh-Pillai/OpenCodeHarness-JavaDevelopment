#!/usr/bin/env node
const fs = require("node:fs/promises")
const path = require("node:path")
const crypto = require("node:crypto")
const { spawn } = require("node:child_process")
const { Client } = require("pg")
const { root, runtimeHome, serviceRuntimeRoot, runRuntimeRoot, runtimeRelative, killProcessTree } = require("./runtime_paths")
const { createPubSubListener, redisEnabled, redisUrl, redisStatus } = require("./redis_accelerator")

const runtime = serviceRuntimeRoot()
const promptDir = path.join(runtime, "scheduler/prompts")
const workerOutboxDir = path.join(runtime, "worker-outbox")
const projectRegistryPath = path.join(runtime, "project-registry.json")
const inboxRoot = path.join(runtimeHome(), "inbox")
const config = {
  pollMs: Number(process.env.CODEFACTORY_SCHEDULER_POLL_MS || 1000),
  globalConcurrency: Number(process.env.CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY || 100),
  roleConcurrency: {
    "primary-planner": 100,
    "principal-product-owner": 100,
    "principal-planner": 100,
    "principal-engineer": 100,
    "pir-initiator": 100,
    "product-owner": 100,
    "staff-engineer": 100,
    developer: 100,
    "code-reviewer": 100,
    tester: 100,
    "ui-tester": 100,
    "security-reviewer": 100,
    "database-reviewer": 100,
    "integration-agent": 100,
    "release-agent": 100,
    "runtime-maintainer": 100,
    ...(JSON.parse(process.env.CODEFACTORY_SCHEDULER_ROLE_CONCURRENCY || "{}")),
  },
  maxSpawnPerPoll: Number(process.env.CODEFACTORY_SCHEDULER_MAX_SPAWN_PER_POLL || process.env.CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY || 100),
  launcherTemplate: process.env.CODEFACTORY_OPENCODE_WORKER_COMMAND || "opencode run --agent build --dir {resolved_selected_folder} --format json Read {prompt_file} and delegate to CodeFactory role {role} using the durable scheduler contract for Vision-loop handoffs; native OpenCode sub-agent delegation remains for prompt-scoped plan/build parallelism; follow the prompt exactly.",
  postgresUrl: process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL || "postgresql://codefactory@192.168.4.102:30432/codefactory",
  wakeupChannel: process.env.CODEFACTORY_SCHEDULER_WAKEUP_CHANNEL || "codefactory_scheduler_wakeup",
  notifyEnabled: process.env.CODEFACTORY_SCHEDULER_NOTIFY !== "0",
  redisEnabled: redisEnabled(),
  inboxImportLimit: Number(process.env.CODEFACTORY_INBOX_IMPORT_LIMIT || 100),
  inboxProcessingTtlMs: Number(process.env.CODEFACTORY_INBOX_PROCESSING_TTL_MS || 5 * 60 * 1000),
  once: process.argv.includes("--once")
}
const contextWindowTokens = process.env.OPENCODE_CONTEXT_WINDOW || process.env.CODEFACTORY_CONTEXT_WINDOW_TOKENS || process.env.MODEL_CONTEXT_WINDOW_TOKENS || null

const schedulerId = "agent-orchestrator"
const staleSchedulerSeconds = Number(process.env.CODEFACTORY_SCHEDULER_STALE_SECONDS || 300)
const DEFAULT_MAX_RETRIES = Number(process.env.CODEFACTORY_SCHEDULER_DEFAULT_MAX_RETRIES || 10)
const MAX_ARTIFACT_STEM = 80

const NEXT_ROLE_BY_ROLE = {
  "primary-planner": "principal-product-owner",
  "principal-product-owner": "principal-planner",
  "principal-planner": "principal-engineer",
  "principal-engineer": "pir-initiator or staff-engineer, depending on the approved technical stage",
  "pir-initiator": "product-owner",
  "product-owner": "staff-engineer, principal-product-owner, principal-engineer, or visioner only when allowed by the route contract",
  "staff-engineer": "developer, code-reviewer, product-owner, or principal-engineer only when allowed by the route contract",
  developer: "staff-engineer, code-reviewer, tester, or ui-tester only when allowed by the route contract",
  "code-reviewer": "developer or staff-engineer",
  tester: "developer, ui-tester, product-owner, or test-lead",
  "ui-tester": "developer, product-owner, or test-lead",
}

const ROUTE_HINT_BY_ROLE_AND_STAGE = {
  "staff-engineer": {
    team_lld: "principal-engineer with workflow_stage=team_lld and next_workflow_stage=principal_technical_review; do not hand directly to developer from team_lld",
    principal_technical_review: "developer with workflow_stage=principal_technical_review and next_workflow_stage=developer_ready_story, or product-owner if story context must be revised",
    staff_implementation_review: "code-reviewer with workflow_stage=staff_implementation_review and next_workflow_stage=code_review when implementation review passes; otherwise developer with next_workflow_stage=implementation",
  },
  "principal-engineer": {
    principal_technical_review: "staff-engineer with workflow_stage=principal_technical_review and next_workflow_stage=team_lld for requested LLD changes, or continue according to the exact route contract when approved",
  },
  developer: {
    developer_ready_story: "staff-engineer with workflow_stage=implementation and next_workflow_stage=staff_implementation_review after implementation evidence is written; do not hand directly to code-reviewer from initial implementation",
    implementation: "staff-engineer with workflow_stage=implementation and next_workflow_stage=staff_implementation_review after implementation evidence is written; use tester/ui-tester only for valid defect loops after review/test stages",
    code_review: "tester with workflow_stage=code_review and next_workflow_stage=functional_test when code review is accepted and no source edits are made; staff-engineer with workflow_stage=implementation and next_workflow_stage=staff_implementation_review only after code-review fixes are completed; do not hand off to developer itself",
  },
  "code-reviewer": {
    code_review: "developer with workflow_stage=code_review and next_workflow_stage=implementation; do not return to staff_implementation_review because that is the prior stage",
  },
  tester: {
    functional_test: "ui-tester with workflow_stage=functional_test and next_workflow_stage=ui_ux_test when functional validation passes; product-owner closure happens after ui_ux_test",
  },
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function displaySelectedFolder(value) {
  const text = String(value || "").trim()
  if (!text || text === ".") return "."
  if (path.isAbsolute(text)) return "."
  return text.replaceAll("\\", "/")
}

function safeArtifactStem(value, maxLength = MAX_ARTIFACT_STEM) {
  const text = String(value || "artifact").replace(/[^A-Za-z0-9_.-]/g, "-")
  if (text.length <= maxLength) return text
  const hash = crypto.createHash("sha256").update(text).digest("hex").slice(0, 12)
  return `${text.slice(0, Math.max(12, maxLength - hash.length - 1))}-${hash}`
}

function runRelative(file, runId) {
  return path.relative(runRuntimeRoot(runId), file).replaceAll("\\", "/")
}

function runtimeForRun(runId) {
  return runRuntimeRoot(runId)
}

function workerOutboxPath(taskId) {
  return path.posix.join("worker-outbox", `${safeArtifactStem(taskId)}.json`)
}

function nextRoleHint(task) {
  const currentStage = task.workflow_stage || ""
  const nextStage = task.next_workflow_stage || currentStage
  return ROUTE_HINT_BY_ROLE_AND_STAGE[task.role]?.[currentStage] || ROUTE_HINT_BY_ROLE_AND_STAGE[task.role]?.[nextStage] || NEXT_ROLE_BY_ROLE[task.role] || "the next role allowed by chain-of-command.json"
}

function safeListenChannel(value) {
  const channel = String(value || "codefactory_scheduler_wakeup")
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(channel)) throw new Error(`invalid scheduler wakeup channel: ${channel}`)
  return channel
}

async function createWakeupListener() {
  const redis = createRedisWakeupListener()
  if (!config.notifyEnabled) return redis
  const channel = safeListenChannel(config.wakeupChannel)
  const client = new Client({ connectionString: config.postgresUrl })
  let pending = false
  let resolver = null
  client.on("notification", () => {
    if (resolver) {
      const resolve = resolver
      resolver = null
      resolve("notify")
      return
    }
    pending = true
  })
  client.on("error", (error) => console.error(`scheduler wakeup listener error: ${error.message}`))
  await client.connect()
  await client.query(`listen ${channel}`)
  return {
    async wait(timeoutMs) {
      if (pending) {
        pending = false
        return "notify"
      }
      if (redis?.pending()) return "redis"
      return await new Promise((resolve) => {
        const timer = setTimeout(() => {
          resolver = null
          resolve("poll_timeout")
        }, timeoutMs)
        resolver = (reason) => {
          clearTimeout(timer)
          resolve(reason)
        }
        redis?.setResolver((reason) => {
          clearTimeout(timer)
          resolver = null
          resolve(reason)
        })
      })
    },
    async close() {
      redis?.close()
      await client.end().catch(() => {})
    },
  }
}

function createRedisWakeupListener() {
  if (!config.redisEnabled) return null
  let pending = false
  let resolver = null
  const listener = createPubSubListener((reason) => {
    if (String(reason).startsWith("redis_error:")) {
      console.error(`scheduler Redis wakeup disabled: ${String(reason).slice("redis_error:".length)}`)
      return
    }
    if (resolver) {
      const resolve = resolver
      resolver = null
      resolve("redis")
      return
    }
    pending = true
  })
  if (listener) console.error(`scheduler Redis wakeup enabled: ${redisUrl()} channel=${listener.channel}`)
  return {
    pending() {
      if (!pending) return false
      pending = false
      return true
    },
    setResolver(value) { resolver = value },
    close() { listener?.close() },
  }
}

async function buildPrompt(task, resolvedSelectedFolder) {
  const retryContext = task.metadata?.retry_context || null
  const retryModelOverride = retryModelOverrideFor(task)
  const safeTaskId = safeArtifactStem(task.task_id)
  const outboxPath = workerOutboxPath(task.task_id)
  const startupReceiptPath = path.posix.join("sessions", safeTaskId, `${task.role}.startup.json`)
  const taskCategory = task.metadata?.task_category || inferTaskCategory(task.role)
  const routeHint = nextRoleHint(task)
  const selectedFolderDisplay = displaySelectedFolder(task.selected_folder)
  const taskPacket = {
    required_action: task.required_action || "",
    acceptance_criteria: task.acceptance_criteria || [],
    read_scope: task.read_scope || [],
    edit_scope: task.edit_scope || [],
    execute_scope: task.execute_scope || [],
    retry_model_override: retryModelOverride,
    model_routing_policy: retryModelOverride ? "codefactory_retry_gpt_5_5" : "codefactory_first_attempt_role_local_model",
  }
  if (["route_only", "planning_route"].includes(taskCategory)) {
    return [
      "CodeFactory route-only worker bootstrap.",
      "context_mode: route_only_fast_path",
      `task_id: ${task.task_id}`,
      `role: ${task.role}`,
      `selected_folder: ${selectedFolderDisplay}`,
      `run_id: ${task.run_id}`,
      `worker_outbox_path: ${outboxPath}`,
      `next_role_hint: ${routeHint}`,
      `task_packet: ${JSON.stringify(taskPacket)}`,
      "Do not read application source, do not plan, do not call runtime/orchestration tools.",
      "Immediately write exactly one worker-outbox JSON with type=handoff, next_role, workflow_stage, next_workflow_stage, summary, required_action, acceptance_criteria, read_scope, edit_scope, execute_scope, artifacts, and spawn_required:true.",
      "Finish after worker_outbox_path exists. The supervisor will mutate PostgreSQL and launch the receiver.",
      retryContext ? `retry_context: ${JSON.stringify(retryContext)}` : "retry_context: none",
    ].join("\n")
  }
  return [
    "CodeFactory scheduler worker bootstrap.",
    "context_mode: slim",
    `context_role_manifest: .opencode/context/roles/${task.role}.json when available.`,
    "context_manifest_fallback: .opencode/context/manifest.json",
    `task_category: ${taskCategory}`,
    `task_id: ${task.task_id}`,
    `role: ${task.role}`,
    `retry_model_override: ${retryModelOverride || "<none>"}`,
    "worker_runner_agent: build",
    `delegate_role: ${task.role}`,
    `selected_folder: ${selectedFolderDisplay}`,
    `resolved_selected_folder: ${resolvedSelectedFolder}`,
    `run_id: ${task.run_id}`,
    `visioner_task_id: ${task.visioner_task_id || ""}`,
    `iteration: ${task.iteration || 1}`,
    `context_window_tokens: ${contextWindowTokens || "unknown"}`,
    "runtime_reference: postgres tasks/handoffs tables",
    `artifact_mirror_root: ${runtimeForRun(task.run_id).replaceAll("\\", "/")}`,
    "Runtime artifact paths are relative to the run runtime root. Source paths remain relative to the selected application folder.",
    "Treat selected_folder as project-relative context only. Use resolved_selected_folder only as process cwd/display context; do not put absolute paths in worker-outbox JSON, handoff payloads, artifacts, read_scope, edit_scope, or execute_scope.",
    "Write runtime artifacts under the run runtime root only; do not write runtime artifacts in the harness repo or selected application folder.",
    `session_reference: sessions/${safeTaskId}/${task.role}.json`,
    `startup_receipt_path: ${startupReceiptPath}`,
    "The worker_supervisor has already claimed this DB task before launching you.",
    "Supervisor owns heartbeat, lease extension, and output-based progress detection. Do not call heartbeat tools.",
    "Do not call cf_runtime_enqueue_task from this worker. Core delegation is handled by worker_supervisor after it reads your worker-outbox artifact.",
    "Read only task-relevant rules, artifacts, and source files. Do not load unrelated agents, skills, or broad history unless the task packet requires it.",
    `worker_outbox_path: ${outboxPath}`,
    `next_role_hint: ${routeHint}`,
    `task_packet: ${JSON.stringify(taskPacket)}`,
    "Mandatory first action after reading this prompt: write startup_receipt_path JSON before any directory reads, source reads, analysis, planning, or tool calls. Include task_id, role, selected_folder, status='started', worker_outbox_path, next_role_hint, and stop_condition.",
    "Do not call orchestration, runtime enqueue, heartbeat, or runtime completion tools from this worker; the supervisor performs those mutations after reading worker_outbox_path.",
    "Use task_packet as the bounded source of work. If task_packet is sufficient to route the next handoff, write worker_outbox_path before reading application source files. If it is not sufficient, write a blocker worker_outbox_path before exit instead of reasoning without an artifact.",
    `Write exactly one worker-outbox JSON artifact at ${outboxPath} before exit. Do not reuse, edit, rename, or infer from any other worker-outbox file.`,
    "The worker-outbox JSON must include type=handoff to continue to the next role, type=result only for true terminal product/mission closure evidence, or type=blocker for a safe stop. Review approvals, implementation receipts, and validation receipts are not terminal; write type=handoff with the next_role_hint so the Vision loop continues.",
    "For type=handoff include next_role, workflow_stage, next_workflow_stage, summary, required_action, acceptance_criteria, read_scope, edit_scope, execute_scope, artifacts, and spawn_required:true unless this is a parent-return handoff.",
    `For ${task.role} work, follow this exact route hint when applicable: ${routeHint}. Do not mark done while delegated work remains.`,
    "Finish only after worker_outbox_path exists and contains valid JSON. The supervisor will mutate PostgreSQL and enqueue the next task deterministically.",
    retryContext ? `retry_context: ${JSON.stringify(retryContext)}` : "retry_context: none",
  ].join("\n")
}

function retryModelOverrideFor(task) {
  const retryContext = task.metadata?.retry_context || null
  const explicit = task.metadata?.retry_model_override || retryContext?.model_override
  if (explicit) return String(explicit)
  if (Number(task.attempt || task.retry_count || 0) > 0) return "openai/gpt-5.5"
  const text = [task.task_id || "", task.required_action || "", JSON.stringify(task.metadata || {})].join("\n")
  if (text.includes("retry_model_override") || text.includes("model_override") || String(task.task_id || "").includes("-retry-") || retryContext) return "openai/gpt-5.5"
  return ""
}

function inferTaskCategory(role) {
  if (["visioner", "primary-planner", "principal-product-owner", "principal-planner", "pir-initiator", "product-owner"].includes(role)) return "planning"
  if (["principal-engineer", "staff-engineer"].includes(role)) return "architecture_review"
  if (role === "developer") return "implementation"
  if (["tester", "ui-tester", "test-lead", "e2e-runner"].includes(role)) return "functional_test"
  if (["code-reviewer", "security-reviewer", "database-reviewer", "integration-agent"].includes(role)) return "review"
  if (role === "release-agent") return "release_validation"
  return "runtime_maintenance"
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
  if (value === ".") throw new Error("selected_folder '.' is not valid in persisted scheduler tasks; enqueue the canonical selected project path")
  if (!path.isAbsolute(value) && !value.includes("..")) {
    const absolute = path.resolve(root, value)
    const stat = await fs.stat(absolute).catch(() => null)
    if (stat?.isDirectory()) return absolute
  }
  throw new Error(`selected_folder must be absolute or registered alias: ${value}`)
}

async function spawnWorker(client, task) {
  const safeTaskId = safeArtifactStem(task.task_id)
  const workerId = `worker-${safeTaskId}-${crypto.randomUUID()}`.replace(/[^A-Za-z0-9_.-]/g, "-")
  const claimId = `claim-${safeTaskId}-${crypto.randomUUID()}`.replace(/[^A-Za-z0-9_.-]/g, "-")
  const reserved = await client.query("update tasks set status='claimed', claim_id=$4, worker_id=$2, spawned_at=coalesce(spawned_at, now()), updated_at=now() where task_id=$1 and role=$3 and status in ('ready','retrying') and claim_id is null returning *", [task.task_id, workerId, task.role, claimId])
  if (!reserved.rows[0]) return null
  task = reserved.rows[0]
  const retryModelOverride = retryModelOverrideFor(task)
  const workerCwd = await resolveSelectedFolder(task.selected_folder)
  const taskRuntime = runtimeForRun(task.run_id)
  const taskPromptDir = path.join(taskRuntime, "scheduler/prompts")
  const taskOutboxDir = path.join(taskRuntime, "worker-outbox")
  const promptPath = path.join(taskPromptDir, `${safeTaskId}-${task.role}.md`)
  await fs.mkdir(taskPromptDir, { recursive: true })
  await fs.mkdir(taskOutboxDir, { recursive: true })
  for (const file of await fs.readdir(taskPromptDir).catch(() => [])) {
    if (file.endsWith(`-${task.role}.md`) && file !== path.basename(promptPath)) await fs.rm(path.join(taskPromptDir, file), { force: true })
  }
  await fs.rm(path.join(taskOutboxDir, `${safeTaskId}.json`), { force: true })
  await fs.writeFile(promptPath, await buildPrompt(task, workerCwd), "utf8")
  const promptRelative = runRelative(promptPath, task.run_id)
  const supervisorScript = process.env.CODEFACTORY_WORKER_SUPERVISOR || path.join(__dirname, "worker_supervisor.js")
  const supervisorArgv = [process.execPath, supervisorScript, "--task_id", task.task_id, "--role", task.role, "--worker_id", workerId, "--claim_id", claimId, "--selected_folder", task.selected_folder, "--prompt_file", promptPath, "--worker_cwd", workerCwd, "--run_id", task.run_id]
  if (retryModelOverride) supervisorArgv.push("--model", retryModelOverride)
    await client.query("insert into worker_processes(worker_id, run_id, task_id, role, selected_folder, command, status, metadata) values ($1,$2,$3,$4,$5,$6::jsonb,'supervisor_spawned',$7::jsonb) on conflict (worker_id) do update set status='supervisor_spawned', metadata=excluded.metadata", [workerId, task.run_id, task.task_id, task.role, task.selected_folder, JSON.stringify(supervisorArgv), JSON.stringify({ heartbeat_owner: "worker_supervisor", supervisor_pid: null, prompt_path: promptRelative, prompt_file: promptPath, resolved_selected_folder: workerCwd, runtime_root: taskRuntime, visioner_task_id: task.visioner_task_id || null, iteration: task.iteration || 1, context_window_tokens: contextWindowTokens })])
  const supervisorEnv = { ...process.env, CODEFACTORY_SELECTED_FOLDER: workerCwd, CODEFACTORY_RUN_ID: task.run_id }
  if (retryModelOverride) supervisorEnv.CODEFACTORY_WORKER_MODEL_OVERRIDE = retryModelOverride
  const proc = spawn(supervisorArgv[0], supervisorArgv.slice(1), { cwd: root, stdio: "ignore", detached: true, windowsHide: true, env: supervisorEnv })
  await client.query("update worker_processes set pid=$2, heartbeat_at=now() where worker_id=$1", [workerId, proc.pid])
  proc.unref()
  return { worker_id: workerId, run_id: task.run_id, task_id: task.task_id, role: task.role, status: "supervisor_spawned", pid: proc.pid, prompt_path: promptRelative }
}

async function reapStale(client) {
  await client.query("update task_locks set status='stale' where status='active' and coalesce(lease_expires_at, now() - interval '1 second') <= now()")
  await client.query("update task_locks l set status='stale' from tasks t where l.task_id=t.task_id and l.status='active' and t.status in ('ready','retrying')")
  await client.query("update edit_locks set status='stale' where status='active' and coalesce(lease_expires_at, now() - interval '1 second') <= now()")
  await client.query("update parent_return_locks set status='stale' where status='active' and coalesce(lease_expires_at, now() - interval '1 second') <= now()")
  const result = await client.query("select * from tasks where (status in ('claimed','running') and lease_expires_at is not null and lease_expires_at < now()) or (status='claimed' and lease_expires_at is null and updated_at < now() - interval '60 seconds')")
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
      await client.query("update task_locks set status='stale' where task_id=$1 and status='active'", [task.task_id])
      await client.query("update edit_locks set status='stale' where task_id=$1 and status='active'", [task.task_id])
      await client.query("update parent_return_locks set status='stale' where child_task_id=$1 and status='active'", [task.task_id])
    if (Number(task.attempt || 0) < Number(task.max_retries || DEFAULT_MAX_RETRIES)) {
      await client.query("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', $2::jsonb), updated_at=now() where task_id=$1", [task.task_id, JSON.stringify(failure)])
    } else {
      await client.query("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', $2::jsonb), updated_at=now() where task_id=$1", [task.task_id, JSON.stringify(failure)])
    }
  }
  return result.rows.map((task) => task.task_id)
}

async function ensureInboxDirs() {
  await Promise.all(["pending", "processing", "done", "failed"].map((name) => fs.mkdir(path.join(inboxRoot, name), { recursive: true })))
}

function safeRequestId(value) {
  const text = String(value || "").replace(/\.json$/i, "")
  if (!/^[A-Za-z0-9_.-]{1,160}$/.test(text)) return null
  return text
}

function shardForRequestId(requestId) {
  return crypto.createHash("sha256").update(requestId).digest("hex").slice(0, 2)
}

async function recoverStaleInboxProcessing() {
  const processingRoot = path.join(inboxRoot, "processing")
  const shards = await fs.readdir(processingRoot).catch(() => [])
  const now = Date.now()
  for (const shard of shards) {
    if (!/^[A-Fa-f0-9]{2}$/.test(shard)) continue
    const dir = path.join(processingRoot, shard)
    const files = await fs.readdir(dir).catch(() => [])
    for (const file of files) {
      if (!file.endsWith(".json")) continue
      const full = path.join(dir, file)
      const stat = await fs.stat(full).catch(() => null)
      if (!stat || now - stat.mtimeMs < config.inboxProcessingTtlMs) continue
      const requestId = safeRequestId(file.replace(/\.pid-[^.]+\.json$/i, ".json"))
      if (!requestId) continue
      const pendingDir = path.join(inboxRoot, "pending", shard)
      await fs.mkdir(pendingDir, { recursive: true })
      await fs.rename(full, path.join(pendingDir, `${requestId}.json`)).catch(() => {})
    }
  }
}

async function moveInboxFile(source, target) {
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.rename(source, target)
}

async function importInboxRequest(client, processingFile, requestId) {
  const raw = await fs.readFile(processingFile, "utf8")
  const body = JSON.parse(raw)
  const runId = safeRequestId(body.run_id || `run-${requestId}`) || `run-${requestId}`
  const taskId = safeRequestId(body.task_id || `${runId}-primary-planner`) || `${runId}-primary-planner`
  if (!body.selected_folder) throw new Error("selected_folder is required")
  if (!body.required_action && !body.objective) throw new Error("required_action or objective is required")
  const selectedFolder = await resolveSelectedFolder(body.selected_folder)
  const fromAgent = body.from_agent || "visioner"
  const toAgent = body.to_agent || body.role || "primary-planner"
  if (fromAgent !== "visioner" || toAgent !== "primary-planner") throw new Error("common inbox accepts only visioner -> primary-planner intake requests")
  const visionerTaskId = body.visioner_task_id || `${runId}-visioner`
  const requiredAction = body.required_action || `spawn_required:true. ${body.objective}`
  const metadata = { ...(body.metadata || {}), source_of_truth: "common_inbox", request_id: requestId, runtime_root: runtimeForRun(runId) }
  await client.query("begin")
  try {
    await client.query("insert into runs(run_id, selected_folder, root_task_id, iteration, visioner_task_id, status, metadata) values ($1,$2,$3,1,$4,'active',$5::jsonb) on conflict (run_id) do update set selected_folder=excluded.selected_folder, resumed_at=now(), metadata=runs.metadata || excluded.metadata", [runId, selectedFolder, visionerTaskId, visionerTaskId, JSON.stringify(metadata)])
    await client.query("insert into tasks(task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, required_action, acceptance_criteria, metadata) values ($1,$2,null,$1,1,'visioner',$3,'done','intake','delegated_to_primary_planner','Intake captured from common inbox and delegated to primary-planner','[]'::jsonb,$4::jsonb) on conflict (task_id) do update set status='done', updated_at=now()", [visionerTaskId, runId, selectedFolder, JSON.stringify({ source_of_truth: "common_inbox", intake_parent: true, request_id: requestId })])
    await client.query("insert into tasks(task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, read_scope, edit_scope, execute_scope, required_action, acceptance_criteria, max_retries, metadata, spawn_required) values ($1,$2,$3,$3,1,$4,$5,'ready','intake','delegated_to_primary_planner',$6::jsonb,$7::jsonb,$8::jsonb,$9,$10::jsonb,$11,$12::jsonb,true) on conflict (task_id) do update set status='ready', selected_folder=excluded.selected_folder, required_action=excluded.required_action, metadata=tasks.metadata || excluded.metadata, updated_at=now()", [taskId, runId, visionerTaskId, toAgent, selectedFolder, JSON.stringify(body.read_scope || ["."]), JSON.stringify(body.edit_scope || []), JSON.stringify(body.execute_scope || []), requiredAction, JSON.stringify(body.acceptance_criteria || []), Number(body.max_retries || DEFAULT_MAX_RETRIES), JSON.stringify(metadata)])
    await client.query("insert into handoffs(handoff_id, run_id, task_id, visioner_task_id, iteration, from_agent, to_agent, lifecycle_status, workflow_stage, next_workflow_stage, payload, spawn_required) values ($1,$2,$3,$4,1,$5,$6,'pending','intake','delegated_to_primary_planner',$7::jsonb,true) on conflict (handoff_id) do update set lifecycle_status='pending', payload=excluded.payload, spawn_required=true", [body.handoff_id || `handoff-${taskId}`, runId, taskId, visionerTaskId, fromAgent, toAgent, JSON.stringify({ ...body, run_id: runId, task_id: taskId, selected_folder: selectedFolder, from_agent: fromAgent, to_agent: toAgent, spawn_required: true })])
    await client.query("insert into task_events(event_id, run_id, task_id, event_type, payload) values ($1,$2,$3,'common_inbox_imported',$4::jsonb) on conflict do nothing", [`evt-inbox-${requestId}`, runId, taskId, JSON.stringify({ request_id: requestId })])
    await client.query("select pg_notify($1, $2)", [config.wakeupChannel, JSON.stringify({ event_type: "common_inbox_imported", task_id: taskId, role: toAgent, ts: Date.now() })])
    await client.query("commit")
  } catch (error) {
    await client.query("rollback").catch(() => {})
    throw error
  }
  return { run_id: runId, task_id: taskId }
}

async function importCommonInbox(client) {
  await ensureInboxDirs()
  await recoverStaleInboxProcessing()
  const pendingRoot = path.join(inboxRoot, "pending")
  const shards = (await fs.readdir(pendingRoot).catch(() => [])).filter((name) => /^[A-Fa-f0-9]{2}$/.test(name)).sort()
  const imported = []
  const failed = []
  for (const shard of shards) {
    if (imported.length + failed.length >= config.inboxImportLimit) break
    const dir = path.join(pendingRoot, shard)
    const files = (await fs.readdir(dir).catch(() => [])).filter((file) => file.endsWith(".json")).sort()
    for (const file of files) {
      if (imported.length + failed.length >= config.inboxImportLimit) break
      const requestId = safeRequestId(file)
      if (!requestId || shardForRequestId(requestId) !== shard.toLowerCase()) continue
      const pendingFile = path.join(dir, file)
      const processingFile = path.join(inboxRoot, "processing", shard, `${requestId}.pid-${process.pid}.json`)
      try {
        await moveInboxFile(pendingFile, processingFile)
      } catch {
        continue
      }
      let runId = "unknown"
      try {
        const result = await importInboxRequest(client, processingFile, requestId)
        runId = result.run_id || runId
        await moveInboxFile(processingFile, path.join(inboxRoot, "done", runId, `${requestId}.json`))
        imported.push({ request_id: requestId, ...result })
      } catch (error) {
        try {
          const body = JSON.parse(await fs.readFile(processingFile, "utf8"))
          runId = safeRequestId(body.run_id) || "unknown"
          await fs.writeFile(processingFile, JSON.stringify({ ...body, import_error: error.message, failed_at: new Date().toISOString() }, null, 2), "utf8")
        } catch {}
        await moveInboxFile(processingFile, path.join(inboxRoot, "failed", runId, `${requestId}.json`)).catch(() => {})
        failed.push({ request_id: requestId, run_id: runId, error: error.message })
      }
    }
  }
  return { imported, failed }
}

async function poll() {
  const client = new Client({ connectionString: config.postgresUrl })
  await client.connect()
  let schedulerLocked = false
  try {
    const lockResult = await client.query("select pg_try_advisory_lock(hashtext('codefactory:scheduler:agent-orchestrator')) as locked")
    schedulerLocked = Boolean(lockResult.rows[0]?.locked)
    if (!schedulerLocked) return []
    await client.query("update scheduler_state set status='stale', updated_at=now() where scheduler_id <> $1 and status='running' and heartbeat_at < now() - ($2::text || ' seconds')::interval", [schedulerId, String(staleSchedulerSeconds)])
    const inbox = await importCommonInbox(client)
    const reaped = await reapStale(client)
    const activeResult = await client.query("select role, count(*)::int as count from worker_processes where status in ('supervisor_spawned','running') and heartbeat_at > now() - interval '60 seconds' group by role")
    const roleActive = Object.fromEntries(activeResult.rows.map((row) => [row.role, row.count]))
    const totalActive = activeResult.rows.reduce((sum, row) => sum + row.count, 0)
    let available = Math.max(0, config.globalConcurrency - totalActive)
    const tasks = (await client.query("select t.* from tasks t where t.status in ('ready','retrying') and t.spawn_required = true and not exists (select 1 from task_locks l where l.task_id=t.task_id and l.status='active' and coalesce(l.lease_expires_at, now() + interval '1 second') > now()) order by t.created_at limit 100")).rows
    const spawned = []
    for (const task of tasks) {
      if (available <= 0) break
      if (spawned.length >= config.maxSpawnPerPoll) break
      const roleLimit = Number(config.roleConcurrency[task.role] || 1)
      if ((roleActive[task.role] || 0) >= roleLimit) continue
      const worker = await spawnWorker(client, task)
      if (!worker) continue
      spawned.push(worker)
      roleActive[task.role] = (roleActive[task.role] || 0) + 1
      available -= 1
    }
    const redisEvent = (await client.query("select payload from task_events where event_type='redis_acceleration_skipped' order by created_at desc limit 1")).rows[0]?.payload || null
    const redisAcceleration = { ...redisStatus(), authoritative: false }
    if (!redisAcceleration.last_error && redisEvent?.last_error) redisAcceleration.last_error = redisEvent.last_error
    if (!redisAcceleration.last_error && redisEvent?.error) redisAcceleration.last_error = redisEvent.error
    if (redisAcceleration.reachable === null && redisEvent?.reachable === false) redisAcceleration.reachable = false
    const state = { scheduler_id: schedulerId, status: "running", last_poll_at: new Date().toISOString(), global_concurrency: config.globalConcurrency, role_concurrency: config.roleConcurrency, launcher_configured: Boolean(config.launcherTemplate), source_of_truth: "postgres" }
    await client.query("insert into scheduler_state(scheduler_id, status, last_poll_at, heartbeat_at, global_concurrency, role_concurrency, metadata, updated_at) values ($1,'running',now(),now(),$2,$3::jsonb,$4::jsonb,now()) on conflict (scheduler_id) do update set status='running', last_poll_at=now(), heartbeat_at=now(), global_concurrency=excluded.global_concurrency, role_concurrency=excluded.role_concurrency, metadata=excluded.metadata, updated_at=now()", [state.scheduler_id, config.globalConcurrency, JSON.stringify(config.roleConcurrency), JSON.stringify({ source_of_truth: "postgres", runtime_home: runtimeHome(), common_inbox: inbox, redis_acceleration: redisAcceleration, spawned, reaped, max_spawn_per_poll: config.maxSpawnPerPoll, default_max_retries: DEFAULT_MAX_RETRIES, action_bias: "bounded_parallel" })])
    return spawned
  } finally {
    if (schedulerLocked) await client.query("select pg_advisory_unlock(hashtext('codefactory:scheduler:agent-orchestrator'))").catch(() => {})
    await client.end()
  }
}

(async () => {
  if (config.once) {
    await poll()
    return
  }
  const wakeup = await createWakeupListener().catch((error) => {
    console.error(`scheduler wakeup disabled: ${error.message}`)
    return null
  })
  do {
    await poll()
    if (wakeup) await wakeup.wait(config.pollMs)
    else await sleep(config.pollMs)
  } while (true)
})().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
