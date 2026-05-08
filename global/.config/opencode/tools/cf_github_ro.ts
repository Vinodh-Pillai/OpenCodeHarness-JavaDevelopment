import { tool } from "@opencode-ai/plugin"

async function run(args: string[]) {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`gh failed (${code})\n${stdout}\n${stderr}`)
  return `${stdout}\n${stderr}`.trim().slice(-12000)
}

export const repo_view = tool({ description: "Read GitHub repository metadata.", args: { repo: tool.schema.string().describe("owner/name") }, async execute(args) { return await run(["gh", "repo", "view", args.repo, "--json", "nameWithOwner,description,stargazerCount,forkCount,url"]) } })
export const search_repos = tool({ description: "Search GitHub repositories read-only.", args: { query: tool.schema.string(), limit: tool.schema.number().default(20) }, async execute(args) { return await run(["gh", "search", "repos", args.query, "--limit", String(args.limit), "--json", "fullName,stargazersCount,forksCount,description,url", "--sort", "stars"]) } })
export const pr_view = tool({ description: "Read GitHub PR metadata.", args: { pr: tool.schema.string().describe("PR number or URL") }, async execute(args) { return await run(["gh", "pr", "view", args.pr, "--json", "title,state,author,body,url,headRefName,baseRefName"]) } })
