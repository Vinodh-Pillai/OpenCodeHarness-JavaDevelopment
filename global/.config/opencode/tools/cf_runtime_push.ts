import { tool } from "@opencode-ai/plugin"
import { mkdir } from "node:fs/promises"

const runtimeRoot = "project/.agent-runtime/current"
const outboxDir = `${runtimeRoot}/outbox`
const archiveDir = `${runtimeRoot}/archive/pushed-events`
const runtimeConfigPath = `${runtimeRoot}/runtime-config.json`

async function readJson(path: string, fallback?: unknown) {
  try { return JSON.parse(await Bun.file(path).text()) } catch { return fallback }
}

async function getConfig() {
  const runtimeConfig = await readJson(runtimeConfigPath, {}) as Record<string, unknown>
  const backend = runtimeConfig.backend as Record<string, unknown> | undefined
  const enabled = backend?.enabled === true || process.env.CODEFACTORY_RUNTIME_BACKEND_ENABLED === "true"
  if (!enabled) return undefined

  const api = process.env.CODEFACTORY_API_URL
  const token = process.env.CODEFACTORY_API_TOKEN
  if (!api || !token) return undefined
  return { api, token }
}

async function ensureDir(path: string) {
  await mkdir(path, { recursive: true })
}

async function listJsonFiles(path: string) {
  try {
    const glob = new Bun.Glob("*.json")
    const files = []
    for await (const file of glob.scan({ cwd: path, onlyFiles: true })) files.push(`${path}/${file}`)
    return files
  } catch {
    return []
  }
}

async function writeJson(path: string, value: unknown) {
  const dir = path.split("/").slice(0, -1).join("/")
  await ensureDir(dir)
  await Bun.write(path, JSON.stringify(value, null, 2))
}

async function postOutboxEvent(config: { api: string; token: string }, event: unknown) {
  const res = await fetch(`${config.api}/runtime/outbox`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${config.token}`,
    },
    body: JSON.stringify(event),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`CodeFactory API ${res.status}: ${text}`)
  try { return JSON.parse(text) } catch { return { response: text } }
}

function receiptId(filePath: string, receipt: unknown) {
  if (receipt && typeof receipt === "object") {
    const value = receipt as Record<string, unknown>
    for (const key of ["receipt_id", "event_id", "id"]) {
      if (typeof value[key] === "string") return value[key]
    }
  }
  return `pushed-${Date.now()}-${filePath.split(/[\\/]/).pop()?.replace(/\.json$/, "") || "event"}`
}

export const push_outbox = tool({
  description: "Push local file-backed runtime outbox events to the configured CodeFactory backend, then archive pushed events with receipt ids.",
  args: {
    selected_folder: tool.schema.string().default("project"),
    dry_run: tool.schema.boolean().default(false),
    limit: tool.schema.number().optional().describe("Maximum number of outbox JSON files to push."),
  },
  async execute(args) {
    const config = await getConfig()
    const files = (await listJsonFiles(outboxDir)).slice(0, args.limit || undefined)
    if (!config) {
      return JSON.stringify({
        pushed: 0,
        archived: 0,
        pending: files.length,
        postgres_configured: false,
        backend_enabled: false,
        reason: "runtime backend push is disabled or missing CODEFACTORY_API_URL/CODEFACTORY_API_TOKEN; using file-backed runtime only",
        configuration_required: [runtimeConfigPath, "backend.enabled=true", "CODEFACTORY_API_URL", "CODEFACTORY_API_TOKEN"],
        outbox_dir: outboxDir,
      }, null, 2)
    }

    if (args.dry_run) {
      return JSON.stringify({
        dry_run: true,
        postgres_configured: true,
        pending: files.length,
        files,
      }, null, 2)
    }

    await ensureDir(archiveDir)
    const pushed = []
    const failed = []

    for (const file of files) {
      try {
        const event = await readJson(file, {})
        const receipt = await postOutboxEvent(config, { ...event, pushed_from_file: file })
        const id = receiptId(file, receipt)
        const archivedPath = `${archiveDir}/${id}.json`
        await writeJson(archivedPath, {
          receipt_id: id,
          pushed_at: new Date().toISOString(),
          source_file: file,
          receipt,
          event: { ...event, postgres_push_pending: false },
        })
        await Bun.file(file).delete()
        pushed.push({ source_file: file, archive_file: archivedPath, receipt_id: id })
      } catch (error) {
        failed.push({ source_file: file, error: error instanceof Error ? error.message : String(error) })
      }
    }

    return JSON.stringify({
      postgres_configured: true,
      pushed: pushed.length,
      archived: pushed.length,
      failed: failed.length,
      pushed_events: pushed,
      failed_events: failed,
      archive_dir: archiveDir,
    }, null, 2)
  },
})
