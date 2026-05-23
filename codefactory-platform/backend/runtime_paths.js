const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "../..")
const defaultSelectedFolder = "C:\\Users\\vinog\\Documents\\projects\\StickAnimation"

function selectedFolder(value = process.env.CODEFACTORY_SELECTED_FOLDER) {
  return path.resolve(value || defaultSelectedFolder)
}

function runtimeRoot(value = process.env.CODEFACTORY_SELECTED_FOLDER) {
  return path.join(selectedFolder(value), ".agent-runtime", "current")
}

function runtimeRelative(file, value = process.env.CODEFACTORY_SELECTED_FOLDER) {
  return path.relative(selectedFolder(value), file).replaceAll("\\", "/")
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

module.exports = { root, selectedFolder, runtimeRoot, runtimeRelative, ensureRuntimeDirs, killProcessTree }
