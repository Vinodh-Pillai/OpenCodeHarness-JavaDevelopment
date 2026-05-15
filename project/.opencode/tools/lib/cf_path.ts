import path from "path"

export type PathIssueCode =
  | "empty_path"
  | "absolute_requires_project_root"
  | "outside_project_root"
  | "path_traversal"
  | "unc_path_denied"
  | "home_path_denied"

export type PathIssue = {
  code: PathIssueCode
  message: string
  input: string
}

export type NormalizePathResult = {
  input: string
  canonical: string
  ok: boolean
  issues: PathIssue[]
}

function issue(code: PathIssueCode, input: string, message: string): PathIssue {
  return { code, input, message }
}

function isWindowsAbsolute(input: string) {
  return /^[a-zA-Z]:[\\/]/.test(input)
}

function isUnc(input: string) {
  return input.startsWith("//") || input.startsWith("\\\\")
}

function isAbsolute(input: string) {
  return path.isAbsolute(input) || isWindowsAbsolute(input) || isUnc(input)
}

export function normalizeHarnessPath(input: string, projectRoot?: string): NormalizePathResult {
  const issues: PathIssue[] = []
  const raw = String(input || "").trim()
  if (!raw) {
    return { input, canonical: "", ok: false, issues: [issue("empty_path", input, "Path is empty.")] }
  }
  if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) {
    return { input, canonical: raw, ok: false, issues: [issue("home_path_denied", input, "Home-directory paths are ambiguous; use a project-root-relative path.")] }
  }
  if (isUnc(raw)) {
    return { input, canonical: raw.replace(/\\/g, "/"), ok: false, issues: [issue("unc_path_denied", input, "UNC/network paths are outside the project sandbox.")] }
  }

  let candidate = raw
  if (isAbsolute(raw)) {
    if (!projectRoot) {
      return { input, canonical: raw.replace(/\\/g, "/"), ok: false, issues: [issue("absolute_requires_project_root", input, "Absolute paths require project_root so they can be normalized safely.")] }
    }
    const root = path.resolve(projectRoot)
    const resolved = path.resolve(raw)
    const rel = path.relative(root, resolved)
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      return { input, canonical: rel.replace(/\\/g, "/"), ok: false, issues: [issue("outside_project_root", input, "Absolute path resolves outside project_root.")] }
    }
    candidate = rel
  }

  const canonical = path.posix.normalize(candidate.replace(/\\/g, "/"))
  if (canonical === ".." || canonical.startsWith("../") || canonical.includes("/../")) {
    issues.push(issue("path_traversal", input, "Path traversal is not allowed."))
  }
  return { input, canonical: canonical === "." ? "" : canonical, ok: issues.length === 0, issues }
}

export function requireHarnessPath(input: string, projectRoot?: string) {
  const result = normalizeHarnessPath(input, projectRoot)
  if (!result.ok) {
    throw new Error(JSON.stringify({ error: "invalid_path", ...result }, null, 2))
  }
  return result.canonical
}

export function scopePrefix(scope: string, projectRoot?: string) {
  return requireHarnessPath(scope, projectRoot).replace(/\/\*\*$/, "").replace(/\/\*$/, "")
}

export function isPathInScopes(target: string, allowedScopes: string[], projectRoot?: string) {
  const normalized = requireHarnessPath(target, projectRoot).toLowerCase()
  return allowedScopes.some((scope) => {
    const prefix = scopePrefix(scope, projectRoot).toLowerCase()
    return normalized === prefix || normalized.startsWith(`${prefix}/`)
  })
}
