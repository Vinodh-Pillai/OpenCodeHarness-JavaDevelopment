import { tool } from "@opencode-ai/plugin"
import { requireHarnessPath } from "./lib/cf_path"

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
