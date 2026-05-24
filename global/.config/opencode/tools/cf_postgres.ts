import { tool } from "@opencode-ai/plugin"

async function runPsql(sql: string) {
  const url = postgresReadOnlyUrl()
  const proc = Bun.spawn(["psql", url, "-X", "-v", "ON_ERROR_STOP=1", "-c", sql], { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`psql failed (${code})\n${stdout}\n${stderr}`)
  return `${stdout}\n${stderr}`.trim().slice(-12000)
}

function postgresReadOnlyUrl() {
  const url = process.env.CODEFACTORY_PG_READONLY_URL || process.env.CODEFACTORY_PG_URL || process.env.DATABASE_URL || "postgresql://codefactory@192.168.4.102:30432/codefactory"
  if (!url) throw new Error("A CodeFactory PostgreSQL URL is required for read-only PostgreSQL tools.")
  return url
}

function assertReadOnly(sql: string) {
  const denied = /\b(insert|update|delete|merge|drop|truncate|alter|create|grant|revoke|vacuum|reindex|copy\s+.+\s+from|call|do)\b/i
  if (denied.test(sql)) throw new Error("Denied non-read-only PostgreSQL operation.")
}

export const query_readonly = tool({
  description: "Run a read-only PostgreSQL query using CODEFACTORY_PG_READONLY_URL or the configured CodeFactory PostgreSQL URL.",
  args: { sql: tool.schema.string().describe("SELECT/EXPLAIN-only SQL.") },
  async execute(args) {
    assertReadOnly(args.sql)
    return await runPsql(args.sql)
  },
})

export const inspect_schema = tool({
  description: "List PostgreSQL public schema tables and columns for read-only analysis.",
  args: { table_pattern: tool.schema.string().default("%") },
  async execute(args) {
    return await runPsql(`select table_name, column_name, data_type, is_nullable from information_schema.columns where table_schema='public' and table_name like '${args.table_pattern.replace(/'/g, "''")}' order by table_name, ordinal_position`)
  },
})

export const explain_query = tool({
  description: "Run EXPLAIN (not ANALYZE) for a read-only PostgreSQL query.",
  args: { sql: tool.schema.string().describe("SELECT query to explain.") },
  async execute(args) {
    assertReadOnly(args.sql)
    return await runPsql(`explain ${args.sql}`)
  },
})

export const lock_snapshot = tool({
  description: "Capture a read-only PostgreSQL lock/activity snapshot.",
  args: {},
  async execute() {
    return await runPsql("select pid, state, wait_event_type, wait_event, left(query, 200) as query from pg_stat_activity where datname = current_database() order by state, pid")
  },
})
