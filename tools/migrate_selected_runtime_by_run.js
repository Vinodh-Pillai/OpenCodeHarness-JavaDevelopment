const fs = require("node:fs/promises")
const path = require("node:path")
const { spawnSync } = require("node:child_process")

const selected = process.argv[2]
if (!selected) {
  console.error("usage: node tools/migrate_selected_runtime_by_run.js <selected-folder>")
  process.exit(2)
}

const root = path.resolve(selected)
const current = path.join(root, ".agent-runtime", "current")
const runsRoot = path.join(root, ".agent-runtime", "runs")

function safeName(value) {
  return String(value || "unknown").replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^[.-]+|[.-]+$/g, "") || "unknown"
}

async function exists(file) {
  try { await fs.access(file); return true } catch { return false }
}

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")) } catch { return null }
}

async function copyIfDifferent(src, dest) {
  await fs.mkdir(path.dirname(dest), { recursive: true })
  await fs.copyFile(src, dest)
  return true
}

async function listFiles(dir) {
  if (!(await exists(dir))) return []
  const out = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await listFiles(full))
    else out.push(full)
  }
  return out
}

function runIdFromName(file) {
  const name = path.basename(file, path.extname(file))
  const match = name.match(/^(mortgage-pricing-pii-\d{2}-\d{8}-\d{3}|wcpe-pii-\d{2}-[^-]+(?:-[^-]+)*)/)
  return match ? match[1] : null
}

async function migrateFile(src, rel) {
  const payload = await readJson(src)
  const runId = payload?.run_id || runIdFromName(src)
  if (!runId) return null
  const dest = path.join(runsRoot, safeName(runId), "current", rel)
  const copied = await copyIfDifferent(src, dest)
  return { run_id: runId, from: path.relative(root, src).replace(/\\/g, "/"), to: path.relative(root, dest).replace(/\\/g, "/"), copied }
}

async function main() {
  const relRoots = ["handoffs", "worker-outbox", "sessions", "blockers", "planning", "product", "product-owner", "engineering", "staff-engineer", "developer", "tests", "testing", "ui-tests", "security", "integration", "release", "shards", "assumptions"]
  const migrated = []
  for (const relRoot of relRoots) {
    const absRoot = path.join(current, relRoot)
    for (const file of await listFiles(absRoot)) {
      const rel = path.relative(current, file)
      const result = await migrateFile(file, rel)
      if (result) migrated.push(result)
    }
  }
  const dbResult = await migrateDbReferencedArtifacts()
  console.log(JSON.stringify({ selected_folder: root, migrated_count: migrated.filter((item) => item.copied).length + dbResult.copied_count, examined_count: migrated.length + dbResult.examined_count, migrated, db_referenced: dbResult }, null, 2))
}

function collectArtifactRefs(value, refs = new Set()) {
  if (typeof value === "string") {
    const matches = value.match(/\.agent-runtime\/(?:current|runs\/[^\s"'`]+\/current)\/[A-Za-z0-9_./-]+/g) || []
    for (const match of matches) refs.add(match.replace(/[),.;:]+$/, ""))
  } else if (Array.isArray(value)) {
    for (const item of value) collectArtifactRefs(item, refs)
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectArtifactRefs(item, refs)
  }
  return refs
}

function queryDbJson() {
  const sql = `select json_build_object('tasks', coalesce((select json_agg(t) from (select task_id, run_id, required_action, read_scope, edit_scope, execute_scope, acceptance_criteria, metadata from tasks) t), '[]'::json), 'handoffs', coalesce((select json_agg(h) from (select handoff_id, run_id, payload from handoffs) h), '[]'::json))::text`
  const pgUrl = process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL
  if (!pgUrl) return null
  const result = spawnSync("python", ["-c", "import json, os, psycopg, sys\nconn=psycopg.connect(os.environ.get('CODEFACTORY_PG_URL') or os.environ.get('DATABASE_URL'))\ncur=conn.execute(sys.argv[1])\nprint(cur.fetchone()[0])", sql], { encoding: "utf8", env: process.env })
  if (result.status !== 0) return null
  return JSON.parse(result.stdout)
}

async function migrateDbReferencedArtifacts() {
  const data = queryDbJson()
  if (!data) return { examined_count: 0, copied_count: 0, missing: [], migrated: [], skipped: "postgres unavailable" }
  const migrated = []
  const missing = []
  for (const collection of [data.tasks || [], data.handoffs || []]) {
    for (const row of collection) {
      const runId = row.run_id
      if (!runId) continue
      const refs = collectArtifactRefs(row)
      for (const ref of refs) {
        if (!ref.startsWith(".agent-runtime/")) continue
        const legacyRel = ref.startsWith(".agent-runtime/runs/") ? ref : ref.replace(".agent-runtime/current/", `.agent-runtime/runs/${safeName(runId)}/current/`)
        const relUnderCurrent = ref.startsWith(".agent-runtime/current/") ? ref.slice(".agent-runtime/current/".length) : legacyRel.split(`/current/`)[1]
        if (!relUnderCurrent) continue
        const srcCandidates = [path.join(root, ref), path.join(current, relUnderCurrent)]
        let source = null
        for (const candidate of srcCandidates) {
          if (await exists(candidate)) { source = candidate; break }
        }
        const dest = path.join(runsRoot, safeName(runId), "current", relUnderCurrent)
        if (!source) {
          missing.push({ run_id: runId, ref, expected: path.relative(root, dest).replace(/\\/g, "/") })
          continue
        }
        await copyIfDifferent(source, dest)
        migrated.push({ run_id: runId, from: path.relative(root, source).replace(/\\/g, "/"), to: path.relative(root, dest).replace(/\\/g, "/") })
      }
    }
  }
  return { examined_count: migrated.length + missing.length, copied_count: migrated.length, missing, migrated }
}

main().catch((error) => {
  console.error(error.stack || String(error))
  process.exit(1)
})
