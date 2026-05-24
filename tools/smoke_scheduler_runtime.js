const http = require("node:http")

const api = process.env.CODEFACTORY_API_URL || "http://127.0.0.1:8711"
const token = process.env.CODEFACTORY_API_TOKEN || "local-dev"

function request(path, body) {
  const url = new URL(path, api)
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined
    const req = http.request(url, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(data ? { "content-length": Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let text = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => { text += chunk })
      res.on("end", () => {
        const parsed = text ? JSON.parse(text) : {}
        if (res.statusCode < 200 || res.statusCode >= 300) reject(new Error(`${path} ${res.statusCode}: ${text}`))
        else resolve(parsed)
      })
    })
    req.on("error", reject)
    if (data) req.write(data)
    req.end()
  })
}

async function main() {
  const suffix = Date.now()
  const taskId = `smoke-postgres-${suffix}`
  const selectedFolder = process.cwd()
  const artifactPath = "tools/smoke_scheduler_runtime.js"
  const enqueue = await request("/tasks/enqueue", {
    run_id: `smoke-run-${suffix}`,
    task_id: taskId,
    parent_task_id: "smoke-parent",
    from_agent: "staff-engineer",
    to_agent: "developer",
    role: "developer",
    selected_folder: selectedFolder,
    workflow_stage: "developer_ready_story",
    next_workflow_stage: "implementation",
    required_action: "spawn_required: true - Postgres scheduler smoke fixture",
    acceptance_criteria: ["Given an enqueued task, when claimed, then it is running in PostgreSQL"],
    artifact_paths: [artifactPath],
    max_retries: 10,
    metadata: { route_only: false },
    orchestration_receipt: "smoke-receipt",
  })
  if (!enqueue.ok || enqueue.started !== false) throw new Error("enqueue did not create ready unstarted task")
  if (enqueue.task?.selected_folder === "." || enqueue.task?.max_retries !== 10) throw new Error(`enqueue persisted wrong selected_folder/max_retries: ${JSON.stringify(enqueue.task)}`)

  const claim = await request("/tasks/claim", {
    task_id: taskId,
    agent_role: "developer",
    worker_id: `worker-smoke-${suffix}`,
    claim_id: `claim-smoke-${suffix}`,
    session_id: `developer-smoke-${suffix}`,
  })
  if (!claim.ok || claim.claim?.task?.status !== "running") throw new Error("claim did not move task to running")

  const complete = await request("/tasks/complete", {
    task_id: taskId,
    claim_id: `claim-smoke-${suffix}`,
    status: "completed",
    summary: "Postgres scheduler smoke completed",
  })
  if (!complete.ok || complete.result?.task?.status !== "done") throw new Error("complete did not move task to done")

  console.log("postgres scheduler smoke passed: ready -> running -> done")
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
