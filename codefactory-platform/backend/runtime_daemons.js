#!/usr/bin/env node
const fs = require("node:fs")
const fsp = require("node:fs/promises")
const path = require("node:path")
const { spawn, execFileSync } = require("node:child_process")
const { root, selectedFolder, runtimeRoot, runtimeRelative } = require("./runtime_paths")

const selectedFolderPath = selectedFolder()
const runtimeDir = path.join(runtimeRoot(selectedFolderPath), "scheduler")
const logDir = path.join(runtimeDir, "logs")
const pidFile = path.join(runtimeDir, "daemons.json")
const backendScript = path.join(root, "codefactory-platform/backend/app.py")
const schedulerScript = path.join(root, "codefactory-platform/backend/scheduler_daemon.js")
const watchdogScript = path.join(root, "codefactory-platform/backend/runtime_watchdog.js")
const restartRequestFile = path.join(runtimeDir, "restart-request.json")
const restartOpsDir = path.join(runtimeDir, "restart-ops")

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return fallback }
}

async function ensureDirs() { await fsp.mkdir(logDir, { recursive: true }) }
async function ensureRestartOps() { await fsp.mkdir(restartOpsDir, { recursive: true }) }

function isAlive(pid) {
  if (!pid) return false
  try { process.kill(Number(pid), 0); return true } catch { return false }
}

function listProcesses() {
  if (process.platform === "win32") {
    const script = "Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"
    const out = execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" })
    const parsed = JSON.parse(out || "[]")
    return (Array.isArray(parsed) ? parsed : [parsed]).map((item) => ({ pid: Number(item.ProcessId), command: item.CommandLine || "" })).filter((item) => item.pid)
  }
  const out = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" })
  return out.split(/\r?\n/).map((line) => {
    const match = line.trim().match(/^(\d+)\s+(.*)$/)
    return match ? { pid: Number(match[1]), command: match[2] } : null
  }).filter(Boolean)
}

function codefactoryDaemons() {
  return listProcesses().filter((proc) => {
    const command = proc.command.replaceAll("\\", "/")
    return command.includes("codefactory-platform/backend/scheduler_daemon.js") || command.includes("codefactory-platform/backend/app.py") || command.includes("codefactory-platform/backend/runtime_watchdog.js")
  })
}

function selectedProjectWorkers() {
  const selected = selectedFolderPath.replaceAll("\\", "/")
  return listProcesses().filter((proc) => {
    const command = proc.command.replaceAll("\\", "/")
    if (!command.includes(selected)) return false
    return command.includes("codefactory-platform/backend/worker_supervisor.js") || /(^|[\\s/])opencode(\.cmd|\.exe)?(\s|$)/i.test(command)
  })
}

