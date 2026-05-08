export const CodeFactorySafetyNet = async () => {
  const dangerous = [
    /rm\s+-rf\s+\//i,
    /rm\s+-rf/i,
    /kubectl\s+delete/i,
    /kubectl\s+apply.*-n\s+(prod|production|default)\b/i,
    /docker\s+login/i,
    /docker\s+system\s+prune/i,
    /git\s+push\s+--force/i,
    /git\s+reset\s+--hard/i,
    /Set-Location\s+[A-Z]:\\/i,
    /cd\s+[A-Z]:\\/i,
  ]

  return {
    "tool.execute.before": async (input, output) => {
      const args = output.args || {}
      const command = args.command || JSON.stringify(args)
      if (input.tool === "bash" || input.tool.startsWith("cf_kubernetes")) {
        if (dangerous.some((r) => r.test(command))) {
          throw new Error(`CodeFactorySafetyNet blocked dangerous command/tool call: ${command}`)
        }
      }
    },
  }
}
