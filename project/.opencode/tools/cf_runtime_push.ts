import { tool } from "@opencode-ai/plugin"

const runtimeRoot = "project/.agent-runtime/current"
const outboxDir = `${runtimeRoot}/outbox`
const archiveDir = `${runtimeRoot}/archive/pushed-events`

function getConfig() {
  const api = process.env.CODEFACTORY_API_URL
  const token = process.env.CODEFACTORY_API_TOKEN
  if (!api || !token) return undefined
  return { api, token }
}

async function ensureDir(path: string) {
  await Bun.spawn(["mkdir", "-p", path]).exited
}

async function listJsonFiles(path: string) {
  const proc = Bun.spawn(["find", path, "-maxdepth", "1", "-type", "f", "-name", "*.json"], { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  await proc.exited
  return stdout.split("\n").map((line) => line.trim()).filter(Boolean)
}

async function readJson(path: string) {
  return JSON.parse(await Bun.file(path).text())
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
    const config = getConfig()
    const files = (await listJsonFiles(outboxDir)).slice(0, args.limit || undefined)
    if (!config) {
      return JSON.stringify({
        pushed: 0,
        archived: 0,
        pending: files.length,
        postgres_configured: false,
        reason: "CODEFACTORY_API_URL and CODEFACTORY_API_TOKEN are required to push local outbox events",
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
        const event = await readJson(file)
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
        await Bun.spawn(["rm", "-f", file]).exited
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
