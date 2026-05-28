const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "..")

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8")
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const schema = read("codefactory-platform/backend/schema.sql")
const app = read("codefactory-platform/backend/app.py")
const scheduler = read("codefactory-platform/backend/scheduler_daemon.js")
const supervisor = read("codefactory-platform/backend/worker_supervisor.js")
const redis = read("codefactory-platform/backend/redis_accelerator.js")
const runtimeTool = read(".opencode/tools/cf_runtime.ts")

assert(schema.includes("max_retries integer not null default 10"), "tasks.max_retries must default to 10")
assert(!schema.includes("selected_folder text not null default '.'"), "tasks.selected_folder must not persist '.' by schema default")
assert(app.includes("int(body.get(\"max_retries\", 10))"), "enqueue must default max_retries to 10")
assert(app.includes("if value == \".\":"), "backend must explicitly reject persisted selected_folder '.'")
assert(app.includes("route_only_from(body, metadata)"), "enqueue must compute explicit route_only metadata")
assert(app.includes('metadata["route_only"] = route_only_from(body, metadata_input)'), "enqueue must persist explicit route_only true/false")
assert(app.includes("return False"), "route_only must default false")
assert(app.includes("missing_declared_artifacts(body, selected_folder)"), "enqueue must gate cross-role spawn on declared artifacts")
assert(app.includes("missing declared artifacts"), "artifact-gated enqueue must report missing artifacts")
assert(runtimeTool.includes("artifact_paths: tool.schema.array") && runtimeTool.includes("expected_artifacts: tool.schema.array"), "cf_runtime enqueue tool must expose artifact validation fields")
assert(scheduler.includes("redis_acceleration") && scheduler.includes("redisStatus()"), "scheduler status must expose Redis enabled/default status")
assert(redis.includes('const DEFAULT_REDIS_URL = "redis://192.168.4.102:30379"'), "Redis default URL must be configured")
assert(redis.includes('flag === "1"') && redis.includes('flag === "enabled"'), "Redis acceleration must be opt-in to avoid accidental Kubernetes resource pressure")
assert(supervisor.includes("function downstreamMaxRetries") && supervisor.includes("defaultMaxRetries"), "supervisor handoff enqueue must default max_retries through downstreamMaxRetries")
assert(!supervisor.includes("metadata.route_only === true"), "supervisor must not use route-only fast path for substantive workers")

console.log("runtime contract static smoke passed: max_retries defaulted, canonical selected_folder, explicit route_only, artifact-gated enqueue, Redis opt-in")
