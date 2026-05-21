const planningRoles = new Set([
  "visioner",
  "primary-planner",
  "principal-product-owner",
  "principal-planner",
  "pir-initiator",
  "product-owner",
  "interactive-agent",
  "runtime-maintainer",
])

const allowedTaskTargets = {
  "visioner": ["primary-planner"],
  "primary-planner": ["principal-product-owner"],
  "principal-product-owner": ["principal-planner"],
  "principal-planner": ["principal-engineer"],
  "principal-engineer": ["principal-planner", "pir-initiator", "staff-engineer", "security-reviewer", "database-reviewer", "integration-agent", "release-agent"],
  "pir-initiator": ["product-owner", "runtime-maintainer"],
  "product-owner": ["staff-engineer", "principal-product-owner", "principal-engineer"],
  "staff-engineer": ["product-owner", "principal-engineer", "developer", "code-reviewer"],
  "developer": ["staff-engineer", "code-reviewer", "tester", "ui-tester"],
  "tester": ["developer", "ui-tester", "product-owner", "test-lead"],
  "ui-tester": ["developer", "product-owner", "test-lead"],
  "e2e-runner": ["tester", "developer", "test-lead"],
  "test-lead": ["product-owner", "tester", "ui-tester", "developer"],
  "security-reviewer": ["principal-engineer", "staff-engineer", "developer"],
  "database-reviewer": ["principal-engineer", "staff-engineer", "developer"],
  "integration-agent": ["principal-engineer", "staff-engineer", "developer"],
  "release-agent": ["principal-engineer", "runtime-maintainer"],
  "runtime-maintainer": ["primary-planner", "pir-initiator", "product-owner", "interactive-agent"],
  "interactive-agent": ["primary-planner", "principal-product-owner", "principal-planner", "principal-engineer", "product-owner", "staff-engineer"],
}

const executionPatterns = [
  /\bgradle(?:\.bat)?\s+(?:test|check|build|bootRun|bootJar)\b/i,
  /\b(\.|npm|pnpm|yarn|bun)\s+(test|run\s+(?:test|build))\b/i,
  /\bpnpx\s+(test|build|check|serve)\b/i,
  /\bdocker\s+(?:build|compose\s+(?:up|build|config)|login|system\s+prune)\b/i,
  /\bkubectl\s+(?:apply|delete|rollout|diff|exec|port-forward| expose)\b/i,
  /\b(npx\s+)?playwright\s+(?:test|codegen|show-trace|debug)\b/i,
  /\bpytest\b/i,
  /\bsyft\b/i,
  /\btrivy\b/i,
]

