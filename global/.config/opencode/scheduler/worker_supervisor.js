#!/usr/bin/env node
const fs = require("node:fs/promises")
const path = require("node:path")
const crypto = require("node:crypto")
const { spawn, execFile } = require("node:child_process")
const { Client } = require("pg")
const { root, runRuntimeRoot } = require("./runtime_paths")
const { publishRuntimeEvent } = require("./redis_accelerator")

const args = parseArgs(process.argv.slice(2))
const workerCwd = path.resolve(args.worker_cwd || process.env.CODEFACTORY_SELECTED_FOLDER || process.cwd())
let runId = args.run_id || process.env.CODEFACTORY_RUN_ID || "unknown"
process.env.CODEFACTORY_RUN_ID = runId
let runtime = runRuntimeRoot(runId)
const connectionString = process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL || "postgresql://codefactory@192.168.4.102:30432/codefactory"
const wakeupChannel = process.env.CODEFACTORY_SCHEDULER_WAKEUP_CHANNEL || "codefactory_scheduler_wakeup"
const notifyEnabled = process.env.CODEFACTORY_SCHEDULER_NOTIFY !== "0"
const heartbeatMs = Number(process.env.CODEFACTORY_WORKER_HEARTBEAT_MS || 30000)
const leaseSeconds = Number(process.env.CODEFACTORY_WORKER_LEASE_SECONDS || 300)
const spawnSettleMs = Number(process.env.CODEFACTORY_WORKER_SPAWN_SETTLE_MS || 5000)
const outboxPollMs = Number(process.env.CODEFACTORY_WORKER_OUTBOX_POLL_MS || 1000)
const missingOutboxSeconds = Number(process.env.CODEFACTORY_WORKER_MISSING_OUTBOX_SECONDS || 300)
const routeOnlyMissingOutboxSeconds = Number(process.env.CODEFACTORY_ROUTE_ONLY_MISSING_OUTBOX_SECONDS || 45)
const progressHeartbeatMs = Number(process.env.CODEFACTORY_WORKER_PROGRESS_HEARTBEAT_MS || 5000)
const rawLauncherTemplate = process.env.CODEFACTORY_OPENCODE_WORKER_COMMAND || "opencode run --agent build --dir {resolved_selected_folder} --format json Read {prompt_file} and delegate to CodeFactory role {role} using the durable scheduler contract for Vision-loop handoffs; native OpenCode sub-agent delegation remains for prompt-scoped plan/build parallelism; follow the prompt exactly."
const launcherTemplate = sanitizeLauncherTemplate(rawLauncherTemplate)
let logDir = path.join(runtime, "scheduler/logs")
let workerOutboxDir = path.join(runtime, "worker-outbox")
const contextWindowTokens = process.env.OPENCODE_CONTEXT_WINDOW || process.env.CODEFACTORY_CONTEXT_WINDOW_TOKENS || process.env.MODEL_CONTEXT_WINDOW_TOKENS || null
const configuredDefaultMaxRetries = Number(process.env.CODEFACTORY_TASK_DEFAULT_MAX_RETRIES || 10)
const defaultMaxRetries = Number.isFinite(configuredDefaultMaxRetries) && configuredDefaultMaxRetries > 0 ? configuredDefaultMaxRetries : 10
const MAX_ARTIFACT_STEM = 80

function runtimePathRelative(file) {
  return path.relative(runtime, file).replaceAll("\\", "/")
}

function refreshRuntimeRoot(nextRunId) {
  if (!nextRunId || nextRunId === runId) return
  runId = nextRunId
  process.env.CODEFACTORY_RUN_ID = runId
  runtime = runRuntimeRoot(runId)
  logDir = path.join(runtime, "scheduler/logs")
  workerOutboxDir = path.join(runtime, "worker-outbox")
}

function selectedRuntimeRoot() {
  return path.join(workerCwd, ".agent-runtime", "current")
}

function selectedRuntimeRelative(file) {
  return path.relative(selectedRuntimeRoot(), file).replaceAll("\\", "/")
}

const DETERMINISTIC_ROUTE_BY_ROLE = {
  "primary-planner": {
    next_role: "principal-product-owner",
    workflow_stage: "delegated_to_primary_planner",
    next_workflow_stage: "requirement_enrichment",
    required_action: "Enrich the preserved Visioner intake into bounded product requirements, assumptions, risks, and acceptance criteria for PII planning.",
  },
  "principal-product-owner": {
    next_role: "principal-planner",
    workflow_stage: "requirement_enrichment",
    next_workflow_stage: "pii_planning",
    required_action: "Create the PII plan from the enriched product requirements, define vertical slices, dependencies, and ready_parallel candidates.",
  },
  "principal-planner": {
    next_role: "principal-engineer",
    workflow_stage: "pii_planning",
    next_workflow_stage: "team_and_scope_design",
    required_action: "Review the PII plan for technical scope, team topology, dependencies, platform boundaries, and implementation readiness.",
  },
  "principal-engineer": {
    next_role: "pir-initiator",
    workflow_stage: "team_and_scope_design",
    next_workflow_stage: "pir_initiation",
    required_action: "Initiate the PIR from the approved team and scope design, preserve the product requirements, and route to Product Owner for story enrichment.",
  },
  "pir-initiator": {
    next_role: "product-owner",
    workflow_stage: "pir_initiation",
    next_workflow_stage: "story_enrichment",
    required_action: "Enrich the team-owned story context from the initiated PIR and prepare the scope for staff-engineer LLD.",
  },
  "product-owner": {
    next_role: "staff-engineer",
    workflow_stage: "story_enrichment",
    next_workflow_stage: "team_lld",
    required_action: "Create developer-ready story context from the active PII plan, preserve vertical-slice acceptance criteria, and prepare staff-engineer LLD with dependency-safe parallelization guidance.",
  },
  "staff-engineer": {
    next_role: "principal-engineer",
    workflow_stage: "team_lld",
    next_workflow_stage: "principal_technical_review",
    required_action: "Review the bounded team-level LLD and approve or return required technical changes before developer-ready story creation.",
  },
  "code-reviewer": {
    next_role: "developer",
    workflow_stage: "code_review",
    next_workflow_stage: "implementation",
    required_action: "Continue after code review approval. If no fixes are required, carry review evidence forward and route to tester for functional validation; if fixes are required, implement them and return to staff-engineer.",
  },
}

function resolveExecutable(name) {
  if (!name || path.isAbsolute(name) || name.includes("/") || name.includes("\\")) return name
  const pathParts = String(process.env.PATH || "").split(path.delimiter).filter(Boolean)
  const extensions = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""]
  for (const folder of pathParts) {
    for (const extension of extensions) {
      const candidate = path.join(folder, name.endsWith(extension) ? name : `${name}${extension}`)
      try {
        require("node:fs").accessSync(candidate)
        return resolveWindowsCmdShimTarget(candidate)
      } catch {}
    }
  }
  return name
}

function resolveWindowsCmdShimTarget(candidate) {
  if (process.platform !== "win32" || !/\.cmd$/i.test(candidate)) return candidate
  try {
    const text = require("node:fs").readFileSync(candidate, "utf8")
    const match = text.match(/"%dp0%\\([^"\r\n]+\.exe)"\s+%\*/i)
    if (!match) return candidate
    const target = path.join(path.dirname(candidate), match[1])
    require("node:fs").accessSync(target)
    return target
  } catch {
    return candidate
  }
}

function killChildProcessTree(child) {
  if (!child?.pid) return
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {})
    return
  }
  child.kill()
}

function installShutdownHandlers(child, logs) {
  let shuttingDown = false
  const shutdown = (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    appendSupervisorInfo(logs, `shutdown ${signal}; killing child process tree`).catch(() => {}).finally(() => {
      killChildProcessTree(child)
      setTimeout(() => process.exit(0), 250).unref?.()
    })
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, shutdown)
}

function resolvePromptFile(value) {
  if (!value) return ""
  return path.isAbsolute(value) ? value : path.resolve(root, value)
}

function taskSelectedFolder() {
  const text = String(args.selected_folder || "").trim()
  if (!text || text === "." || path.isAbsolute(text)) return "."
  return text.replaceAll("\\", "/")
}

function persistentSelectedFolder() {
  const text = String(args.selected_folder || "").trim()
  if (!text || text === ".") return workerCwd
  return text
}

function normalizeScopeValue(value) {
  const text = String(value || "").trim()
  if (!text) return text
  const normalizedWorker = workerCwd.replaceAll("\\", "/")
  const normalizedText = text.replaceAll("\\", "/")
  if (normalizedText === normalizedWorker) return "."
  if (normalizedText.startsWith(`${normalizedWorker}/`)) {
    const relative = normalizedText.slice(normalizedWorker.length + 1)
    return relative ? relative : "."
  }
  if (path.isAbsolute(text)) return "."
  return normalizedText
}

