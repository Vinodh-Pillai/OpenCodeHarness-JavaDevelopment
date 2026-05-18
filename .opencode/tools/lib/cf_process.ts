export type ProcessResult = {
  code: number
  stdout: string
  stderr: string
}

export async function runProcess(args: string[], options: { timeoutMs?: number; trimOutput?: number } = {}): Promise<ProcessResult> {
  if (!args.length || !args[0]) throw new Error("Executable is required")
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
  const stdoutPromise = new Response(proc.stdout).text()
  const stderrPromise = new Response(proc.stderr).text()
  const timeoutMs = options.timeoutMs || 120000
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Command timed out after ${timeoutMs}ms: ${args.join(" ")}`)), timeoutMs))
  const code = await Promise.race([proc.exited, timeout])
  const stdout = await stdoutPromise
  const stderr = await stderrPromise
  const trim = options.trimOutput || 12000
  return { code, stdout: stdout.slice(-trim), stderr: stderr.slice(-trim) }
}

export function platformCommand(command: string) {
  if (process.platform === "win32" && !command.endsWith(".exe") && !command.endsWith(".cmd") && !command.endsWith(".bat")) {
    if (["docker", "kubectl", "npx", "npm", "pnpm", "yarn", "gradle"].includes(command)) return `${command}.cmd`
  }
  return command
}

export async function gradleWrapperCommand() {
  if (process.platform === "win32") return Bun.file("gradlew.bat").exists() ? ".\\gradlew.bat" : platformCommand("gradle")
  return Bun.file("gradlew").exists() ? "./gradlew" : "gradle"
}

export async function runRequired(args: string[], label = "Command", options: { timeoutMs?: number; trimOutput?: number } = {}) {
  const result = await runProcess(args, options)
  if (result.code !== 0) throw new Error(`${label} failed (${result.code})\n${result.stdout}\n${result.stderr}`)
  return `${result.stdout}\n${result.stderr}`.trim()
}

export async function runShellCommand(command: string, options: { timeoutMs?: number; trimOutput?: number } = {}): Promise<ProcessResult> {
  return runProcess(splitCommand(command), options)
}

export function splitCommand(command: string) {
  const tokens = command.match(/"[^"]*"|'[^']*'|\S+/g) || []
  return tokens.map((token) => {
    if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) return token.slice(1, -1)
    return token
  })
}
