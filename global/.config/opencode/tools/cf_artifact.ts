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

export const record = tool({
  description: "Record a file, report, log, screenshot, trace, or deployment artifact in CodeFactory backend.",
  args: {
    pir_id: tool.schema.string().optional(),
    task_id: tool.schema.string().optional(),
    kind: tool.schema.string().describe("result, review, log, screenshot, trace, docker, kubernetes, report"),
    path: tool.schema.string().describe("Local/project path or URL to artifact."),
    summary: tool.schema.string(),
  },
  async execute(args, context) {
    return JSON.stringify(await request("/artifacts", {...args, session_id: context.sessionID}), null, 2)
  },
})