function normalizeScopeList(values, fallback = []) {
  const source = Array.isArray(values) && values.length ? values : fallback
  const normalized = source.map(normalizeScopeValue).filter(Boolean)
  return [...new Set(normalized.length ? normalized : ["."])]
}

function safeArtifactStem(value, maxLength = MAX_ARTIFACT_STEM) {
  const text = String(value || "artifact").replace(/[^A-Za-z0-9_.-]/g, "-")
  if (text.length <= maxLength) return text
  const hash = crypto.createHash("sha256").update(text).digest("hex").slice(0, 12)
  return `${text.slice(0, Math.max(12, maxLength - hash.length - 1))}-${hash}`
}

function taskArtifactStem() {
  return safeArtifactStem(args.task_id)
}

function workerOutboxPath() {
  return path.join(workerOutboxDir, `${taskArtifactStem()}.json`)
}

function workerOutboxRelativePath() {
  return `worker-outbox/${taskArtifactStem()}.json`
}

function parseArgs(argv) {
  const values = {}
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (item.startsWith("--")) values[item.slice(2)] = argv[index + 1]
  }
  return values
}

function modelForRole(role) {
  if (role === "developer") return "local-implementation/Qwen/Qwen3.6-27B-FP8"
  if ([
    "primary-planner",
    "principal-product-owner",
    "principal-planner",
    "principal-engineer",
    "pir-initiator",
    "product-owner",
    "staff-engineer",
    "code-reviewer",
    "tester",
    "ui-tester",
    "test-lead",
    "security-reviewer",
    "database-reviewer",
    "integration-agent",
    "release-agent",
    "runtime-maintainer",
  ].includes(role)) return "local-llm/Qwen/Qwen3.6-27B-FP8"
  return ""
}

function splitTemplate(template) {
  if (!template) return null
  const modelOverride = args.model || process.env.CODEFACTORY_WORKER_MODEL_OVERRIDE || modelForRole(args.role)
  const promptFile = resolvePromptFile(args.prompt_file)
  const parts = template.split(/\s+/).filter(Boolean).map((part) => part
    .replaceAll("{task_id}", args.task_id)
    .replaceAll("{role}", args.role)
    .replaceAll("{selected_folder}", args.selected_folder || workerCwd)
    .replaceAll("{resolved_selected_folder}", workerCwd)
    .replaceAll("{prompt_file}", promptFile))
  if (parts[0]) parts[0] = resolveExecutable(parts[0])
  if (modelOverride && !parts.includes("--model")) {
    const insertAt = parts[1] === "run" ? 2 : 1
    parts.splice(insertAt, 0, "--model", modelOverride)
  }
  return parts
}

function sanitizeLauncherTemplate(template) {
  const parts = String(template || "").split(/\s+/).filter(Boolean)
  const agentIndex = parts.findIndex((part) => part === "--agent")
  if (agentIndex >= 0 && parts[agentIndex + 1] && parts[agentIndex + 1] !== "build") {
    parts[agentIndex + 1] = "build"
  }
  return parts.join(" ")
}

function quoteCmdArg(value) {
  const text = String(value)
  if (!/[\s"&()^|<>]/.test(text)) return text
  return `"${text.replace(/"/g, '\\"')}"`
}

function spawnCommand(argv) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(argv[0] || "")) {
    const shell = process.env.ComSpec || "cmd.exe"
    return { command: shell, args: ["/d", "/s", "/c", [quoteCmdArg(argv[0]), ...argv.slice(1).map(quoteCmdArg)].join(" ")] }
  }
  return { command: argv[0], args: argv.slice(1) }
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value, null, 2), "utf8")
}

async function appendClaimContext(claimInfo) {
  const promptFile = resolvePromptFile(args.prompt_file)
  if (!promptFile) return
  const context = [
    "",
    "worker_runtime_context:",
    `session_id: ${claimInfo.session_id}`,
    `worker_id: ${args.worker_id}`,
    `worker_outbox_path: ${workerOutboxRelativePath()}`,
    `context_window_tokens: ${contextWindowTokens || "unknown"}`,
    "Artifact-first rule: write the startup receipt before analysis; write the worker-outbox handoff/result/blocker before exit.",
    "Supervisor owns heartbeat, lease extension, progress detection, and PostgreSQL mutation. Do not call heartbeat tools.",
  ].join("\n")
  await fs.appendFile(promptFile, context, "utf8")
}

async function writeStartupReceipt(claimInfo) {
  const file = path.join(runtime, "sessions", taskArtifactStem(), `${args.role}.startup.json`)
  await writeJson(file, {
    task_id: args.task_id,
    run_id: claimInfo.run_id,
    role: args.role,
    selected_folder: taskSelectedFolder(),
    status: "started",
    worker_id: args.worker_id,
    claim_id: claimInfo.claim_id,
    session_id: claimInfo.session_id,
    canonical_task_id: args.task_id,
    worker_outbox_path: workerOutboxRelativePath(),
    stop_condition: "worker_outbox_handoff_result_or_blocker",
    created_at: new Date().toISOString(),
  })
  return path.relative(runtime, file).replaceAll("\\", "/")
}

async function notifyScheduler(client, eventType, taskId, role) {
  const redis = await publishRuntimeEvent(eventType, { task_id: taskId, role }).catch((error) => ({ enabled: true, published: false, error: error.message }))
  if (redis?.enabled && !redis.published) {
    console.error(`worker Redis acceleration skipped: ${redis.error}`)
    if (taskId) await client.query("insert into task_events(event_id, run_id, task_id, event_type, payload) select $1, run_id, task_id, 'redis_acceleration_skipped', $2::jsonb from tasks where task_id=$3 on conflict do nothing", [`evt-${Date.now()}-${taskId}-redis`, JSON.stringify(redis), taskId]).catch(() => {})
  }
  if (!notifyEnabled) return
  await client.query("select pg_notify($1, $2)", [wakeupChannel, JSON.stringify({ event_type: eventType, task_id: taskId, role, ts: Date.now() })])
}

function loadChainConfig() {
  const candidates = [
    path.join(workerCwd, ".opencode/config/chain-of-command.json"),
    path.join(root, "project/.opencode/config/chain-of-command.json"),
    path.join(root, "global/.config/opencode/config/chain-of-command.json"),
  ]
  for (const candidate of candidates) {
    try { return JSON.parse(require("node:fs").readFileSync(candidate, "utf8")) } catch {}
  }
  return { allowed_handoffs: {}, stage_transitions: {}, route_contracts: [] }
}

function validateOutboxHandoffRoute(payload, fromRole, toRole, fromStage, toStage) {
  const config = loadChainConfig()
  if (!(config.allowed_handoffs?.[fromRole] || []).includes(toRole)) throw new Error(`worker-outbox denied handoff ${fromRole} -> ${toRole}`)
  const exact = (config.route_contracts || []).some((route) =>
    (route.from_role || route.from) === fromRole &&
    (route.to_role || route.to) === toRole &&
    route.from_workflow_stage === fromStage &&
    route.to_workflow_stage === toStage)
  const stageOk = exact || (fromRole === toRole && (config.stage_transitions?.[fromStage] || []).includes(toStage))
  if (!stageOk) throw new Error(`worker-outbox denied stage ${fromStage} -> ${toStage} for ${fromRole} -> ${toRole}`)
  if (fromRole !== toRole && payload.spawn_required === false) throw new Error("worker-outbox handoff requires spawn_required true for non-parent-return handoff")
}

