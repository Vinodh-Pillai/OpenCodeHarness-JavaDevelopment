#!/usr/bin/env node
const path = require("node:path")
const { Client } = require("pg")

const root = path.resolve(process.env.CODEFACTORY_SELECTED_FOLDER || process.cwd())
const config = {
  once: process.argv.includes("--once"),
  pollMs: Number(process.env.CODEFACTORY_ROUTER_POLL_MS || 2000),
  postgresUrl: process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL || "postgresql://codefactory@192.168.4.102:30432/codefactory",
}

async function markRouteReady(client, task) {
  const existing = await client.query("select worker_id from worker_processes where task_id=$1 and status in ('supervisor_spawned','running') limit 1", [task.task_id])
  if (existing.rows[0]) return null
  const handoff = await client.query("select * from handoffs where task_id=$1 order by created_at desc limit 1", [task.task_id])
  await client.query("insert into task_events(event_id, run_id, task_id, event_type, payload) values ($1,$2,$3,'handoff_route_ready',$4::jsonb) on conflict do nothing", [`route-${task.task_id}-${Date.now()}`, task.run_id, task.task_id, JSON.stringify({ source_of_truth: "postgres", scheduler_required: true, handoff_id: handoff.rows[0]?.handoff_id || null })])
  return { run_id: task.run_id, task_id: task.task_id, role: task.role, status: "ready_for_scheduler", source_of_truth: "postgres" }
}

async function poll() {
  const client = new Client({ connectionString: config.postgresUrl })
  await client.connect()
  try {
    const tasks = (await client.query("select * from tasks where status in ('ready','retrying') order by created_at limit 100")).rows
    const routed = []
    for (const task of tasks) {
      const route = await markRouteReady(client, task)
      if (route) routed.push(route)
    }
    await client.query("insert into scheduler_state(scheduler_id, status, last_poll_at, heartbeat_at, metadata, updated_at) values ('handoff-router','running',now(),now(),$1::jsonb,now()) on conflict (scheduler_id) do update set status='running', last_poll_at=now(), heartbeat_at=now(), metadata=excluded.metadata, updated_at=now()", [JSON.stringify({ source_of_truth: "postgres", routed })])
    return routed
  } finally {
    await client.end()
  }
}

(async () => {
  do {
    await poll()
    if (config.once) break
    await new Promise((resolve) => setTimeout(resolve, config.pollMs))
  } while (true)
})().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
