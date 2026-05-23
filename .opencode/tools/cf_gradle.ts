import { tool } from "@opencode-ai/plugin"
import { gradleWrapperCommand, runBackgroundProcess } from "./lib/cf_process"

function moduleDir(module_path: string) {
  if (module_path.includes("..") || module_path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(module_path)) throw new Error("Use a project-relative module path.")
  return module_path && module_path !== "." ? module_path : "."
}

async function runGradle(module_path: string, args: string[]) {
  const cwd = moduleDir(module_path)
  return await runBackgroundProcess([await gradleWrapperCommand(cwd), ...args], { cwd, timeoutMs: 120000, trimOutput: 12000 })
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
    throw new Error(`${agentRole} must delegate execution to developer/tester: cf_gradle_test, cf_gradle_check`)
  }
}

function getAgentRoleFromContext(context: any): string {
  return context?.session?.agent || context?.role || "unknown"
}

function createGradleTool(name: string, description: string, argsArg: string[]) {
  return tool({
    description,
    args: { module_path: tool.schema.string().default(".") },
    async execute(args, context) {
      assertNonPlanningRole(getAgentRoleFromContext(context))
      return await runGradle(args.module_path, [argsArg])
    },
  })
}

export const test = createGradleTool("test", "Run Gradle tests for a project-relative module.", "test")

export const check = createGradleTool("check", "Run Gradle check for a project-relative module.", "check")

export const dependencies = tool({
  description: "Run Gradle dependency report for a project-relative module.",
  args: { module_path: tool.schema.string().default("."), configuration: tool.schema.string().default("runtimeClasspath") },
  async execute(args, context) {
    assertNonPlanningRole(getAgentRoleFromContext(context))
    return await runGradle(args.module_path, ["dependencies", "--configuration", args.configuration])
  },
})

export const boot_run_dry_check = tool({
  description: "List Gradle Spring Boot tasks without starting the app.",
  args: { module_path: tool.schema.string().default(".") },
  async execute(args, context) {
    const agentRole = getAgentRoleFromContext(context)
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
      throw new Error(`${agentRole} must delegate to developer for build inspection: cf_gradle_boot_run_dry_check`)
    }
    return await runGradle(args.module_path, ["tasks", "--group", "application"])
  },
})