const absolutePathPatterns = [
  /(^|[\s"'`])(?:[A-Za-z]:[\\/])/, 
  /(^|[\s"'`])(?:\\\\|\/\/)[^\s"'`]+/,
  /(^|[\s"'`])~(?:[\\/]|\b)/,
  /(^|[\s"'`])\/(?:Users|home|etc|var|tmp|opt|root|mnt|Volumes)\b/,
]

const shellWrapperPatterns = [
  /\bbash\s+-lc\b/i,
  /\bsh\s+-c\b/i,
  /\bcmd(?:\.exe)?\s+\/c\b/i,
  /\bpowershell(?:\.exe)?\s+(?:-NoProfile\s+)?(?:-Command|-EncodedCommand)\b/i,
  /\bpwsh(?:\.exe)?\s+(?:-NoProfile\s+)?(?:-Command|-EncodedCommand)\b/i,
]

const shellCompositionPatterns = [
  /\s&&\s|\s\|\|\s|\s;\s|\s\|\s|>\s|<\s|`|\$\(/,
  /\b(?:cd|Set-Location)\b/i,
]

const forbiddenUtilityPatterns = [
  /\bmkdir\s+-p\b/i,
  /\brm\s+-rf\b/i,
  /\b(?:cp|mv|find|grep|sed|cat)\b/i,
]

const secretLeakPatterns = [
  /\b[A-Za-z_][A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASS|API[_-]?KEY|PRIVATE[_-]?KEY)\s*[=:]\s*[^\s"']+/i,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/i,
  /\b(?:Authorization|X-Api-Key)\s*:\s*(?:Bearer\s+)?[A-Za-z0-9._~+\/-]+/i,
]

function toolName(input) {
  return String(input.tool || input.name || "").toLowerCase()
}

function assertProjectRelativeText(text, label) {
  if (!text) return
  if (absolutePathPatterns.some((pattern) => pattern.test(text))) {
    throw new Error(`CodeFactorySafetyNet blocked absolute/home/UNC path in ${label}; use project-relative paths or a consensus external-path artifact`)
  }
  if (/(^|[\\/])\.\.(?:[\\/]|$)/.test(text)) {
    throw new Error(`CodeFactorySafetyNet blocked path traversal in ${label}`)
  }
}

function assertProjectRelativeArgs(value, label) {
  if (typeof value === "string") return assertProjectRelativeText(value, label)
  if (Array.isArray(value)) return value.forEach((item, index) => assertProjectRelativeArgs(item, `${label}[${index}]`))
  if (!value || typeof value !== "object") return
  for (const [key, item] of Object.entries(value)) {
    if (/path|scope|folder|evidence|artifact|handoff|prompt|dependency|output/i.test(key)) {
      assertProjectRelativeArgs(item, `${label}.${key}`)
    }
  }
}

function assertChildHandoffInstruction(prompt, target, agentRole) {
  if (!prompt || target === agentRole && /same-role shard|shard_id|no_downstream_handoff/i.test(prompt)) return
  if (!/(cf_run_matrix_record_handoff_and_start|parent-return handoff|handoff file|handoff_path)/i.test(prompt)) {
    throw new Error("CodeFactorySafetyNet blocked child spawn: prompt must require the child to create a parent-return handoff file before stopping")
  }
}

export const CodeFactorySafetyNet = async () => {
  const dangerous = [
    /rm\s+-rf\s+\//i,
    /rm\s+-rf/i,
    /kubectl\s+delete/i,
    /kubectl\s+apply.*-n\s+(prod|production|default)\b/i,
    /kubectl\s+(?:exec|cp|port-forward)\b/i,
    /docker\s+login/i,
    /docker\s+(?:system\s+)?prune\b/i,
    /git\s+push\s+--force/i,
    /git\s+reset\s+--hard/i,
    /git\s+clean\s+-fdx/i,
    /git\s+checkout\s+--/i,
    /Remove-Item\b.*\b-Recurse\b.*\b-Force\b/i,
    /Clear-Content\b/i,
    /\b(?:Invoke-WebRequest|Invoke-RestMethod|curl|wget)\b.*\b(?:169\.254\.169\.254|169\.254\.170\.2|metadata\.google\.internal)\b/i,
    /\b(?:icacls|takeown|reg)\b/i,
    /New-Item\b.*\b(?:Junction|SymbolicLink)\b/i,
  ]

  return {
    "tool.execute.before": async (input, output) => {
      const args = output.args || {}
      const command = args.command || JSON.stringify(args)
      const name = toolName(input)
      const agentRole = input.session?.agent || input.role || "unknown"

      if (name === "task" || name.endsWith(".task")) {
        const target = args.subagent_type || args.agent || "unknown"
        const prompt = String(args.prompt || "")
        assertProjectRelativeText(prompt, "task prompt")
        const isShard = /same-role shard|shard_id|no_downstream_handoff/i.test(prompt)
        assertChildHandoffInstruction(prompt, target, agentRole)
        if (isShard && target !== agentRole) {
          throw new Error(`CodeFactorySafetyNet blocked shard delegation: shard children must use same role ${agentRole}, requested ${target}`)
        }
        const allowed = allowedTaskTargets[agentRole] || []
        if (!allowed.includes(target)) {
          throw new Error(`CodeFactorySafetyNet blocked invalid Task delegation: ${agentRole} may launch only [${allowed.join(", ")}], requested ${target}`)
        }
      }

      if (name === "cf_run_matrix_record_shard_result" || name === "cf_run_matrix_create_shard" || name === "cf_run_matrix_create_shard_and_start" || name === "cf_run_matrix_rollup_shards") {
        const role = args.agent || agentRole
        if (args.agent && args.agent !== agentRole) throw new Error(`CodeFactorySafetyNet blocked shard operation: ${agentRole} cannot act as ${args.agent}`)
        if (["visioner", "pir-initiator", "interactive-agent"].includes(role)) throw new Error(`${role} may not create same-role shards`)
        assertProjectRelativeArgs(args, name)
      }

      if (name === "cf_orchestrator_evaluate_transition" || name === "cf_run_matrix_record_handoff_and_start" || name === "cf_runtime_enqueue_task") {
        const from = args.from_role || args.from_agent || args.actor_role || agentRole
        const to = args.to_role || args.to_agent
        const allowed = allowedTaskTargets[from] || []
        if (to && !allowed.includes(to)) {
          throw new Error(`CodeFactorySafetyNet blocked invalid handoff route: ${from} may hand off only to [${allowed.join(", ")}], requested ${to}`)
        }
        if (name !== "cf_orchestrator_evaluate_transition") {
          const combined = `${args.summary || ""}\n${args.required_action || ""}`
          if (!/spawn_required:\s*(true|false)/i.test(combined)) {
            throw new Error("CodeFactorySafetyNet blocked handoff: summary or required_action must include spawn_required: true|false")
          }
          if (name === "cf_runtime_enqueue_task" && (args.started === true || args.to_status === "running")) {
            throw new Error("CodeFactorySafetyNet blocked scheduler enqueue: parent may not set started/running; receiver claim is required")
          }
        }
        assertProjectRelativeArgs(args, name)
      }

      if (name === "bash" || name.startsWith("cf_kubernetes")) {
        if (shellWrapperPatterns.some((r) => r.test(command))) {
          throw new Error(`CodeFactorySafetyNet blocked shell wrapper command: ${command}`)
        }
        if (shellCompositionPatterns.some((r) => r.test(command))) {
          throw new Error(`CodeFactorySafetyNet blocked shell composition/cd command: ${command}`)
        }
        if (forbiddenUtilityPatterns.some((r) => r.test(command))) {
          throw new Error(`CodeFactorySafetyNet blocked platform utility command: ${command}`)
        }
        if (dangerous.some((r) => r.test(command))) {
          throw new Error(`CodeFactorySafetyNet blocked dangerous command/tool call: ${command}`)
        }
      }

      if (planningRoles.has(agentRole)) {
        if (executionPatterns.some((r) => r.test(command))) {
          throw new Error(`${agentRole} must delegate execution to developer/tester/release-agent: ${command}`)
        }
      }
    },

    "tool.execute.after": async () => {},
  }
}
