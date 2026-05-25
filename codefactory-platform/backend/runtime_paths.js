const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "../..")

function defaultRuntimeHome() {
  if (process.env.CODEFACTORY_RUNTIME_HOME) return path.resolve(process.env.CODEFACTORY_RUNTIME_HOME)
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || process.cwd(), "AppData", "Local"), "CodeFactory")
  return path.join(process.env.XDG_STATE_HOME || path.join(process.env.HOME || process.cwd(), ".local", "state"), "codefactory")
}

function runtimeHome() {
  return defaultRuntimeHome()
}

function selectedFolder(value = process.env.CODEFACTORY_SELECTED_FOLDER) {
  return path.resolve(value || process.cwd() || process.env.CODEFACTORY_SELECTED_FOLDER)
}

function runtimeRoot(value = process.env.CODEFACTORY_SELECTED_FOLDER) {
  if (process.env.CODEFACTORY_RUN_ID) return runRuntimeRoot(process.env.CODEFACTORY_RUN_ID)
  return serviceRuntimeRoot()
}

function serviceRuntimeRoot() {
  return path.join(runtimeHome(), "service")
}

function runRuntimeRoot(runId) {
  const safeRunId = String(runId || "unknown").replace(/[^A-Za-z0-9_.-]/g, "-")
  return path.join(runtimeHome(), "runs", safeRunId)
}

function runtimeRelative(file, value = process.env.CODEFACTORY_SELECTED_FOLDER) {
  const base = process.env.CODEFACTORY_RUN_ID ? runRuntimeRoot(process.env.CODEFACTORY_RUN_ID) : runtimeRoot(value)
  return path.relative(base, file).replaceAll("\\", "/")
}

function ensureRuntimeDirs(value = process.env.CODEFACTORY_SELECTED_FOLDER) {
  const runtime = runtimeRoot(value)
  fs.mkdirSync(path.join(runtime, "scheduler", "logs"), { recursive: true })
  fs.mkdirSync(path.join(runtime, "scheduler", "prompts"), { recursive: true })
  fs.mkdirSync(path.join(runtime, "worker-outbox"), { recursive: true })
  fs.mkdirSync(path.join(runtime, "sessions"), { recursive: true })
  fs.mkdirSync(path.join(runtime, "handoffs"), { recursive: true })
  return runtime
}

function killProcessTree(pid) {
  if (!pid) return false
  if (process.platform === "win32") {
    try {
      require("node:child_process").execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" })
      return true
    } catch {
      return false
    }
  }
  try {
    process.kill(Number(pid), "SIGTERM")
    return true
  } catch {
    return false
  }
}

module.exports = { root, selectedFolder, runtimeHome, serviceRuntimeRoot, runRuntimeRoot, runtimeRoot, runtimeRelative, ensureRuntimeDirs, killProcessTree }
