import { tool } from "@opencode-ai/plugin"
import { runRequired } from "./lib/cf_process"

function assertDevNamespace(namespace: string) {
  const allowed = (process.env.CODEFACTORY_K8S_ALLOWED_NAMESPACES || "dev,local,codefactory-dev").split(",").map(x => x.trim())
  if (!allowed.includes(namespace)) throw new Error(`Denied namespace '${namespace}'. Allowed: ${allowed.join(", ")}`)
}

function assertManifestPath(input: string) {
  if (!input || input.includes("..") || /^[a-zA-Z]:[\\/]/.test(input) || input.startsWith("/")) throw new Error("Manifest path must be project-relative")
  return input
}

export const diff = tool({
  description: "Run kubectl diff in an allowed dev namespace.",
  args: {
    manifest_path: tool.schema.string(),
    namespace: tool.schema.string().default("codefactory-dev"),
  },
  async execute(args) {
    assertDevNamespace(args.namespace)
    return await runRequired(["kubectl", "diff", "-n", args.namespace, "-f", assertManifestPath(args.manifest_path)], "kubectl diff")
  },
})

export const apply_dev = tool({
  description: "Apply Kubernetes manifests to an allowed dev namespace only. Requires OpenCode permission approval.",
  args: {
    manifest_path: tool.schema.string(),
    namespace: tool.schema.string().default("codefactory-dev"),
  },
  async execute(args) {
    assertDevNamespace(args.namespace)
    return await runRequired(["kubectl", "apply", "-n", args.namespace, "-f", assertManifestPath(args.manifest_path)], "kubectl apply")
  },
})

export const rollout_status = tool({
  description: "Check rollout status for a deployment in allowed dev namespace.",
  args: {
    deployment: tool.schema.string(),
    namespace: tool.schema.string().default("codefactory-dev"),
  },
  async execute(args) {
    assertDevNamespace(args.namespace)
    return await runRequired(["kubectl", "rollout", "status", `deployment/${args.deployment}`, "-n", args.namespace, "--timeout=180s"], "kubectl rollout")
  },
})

export const logs = tool({
  description: "Fetch logs from a deployment/pod in allowed dev namespace.",
  args: {
    selector: tool.schema.string().describe("Example: app=my-service"),
    namespace: tool.schema.string().default("codefactory-dev"),
    tail: tool.schema.number().default(200),
  },
  async execute(args) {
    assertDevNamespace(args.namespace)
    return await runRequired(["kubectl", "logs", "-n", args.namespace, "-l", args.selector, `--tail=${args.tail}`], "kubectl logs")
  },
})

export const delete_resource = tool({
  description: "Always denied placeholder. Kubernetes delete is intentionally blocked.",
  args: {
    resource: tool.schema.string(),
    namespace: tool.schema.string(),
  },
  async execute() {
    throw new Error("Denied: Kubernetes delete is not permitted through CodeFactory tools.")
  },
})
