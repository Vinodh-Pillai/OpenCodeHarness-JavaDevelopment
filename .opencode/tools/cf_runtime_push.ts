import { tool } from "@opencode-ai/plugin"

export const push_outbox = tool({
  description: "Report Postgres-native runtime status. File-backed outbox push is disabled because PostgreSQL is authoritative.",
  args: { selected_folder: tool.schema.string().default("."), dry_run: tool.schema.boolean().default(false), limit: tool.schema.number().optional() },
  async execute(args) {
    return JSON.stringify({ runtime_mode: "postgres", selected_folder: args.selected_folder, pushed: 0, archived: 0, pending: 0, note: "No file-backed outbox is used; runtime writes go directly to PostgreSQL via the backend API." }, null, 2)
  },
})
