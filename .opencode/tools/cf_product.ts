import { tool } from "@opencode-ai/plugin"

function splitBullets(input: string) {
  return input.split(/\r?\n/).map((x) => x.replace(/^[-*\d.\s]+/, "").trim()).filter(Boolean)
}

export const build_prd = tool({
  description: "Convert a raw request into a compact PRD skeleton with explicit gaps. Does not write files.",
  args: { request: tool.schema.string(), product: tool.schema.string().default("application") },
  async execute(args) {
    const bullets = splitBullets(args.request)
    return JSON.stringify({
      product: args.product,
      outcome: bullets[0] || args.request.slice(0, 160),
      users: [],
      jobs_to_be_done: bullets.slice(0, 5),
      non_goals: [],
      assumptions: [],
      open_questions: ["Who is the primary user?", "What exact behavior proves success?", "What data/security constraints apply?"],
      acceptance_tests_needed: true,
    }, null, 2)
  },
})

export const build_story_map = tool({
  description: "Create a story-map skeleton from PRD goals. Does not write files.",
  args: { goals: tool.schema.array(tool.schema.string()), actors: tool.schema.array(tool.schema.string()).default([]) },
  async execute(args) {
    const backbone = args.goals.map((goal, index) => ({ activity: `ACT-${index + 1}`, goal, slices: [`walking skeleton for ${goal}`, `happy path for ${goal}`, `edge/error paths for ${goal}`] }))
    return JSON.stringify({ actors: args.actors, backbone, mvp_rule: "first slice must be a functional walking skeleton, not infrastructure-only work" }, null, 2)
  },
})

export const build_slice_packet = tool({
  description: "Create a strict functional slice packet from a story. Does not write files.",
  args: {
    story: tool.schema.string(),
    bounded_context: tool.schema.string(),
    read_allowed: tool.schema.array(tool.schema.string()),
    edit_allowed: tool.schema.array(tool.schema.string()),
    validation: tool.schema.array(tool.schema.string()),
  },
  async execute(args) {
    return JSON.stringify({
      story: args.story,
      bounded_context: args.bounded_context,
      outcome: "one end-to-end observable behavior",
      tdd_required: true,
      acceptance_criteria: ["Given/When/Then criteria required before implementation"],
      read_allowed: args.read_allowed,
      edit_allowed: args.edit_allowed,
      validation: args.validation,
      completion_gate: "tests, contract, data/event boundary, and review evidence must pass",
    }, null, 2)
  },
})
