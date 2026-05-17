import { tool } from "@opencode-ai/plugin"
import { runRequired } from "./lib/cf_process"

function gradleExecutable() {
  return process.platform === "win32" ? "gradlew.bat" : "./gradlew"
}

function moduleArgs(module_path: string) {
  if (module_path.includes("..") || module_path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(module_path)) throw new Error("Use a project-relative module path.")
  return module_path && module_path !== "." ? ["-p", module_path] : []
}

export const test = tool({
  description: "Run Gradle tests for a project-relative module.",
  args: { module_path: tool.schema.string().default(".") },
  async execute(args) {
    return await runRequired([gradleExecutable(), ...moduleArgs(args.module_path), "test"], "Gradle command")
  },
})

export const check = tool({
  description: "Run Gradle check for a project-relative module.",
  args: { module_path: tool.schema.string().default(".") },
  async execute(args) {
    return await runRequired([gradleExecutable(), ...moduleArgs(args.module_path), "check"], "Gradle command")
  },
})

export const dependencies = tool({
  description: "Run Gradle dependency report for a project-relative module.",
  args: { module_path: tool.schema.string().default("."), configuration: tool.schema.string().default("runtimeClasspath") },
  async execute(args) {
    return await runRequired([gradleExecutable(), ...moduleArgs(args.module_path), "dependencies", "--configuration", args.configuration], "Gradle command")
  },
})

export const boot_run_dry_check = tool({
  description: "List Gradle Spring Boot tasks without starting the app.",
  args: { module_path: tool.schema.string().default(".") },
  async execute(args) {
    return await runRequired([gradleExecutable(), ...moduleArgs(args.module_path), "tasks", "--group", "application"], "Gradle command")
  },
})
