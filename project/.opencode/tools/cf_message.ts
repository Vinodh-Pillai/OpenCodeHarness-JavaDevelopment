import { tool } from "@opencode-ai/plugin"

const API = process.env.CODEFACTORY_API_URL || "http://localhost:8711"
const TOKEN = process.env.CODEFACTORY_API_TOKEN || "dev-token"

async function request(path: string, body: unknown) {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: {"content-type": "application/json", "authorization": `Bearer ${TOKEN}`},
    body: JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`CodeFactory API ${res.status}: ${text}`)
  try { return JSON.parse(text) } catch { return text }
}

export const send = tool({
  description: "Send a structured CodeFactory message to another agent/role through the backend router.",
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
    return JSON.stringify(await request("/messages", {...args, session_id: context.sessionID}), null, 2)
  },
})