function killProcess(pid) {
  if (!isAlive(pid)) return false
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" })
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

function openLog(name, stream) {
  return fs.openSync(path.join(logDir, `${name}.${stream}.log`), "a")
}

function spawnDaemon(command, args, name, env) {
  const stdout = openLog(name, "stdout")
  const stderr = openLog(name, "stderr")
  const proc = spawn(command, args, { cwd: root, detached: true, stdio: ["ignore", stdout, stderr], env })
  proc.unref()
  fs.closeSync(stdout)
  fs.closeSync(stderr)
  return proc
}

async function start() {
  await ensureDirs()
  const daemonEnv = { ...process.env, CODEFACTORY_SELECTED_FOLDER: selectedFolderPath }
  const existing = readJson(pidFile, {})
  const active = {
    backend_pid: isAlive(existing.backend_pid) ? existing.backend_pid : null,
    agent_orchestrator_pid: isAlive(existing.agent_orchestrator_pid) ? existing.agent_orchestrator_pid : null,
    runtime_watchdog_pid: isAlive(existing.runtime_watchdog_pid) ? existing.runtime_watchdog_pid : null,
  }
  if (!active.backend_pid) {
    const proc = spawnDaemon("python", [backendScript], "backend", daemonEnv)
    active.backend_pid = proc.pid
  }
  if (!active.agent_orchestrator_pid) {
    const proc = spawnDaemon(process.execPath, [schedulerScript], "agent-orchestrator", daemonEnv)
    active.agent_orchestrator_pid = proc.pid
  }
  if (!active.runtime_watchdog_pid) {
    const proc = spawnDaemon(process.execPath, [watchdogScript], "runtime-watchdog", daemonEnv)
    active.runtime_watchdog_pid = proc.pid
  }
  await fsp.writeFile(pidFile, JSON.stringify({ ...active, selected_folder: selectedFolderPath, updated_at: new Date().toISOString() }, null, 2))
  console.log(JSON.stringify({ ok: true, action: "start", ...active }, null, 2))
}

async function stop() {
  await ensureDirs()
  const daemons = codefactoryDaemons()
  const workers = selectedProjectWorkers()
  const killed = []
  for (const proc of [...workers, ...daemons]) if (killProcess(proc.pid)) killed.push(proc)
  await fsp.writeFile(pidFile, JSON.stringify({ backend_pid: null, agent_orchestrator_pid: null, runtime_watchdog_pid: null, stopped_at: new Date().toISOString(), killed }, null, 2))
  console.log(JSON.stringify({ ok: true, action: "stop", killed }, null, 2))
}

async function status() {
  await ensureDirs()
  const pids = readJson(pidFile, {})
  console.log(JSON.stringify({ ok: true, pid_file: pids, matching_processes: codefactoryDaemons(), matching_worker_processes: selectedProjectWorkers(), selected_folder: selectedFolderPath }, null, 2))
}

async function requestRestart() {
  await ensureDirs()
  await fsp.writeFile(restartRequestFile, JSON.stringify({ requested_at: new Date().toISOString(), reason: process.argv.slice(3).join(" ") || "manual non-blocking restart request" }, null, 2))
  console.log(JSON.stringify({ ok: true, action: "request-restart", path: path.relative(root, restartRequestFile).replaceAll("\\", "/") }, null, 2))
}

async function restartAsync() {
  await ensureDirs()
  await ensureRestartOps()
  const opId = `restart-${Date.now()}`
  const opFile = path.join(restartOpsDir, `${opId}.json`)
  const stdout = fs.openSync(path.join(logDir, `${opId}.stdout.log`), "a")
  const stderr = fs.openSync(path.join(logDir, `${opId}.stderr.log`), "a")
  await fsp.writeFile(opFile, JSON.stringify({ op_id: opId, status: "started", requested_at: new Date().toISOString(), timeout_seconds: 60, stdout_log: runtimeRelative(path.join(logDir, `${opId}.stdout.log`), selectedFolderPath), stderr_log: runtimeRelative(path.join(logDir, `${opId}.stderr.log`), selectedFolderPath) }, null, 2))
  const child = spawn(process.execPath, [__filename, "restart-child", opFile], { cwd: root, detached: true, stdio: ["ignore", stdout, stderr], env: process.env })
  child.unref()
  fs.closeSync(stdout)
  fs.closeSync(stderr)
  await fsp.writeFile(opFile, JSON.stringify({ op_id: opId, status: "spawned", helper_pid: child.pid, requested_at: new Date().toISOString(), timeout_seconds: 60, stdout_log: runtimeRelative(path.join(logDir, `${opId}.stdout.log`), selectedFolderPath), stderr_log: runtimeRelative(path.join(logDir, `${opId}.stderr.log`), selectedFolderPath) }, null, 2))
  console.log(JSON.stringify({ ok: true, action: "restart-async", op_id: opId, helper_pid: child.pid, op_file: path.relative(root, opFile).replaceAll("\\", "/") }, null, 2))
}

async function restartChild(opFile) {
  const started = Date.now()
  const update = async (patch) => {
    const current = readJson(opFile, {})
    await fsp.writeFile(opFile, JSON.stringify({ ...current, ...patch, updated_at: new Date().toISOString(), elapsed_ms: Date.now() - started }, null, 2))
  }
  await update({ status: "stopping" })
  await stop()
  await update({ status: "starting" })
  await start()
  await update({ status: "completed", completed_at: new Date().toISOString(), pid_file: readJson(pidFile, {}) })
}

const action = process.argv[2]
if (!["start", "stop", "restart", "restart-async", "restart-child", "status", "request-restart"].includes(action)) {
  console.error("usage: node codefactory-platform/backend/runtime_daemons.js <start|stop|restart|restart-async|status|request-restart>")
  process.exit(2)
}

;(async () => {
  if (action === "start") await start()
  if (action === "stop") await stop()
  if (action === "restart") { await stop(); await start() }
  if (action === "restart-async") await restartAsync()
  if (action === "restart-child") await restartChild(process.argv[3])
  if (action === "status") await status()
  if (action === "request-restart") await requestRestart()
  setImmediate(() => process.exit(0))
})().catch((error) => { console.error(error.stack || error.message); setImmediate(() => process.exit(1)) })
