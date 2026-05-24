const fs = require("fs")
const path = require("path")

const root = path.resolve(__dirname, "..")
const selectedFolder = process.env.CODEFACTORY_SELECTED_FOLDER ? path.resolve(process.env.CODEFACTORY_SELECTED_FOLDER) : path.join(root, "project")
const runtimeRoot = path.join(selectedFolder, ".agent-runtime", "current")
const matrixPath = path.join(runtimeRoot, "dashboard", "task-matrix.json")
const statusPath = path.join(runtimeRoot, "status.json")
const runPath = path.join(runtimeRoot, "run.json")
const outputPath = path.join(runtimeRoot, "dashboard", "status.md")

function readJson(filePath, fallback) {
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")) } catch { return fallback }
}

function countBy(items, key) {
  return items.reduce((acc, item) => {
    const value = item[key] || "unknown"
    acc[value] = (acc[value] || 0) + 1
    return acc
  }, {})
}

function renderCounts(counts) {
  const entries = Object.entries(counts)
  if (!entries.length) return "- none"
  return entries.map(([key, value]) => `- ${key}: ${value}`).join("\n")
}

function renderTasks(tasks) {
  if (!tasks.length) return "No task rows are currently visible in the local dashboard mirror."
  return tasks.map((task) => {
    const owner = task.owner_role || task.agent || "unknown"
    const ids = [task.slice_id && `slice ${task.slice_id}`, task.requirement_id && `requirement ${task.requirement_id}`, task.story_id && `story ${task.story_id}`].filter(Boolean).join(", ")
    return `- ${task.task_id}: ${task.status} owned by ${owner}${ids ? ` (${ids})` : ""}`
  }).join("\n")
}

function renderTeams(teams) {
  if (!teams.length) return "No team summary is currently visible in the local dashboard mirror."
  return teams.map((team) => `- ${team.team_id}: ${team.active_task_count || 0} active, ${team.blocked_task_count || 0} blocked, roles ${(team.roles || []).join(", ") || "unknown"}`).join("\n")
}

function renderDaemons(daemons) {
  const entries = Object.entries(daemons)
  if (!entries.length) return "No daemon status is currently visible in the local dashboard mirror."
  return entries.map(([name, daemon]) => `- ${name}: ${daemon.status || "unknown"}, heartbeat ${daemon.heartbeat_at || "unknown"}`).join("\n")
}

const matrix = readJson(matrixPath, { tasks: [] })
const status = readJson(statusPath, {})
const run = readJson(runPath, {})
const tasks = Array.isArray(matrix.tasks) ? matrix.tasks : []
const statusCounts = countBy(tasks, "status")
const ownerCounts = countBy(tasks.map((task) => ({ owner: task.owner_role || task.agent || "unknown" })), "owner")
const blockers = tasks.filter((task) => task.status === "blocked" || task.blocker_id)
const review = tasks.filter((task) => task.status === "review")
const teams = Array.isArray(matrix.teams) ? matrix.teams : []
const activeSubagents = Array.isArray(matrix.active_subagents) ? matrix.active_subagents : []
const daemons = matrix.daemons && typeof matrix.daemons === "object" ? matrix.daemons : {}
const retrySummary = matrix.retry_summary || {}
const blockerSummary = matrix.blocker_summary || {}
const throughput = matrix.throughput || {}

const projectName = matrix.project_name || status.project_name || run.project_name || path.basename(selectedFolder)
const runId = matrix.run_id || status.run_id || run.run_id || "unknown"
const sourceOfTruth = matrix.source_of_truth || status.source_of_truth || "files"
const postgresConfigured = Boolean(matrix.postgres_configured || status.postgres_configured)
const generatedAt = new Date().toISOString()
const syncDiagnostics = matrix.sync_diagnostics || {}

const content = `# CodeFactory Dashboard Status

Generated: ${generatedAt}

## Runtime Identity

- Project name: \`${projectName}\`
- Run id: \`${runId}\`
- Runtime status: \`${status.overall_status || run.status || "unknown"}\`
- Active PIR: \`${run.active_pir || "unknown"}\`
- Source of truth: \`${sourceOfTruth}\`
- PostgreSQL configured: \`${postgresConfigured}\`
- Local mirror sync status: \`${matrix.sync_status || "unknown"}\`

## Parallel Run Safety

Project name and run id are included so parallel runs from different IDEs or systems can identify the correct runtime context. If multiple dashboards exist, compare both values before acting.

## Task Counts By Status

${renderCounts(statusCounts)}

## Task Counts By Owner

${renderCounts(ownerCounts)}

## Teams

${renderTeams(teams)}

## Active Subagents

- Active subagents: ${activeSubagents.length}

## Background Daemons

${renderDaemons(daemons)}

## Retries, Blockers, Throughput

- Total retries/failures recorded: ${retrySummary.total_retries || 0}
- Blocked tasks: ${blockerSummary.total_blocked ?? blockers.length}
- Task events in last hour: ${Object.entries(throughput).map(([key, value]) => `${key}=${value}`).join(", ") || "none visible"}

## Active Functional Slices And Tasks

${renderTasks(tasks)}

## Blockers

${blockers.length ? renderTasks(blockers) : "No blocked task rows are currently visible."}

## In Review

${review.length ? renderTasks(review) : "No task rows are currently in review."}

## Sync Diagnostics

- Last event id: \`${matrix.last_event_id || "unknown"}\`
- Last PostgreSQL read: \`${syncDiagnostics.last_postgres_read_at || "not configured"}\`
- Last file write: \`${syncDiagnostics.last_file_write_at || matrix.updated_at || "unknown"}\`
- Stale reason: ${syncDiagnostics.stale_reason || "none recorded"}
- Recovery action: ${syncDiagnostics.recovery_action || "none recorded"}

## What To Do Next

Use one of these commands:

\`/cf-sync-dashboard\` refreshes or diagnoses the local dashboard mirror.

\`/cf-slices\` shows functional slices, owners, statuses, blockers, evidence, and next actions.

\`/cf-vision <requirement-document>\` starts or resumes Visioner from a requirement document.

## Dashboard Contract

This file is generated from local runtime files. It must not invent task rows. If PostgreSQL is configured and disagrees with this file, PostgreSQL wins after sync. If PostgreSQL is not configured, files are the active runtime source and queued events can be pushed later.
`

fs.writeFileSync(outputPath, content)
console.log(outputPath)
