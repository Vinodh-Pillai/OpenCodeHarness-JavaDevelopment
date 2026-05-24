const fs = require("fs")
const path = require("path")

const root = path.resolve(__dirname, "..")
const projectOpenCode = path.join(root, "project", ".opencode")
const outputDir = path.join(projectOpenCode, "context")
const chainPath = path.join(projectOpenCode, "config", "chain-of-command.json")

function readJson(filePath, fallback) {
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")) } catch { return fallback }
}

function exists(relativePath) {
  return fs.existsSync(path.join(root, relativePath))
}

function roleCategory(role) {
  if (["visioner", "primary-planner", "principal-product-owner", "principal-planner", "pir-initiator", "product-owner"].includes(role)) return "planning"
  if (["principal-engineer", "staff-engineer"].includes(role)) return "architecture_review"
  if (role === "developer") return "implementation"
  if (["tester", "ui-tester", "test-lead", "e2e-runner"].includes(role)) return "functional_test"
  if (["code-reviewer", "security-reviewer", "database-reviewer", "integration-agent"].includes(role)) return "review"
  if (role === "release-agent") return "release_validation"
  return "runtime_maintenance"
}

function toolGroups() {
  return {
    runtime: ["cf_runtime_*", "cf_run_matrix_*", "cf_orchestrator_*"],
    read_only_research: ["glob", "grep", "read", "cf_git_ro_*", "cf_context_*"],
    implementation_validation: ["cf_test_*", "cf_gradle_*", "cf_scope_audit_*"],
    release: ["cf_docker_*", "cf_kubernetes_*", "cf_kubernetes_ro_*"],
    security: ["cf_security_scan_*", "cf_policy_*"],
    contracts: ["cf_openapi_*", "cf_postgres_*", "cf_kafka_*"],
    browser_ui: ["playwright_browser_*", "cf_vision_ui_*"],
  }
}

function requiredRules(category) {
  const common = ["chain-of-command", "autonomous-selected-folder", "platform-agnostic-tools", "context-efficiency", "role-owned-folders-and-sessions"]
  if (category === "implementation") return [...common, "functional-delivery-quality"]
  if (category === "release_validation") return [...common, "background-daemon-operations"]
  return common
}

function roleToolGroups(role, category) {
  const groups = ["runtime", "read_only_research"]
  if (category === "implementation") groups.push("implementation_validation")
  if (category === "functional_test") groups.push("implementation_validation")
  if (["ui-tester", "e2e-runner"].includes(role)) groups.push("browser_ui")
  if (role === "release-agent") groups.push("release")
  if (role === "security-reviewer") groups.push("security")
  if (["database-reviewer", "integration-agent"].includes(role)) groups.push("contracts")
  return [...new Set(groups)]
}

function main() {
  const chain = readJson(chainPath, { roles: [], allowed_handoffs: {} })
  const roles = {}
  for (const role of chain.roles || []) {
    const category = roleCategory(role)
    const agentFile = `project/.opencode/agents/${role}.md`
    roles[role] = {
      primary_agent_file: exists(agentFile) ? agentFile : null,
      task_category: category,
      required_rules: requiredRules(category),
      tool_groups: roleToolGroups(role, category),
      handoff_targets: chain.allowed_handoffs?.[role] || [],
      route_contracts: (chain.route_contracts || []).filter((route) => (route.from_role || route.from) === role),
      context_budget: category === "implementation" ? "normal" : "tiny",
      read_first: ["task packet", "parent handoff", "dependency receipts", "role capability summary"],
      defer_until_needed: ["full rule files", "unrelated agent files", "long logs", "prior chat/session history"],
    }
  }
  const tools = toolGroups()
  const manifest = {
    generated_at: new Date().toISOString(),
    source_of_truth: "generated_from_project_opencode",
    context_mode: "slim",
    roles,
    task_categories: Object.fromEntries([...new Set(Object.values(roles).map((role) => role.task_category))].map((category) => [category, { required_rules: requiredRules(category), context_budget: category === "implementation" ? "normal" : "tiny" }])),
    tool_groups: tools,
  }
  fs.mkdirSync(outputDir, { recursive: true })
  fs.mkdirSync(path.join(outputDir, "roles"), { recursive: true })
  fs.writeFileSync(path.join(outputDir, "manifest.json"), JSON.stringify(manifest, null, 2))
  fs.writeFileSync(path.join(outputDir, "role-capabilities.json"), JSON.stringify(roles, null, 2))
  fs.writeFileSync(path.join(outputDir, "tool-groups.json"), JSON.stringify(tools, null, 2))
  for (const [role, capability] of Object.entries(roles)) {
    fs.writeFileSync(path.join(outputDir, "roles", `${role}.json`), JSON.stringify({ generated_at: manifest.generated_at, context_mode: "slim", role, ...capability }, null, 2))
  }
  console.log(path.relative(root, outputDir).replaceAll("\\", "/"))
}

main()
