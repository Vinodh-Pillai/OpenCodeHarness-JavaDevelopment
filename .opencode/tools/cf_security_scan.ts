import { tool } from "@opencode-ai/plugin"
import { requireHarnessPath } from "./lib/cf_path"
import { platformCommand, runProcess } from "./lib/cf_process"

function redactSecrets(input: string) {
  return input
    .replace(/(TOKEN|SECRET|PASSWORD|PASS|API[_-]?KEY|PRIVATE[_-]?KEY)(\s*[=:]\s*)[^\s"']+/gi, "$1$2[REDACTED]")
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/gi, "[REDACTED_PRIVATE_KEY]")
    .replace(/(Authorization\s*:\s*(?:Bearer\s+)?)[A-Za-z0-9._~+\/-]+/gi, "$1[REDACTED]")
}

async function run(args: string[]) {
  const result = await runProcess(args, { trimOutput: 12000 })
  const output = redactSecrets(`${result.stdout}\n${result.stderr}`.trim())
  if (result.code !== 0) throw new Error(`security scan failed (${result.code})\n${output}`)
  return output.slice(-12000)
}

function assertNonPlanningRole(agentRole: string) {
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
  if (planningRoles.has(agentRole)) {
    throw new Error(`${agentRole} must delegate execution to security-reviewer: cf_security_scan_trivy_fs, cf_security_scan_syft_sbom`)
  }
}

function getAgentRoleFromContext(context: any): string {
  return context?.session?.agent || context?.role || "unknown"
}

export const trivy_fs = tool({
  description: "Run Trivy filesystem scan for local/dev source.",
  args: { path: tool.schema.string().default("."), project_root: tool.schema.string().optional() },
  async execute(args, context) {
    assertNonPlanningRole(getAgentRoleFromContext(context))
    const scanPath = requireHarnessPath(args.path, args.project_root) || "."
    return await run([platformCommand("trivy"), "fs", "--scanners", "vuln,secret,misconfig", scanPath])
  },
})
export const syft_sbom = tool({
  description: "Generate Syft SBOM for local/dev source.",
  args: { path: tool.schema.string().default("."), project_root: tool.schema.string().optional() },
  async execute(args, context) {
    assertNonPlanningRole(getAgentRoleFromContext(context))
    const scanPath = requireHarnessPath(args.path, args.project_root) || "."
    return await run([platformCommand("syft"), scanPath, "-o", "cyclonedx-json"])
  },
})
