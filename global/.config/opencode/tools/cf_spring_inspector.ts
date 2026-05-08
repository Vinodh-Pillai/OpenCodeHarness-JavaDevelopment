import { tool } from "@opencode-ai/plugin"

async function fetchJson(url: string) {
  if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(url)) throw new Error("Spring inspector only allows localhost Actuator URLs.")
  const res = await fetch(url)
  const text = await res.text()
  if (!res.ok) throw new Error(`Actuator request failed ${res.status}: ${text}`)
  return text.slice(0, 12000)
}

export const health = tool({
  description: "Read local Spring Boot Actuator health.",
  args: { base_url: tool.schema.string().default("http://localhost:8080") },
  async execute(args) {
    return await fetchJson(`${args.base_url.replace(/\/$/, "")}/actuator/health`)
  },
})

export const info = tool({
  description: "Read local Spring Boot Actuator info.",
  args: { base_url: tool.schema.string().default("http://localhost:8080") },
  async execute(args) {
    return await fetchJson(`${args.base_url.replace(/\/$/, "")}/actuator/info`)
  },
})

export const metrics = tool({
  description: "Read a local Spring Boot Actuator metric.",
  args: { metric: tool.schema.string().default("jvm.memory.used"), base_url: tool.schema.string().default("http://localhost:8080") },
  async execute(args) {
    return await fetchJson(`${args.base_url.replace(/\/$/, "")}/actuator/metrics/${encodeURIComponent(args.metric)}`)
  },
})
