import { tool } from "@opencode-ai/plugin"

const KNOWN_PREFIXES = ["cf_runtime_", "cf_message_", "cf_artifact_", "cf_context_", "cf_write_", "cf_test_", "cf_docker_", "cf_kubernetes_", "cf_tool_guard_", "context7_"]

export const diagnose_tool_call = tool({
  description: "Diagnose invalid tool-call names and return recovery guidance without executing the requested tool.",
  args: {
    tool_name: tool.schema.string(),
    intended_action: tool.schema.string().optional(),
  },
  async execute(args) {
    const name = args.tool_name.trim()
    const hasKnownPrefix = KNOWN_PREFIXES.some((prefix) => name.startsWith(prefix))
    const likelyIssues = []
    if (!name) likelyIssues.push("empty tool name")
    if (name.includes(".")) likelyIssues.push("dot-qualified names are often host-specific; use the exposed OpenCode tool name")
    if (name.includes(" ")) likelyIssues.push("tool names cannot contain spaces")
    if (/[A-Z]/.test(name)) likelyIssues.push("tool names are case-sensitive; local OpenCode tools use lower_snake_case")
    if (!hasKnownPrefix) likelyIssues.push("tool prefix is not permissioned in opencode.json")
    return JSON.stringify({
      tool_name: name,
      intended_action: args.intended_action || null,
      valid_prefix: hasKnownPrefix,
      likely_issues: likelyIssues,
      recovery: [
        "Check the tool is exported by a local .opencode/tools module or enabled MCP server.",
        "Check opencode.json permission has an allow/ask entry for the exact tool name or prefix.",
        "If the call depends on file paths, normalize to project-root-relative paths before retrying.",
        "If the process is stuck after repeated invalid calls, return to planner, choose a different allowed tool path, and record the failed call.",
      ],
    }, null, 2)
  },
})
