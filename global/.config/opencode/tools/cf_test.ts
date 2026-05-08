import { tool } from "@opencode-ai/plugin"

async function run(command: string) {
  const proc = Bun.spawn(["bash", "-lc", command], { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  return { code, stdout: stdout.slice(-12000), stderr: stderr.slice(-12000) }
}

function assertSafeLocalCommand(command: string) {
  const allowed = /^(npm|pnpm|yarn|bun|pytest|python -m pytest|python -m py_compile|python -m compileall|ruff|mypy|pyright|go test|go vet|cargo test|cargo clippy|gradle test|\.\/gradlew (test|check)|dotnet test|dotnet build|npx playwright|docker build|docker compose (config|build|up))\b/
  const denied = /(rm\s+-rf|git\s+reset\s+--hard|git\s+push\s+--force|docker\s+system\s+prune|docker\s+login|kubectl\s+(delete|apply)|\bcd\s+)/i
  if (!allowed.test(command) || denied.test(command)) {
    throw new Error(`Denied non-local or unsafe validation command: ${command}`)
  }
}

export const run_command = tool({
  description: "Run an approved test command and return bounded output.",
  args: {
    command: tool.schema.string().describe("Test command only: npm test, pytest, ./gradlew test, ./gradlew check, gradle test, npx playwright test."),
  },
  async execute(args) {
    assertSafeLocalCommand(args.command)
    return JSON.stringify(await run(args.command), null, 2)
  },
})

export const validate_command = tool({
  description: "Check whether a command is allowed for local sandbox validation. This tool does not execute the command.",
  args: {
    command: tool.schema.string(),
  },
  async execute(args) {
    assertSafeLocalCommand(args.command)
    return JSON.stringify({ command: args.command, allowed: true }, null, 2)
  },
})
