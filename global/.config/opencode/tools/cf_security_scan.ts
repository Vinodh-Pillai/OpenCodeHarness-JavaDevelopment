import { tool } from "@opencode-ai/plugin"

async function run(args: string[]) {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`security scan failed (${code})\n${stdout}\n${stderr}`)
  return `${stdout}\n${stderr}`.trim().slice(-12000)
}

export const trivy_fs = tool({ description: "Run Trivy filesystem scan for local/dev source.", args: { path: tool.schema.string().default(".") }, async execute(args) { if (args.path.includes("..")) throw new Error("Path traversal denied."); return await run(["trivy", "fs", "--scanners", "vuln,secret,misconfig", args.path]) } })
export const syft_sbom = tool({ description: "Generate Syft SBOM for local/dev source.", args: { path: tool.schema.string().default(".") }, async execute(args) { if (args.path.includes("..")) throw new Error("Path traversal denied."); return await run(["syft", args.path, "-o", "cyclonedx-json"]) } })
