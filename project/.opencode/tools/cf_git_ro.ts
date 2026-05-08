import { tool } from "@opencode-ai/plugin"

async function run(args: string[]) {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`git failed (${code})\n${stdout}\n${stderr}`)
  return `${stdout}\n${stderr}`.trim().slice(-12000)
}

export const status = tool({ description: "Read git working tree status.", args: {}, async execute() { return await run(["git", "status", "--short", "--branch"]) } })
export const diff = tool({ description: "Read git diff without mutation.", args: { staged: tool.schema.boolean().default(false) }, async execute(args) { return await run(args.staged ? ["git", "diff", "--staged"] : ["git", "diff"]) } })
export const log = tool({ description: "Read recent git history.", args: { limit: tool.schema.number().default(20) }, async execute(args) { return await run(["git", "log", `-${args.limit}`, "--oneline", "--decorate"]) } })
export const branch = tool({ description: "Read current git branch.", args: {}, async execute() { return await run(["git", "branch", "--show-current"]) } })
