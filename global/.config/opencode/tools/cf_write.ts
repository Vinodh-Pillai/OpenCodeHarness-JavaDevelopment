import { tool } from "@opencode-ai/plugin"
import path from "path"

function normalizeRelative(input: string, projectRoot?: string) {
  let candidate = input
  const isWindowsAbsolute = /^[a-zA-Z]:[\\/]/.test(input)
  const isAbsolute = path.isAbsolute(input) || isWindowsAbsolute || input.startsWith("//")
  if (isAbsolute) {
    if (!projectRoot) throw new Error(`Absolute paths require project_root: ${input}`)
    const root = path.resolve(projectRoot)
    const resolved = path.resolve(input)
    const rel = path.relative(root, resolved)
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Absolute path is outside project_root: ${input}`)
    }
    candidate = rel
  }
  const normalized = path.posix.normalize(candidate.replace(/\\/g, "/"))
  if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new Error(`Path traversal is not allowed: ${input}`)
  }
  return normalized === "." ? "" : normalized
}

function scopePrefix(scope: string, projectRoot?: string) {
  return normalizeRelative(scope, projectRoot).replace(/\/\*\*$/, "").replace(/\/\*$/, "")
}

function isAllowed(target: string, allowedScopes: string[], projectRoot?: string) {
  const normalized = normalizeRelative(target, projectRoot).toLowerCase()
  return allowedScopes.some(scope => {
    const prefix = scopePrefix(scope, projectRoot).toLowerCase()
    return normalized === prefix || normalized.startsWith(`${prefix}/`)
  })
}

export const validate_edit_scope = tool({
  description: "Validate whether a proposed file path is inside task edit_allowed scope. This tool does not modify files.",
  args: {
    target_path: tool.schema.string(),
    project_root: tool.schema.string().optional().describe("Absolute project root used only to normalize absolute in-root paths."),
    edit_allowed: tool.schema.array(tool.schema.string()).describe("Allowed path prefixes/globs from task packet."),
  },
  async execute(args) {
    const canonical_target = normalizeRelative(args.target_path, args.project_root)
    const canonical_scopes = args.edit_allowed.map(scope => scopePrefix(scope, args.project_root))
    const ok = isAllowed(args.target_path, args.edit_allowed, args.project_root)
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