function normalizeWorkerOutboxHandoff(payload, claimInfo, logs) {
  const normalized = { ...payload }
  const workflowStage = normalized.workflow_stage || claimInfo.next_workflow_stage || claimInfo.workflow_stage
  const nextWorkflowStage = normalized.next_workflow_stage || workflowStage
  const corrections = []

  if (args.role !== normalized.next_role && normalized.spawn_required === false) {
    normalized.spawn_required = true
    corrections.push("spawn_required false normalized to true for non-parent-return handoff")
  }

  if (args.role === "developer" && normalized.next_role === "code-reviewer" && workflowStage === "implementation" && nextWorkflowStage === "code_review") {
    normalized.next_role = "staff-engineer"
    normalized.workflow_stage = "implementation"
    normalized.next_workflow_stage = "staff_implementation_review"
    normalized.required_action = `${normalized.required_action || normalized.summary || "Review implementation evidence."} Supervisor normalized route: developer implementation must return to staff-engineer for staff_implementation_review before code_review.`
    corrections.push("developer implementation->code_review normalized to developer->staff-engineer implementation->staff_implementation_review")
  }

  if (args.role === "developer" && normalized.next_role === "developer" && workflowStage === "code_review" && nextWorkflowStage === "implementation") {
    normalized.next_role = "staff-engineer"
    normalized.workflow_stage = "implementation"
    normalized.next_workflow_stage = "staff_implementation_review"
    normalized.required_action = `${normalized.required_action || normalized.summary || "Review implementation evidence."} Supervisor normalized route: developer cannot hand off to itself after code_review fixes; completed fixes must return to staff-engineer for staff_implementation_review.`
    corrections.push("developer self-handoff code_review->implementation normalized to developer->staff-engineer implementation->staff_implementation_review")
  }

  if (args.role === "developer" && normalized.next_role === "tester" && claimInfo.workflow_stage === "code_review" && workflowStage === "implementation" && nextWorkflowStage === "functional_test") {
    normalized.workflow_stage = "code_review"
    normalized.next_workflow_stage = "functional_test"
    normalized.required_action = `${normalized.required_action || normalized.summary || "Functionally validate code-reviewed implementation."} Supervisor normalized route: developer is forwarding an accepted code-review continuation to tester, so the workflow advances code_review->functional_test.`
    corrections.push("developer implementation->functional_test normalized to code_review->functional_test for tester handoff")
  }

  if (args.role === "staff-engineer" && normalized.next_role === "developer" && workflowStage === "team_lld" && nextWorkflowStage === "implementation") {
    normalized.next_role = "principal-engineer"
    normalized.workflow_stage = "team_lld"
    normalized.next_workflow_stage = "principal_technical_review"
    normalized.required_action = `${normalized.required_action || normalized.summary || "Review LLD."} Supervisor normalized route: staff-engineer team_lld must go to principal-engineer for principal_technical_review before developer_ready_story.`
    corrections.push("staff-engineer team_lld->implementation normalized to principal-engineer principal_technical_review")
  }

  if (args.role === "principal-engineer" && normalized.next_role === "pir-initiator" && workflowStage === "pii_planning" && nextWorkflowStage === "pir_initiation") {
    normalized.workflow_stage = "team_and_scope_design"
    normalized.next_workflow_stage = "pir_initiation"
    normalized.required_action = `${normalized.required_action || normalized.summary || "Initiate PIR."} Supervisor normalized route: principal-engineer approval completes team_and_scope_design before PIR initiation.`
    corrections.push("principal-engineer pii_planning->pir_initiation normalized to team_and_scope_design->pir_initiation")
  }

  if (args.role === "principal-engineer" && normalized.next_role === "staff-engineer" && workflowStage === "team_and_scope_design" && nextWorkflowStage === "team_lld") {
    normalized.next_role = "pir-initiator"
    normalized.workflow_stage = "team_and_scope_design"
    normalized.next_workflow_stage = "pir_initiation"
    normalized.required_action = `${normalized.required_action || normalized.summary || "Initiate PIR."} Supervisor normalized route: team_and_scope_design must proceed through pir-initiator before product-owner story enrichment and staff LLD.`
    corrections.push("principal-engineer team_and_scope_design->team_lld normalized to pir-initiator pir_initiation")
  }

  if (args.role === "code-reviewer" && normalized.next_role === "staff-engineer" && workflowStage === "code_review" && nextWorkflowStage === "staff_implementation_review") {
    normalized.next_role = "developer"
    normalized.workflow_stage = "code_review"
    normalized.next_workflow_stage = "implementation"
    normalized.required_action = `${normalized.required_action || normalized.summary || "Continue after code review."} Supervisor normalized route: code_review must route to developer; staff_implementation_review is the prior stage.`
    corrections.push("code-reviewer code_review->staff_implementation_review normalized to code-reviewer->developer code_review->implementation")
  }

  if (args.role === "code-reviewer" && normalized.next_role === "developer" && workflowStage === "code_review" && nextWorkflowStage === "functional_test") {
    normalized.workflow_stage = "code_review"
    normalized.next_workflow_stage = "implementation"
    normalized.required_action = `${normalized.required_action || normalized.summary || "Continue after code review."} Supervisor normalized route: selected-folder route contract expects code-reviewer to developer with next_workflow_stage=implementation; downstream validation remains developer-owned handoff after implementation alignment.`
    corrections.push("code-reviewer code_review->functional_test normalized to code-reviewer->developer code_review->implementation")
  }

  if (args.role === "tester" && normalized.next_role === "product-owner" && workflowStage === "functional_test" && nextWorkflowStage === "product_owner_closure") {
    normalized.next_role = "ui-tester"
    normalized.workflow_stage = "functional_test"
    normalized.next_workflow_stage = "ui_ux_test"
    normalized.required_action = `${normalized.required_action || normalized.summary || "Validate UI/UX behavior."} Supervisor normalized route: functional_test must proceed to ui_ux_test before product_owner_closure.`
    corrections.push("tester product_owner_closure normalized to tester->ui-tester functional_test->ui_ux_test")
  }

  if (args.role === "product-owner" && normalized.next_role === "visioner" && workflowStage === "product_owner_closure" && nextWorkflowStage === "closed") {
    normalized.workflow_stage = "product_owner_closure"
    normalized.next_workflow_stage = "mission_loop_review"
    normalized.required_action = `${normalized.required_action || normalized.summary || "Review product closure and decide whether the mission has another scope."} Supervisor normalized route: product-owner returns closure evidence to Visioner for mission_loop_review; Visioner may then close the mission if no scopes remain.`
    corrections.push("product-owner closed normalized to product-owner->visioner product_owner_closure->mission_loop_review")
  }

  if (corrections.length) {
    normalized.metadata = { ...(normalized.metadata || {}), supervisor_normalized_outbox: corrections }
    appendSupervisorInfo(logs, `normalized worker-outbox: ${corrections.join("; ")}`).catch(() => {})
  }
  return normalized
}

function normalizeWorkerOutboxResult(payload, claimInfo, logs = null) {
  if (args.role === "code-reviewer" && claimInfo.workflow_stage === "staff_implementation_review" && claimInfo.next_workflow_stage === "code_review" && (payload.status === "completed" || payload.status === "done" || !payload.status)) {
    const normalized = {
      type: "handoff",
      next_role: "developer",
      workflow_stage: "code_review",
      next_workflow_stage: "implementation",
      summary: `${payload.summary || "Code review completed."} Supervisor normalized non-terminal code-review result into a developer continuation handoff so the Vision loop can proceed to functional validation.`,
      required_action: "spawn_required:true. Code review is accepted with no blocking findings. Do not edit source unless a concrete blocker requires it; carry the review evidence forward and create the valid downstream handoff to tester for functional validation.",
      acceptance_criteria: Array.isArray(payload.acceptance_criteria) ? payload.acceptance_criteria : [],
      read_scope: normalizeScopeList(payload.read_scope, ["."]),
      edit_scope: normalizeScopeList(payload.edit_scope, ["worker-outbox/**", "sessions/**"]),
      execute_scope: normalizeScopeList(payload.execute_scope, []),
      artifacts: Array.isArray(payload.artifacts) ? payload.artifacts : [],
      spawn_required: true,
      metadata: { ...(payload.metadata || {}), supervisor_normalized_outbox: ["code-reviewer result normalized to code-reviewer->developer code_review->implementation handoff"] },
    }
    appendSupervisorInfo(logs, "normalized worker-outbox result: code-reviewer result converted to developer handoff").catch(() => {})
    return normalized
  }
  return payload
}

async function readWorkerOutbox() {
  const file = workerOutboxPath()
  let raw = await fs.readFile(file, "utf8").catch(() => null)
  if (!raw) {
    const selectedRuntimeMirror = path.join(workerCwd, ".agent-runtime", "current", "worker-outbox", `${taskArtifactStem()}.json`)
    const selectedRootMirror = path.join(workerCwd, "worker-outbox", `${taskArtifactStem()}.json`)
    raw = await fs.readFile(selectedRuntimeMirror, "utf8").catch(() => null)
    if (!raw) raw = await fs.readFile(selectedRootMirror, "utf8").catch(() => null)
    if (!raw) return null
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, raw, "utf8")
  }
  const parsed = JSON.parse(raw)
  const payload = parsed?.payload?.type ? parsed.payload : parsed
  return { file, payload }
}

