#!/usr/bin/env node
const fs = require("node:fs")
const fsp = require("node:fs/promises")
const path = require("node:path")
const http = require("node:http")
const { spawn, execFile } = require("node:child_process")
const { root, selectedFolder, serviceRuntimeRoot, runtimeRelative } = require("./runtime_paths")

const selectedFolderPath = selectedFolder()
const runtimeDir = path.join(serviceRuntimeRoot(), "scheduler")
const logDir = path.join(runtimeDir, "logs")
const pidFile = path.join(runtimeDir, "daemons.json")
const backendScript = path.join(root, "codefactory-platform/backend/app.py")
const schedulerScript = path.join(root, "codefactory-platform/backend/scheduler_python.py")
const watchdogScript = path.join(root, "codefactory-platform/backend/runtime_watchdog_python.py")
const restartSupervisorScript = path.join(root, "codefactory-platform/backend/restart_supervisor.js")
const restartRequestFile = path.join(runtimeDir, "restart-request.json")
const restartOpsDir = path.join(runtimeDir, "restart-ops")
const processListTimeoutMs = Number(process.env.CODEFACTORY_DAEMON_PROCESS_LIST_TIMEOUT_MS || 8000)
const processKillTimeoutMs = Number(process.env.CODEFACTORY_DAEMON_PROCESS_KILL_TIMEOUT_MS || 8000)
const restartTimeoutMs = Number(process.env.CODEFACTORY_DAEMON_RESTART_TIMEOUT_MS || 60000)
const readinessTimeoutMs = Number(process.env.CODEFACTORY_DAEMON_READINESS_TIMEOUT_MS || 30000)
const backendUrl = process.env.CODEFACTORY_BACKEND_URL || process.env.CODEFACTORY_API_URL || "http://127.0.0.1:8711"

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return fallback }
}

async function ensureDirs() { await fsp.mkdir(logDir, { recursive: true }) }
async function ensureRestartOps() { await fsp.mkdir(restartOpsDir, { recursive: true }) }

async function markStaleRestartOps() {
  await ensureRestartOps()
  const entries = await fsp.readdir(restartOpsDir).catch(() => [])
  const now = Date.now()
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue
    const file = path.join(restartOpsDir, entry)
    const op = readJson(file, null)
    if (!op || !["started", "spawned", "child_started", "stopping", "starting"].includes(op.status)) continue
    const requestedAt = Date.parse(op.requested_at || op.updated_at || "")
    const timeoutMs = Number(op.timeout_seconds || Math.ceil(restartTimeoutMs / 1000)) * 1000
    if (!requestedAt || now - requestedAt <= timeoutMs) continue
    await fsp.writeFile(file, JSON.stringify({ ...op, status: "timed_out", timed_out_at: new Date().toISOString(), elapsed_ms: now - requestedAt, error: `restart operation exceeded ${timeoutMs}ms without completion` }, null, 2))
  }
}

function isAlive(pid) {
  if (!pid) return false
  try { process.kill(Number(pid), 0); return true } catch { return false }
}

function execFileBounded(command, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: "utf8", timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr
        reject(error)
        return
      }
      resolve(stdout || "")
    })
  })
}

function parseCsvLine(line) {
  const values = []
  let current = ""
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (char === '"' && line[index + 1] === '"') {
      current += '"'
      index += 1
    } else if (char === '"') {
      quoted = !quoted
    } else if (char === "," && !quoted) {
      values.push(current)
      current = ""
    } else {
      current += char
    }
  }
  values.push(current)
  return values
}

async function listProcesses() {
  if (process.platform === "win32") {
    let out = ""
    try {
      out = await execFileBounded("wmic", ["process", "get", "ProcessId,CommandLine", "/format:csv"], processListTimeoutMs)
    } catch (error) {
      if (error.code !== "ENOENT") throw error
      try {
        const tasklist = await execFileBounded("tasklist", ["/V", "/FO", "CSV"], processListTimeoutMs)
        return tasklist.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).flatMap((line, index) => {
          if (index === 0) return []
          const values = parseCsvLine(line)
          const pid = Number(values[1])
          const title = values[values.length - 1] || ""
          return pid ? [{ pid, command: title }] : []
        })
      } catch {
        return []
      }
    }
    return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).flatMap((line) => {
      if (line.startsWith("Node,")) return []
      const values = parseCsvLine(line)
      const pid = Number(values[values.length - 1])
      const command = values.slice(1, -1).join(",")
      return pid ? [{ pid, command }] : []
    })
  }
  const out = await execFileBounded("ps", ["-eo", "pid=,args="], processListTimeoutMs)
  return out.split(/\r?\n/).map((line) => {
    const match = line.trim().match(/^(\d+)\s+(.*)$/)
    return match ? { pid: Number(match[1]), command: match[2] } : null
  }).filter(Boolean)
}

