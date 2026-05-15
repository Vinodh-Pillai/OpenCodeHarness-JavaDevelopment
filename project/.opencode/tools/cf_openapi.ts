import { tool } from "@opencode-ai/plugin"
import { requireHarnessPath } from "./lib/cf_path"

async function run(command: string) {
  const proc = Bun.spawn(["bash", "-lc", command], { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`OpenAPI command failed (${code})\n${stdout}\n${stderr}`)
  return `${stdout}\n${stderr}`.trim().slice(-12000)
}

export const validate = tool({
  description: "Validate an OpenAPI contract with npx swagger-cli when available.",
  args: { spec_path: tool.schema.string(), project_root: tool.schema.string().optional() },
  async execute(args) {
    const spec = requireHarnessPath(args.spec_path, args.project_root)
    return await run(`npx --yes @apidevtools/swagger-cli validate ${spec}`)
  },
})

export const summarize_contract = tool({
  description: "Return a bounded textual summary of an OpenAPI file for contract review.",
  args: { spec_path: tool.schema.string(), project_root: tool.schema.string().optional() },
  async execute(args) {
    const spec = requireHarnessPath(args.spec_path, args.project_root)
    const text = await Bun.file(spec).text()
    const paths = Array.from(text.matchAll(/^\s{2}([/][^:]+):/gm)).map((m) => m[1]).slice(0, 100)
    return JSON.stringify({ spec, path_count: paths.length, sample_paths: paths }, null, 2)
  },
})