async function writeFallbackBlockerOutbox(claimInfo, message, logs = null) {
  const file = workerOutboxPath()
  const selectedFile = path.join(selectedRuntimeRoot(), "worker-outbox", `${taskArtifactStem()}.json`)
  const selectedLog = path.join(selectedRuntimeRoot(), "scheduler", "logs", `${safeArtifactStem(args.worker_id)}.supervisor.log`)
  await fs.mkdir(path.dirname(selectedLog), { recursive: true })
  await fs.appendFile(selectedLog, `[worker_supervisor] ${new Date().toISOString()} ${message}\n`, "utf8")
  const payload = {
    type: "blocker",
    status: "blocked",
    failure_class: "stuck_subagent",
    summary: message,
    task_id: args.task_id,
    role: args.role,
    run_id: claimInfo.run_id,
    claim_id: claimInfo.claim_id,
    worker_id: args.worker_id,
    session_id: claimInfo.session_id,
    artifacts: [
      `sessions/${taskArtifactStem()}/${args.role}.startup.json`,
      `selected-folder:${selectedRuntimeRelative(selectedFile)}`,
      `selected-folder:${selectedRuntimeRelative(selectedLog)}`,
    ],
    created_by: "worker_supervisor",
  }
  await writeJson(file, payload)
  await writeJson(selectedFile, payload)
  if (logs) await appendSupervisorFailure(logs, `fallback blocker worker-outbox written ${runtimePathRelative(file)} and selected-folder:${selectedRuntimeRelative(selectedFile)}`)
  return { file, payload }
}

function shouldWriteDeterministicRoute(claimInfo) {
  return false
}

function shouldUseDeterministicRoute(claimInfo) {
  return shouldWriteDeterministicRoute(claimInfo)
}

async function writeDeterministicRouteOutbox(claimInfo, logs) {
  if (!shouldUseDeterministicRoute(claimInfo)) return null
  const route = { ...DETERMINISTIC_ROUTE_BY_ROLE[args.role] }
  if (args.role === "principal-engineer" && claimInfo.workflow_stage === "team_lld" && claimInfo.next_workflow_stage === "principal_technical_review") {
    route.next_role = "staff-engineer"
    route.workflow_stage = "principal_technical_review"
    route.next_workflow_stage = "developer_ready_story"
    route.required_action = "Use principal technical approval to finalize developer-ready story context and create bounded developer implementation packets for dependency-safe vertical slices."
  }
  if (args.role === "staff-engineer" && claimInfo.workflow_stage === "principal_technical_review" && claimInfo.next_workflow_stage === "developer_ready_story") {
    route.next_role = "developer"
    route.workflow_stage = "developer_ready_story"
    route.next_workflow_stage = "implementation"
    route.required_action = "Implement the smallest concrete developer-ready vertical slice described in the task context. Produce changed files, validation evidence, risks, and a terminal worker-outbox result or blocker; do not emit another route-only planning handoff."
  }
  const file = workerOutboxPath()
  const sourceAction = String(claimInfo.required_action || "Continue CodeFactory work.")
  const roleAction = route.required_action || sourceAction
  const payload = {
    type: "handoff",
    next_role: route.next_role,
    workflow_stage: route.workflow_stage,
    next_workflow_stage: route.next_workflow_stage,
    summary: `Deterministic ${args.role} route-only handoff for ${args.task_id}; preserved intake and delegated to ${route.next_role}.`,
    required_action: `${roleAction} Source task action: ${sourceAction}`,
    acceptance_criteria: Array.isArray(claimInfo.acceptance_criteria) ? claimInfo.acceptance_criteria : [],
    read_scope: normalizeScopeList(claimInfo.read_scope, ["."]),
    edit_scope: normalizeScopeList(claimInfo.edit_scope, ["worker-outbox/**", "sessions/**"]),
    execute_scope: normalizeScopeList(claimInfo.execute_scope, []),
    artifacts: [],
    spawn_required: true,
    metadata: route.next_role === "developer" ? { route_only: false, task_category: "implementation" } : { route_only: false, task_category: "planning" },
  }
  await writeJson(file, payload)
  await appendSupervisorInfo(logs, `deterministic worker-outbox written ${runtimePathRelative(file)}`)
  return { file, payload }
}

async function listUnexpectedOutboxes() {
  const expected = `${args.task_id}.json`
  const files = await fs.readdir(workerOutboxDir).catch(() => [])
  return files.filter((file) => file.endsWith(".json") && file !== expected).sort()
}

