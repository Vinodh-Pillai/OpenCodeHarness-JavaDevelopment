import { tool } from "@opencode-ai/plugin"

function bootstrap() {
  const brokers = process.env.CODEFACTORY_KAFKA_BOOTSTRAP_SERVERS
  if (!brokers) throw new Error("CODEFACTORY_KAFKA_BOOTSTRAP_SERVERS is required for Kafka tools.")
  return brokers
}

async function run(args: string[]) {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`Kafka command failed (${code})\n${stdout}\n${stderr}`)
  return `${stdout}\n${stderr}`.trim().slice(-12000)
}

export const list_topics = tool({
  description: "List Kafka topics from a local/dev cluster.",
  args: {},
  async execute() {
    return await run(["kafka-topics", "--bootstrap-server", bootstrap(), "--list"])
  },
})

export const describe_topic = tool({
  description: "Describe a Kafka topic from a local/dev cluster.",
  args: { topic: tool.schema.string() },
  async execute(args) {
    return await run(["kafka-topics", "--bootstrap-server", bootstrap(), "--describe", "--topic", args.topic])
  },
})

export const consumer_groups = tool({
  description: "List Kafka consumer groups from a local/dev cluster.",
  args: {},
  async execute() {
    return await run(["kafka-consumer-groups", "--bootstrap-server", bootstrap(), "--list"])
  },
})

export const consumer_lag = tool({
  description: "Describe Kafka consumer group lag from a local/dev cluster.",
  args: { group: tool.schema.string() },
  async execute(args) {
    return await run(["kafka-consumer-groups", "--bootstrap-server", bootstrap(), "--describe", "--group", args.group])
  },
})
