import { tool } from "@opencode-ai/plugin"
import { normalizeHarnessPath } from "./lib/cf_path"

export const preflight_files = tool({
  description: "Validate expected files/scopes before a task starts to prevent missing-file and path mismatch failures.",
  args: { files: tool.schema.array(tool.schema.string()), project_root: tool.schema.string().optional() },
  async execute(args) {
    const results = await Promise.all(args.files.map(async (file) => {
      const normalized = normalizeHarnessPath(file, args.project_root)
      const exists = normalized.ok ? await Bun.file(normalized.canonical).exists() : false
      return { file, canonical: normalized.canonical, ok: normalized.ok, exists, issues: normalized.issues }
    }))
    return JSON.stringify({ all_ok: results.every((r) => r.ok && r.exists), results }, null, 2)
  },
})

export const completion_gate = tool({
  description: "Check whether a slice has enough evidence to be considered functionally complete.",
  args: {
    changed_files: tool.schema.array(tool.schema.string()),
    acceptance_criteria: tool.schema.array(tool.schema.string()),
    validation_evidence: tool.schema.array(tool.schema.string()),
    review_evidence: tool.schema.array(tool.schema.string()).default([]),
  },
  async execute(args) {
    const failures = []
    if (!args.changed_files.length) failures.push("no changed files recorded")
    if (!args.acceptance_criteria.length) failures.push("no acceptance criteria recorded")
    if (!args.validation_evidence.length) failures.push("no validation evidence recorded")
    if (!args.review_evidence.length) failures.push("no independent review evidence recorded")
    return JSON.stringify({ complete: failures.length === 0, failures }, null, 2)
  },
})