function boundedText(value, limit = 500) {
  const text = String(value || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()
  if (text.length <= limit) return text
  return `${text.slice(0, limit - 3)}...`
}

function maxRetries(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultMaxRetries
}

function retryContext(failureClass, summary, strategy, extra = {}) {
  return {
    previous_attempt: extra.previous_attempt,
    failure_class: failureClass,
    summary,
    recommended_strategy: strategy,
    restart_required: true,
    ...extra,
  }
}

async function recordTaskFailure(client, task, failureClass, summary, boundedLogs, strategy) {
  await client.query(
    "insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, bounded_logs, recommended_strategy, artifacts) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'[]'::jsonb) on conflict do nothing",
    [`failure-${task.task_id}-${Date.now()}`, task.run_id, task.task_id, Number(task.attempt || 0), failureClass, summary, task.heartbeat_at || null, boundedLogs, strategy]
  )
}

async function finishCurrentAttemptAsBlocked(client, claimInfo, context, boundedLogs) {
  await client.query("update task_attempts set status='blocked', finished_at=now(), bounded_logs=$3, recommended_strategy=$4 where task_id=$1 and claim_id=$2", [args.task_id, claimInfo.claim_id, boundedLogs, context.recommended_strategy || "parent-owned missing_handoff recovery"])
  await client.query("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', $3::jsonb), updated_at=now() where task_id=$1 and claim_id=$2", [args.task_id, claimInfo.claim_id, JSON.stringify(context)])
  await client.query("update handoffs set lifecycle_status='failed', completed_at=coalesce(completed_at, now()) where task_id=$1 and lifecycle_status in ('pending','claimed')", [args.task_id])
}

async function markMissingHandoffFailure(client, claimInfo, logs, message) {
  const summary = `missing worker-outbox/handoff: ${message}`
  const strategy = "immediate parent must reissue a clean handoff with missing_handoff context"
  await appendSupervisorFailure(logs, `worker outbox failure threshold reached: ${message}`)
  const currentResult = await client.query("select * from tasks where task_id=$1", [args.task_id])
  const current = currentResult.rows[0] || { task_id: args.task_id, run_id: claimInfo.run_id, attempt: claimInfo.attempt || 0, max_retries: defaultMaxRetries }
  await recordTaskFailure(client, current, "missing_handoff", summary, message, strategy)

  const parentResult = current.parent_task_id ? await client.query("select * from tasks where task_id=$1", [current.parent_task_id]) : { rows: [] }
  const parent = parentResult.rows[0]
  const currentContext = retryContext("missing_handoff", summary, strategy, {
    previous_attempt: current.attempt || claimInfo.attempt || 0,
    failed_child_task_id: args.task_id,
    immediate_parent_task_id: current.parent_task_id || null,
    worker_id: args.worker_id,
    claim_id: claimInfo.claim_id,
    session_id: claimInfo.session_id,
    missing_artifact: workerOutboxRelativePath(),
    supervisor_recovery: "parent_owned",
  })

  await client.query("begin")
  try {
    const parentActive = parent && ["running", "claimed", "ready", "retrying"].includes(parent.status)
    if (parentActive) {
      await finishCurrentAttemptAsBlocked(client, claimInfo, currentContext, message)
      const parentContext = retryContext("missing_handoff", summary, "parent active; reissue child handoff from parent branch", {
        failed_child_task_id: args.task_id,
        parent_status: parent.status,
        parent_attempt: parent.attempt || 0,
        child_claim_id: claimInfo.claim_id,
        child_session_id: claimInfo.session_id,
      })
      await client.query("update tasks set metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', $2::jsonb), updated_at=now() where task_id=$1", [parent.task_id, JSON.stringify(parentContext)])
      await client.query("insert into task_events(event_id, run_id, task_id, event_type, payload) values ($1,$2,$3,'parent_owned_missing_handoff',$4::jsonb) on conflict do nothing", [`evt-parent-missing-${parent.task_id}-${Date.now()}`, parent.run_id, parent.task_id, JSON.stringify(parentContext)])
      await client.query("commit")
      await releaseLocks(client, args.task_id, claimInfo.claim_id, claimInfo.session_id)
      await client.query("update worker_processes set status='exited_without_terminal_result', stopped_at=now(), exit_code=1 where worker_id=$1", [args.worker_id])
      await notifyScheduler(client, "parent_missing_handoff_context", parent.task_id, parent.role)
      return
    }

    if (parent && Number(parent.attempt || 0) < maxRetries(parent.max_retries)) {
      await finishCurrentAttemptAsBlocked(client, claimInfo, currentContext, message)
      const parentContext = retryContext("missing_handoff", summary, "restart parent so it can create a replacement child handoff", {
        previous_attempt: parent.attempt || 0,
        failed_child_task_id: args.task_id,
        parent_status: parent.status,
        child_claim_id: claimInfo.claim_id,
        child_session_id: claimInfo.session_id,
      })
      await client.query("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', $2::jsonb), updated_at=now() where task_id=$1", [parent.task_id, JSON.stringify(parentContext)])
      await client.query("update handoffs set lifecycle_status='pending', claimed_at=null where task_id=$1 and lifecycle_status='claimed'", [parent.task_id])
      await client.query("insert into task_events(event_id, run_id, task_id, event_type, payload) values ($1,$2,$3,'parent_requeued_for_missing_handoff',$4::jsonb) on conflict do nothing", [`evt-parent-requeue-${parent.task_id}-${Date.now()}`, parent.run_id, parent.task_id, JSON.stringify(parentContext)])
      await client.query("commit")
      await releaseLocks(client, args.task_id, claimInfo.claim_id, claimInfo.session_id)
      await client.query("update worker_processes set status='exited_without_terminal_result', stopped_at=now(), exit_code=1 where worker_id=$1", [args.worker_id])
      await notifyScheduler(client, "task_retry_possible", parent.task_id, parent.role)
      return
    }

    if (!parent && Number(current.attempt || 0) < maxRetries(current.max_retries)) {
      const rootContext = retryContext("missing_handoff", summary, "restart root task with corrected worker-outbox JSON contract", {
        previous_attempt: current.attempt || claimInfo.attempt || 0,
        worker_id: args.worker_id,
        claim_id: claimInfo.claim_id,
        session_id: claimInfo.session_id,
      })
      await client.query("update task_attempts set status='failed', finished_at=now(), bounded_logs=$3, recommended_strategy=$4 where task_id=$1 and claim_id=$2", [args.task_id, claimInfo.claim_id, message, rootContext.recommended_strategy])
      await client.query("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', $3::jsonb), updated_at=now() where task_id=$1 and claim_id=$2", [args.task_id, claimInfo.claim_id, JSON.stringify(rootContext)])
      await client.query("update handoffs set lifecycle_status='pending', claimed_at=null where task_id=$1 and lifecycle_status='claimed'", [args.task_id])
      await client.query("commit")
      await releaseLocks(client, args.task_id, claimInfo.claim_id, claimInfo.session_id)
      await client.query("update worker_processes set status='exited_without_terminal_result', stopped_at=now(), exit_code=1 where worker_id=$1", [args.worker_id])
      await notifyScheduler(client, "task_retry_possible", args.task_id, args.role)
      return
    }

    await finishCurrentAttemptAsBlocked(client, claimInfo, { ...currentContext, recommended_strategy: parent ? "parent retry budget exhausted; escalate recovery" : "retry budget exhausted; escalate recovery" }, message)
    if (parent) {
      await client.query("insert into task_events(event_id, run_id, task_id, event_type, payload) values ($1,$2,$3,'parent_missing_handoff_exhausted',$4::jsonb) on conflict do nothing", [`evt-parent-exhausted-${parent.task_id}-${Date.now()}`, parent.run_id, parent.task_id, JSON.stringify({ ...currentContext, parent_attempt: parent.attempt || 0, parent_max_retries: maxRetries(parent.max_retries) })])
    }
    await client.query("commit")
    await releaseLocks(client, args.task_id, claimInfo.claim_id, claimInfo.session_id)
    await client.query("update worker_processes set status='exited_without_terminal_result', stopped_at=now(), exit_code=1 where worker_id=$1", [args.worker_id])
    if (parent) await notifyScheduler(client, "parent_missing_handoff_exhausted", parent.task_id, parent.role)
  } catch (error) {
    await client.query("rollback").catch(() => {})
    throw error
  }
}

function eventTimestamp(event) {
  const value = Number(event?.timestamp || Date.now())
  return new Date(Number.isFinite(value) ? value : Date.now()).toISOString()
}

function renderChatLine(rawLine) {
  const line = String(rawLine || "").trim()
  if (!line) return null
  let event
  try { event = JSON.parse(line) } catch { return `[${new Date().toISOString()}] raw: ${boundedText(line, 300)}` }
  const part = event.part || {}
  const ts = eventTimestamp(event)
  if (event.type === "text") {
    const text = boundedText(part.text || "")
    return text ? `[${ts}] assistant: ${text}` : null
  }
  if (event.type === "tool_use") {
    const state = part.state || {}
    const input = state.input || {}
    const target = input.filePath || input.command || input.url || input.target || ""
    const status = state.status || "unknown"
    const suffix = target ? ` ${boundedText(target, 180)}` : ""
    const error = state.error ? ` error=${boundedText(state.error, 220)}` : ""
    return `[${ts}] tool ${part.tool || "tool"}: ${status}${suffix}${error}`
  }
  if (event.type === "step_start") return `[${ts}] step: started`
  if (event.type === "step_finish") {
    const tokens = part.tokens?.total ? ` tokens=${part.tokens.total}` : ""
    const reason = part.reason ? ` reason=${part.reason}` : ""
    return `[${ts}] step: finished${reason}${tokens}`
  }
  return `[${ts}] event: ${event.type || "unknown"}`
}

function mirrorStdoutToChat(child, logs) {
  if (!child?.stdout) return
  let buffer = ""
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8")
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() || ""
    for (const rawLine of lines) {
      const rendered = renderChatLine(rawLine)
      if (rendered) logs.chat.appendFile(`${rendered}\n`).catch(() => {})
    }
  })
  child.stdout.on("end", () => {
    const rendered = renderChatLine(buffer)
    buffer = ""
    if (rendered) logs.chat.appendFile(`${rendered}\n`).catch(() => {})
  })
}

function startOutboxWatcher(client, claimInfo, child, onHandled) {
  if (!child) return null
  let checking = false
  let failureCount = 0
  let missingLogged = false
  const startedAt = Date.now()
  const outboxDeadlineSeconds = shouldUseDeterministicRoute(claimInfo) ? routeOnlyMissingOutboxSeconds : missingOutboxSeconds
  const timer = setInterval(async () => {
    if (checking) return
    checking = true
    try {
      if (onHandled.processing || onHandled.value) return
      const outbox = await readWorkerOutbox()
      if (!outbox) {
        const ageSeconds = Math.floor((Date.now() - startedAt) / 1000)
        if (ageSeconds >= outboxDeadlineSeconds) {
          const unexpected = await listUnexpectedOutboxes()
          const message = `expected worker-outbox missing after ${ageSeconds}s: worker-outbox/${args.task_id}.json${unexpected.length ? `; found ${unexpected.join(", ")}` : ""}`
          if (!missingLogged) {
            missingLogged = true
            await appendSupervisorFailure(onHandled.logs, message)
          }
          await markOutboxFailure(client, claimInfo, onHandled.logs, message)
          onHandled.value = true
          clearInterval(timer)
          killChildProcessTree(child)
        }
        return
      }
      onHandled.processing = true
      const handled = await handleWorkerOutbox(client, claimInfo, outbox, onHandled.logs)
      if (!handled) return
      await appendSupervisorInfo(onHandled.logs, "worker_outbox=true while child running")
      onHandled.value = true
      clearInterval(timer)
      killChildProcessTree(child)
    } catch (error) {
      failureCount += 1
      await appendSupervisorFailure(onHandled.logs, `worker outbox watcher failed: ${error.message}`)
      if (failureCount >= 3) {
        await markOutboxFailure(client, claimInfo, onHandled.logs, error.message)
        onHandled.value = true
        clearInterval(timer)
        killChildProcessTree(child)
      }
    } finally {
      onHandled.processing = false
      checking = false
    }
  }, outboxPollMs)
  return timer
}

function nextTaskId(claimInfo, payload) {
  if (payload.task_id && payload.task_id !== args.task_id) return safeArtifactStem(payload.task_id, 160)
  const base = `${claimInfo.run_id || claimInfo.visioner_task_id || "task"}-${payload.next_role || payload.role}-${crypto.randomUUID().slice(0, 8)}`
  return safeArtifactStem(base, 160)
}

function downstreamMaxRetries(claimInfo, payload) {
  const explicit = Number(payload.max_retries)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  const inherited = Number(claimInfo.max_retries)
  return Number.isFinite(inherited) && inherited > 0 ? inherited : defaultMaxRetries
}

async function pathExists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

function artifactCandidates(artifactPath) {
  const text = String(artifactPath || "").trim()
  if (!text || text.startsWith("selected-folder:")) return []
  if (path.isAbsolute(text)) return [text]
  return [path.join(runtime, text), path.join(selectedRuntimeRoot(), text), path.join(workerCwd, text)]
}

