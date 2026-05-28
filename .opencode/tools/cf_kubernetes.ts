import { tool } from "@opencode-ai/plugin"
import { platformCommand, runProcess, runRequired } from "./lib/cf_process"

function assertDevNamespace(namespace: string) {
  const allowed = (process.env.CODEFACTORY_K8S_ALLOWED_NAMESPACES || "dev,local,codefactory-dev").split(",").map(x => x.trim())
  if (!allowed.includes(namespace)) throw new Error(`Denied namespace '${namespace}'. Allowed: ${allowed.join(", ")}`)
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
    throw new Error(`${agentRole} must delegate execution to release-agent: cf_kubernetes_diff, cf_kubernetes_apply_dev, cf_kubernetes_rollout_status, cf_kubernetes_logs`)
  }
}

function getAgentRoleFromContext(context: any): string {
  return context?.session?.agent || context?.role || "unknown"
}

function assertManifestPath(input: string) {
  if (!input || input.includes("..") || /^[a-zA-Z]:[\\/]/.test(input) || input.startsWith("/") || input.startsWith("\\\\")) throw new Error("Manifest path must be project-relative")
  return input.replace(/\\/g, "/")
}

async function preflightSingletonManifest(manifestPath: string) {
  const service = manifestPath === "codefactory-platform/kubernetes/postgres-dev.yaml" ? "postgres" : manifestPath === "codefactory-platform/kubernetes/redis-dev.yaml" ? "redis" : ""
  if (!service) return { apply_allowed: true }
  const output = await runRequired([platformCommand("node"), "tools/preflight_kubernetes_singleton.js", service], "Kubernetes singleton preflight")
  return JSON.parse(output || "{}")
}

export const diff = tool({
  description: "Run kubectl diff in an allowed dev namespace.",
  args: {
    manifest_path: tool.schema.string(),
    namespace: tool.schema.string().default("codefactory-dev"),
  },
  async execute(args, context) {
    assertDevNamespace(args.namespace)
    assertNonPlanningRole(getAgentRoleFromContext(context))
    return await runProcess([platformCommand("kubectl"), "diff", "-n", args.namespace, "-f", assertManifestPath(args.manifest_path)])
  },
})

export const apply_dev = tool({
  description: "Apply Kubernetes manifests to an allowed dev namespace only. Requires OpenCode permission approval.",
  args: {
    manifest_path: tool.schema.string(),
    namespace: tool.schema.string().default("codefactory-dev"),
  },
  async execute(args, context) {
    assertDevNamespace(args.namespace)
    assertNonPlanningRole(getAgentRoleFromContext(context))
    const manifestPath = assertManifestPath(args.manifest_path)
    const preflight = await preflightSingletonManifest(manifestPath)
    if (preflight.apply_allowed === false) return { code: 0, stdout: JSON.stringify(preflight, null, 2), stderr: "" }
    return await runProcess([platformCommand("kubectl"), "apply", "-n", args.namespace, "-f", manifestPath])
  },
})

export const rollout_status = tool({
  description: "Check rollout status for a deployment in allowed dev namespace.",
  args: {
    deployment: tool.schema.string(),
    namespace: tool.schema.string().default("codefactory-dev"),
  },
  async execute(args, context) {
    assertDevNamespace(args.namespace)
    assertNonPlanningRole(getAgentRoleFromContext(context))
    return await runProcess([platformCommand("kubectl"), "rollout", "status", `deployment/${args.deployment}`, "-n", args.namespace, "--timeout=180s"])
  },
})

export const logs = tool({
  description: "Fetch logs from a deployment/pod in allowed dev namespace.",
  args: {
    selector: tool.schema.string().describe("Example: app=my-service"),
    namespace: tool.schema.string().default("codefactory-dev"),
    tail: tool.schema.number().default(200),
  },
  async execute(args, context) {
    assertDevNamespace(args.namespace)
    assertNonPlanningRole(getAgentRoleFromContext(context))
    return await runProcess([platformCommand("kubectl"), "logs", "-n", args.namespace, "-l", args.selector, `--tail=${args.tail}`])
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
