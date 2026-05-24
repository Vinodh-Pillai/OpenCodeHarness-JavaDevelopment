const fs = require("node:fs/promises")
const path = require("node:path")

const backend = process.env.CODEFACTORY_API_URL || "http://127.0.0.1:8711"
const token = process.env.CODEFACTORY_API_TOKEN || "local-dev"
const id = `cf-safe-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
const root = process.cwd()
const selected = path.resolve(root, "test-artifacts", `runtime-delete-restore-${id}`)
const runId = `run-${id}`
const taskId = `task-${id}`
const sentinelRel = path.join(".agent-runtime", "current", "sentinel.json")
const sentinel = { run_id: runId, task_id: taskId, marker: id }

function fail(message, extra = {}) {
  const error = new Error(message)
  error.extra = extra
  throw error
}

async function request(method, route, body) {
  const res = await fetch(`${backend}${route}`, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let data
  try { data = text ? JSON.parse(text) : {} } catch { data = { raw: text } }
  if (!res.ok || data.ok === false) fail(`${method} ${route} failed`, { status: res.status, data })
  return data
}

async function waitForBackend() {
  let last
  for (let i = 0; i < 30; i += 1) {
    try {
      const res = await fetch(`${backend}/api/scheduler`)
      if (res.ok) return true
      last = `HTTP ${res.status}`
    } catch (error) {
      last = error.message
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  fail("backend did not become ready", { last })
}

async function exists(file) {
  try { await fs.access(file); return true } catch { return false }
}

(async () => {
  const parts = selected.split(path.sep).map((part) => part.toLowerCase())
  if (parts.includes(".agent-runtime") || parts.includes(".agent-archive")) {
    fail("selected_folder is nested under forbidden runtime/archive path", { selected })
  }

  await waitForBackend()
  await fs.mkdir(path.dirname(path.join(selected, sentinelRel)), { recursive: true })
  await fs.writeFile(path.join(selected, sentinelRel), JSON.stringify(sentinel, null, 2), "utf8")

  const enqueue = await request("POST", "/tasks/enqueue", {
    run_id: runId,
    task_id: taskId,
    role: "runtime-delete-restore-safe-role",
    selected_folder: selected,
    workflow_stage: "functional_test",
    next_workflow_stage: "functional_test",
    required_action: "setup only for safe delete/restore endpoint validation; no worker role should claim this task",
    acceptance_criteria: ["Given an isolated selected_folder, delete-run backs up and removes only that folder runtime"],
    read_scope: [],
    edit_scope: [],
    execute_scope: [],
    max_retries: 0,
    metadata: { test: "runtime-delete-restore", isolated: true },
  })

  const deleteResult = await request("POST", "/runtime/delete-run", { run_id: runId, selected_folder: selected })
  const currentPath = path.join(selected, ".agent-runtime", "current")
  const deleteCurrentRemoved = !(await exists(currentPath))
  if (!deleteCurrentRemoved) fail("delete-run did not remove isolated current runtime", { currentPath, deleteResult })
  const backupPath = path.join(selected, deleteResult.result.backup.backup_path)
  if (!(await exists(path.join(backupPath, "sentinel.json")))) fail("delete-run backup missing sentinel", { backupPath, deleteResult })

  const restoreResult = await request("POST", "/runtime/restore-run-files", {
    run_id: runId,
    selected_folder: selected,
    backup_path: deleteResult.result.backup.backup_path,
  })
  const restoredText = await fs.readFile(path.join(selected, sentinelRel), "utf8")
  const restored = JSON.parse(restoredText)
  if (restored.marker !== id) fail("restore-run-files restored wrong sentinel", { restored, expected: sentinel })

  console.log(JSON.stringify({
    ok: true,
    backend,
    selected_folder: selected,
    selected_folder_safety: "not nested under .agent-runtime or .agent-archive",
    run_id: runId,
    task_id: taskId,
    setup_enqueue_status: enqueue.task.status,
    delete_run: {
      ok: deleteResult.ok,
      deleted_run_id: deleteResult.result.deleted_run_id,
      backup_path: deleteResult.result.backup.backup_path,
      deleted_runtime_path: deleteResult.result.deleted_runtime_path,
      current_removed_before_restore: deleteCurrentRemoved,
    },
    restore_run_files: {
      ok: restoreResult.ok,
      restored_from: restoreResult.result.restored_from,
      restored_to: restoreResult.result.restored_to,
      sentinel_restored: restored.marker === id,
    },
  }, null, 2))
})().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: error.message, cause: error.cause ? { message: error.cause.message, code: error.cause.code } : null, stack: error.stack, extra: error.extra || null }, null, 2))
  process.exit(1)
})