async function artifactExists(artifactPath) {
  for (const candidate of artifactCandidates(artifactPath)) {
    if (await pathExists(candidate)) return true
  }
  return false
}

function isPrincipalReviewWithoutVerdict(claimInfo, role) {
  return role === "principal-engineer" && claimInfo.workflow_stage === "team_lld" && claimInfo.next_workflow_stage === "principal_technical_review"
}

function validatePrincipalReviewVerdict(payload, claimInfo) {
  if (!isPrincipalReviewWithoutVerdict(claimInfo, args.role)) return
  const verdict = payload.verdict || payload.review_verdict || payload.metadata?.verdict
  const status = payload.status
  if (["approved", "rejected", "changes_required", "blocked"].includes(verdict) || ["approved", "rejected", "changes_required", "blocked"].includes(status)) return
  throw new Error("principal technical review handoff denied: missing verdict approved|rejected|changes_required|blocked")
}

async function validateHandoffArtifacts(payload, claimInfo) {
  const missing = []
  for (const artifact of Array.isArray(payload.artifacts) ? payload.artifacts : []) {
    if (!(await artifactExists(artifact))) missing.push(artifact)
  }
  if (missing.length) throw new Error(`worker-outbox handoff denied: missing declared artifacts ${JSON.stringify(missing)}`)
  validatePrincipalReviewVerdict(payload, claimInfo)
}

async function handleWorkerOutbox(client, claimInfo, outbox, logs = null) {
  if (!outbox?.payload?.type) return false
  let payload = outbox.payload.type === "handoff" ? normalizeWorkerOutboxHandoff(outbox.payload, claimInfo, logs) : normalizeWorkerOutboxResult(outbox.payload, claimInfo, logs)
  if (payload.type === "handoff") payload = normalizeWorkerOutboxHandoff(payload, claimInfo, logs)
  await client.query("begin")
  try {
  if (payload.type === "handoff") {
    if (!payload.next_role) throw new Error("worker-outbox handoff missing next_role")
    await validateHandoffArtifacts(payload, claimInfo)
    const taskId = nextTaskId(claimInfo, payload)
    const workflowStage = payload.workflow_stage || claimInfo.next_workflow_stage || claimInfo.workflow_stage
    const nextWorkflowStage = payload.next_workflow_stage || workflowStage
    validateOutboxHandoffRoute(payload, args.role, payload.next_role, workflowStage, nextWorkflowStage)
    const requiredAction = payload.required_action || payload.summary || "Continue delegated CodeFactory work."
    const acceptance = Array.isArray(payload.acceptance_criteria) ? payload.acceptance_criteria : []
    const metadata = { source_of_truth: "postgres", worker_outbox: runtimePathRelative(outbox.file), delegated_by: args.role, ...(payload.metadata || {}) }
    const retryText = [taskId, requiredAction, JSON.stringify(metadata)].join("\n")
    if (retryText.includes("retry_model_override") || retryText.includes("model_override") || String(taskId).includes("-retry-")) {
      metadata.retry_model_override = String(metadata.retry_model_override || "openai/gpt-5.5")
      metadata.retry_context ||= { summary: "retry override inferred from worker handoff", model_override: metadata.retry_model_override }
    }
    const spawnRequired = payload.spawn_required !== false
    await client.query("insert into tasks(task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, read_scope, edit_scope, execute_scope, required_action, acceptance_criteria, max_retries, metadata, spawn_required) values ($1,$2,$3,$4,$5,$6,$7,'ready',$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14::jsonb,$15,$16::jsonb,$17) on conflict (task_id) do update set status=case when tasks.status in ('ready','retrying') then 'ready' else tasks.status end, parent_task_id=case when tasks.status in ('ready','retrying') then excluded.parent_task_id else tasks.parent_task_id end, role=case when tasks.status in ('ready','retrying') then excluded.role else tasks.role end, selected_folder=case when tasks.status in ('ready','retrying') then excluded.selected_folder else tasks.selected_folder end, required_action=case when tasks.status in ('ready','retrying') then excluded.required_action else tasks.required_action end, acceptance_criteria=case when tasks.status in ('ready','retrying') then excluded.acceptance_criteria else tasks.acceptance_criteria end, max_retries=case when tasks.status in ('ready','retrying') then excluded.max_retries else tasks.max_retries end, metadata=tasks.metadata || excluded.metadata, spawn_required=case when tasks.status in ('ready','retrying') then excluded.spawn_required else tasks.spawn_required end, updated_at=now()", [taskId, claimInfo.run_id, args.task_id, claimInfo.visioner_task_id || null, claimInfo.iteration || 1, payload.next_role, persistentSelectedFolder(), workflowStage, nextWorkflowStage, JSON.stringify(payload.read_scope || []), JSON.stringify(payload.edit_scope || []), JSON.stringify(payload.execute_scope || []), requiredAction, JSON.stringify(acceptance), downstreamMaxRetries(claimInfo, payload), JSON.stringify(metadata), spawnRequired])
    await client.query("insert into handoffs(handoff_id, run_id, task_id, visioner_task_id, iteration, from_agent, to_agent, lifecycle_status, workflow_stage, next_workflow_stage, payload, spawn_required) values ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10::jsonb,$11) on conflict (handoff_id) do update set lifecycle_status=case when handoffs.lifecycle_status in ('pending','claimed') then handoffs.lifecycle_status else excluded.lifecycle_status end, payload=case when handoffs.lifecycle_status in ('pending','claimed') then excluded.payload else handoffs.payload end, spawn_required=case when handoffs.lifecycle_status in ('pending','claimed') then excluded.spawn_required else handoffs.spawn_required end", [payload.handoff_id || `handoff-${taskId}`, claimInfo.run_id, taskId, claimInfo.visioner_task_id || null, claimInfo.iteration || 1, args.role, payload.next_role, workflowStage, nextWorkflowStage, JSON.stringify({ ...payload, from_agent: args.role, to_agent: payload.next_role, task_id: taskId, parent_task_id: args.task_id, run_id: claimInfo.run_id, spawn_required: spawnRequired }), spawnRequired])
    await client.query("update tasks set status='handoff', updated_at=now() where task_id=$1 and claim_id=$2", [args.task_id, claimInfo.claim_id])
    await client.query("update task_attempts set status='handoff', finished_at=now(), artifacts=$3::jsonb, bounded_logs=$4 where task_id=$1 and claim_id=$2", [args.task_id, claimInfo.claim_id, JSON.stringify([runtimePathRelative(outbox.file), ...(payload.artifacts || [])]), payload.summary || "worker-outbox handoff accepted"])
    await releaseLocks(client, args.task_id, claimInfo.claim_id, claimInfo.session_id)
    await client.query("insert into task_events(event_id, run_id, task_id, event_type, payload) values ($1,$2,$3,'worker_outbox_handoff',$4::jsonb)", [`evt-${Date.now()}-${args.task_id}`, claimInfo.run_id, args.task_id, JSON.stringify({ next_task_id: taskId, next_role: payload.next_role })])
    await notifyScheduler(client, "worker_outbox_handoff", taskId, payload.next_role)
    await client.query("commit")
    return true
  }
  if (["result", "blocker"].includes(payload.type)) {
    const status = payload.type === "blocker" ? "blocked" : (payload.status || "done")
    await client.query("update tasks set status=$3, claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, updated_at=now() where task_id=$1 and claim_id=$2", [args.task_id, claimInfo.claim_id, status])
    await client.query("update task_attempts set status=$3, finished_at=now(), artifacts=$4::jsonb, bounded_logs=$5 where task_id=$1 and claim_id=$2", [args.task_id, claimInfo.claim_id, status, JSON.stringify([runtimePathRelative(outbox.file), ...(payload.artifacts || [])]), payload.summary || "worker-outbox result accepted"])
    await releaseLocks(client, args.task_id, claimInfo.claim_id, claimInfo.session_id)
    await client.query("insert into task_events(event_id, run_id, task_id, event_type, payload) values ($1,$2,$3,'worker_outbox_result',$4::jsonb)", [`evt-${Date.now()}-${args.task_id}`, claimInfo.run_id, args.task_id, JSON.stringify({ status, summary: payload.summary || "" })])
    await client.query("commit")
    return true
  }
  throw new Error(`unsupported worker-outbox type: ${payload.type}`)
  } catch (error) {
    await client.query("rollback").catch(() => {})
    throw error
  }
}

