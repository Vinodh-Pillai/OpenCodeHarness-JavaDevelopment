import { tool } from "@opencode-ai/plugin"

async function run(command: string) {
  const proc = Bun.spawn(["bash", "-lc", command], { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`Gradle command failed (${code})\n${stdout}\n${stderr}`)
  return `${stdout}\n${stderr}`.trim().slice(-12000)
}

function moduleArg(module_path: string) {
  if (module_path.includes("..") || module_path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(module_path)) throw new Error("Use a project-relative module path.")
  return module_path && module_path !== "." ? `-p ${module_path}` : ""
}

export const test = tool({
  description: "Run Gradle tests for a project-relative module.",
  args: { module_path: tool.schema.string().default(".") },
  async execute(args) {
    return await run(`./gradlew ${moduleArg(args.module_path)} test`.trim())
  },
})

export const check = tool({
  description: "Run Gradle check for a project-relative module.",
  args: { module_path: tool.schema.string().default(".") },
  async execute(args) {
    return await run(`./gradlew ${moduleArg(args.module_path)} check`.trim())
  },
})

export const dependencies = tool({
  description: "Run Gradle dependency report for a project-relative module.",
  args: { module_path: tool.schema.string().default("."), configuration: tool.schema.string().default("runtimeClasspath") },
  async execute(args) {
    return await run(`./gradlew ${moduleArg(args.module_path)} dependencies --configuration ${args.configuration}`.trim())
  },
})

export const boot_run_dry_check = tool({
  description: "List Gradle Spring Boot tasks without starting the app.",
  args: { module_path: tool.schema.string().default(".") },
  async execute(args) {
    return await run(`./gradlew ${moduleArg(args.module_path)} tasks --group application`.trim())
  },
})