async function codefactoryDaemons() {
  const known = pidFileDaemons()
  if (known.length) return known
  const matched = (await listProcesses()).filter((proc) => {
    const command = proc.command.replaceAll("\\", "/")
    return command.includes("codefactory-platform/backend/scheduler_python.py") || command.includes("codefactory-platform/backend/app.py") || command.includes("codefactory-platform/backend/runtime_watchdog_python.py")
  })
  if (matched.length) return matched
  return known
}

function pidFileDaemons() {
  const pids = readJson(pidFile, {})
  return [
    { pid: pids.backend_pid, command: backendScript, name: "backend" },
    { pid: pids.agent_orchestrator_pid, command: schedulerScript, name: "agent-orchestrator" },
    { pid: pids.runtime_watchdog_pid, command: watchdogScript, name: "runtime-watchdog" },
  ].filter((proc) => proc.pid && Number(proc.pid) !== process.pid && isAlive(proc.pid))
}

async function selectedProjectWorkers() {
  if (process.platform === "win32") return []
  const harnessRoot = root.replaceAll("\\", "/")
  return (await listProcesses()).filter((proc) => {
    const command = proc.command.replaceAll("\\", "/")
    return command.includes(harnessRoot) && (command.includes("codefactory-platform/backend/worker_supervisor_python.py") || command.includes("codefactory-platform/backend/worker_supervisor.js"))
  })
}

async function killProcess(pid) {
  if (!isAlive(pid)) return false
  if (process.platform === "win32") {
    try {
      await execFileBounded("taskkill", ["/PID", String(pid), "/T", "/F"], processKillTimeoutMs)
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
  const proc = spawn(command, args, { cwd: root, detached: true, windowsHide: true, stdio: ["ignore", stdout, stderr], env })
  proc.unref()
  fs.closeSync(stdout)
  fs.closeSync(stderr)
  return proc
}

function spawnPythonDaemon(script, name, env) {
  return spawnDaemon(process.platform === "win32" ? "py" : "python3", ["-u", script], name, env)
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
    const proc = spawnPythonDaemon(backendScript, "backend", daemonEnv)
    active.backend_pid = proc.pid
  }
  if (!active.agent_orchestrator_pid) {
    const proc = spawnPythonDaemon(schedulerScript, "agent-orchestrator", daemonEnv)
    active.agent_orchestrator_pid = proc.pid
  }
  if (!active.runtime_watchdog_pid) {
    const proc = spawnPythonDaemon(watchdogScript, "runtime-watchdog", daemonEnv)
    active.runtime_watchdog_pid = proc.pid
  }
  await fsp.writeFile(pidFile, JSON.stringify({ ...active, selected_folder: selectedFolderPath, updated_at: new Date().toISOString() }, null, 2))
  console.log(JSON.stringify({ ok: true, action: "start", ...active }, null, 2))
}

async function launchSupervisor(action) {
  await ensureDirs()
  await ensureRestartOps()
  await markStaleRestartOps()
  const opId = `${action}-${Date.now()}`
  const opFile = path.join(restartOpsDir, `${opId}.json`)
  await fsp.writeFile(opFile, JSON.stringify({ op_id: opId, action, status: "requested", requested_at: new Date().toISOString(), timeout_seconds: Math.ceil(restartTimeoutMs / 1000), stdout_log: runtimeRelative(path.join(logDir, `${opId}.stdout.log`), selectedFolderPath), stderr_log: runtimeRelative(path.join(logDir, `${opId}.stderr.log`), selectedFolderPath) }, null, 2))
  const isWindows = process.platform === "win32" && process.env.CODEFACTORY_DAEMON_POWERSHELL_CHILD !== "1"
  const command = isWindows ? "powershell.exe" : process.execPath
  const args = isWindows
    ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "codefactory-platform/backend/runtime_daemons.ps1"), "-Action", action, "-OpFile", opFile]
    : [restartSupervisorScript, "--op-file", opFile, "--action", action]
  const proc = spawn(command, args, { cwd: root, detached: true, windowsHide: true, stdio: "ignore", env: { ...process.env, CODEFACTORY_SELECTED_FOLDER: selectedFolderPath } })
  proc.unref()
  const launcher = isWindows ? "powershell" : "node-detached"
  await fsp.writeFile(opFile, JSON.stringify({ op_id: opId, action, status: "supervisor_spawned", supervisor_pid: proc.pid, requested_at: new Date().toISOString(), timeout_seconds: Math.ceil(restartTimeoutMs / 1000), stdout_log: runtimeRelative(path.join(logDir, `${opId}.stdout.log`), selectedFolderPath), stderr_log: runtimeRelative(path.join(logDir, `${opId}.stderr.log`), selectedFolderPath), launcher }, null, 2))
  console.log(JSON.stringify({ ok: true, action, launcher, supervisor_pid: proc.pid, op_id: opId, op_file: path.relative(root, opFile).replaceAll("\\", "/"), timeout_seconds: Math.ceil(restartTimeoutMs / 1000) }, null, 2))
}

