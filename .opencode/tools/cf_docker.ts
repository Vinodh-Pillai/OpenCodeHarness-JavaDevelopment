import { tool } from "@opencode-ai/plugin"
import { platformCommand, runProcess } from "./lib/cf_process"

function denyDangerous(args: string[]) {
  if (args.includes("--volumes")) throw new Error(`Denied dangerous Docker command: ${args.join(" ")}`)
  if (args[1] === "system" && args[2] === "prune") throw new Error(`Denied dangerous Docker command: ${args.join(" ")}`)
  if (args[1] === "rm" && args.includes("-f")) throw new Error(`Denied dangerous Docker command: ${args.join(" ")}`)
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
    throw new Error(`${agentRole} must delegate execution to release-agent: cf_docker_build, cf_docker_compose_up`)
  }
}

function getAgentRoleFromContext(context: any): string {
  return context?.session?.agent || context?.role || "unknown"
}

export const build = tool({
  description: "Build a Docker image for local/dev validation only.",
  args: {
    dockerfile: tool.schema.string().default("Dockerfile"),
    tag: tool.schema.string().describe("Image tag, e.g. codefactory/app:dev"),
    context_path: tool.schema.string().default("."),
  },
  async execute(args, context) {
    const cmd = [platformCommand("docker"), "build", "-f", args.dockerfile, "-t", args.tag, args.context_path]
    denyDangerous(cmd)
    assertNonPlanningRole(getAgentRoleFromContext(context))
    return await runProcess(cmd, "Command failed")
  },
})

export const compose_up = tool({
  description: "Start local Docker Compose stack for validation.",
  args: {
    compose_file: tool.schema.string().default("docker-compose.yml"),
    service: tool.schema.string().optional(),
  },
  async execute(args, context) {
    const cmd = [platformCommand("docker"), "compose", "-f", args.compose_file, "up", "-d"]
    if (args.service) cmd.push(args.service)
    denyDangerous(cmd)
    assertNonPlanningRole(getAgentRoleFromContext(context))
    return await runProcess(cmd, "Command failed")
  },
})

export const health_check = tool({
  description: "Run HTTP health check against a local/dev endpoint.",
  args: {
    url: tool.schema.string().describe("Health URL, e.g. http://localhost:8080/health"),
  },
  async execute(args, context) {
    const res = await fetch(args.url)
    const text = await res.text()
    if (!res.ok) throw new Error(`Health check failed ${res.status}: ${text}`)
    return `PASS ${res.status}: ${text.slice(0, 1000)}`
  },
})
