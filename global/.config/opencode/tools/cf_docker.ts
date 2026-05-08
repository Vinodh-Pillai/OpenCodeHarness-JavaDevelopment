import { tool } from "@opencode-ai/plugin"

async function run(command: string) {
  const proc = Bun.spawn(["bash", "-lc", command], { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`Command failed (${code})\n${stdout}\n${stderr}`)
  return `${stdout}\n${stderr}`.trim()
}

function denyDangerous(cmd: string) {
  const deny = [/docker\s+system\s+prune/i, /docker\s+rm\s+-f\s+\$\(/i, /--volumes/i]
  if (deny.some(r => r.test(cmd))) throw new Error(`Denied dangerous Docker command: ${cmd}`)
}

export const build = tool({
  description: "Build a Docker image for local/dev validation only.",
  args: {
    dockerfile: tool.schema.string().default("Dockerfile"),
    tag: tool.schema.string().describe("Image tag, e.g. codefactory/app:dev"),
    context_path: tool.schema.string().default("."),
  },
  async execute(args) {
    const cmd = `docker build -f ${args.dockerfile} -t ${args.tag} ${args.context_path}`
    denyDangerous(cmd)
    return await run(cmd)
  },
})

export const compose_up = tool({
  description: "Start local Docker Compose stack for validation.",
  args: {
    compose_file: tool.schema.string().default("docker-compose.yml"),
    service: tool.schema.string().optional(),
  },
  async execute(args) {
    const cmd = `docker compose -f ${args.compose_file} up -d ${args.service || ""}`.trim()
    denyDangerous(cmd)
    return await run(cmd)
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