function requestBackendHealth() {
  return new Promise((resolve, reject) => {
    const req = http.get(`${backendUrl}/api/scheduler`, { timeout: 3000 }, (res) => {
      res.resume()
      res.on("end", () => resolve(res.statusCode && res.statusCode < 500))
    })
    req.on("timeout", () => req.destroy(new Error("backend readiness timeout")))
    req.on("error", reject)
  })
}

async function bootstrap() {
  await ensureDirs()
  const health = await waitForReadiness()
  if (health.ok) {
    console.log(JSON.stringify({ ok: true, action: "bootstrap", already_running: true, readiness: health, runtime_home: path.dirname(path.dirname(runtimeDir)) }, null, 2))
    return
  }
  await launchSupervisor("start")
}

async function waitForReadiness() {
  const deadline = Date.now() + readinessTimeoutMs
  let lastError = "not checked"
  while (Date.now() < deadline) {
    try {
      if (await requestBackendHealth()) return { ok: true, url: `${backendUrl}/api/scheduler` }
      lastError = "backend returned unhealthy status"
    } catch (error) {
      lastError = error.message
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return { ok: false, url: `${backendUrl}/api/scheduler`, error: lastError, timeout_ms: readinessTimeoutMs }
}

async function stop() {
  await ensureDirs()
  const daemons = await codefactoryDaemons()
  const workers = await selectedProjectWorkers()
  const killed = []
  for (const proc of [...workers, ...daemons]) if (await killProcess(proc.pid)) killed.push(proc)
  await fsp.writeFile(pidFile, JSON.stringify({ backend_pid: null, agent_orchestrator_pid: null, runtime_watchdog_pid: null, stopped_at: new Date().toISOString(), killed }, null, 2))
  console.log(JSON.stringify({ ok: true, action: "stop", killed }, null, 2))
}

async function stopPidFileDaemonsOnly() {
  await ensureDirs()
  const daemons = pidFileDaemons()
  const killed = []
  for (const proc of daemons) if (await killProcess(proc.pid)) killed.push(proc)
  await fsp.writeFile(pidFile, JSON.stringify({ backend_pid: null, agent_orchestrator_pid: null, runtime_watchdog_pid: null, stopped_at: new Date().toISOString(), killed, stop_mode: "pid_file_only" }, null, 2))
  console.log(JSON.stringify({ ok: true, action: "stop-pid-file-daemons", killed }, null, 2))
}

async function status() {
  await ensureDirs()
  const pids = readJson(pidFile, {})
  console.log(JSON.stringify({ ok: true, pid_file: pids, matching_processes: await codefactoryDaemons(), matching_worker_processes: await selectedProjectWorkers(), selected_folder: selectedFolderPath }, null, 2))
}

async function service(action) {
  console.log(JSON.stringify({ ok: false, action, deprecated: true, error: "Windows Task Scheduler integration is disabled. Use `python codefactory-platform/backend/runtime_daemons.py start` or backend bootstrap; the backend scheduler owns polling and recovery." }, null, 2))
  process.exitCode = 2
}

async function requestRestart() {
  await ensureDirs()
  await fsp.writeFile(restartRequestFile, JSON.stringify({ requested_at: new Date().toISOString(), reason: process.argv.slice(3).join(" ") || "manual non-blocking restart request" }, null, 2))
  console.log(JSON.stringify({ ok: true, action: "request-restart", path: path.relative(root, restartRequestFile).replaceAll("\\", "/") }, null, 2))
}

async function restartAsync() {
  await ensureDirs()
  await ensureRestartOps()
  await markStaleRestartOps()
  const opId = `restart-${Date.now()}`
  const opFile = path.join(restartOpsDir, `${opId}.json`)
  const stdoutLog = path.join(logDir, `${opId}.stdout.log`)
  const stderrLog = path.join(logDir, `${opId}.stderr.log`)
  await fsp.writeFile(opFile, JSON.stringify({ op_id: opId, status: "started", requested_at: new Date().toISOString(), timeout_seconds: Math.ceil(restartTimeoutMs / 1000), stdout_log: runtimeRelative(stdoutLog, selectedFolderPath), stderr_log: runtimeRelative(stderrLog, selectedFolderPath) }, null, 2))
  let stdout = null
  let stderr = null
  try {
    const stdio = process.platform === "win32" ? "ignore" : ["ignore", stdout = fs.openSync(stdoutLog, "a"), stderr = fs.openSync(stderrLog, "a")]
    const child = spawn(process.execPath, [__filename, "restart-child", opFile], { cwd: root, detached: true, windowsHide: true, stdio, env: { ...process.env, CODEFACTORY_SELECTED_FOLDER: selectedFolderPath } })
    child.on("error", async (error) => {
      await fsp.writeFile(opFile, JSON.stringify({ op_id: opId, status: "failed_to_spawn", failed_at: new Date().toISOString(), error: error.stack || error.message, timeout_seconds: Math.ceil(restartTimeoutMs / 1000), stdout_log: runtimeRelative(stdoutLog, selectedFolderPath), stderr_log: runtimeRelative(stderrLog, selectedFolderPath) }, null, 2)).catch(() => {})
    })
    child.unref()
    await fsp.writeFile(opFile, JSON.stringify({ op_id: opId, status: "spawned", helper_pid: child.pid, requested_at: new Date().toISOString(), timeout_seconds: Math.ceil(restartTimeoutMs / 1000), stdout_log: runtimeRelative(stdoutLog, selectedFolderPath), stderr_log: runtimeRelative(stderrLog, selectedFolderPath), windows_stdio_mode: process.platform === "win32" ? "ignore" : undefined }, null, 2))
    const result = { ok: true, action: "restart-async", launcher: "node", op_id: opId, helper_pid: child.pid, op_file: path.relative(root, opFile).replaceAll("\\", "/"), windows_stdio_mode: process.platform === "win32" ? "ignore" : undefined }
    console.log(JSON.stringify(result, null, 2))
    return { ...result, op_path: opFile }
  } catch (error) {
    await fsp.writeFile(opFile, JSON.stringify({ op_id: opId, status: "failed_to_spawn", failed_at: new Date().toISOString(), error: error.stack || error.message, timeout_seconds: Math.ceil(restartTimeoutMs / 1000), stdout_log: runtimeRelative(stdoutLog, selectedFolderPath), stderr_log: runtimeRelative(stderrLog, selectedFolderPath) }, null, 2))
    throw error
  } finally {
    if (stdout !== null) fs.closeSync(stdout)
    if (stderr !== null) fs.closeSync(stderr)
  }
}

async function restartAndWait() {
  await launchSupervisor("restart")
}

async function restartChild(opFile) {
  const started = Date.now()
  const update = async (patch) => {
    const current = readJson(opFile, {})
    await fsp.writeFile(opFile, JSON.stringify({ ...current, ...patch, updated_at: new Date().toISOString(), elapsed_ms: Date.now() - started }, null, 2))
  }
  const restartWork = async () => {
    await update({ status: "child_started", child_pid: process.pid })
    await update({ status: "stopping" })
    await stopPidFileDaemonsOnly()
    await update({ status: "starting" })
    await start()
    await update({ status: "waiting_for_readiness" })
    const readiness = await waitForReadiness()
    await update({ status: readiness.ok ? "completed" : "started_unready", completed_at: new Date().toISOString(), readiness, pid_file: readJson(pidFile, {}) })
  }
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`restart timed out after ${restartTimeoutMs}ms`)), restartTimeoutMs))
  try {
    await Promise.race([restartWork(), timeout])
  } catch (error) {
    await update({ status: "failed", failed_at: new Date().toISOString(), error: error.stack || error.message })
    throw error
  }
}

const action = process.argv[2]
if (!["start", "bootstrap", "stop", "restart", "restart-async", "restart-child", "status", "request-restart", "service-install", "service-uninstall", "service-status", "service-start"].includes(action)) {
  console.error("usage: python codefactory-platform/backend/runtime_daemons.py <start|bootstrap|stop|restart|restart-async|status|request-restart|service-install|service-uninstall|service-status|service-start>")
  process.exit(2)
}

;(async () => {
  if (action === "start") await launchSupervisor("start")
  if (action === "bootstrap") await bootstrap()
  if (action === "stop") await stop()
  if (action === "restart") await restartAndWait()
  if (action === "restart-async") await restartAsync()
  if (action === "restart-child") await restartChild(process.argv[3])
  if (action === "status") await status()
  if (action === "request-restart") await requestRestart()
  if (action === "service-install") await service("service-install")
  if (action === "service-uninstall") await service("service-uninstall")
  if (action === "service-status") await service("service-status")
  if (action === "service-start") await service("service-start")
  setImmediate(() => process.exit(0))
})().catch((error) => { console.error(error.stack || error.message); setImmediate(() => process.exit(1)) })
