export type ProcessResult = {
  code: number
  stdout: string
  stderr: string
}

export type BackgroundProcessResult = ProcessResult & {
  pid: number
  running: boolean
  log_tail: string
}

type ProcessOptions = { timeoutMs?: number; trimOutput?: number; cwd?: string }

export async function runProcess(args: string[], options: ProcessOptions = {}): Promise<ProcessResult> {
  if (!args.length || !args[0]) throw new Error("Executable is required")
  rejectShellWrapper(args)
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", cwd: options.cwd })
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

export async function runBackgroundProcess(args: string[], options: ProcessOptions = {}): Promise<BackgroundProcessResult> {
  if (!args.length || !args[0]) throw new Error("Executable is required")
  rejectShellWrapper(args)
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", cwd: options.cwd })
  const stdoutPromise = new Response(proc.stdout).text()
  const stderrPromise = new Response(proc.stderr).text()
  const timeoutMs = options.timeoutMs || 120000
  const deadline = Date.now() + timeoutMs
  let code: number | null = null
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    const pause = new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(1000, remaining)))
    code = await Promise.race([proc.exited, pause])
    if (code !== null) break
  }
  const running = code === null
  if (running) proc.kill()
  const stdout = await stdoutPromise
  const stderr = await stderrPromise
  const trim = options.trimOutput || 12000
  const logTail = `${stdout}\n${stderr}`.trim().slice(-trim)
  return { code: code ?? -1, stdout: stdout.slice(-trim), stderr: stderr.slice(-trim), pid: proc.pid, running, log_tail: logTail }
}

export function platformCommand(command: string) {
  if (process.platform === "win32" && !command.endsWith(".exe") && !command.endsWith(".cmd") && !command.endsWith(".bat")) {
    if (["docker", "kubectl", "npx", "npm", "pnpm", "yarn", "gradle", "trivy", "syft"].includes(command)) return resolveWindowsCommand(command)
  }
  return command
}

function resolveWindowsCommand(command: string) {
  for (const extension of [".exe", ".cmd", ".bat"]) {
    const candidate = `${command}${extension}`
    if (commandExistsOnPath(candidate)) return candidate
  }
  return `${command}.cmd`
}

function commandExistsOnPath(command: string) {
  const pathEnv = process.env.PATH || ""
  const separator = process.platform === "win32" ? ";" : ":"
  return pathEnv.split(separator).some((entry) => {
    if (!entry) return false
    return Bun.file(`${entry.replace(/[\\/]$/, "")}/${command}`).exists()
  })
}

function rejectShellWrapper(args: string[]) {
  const executable = args[0].toLowerCase().replace(/\.exe$|\.cmd$|\.bat$/, "")
  const first = args[1]?.toLowerCase()
  const second = args[2]?.toLowerCase()
  if ((executable === "bash" || executable === "sh") && first === "-c") throw new Error("Shell wrapper execution is forbidden; use argv arrays directly.")
  if (executable === "cmd" && first === "/c") throw new Error("cmd.exe /c execution is forbidden; use argv arrays directly.")
  if ((executable === "powershell" || executable === "pwsh") && (first === "-command" || first === "-encodedcommand" || second === "-command" || second === "-encodedcommand")) {
    throw new Error("PowerShell command-wrapper execution is forbidden; use argv arrays directly.")
  }
}

export async function gradleWrapperCommand(cwd = ".") {
  if (process.platform === "win32") return await Bun.file(`${cwd}/gradlew.bat`).exists() ? ".\\gradlew.bat" : platformCommand("gradle")
  return await Bun.file(`${cwd}/gradlew`).exists() ? "./gradlew" : "gradle"
}

export async function runRequired(args: string[], label = "Command", options: ProcessOptions = {}) {
  const result = await runProcess(args, options)
  if (result.code !== 0) throw new Error(`${label} failed (${result.code})\n${result.stdout}\n${result.stderr}`)
  return `${result.stdout}\n${result.stderr}`.trim()
}

export async function runShellCommand(command: string, options: ProcessOptions = {}): Promise<ProcessResult> {
  return runProcess(splitCommand(command), options)
}

export function splitCommand(command: string) {
  const tokens = command.match(/"[^"]*"|'[^']*'|\S+/g) || []
  return tokens.map((token) => {
    if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) return token.slice(1, -1)
    return token
  })
}