async function openLogStreams() {
  await fs.mkdir(logDir, { recursive: true })
  const safeWorkerId = safeArtifactStem(args.worker_id)
  const stdoutPath = path.join(logDir, `${safeWorkerId}.stdout.log`)
  const stderrPath = path.join(logDir, `${safeWorkerId}.stderr.log`)
  const chatPath = path.join(logDir, `${safeWorkerId}.chat.log`)
  const stdout = await fs.open(stdoutPath, "a")
  const stderr = await fs.open(stderrPath, "a")
  const chat = await fs.open(chatPath, "a")
  await stdout.appendFile(`\n--- worker ${args.worker_id} ${new Date().toISOString()} stdout ---\n`)
  await stderr.appendFile(`\n--- worker ${args.worker_id} ${new Date().toISOString()} stderr ---\n`)
  await chat.appendFile(`\n--- worker ${args.worker_id} ${new Date().toISOString()} chat ---\n`)
  return { stdout, stderr, chat, stdoutPath, stderrPath, chatPath }
}

async function appendSupervisorFailure(logs, message) {
  await logs.stderr.appendFile(`[worker_supervisor] ${new Date().toISOString()} ${message}\n`)
  await logs.chat.appendFile(`[${new Date().toISOString()}] supervisor error: ${boundedText(message)}\n`).catch(() => {})
}

async function appendSupervisorInfo(logs, message) {
  await logs.stderr.appendFile(`[worker_supervisor] ${new Date().toISOString()} ${message}\n`)
  await logs.chat.appendFile(`[${new Date().toISOString()}] supervisor: ${boundedText(message)}\n`).catch(() => {})
}

async function claim(client) {
  const claimId = args.claim_id || `claim-${Date.now()}`
  const sessionId = args.session_id || `${args.role}-${Date.now()}`
  const result = await client.query(
    "with claimed as (update tasks set status='running', claim_id=$2::text, worker_id=$3::text, session_id=$4::text, attempt=attempt+1, lease_expires_at=now()+($5::text || ' seconds')::interval, heartbeat_at=now(), started_at=now(), updated_at=now(), metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{action_bias}', jsonb_build_object('execute_now', true, 'enqueue_independent_tasks_immediately', true)) where task_id=$1::text and role=$6::text and status in ('claimed','ready','retrying') and attempt < max_retries and (worker_id is null or worker_id=$3::text) and (claim_id is null or claim_id=$2::text) returning *), inserted as (insert into task_attempts(attempt_id, run_id, task_id, attempt, claim_id, worker_id, session_id, status, heartbeat_at, last_progress_at, commands_run) select task_id || '-' || attempt::text, run_id, task_id, attempt, claim_id, worker_id, session_id, 'running', heartbeat_at, heartbeat_at, '[]'::jsonb from claimed on conflict (task_id, attempt) do update set heartbeat_at=excluded.heartbeat_at returning task_id), locked as (insert into task_locks(lock_id, run_id, task_id, agent_role, session_id, worker_id, claim_id, selected_folder, canonical_scope, status, lease_expires_at, heartbeat_at, recovery_owner) select 'task-lock-' || task_id || '-' || claim_id, run_id, task_id, role, session_id, worker_id, claim_id, selected_folder, jsonb_build_object('read_scope', read_scope, 'edit_scope', edit_scope, 'execute_scope', execute_scope), 'active', lease_expires_at, heartbeat_at, parent_task_id from claimed on conflict do nothing returning task_id) select task_id, run_id, attempt, claim_id, session_id, visioner_task_id, iteration, workflow_stage, next_workflow_stage, required_action, acceptance_criteria, read_scope, edit_scope, execute_scope, metadata, max_retries from claimed",
    [args.task_id, claimId, args.worker_id, sessionId, String(leaseSeconds), args.role]
  )
  if (!result.rows[0]) throw new Error("claim failed or task already claimed")
  await client.query("update handoffs set lifecycle_status='claimed', claimed_at=now() where task_id=$1 and lifecycle_status='pending'", [args.task_id])
  const sessionPath = path.join(runtime, "sessions", taskArtifactStem(), `${args.role}.json`)
  await writeJson(sessionPath, { task_id: args.task_id, canonical_task_id: args.task_id, run_id: result.rows[0].run_id, role: args.role, selected_folder: args.selected_folder || workerCwd, resolved_selected_folder: workerCwd, visioner_task_id: result.rows[0].visioner_task_id, iteration: result.rows[0].iteration || 1, status: "running", claim_id: claimId, worker_id: args.worker_id, session_id: sessionId, attempt: result.rows[0].attempt, started_at: new Date().toISOString(), heartbeat_owner: "worker_supervisor", source_of_truth: "postgres", file_role: "mirror_only" })
  return { ...result.rows[0], claim_id: claimId, session_id: sessionId }
}

async function heartbeat(client, claimInfo, childPid) {
  const result = await client.query("update tasks set heartbeat_at=now(), lease_expires_at=now()+($3::text || ' seconds')::interval, updated_at=now() where task_id=$1::text and claim_id=$2::text returning task_id", [args.task_id, claimInfo.claim_id, String(leaseSeconds)])
  if (!result.rows[0]) throw new Error("claim no longer active")
  await client.query("update task_attempts set heartbeat_at=now() where task_id=$1::text and claim_id=$2::text", [args.task_id, claimInfo.claim_id])
  await client.query("update task_locks set heartbeat_at=now(), lease_expires_at=now()+($3::text || ' seconds')::interval where task_id=$1::text and claim_id=$2::text and status='active'", [args.task_id, claimInfo.claim_id, String(leaseSeconds)])
  const safeWorkerId = safeArtifactStem(args.worker_id)
  await client.query("insert into worker_processes(worker_id, run_id, task_id, role, selected_folder, pid, command, status, heartbeat_at, metadata) values ($1,$2,$3,$4,$5,$6,$7::jsonb,'running',now(),$8::jsonb) on conflict (worker_id) do update set heartbeat_at=now(), pid=excluded.pid, status='running', metadata=excluded.metadata", [args.worker_id, claimInfo.run_id, args.task_id, args.role, args.selected_folder || workerCwd, childPid || process.pid, JSON.stringify(splitTemplate(launcherTemplate) || []), JSON.stringify({ heartbeat_owner: "worker_supervisor", supervisor_pid: process.pid, child_pid: childPid || null, resolved_selected_folder: workerCwd, runtime_root: runtime, visioner_task_id: claimInfo.visioner_task_id || null, iteration: claimInfo.iteration || 1, prompt_file: resolvePromptFile(args.prompt_file), stdout_log: `scheduler/logs/${safeWorkerId}.stdout.log`, stderr_log: `scheduler/logs/${safeWorkerId}.stderr.log`, chat_log: `scheduler/logs/${safeWorkerId}.chat.log`, worker_outbox_path: workerOutboxRelativePath(), context_window_tokens: contextWindowTokens, lifecycle: "heartbeat" })])
}

async function releaseLocks(client, taskId, claimId, sessionId) {
  await client.query("update task_locks set status='released' where task_id=$1 and claim_id=$2 and status='active'", [taskId, claimId])
  await client.query("update edit_locks set status='released' where task_id=$1 and session_id=$2 and status='active'", [taskId, sessionId])
}

async function progressHeartbeat(client, claimInfo, source) {
  const result = await client.query("update tasks set heartbeat_at=now(), lease_expires_at=now()+($3::text || ' seconds')::interval, updated_at=now() where task_id=$1::text and claim_id=$2::text returning task_id", [args.task_id, claimInfo.claim_id, String(leaseSeconds)])
  if (!result.rows[0]) throw new Error("claim no longer active")
  await client.query("update task_attempts set heartbeat_at=now(), last_progress_at=now(), bounded_logs=$3 where task_id=$1::text and claim_id=$2::text", [args.task_id, claimInfo.claim_id, `child ${source} output observed`])
}

function watchChildOutput(child, client, claimInfo) {
  if (!child) return
  let pending = false
  const mark = (source) => {
    if (pending) return
    pending = true
    setTimeout(() => { pending = false }, progressHeartbeatMs)
    progressHeartbeat(client, claimInfo, source).catch(() => {})
  }
  child.stdout?.on("data", () => mark("stdout"))
  child.stderr?.on("data", () => mark("stderr"))
}

async function markOutboxFailure(client, claimInfo, logs, message) {
  const outbox = await writeFallbackBlockerOutbox(claimInfo, message, logs)
  await markMissingHandoffFailure(client, claimInfo, logs, `${message}; fallback_outbox=${runtimePathRelative(outbox.file)}`)
  await client.query("update worker_processes set status='exited_without_terminal_result', stopped_at=now(), exit_code=1, metadata=coalesce(metadata,'{}'::jsonb) || $2::jsonb where worker_id=$1", [args.worker_id, JSON.stringify({ fallback_outbox: runtimePathRelative(outbox.file), selected_folder_fallback_outbox: outbox.payload.artifacts?.[1], selected_folder_log: outbox.payload.artifacts?.[2] })])
}

