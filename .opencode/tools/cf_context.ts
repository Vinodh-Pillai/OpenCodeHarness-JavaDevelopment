import { tool } from "@opencode-ai/plugin"
import path from "path"

const MAX_BYTES = 500 * 1024
const PROSE_EXTENSIONS = new Set([".md", ".txt", ".typ", ".typst", ".tex", ""])
const DENIED_EXTENSIONS = new Set([".env", ".json", ".yaml", ".yml", ".toml", ".lock", ".js", ".ts", ".py", ".sh", ".sql", ".html", ".css", ".xml"])

function normalizeRelative(input: string, projectRoot?: string) {
  let candidate = input
  const isWindowsAbsolute = /^[a-zA-Z]:[\\/]/.test(input)
  const isAbsolute = path.isAbsolute(input) || isWindowsAbsolute || input.startsWith("//")
  if (isAbsolute) {
    if (!projectRoot) throw new Error(`Absolute paths require project_root: ${input}`)
    const root = path.resolve(projectRoot)
    const resolved = path.resolve(input)
    const rel = path.relative(root, resolved)
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`Path outside project_root: ${input}`)
    candidate = rel
  }
  const normalized = path.posix.normalize(candidate.replace(/\\/g, "/"))
  if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) throw new Error(`Path traversal denied: ${input}`)
  return normalized === "." ? "" : normalized
}

function extFor(filePath: string) {
  const basename = path.basename(filePath).toLowerCase()
  if (basename === ".env" || basename.startsWith(".env.")) return ".env"
  return path.extname(filePath).toLowerCase()
}

export const assess_compression_target = tool({
  description: "Assess whether a context/memory file is safe to prose-compress. Does not read or write file contents.",
  args: {
    target_path: tool.schema.string(),
    project_root: tool.schema.string().optional(),
    size_bytes: tool.schema.number().optional(),
  },
  async execute(args) {
    const canonical_target = normalizeRelative(args.target_path, args.project_root)
    const extension = extFor(canonical_target)
    const denied = DENIED_EXTENSIONS.has(extension) || canonical_target.endsWith(".original.md")
    const prose = PROSE_EXTENSIONS.has(extension)
    const too_large = typeof args.size_bytes === "number" && args.size_bytes > MAX_BYTES
    const allowed = prose && !denied && !too_large
    return JSON.stringify({
      target_path: args.target_path,
      canonical_target,
      extension,
      allowed,
      too_large,
      max_bytes: MAX_BYTES,
      backup_required: allowed,
      preserve_exactly: ["code blocks", "inline code", "paths", "commands", "URLs", "env vars", "versions", "numbers", "dates"],
    }, null, 2)
  },
})
