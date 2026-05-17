import { tool } from "@opencode-ai/plugin"
import { mkdir } from "node:fs/promises"

type MessageConfig = {
  api?: string
  token?: string
  mode: "file" | "postgres"
  reason?: string
}

const runtimeRoot = "project/.agent-runtime/current"

function getConfig(): MessageConfig {
  const forced = (process.env.CODEFACTORY_RUNTIME_MODE || process.env.CODEFACTORY_MESSAGE_MODE || "").toLowerCase()
  const api = process.env.CODEFACTORY_API_URL
  const token = process.env.CODEFACTORY_API_TOKEN
  if (forced === "file" || forced === "files" || forced === "off" || forced === "disabled") return { mode: "file", reason: "file mode forced by CODEFACTORY_RUNTIME_MODE/CODEFACTORY_MESSAGE_MODE" }
  if (!api || !token) return { mode: "file", reason: "CODEFACTORY_API_URL or CODEFACTORY_API_TOKEN is missing" }
  return { api, token, mode: "postgres" }
}

async function ensureDir(path: string) {
  await mkdir(path, { recursive: true })
}

async function writeJson(path: string, value: unknown) {
  const dir = path.split("/").slice(0, -1).join("/")
  await ensureDir(dir)
  await Bun.write(path, JSON.stringify(value, null, 2))
}

async function request(config: MessageConfig, path: string, body: unknown) {
  if (config.mode !== "postgres" || !config.api || !config.token) return undefined
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 2500)
  try {
    const res = await fetch(`${config.api}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "authorization": `Bearer ${config.token}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`CodeFactory API ${res.status}: ${text}`)
    try { return JSON.parse(text) } catch { return text }
  } finally {
    clearTimeout(timeout)
  }
}

async function enqueueFileMessage(body: Record<string, unknown>, reason: string) {
  const eventId = `${Date.now()}-message-${body.type || "event"}`
  const path = `${runtimeRoot}/outbox/${eventId}.json`
  const event = {
    event_type: "message",
    write_mode: "async",
    source: "opencode-file-backed-message-router",
    backend_enabled: false,
    postgres_configured: false,
    fallback_reason: reason,
    ...body,
    created_at: new Date().toISOString(),
  }
  await writeJson(path, event)
  return { runtime_mode: "file", queued_file: path, event, postgres_push_pending: true }
}

export const send = tool({
  description: "Send a structured CodeFactory message. Uses file-backed outbox unless backend routing is explicitly configured and reachable.",
  args: {
    pir_id: tool.schema.string().optional(),
    task_id: tool.schema.string().optional(),
    from_role: tool.schema.string(),
    to_role: tool.schema.string(),
    type: tool.schema.enum([
      "REQUIREMENT_ENRICHMENT","FEATURE_PRIORITY_INPUT","PLANNING_REQUEST","HANDOFF",
      "CLARIFICATION_REQUEST","DECISION_REQUEST","DESIGN_QUESTION","DESIGN_ESCALATION",
      "DEFECT_FOUND","EXPECTED_BEHAVIOR_CHECK","TEST_EXPECTATION_CHANGE","CONTRACT_ISSUE",
      "APPROVAL_REQUEST","APPROVAL_GRANTED","APPROVAL_REJECTED","DEPLOYMENT_FAILURE",
      "UI_VALIDATION_FAILURE","SECURITY_CONCERN","DAG_CHANGE_REQUIRED","BLOCKED","CLOSURE_SUMMARY"
    ]),
    summary: tool.schema.string(),
    question: tool.schema.string().optional(),
    evidence: tool.schema.array(tool.schema.string()).optional(),
  },
  async execute(args, context) {
    const body = { ...args, session_id: context.sessionID }
    const config = getConfig()
    try {
      const remote = await request(config, "/messages", body)
      if (remote) return JSON.stringify({ runtime_mode: "postgres", remote }, null, 2)
    } catch (error) {
      return JSON.stringify(await enqueueFileMessage(body, `backend unavailable: ${error instanceof Error ? error.message : String(error)}`), null, 2)
    }
    return JSON.stringify(await enqueueFileMessage(body, config.reason || "backend not configured; using file-backed message outbox"), null, 2)
  },
})
