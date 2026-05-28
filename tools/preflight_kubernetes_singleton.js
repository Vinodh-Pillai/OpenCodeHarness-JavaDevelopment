const { spawnSync } = require("node:child_process")

const presets = {
  redis: { deployment: "codefactory-redis", selector: "app=codefactory-redis" },
  postgres: { deployment: "codefactory-postgres", selector: "app=codefactory-postgres" },
}

const service = process.argv[2] || process.env.CODEFACTORY_K8S_SINGLETON || ""
const preset = presets[service]
if (!preset) {
  console.error(JSON.stringify({ ok: false, message: "usage: node tools/preflight_kubernetes_singleton.js redis|postgres" }, null, 2))
  process.exit(2)
}

const namespace = process.env.CODEFACTORY_K8S_NAMESPACE || "codefactory-dev"
const deployment = process.env.CODEFACTORY_K8S_DEPLOYMENT || preset.deployment
const selector = process.env.CODEFACTORY_K8S_SELECTOR || preset.selector

function run(args) {
  const result = spawnSync("kubectl", args, { encoding: "utf8" })
  return { code: result.status ?? 1, stdout: result.stdout || "", stderr: result.stderr || "" }
}

function fail(message, details = {}) {
  console.error(JSON.stringify({ ok: false, service, namespace, deployment, selector, message, ...details }, null, 2))
  process.exit(2)
}

function noApply(message, details = {}) {
  console.log(JSON.stringify({ ok: true, apply_allowed: false, action: "no_op_existing_singleton", service, namespace, deployment, selector, message, ...details }, null, 2))
  process.exit(0)
}

const deploy = run(["get", "deployment", deployment, "-n", namespace, "-o", "json"])
if (deploy.code === 0) {
  const parsed = JSON.parse(deploy.stdout)
  const ready = Number(parsed.status?.readyReplicas || 0)
  const desired = Number(parsed.spec?.replicas || 0)
  if (desired !== 1) fail(`${service} deployment exists with invalid replica count; repair existing deployment before apply`, { ready_replicas: ready, desired_replicas: desired })
  noApply(`${service} deployment already exists; do not create another pod`, { ready_replicas: ready, desired_replicas: desired, available_replicas: Number(parsed.status?.availableReplicas || 0), unavailable_replicas: Number(parsed.status?.unavailableReplicas || 0) })
}

const pods = run(["get", "pods", "-n", namespace, "-l", selector, "-o", "json"])
if (pods.code === 0) {
  const parsed = JSON.parse(pods.stdout)
  const items = parsed.items || []
  if (items.length > 0) {
    noApply(`${service} pods already exist; inspect or repair existing resources instead of applying another manifest`, { pod_count: items.length, pods: items.map((item) => ({ name: item.metadata?.name, phase: item.status?.phase, ready: (item.status?.containerStatuses || []).every((container) => container.ready) })) })
  }
}

console.log(JSON.stringify({ ok: true, apply_allowed: true, service, namespace, deployment, selector, message: `no existing ${service} deployment or pods found; manifest apply may proceed through release-agent only` }, null, 2))
