import { tool } from "@opencode-ai/plugin"
import { runRequired } from "./lib/cf_process"

function assertDockerPath(input: string) {
  if (!input || input.includes("..") || /^[a-zA-Z]:[\\/]/.test(input) || input.startsWith("/")) throw new Error("Docker paths must be project-relative")
  return input
}

export const build = tool({
  description: "Build a Docker image for local/dev validation only.",
  args: {
    dockerfile: tool.schema.string().default("Dockerfile"),
    tag: tool.schema.string().describe("Image tag, e.g. codefactory/app:dev"),
    context_path: tool.schema.string().default("."),
  },
  async execute(args) {
    return await runRequired(["docker", "build", "-f", assertDockerPath(args.dockerfile), "-t", args.tag, assertDockerPath(args.context_path)], "Docker command")
  },
})

export const compose_up = tool({
  description: "Start local Docker Compose stack for validation.",
  args: {
    compose_file: tool.schema.string().default("docker-compose.yml"),
    service: tool.schema.string().optional(),
  },
  async execute(args) {
    const command = ["docker", "compose", "-f", assertDockerPath(args.compose_file), "up", "-d"]
    if (args.service) command.push(args.service)
    return await runRequired(command, "Docker compose command")
  },
})

export const health_check = tool({
  description: "Run HTTP health check against a local/dev endpoint.",
  args: {
    url: tool.schema.string().describe("Health URL, e.g. http://localhost:8080/health"),
  },
  async execute(args) {
    const res = await fetch(args.url)
    const text = await res.text()
    if (!res.ok) throw new Error(`Health check failed ${res.status}: ${text}`)
    return `PASS ${res.status}: ${text.slice(0, 1000)}`
  },
})