async function markExit(client, claimInfo, code, terminalFound) {
  await client.query("update worker_processes set status=$2, stopped_at=now(), exit_code=$3 where worker_id=$1 and status in ('supervisor_spawned','running','exited_without_terminal_result')", [args.worker_id, terminalFound ? "stopped" : "exited_without_terminal_result", code])
  await client.query("update handoffs set lifecycle_status=case when $2::boolean then 'processed' else lifecycle_status end, completed_at=case when $2::boolean then now() else completed_at end where task_id=$1 and lifecycle_status='claimed'", [args.task_id, terminalFound])
  if (!terminalFound) {
    const outbox = await writeFallbackBlockerOutbox(claimInfo, `worker process exited without terminal result exit_code=${code}`)
    await markMissingHandoffFailure(client, claimInfo, null, `worker process exited without terminal result exit_code=${code}; fallback_outbox=${runtimePathRelative(outbox.file)}`)
  }
}

async function markSpawnFailure(client, claimInfo, logs, message) {
  await appendSupervisorFailure(logs, message)
  await client.query("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, bounded_logs, recommended_strategy, artifacts) select $1, run_id, task_id, attempt, 'dependency_unavailable', $2, heartbeat_at, $3, 'configure CODEFACTORY_OPENCODE_WORKER_COMMAND or ensure opencode is on daemon PATH', '[]'::jsonb from tasks where task_id=$4 on conflict do nothing", [`failure-${args.task_id}-${Date.now()}`, message, message, args.task_id])
  await releaseLocks(client, args.task_id, claimInfo.claim_id, claimInfo.session_id)
  await client.query("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', jsonb_build_object('failure_class','dependency_unavailable','summary',$2::text)) where task_id=$1 and claim_id=$3", [args.task_id, message, claimInfo.claim_id])
  await client.query("update worker_processes set status='spawn_failed', stopped_at=now(), exit_code=1, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{spawn_error}', to_jsonb($2::text)) where worker_id=$1", [args.worker_id, message])
}

async function hasTerminalResult(client) {
  const result = await client.query("select status from tasks where task_id=$1", [args.task_id])
  return ["handoff", "review", "done", "blocked", "failed", "cancelled"].includes(result.rows[0]?.status)
}

async function main() {
  if (!args.task_id || !args.role || !args.worker_id) throw new Error("--task_id, --role, and --worker_id are required")
  const client = new Client({ connectionString })
  await client.connect()
  if (!args.run_id) {
    const runResult = await client.query("select run_id from tasks where task_id=$1", [args.task_id])
    refreshRuntimeRoot(runResult.rows[0]?.run_id)
  }
  const logs = await openLogStreams()
  await appendSupervisorInfo(logs, `started supervisor pid=${process.pid} task=${args.task_id} role=${args.role}`)
  await appendSupervisorInfo(logs, `root=${root}`)
  await appendSupervisorInfo(logs, `worker_cwd=${workerCwd}`)
  await appendSupervisorInfo(logs, `prompt_file=${resolvePromptFile(args.prompt_file)}`)
  const claimInfo = await claim(client)
  await appendSupervisorInfo(logs, `claimed task attempt=${claimInfo.attempt} claim_id=${claimInfo.claim_id} session_id=${claimInfo.session_id}`)
  await appendSupervisorInfo(logs, `startup_receipt=${await writeStartupReceipt(claimInfo)}`)
  await appendClaimContext(claimInfo)
  const deterministicOutbox = await writeDeterministicRouteOutbox(claimInfo, logs)
  if (deterministicOutbox) {
    await heartbeat(client, claimInfo, process.pid)
    const handled = await handleWorkerOutbox(client, claimInfo, deterministicOutbox)
    await appendSupervisorInfo(logs, `worker_outbox=${handled}`)
    const terminalFound = await hasTerminalResult(client)
    await appendSupervisorInfo(logs, `terminal_result=${terminalFound}`)
    await markExit(client, claimInfo, 0, handled || terminalFound)
    await logs.stdout.close()
    await logs.stderr.close()
    await logs.chat.close()
    await client.end()
    process.exit(0)
  }
  const argv = splitTemplate(launcherTemplate)
  await appendSupervisorInfo(logs, `launcher=${JSON.stringify(argv || [])}`)
  if (rawLauncherTemplate !== launcherTemplate) await appendSupervisorInfo(logs, `launcher sanitized from ${JSON.stringify(rawLauncherTemplate)} to ${JSON.stringify(launcherTemplate)}`)
  let child = null
  const cwdStat = await fs.stat(workerCwd).catch(() => null)
  if (!cwdStat?.isDirectory()) {
    const message = `selected_folder does not exist or is not a directory: ${workerCwd}`
    await appendSupervisorFailure(logs, message)
    await client.query("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, bounded_logs, recommended_strategy, artifacts) select $1, run_id, task_id, attempt, 'path_denied', $2, heartbeat_at, $3, 'fix selected_folder and re-enqueue from Visioner/start cwd', '[]'::jsonb from tasks where task_id=$4 on conflict do nothing", [`failure-${args.task_id}-${Date.now()}`, message, message, args.task_id])
    await client.query("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', jsonb_build_object('failure_class','path_denied','summary',$2::text)) where task_id=$1 and claim_id=$3", [args.task_id, message, claimInfo.claim_id])
    await client.query("update worker_processes set status='spawn_failed', stopped_at=now(), exit_code=1, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{spawn_error}', to_jsonb($2::text)) where worker_id=$1", [args.worker_id, message])
    await logs.stdout.close()
    await logs.stderr.close()
    await logs.chat.close()
    await client.end()
    process.exit(1)
  }
  if (argv) {
    await appendSupervisorInfo(logs, "child spawn requested")
    const command = spawnCommand(argv)
    child = spawn(command.command, command.args, { cwd: workerCwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    installShutdownHandlers(child, logs)
    child.stdout?.pipe(logs.stdout)
    child.stderr?.pipe(logs.stderr)
    mirrorStdoutToChat(child, logs)
    watchChildOutput(child, client, claimInfo)
  }
  if (child) {
    const spawnError = await new Promise((resolve) => {
      let settled = false
      child.once("error", (error) => { if (!settled) { settled = true; resolve(error) } })
      child.once("spawn", () => { if (!settled) { settled = true; resolve(null) } })
      setTimeout(() => { if (!settled) { settled = true; resolve(new Error(`spawn did not settle within ${spawnSettleMs}ms`)) } }, spawnSettleMs)
    })
    if (spawnError) {
      await markSpawnFailure(client, claimInfo, logs, `spawn error: ${spawnError.message}`)
      await logs.stdout.close()
      await logs.stderr.close()
      await logs.chat.close()
      await client.end()
      process.exit(1)
    }
    await appendSupervisorInfo(logs, `child spawn success pid=${child.pid}`)
  }
  await heartbeat(client, claimInfo, child?.pid)
  await appendSupervisorInfo(logs, `heartbeat started interval_ms=${heartbeatMs} lease_seconds=${leaseSeconds}`)
  const outboxState = { value: false, processing: false, logs }
  const outboxTimer = startOutboxWatcher(client, claimInfo, child, outboxState)
  const timer = setInterval(() => heartbeat(client, claimInfo, child?.pid).catch(() => { clearInterval(timer); killChildProcessTree(child) }), heartbeatMs)
  const code = child ? await new Promise((resolve) => child.on("exit", (exitCode) => resolve(exitCode ?? 0))) : 0
  await appendSupervisorInfo(logs, `child exited code=${code}`)
  clearInterval(timer)
  if (outboxTimer) clearInterval(outboxTimer)
  while (outboxState.processing) await new Promise((resolve) => setTimeout(resolve, 100))
  const outbox = outboxState.value ? null : await readWorkerOutbox()
  let outboxHandled = outboxState.value
  if (!outboxHandled) {
    try {
      outboxHandled = await handleWorkerOutbox(client, claimInfo, outbox)
    } catch (error) {
      await markOutboxFailure(client, claimInfo, logs, error.message)
      outboxHandled = true
    }
  }
  await appendSupervisorInfo(logs, `worker_outbox=${outboxHandled}`)
  await heartbeat(client, claimInfo, child?.pid).catch((error) => appendSupervisorFailure(logs, `heartbeat skipped: ${error.message}`))
  const terminalFound = await hasTerminalResult(client)
  await appendSupervisorInfo(logs, `terminal_result=${terminalFound}`)
  await markExit(client, claimInfo, code, outboxHandled || terminalFound)
  await logs.stdout.close()
  await logs.stderr.close()
  await logs.chat.close()
  await client.end()
  process.exit(code)
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
