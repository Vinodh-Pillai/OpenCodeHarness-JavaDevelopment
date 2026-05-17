const isWindows = process.platform === "win32"

export function platformCommand(command: string) {
  if (!isWindows) return command
  if (["bun", "gradle", "kubectl", "docker"].includes(command)) return `${command}.exe`
  if (["npm", "npx", "pnpm", "yarn"].includes(command)) return `${command}.cmd`
  return command
}

export function gradleWrapperCommand() {
  return isWindows ? "gradlew.bat" : "./gradlew"
}

export async function runProcess(args: string[], errorPrefix = "Command failed", outputLimit = 12000) {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`${errorPrefix} (${code})\n${stdout}\n${stderr}`)
  return `${stdout}\n${stderr}`.trim().slice(-outputLimit)
}

export async function runShellCommand(command: string, outputLimit = 12000) {
  const args = isWindows
    ? ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command]
    : ["bash", "-lc", command]

  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  return { code, stdout: stdout.slice(-outputLimit), stderr: stderr.slice(-outputLimit) }
}
