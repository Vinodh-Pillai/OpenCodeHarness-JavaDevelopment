import { tool } from "@opencode-ai/plugin"

const SECRET_PATH = /(^|\/)(\.env(\..*)?|credentials?|keys?|tokens?|\.aws|\.azure|\.gcp|browser-profiles?)(\/|$)/i
const EXTERNAL_PATH = /^(\.\.|~|[a-zA-Z]:\\|\\\\|\/)/
const APPLICATION_PATH = /^(src|app|apps|packages|services|code)\//
const HARNESS_PATH = /^(project\/\.opencode|project\/\.agent-runtime|project\/\.agent-dag|docs|tools|global\/\.config\/opencode|README\.md|AGENTS\.md)/
const FOREGROUND_DAEMON_MUTATION = /(?:^|\s)(?:python|py)(?:\.exe)?\s+codefactory-platform[\\/]backend[\\/]runtime_daemons\.py\s+(?:start|restart)(?:\s|$)/i
const INLINE_SCHEDULER_ENV = /CODEFACTORY_SCHEDULER_(?:GLOBAL_CONCURRENCY|MAX_SPAWN_PER_POLL|ROLE_CONCURRENCY)\s*=/i
const APP_WRITE_ROLES = new Set(["developer"])

function classifyTarget(target: string) {
  const normalized = target.replace(/\\/g, "/")
  if (SECRET_PATH.test(normalized)) return "secret"
  if (EXTERNAL_PATH.test(target) || normalized.includes("../")) return "external"
  if (HARNESS_PATH.test(normalized)) return "harness"
  if (APPLICATION_PATH.test(normalized)) return "application"
  return "unknown"
}

function scopeAllows(target: string, scopes: string[]) {
  const normalized = target.replace(/\\/g, "/")
  return scopes.some((scope) => {
    const canonical = scope.replace(/\\/g, "/")
    if (canonical.endsWith("/**")) return normalized.startsWith(canonical.slice(0, -3))
    return normalized === canonical
  })
}

function canWriteApplication(agentRole: string, approvalArtifact?: string) {
  if (APP_WRITE_ROLES.has(agentRole)) return true
  return Boolean(approvalArtifact)
}

export const evaluate = tool({
  description: "Evaluate CodeFactory runtime policy before a mutating operation. This is deterministic and deny-by-default.",
  args: {
    run_id: tool.schema.string(),
    task_id: tool.schema.string(),
    agent_role: tool.schema.string(),
    selected_folder: tool.schema.string(),
    operation: tool.schema.enum(["read", "write", "execute", "external_access", "secret_access", "docker", "kubernetes", "database", "kafka", "browser"]),
    target: tool.schema.string(),
    read_scope: tool.schema.array(tool.schema.string()).optional(),
    edit_scope: tool.schema.array(tool.schema.string()).optional(),
    execute_scope: tool.schema.array(tool.schema.string()).optional(),
    objective_type: tool.schema.enum(["harness", "application", "mixed"]).optional(),
    risk_level: tool.schema.enum(["low", "medium", "high"]),
    approval_artifact: tool.schema.string().optional(),
    environment: tool.schema.enum(["local", "dev", "shared", "prod", "unknown"]).optional(),
  },
  async execute(args) {
    const target_class = classifyTarget(args.target)
    const reasons: string[] = []

    if (!args.run_id || !args.task_id || !args.selected_folder) reasons.push("missing task context")
    if (target_class === "secret") reasons.push("secret paths require explicit registration and approval")
    if (target_class === "external") reasons.push("external or absolute paths are denied by default")
    if (args.objective_type === "harness" && target_class === "application") reasons.push("application edits are denied during harness-only objectives")
    if (args.operation === "write" && target_class === "application" && !canWriteApplication(args.agent_role, args.approval_artifact)) {
      reasons.push("application code writes require developer role or explicit approval artifact")
    }

    if (args.operation === "write" && !scopeAllows(args.target, args.edit_scope || [])) reasons.push("target is outside edit scope")
    if (args.operation === "read" && !scopeAllows(args.target, args.read_scope || [])) reasons.push("target is outside read scope")
    if (args.operation === "execute" && !scopeAllows(args.target, args.execute_scope || [])) reasons.push("command target is outside execute scope")

    if (args.operation === "execute" && FOREGROUND_DAEMON_MUTATION.test(args.target)) {
      reasons.push("foreground daemon start/restart is denied; on Windows use Start-Process -FilePath \"python\" -ArgumentList @('codefactory-platform/backend/runtime_daemons.py','start'|'restart') -WorkingDirectory <repo-root> -WindowStyle Hidden, then run status")
    }
    if (args.operation === "execute" && INLINE_SCHEDULER_ENV.test(args.target)) {
      reasons.push("inline scheduler concurrency environment assignment is denied; set daemon env through a scoped launcher/config and restart with the approved background daemon pattern")
    }

    const operational = ["docker", "kubernetes", "database", "kafka", "browser", "external_access"].includes(args.operation)
    if (operational && !["local", "dev"].includes(args.environment || "unknown")) reasons.push("operational mutation requires local/dev environment proof")
    if (operational && ["medium", "high"].includes(args.risk_level) && !args.approval_artifact) reasons.push("medium/high risk operational mutation requires approval artifact")

    const decision = reasons.length ? "deny" : "allow"
    return JSON.stringify({
      run_id: args.run_id,
      task_id: args.task_id,
      operation: args.operation,
      target: args.target,
      target_class,
      decision,
      reasons,
      policy_event_required: true,
    }, null, 2)
  },
})
