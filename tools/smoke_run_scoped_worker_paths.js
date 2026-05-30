const fs = require("fs")
const path = require("path")

const root = path.resolve(__dirname, "..")

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8")
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const scheduler = read("codefactory-platform/backend/scheduler_python.py")
const supervisor = read("codefactory-platform/backend/worker_supervisor_python.py")

assert(scheduler.includes("selected_run_runtime_root:"), "bootstrap prompt must expose selected_run_runtime_root")
assert(scheduler.includes(".agent-runtime/runs/{safe}/current"), "selected_run_runtime_rel must render run-scoped paths")
assert(scheduler.includes("Run-scoped hard rule"), "bootstrap prompt must include hard legacy-write prohibition")
assert(!scheduler.includes('"legacy_worker_outbox_path"'), "bootstrap prompt must not advertise legacy worker outbox")

assert(supervisor.includes("require_no_legacy_worker_outbox_write_fields"), "supervisor must validate legacy write fields")
assert(supervisor.includes("run-scoped worker-outbox field"), "supervisor must reject legacy lifecycle/write fields")
assert(supervisor.includes("__legacy_worker_outbox_path"), "supervisor must tag legacy worker-outbox files for rejection")

console.log("run-scoped worker path smoke ok")
