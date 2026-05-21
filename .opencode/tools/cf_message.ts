import { tool } from "@opencode-ai/plugin"

const defaultRuntimeApi = "http://127.0.0.1:8711"
const defaultRuntimeAuth = "local-dev"
const defaultPostgresUrl = "postgresql://codefactory@192.168.4.102:30432/codefactory"

function getConfig() {
  process.env.CODEFACTORY_PG_URL ||= defaultPostgresUrl
  return { api: process.env.CODEFACTORY_API_URL || defaultRuntimeApi, auth: process.env.CODEFACTORY_API_TOKEN || defaultRuntimeAuth }
}

async function request(path: string, body: unknown) {
  const config = getConfig()
  const res = await fetch(`${config.api}${path}`, { method: "POST", headers: { "content-type": "application/json", "authorization": `Bearer ${config.auth}` }, body: JSON.stringify(body) })
  const text = await res.text()
  if (!res.ok) throw new Error(`CodeFactory API ${res.status}: ${text}`)
  try { return JSON.parse(text) } catch { return text }
}

export const send = tool({
  description: "Send a structured CodeFactory message through the PostgreSQL-backed runtime outbox.",
  args: {
    pir_id: tool.schema.string().optional(),
    task_id: tool.schema.string().optional(),
    from_role: tool.schema.string(),
    to_role: tool.schema.string(),
    type: tool.schema.enum(["REQUIREMENT_ENRICHMENT","FEATURE_PRIORITY_INPUT","PLANNING_REQUEST","HANDOFF","CLARIFICATION_REQUEST","DECISION_REQUEST","DESIGN_QUESTION","DESIGN_ESCALATION","DEFECT_FOUND","EXPECTED_BEHAVIOR_CHECK","TEST_EXPECTATION_CHANGE","CONTRACT_ISSUE","APPROVAL_REQUEST","APPROVAL_GRANTED","APPROVAL_REJECTED","DEPLOYMENT_FAILURE","UI_VALIDATION_FAILURE","SECURITY_CONCERN","DAG_CHANGE_REQUIRED","BLOCKED","CLOSURE_SUMMARY"]),
    summary: tool.schema.string(),
    question: tool.schema.string().optional(),
    evidence: tool.schema.array(tool.schema.string()).optional(),
  },
  async execute(args, context) {
    const event = { event_type: "message", ...args, session_id: context.sessionID, write_mode: "async", source: "opencode-postgres-message-router", created_at: new Date().toISOString() }
    return JSON.stringify({ runtime_mode: "postgres", remote: await request("/runtime/outbox", event) }, null, 2)
  },
})
