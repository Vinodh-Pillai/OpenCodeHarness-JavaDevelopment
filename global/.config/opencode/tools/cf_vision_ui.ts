import path from "path"
import { tool } from "@opencode-ai/plugin"

function isWindowsAbsolute(input: string) {
  return /^[a-zA-Z]:[\\/]/.test(input)
}

function isUnc(input: string) {
  return input.startsWith("//") || input.startsWith("\\\\")
}

function isAbsolute(input: string) {
  return path.isAbsolute(input) || isWindowsAbsolute(input) || isUnc(input)
}

function requireHarnessPath(input: string, projectRoot?: string) {
  const raw = String(input || "").trim()
  if (!raw) {
    throw new Error(JSON.stringify({ error: "invalid_path", code: "empty_path", input, message: "Path is empty." }, null, 2))
  }
  if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) {
    throw new Error(JSON.stringify({ error: "invalid_path", code: "home_path_denied", input, message: "Home-directory paths are ambiguous; use a project-root-relative path." }, null, 2))
  }
  if (isUnc(raw)) {
    throw new Error(JSON.stringify({ error: "invalid_path", code: "unc_path_denied", input, message: "UNC/network paths are outside the project sandbox." }, null, 2))
  }

  let candidate = raw
  if (isAbsolute(raw)) {
    if (!projectRoot) {
      throw new Error(JSON.stringify({ error: "invalid_path", code: "absolute_requires_project_root", input, message: "Absolute paths require project_root so they can be normalized safely." }, null, 2))
    }
    const root = path.resolve(projectRoot)
    const resolved = path.resolve(raw)
    const rel = path.relative(root, resolved)
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(JSON.stringify({ error: "invalid_path", code: "outside_project_root", input, message: "Absolute path resolves outside project_root." }, null, 2))
    }
    candidate = rel
  }

  const canonical = path.posix.normalize(candidate.replace(/\\/g, "/"))
  if (canonical === ".." || canonical.startsWith("../") || canonical.includes("/../")) {
    throw new Error(JSON.stringify({ error: "invalid_path", code: "path_traversal", input, message: "Path traversal is not allowed." }, null, 2))
  }
  return canonical === "." ? "" : canonical
}

export const build_vision_checklist = tool({
  description: "Create a vision-model UI review checklist from design spec and screenshots. Does not call a model.",
  args: { design_spec_path: tool.schema.string(), screenshot_paths: tool.schema.array(tool.schema.string()), project_root: tool.schema.string().optional() },
  async execute(args) {
    const spec = requireHarnessPath(args.design_spec_path, args.project_root)
    const screenshots = args.screenshot_paths.map((p) => requireHarnessPath(p, args.project_root))
    return JSON.stringify({
      design_spec: spec,
      screenshots,
      vision_questions: [
        "Does the UI match the stated visual language?",
        "Are layout, spacing, and hierarchy consistent across desktop and mobile?",
        "Are interactive states visible and understandable?",
        "Are contrast, focus, and readability acceptable?",
        "What is the most likely user confusion or visual defect?",
      ],
      required_verdict: "pass/fail with screenshot-specific evidence",
    }, null, 2)
  },
})

export const visual_evidence_manifest = tool({
  description: "Create a visual evidence manifest for UI/design validation. Does not write files.",
  args: { screenshots: tool.schema.array(tool.schema.string()), traces: tool.schema.array(tool.schema.string()).default([]), accessibility_reports: tool.schema.array(tool.schema.string()).default([]), project_root: tool.schema.string().optional() },
  async execute(args) {
    return JSON.stringify({
      screenshots: args.screenshots.map((p) => requireHarnessPath(p, args.project_root)),
      traces: args.traces.map((p) => requireHarnessPath(p, args.project_root)),
      accessibility_reports: args.accessibility_reports.map((p) => requireHarnessPath(p, args.project_root)),
      complete: args.screenshots.length > 0 && args.accessibility_reports.length > 0,
    }, null, 2)
  },
})
