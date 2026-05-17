import { tool } from "@opencode-ai/plugin"
import { requireHarnessPath } from "./lib/cf_path"
import { platformCommand, runProcess } from "./lib/cf_process"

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
    throw new Error(`${agentRole} must delegate execution to integration-agent: cf_openapi_validate`)
  }
}

function getAgentRoleFromContext(context: any): string {
  return context?.session?.agent || context?.role || "unknown"
}

export const validate = tool({
  description: "Validate an OpenAPI contract with npx swagger-cli when available.",
  args: { spec_path: tool.schema.string(), project_root: tool.schema.string().optional() },
  async execute(args, context) {
    assertNonPlanningRole(getAgentRoleFromContext(context))
    const spec = requireHarnessPath(args.spec_path, args.project_root)
    return await runProcess([platformCommand("npx"), "--yes", "@apidevtools/swagger-cli", "validate", spec], "OpenAPI command failed")
  },
})

export const summarize_contract = tool({
  description: "Return a bounded textual summary of an OpenAPI file for contract review.",
  args: { spec_path: tool.schema.string(), project_root: tool.schema.string().optional() },
  async execute(args, context) {
    assertNonPlanningRole(getAgentRoleFromContext(context))
    const spec = requireHarnessPath(args.spec_path, args.project_root)
    const text = await Bun.file(spec).text()
    const paths = Array.from(text.matchAll(/^\s{2}([/][^:]+):/gm)).map((m) => m[1]).slice(0, 100)
    return JSON.stringify({ spec, path_count: paths.length, sample_paths: paths }, null, 2)
  },
})
