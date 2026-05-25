import { tool } from "@opencode-ai/plugin"
import { runBackgroundProcess, splitCommand } from "./lib/cf_process"

async function run(command: string) {
  return await runBackgroundProcess(splitCommand(command))
}

function assertSafeLocalCommand(command: string) {
  const allowed = /^(node tools\/(sync_harness_mirrors|validate_opencode_harness)\.js|npm|pnpm|yarn|bun|pytest|python -m pytest|python -m py_compile|python -m compileall|ruff|mypy|pyright|go test|go vet|cargo test|cargo clippy|gradle test|\.\/gradlew (test|check)|\.\\gradlew\.bat (test|check)|gradlew\.bat (test|check)|dotnet test|dotnet build|npx playwright|docker build|docker compose (config|build|up))\b/
  const denied = /(rm\s+-rf|git\s+reset\s+--hard|git\s+push\s+--force|docker\s+system\s+prune|docker\s+login|kubectl\s+(delete|apply)|\bcd\s+)/i
  if (!allowed.test(command) || denied.test(command)) {
    throw new Error(`Denied non-local or unsafe validation command: ${command}`)
  }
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
    throw new Error(`${agentRole} must delegate execution to developer/tester: cf_test_run_command, cf_test_validate_command`)
  }
}

function getAgentRoleFromContext(context: any): string {
  return context?.session?.agent || context?.role || "unknown"
}

export const run_command = tool({
  description: "Run an approved test command and return bounded output.",
  args: {
    command: tool.schema.string().describe("Test command only: npm test, pytest, ./gradlew test, .\\gradlew.bat test, gradle test, npx playwright test."),
  },
  async execute(args, context) {
    assertSafeLocalCommand(args.command)
    assertNonPlanningRole(getAgentRoleFromContext(context))
    return JSON.stringify(await run(args.command), null, 2)
  },
})

export const validate_command = tool({
  description: "Check whether a command is allowed for local sandbox validation. This tool does not execute the command.",
  args: {
    command: tool.schema.string(),
  },
  async execute(args, context) {
    assertSafeLocalCommand(args.command)
    assertNonPlanningRole(getAgentRoleFromContext(context))
    return JSON.stringify({ command: args.command, allowed: true }, null, 2)
  },
})
