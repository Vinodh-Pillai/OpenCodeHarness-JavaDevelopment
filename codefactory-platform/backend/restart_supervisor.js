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
const schedulerScript = path.join(root, "codefactory-platform/backend/scheduler_daemon.js")
const watchdogScript = path.join(root, "codefactory-platform/backend/runtime_watchdog.js")
const timeoutMs = Number(process.env.CODEFACTORY_DAEMON_RESTART_TIMEOUT_MS || 60000)
const readinessTimeoutMs = Number(process.env.CODEFACTORY_DAEMON_READINESS_TIMEOUT_MS || 30000)
const backendUrl = process.env.CODEFACTORY_BACKEND_URL || process.env.CODEFACTORY_API_URL || "http://127.0.0.1:8711"

function argValue(name) {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : ""
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return fallback }
}

async function writeOp(opFile, patch, startedAt) {
  const current = readJson(opFile, {})
  await fsp.writeFile(opFile, JSON.stringify({ ...current, ...patch, updated_at: new Date().toISOString(), elapsed_ms: Date.now() - startedAt }, null, 2))
}

function execFileBounded(command, args, timeout) {
  return new Promise((resolve) => {
    execFile(command, args, { encoding: "utf8", timeout, windowsHide: true }, () => resolve())
  })
}

function isAlive(pid) {
  if (!pid) return false
  try { process.kill(Number(pid), 0); return true } catch { return false }
}

async function killPid(pid) {
  if (!pid) return false
  if (process.platform === "win32") {
    await execFileBounded("taskkill", ["/PID", String(pid), "/T", "/F"], 8000)
    return true
  }
  try { process.kill(Number(pid), "SIGTERM"); return true } catch { return false }
}

function pidFileDaemons() {
  const pids = readJson(pidFile, {})
  return [
    { pid: pids.backend_pid, command: backendScript, name: "backend" },
    { pid: pids.agent_orchestrator_pid, command: schedulerScript, name: "agent-orchestrator" },
    { pid: pids.runtime_watchdog_pid, command: watchdogScript, name: "runtime-watchdog" },
  ].filter((proc) => proc.pid && Number(proc.pid) !== process.pid && isAlive(proc.pid))
}

function openLog(name, stream) {
  fs.mkdirSync(logDir, { recursive: true })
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

async function stopKnownDaemons() {
  const killed = []
  for (const proc of pidFileDaemons()) {
    if (await killPid(proc.pid)) killed.push(proc)
  }
  await fsp.writeFile(pidFile, JSON.stringify({ backend_pid: null, agent_orchestrator_pid: null, runtime_watchdog_pid: null, stopped_at: new Date().toISOString(), killed, stop_mode: "restart_supervisor_pid_file_only" }, null, 2))
  return killed
}

async function startDaemons() {
  const env = { ...process.env, CODEFACTORY_SELECTED_FOLDER: selectedFolderPath }
  const existing = readJson(pidFile, {})
  const active = {
    backend_pid: isAlive(existing.backend_pid) ? existing.backend_pid : null,
    agent_orchestrator_pid: isAlive(existing.agent_orchestrator_pid) ? existing.agent_orchestrator_pid : null,
    runtime_watchdog_pid: isAlive(existing.runtime_watchdog_pid) ? existing.runtime_watchdog_pid : null,
  }
  if (!active.backend_pid) active.backend_pid = spawnPythonDaemon(backendScript, "backend", env).pid
  if (!active.agent_orchestrator_pid) active.agent_orchestrator_pid = spawnDaemon(process.execPath, [schedulerScript], "agent-orchestrator", env).pid
  if (!active.runtime_watchdog_pid) active.runtime_watchdog_pid = spawnDaemon(process.execPath, [watchdogScript], "runtime-watchdog", env).pid
  await fsp.writeFile(pidFile, JSON.stringify({ ...active, selected_folder: selectedFolderPath, updated_at: new Date().toISOString() }, null, 2))
  return active
}

function requestBackendHealth() {
  return new Promise((resolve, reject) => {
    const req = http.get(`${backendUrl}/api/scheduler`, { timeout: 3000 }, (res) => {
      res.resume()
      res.on("end", () => resolve(Boolean(res.statusCode && res.statusCode < 500)))
    })
    req.on("timeout", () => req.destroy(new Error("backend readiness timeout")))
    req.on("error", reject)
  })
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

async function runStart(opFile, startedAt) {
  await writeOp(opFile, { status: "starting" }, startedAt)
  const active = await startDaemons()
  await writeOp(opFile, { status: "waiting_for_readiness", pid_file: readJson(pidFile, {}) }, startedAt)
  const readiness = await waitForReadiness()
  await writeOp(opFile, { status: readiness.ok ? "completed" : "started_unready", completed_at: new Date().toISOString(), readiness, pid_file: readJson(pidFile, {}), active }, startedAt)
}

async function runRestart(opFile) {
  const startedAt = Date.now()
  await writeOp(opFile, { status: "supervisor_started", supervisor_pid: process.pid }, startedAt)
  const action = argValue("action") || "restart"
  const work = async () => {
    if (action === "start") {
      await runStart(opFile, startedAt)
      return
    }
    await writeOp(opFile, { status: "stopping" }, startedAt)
    const killed = await stopKnownDaemons()
    await writeOp(opFile, { status: "starting", killed }, startedAt)
    await runStart(opFile, startedAt)
  }
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`restart supervisor timed out after ${timeoutMs}ms`)), timeoutMs))
  try {
    await Promise.race([work(), timeout])
  } catch (error) {
    await writeOp(opFile, { status: "failed", failed_at: new Date().toISOString(), error: error.stack || error.message, pid_file: readJson(pidFile, {}) }, startedAt)
    process.exitCode = 1
  }
}

async function main() {
  const opFile = path.resolve(argValue("op-file"))
  if (!opFile) throw new Error("missing --op-file")
  await fsp.mkdir(path.dirname(opFile), { recursive: true })
  await fsp.mkdir(logDir, { recursive: true })
  await runRestart(opFile)
}

main().catch((error) => { console.error(error.stack || error.message); process.exit(1) })
