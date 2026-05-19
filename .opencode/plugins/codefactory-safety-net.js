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

export const CodeFactorySafetyNet = async () => {
  const dangerous = [
    /rm\s+-rf\s+\//i,
    /rm\s+-rf/i,
    /kubectl\s+delete/i,
    /kubectl\s+apply.*-n\s+(prod|production|default)\b/i,
    /docker\s+login/i,
    /docker\s+system\s+prune/i,
    /git\s+push\s+--force/i,
    /git\s+reset\s+--hard/i,
    /Set-Location\s+[A-Z]:\\/i,
    /cd\s+[A-Z]:\\/i,
  ]

  return {
    "tool.execute.before": async (input, output) => {
      const args = output.args || {}
      const command = args.command || JSON.stringify(args)
      const agentRole = input.session?.agent || input.role || "unknown"

      if (input.tool === "Task") {
        const target = args.subagent_type || args.agent || "unknown"
        const prompt = String(args.prompt || "")
        const isShard = /same-role shard|shard_id|no_downstream_handoff/i.test(prompt)
        if (isShard && target !== agentRole) {
          throw new Error(`CodeFactorySafetyNet blocked shard delegation: shard children must use same role ${agentRole}, requested ${target}`)
        }
        const allowed = allowedTaskTargets[agentRole] || []
        if (!allowed.includes(target)) {
          throw new Error(`CodeFactorySafetyNet blocked invalid Task delegation: ${agentRole} may launch only [${allowed.join(", ")}], requested ${target}`)
        }
      }

      if (input.tool === "cf_run_matrix_record_shard_result" || input.tool === "cf_run_matrix_create_shard" || input.tool === "cf_run_matrix_create_shard_and_start" || input.tool === "cf_run_matrix_rollup_shards") {
        const role = args.agent || agentRole
        if (args.agent && args.agent !== agentRole) throw new Error(`CodeFactorySafetyNet blocked shard operation: ${agentRole} cannot act as ${args.agent}`)
        if (["visioner", "pir-initiator", "interactive-agent"].includes(role)) throw new Error(`${role} may not create same-role shards`)
      }

      if (input.tool === "cf_orchestrator_evaluate_transition" || input.tool === "cf_run_matrix_record_handoff" || input.tool === "cf_run_matrix_record_handoff_and_start") {
        const from = args.from_role || args.from_agent || args.actor_role || agentRole
        const to = args.to_role || args.to_agent
        const allowed = allowedTaskTargets[from] || []
        if (to && !allowed.includes(to)) {
          throw new Error(`CodeFactorySafetyNet blocked invalid handoff route: ${from} may hand off only to [${allowed.join(", ")}], requested ${to}`)
        }
      }

      if (input.tool === "bash" || input.tool.startsWith("cf_kubernetes")) {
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
  }
}
