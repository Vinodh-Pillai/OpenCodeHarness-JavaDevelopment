import { tool } from "@opencode-ai/plugin"

async function run(args: string[]) {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`kubectl failed (${code})\n${stdout}\n${stderr}`)
  return `${stdout}\n${stderr}`.trim().slice(-12000)
}

function assertNamespace(namespace: string) {
  const allowed = (process.env.CODEFACTORY_K8S_ALLOWED_NAMESPACES || "dev,local,codefactory-dev").split(",").map((x) => x.trim())
  if (!allowed.includes(namespace)) throw new Error(`Denied namespace '${namespace}'. Allowed: ${allowed.join(", ")}`)
}

export const get_resources = tool({
  description: "Read Kubernetes resources in an allowed namespace.",
  args: { resource: tool.schema.string().default("pods"), namespace: tool.schema.string().default("codefactory-dev") },
  async execute(args) {
    assertNamespace(args.namespace)
    return await run(["kubectl", "get", args.resource, "-n", args.namespace, "-o", "wide"])
  },
})

export const describe_resource = tool({
  description: "Describe a Kubernetes resource in an allowed namespace.",
  args: { resource: tool.schema.string(), name: tool.schema.string(), namespace: tool.schema.string().default("codefactory-dev") },
  async execute(args) {
    assertNamespace(args.namespace)
    return await run(["kubectl", "describe", args.resource, args.name, "-n", args.namespace])
  },
})

export const logs = tool({
  description: "Read Kubernetes logs in an allowed namespace.",
  args: { selector: tool.schema.string(), namespace: tool.schema.string().default("codefactory-dev"), tail: tool.schema.number().default(200) },
  async execute(args) {
    assertNamespace(args.namespace)
    return await run(["kubectl", "logs", "-n", args.namespace, "-l", args.selector, `--tail=${args.tail}`])
  },
})

export const events = tool({
  description: "Read Kubernetes events in an allowed namespace.",
  args: { namespace: tool.schema.string().default("codefactory-dev") },
  async execute(args) {
    assertNamespace(args.namespace)
    return await run(["kubectl", "get", "events", "-n", args.namespace, "--sort-by=.lastTimestamp"])
  },
})
