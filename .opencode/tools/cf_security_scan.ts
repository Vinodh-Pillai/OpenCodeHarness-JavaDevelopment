import { tool } from "@opencode-ai/plugin"

async function run(args: string[]) {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`security scan failed (${code})\n${stdout}\n${stderr}`)
  return `${stdout}\n${stderr}`.trim().slice(-12000)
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
  args: { path: tool.schema.string().default(".") },
  async execute(args, context) {
    if (args.path.includes("..")) throw new Error("Path traversal denied.")
    assertNonPlanningRole(getAgentRoleFromContext(context))
    return await run(["trivy", "fs", "--scanners", "vuln,secret,misconfig", args.path])
  },
})
export const syft_sbom = tool({
  description: "Generate Syft SBOM for local/dev source.",
  args: { path: tool.schema.string().default(".") },
  async execute(args, context) {
    if (args.path.includes("..")) throw new Error("Path traversal denied.")
    assertNonPlanningRole(getAgentRoleFromContext(context))
    return await run(["syft", args.path, "-o", "cyclonedx-json"])
  },
})
