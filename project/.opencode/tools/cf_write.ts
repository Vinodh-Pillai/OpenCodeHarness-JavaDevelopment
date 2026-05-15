import { tool } from "@opencode-ai/plugin"
import { isPathInScopes, normalizeHarnessPath, scopePrefix } from "./lib/cf_path"

export const validate_edit_scope = tool({
  description: "Validate whether a proposed file path is inside task edit_allowed scope. This tool does not modify files.",
  args: {
    target_path: tool.schema.string(),
    project_root: tool.schema.string().optional().describe("Absolute project root used only to normalize absolute in-root paths."),
    edit_allowed: tool.schema.array(tool.schema.string()).describe("Allowed path prefixes/globs from task packet."),
  },
  async execute(args) {
    const target = normalizeHarnessPath(args.target_path, args.project_root)
    if (!target.ok) return JSON.stringify({ allowed: false, target_path: args.target_path, canonical_target: target.canonical, issues: target.issues }, null, 2)
    const canonical_target = target.canonical
    const canonical_scopes = args.edit_allowed.map(scope => scopePrefix(scope, args.project_root))
    const ok = isPathInScopes(args.target_path, args.edit_allowed, args.project_root)
    return JSON.stringify({ target_path: args.target_path, canonical_target, allowed: ok, checked_against: args.edit_allowed, canonical_scopes }, null, 2)
  },
})

export const normalize_task_paths = tool({
  description: "Normalize task packet read/edit paths into project-root-relative canonical paths. This tool does not modify files.",
  args: {
    read_allowed: tool.schema.array(tool.schema.string()).optional(),
    edit_allowed: tool.schema.array(tool.schema.string()).optional(),
    project_root: tool.schema.string().optional().describe("Absolute project root used only to normalize absolute in-root paths."),
  },
  async execute(args) {
    const read_allowed = (args.read_allowed || []).map(scope => scopePrefix(scope, args.project_root))
    const edit_allowed = (args.edit_allowed || []).map(scope => scopePrefix(scope, args.project_root))
    return JSON.stringify({ read_allowed, edit_allowed }, null, 2)
  },
})
