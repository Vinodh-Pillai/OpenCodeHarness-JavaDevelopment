const net = require("node:net")

const DEFAULT_REDIS_URL = "redis://192.168.4.102:30379"
const REDIS_DISABLED_VALUES = new Set(["0", "false", "no", "off", "disabled"])
const status = {
  enabled: false,
  url_configured: false,
  reachable: null,
  last_error: null,
}

function redisEnabled() {
  const flag = String(process.env.CODEFACTORY_REDIS_ENABLED || "").trim().toLowerCase()
  return flag === "1" || flag === "true" || flag === "yes" || flag === "on" || flag === "enabled"
}

function redisUrl() {
  return process.env.CODEFACTORY_REDIS_URL || DEFAULT_REDIS_URL
}

function updateRedisStatus(patch = {}) {
  status.enabled = redisEnabled()
  status.url_configured = Boolean(redisUrl())
  Object.assign(status, patch)
  return { ...status }
}

function redisStatus() {
  return updateRedisStatus()
}

function parseRedisUrl(value = redisUrl()) {
  const parsed = new URL(value)
  if (parsed.protocol !== "redis:") throw new Error(`unsupported Redis URL protocol: ${parsed.protocol}`)
  return {
    host: parsed.hostname || "127.0.0.1",
    port: Number(parsed.port || 6379),
    password: parsed.password ? decodeURIComponent(parsed.password) : "",
    db: parsed.pathname && parsed.pathname !== "/" ? Number(parsed.pathname.slice(1)) : 0,
  }
}

function encodeCommand(parts) {
  return `*${parts.length}\r\n${parts.map((part) => {
    const value = Buffer.from(String(part))
    return `$${value.length}\r\n${value.toString()}\r\n`
  }).join("")}`
}

function parseSimpleResponse(buffer) {
  const text = buffer.toString("utf8")
  if (text.startsWith("-")) throw new Error(text.split("\r\n")[0].slice(1))
  return text
}

function runRedisCommand(parts, timeoutMs = Number(process.env.CODEFACTORY_REDIS_TIMEOUT_MS || 250)) {
  return new Promise((resolve, reject) => {
    const target = parseRedisUrl()
    const socket = net.createConnection({ host: target.host, port: target.port })
    const chunks = []
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      error ? reject(error) : resolve(value)
    }
    const timer = setTimeout(() => finish(new Error("Redis command timed out")), timeoutMs)
    socket.on("error", (error) => finish(error))
    socket.on("data", (chunk) => chunks.push(chunk))
    socket.on("end", () => {
      try { finish(null, parseSimpleResponse(Buffer.concat(chunks))) } catch (error) { finish(error) }
    })
    socket.on("connect", () => {
      const commands = []
      if (target.password) commands.push(["AUTH", target.password])
      if (target.db) commands.push(["SELECT", target.db])
      commands.push(parts)
      socket.end(commands.map(encodeCommand).join(""))
    })
  })
}

async function publishRuntimeEvent(eventType, payload = {}) {
  if (!redisEnabled()) return updateRedisStatus({ enabled: false, published: false })
  const stream = process.env.CODEFACTORY_REDIS_STREAM || "cf:runtime-events"
  const channel = process.env.CODEFACTORY_REDIS_CHANNEL || "cf:scheduler-wakeup"
  const event = { event_type: eventType, ts: new Date().toISOString(), ...payload }
  const fields = Object.entries(event).flatMap(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])
  try {
    await runRedisCommand(["XADD", stream, "*", ...fields])
    await runRedisCommand(["PUBLISH", channel, JSON.stringify(event)])
    return updateRedisStatus({ reachable: true, last_error: null, published: true, stream, channel })
  } catch (error) {
    return updateRedisStatus({ reachable: false, last_error: error.message, published: false, error: error.message, stream, channel })
  }
}

function createPubSubListener(onMessage) {
  if (!redisEnabled()) return null
  const target = parseRedisUrl()
  const channel = process.env.CODEFACTORY_REDIS_CHANNEL || "cf:scheduler-wakeup"
  const socket = net.createConnection({ host: target.host, port: target.port })
  let buffer = ""
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8")
    if (buffer.includes(channel)) onMessage("redis")
    if (buffer.length > 16384) buffer = buffer.slice(-4096)
  })
  socket.on("connect", () => {
    updateRedisStatus({ reachable: true, last_error: null })
    const commands = []
    if (target.password) commands.push(["AUTH", target.password])
    if (target.db) commands.push(["SELECT", target.db])
    commands.push(["SUBSCRIBE", channel])
    socket.write(commands.map(encodeCommand).join(""))
  })
  socket.on("error", (error) => {
    updateRedisStatus({ reachable: false, last_error: error.message })
    onMessage(`redis_error:${error.message}`)
  })
  return { channel, close: () => socket.destroy() }
}

module.exports = { redisEnabled, redisUrl, redisStatus, publishRuntimeEvent, createPubSubListener }
