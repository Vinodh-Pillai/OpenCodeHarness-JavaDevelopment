const fs = require("fs")
const path = require("path")

const root = path.resolve(__dirname, "..")
const hostGlobalRoot = path.join(process.env.USERPROFILE || process.env.HOME || "", ".config/opencode")
const validateHostGlobal = process.argv.includes("--host-global") || process.env.CODEFACTORY_VALIDATE_HOST_GLOBAL === "1"
const tierArg = process.argv.find((arg) => arg.startsWith("--tier="))
const validationTier = tierArg ? tierArg.slice("--tier=".length) : "full"
const validTiers = new Set(["fast", "tools", "schemas", "agents", "runtime", "full"])

function readJson(relativePath) {
  return JSON.parse(readText(relativePath))
}

function readText(relativePath) {
  const filePath = path.join(root, relativePath)
  if (fs.existsSync(filePath)) return fs.readFileSync(filePath, "utf8")
  if (fs.existsSync(`${filePath}.txt`)) return fs.readFileSync(`${filePath}.txt`, "utf8")
  return fs.readFileSync(filePath, "utf8")
}

function exists(relativePath) {
  const filePath = path.join(root, relativePath)
  return fs.existsSync(filePath) || fs.existsSync(`${filePath}.txt`)
}

function listFiles(relativeDir, predicate = () => true) {
  const dir = path.join(root, relativeDir)
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = `${relativeDir}/${entry.name}`
    if (entry.isDirectory()) out.push(...listFiles(child, predicate))
    else if (entry.isFile() && predicate(child)) out.push(child)
  }
  return out.sort()
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

assert(validTiers.has(validationTier), `unknown validation tier: ${validationTier}`)

function normalizeText(text) {
  return text.replace(/\r\n/g, "\n")
}

function assertNoStaleImplementationModelWording(relativePath) {
  const text = readText(relativePath)
  const stalePatterns = [
    /local-implementation\/Ram/,
    /gpt-5\.5 actual model/i,
    /compatibility label only/i,
    /Ram\/local implementation model/i,
    /Ram local implementation model/i,
    /Ram implementation/i,
    /local Ram model/i,
  ]
  for (const pattern of stalePatterns) {
    assert(!pattern.test(text), `${relativePath}: stale Ram/local-implementation/Ram or gpt-5.5 actual-model compatibility wording is forbidden`)
  }
}

function validateCanonicalModelRouting() {
  const routing = readJson("codefactory-platform/backend/model_routing.json")
  const expectedAliases = {
    planner: "openai/gpt-5.5",
    implementation: "local-implementation/Qwen/Qwen3.6-27B-FP8",
    review: "local-llm/Qwen/Qwen3.6-27B-FP8",
    retry: "openai/gpt-5.5",
    final_verification: "openai/gpt-5.5",
    interactive: "openai/gpt-5.5",
  }
  for (const [alias, model] of Object.entries(expectedAliases)) {
    assert(routing.aliases?.[alias] === model, `codefactory-platform/backend/model_routing.json: alias ${alias} must route to ${model}`)
  }
  for (const role of ["primary-planner", "principal-product-owner", "principal-planner", "principal-engineer", "pir-initiator", "product-owner", "staff-engineer"]) {
    assert(routing.role_aliases?.[role] === "planner", `codefactory-platform/backend/model_routing.json: ${role} must use planner alias`)
  }
  assert(routing.role_aliases?.developer === "implementation", "codefactory-platform/backend/model_routing.json: developer must use implementation alias")
  for (const role of ["code-reviewer", "tester", "ui-tester", "test-lead", "security-reviewer", "database-reviewer", "integration-agent", "release-agent", "runtime-maintainer"]) {
    assert(routing.role_aliases?.[role] === "review", `codefactory-platform/backend/model_routing.json: ${role} must use review alias`)
  }
  const supervisorPython = readText("codefactory-platform/backend/worker_supervisor_python.py")
  const supervisorJs = readText("codefactory-platform/backend/worker_supervisor.js")
  assert(supervisorPython.includes("from model_routing import model_for_role"), "worker_supervisor_python.py: must use canonical model routing loader")
  assert(!supervisorPython.includes('return "local-implementation/Qwen/Qwen3.6-27B-FP8"'), "worker_supervisor_python.py: must not hard-code implementation routing")
  assert(!supervisorPython.includes('return "local-llm/Qwen/Qwen3.6-27B-FP8"'), "worker_supervisor_python.py: must not hard-code local role routing")
  assert(supervisorJs.includes('require("./model_routing.json")'), "worker_supervisor.js: must load canonical model_routing.json")
  assert(!supervisorJs.includes('role === "developer") return "local-implementation/Qwen/Qwen3.6-27B-FP8"'), "worker_supervisor.js: must not hard-code developer routing")
}

function validateHarnessMirrors() {
  const manifest = readJson("tools/harness_mirrors.json")
  assert(Array.isArray(manifest), "tools/harness_mirrors.json: manifest must be an array")
  assert(!exists(".opencode/config/chain-of-command.json"), ".opencode/config/chain-of-command.json: root chain config is intentionally absent; use project/.opencode/config/chain-of-command.json as the source and global/.config/opencode/config/chain-of-command.json as its mirror")
  assert(manifest.some((entry) => entry.source === "project/.opencode/config/chain-of-command.json" && entry.mirrors.includes("global/.config/opencode/config/chain-of-command.json")), "tools/harness_mirrors.json: project chain-of-command config must mirror to global config; root .opencode/config/chain-of-command.json is intentionally absent")
  for (const entry of manifest) {
    assert(entry.source && Array.isArray(entry.mirrors), "tools/harness_mirrors.json: each entry requires source and mirrors")
    assert(!path.isAbsolute(entry.source) && !entry.source.includes(".."), `${entry.source}: mirror source must be project-relative`)
    const source = normalizeText(readText(entry.source))
    for (const mirror of entry.mirrors) {
      assert(!path.isAbsolute(mirror) && !mirror.includes(".."), `${mirror}: mirror path must be project-relative`)
      assert(exists(mirror), `${mirror}: missing harness mirror for ${entry.source}; run node tools/sync_harness_mirrors.js`)
      assert(normalizeText(readText(mirror)) === source, `${mirror}: stale harness mirror for ${entry.source}; run node tools/sync_harness_mirrors.js`)
    }
  }
}

function validateSchemaMirrorManifestLight() {
  const manifest = readJson("tools/harness_mirrors.json")
  const sources = new Set(manifest.map((entry) => entry.source))
  const mirrored = new Set()
  for (const entry of manifest) {
    mirrored.add(entry.source)
    for (const mirror of entry.mirrors || []) mirrored.add(mirror)
  }
  const localOnlySchemaSources = new Set([
    "project/.opencode/schemas/codegraph.schema.json",
    "project/.opencode/schemas/dashboard-task-matrix.schema.json",
    "project/.opencode/schemas/edge-case-test-matrix.schema.json",
    "project/.opencode/schemas/evidence-receipt.schema.json",
    "project/.opencode/schemas/intervention.schema.json",
    "project/.opencode/schemas/lock-record.schema.json",
    "project/.opencode/schemas/policy-event.schema.json",
    "project/.opencode/schemas/recovery-receipt.schema.json",
  ])
  const localOnlyToolSources = new Set([
    "project/.opencode/tools/cf_artifact.ts",
    "project/.opencode/tools/cf_context.ts",
    "project/.opencode/tools/cf_docker.ts",
    "project/.opencode/tools/cf_git_ro.ts",
    "project/.opencode/tools/cf_github_ro.ts",
    "project/.opencode/tools/cf_gradle.ts",
    "project/.opencode/tools/cf_kafka.ts",
    "project/.opencode/tools/cf_kubernetes.ts",
    "project/.opencode/tools/cf_kubernetes_ro.ts",
    "project/.opencode/tools/cf_message.ts",
    "project/.opencode/tools/cf_openapi.ts",
    "project/.opencode/tools/cf_policy.ts",
    "project/.opencode/tools/cf_postgres.ts",
    "project/.opencode/tools/cf_product.ts",
    "project/.opencode/tools/cf_runtime_push.ts",
    "project/.opencode/tools/cf_scope_audit.ts",
    "project/.opencode/tools/cf_security_scan.ts",
    "project/.opencode/tools/cf_spring_inspector.ts",
    "project/.opencode/tools/cf_test.ts",
    "project/.opencode/tools/cf_tool_guard.ts",
    "project/.opencode/tools/cf_vision_ui.ts",
    "project/.opencode/tools/cf_write.ts",
    "project/.opencode/tools/lib/cf_path.ts",
    "project/.opencode/tools/lib/cf_process.ts",
  ])
  for (const source of [...listFiles("project/.opencode/schemas", (file) => file.endsWith(".json")), ...listFiles("project/.opencode/fixtures", (file) => file.endsWith(".json"))]) {
    assert(sources.has(source) || localOnlySchemaSources.has(source), `${source}: missing mirror manifest entry or explicit local-only schema/fixture policy`)
    assert(exists(source), `${source}: mirror manifest source missing`)
  }
  for (const source of localOnlySchemaSources) {
    assert(!sources.has(source), `${source}: local-only schema must not be in mirror manifest without a global mirror`)
    assert(exists(source), `${source}: local-only schema source missing`)
  }
  for (const source of listFiles("project/.opencode/tools", (file) => file.endsWith(".ts") && (/\/cf_[^/]+\.ts$/.test(file) || /\/lib\/cf_[^/]+\.ts$/.test(file)))) {
    assert(mirrored.has(source) || localOnlyToolSources.has(source), `${source}: missing mirror manifest entry or explicit local-only tool policy`)
    assert(exists(source), `${source}: tool source missing`)
  }
  for (const source of localOnlyToolSources) {
    assert(!mirrored.has(source), `${source}: local-only tool must not be in mirror manifest without a global mirror`)
    assert(exists(source), `${source}: local-only tool source missing`)
  }
}

function validateMirroredChangedPaths() {
  const changed = (process.env.CODEFACTORY_CHANGED_PATHS || "")
    .split(/[\n,;]/)
    .map((item) => item.trim().replace(/\\/g, "/"))
    .filter(Boolean)
  if (changed.length === 0) return
  const manifest = readJson("tools/harness_mirrors.json")
  const mirrored = new Set()
  for (const entry of manifest) {
    mirrored.add(entry.source)
    for (const mirror of entry.mirrors || []) mirrored.add(mirror)
  }
  for (const changedPath of changed) {
    if (/^(\.opencode|project\/\.opencode|project\/opencode\.jsonc|global\/\.config\/opencode)\//.test(changedPath) || changedPath === ".opencode/opencode.jsonc") {
      const localOnlyChangedPath = new Set([
        "project/.opencode/schemas/codegraph.schema.json",
        "project/.opencode/schemas/dashboard-task-matrix.schema.json",
        "project/.opencode/schemas/edge-case-test-matrix.schema.json",
        "project/.opencode/schemas/evidence-receipt.schema.json",
        "project/.opencode/schemas/intervention.schema.json",
        "project/.opencode/schemas/lock-record.schema.json",
        "project/.opencode/schemas/policy-event.schema.json",
        "project/.opencode/schemas/recovery-receipt.schema.json",
        ".opencode/tools/cf_artifact.ts",
        ".opencode/tools/cf_context.ts",
        ".opencode/tools/cf_docker.ts",
        ".opencode/tools/cf_git_ro.ts",
        ".opencode/tools/cf_github_ro.ts",
        ".opencode/tools/cf_gradle.ts",
        ".opencode/tools/cf_kafka.ts",
        ".opencode/tools/cf_kubernetes.ts",
        ".opencode/tools/cf_kubernetes_ro.ts",
        ".opencode/tools/cf_message.ts",
        ".opencode/tools/cf_openapi.ts",
        ".opencode/tools/cf_policy.ts",
        ".opencode/tools/cf_postgres.ts",
        ".opencode/tools/cf_product.ts",
        ".opencode/tools/cf_runtime_push.ts",
        ".opencode/tools/cf_scope_audit.ts",
        ".opencode/tools/cf_security_scan.ts",
        ".opencode/tools/cf_spring_inspector.ts",
        ".opencode/tools/cf_test.ts",
        ".opencode/tools/cf_tool_guard.ts",
        ".opencode/tools/cf_vision_ui.ts",
        ".opencode/tools/cf_write.ts",
        ".opencode/tools/lib/cf_path.ts",
        ".opencode/tools/lib/cf_process.ts",
        "global/.config/opencode/tools/cf_artifact.ts",
        "global/.config/opencode/tools/cf_context.ts",
        "global/.config/opencode/tools/cf_docker.ts",
        "global/.config/opencode/tools/cf_git_ro.ts",
        "global/.config/opencode/tools/cf_github_ro.ts",
        "global/.config/opencode/tools/cf_gradle.ts",
        "global/.config/opencode/tools/cf_kafka.ts",
        "global/.config/opencode/tools/cf_kubernetes.ts",
        "global/.config/opencode/tools/cf_kubernetes_ro.ts",
        "global/.config/opencode/tools/cf_message.ts",
        "global/.config/opencode/tools/cf_openapi.ts",
        "global/.config/opencode/tools/cf_policy.ts",
        "global/.config/opencode/tools/cf_postgres.ts",
        "global/.config/opencode/tools/cf_product.ts",
        "global/.config/opencode/tools/cf_runtime_push.ts",
        "global/.config/opencode/tools/cf_scope_audit.ts",
        "global/.config/opencode/tools/cf_security_scan.ts",
        "global/.config/opencode/tools/cf_spring_inspector.ts",
        "global/.config/opencode/tools/cf_test.ts",
        "global/.config/opencode/tools/cf_vision_ui.ts",
        "global/.config/opencode/tools/cf_write.ts",
        "global/.config/opencode/tools/lib/cf_path.ts",
        "global/.config/opencode/tools/lib/cf_process.ts",
        "project/.opencode/tools/cf_artifact.ts",
        "project/.opencode/tools/cf_context.ts",
        "project/.opencode/tools/cf_docker.ts",
        "project/.opencode/tools/cf_git_ro.ts",
        "project/.opencode/tools/cf_github_ro.ts",
        "project/.opencode/tools/cf_gradle.ts",
        "project/.opencode/tools/cf_kafka.ts",
        "project/.opencode/tools/cf_kubernetes.ts",
        "project/.opencode/tools/cf_kubernetes_ro.ts",
        "project/.opencode/tools/cf_message.ts",
        "project/.opencode/tools/cf_openapi.ts",
        "project/.opencode/tools/cf_policy.ts",
        "project/.opencode/tools/cf_postgres.ts",
        "project/.opencode/tools/cf_product.ts",
        "project/.opencode/tools/cf_runtime_push.ts",
        "project/.opencode/tools/cf_scope_audit.ts",
        "project/.opencode/tools/cf_security_scan.ts",
        "project/.opencode/tools/cf_spring_inspector.ts",
        "project/.opencode/tools/cf_test.ts",
        "project/.opencode/tools/cf_tool_guard.ts",
        "project/.opencode/tools/cf_vision_ui.ts",
        "project/.opencode/tools/cf_write.ts",
        "project/.opencode/tools/lib/cf_path.ts",
        "project/.opencode/tools/lib/cf_process.ts",
      ]).has(changedPath)
      assert(mirrored.has(changedPath) || localOnlyChangedPath, `${changedPath}: changed mirrored harness path is not covered by tools/harness_mirrors.json or explicit local-only policy`)
    }
  }
}

function validateRunScopedWorkerRuntimeGuidance() {
  const scheduler = readText("codefactory-platform/backend/scheduler_python.py")
  const supervisor = readText("codefactory-platform/backend/worker_supervisor_python.py")
  const schedulerCanonical = scheduler.split("CANONICAL_TERMINAL_ARTIFACTS =", 2)[1].split("}\n", 1)[0]
  const supervisorCanonical = supervisor.split("CANONICAL_TERMINAL_ARTIFACTS =", 2)[1].split("}\n", 1)[0]
  assert(scheduler.includes("selected_run_runtime_root:"), "scheduler bootstrap must inject selected_run_runtime_root")
  assert(scheduler.includes("Run-scoped hard rule"), "scheduler bootstrap must include run-scoped hard rule")
  assert(scheduler.includes("legacy-read:evidence:"), "scheduler bootstrap must require explicit legacy-read evidence marker")
  assert(!/\.agent-runtime\/current\/(planning|product|engineering|developer|tests)/.test(schedulerCanonical), "scheduler canonical terminal artifacts must not use legacy write roots")
  assert(!scheduler.includes('"legacy_worker_outbox_path"'), "scheduler bootstrap must not advertise legacy worker outbox path")
  assert(supervisor.includes("require_no_legacy_worker_outbox_write_fields"), "worker supervisor must reject legacy worker-outbox write fields")
  assert(supervisor.includes("__legacy_worker_outbox_path"), "worker supervisor must tag legacy worker-outbox files for rejection")
  assert(!/\.agent-runtime\/current\/(planning|product|engineering|developer|tests)/.test(supervisorCanonical), "supervisor canonical terminal artifacts must not use legacy write roots")
  assert(!supervisor.includes('"legacy_worker_outbox_path"'), "supervisor must not advertise legacy worker outbox path")

  for (const catalogPath of [
    "project/.opencode/agents/primary-planner.md",
    "project/.opencode/agents/principal-product-owner.md",
    "project/.opencode/agents/principal-planner.md",
    "project/.opencode/agents/product-owner.md",
    "project/.opencode/agents/staff-engineer.md",
    "project/.opencode/agents/developer.md",
    "project/.opencode/rules/chain-of-command.md",
    "project/.opencode/rules/role-owned-folders-and-sessions.md",
    "project/.opencode/rules/autonomous-selected-folder.md",
  ]) {
    const text = readText(catalogPath)
    assert(!/under `?\.agent-runtime\/current\/(assumptions|sessions|shards|handoffs|planning|product|engineering|developer)/.test(text), `${catalogPath}: must not present .agent-runtime/current as native write target`)
  }
}

function validateReauditHarnessGuidance() {
  for (const rulePath of [
    ".opencode/rules/chain-of-command.md",
    "project/.opencode/rules/chain-of-command.md",
    "global/.config/opencode/rules/chain-of-command.md",
  ]) {
    assertNoStaleImplementationModelWording(rulePath)
    const text = readText(rulePath)
    assert(text.includes("First-attempt CodeFactory planner roles use the canonical `planner` alias"), `${rulePath}: chain rule must document canonical planner alias routing`)
    assert(text.includes("currently `openai/gpt-5.5`"), `${rulePath}: planner alias must currently use GPT-5.5`)
    assert(text.includes("first-attempt developer implementation uses the canonical `implementation` alias"), `${rulePath}: chain rule must document local implementation alias routing`)
    assert(text.includes("implementation_model: local-implementation/Qwen/Qwen3.6-27B-FP8"), `${rulePath}: developer packets must require local implementation model`)
    assert(text.includes("verification_model: openai/gpt-5.5"), `${rulePath}: developer packets must require GPT-5.5 verification`)
    assert(!text.includes("implementation_model: openai/gpt-5.5"), `${rulePath}: stale GPT-only implementation routing remains`)
    assert(!text.includes("GPT-5.5-only model routing"), `${rulePath}: stale GPT-only compatibility language remains`)
  }

  validateCanonicalModelRouting()

  for (const agentPath of [
    ".opencode/agents/developer.md",
    "project/.opencode/agents/developer.md",
    "global/.config/opencode/agents/developer.md",
  ]) {
    assertNoStaleImplementationModelWording(agentPath)
    const text = readText(agentPath)
    assert(/^model: local-implementation\/Qwen\/Qwen3\.6-27B-FP8$/m.test(text), `${agentPath}: developer first-attempt implementation model must be local-implementation/Qwen/Qwen3.6-27B-FP8`)
    assert(text.includes("retries and final verification use `openai/gpt-5.5`"), `${agentPath}: developer must document openai/gpt-5.5 retry/final verification`)
  }

  for (const rulePath of [
    ".opencode/rules/background-daemon-operations.md",
    "project/.opencode/rules/background-daemon-operations.md",
    "global/.config/opencode/rules/background-daemon-operations.md",
  ]) {
    const text = readText(rulePath)
    assert(text.includes('Start-Process -FilePath "conhost.exe"'), `${rulePath}: Windows daemon start/restart must use headless conhost`)
    assert(text.includes("runtime_daemons.ps1"), `${rulePath}: Windows daemon start/restart must use runtime_daemons.ps1 wrapper`)
    assert(text.includes("Running `python codefactory-platform/backend/runtime_daemons.py start`"), `${rulePath}: direct foreground runtime_daemons.py start must be forbidden`)
    assert(!text.includes('Start-Process -FilePath "python"'), `${rulePath}: stale python Start-Process daemon launcher remains`)
    assert(!text.includes("helper_pid"), `${rulePath}: stale helper_pid launcher guidance remains`)
    assert(!text.includes("prefer a headless `Start-Process` wrapper"), `${rulePath}: daemon wrapper guidance must be mandatory, not preferred`)
  }

  for (const rulePath of [
    ".opencode/rules/platform-agnostic-tools.md",
    "project/.opencode/rules/platform-agnostic-tools.md",
    "global/.config/opencode/rules/platform-agnostic-tools.md",
    ".opencode/rules/autonomous-selected-folder.md",
    "project/.opencode/rules/autonomous-selected-folder.md",
    "global/.config/opencode/rules/autonomous-selected-folder.md",
  ]) {
    const text = readText(rulePath)
    assert(text.includes("selected_folder"), `${rulePath}: selected-folder path guidance missing`)
    assert(text.includes("project-relative"), `${rulePath}: project-relative path guidance missing`)
  }

  const commandCatalog = readText("docs/codefactory-command-catalog.md")
  assert(/### `cf-slice`[\s\S]*?- Default agent: `principal-planner`/.test(commandCatalog), "docs/codefactory-command-catalog.md: cf-slice must route to principal-planner")
  assert(/### `cf-slices`[\s\S]*?- Default agent: `interactive-agent`/.test(commandCatalog), "docs/codefactory-command-catalog.md: cf-slices must remain runtime display route")
  assert(/### `cf-plan-slices`[\s\S]*?- Default agent: `principal-planner`/.test(commandCatalog), "docs/codefactory-command-catalog.md: cf-plan-slices must route to principal-planner")
  for (const filePath of [
    ".opencode/opencode.jsonc",
    "project/opencode.jsonc",
    "global/.config/opencode/opencode.jsonc",
    "docs/codefactory-vertical-slice-dag-engine.md",
    "docs/codefactory-command-catalog.md",
    "docs/codefactory-harness-complete-guide.md",
    "docs/scheduler-runtime.md",
  ]) {
    const text = readText(filePath)
    assert(!text.includes("vertical_slice_dag_throughput"), `${filePath}: deprecated delivery mode vertical_slice_dag_throughput remains; use throughput_parallel`)
  }

  const completeGuide = readText("docs/codefactory-harness-complete-guide.md")
  assert(completeGuide.includes("selected_run_runtime_root/assumptions/**"), "docs/codefactory-harness-complete-guide.md: assumption docs must use selected_run_runtime_root")
  assert(completeGuide.includes("parent_return_to_owning_planner_branch"), "docs/codefactory-harness-complete-guide.md: role flow must not return to Visioner")
  assert(completeGuide.includes("product_owner_closure -> parent_return_resume"), "docs/codefactory-harness-complete-guide.md: workflow stage docs must use parent_return_resume")
  assert(completeGuide.includes('Start-Process -FilePath "conhost.exe"'), "docs/codefactory-harness-complete-guide.md: daemon docs must use headless conhost")
  assert(!completeGuide.includes('Start-Process -FilePath "python"'), "docs/codefactory-harness-complete-guide.md: stale python daemon launcher remains")

  for (const agentPath of [
    ...fs.readdirSync(path.join(root, ".opencode/agents")).filter((name) => name.endsWith(".md")).map((name) => `.opencode/agents/${name}`),
    ...fs.readdirSync(path.join(root, "project/.opencode/agents")).filter((name) => name.endsWith(".md")).map((name) => `project/.opencode/agents/${name}`),
    ...fs.readdirSync(path.join(root, "global/.config/opencode/agents")).filter((name) => name.endsWith(".md")).map((name) => `global/.config/opencode/agents/${name}`),
  ]) {
    const text = readText(agentPath)
    assert(!/under `?\.agent-runtime\/current\/assumptions\/?`?/.test(text), `${agentPath}: stale legacy assumptions write instruction remains`)
  }

  for (const agent of [
    "build-error-resolver", "consensus-agent", "cpp-build-resolver", "cpp-reviewer", "doc-updater", "docs-lookup", "e2e-runner", "feature-extractor", "go-build-resolver", "go-reviewer", "harness-optimizer", "interactive-agent", "java-build-resolver", "java-reviewer", "loop-operator", "planner", "priority-council", "product-strategist", "python-reviewer", "python-reviewer-alt", "refactor-cleaner", "release-agent", "runtime-maintainer", "rust-reviewer", "tdd-guide", "test-lead", "tester", "ui-tester",
  ]) {
    const projectAgent = `project/.opencode/agents/${agent}.md`
    const globalAgent = `global/.config/opencode/agents/${agent}.md`
    assert(exists(projectAgent), `${projectAgent}: missing specialist agent mirror source`)
    assert(exists(globalAgent), `${globalAgent}: missing specialist agent mirror`)
    assert(normalizeText(readText(projectAgent)) === normalizeText(readText(globalAgent)), `${globalAgent}: stale specialist agent mirror for ${projectAgent}`)
  }
}

function assertProjectRelativeGraphPath(value, context) {
  assert(typeof value === "string" && value.length > 0, `${context}: path must be a non-empty string`)
  assert(!path.isAbsolute(value), `${context}: path must be project-relative`)
  assert(!/^[A-Za-z]:[\\/]/.test(value) && !value.startsWith("/") && !value.startsWith("\\\\"), `${context}: path must not be absolute`)
  assert(!value.split(/[\\/]/).includes(".."), `${context}: path must not contain traversal`)
}

function assertSorted(values, context) {
  const sorted = [...values].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  assert(JSON.stringify(values) === JSON.stringify(sorted), `${context}: entries must be sorted`)
}

function validateCodegraph() {
  for (const required of [
    "tools/build_codegraph.js",
    "project/.opencode/schemas/codegraph.schema.json",
    "codegraph/project-graph.json",
    "codegraph/project-graph.summary.md",
    "codegraph/project-graph.validation.json",
  ]) {
    assert(exists(required), `${required}: required codegraph file missing`)
  }

  const graph = validateJsonFile("codegraph/project-graph.json", ["schema_version", "generated_at", "project_root", "nodes", "edges", "stats", "validation"])
  const validation = validateJsonFile("codegraph/project-graph.validation.json", ["status"])
  assert(validation.status === "pass", "codegraph/project-graph.validation.json: validation status must be pass")
  assert(graph.validation?.status === "pass", "codegraph/project-graph.json: validation status must be pass")
  assert(Array.isArray(graph.nodes), "codegraph/project-graph.json: nodes must be an array")
  assert(Array.isArray(graph.edges), "codegraph/project-graph.json: edges must be an array")
  assert(graph.stats && typeof graph.stats === "object", "codegraph/project-graph.json: stats must be an object")
  assertProjectRelativeGraphPath(graph.project_root, "codegraph/project-graph.json: project_root")

  assertSorted(graph.nodes, "codegraph/project-graph.json: nodes")
  assertSorted(graph.edges, "codegraph/project-graph.json: edges")

  const nodeIds = new Set()
  for (const node of graph.nodes) {
    assert(node.id, "codegraph/project-graph.json: node missing id")
    nodeIds.add(node.id)
    if (node.id.startsWith("file:")) assertProjectRelativeGraphPath(node.id.slice("file:".length), `codegraph/project-graph.json: node ${node.id}`)
    for (const key of ["path", "file", "source_path"]) {
      if (node[key]) assertProjectRelativeGraphPath(node[key], `codegraph/project-graph.json: node ${node.id} ${key}`)
    }
  }

  for (const edge of graph.edges) {
    assert(edge.from && edge.to, "codegraph/project-graph.json: edge missing from/to")
    assert(nodeIds.has(edge.from), `codegraph/project-graph.json: edge from endpoint missing ${edge.from}`)
    assert(nodeIds.has(edge.to), `codegraph/project-graph.json: edge to endpoint missing ${edge.to}`)
    if (edge.from.startsWith("file:")) assertProjectRelativeGraphPath(edge.from.slice("file:".length), `codegraph/project-graph.json: edge from ${edge.from}`)
    if (edge.to.startsWith("file:")) assertProjectRelativeGraphPath(edge.to.slice("file:".length), `codegraph/project-graph.json: edge to ${edge.to}`)
  }

  for (const anchor of [
    "package.json",
    "tools/validate_opencode_harness.js",
    ".opencode/opencode.jsonc",
    "codefactory-platform/backend/app.py",
    "codefactory-platform/backend/schema.sql",
    ".opencode/rules/chain-of-command.md",
  ]) {
    assert(nodeIds.has(`file:${anchor}`), `codegraph/project-graph.json: missing anchor node file:${anchor}`)
  }
}

function collectValues(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectValues(item, out)
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectValues(item, out)
  } else if (typeof value === "string") {
    out.push(value)
  }
  return out
}

function validateConfig(relativePath) {
  assertNoStaleImplementationModelWording(relativePath)
  const config = readJson(relativePath)
  for (const key of Object.keys(config.permission || {})) {
    assert(!/^cf_|^filesystem_|^git_|^github_|^playwright_|^context7_/.test(key), `${relativePath}: custom tool permission ${key} must not be a top-level permission key`)
  }
  assert(config.permission?.task === "deny", `${relativePath}: task permission must deny OpenCode task handoff transport`)
  assert(!config.tools, `${relativePath}: autonomous sandbox config must not disable built-in tools through top-level tools`)
  assert(config.permission?.read?.["*.env"] === "allow", `${relativePath}: sandbox autonomy requires env reads to remain allowed; harness policy enforces safe use`)
  assert(config.permission?.read?.["*.env.*"] === "allow", `${relativePath}: sandbox autonomy requires env reads to remain allowed; harness policy enforces safe use`)
  assert(config.permission?.bash?.["kubectl apply*"] === "deny", `${relativePath}: raw kubectl apply must be denied; use preflighted release-agent tools`)
  assert(config.permission?.bash?.["kubectl delete*"] === "deny", `${relativePath}: raw kubectl delete must be denied; use scoped recovery tools only`)
  assert(config.permission?.bash?.["rm -rf*"] === "deny", `${relativePath}: raw rm -rf must be denied; use scoped cleanup tools only`)
  assert(config.permission?.external_directory === "deny", `${relativePath}: external_directory must be deny by default; require explicit task/consensus opt-in`)
  assert(config.model === "openai/gpt-5.5", `${relativePath}: default model must route interactive build/plan sessions to GPT-5.5`)
  assert(config.small_model === "openai/gpt-5.5", `${relativePath}: small_model must route interactive build/plan sessions to GPT-5.5`)
  assert(config.provider?.["local-llm"]?.options?.baseURL === "http://192.168.4.103:8000/v1", `${relativePath}: local-llm endpoint mismatch`)
  assert(config.provider?.["local-llm"]?.options?.timeout === 900000, `${relativePath}: local-llm timeout missing`)
  assert(config.provider?.["local-llm"]?.options?.chunkTimeout === 600000, `${relativePath}: local-llm chunkTimeout missing`)
  const localLlmModel = config.provider?.["local-llm"]?.models?.["Qwen/Qwen3.6-27B-FP8"]
  assert(localLlmModel?.name === "Qwen/Qwen3.6-27B-FP8", `${relativePath}: local-llm model missing`)
  assert(localLlmModel.tool_call === true, `${relativePath}: local-llm model must advertise tool calls`)
  assert(localLlmModel.reasoning === true, `${relativePath}: local-llm model must advertise reasoning support`)
  assert(config.provider?.["local-llm"]?.models?.["Qwen/Qwen3.6-27B-FP8"], `${relativePath}: Qwen3.6 text model must be registered under local-llm`)
  assert(config.agent?.build?.permission?.task === "allow", `${relativePath}: build agent must allow OpenCode delegated-agent diagnostics`)
  for (const agentName of ["build", "plan", "general", "explore"]) {
    assert(config.agent?.[agentName]?.model === "openai/gpt-5.5", `${relativePath}: ${agentName} agent must use GPT-5.5 for interactive OpenCode sessions`)
  }
  for (const agentName of ["monitor-manager", "monitor-checker"]) {
    const agentConfig = config.agent?.[agentName]
    assert(agentConfig?.mode === "subagent", `${relativePath}: ${agentName} must be a subagent-only monitor`)
    assert(agentConfig.model === "openai/gpt-5.5", `${relativePath}: ${agentName} must use GPT-5.5 for native/non-role monitoring`)
    assert(agentConfig.reasoningEffort === "low", `${relativePath}: ${agentName} must use low reasoning effort`)
    assert(agentConfig.textVerbosity === "low", `${relativePath}: ${agentName} must use low text verbosity`)
    assert(agentConfig.permission?.edit === "deny", `${relativePath}: ${agentName} must deny edits`)
    assert(agentConfig.permission?.bash === "deny", `${relativePath}: ${agentName} must deny shell execution`)
  }
  assert(config.agent?.["monitor-manager"]?.permission?.task === "allow", `${relativePath}: monitor-manager must be able to delegate bounded monitor checks`)
  assert(config.agent?.["monitor-checker"]?.permission?.task === "deny", `${relativePath}: monitor-checker must not delegate further`)
  for (const [agentName, agentConfig] of Object.entries(config.agent || {})) {
    if (agentConfig?.model === "local-llm/Qwen/Qwen3.6-27B-FP8") {
      assert(agentConfig.reasoningEffort === "low", `${relativePath}: ${agentName} must use low reasoning effort to keep route-only orchestration fast`)
      assert(agentConfig.textVerbosity === "low", `${relativePath}: ${agentName} must use low text verbosity for terse output`)
    }
  }
  if (config.provider?.["qwen-text"]) {
    assert(config.provider["qwen-text"].options?.baseURL === "http://192.168.4.103:8000/v1", `${relativePath}: qwen-text endpoint mismatch`)
    assert(config.provider["qwen-text"].options?.timeout === 900000, `${relativePath}: qwen-text timeout missing`)
    assert(config.provider["qwen-text"].options?.chunkTimeout === 600000, `${relativePath}: qwen-text chunkTimeout missing`)
    const qwenTextModel = config.provider["qwen-text"].models?.["Qwen/Qwen3.6-27B-FP8"]
    assert(qwenTextModel?.name === "Huihui Qwen3.6 27B Abliterated NVFP4 MTP", `${relativePath}: Qwen3.6 text model missing from qwen-text provider`)
    assert(qwenTextModel.tool_call === true, `${relativePath}: Qwen3.6 text model must advertise tool calls`)
    assert(qwenTextModel.reasoning === true, `${relativePath}: Qwen3.6 text model must advertise reasoning support`)
    assert(qwenTextModel.limit?.context === 128000, `${relativePath}: Qwen3.6 text model context limit missing`)
    assert(qwenTextModel.limit?.output === 32768, `${relativePath}: Qwen3.6 text model output limit missing`)
  }
  assert(config.provider?.["local-implementation"]?.options?.baseURL === "http://192.168.4.103:8000/v1", `${relativePath}: local implementation model endpoint mismatch`)
  assert(config.provider?.["local-implementation"]?.options?.timeout === 900000, `${relativePath}: local implementation timeout missing`)
  assert(config.provider?.["local-implementation"]?.options?.chunkTimeout === 600000, `${relativePath}: local implementation chunkTimeout missing`)
  assert(config.provider?.["local-implementation"]?.name === "Local Implementation Model", `${relativePath}: local implementation provider display name missing`)
  const localModel = config.provider?.["local-implementation"]?.models?.["Qwen/Qwen3.6-27B-FP8"]
  assert(localModel, `${relativePath}: local implementation model missing`)
  assert(localModel.name === "Qwen/Qwen3.6-27B-FP8", `${relativePath}: local implementation model display name missing`)
  assert(localModel.tool_call === true, `${relativePath}: local implementation model must advertise tool calls`)
  assert(localModel.reasoning === true, `${relativePath}: local implementation model must advertise reasoning support`)
  assert(config.provider?.["local-implementation"]?.models?.["Qwen/Qwen3.6-27B-FP8"], `${relativePath}: Qwen3.6 text model must be registered under local-implementation provider`)
  assert(config.model === "openai/gpt-5.5" && config.small_model === "openai/gpt-5.5", `${relativePath}: retry/final verification routing must use openai/gpt-5.5`)
  assert(config.mcp?.playwright?.enabled === false, `${relativePath}: playwright MCP must be opt-in, not enabled by default`)
  assert(config.mcp?.["github-local"]?.enabled === false, `${relativePath}: github-local MCP must be opt-in, not enabled by default`)
  assert(config.mcp?.["postgres-ops"]?.enabled === false, `${relativePath}: postgres-ops MCP must be opt-in, not enabled by default`)
  assert(config.mcp?.["kafka-local"]?.enabled === false, `${relativePath}: kafka-local MCP must be opt-in, not enabled by default`)
  assert(config.mcp?.["kubernetes-readonly"]?.enabled === false, `${relativePath}: kubernetes-readonly MCP must be opt-in, not enabled by default`)
  assert(config.mcp?.["spring-inspector"]?.enabled === false, `${relativePath}: spring-inspector MCP must be opt-in, not enabled by default`)
  assert(!config.mcp?.maven, `${relativePath}: maven MCP must not be configured`)
  assert(
    config.command?.["cf-factory"]?.template?.includes("factory-orchestration"),
    `${relativePath}: cf-factory must use factory-orchestration`
  )
  assert(
    config.command?.["cf-factory"]?.template?.includes("Do not implement application features"),
    `${relativePath}: cf-factory must preserve harness-only guard`
  )
  for (const command of ["cf-vision", "cf-slices", "cf-intervene", "cf-explain-task", "cf-sync-dashboard", "cf-runtime-push", "cf-implement", "cf-fix", "cf-test", "cf-ui-check"]) {
    assert(config.command?.[command], `${relativePath}: missing ${command} command`)
    assert(config.command[command].description, `${relativePath}: ${command} missing description`)
    assert(config.command[command].template, `${relativePath}: ${command} missing template`)
    assert(config.command[command].agent, `${relativePath}: ${command} missing agent`)
  }
  assert(config.command["cf-vision"].agent === "visioner", `${relativePath}: cf-vision must route to visioner`)
  assert(config.command["cf-vision"].template.includes("intake artifact only"), `${relativePath}: cf-vision must keep Visioner intake-only`)
  assert(config.command["cf-vision"].template.includes("delegate to primary-planner"), `${relativePath}: cf-vision must delegate to primary-planner`)
  assert(config.command["cf-vision"].template.includes("Visioner must not create a plan"), `${relativePath}: cf-vision must forbid Visioner planning`)
  assert(config.command["cf-vision"].template.includes("mission loop") || config.command["cf-vision"].template.includes("primary-planner"), `${relativePath}: cf-vision must route through Visioner mission loop`)
  assert(config.command["cf-vision"].template.includes("existing-PII detection"), `${relativePath}: cf-vision must push existing PII detection downstream`)
  assert(!config.command["cf-vision"].template.includes("Create or update vision, PRD"), `${relativePath}: cf-vision must not let Visioner create PRD/slices/DAGs`)
  assert(config.command["cf-slices"].agent === "interactive-agent", `${relativePath}: cf-slices must route to interactive-agent`)
  assert(config.command["cf-intervene"].agent === "interactive-agent", `${relativePath}: cf-intervene must route to interactive-agent`)
  assert(config.command["cf-explain-task"].agent === "interactive-agent", `${relativePath}: cf-explain-task must route to interactive-agent`)
  assert(config.command["cf-sync-dashboard"].agent === "runtime-maintainer", `${relativePath}: cf-sync-dashboard must route to runtime-maintainer`)
  assert(config.command["cf-runtime-push"].agent === "runtime-maintainer", `${relativePath}: cf-runtime-push must route to runtime-maintainer`)
  assert(config.command["cf-factory"].agent === "primary-planner", `${relativePath}: cf-factory must route to primary-planner`)
  assert(config.command["cf-review"].agent === "staff-engineer", `${relativePath}: cf-review must route to staff-engineer`)
  assert(config.command["cf-design-review"].agent === "staff-engineer", `${relativePath}: cf-design-review must route to staff-engineer`)
  assert(config.command["cf-implement"].agent === "developer", `${relativePath}: cf-implement must route to developer`)
  assert(config.command["cf-fix"].agent === "developer", `${relativePath}: cf-fix must route to developer`)
  assert(config.command["cf-test"].agent === "tester", `${relativePath}: cf-test must route to tester`)
  assert(config.command["cf-ui-check"].agent === "ui-tester", `${relativePath}: cf-ui-check must route to ui-tester`)
  for (const command of ["cf-implement", "cf-fix", "cf-test", "cf-ui-check"]) {
    assert(config.command[command].template.includes("Fast lane command"), `${relativePath}: ${command} must define fast lane behavior`)
    assert(config.command[command].template.includes("Do not start Visioner"), `${relativePath}: ${command} must not start the Vision factory chain`)
    assert(config.command[command].template.includes("/cf-vision"), `${relativePath}: ${command} must preserve /cf-vision as broad/full-chain route`)
  }

  const values = collectValues(config)
  assert(!values.some((item) => /cf_maven|maven/i.test(item)), `${relativePath}: active config still references Maven`)
}

function validateJsonFile(relativePath, requiredKeys) {
  const value = readJson(relativePath)
  for (const key of requiredKeys) {
    assert(Object.prototype.hasOwnProperty.call(value, key), `${relativePath}: missing required key ${key}`)
  }
  return value
}

function validateJsonSchema(value, schema, label, pathLabel = label) {
  if (schema.allOf) for (const rule of schema.allOf) validateJsonSchema(value, rule, label, pathLabel)
  if (schema.if && schema.then) {
    let matched = true
    try { validateJsonSchema(value, schema.if, label, pathLabel) } catch (_) { matched = false }
    if (matched) validateJsonSchema(value, schema.then, label, pathLabel)
  }
  if (schema.const !== undefined) assert(Object.is(value, schema.const), `${pathLabel}: expected const ${JSON.stringify(schema.const)}`)
  if (schema.enum) assert(schema.enum.includes(value), `${pathLabel}: expected one of ${schema.enum.join(", ")}`)
  if (schema.type) {
    const ok = schema.type === "array" ? Array.isArray(value) : schema.type === "object" ? value && typeof value === "object" && !Array.isArray(value) : schema.type === "integer" ? Number.isInteger(value) : typeof value === schema.type
    assert(ok, `${pathLabel}: expected ${schema.type}`)
  }
  if (schema.minimum !== undefined) assert(typeof value === "number" && value >= schema.minimum, `${pathLabel}: expected minimum ${schema.minimum}`)
  if (schema.minLength !== undefined) assert(typeof value === "string" && value.length >= schema.minLength, `${pathLabel}: expected minLength ${schema.minLength}`)
  if (schema.minItems !== undefined) assert(Array.isArray(value) && value.length >= schema.minItems, `${pathLabel}: expected minItems ${schema.minItems}`)
  if (schema.uniqueItems && Array.isArray(value)) assert(new Set(value.map((item) => JSON.stringify(item))).size === value.length, `${pathLabel}: expected uniqueItems`)
  if (schema.items && Array.isArray(value)) value.forEach((item, index) => validateJsonSchema(item, schema.items, label, `${pathLabel}[${index}]`))
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of schema.required || []) assert(Object.prototype.hasOwnProperty.call(value, key), `${pathLabel}: missing required key ${key}`)
    for (const [key, childSchema] of Object.entries(schema.properties || {})) {
      if (Object.prototype.hasOwnProperty.call(value, key)) validateJsonSchema(value[key], childSchema, label, `${pathLabel}.${key}`)
    }
    if (schema.additionalProperties === false) for (const key of Object.keys(value)) assert(schema.properties?.[key], `${pathLabel}: additional property ${key}`)
  }
}

function validateNoRuntimeHardcodedDefaults(relativePath) {
  const text = readText(relativePath)
  assert(!text.includes("export * from"), `${relativePath}: must be self-contained; global installs cannot re-export project modules`)
  assert(!text.includes('|| "http://localhost:8711"'), `${relativePath}: must not hardcode default API URL`)
  assert(!text.includes('|| "dev-token"'), `${relativePath}: must not hardcode default API token`)
  assert(!text.includes('mode: "file"'), `${relativePath}: file-backed runtime mode is forbidden; PostgreSQL is authoritative`)
  assert(text.includes('mode: "postgres"'), `${relativePath}: missing postgres mode`)
  assert(text.includes("postgresql://codefactory@192.168.4.102:30432/codefactory"), `${relativePath}: runtime default must point to Kubernetes Postgres NodePort`)
  assert(!text.includes("postgres_push_pending"), `${relativePath}: file-backed later-push marker is forbidden`)
  assert(!text.includes("scheduler/tasks.json"), `${relativePath}: must not use file-backed scheduler store`)
  assert(text.includes("/runtime/outbox"), `${relativePath}: runtime writes must use async outbox endpoint`)
  assert(text.includes('write_mode: "async"'), `${relativePath}: runtime writes must declare async write mode`)
  assert(text.includes("requireOrchestrationReceipt"), `${relativePath}: runtime result/review/approval/failure writes must require orchestrator receipt`)
  assert(text.includes("cf_orchestrator receipt is required"), `${relativePath}: missing orchestrator receipt failure message`)
}

function validateRuntimeAuditGaps() {
  const app = readText("codefactory-platform/backend/app.py")
  const supervisor = readText("codefactory-platform/backend/worker_supervisor_python.py")
  const verificationFlow = readText("codefactory-platform/backend/verification_flow.py")
  const runtime = readText(".opencode/tools/cf_runtime.ts")
  for (const endpoint of ["/verification/cohorts", "/verification/receipts", "/verification/cohorts/fanin", "/pii/activation-gate", "/api/dag/enqueue", "/api/dag/next-ready", "/api/dag/start-cohort", "/api/dag/fanin", "/api/work-units/create", "/api/work-units/batch-enqueue", "/api/context-packets/create"]) {
    assert(app.includes(endpoint), `app.py: missing mutation endpoint ${endpoint}`)
  }
  for (const token of ["require_mutation_receipt(body)", "require_mutation_receipt(body, \"record_handoff\"", "validate_allowed_receipt", "orchestration_receipt must be parsed JSON"]) {
    assert(app.includes(token), `app.py: missing backend receipt enforcement ${token}`)
  }
  for (const token of ["n.dependency_state='ready_parallel'", "active_cohorts ac", "ac.node_ids ? n.node_id", "coalesce(dependency_state,'') not in ('waiting_on_started_sibling','blocked')"]) {
    assert(app.includes(token), `app.py: missing active-cohort DAG readiness guard ${token}`)
  }
  for (const token of ["update dag_nodes set task_id=coalesce", "work_unit_id=%s", "dag node not found for work unit"]) {
    assert(app.includes(token), `app.py: missing work-unit to DAG-node linkage ${token}`)
  }
  for (const token of ["require_developer_handoff_verification_plan", "developer implementation terminal handoff requires verification_plan", "require_developer_handoff_fanin_gate"]) {
    assert(app.includes(token) || verificationFlow.includes(token), `shared verification flow: missing developer terminal handoff verification/fanin gate ${token}`)
  }
  for (const token of ["verifier_roles_from_plan", "review_units", "developer verification_plan must include run_id/cohort_id context and at least one verifier role"]) {
    assert(supervisor.includes(token) || verificationFlow.includes(token), `shared verification flow: missing verification-plan role inference ${token}`)
  }
  for (const agentPath of [
    ".opencode/agents/pir-initiator.md",
    "project/.opencode/agents/pir-initiator.md",
    "global/.config/opencode/agents/pir-initiator.md",
  ]) {
    const text = readText(agentPath)
    for (const phrase of ["planning compiler outputs", "context packets", "work units", "swarm rollups", "DAG status", "verification fanin artifact", "without planning, designing, or sharding"]) {
      assert(text.includes(phrase), `${agentPath}: PIR initiator must carry artifact context without planning/sharding: ${phrase}`)
    }
  }
  for (const wrapper of ["verification_cohorts_create", "verifier_receipts_record", "verification_cohorts_fanin", "pii_activation_gate", "dag_enqueue", "dag_next_ready", "dag_start_cohort", "dag_fanin", "work_units_create", "work_units_batch_enqueue", "context_packets_create"]) {
    const index = runtime.indexOf(`export const ${wrapper}`)
    assert(index >= 0, `.opencode/tools/cf_runtime.ts: missing wrapper ${wrapper}`)
    const nextIndex = runtime.indexOf("export const ", index + 1)
    const snippet = runtime.slice(index, nextIndex >= 0 ? nextIndex : undefined)
    assert(snippet.includes("orchestration_receipt"), `.opencode/tools/cf_runtime.ts: ${wrapper} must expose orchestration_receipt`)
    assert(snippet.includes("requireOrchestrationReceipt(args"), `.opencode/tools/cf_runtime.ts: ${wrapper} must validate orchestration_receipt`)
  }
  for (const readOnlyWrapper of ["pii_status_index", "dag_status"]) {
    const index = runtime.indexOf(`export const ${readOnlyWrapper}`)
    assert(index >= 0, `.opencode/tools/cf_runtime.ts: missing read-only wrapper ${readOnlyWrapper}`)
    const nextIndex = runtime.indexOf("export const ", index + 1)
    const snippet = runtime.slice(index, nextIndex >= 0 ? nextIndex : undefined)
    assert(!snippet.includes("orchestration_receipt"), `.opencode/tools/cf_runtime.ts: read-only ${readOnlyWrapper} must remain receipt-free`)
  }
}

function validatePolicyTool(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "deny-by-default",
    "classifyTarget",
    "SECRET_PATH",
    "APPLICATION_PATH",
    "objective_type",
    "operational mutation requires local/dev environment proof",
    "APP_WRITE_ROLES",
    "application code writes require developer role or explicit approval artifact",
    "FOREGROUND_DAEMON_MUTATION",
    "foreground daemon start/restart is denied",
    "INLINE_SCHEDULER_ENV",
    "inline scheduler concurrency environment assignment is denied",
    "policy_event_required",
  ]) {
    assert(text.includes(required), `${relativePath}: missing policy behavior ${required}`)
  }
}

function validatePilotStopGate(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "def pilot_terminal_status",
    "/api/pilot/terminal-status",
    "/pilot/assert-terminal",
    "final_response_forbidden",
    "spawn_exactly_one_bounded_pilot_subagent",
    "spawn_exactly_one_bounded_pilot_monitor_subagent",
    "spawn_exactly_one_bounded_pilot_recovery_subagent",
    "pilot_mode requires exactly one bounded subagent after every non-terminal receipt",
  ]) {
    assert(text.includes(required), `${relativePath}: missing Pilot stop-gate behavior ${required}`)
  }
}

function validateParentReturnResume(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "worker_outbox_parent_return",
    "parent_task_requeued_from_return",
    "parent_return_context",
    "spawn_required:false",
    "parent_return_locks",
    "duplicate active parent-return lock",
  ]) {
    assert(text.includes(required), `${relativePath}: missing parent-return resume behavior ${required}`)
  }
}

function validateParentReturnSmoke(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "spawn_required:false is a parent-return resume",
    "parent_return_locks",
    "parent_return_context",
    "worker_outbox_parent_return",
    "parallel_pii_cohorts",
    "pii_lanes",
    "!chain.allowed_handoffs[\"product-owner\"].includes(\"visioner\")",
  ]) {
    assert(text.includes(required), `${relativePath}: missing smoke assertion ${required}`)
  }
}

function validateRedisKubernetesPreflight(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "kubectl",
    "get",
    "deployment",
    "codefactory-redis",
    "codefactory-postgres",
    "deployment already exists; do not create another pod",
    "pods already exist; inspect or repair existing resources instead of applying another manifest",
    "desired !== 1",
  ]) {
    assert(text.includes(required), `${relativePath}: missing Redis Kubernetes preflight behavior ${required}`)
  }
}

function validateKubernetesToolSafety(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "function assertManifestPath",
    "input.includes(\"..\")",
    "/^[a-zA-Z]:[\\\\/]/.test(input)",
    "input.startsWith(\"/\")",
    "input.startsWith(\"\\\\\\\\\")",
    "function assertNonPlanningRole",
    "visioner",
    "primary-planner",
    "runtime-maintainer",
    "function preflightSingletonManifest",
    "codefactory-platform/kubernetes/postgres-dev.yaml",
    "codefactory-platform/kubernetes/redis-dev.yaml",
    "tools/preflight_kubernetes_singleton.js",
    "Kubernetes singleton preflight",
  ]) {
    assert(text.includes(required), `${relativePath}: missing Kubernetes apply_dev safety behavior ${required}`)
  }
  const applyDev = text.slice(text.indexOf("export const apply_dev"), text.indexOf("export const rollout_status"))
  assert(applyDev.includes("assertManifestPath(args.manifest_path)"), `${relativePath}: apply_dev must validate manifest path before apply`)
  assert(applyDev.includes("assertNonPlanningRole(getAgentRoleFromContext(context))"), `${relativePath}: apply_dev must block planning roles`)
  assert(applyDev.includes("await preflightSingletonManifest(manifestPath)"), `${relativePath}: apply_dev must run singleton preflight before kubectl apply`)
}

function validateParallelPiiDashboard(relativePath, requiredItems) {
  const text = readText(relativePath)
  for (const required of requiredItems || ["pii_lanes", "parallel_pii_summary", "cohort_id", "active_pii_id", "run_scoped"]) {
    assert(text.includes(required), `${relativePath}: missing parallel PII dashboard behavior ${required}`)
  }
}

function validateOrchestratorTool(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "allowedHandoffs",
    "stateTransitions",
    "stageTransitions",
    "evaluate_transition",
    "visioner may only delegate to primary-planner",
    "local-implementation/Qwen/Qwen3.6-27B-FP8",
    "retry decision must be made by immediate parent role",
    "developer cannot close its own implementation",
    "runtime-maintainer cannot make review or closure decisions",
    "orchestration_event_required",
    "Valid recipients:",
    "Valid transitions:",
  ]) {
    assert(text.includes(required), `${relativePath}: missing orchestrator behavior ${required}`)
  }
}

function validateRunMatrixOrchestratorWiring(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "cf_orchestrator denied transition",
    "cf_orchestrator denied handoff",
    "cf_orchestrator denied workflow stage",
    "requireTransition",
    "requireHandoff",
    "routeGuidance",
    "allowed next role(s)",
    "Primary Planner must hand off to principal-product-owner",
    "do not create release-agent/developer/tester handoffs",
    "requireStageTransition",
    "workflow_stage",
    "next_workflow_stage",
    "team_id",
    "artifact_paths",
    "retry decision must be made by immediate parent role",
    "retry count exceeds or equals max retries",
    "previous_status",
    "override_artifact",
    "claim_handoff",
    "handoffs/pending",
    "handoffs/processed",
    "lifecycle_status",
    "received_by",
    "planned -> ready -> claimed -> running before recording handoff",
    "resolveProjectRoot",
    "toRuntimePath",
    "normalizeRuntimeArtifactPath",
    "runtime artifact must be project-relative under .agent-runtime/current",
    'raw === "/"',
    "isHandoffPath",
    "legacy root handoff json",
    "processedPathFor",
    "record_handoff_and_start",
    "const claimId = args.claim_id || `auto-${Date.now()}`",
    "processedPathFor(projectRoot, args.task_id, handoffBody)",
    "received_by: args.to_agent",
    "resulting_task_status: \"running\"",
    "handoff_path: processedPath",
    "create_shard",
    "create_shard_and_start",
    "record_shard_result",
    "rollup_shards",
    "no_downstream_handoff",
    "shard tasks must write shard receipts only",
    "parent task owns downstream handoff",
    "developer shard edit_scope overlaps",
    "requireOrchestrationReceipt",
    "orchestration_receipt from cf_orchestrator_evaluate_transition is required before runtime mutation",
    "orchestration_receipt: tool.schema.string()",
  ]) {
    assert(text.includes(required), `${relativePath}: missing orchestrator wiring ${required}`)
  }
}

function validateMessageTool(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "runtime_mode: \"postgres\"",
    "/runtime/outbox",
    "opencode-postgres-message-router",
    "defaultRuntimeApi",
    "defaultPostgresUrl",
  ]) {
    assert(text.includes(required), `${relativePath}: missing Postgres-native message behavior ${required}`)
  }
  assert(!text.includes('runtime_mode: "file"'), `${relativePath}: file-backed message mode is forbidden`)
  assert(!text.includes("queued_file"), `${relativePath}: file-backed queued message artifact is forbidden`)
}

function validateBackendEnforcement() {
  const app = readText("codefactory-platform/backend/app.py")
  for (const required of [
    "validate_orchestration",
    "RECEIPT_REQUIRED_EVENTS",
    "orchestration_receipt is required",
    "orchestrator denied handoff",
    "orchestrator denied transition",
    "/runtime/outbox",
    "/tasks/claim",
    "CODEFACTORY_API_TOKEN",
    "local-dev",
  ]) {
    assert(app.includes(required), `backend/app.py: missing server-side enforcement ${required}`)
  }

  const schema = readText("codefactory-platform/backend/schema.sql")
  for (const table of ["runtime_outbox_events", "orchestration_events", "task_claims", "edit_locks", "evidence_receipts", "runs", "tasks", "handoffs", "task_attempts", "task_events", "task_artifacts", "task_failures", "task_locks", "worker_processes", "scheduler_state"]) {
    assert(schema.includes(table), `backend/schema.sql: missing ${table}`)
  }
  for (const required of ["status in ('ready', 'retrying')", "returning *", "claim_id", "worker_id", "lease_expires_at", "heartbeat_at", "started_at"]) {
    assert(schema.includes(required), `backend/schema.sql: missing scheduler claim contract ${required}`)
  }

  for (const required of ["/tasks/enqueue", "/tasks/heartbeat", "/tasks/complete", "/scheduler/reap-stale", "write_session_artifact", "CLAIMABLE_STATUSES", "task_stale_recovered"]) {
    assert(app.includes(required), `backend/app.py: missing scheduler API ${required}`)
  }
  for (const required of ["/api/dashboard/summary", "dashboard_summary", "daemon_health", "heartbeat_age_seconds"]) {
    assert(app.includes(required), `backend/app.py: missing dashboard summary behavior ${required}`)
  }
  assert(app.includes("mark_dashboard_sync_pending"), "backend/app.py: missing non-blocking dashboard mirror marker")
  assert(app.includes('"sync_status": "sync_pending"'), "backend/app.py: dashboard pending marker must update mirror sync_status")
  const taskPacketSchema = readText("project/.opencode/schemas/task-packet.schema.json")
  const shardRollupSchema = readText("project/.opencode/schemas/shard-rollup.schema.json")
  assert(taskPacketSchema.includes('"required_tool": {"const": "cf_runtime_enqueue_task"}'), "task-packet schema must require scheduler enqueue")
  assert(shardRollupSchema.includes('"required_tool": { "const": "cf_runtime_enqueue_task" }'), "shard-rollup schema must require scheduler enqueue")
  assert(shardRollupSchema.includes('"execution_transport": { "const": "scheduler" }'), "shard-rollup schema must declare scheduler transport")
  for (const required of ["idx_tasks_ready_spawn_order", "idx_worker_processes_active_role", "idx_worker_processes_active_task", "idx_handoffs_task_lifecycle", "idx_task_attempts_task_claim"]) {
    assert(schema.includes(required), `backend/schema.sql: missing scheduler performance index ${required}`)
  }
  const scheduler = readText("codefactory-platform/backend/scheduler_daemon.js")
  const schedulerPython = readText("codefactory-platform/backend/scheduler_python.py")
  for (const required of ["context_mode: slim", "context_role_manifest", "CODEFACTORY_SCHEDULER_MAX_SPAWN_PER_POLL", "inferTaskCategory", "CODEFACTORY_SCHEDULER_POLL_MS || 1000", "createWakeupListener", "pg_try_advisory_lock"]) {
    assert(scheduler.includes(required), `scheduler_daemon.js: missing efficiency behavior ${required}`)
  }
  assert(scheduler.includes("context_role_manifest: .opencode/context/roles"), "scheduler_daemon.js: role context path must be selected-folder-relative")
  for (const required of ["CODEFACTORY_PY_SCHEDULER_POLL_SECONDS", "worker_supervisor_python.py", "status in ('ready','retrying')", "worker-outbox", "Do not call cf_runtime_enqueue_task from this worker", "agent-orchestrator", "resolve_selected_folder", "project-registry.json", "--worker_cwd", "--run_id", "worker_runner_agent:", "delegate_role:", "artifact_mirror_root:", "implementation\": \"python\""]) {
    assert(schedulerPython.includes(required), `scheduler_python.py: missing Python scheduler behavior ${required}`)
  }
  assert(schedulerPython.includes("archive_prompt_dir") && schedulerPython.includes("shutil.move"), "scheduler_python.py: worker prompts must be archived, not deleted")
  assert(schedulerPython.includes('or "2"'), "scheduler_python.py: default poll interval must be 2 seconds for fast scheduler pickup")
  assert(schedulerPython.includes("min(3"), "scheduler_python.py: poll interval must be capped for responsive scheduling")
  assert(schedulerPython.includes("GLOBAL_CONCURRENCY = constrained_int_env(\"CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY\", 8, 32)"), "scheduler_python.py: global concurrency default must be productivity tuned")
  assert(schedulerPython.includes("MAX_SPAWN_PER_POLL = constrained_int_env(\"CODEFACTORY_SCHEDULER_MAX_SPAWN_PER_POLL\", min(GLOBAL_CONCURRENCY, 6), 16)"), "scheduler_python.py: max spawn per poll default must be productivity tuned")
  assert(schedulerPython.includes("def fair_ready_tasks(conn, capacity):"), "scheduler_python.py: missing role-fair ready task selection")
  for (const required of ["crypto.randomUUID", "status='claimed'", "returning *", "status='claimed' and lease_expires_at is null"]) {
    assert(scheduler.includes(required), `scheduler_daemon.js: missing duplicate-spawn guard ${required}`)
  }
  const supervisor = readText("codefactory-platform/backend/worker_supervisor.js")
  const supervisorPython = readText("codefactory-platform/backend/worker_supervisor_python.py")
  for (const required of ["CODEFACTORY_WORKER_OUTBOX_POLL_MS || 1000", "CODEFACTORY_WORKER_PROGRESS_HEARTBEAT_MS || 5000", "begin", "commit", "missing_handoff", "validateOutboxHandoffRoute", "notifyScheduler", "releaseLocks"]) {
    assert(supervisor.includes(required), `worker_supervisor.js: missing supervisor efficiency/recovery behavior ${required}`)
  }
  for (const required of ["outboxState.processing", "outboxHandled || terminalFound", "status in ('claimed','ready','retrying')", "spawn_required", "fromRole === toRole"] ) {
    assert(supervisor.includes(required), `worker_supervisor.js: missing duplicate/terminal guard ${required}`)
  }
  assert(supervisor.includes("tasks.status in ('ready','retrying')"), "worker_supervisor.js: outbox conflict must not resurrect active/done tasks")
  assert(supervisorPython.includes("def should_write_deterministic_route") && supervisorPython.includes("return False"), "worker_supervisor_python.py: deterministic route-only fast path must be disabled")
  for (const required of ["CODEFACTORY_WORKER_HEARTBEAT_MS", "CODEFACTORY_WORKER_LEASE_SECONDS", "CODEFACTORY_WORKER_MISSING_OUTBOX_SECONDS", "worker process exited without terminal result", "heartbeat_owner\": \"worker_supervisor_python\"", "{opencode_executable} run --agent build", "role-local", "worker_runtime_context", "worker_outbox_handoff", "supervisor_pid", "child_pid", "verdict\": \"blocked"]) {
    assert(supervisorPython.includes(required), `worker_supervisor_python.py: missing Python supervisor behavior ${required}`)
  }
  for (const required of ["validate_substantive_outbox", "provision_selected_folder_catalog", "CodeFactory catalog missing required role agent", "worker-outbox role mismatch", "substantive worker-outbox missing role_decisions", "developer worker-outbox missing implementation_target", "substantive role output cannot be generated by worker_supervisor_python", "terminal_artifact must be a substantive artifact, not the worker-outbox file", "artifacts_created must include a substantive role artifact outside worker-outbox", "route_only is allowed only for initial visioner -> primary-planner intake routing", "worker_outbox_rejected", "invalid_handoff_artifact"]) {
    assert(supervisorPython.includes(required), `worker_supervisor_python.py: missing substantive artifact gate ${required}`)
  }
  for (const required of ["require_developer_handoff_verification_plan", "developer handoff to staff-engineer requires verification_plan", "def should_fanout_developer_verification", "fanout_verification_from_worker_completion(conn, args, claim_info, payload) if should_fanout_developer_verification", "metadata[\"verification_fanout\"]"]) {
    assert(supervisorPython.includes(required), `worker_supervisor_python.py: missing developer handoff verification fanout gate ${required}`)
  }
  const backendReadme = readText("codefactory-platform/backend/README.md")
  assert(backendReadme.includes('Start-Process -FilePath "conhost.exe"'), "codefactory-platform/backend/README.md: Windows daemon docs must use headless conhost wrapper")
  assert(backendReadme.includes("runtime_daemons.ps1") && backendReadme.includes('"-Action", "start"') && backendReadme.includes('"-Action", "restart"'), "codefactory-platform/backend/README.md: Windows daemon docs must route start/restart through runtime_daemons.ps1")
  assert(!backendReadme.includes('Start-Process -FilePath "python" -ArgumentList @("codefactory-platform/backend/runtime_daemons.py", "start")'), "codefactory-platform/backend/README.md: must not document Start-Process python runtime_daemons.py start")
  assert(!backendReadme.includes('Start-Process -FilePath "python" -ArgumentList @("codefactory-platform/backend/runtime_daemons.py", "restart")'), "codefactory-platform/backend/README.md: must not document Start-Process python runtime_daemons.py restart")
  for (const required of ["authoritative_runtime_value", "require_authoritative_runtime_artifacts", "authoritative run-scoped artifact missing after migration", "pending_payload = {**authoritative_runtime_value(args, payload)"]) {
    assert(supervisorPython.includes(required), `worker_supervisor_python.py: missing run-scoped handoff migration guard ${required}`)
  }
  for (const forbidden of ["CODEFACTORY_DETERMINISTIC_PRINCIPAL_PLANNER_OUTBOX\") != \"0\"", "CODEFACTORY_DETERMINISTIC_PRINCIPAL_ENGINEER_OUTBOX\") != \"0\"", "CODEFACTORY_DETERMINISTIC_PIR_INITIATOR_OUTBOX\") != \"0\"", "CODEFACTORY_DETERMINISTIC_PRODUCT_OWNER_OUTBOX\") != \"0\"", "CODEFACTORY_DETERMINISTIC_STAFF_ENGINEER_OUTBOX\") != \"0\""]) {
    assert(!supervisorPython.includes(forbidden), `worker_supervisor_python.py: forbidden deterministic non-Visioner route gate ${forbidden}`)
  }
  for (const required of ["Substantive role artifact gate", "terminal_artifact must point to the separate substantive artifact", "Do not delegate until you have added role-specific value", "canonical_artifact_guidance(task)", "{pii_id}-code-review.md", "{pii_id}-functional-test.md"]) {
    assert(schedulerPython.includes(required), `scheduler_python.py: missing substantive worker prompt contract ${required}`)
  }
}

function validateRuntimeContractExpectations() {
  const schema = readText("codefactory-platform/backend/schema.sql")
  const app = readText("codefactory-platform/backend/app.py")
  const scheduler = readText("codefactory-platform/backend/scheduler_daemon.js")
  const supervisor = readText("codefactory-platform/backend/worker_supervisor.js")
  const watchdog = readText("codefactory-platform/backend/runtime_watchdog.js")
  const schedulerPython = readText("codefactory-platform/backend/scheduler_python.py")
  const watchdogPython = readText("codefactory-platform/backend/runtime_watchdog_python.py")
  const redis = readText("codefactory-platform/backend/redis_accelerator.js")

  assert(schema.includes("max_retries integer not null default 10"), "schema.sql: tasks.max_retries must default to 10")
  assert(!schema.includes("selected_folder text not null default '.'"), "schema.sql: selected_folder must not persist '.' by default")
  assert(app.includes('int(body.get("max_retries", 10))'), "app.py: enqueue_task must default max_retries to 10")
  assert(supervisor.includes("downstreamMaxRetries(claimInfo, payload)"), "worker_supervisor.js: worker-outbox handoff enqueue must inherit bounded max_retries unless payload overrides")
  assert(supervisor.includes("function shouldWriteDeterministicRoute") && supervisor.includes("return false"), "worker_supervisor.js: deterministic route-only fast path must be disabled")
  assert(app.includes("route_only is disabled for receiver tasks"), "app.py: enqueue must reject route_only receiver tasks")
  assert(supervisor.includes("attempt < max_retries"), "worker_supervisor.js: claim must not start attempts after retry budget is exhausted")
  for (const [file, text] of [["scheduler_daemon.js", scheduler], ["runtime_watchdog.js", watchdog]]) {
    assert(!text.includes("max_retries || 2"), `${file}: retry fallback must use configured/default max_retries 10, not 2`)
  }

  assert(app.includes('if value == ".":'), "app.py: normalize_selected_folder must explicitly reject persisted '.'")
  assert(app.includes('raise ValueError("selected_folder'), "app.py: normalize_selected_folder must raise for invalid selected_folder")
  assert(scheduler.includes("selected_folder '.' is not valid in persisted scheduler tasks"), "scheduler_daemon.js: scheduler must reject persisted selected_folder '.'")
  assert(schedulerPython.includes("selected_folder '.' is not valid in persisted scheduler tasks"), "scheduler_python.py: scheduler must reject persisted selected_folder '.'")
  for (const [file, text] of [["tools/smoke_scheduler_runtime.js", readText("tools/smoke_scheduler_runtime.js")], ["tools/smoke_postgres_scheduler_pg.js", readText("tools/smoke_postgres_scheduler_pg.js")], ["tools/smoke_worker_supervisor_heartbeat.js", readText("tools/smoke_worker_supervisor_heartbeat.js")], ["tools/smoke_postgres_scheduler.js", readText("tools/smoke_postgres_scheduler.js")]]) {
    assert(!text.includes("selected_folder: \".\""), `${file}: smoke must not enqueue/persist selected_folder '.'`)
    assert(!text.includes("selected_folder, '.',"), `${file}: smoke SQL must not persist selected_folder '.'`)
  }

  assert(app.includes("def is_initial_visioner_route"), "app.py: route_only default exception must be isolated to initial Visioner route")
  assert(app.includes("def route_only_from"), "app.py: missing route_only default helper")
  assert(app.includes("return False"), "app.py: route_only must default false")
  assert(app.includes('metadata["route_only"] = route_only_from(body, metadata_input)'), "app.py: enqueue must persist explicit route_only true/false")
  assert(!app.includes('metadata.setdefault("route_only", True)'), "app.py: route_only must not default true globally")
  assert(!supervisor.includes("metadata.route_only === true"), "worker_supervisor.js: route-only fast path must not use route_only metadata")
  assert(!supervisor.includes("product-owner->visioner") && !supervisor.includes("mission_loop_review"), "worker_supervisor.js: must not normalize product-owner closure back to visioner")

  assert(app.includes("def declared_artifact_paths"), "app.py: missing declared artifact path extraction for enqueue gate")
  assert(app.includes("def missing_declared_artifacts"), "app.py: missing artifact existence gate for enqueue")
  assert(app.includes("missing_declared_artifacts(body, selected_folder)"), "app.py: enqueue validation must call artifact gate")
  assert(app.includes("missing declared artifacts"), "app.py: artifact gate must return explicit enqueue error")
  assert(readText(".opencode/tools/cf_runtime.ts").includes("artifact_paths: tool.schema.array") && readText(".opencode/tools/cf_runtime.ts").includes("expected_artifacts: tool.schema.array"), "cf_runtime.ts: enqueue tool must expose artifact_paths and expected_artifacts so backend validation is tool-enforced")
  assert(readText("tools/smoke_scheduler_runtime.js").includes("artifact_paths"), "tools/smoke_scheduler_runtime.js: smoke must cover artifact-gated enqueue")

  assert(redis.includes('const DEFAULT_REDIS_URL = "redis://192.168.4.102:30379"'), "redis_accelerator.js: missing default Redis URL")
  assert(redis.includes('flag === "1"') && redis.includes('flag === "enabled"'), "redis_accelerator.js: Redis must be opt-in to avoid accidental Kubernetes resource pressure")
  assert(scheduler.includes("redis_acceleration") && scheduler.includes("redisStatus()"), "scheduler_daemon.js: scheduler status must expose Redis metadata")
  assert(app.includes('"redis_acceleration": {"enabled": redis_enabled(), "url_configured": bool(redis_url()), "authoritative": False}'), "app.py: task metadata must record Redis enabled/default status")
  for (const [file, text] of [["scheduler_python.py", schedulerPython], ["runtime_watchdog_python.py", watchdogPython]]) {
    assert(!text.includes("max_retries || 2"), `${file}: retry fallback must use configured/default max_retries 10, not 2`)
  }
}

function validateContextManifest() {
  const manifest = validateJsonFile("project/.opencode/context/manifest.json", ["generated_at", "source_of_truth", "context_mode", "roles", "task_categories", "tool_groups"])
  const roleCapabilities = validateJsonFile("project/.opencode/context/role-capabilities.json", [])
  const toolGroups = validateJsonFile("project/.opencode/context/tool-groups.json", [])
  const chain = validateJsonFile("project/.opencode/config/chain-of-command.json", ["roles"])
  assert(manifest.context_mode === "slim", "context manifest must use slim context mode")
  for (const role of chain.roles) {
    assert(manifest.roles[role], `context manifest missing role ${role}`)
    assert(roleCapabilities[role], `role capabilities missing role ${role}`)
  }
  for (const group of ["runtime", "read_only_research", "implementation_validation", "release", "security", "contracts", "browser_ui"]) {
    assert(Array.isArray(toolGroups[group]), `tool-groups.json missing ${group}`)
  }
  assert(manifest.roles["release-agent"].tool_groups.includes("release"), "context manifest: release-agent must include release tools")
  assert(manifest.roles["security-reviewer"].tool_groups.includes("security"), "context manifest: security-reviewer must include security tools")
  assert(manifest.roles["integration-agent"].tool_groups.includes("contracts"), "context manifest: integration-agent must include contract tools")
  assert(manifest.roles["ui-tester"].tool_groups.includes("browser_ui"), "context manifest: ui-tester must include browser UI tools")
  assert(manifest.roles["e2e-runner"].task_category === "functional_test", "context manifest: e2e-runner must use functional_test category")
  assert(manifest.roles["pir-initiator"].task_category === "planning", "context manifest: pir-initiator must use planning category")
  assert(manifest.roles.developer.required_rules.includes("role-owned-folders-and-sessions"), "context manifest: roles must include role-owned-folders-and-sessions rule")
  assert((manifest.roles["primary-planner"].route_contracts || []).length > 0, "context manifest: primary-planner must include route contracts")
  for (const role of chain.roles) {
    assert(exists(`project/.opencode/context/roles/${role}.json`), `context manifest: missing per-role slice for ${role}`)
  }
}

function validateChainOfCommand() {
  const rule = readText("project/.opencode/rules/chain-of-command.md")
  for (const required of ["Role Hierarchy", "Required Loop", "Agent Startup Contract", "required inputs", "expected outputs", "downstream next_role", "stop condition", "Context Budget And Parallelization", "A handoff artifact alone is not delegation", "cf_runtime_enqueue_task", "cf_run_matrix_record_handoff_and_start", "scheduler/router must claim and launch", "deterministic worker bootstrap prompt", "receiver claim/session startup", "durable DB tasks are the continuation mechanism", "Agents must never start roles outside their direct command", "Retries are parent-owned", "Replacement subagents must factor previous work", "Existing PII artifacts take precedence", "DAG/work-unit branches", "work units", "swarm rollups", "Receipt-only same-role shards are deprecated fallback", "orchestrator/merge-owner", "Scope size is not the trigger; safe non-overlap and independence are the trigger", "SSE disconnect", "Analysis-only exits are forbidden", "last valid artifact owner", "no_downstream_handoff: true", "Allowed Handoffs", "Forbidden Handoffs", "Workflow Stage Machine", "Completion Rule", "cf_orchestrator_*", "Visioner must not", "local-implementation/Qwen/Qwen3.6-27B-FP8", "This artifact replaces user-facing clarification questions", "evidence inspected", "rejected alternatives"]) {
    assert(rule.includes(required), `chain-of-command.md: missing ${required}`)
  }
  for (const required of ["delivery_mode: incremental_pii", "delivery_mode: parallel_pii_cohorts", "active_pii_ids", "max_active_piis", "dependency-safe parallel cohort", "Future PIIs outside the active cohort remain provisional", "mission loop review refreshes and reprioritizes remaining provisional PII backlog"]) {
    assert(rule.includes(required), `chain-of-command.md: missing incremental PII policy ${required}`)
  }

  const deliveryRule = readText("project/.opencode/rules/functional-delivery-quality.md")
  for (const required of ["delivery_mode: incremental_pii", "delivery_mode: parallel_pii_cohorts", "provisional PII backlog", "active PII or active dependency-safe parallel cohort", "Product Owner closure", "walking-skeleton first slice", "Multiple active PIIs"]) {
    assert(deliveryRule.includes(required), `functional-delivery-quality.md: missing incremental PII policy ${required}`)
  }

  const incrementalAgentRequirements = {
    "project/.opencode/agents/principal-planner.md": ["high-level dependency map", "prioritized provisional PII backlog", "active_pii_ids", "parallel_pii_policy", "max_active_piis", "provisional PIIs", "refresh and reprioritize"],
    "project/.opencode/agents/product-owner.md": ["current `active_pii_id`", "parallel_pii_policy", "provisional PIIs", "Do not create stories", "closure evidence"],
    "project/.opencode/agents/staff-engineer.md": ["current `active_pii_id`", "provisional PIIs", "Do not create LLDs", "Oversized active PIIs"],
    "project/.opencode/agents/developer.md": ["current `active_pii_id`", "parallel_pii_policy", "active PII/story", "non-overlapping edit scopes"],
  }
  for (const [agentPath, requiredItems] of Object.entries(incrementalAgentRequirements)) {
    const agent = readText(agentPath)
    for (const required of requiredItems) assert(agent.includes(required), `${agentPath}: missing incremental PII policy ${required}`)
  }

  const allActiveAgents = ["project/.opencode/agents/visioner.md", "project/.opencode/agents/primary-planner.md", "project/.opencode/agents/principal-product-owner.md", "project/.opencode/agents/principal-planner.md", "project/.opencode/agents/principal-engineer.md", "project/.opencode/agents/pir-initiator.md", "project/.opencode/agents/product-owner.md", "project/.opencode/agents/staff-engineer.md", "project/.opencode/agents/developer.md", "project/.opencode/agents/code-reviewer.md", "project/.opencode/agents/tester.md", "project/.opencode/agents/ui-tester.md", "project/.opencode/agents/e2e-runner.md", "project/.opencode/agents/test-lead.md", "project/.opencode/agents/security-reviewer.md", "project/.opencode/agents/database-reviewer.md", "project/.opencode/agents/integration-agent.md", "project/.opencode/agents/release-agent.md", "project/.opencode/agents/runtime-maintainer.md", "project/.opencode/agents/interactive-agent.md", "project/.opencode/agents/consensus-agent.md", "project/.opencode/agents/feature-extractor.md", "project/.opencode/agents/product-strategist.md", "project/.opencode/agents/priority-council.md", "project/.opencode/agents/build-error-resolver.md", "project/.opencode/agents/cpp-build-resolver.md", "project/.opencode/agents/cpp-reviewer.md", "project/.opencode/agents/doc-updater.md", "project/.opencode/agents/docs-lookup.md", "project/.opencode/agents/go-build-resolver.md", "project/.opencode/agents/go-reviewer.md", "project/.opencode/agents/harness-optimizer.md", "project/.opencode/agents/java-build-resolver.md", "project/.opencode/agents/java-reviewer.md", "project/.opencode/agents/loop-operator.md", "project/.opencode/agents/python-reviewer.md", "project/.opencode/agents/python-reviewer-alt.md", "project/.opencode/agents/refactor-cleaner.md", "project/.opencode/agents/rust-reviewer.md", "project/.opencode/agents/tdd-guide.md"]
  for (const agentPath of allActiveAgents) {
    const agent = readText(agentPath)
    assert(agent.includes("## Decisive Action Budget"), `${agentPath}: missing Decisive Action Budget section`)
    assert(agent.includes("**8 exploration operations**"), `${agentPath}: missing 8-exploration budget`)
    assert(new RegExp("do not retry a denied transition", "i").test(agent), `${agentPath}: missing denial guidance`)
    assert(agent.includes("Hand off to the next valid recipient"), `${agentPath}: missing valid recipient handoff guidance`)
    assert(agent.includes("Do not create duplicate markdown summary artifacts"), `${agentPath}: missing no-duplicate-summary rule`)
    assert(agent.includes("selected_run_runtime_root/assumptions/") || agent.includes(".agent-runtime/current/assumptions/"), `${agentPath}: missing assumption artifact guidance`)
    assert(agent.includes("hand off forward through the valid chain"), `${agentPath}: missing handoff-forward guidance`)
    assert(agent.includes("Do not block or stop for ordinary ambiguity"), `${agentPath}: missing no-block-for-ambiguity rule`)
    assert(agent.includes("Only block when"), `${agentPath}: missing limited-block-conditions rule`)
  }
  for (const agentPath of ["project/.opencode/agents/primary-planner.md", "project/.opencode/agents/principal-product-owner.md", "project/.opencode/agents/principal-planner.md", "project/.opencode/agents/principal-engineer.md", "project/.opencode/agents/product-owner.md", "project/.opencode/agents/staff-engineer.md", "project/.opencode/agents/developer.md", "project/.opencode/agents/tester.md"]) {
    const agent = readText(agentPath)
    assert(agent.includes("cf_run_matrix_record_handoff_and_start") || agent.includes("cf_runtime_enqueue_task"), `${agentPath}: missing scheduler/direct handoff instruction`)
    assert(agent.includes("spawn_required: true|false"), `${agentPath}: missing explicit spawn_required route enforcement`)
    assert(agent.includes("handoff_path") || agent.includes("DB-backed task") || agent.includes("DB enqueue"), `${agentPath}: missing handoff path or DB-backed task prompt requirement`)
    assert(agent.includes("do not claim handoff success") || agent.includes("receiver claim"), `${agentPath}: missing failed-spawn/receiver-claim requirement`)
  }

  const config = validateJsonFile("project/.opencode/config/chain-of-command.json", ["roles", "delivery_modes", "dag_node_statuses", "role_modes", "conditional_verifiers", "throughput_parallel_requires", "same_role_worker_units", "allowed_handoffs", "workflow_stages", "stage_transitions", "state_transitions", "required_handoff_fields", "suggested_handoff_fields", "same_role_sharding", "forbidden_actions", "completion_requirements", "model_responsibilities", "enforcement"])
  for (const role of ["visioner", "primary-planner", "principal-product-owner", "principal-planner", "principal-engineer", "pir-initiator", "product-owner", "staff-engineer", "developer", "code-reviewer", "tester", "ui-tester"]) {
    assert(config.roles.includes(role), `chain-of-command.json: missing role ${role}`)
  }
  assert(!config.roles.includes("architect"), "chain-of-command.json: architect must not be in strict role graph")
  for (const mode of ["incremental_pii", "parallel_pii_cohorts", "throughput_parallel"]) {
    assert(config.delivery_modes?.[mode], `chain-of-command.json: delivery_modes missing ${mode}`)
  }
  assert(!config.delivery_modes?.vertical_slice_dag_throughput, "chain-of-command.json: delivery mode must be throughput_parallel, not vertical_slice_dag_throughput")
  for (const status of ["provisional", "blocked", "waiting_on_completed_dependency", "waiting_on_started_sibling", "ready_parallel", "queued", "claimed", "running", "fan_in_pending", "verifier_pending", "done", "rejected", "cancelled"]) {
    assert(config.dag_node_statuses.includes(status), `chain-of-command.json: dag_node_statuses missing ${status}`)
  }
  for (const mode of ["manager", "worker", "conditional_verifier"]) {
    assert(Array.isArray(config.role_modes?.[mode]?.required_outputs), `chain-of-command.json: role_modes.${mode}.required_outputs missing`)
  }
  for (const role of ["security-reviewer", "database-reviewer", "integration-agent", "release-agent", "ui-tester"]) {
    assert(Array.isArray(config.conditional_verifiers?.[role]) && config.conditional_verifiers[role].length > 0, `chain-of-command.json: conditional_verifiers missing ${role}`)
  }
  for (const requirement of ["same_run_id_and_selected_folder", "explicit_delivery_mode_throughput_parallel_or_parallel_pii_cohorts", "ready_parallel_dag_node_status", "bounded_worker_unit_packet", "manager_fanin_owner", "conditional_verifier_policy_applied", "postgres_enqueue_and_claim_authority"]) {
    assert(config.throughput_parallel_requires.includes(requirement), `chain-of-command.json: throughput_parallel_requires missing ${requirement}`)
  }
  for (const field of ["run_id", "cohort_id", "dag_node_id", "dag_node_status", "parent_task_id", "worker_unit_id", "agent", "role_mode", "objective", "read_scope", "edit_scope", "execute_scope", "dependency_inputs", "expected_outputs", "conditional_verifiers", "merge_owner", "no_downstream_handoff", "stop_condition"]) {
    assert(config.same_role_worker_units.required_fields.includes(field), `chain-of-command.json: same_role_worker_units.required_fields missing ${field}`)
  }
  assert(config.same_role_worker_units.stop_condition === "receipt_written", "chain-of-command.json: same_role_worker_units.stop_condition must be receipt_written")
  assert(config.allowed_handoffs.visioner.includes("primary-planner"), "chain-of-command.json: visioner must hand off to primary-planner")
  assert(!config.allowed_handoffs["product-owner"].includes("visioner"), "chain-of-command.json: product-owner must not route recurring closure to visioner")
  assert(config.allowed_handoffs["product-owner"].includes("pir-initiator") || config.allowed_handoffs["product-owner"].includes("principal-planner"), "chain-of-command.json: product-owner must be able to return closure to owning parent branch")
  assert(config.allowed_handoffs["primary-planner"].length === 1 && config.allowed_handoffs["primary-planner"][0] === "principal-product-owner", "chain-of-command.json: primary-planner must only hand off to principal-product-owner")
  assert(config.allowed_handoffs["principal-planner"].includes("principal-engineer"), "chain-of-command.json: principal-planner must hand off to principal-engineer")
  assert(config.allowed_handoffs["staff-engineer"].includes("developer"), "chain-of-command.json: staff-engineer must hand off to developer")
  assert(config.stage_transitions.intake.includes("delegated_to_primary_planner"), "chain-of-command.json: intake must delegate to primary planner")
  assert(config.stage_transitions.product_owner_closure.includes("parent_return_resume"), "chain-of-command.json: product closure must enter parent return resume")
  assert(config.stage_transitions.parent_return_resume.includes("delegated_to_primary_planner"), "chain-of-command.json: parent return resume must allow next primary-planner scope")
  assert(config.stage_transitions.parent_return_resume.includes("mission_completed"), "chain-of-command.json: parent return resume must allow mission completion")
  assert(config.stage_transitions.implementation.includes("staff_implementation_review"), "chain-of-command.json: implementation must return to staff review")
  assertNoStaleImplementationModelWording("project/.opencode/config/chain-of-command.json")
  assert(!exists(".opencode/config/chain-of-command.json"), "chain-of-command.json: root .opencode/config copy is intentionally absent; project config is source and global config is mirror")
  assert(config.model_responsibilities.canonical_config === "codefactory-platform/backend/model_routing.json", "chain-of-command.json: model responsibilities must point to canonical model routing config")
  assert(config.model_responsibilities.aliases.planner === "openai/gpt-5.5", "chain-of-command.json: planner alias must use openai/gpt-5.5")
  assert(config.model_responsibilities.aliases.implementation === "local-implementation/Qwen/Qwen3.6-27B-FP8", "chain-of-command.json: implementation alias must use local-implementation/Qwen/Qwen3.6-27B-FP8")
  assert(config.model_responsibilities.aliases.review === "local-llm/Qwen/Qwen3.6-27B-FP8", "chain-of-command.json: review alias must use local-llm/Qwen/Qwen3.6-27B-FP8")
  assert(config.model_responsibilities.aliases.retry === "openai/gpt-5.5", "chain-of-command.json: retry alias must use openai/gpt-5.5")
  assert(config.model_responsibilities.aliases.final_verification === "openai/gpt-5.5", "chain-of-command.json: final verification alias must use openai/gpt-5.5")
  assert(config.model_responsibilities.aliases.interactive === "openai/gpt-5.5", "chain-of-command.json: interactive alias must use openai/gpt-5.5")
  for (const action of ["task_spawn", "handoff", "handoff_claim", "retry", "review", "closure", "task_result", "same_role_shard_create", "same_role_shard_result", "same_role_shard_rollup"]) {
    assert(config.enforcement.orchestration_receipt_required_for.includes(action), `chain-of-command.json: enforcement must require orchestration receipt for ${action}`)
  }
  assert(config.enforcement.raw_task_without_orchestration_receipt === "invalid_non_closable", "chain-of-command.json: raw task bypass must be invalid/non-closable")
  assert(config.enforcement.receiver_missing_handoff_failure_class === "missing_handoff", "chain-of-command.json: receivers must block as missing_handoff")
  assert(config.enforcement.policy_default === "deny", "chain-of-command.json: policy default must be deny")
  assert(config.enforcement.postgres_is_authoritative === true, "chain-of-command.json: PostgreSQL must remain authoritative")
  assert(config.enforcement.planning_read_budget === 8, "chain-of-command.json: planning_read_budget must be 8")
  assert(config.enforcement.assumption_before_block === true, "chain-of-command.json: assumption_before_block must be true")
  assert(config.enforcement.denial_guides_handoff === true, "chain-of-command.json: denial_guides_handoff must be true")
  assert(config.enforcement.execution_transport === "scheduler", "chain-of-command.json: execution_transport must be scheduler")
  assert(config.enforcement.direct_parent_spawn_required === false, "chain-of-command.json: direct_parent_spawn_required must be false in scheduler mode")
  assert(config.enforcement.receiver_claim_required_for_started === true, "chain-of-command.json: receiver_claim_required_for_started must be true")
  const requiredHandoffFieldLiterals = ["selected_folder", "task_id", "from_agent", "to_agent", "summary", "required_action", "spawn_required", "workflow_stage", "next_workflow_stage", "team_id", "scope", "expectations", "artifact_paths", "acceptance_criteria", "contracts", "happy_paths", "edge_cases", "reinitiation_reason", "evidence", "blockers", "validation_evidence", "retry_metadata"]
  for (const field of requiredHandoffFieldLiterals) {
    assert(config.required_handoff_fields.includes(field), `chain-of-command.json: missing required handoff field ${field}`)
  }
  assert(JSON.stringify(config.required_handoff_fields) === JSON.stringify(requiredHandoffFieldLiterals), "chain-of-command.json: required_handoff_fields must exactly match runtime handoff contract literals")
  assert(Array.isArray(config.suggested_handoff_fields) && config.suggested_handoff_fields.length === 0, "chain-of-command.json: full handoff contract fields must be required, not suggested")
  const shardAllowed = ["primary-planner","principal-product-owner","principal-planner","principal-engineer","product-owner","staff-engineer","developer","code-reviewer","tester","ui-tester","test-lead","security-reviewer","database-reviewer","integration-agent","runtime-maintainer","release-agent"]
  const shardDenied = ["visioner", "pir-initiator", "interactive-agent"]
  for (const role of shardAllowed) assert(config.same_role_sharding.shard_capable_roles.includes(role), `chain-of-command.json: missing shard-capable role ${role}`)
  for (const role of shardDenied) assert(config.same_role_sharding.shard_forbidden_roles.includes(role), `chain-of-command.json: missing shard-forbidden role ${role}`)
  for (const flag of ["requires_parallel_first", "requires_same_role_child", "requires_no_downstream_handoff", "requires_parent_rollup_before_handoff"]) {
    assert(config.same_role_sharding[flag] === true, `chain-of-command.json: same_role_sharding.${flag} must be true`)
  }
  assert(config.allowed_handoffs.developer.includes("tester"), "chain-of-command.json: developer must hand off to tester")
  assert(!config.allowed_handoffs.developer.includes("release-agent"), "chain-of-command.json: developer must not hand off directly to release-agent")
  assert(config.state_transitions.running.includes("review"), "chain-of-command.json: running must transition to review")
  assert(config.state_transitions.review.includes("done"), "chain-of-command.json: review must transition to done")
}

function validateEdgeCaseContract(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "Every mutating action is tied to a valid task packet",
    "Every path and command is checked against runtime scope before execution",
    "Every task claim is atomic and conflict-safe",
    "Every important edge case has an automated regression test",
    "No Hardcoded Domain Decisions",
    "Operational Mutation Gates",
    "Observability And Replay",
  ]) {
    assert(text.includes(required), `${relativePath}: missing edge-case contract text: ${required}`)
  }
}

function validateDashboardMirror(relativePath) {
  const dashboard = validateJsonFile(relativePath, ["project_name", "run_id", "source_of_truth", "sync_status", "updated_at", "tasks"])
  assert(["files", "postgres"].includes(dashboard.source_of_truth), `${relativePath}: dashboard must identify files or postgres source of truth`)
  assert(typeof dashboard.project_name === "string" && dashboard.project_name.length > 0, `${relativePath}: missing project_name`)
  assert(["synced", "sync_pending", "sync_failed"].includes(dashboard.sync_status), `${relativePath}: invalid sync_status`)
  assert(Array.isArray(dashboard.tasks), `${relativePath}: tasks must be an array`)
  assert(dashboard.orchestration?.loop?.includes("primary-planner"), `${relativePath}: dashboard loop must include strict primary-planner role`)
  assert(!dashboard.orchestration?.loop?.includes("planner"), `${relativePath}: dashboard loop must not advertise legacy planner role`)
  assert(!dashboard.orchestration?.loop?.includes("architect"), `${relativePath}: dashboard loop must not advertise disabled architect role`)
  assert(dashboard.orchestration?.handoff_lifecycle?.includes("processed"), `${relativePath}: dashboard must describe processed handoff lifecycle`)
}

function validateDashboardStatus(relativePath) {
  const text = readText(relativePath)
  for (const required of ["Project name", "Run id", "Parallel Run Safety", "PostgreSQL configured", "Dashboard Contract"]) {
    assert(text.includes(required), `${relativePath}: missing dashboard status text ${required}`)
  }
}

function validateRuntimePushTool(relativePath) {
  const text = readText(relativePath)
  for (const required of [
    "push_outbox",
    "runtime_mode: \"postgres\"",
    "No file-backed outbox is used",
  ]) {
    assert(text.includes(required), `${relativePath}: missing runtime push behavior ${required}`)
  }
  assert(!text.includes("postgres_push_pending"), `${relativePath}: file-backed push marker is forbidden`)
  assert(!text.includes("archive/pushed-events"), `${relativePath}: file-backed outbox archive is forbidden`)
  assert(!text.includes("export * from"), `${relativePath}: must be self-contained; global installs cannot re-export project modules`)
  assert(!text.includes('Bun.spawn(["find"'), `${relativePath}: must not use Unix find for outbox listing`)
  assert(!text.includes('Bun.spawn(["mkdir"'), `${relativePath}: must not use Unix mkdir for directory creation`)
  assert(!text.includes('Bun.spawn(["rm"'), `${relativePath}: must not use Unix rm for cleanup`)
}

function validateNoShellMkdirInTools() {
  for (const base of [".opencode/tools", "project/.opencode/tools", "global/.config/opencode/tools"]) {
    const dir = path.join(root, base)
    if (!fs.existsSync(dir)) continue
    const files = fs.readdirSync(dir).filter((name) => name.endsWith(".ts"))
    for (const file of files) {
      const relativePath = `${base}/${file}`
      const text = readText(relativePath)
      assert(!text.includes('Bun.spawn(["mkdir"'), `${relativePath}: use node:fs/promises mkdir, not shell mkdir`)
      assert(!text.includes('"mkdir", "-p"'), `${relativePath}: use node:fs/promises mkdir, not mkdir -p`)
    }
  }
}

function validatePlatformAgnosticTools() {
  for (const rulePath of ["project/.opencode/rules/platform-agnostic-tools.md", "global/.config/opencode/rules/platform-agnostic-tools.md"]) {
    const text = readText(rulePath)
    for (const required of ["direct argument-vector execution", "Bun.spawn([executable, ...args])", "node:fs/promises", "Dashboard updates must use `cf_run_matrix_*`", "Runtime and handoff tools must receive project-relative paths only", "`selected_folder: \".\"`", "never pass the absolute project directory", "Passing absolute filesystem paths from tool output", "Safety-net hooks must reject absolute Windows", "Shell composition such as", "Gradle and module build tools must run with an explicit project-relative module working directory", "Do not invoke `gradlew.bat` or `gradlew` by absolute path", "A non-zero build exit, `BUILD FAILED`, or `FAILURE: Build failed` is terminal", "not waited on", "Running Gradle from the selected project root when the Gradle build files live in a submodule", "bash -lc", "There is no standalone `list` tool", "use `glob` for file discovery", "invalid-tool failures must be recorded once"]) {
      assert(text.includes(required), `${rulePath}: missing platform-agnostic tooling rule ${required}`)
    }
  }
  for (const base of ["project/.opencode/tools", "global/.config/opencode/tools"]) {
    const dir = path.join(root, base)
    if (!fs.existsSync(dir)) continue
    const files = fs.readdirSync(dir).filter((name) => name.endsWith(".ts"))
    for (const file of files) {
      const relativePath = `${base}/${file}`
      const text = readText(relativePath)
      assert(!text.includes('["bash", "-lc"'), `${relativePath}: must not execute through bash -lc`)
      assert(!text.includes('["sh", "-c"'), `${relativePath}: must not execute through sh -c`)
      assert(!text.includes('["cmd.exe", "/c"'), `${relativePath}: must not execute through cmd.exe /c`)
      assert(!text.includes('"powershell.exe", "-NoProfile"'), `${relativePath}: must not execute through powershell command wrapper`)
    }
  }
  for (const toolPath of ["project/.opencode/tools/cf_gradle.ts", "project/.opencode/tools/cf_docker.ts", "project/.opencode/tools/cf_kubernetes.ts", "project/.opencode/tools/cf_openapi.ts", "project/.opencode/tools/cf_test.ts"]) {
    const text = readText(toolPath)
    assert(text.includes("./lib/cf_process"), `${toolPath}: must use shared process helper`)
  }
}

function validateSchemaCatalog() {
  const schemas = {
    "project/.opencode/schemas/task-packet.schema.json": ["run_id", "task_id", "agent", "immediate_parent_agent", "objective", "selected_folder", "read_scope", "edit_scope", "execute_scope", "workflow_stage", "next_role", "next_workflow_stage", "acceptance_criteria", "validation", "artifacts", "expected_handoff_artifacts", "handoff_contract", "review_owner", "risk_level", "consensus_needs", "stop_condition", "stuck_detection", "restart_policy"],
    "project/.opencode/schemas/implementation-receipt.schema.json": ["run_id", "task_id", "agent", "implementation_target", "status", "changed_files", "validation", "acceptance_status", "artifacts", "risks", "next_role", "created_at"],
    "project/.opencode/schemas/dashboard-task-matrix.schema.json": ["run_id", "source_of_truth", "sync_status", "updated_at", "tasks"],
    "project/.opencode/schemas/intervention.schema.json": ["intervention_id", "project_name", "run_id", "affected_tasks", "instruction", "enforcement", "created_by", "created_at", "status"],
    "project/.opencode/schemas/evidence-receipt.schema.json": ["receipt_id", "run_id", "task_id", "receipt_type", "status", "summary", "evidence", "created_at"],
    "project/.opencode/schemas/policy-event.schema.json": ["event_id", "run_id", "task_id", "operation", "decision", "reason", "created_at"],
    "project/.opencode/schemas/recovery-receipt.schema.json": ["receipt_id", "run_id", "task_id", "failure_class", "retry_count", "max_retries", "immediate_parent_owner", "escalation_owner", "restart_required", "restart_reason", "summary", "created_at"],
    "project/.opencode/schemas/lock-record.schema.json": ["lock_id", "run_id", "task_id", "agent_role", "session_id", "selected_folder", "canonical_scope", "lease_expires_at", "heartbeat_at", "recovery_owner", "status"],
    "project/.opencode/schemas/edge-case-test-matrix.schema.json": ["matrix_id", "updated_at", "cases"],
    "project/.opencode/schemas/chain-of-command.schema.json": ["roles", "delivery_modes", "dag_node_statuses", "role_modes", "conditional_verifiers", "throughput_parallel_requires", "same_role_worker_units", "allowed_handoffs", "route_contracts", "state_transitions", "required_handoff_fields", "suggested_handoff_fields", "same_role_sharding", "forbidden_actions", "completion_requirements", "enforcement"],
    "project/.opencode/schemas/shard-task.schema.json": ["selected_folder", "task_id", "run_id", "cohort_id", "dag_node_id", "dag_node_status", "parent_task_id", "shard_id", "worker_unit_id", "parent_agent", "agent", "role_mode", "same_role_shard", "objective", "read_scope", "edit_scope", "execute_scope", "dependency_inputs", "expected_outputs", "conditional_verifiers", "merge_owner", "no_downstream_handoff", "spawn_required", "stop_condition", "orchestration_receipt"],
    "project/.opencode/schemas/shard-receipt.schema.json": ["task_id", "parent_task_id", "shard_id", "agent", "status", "summary", "evidence", "validation_evidence", "findings", "dependencies_discovered", "blockers", "retry_metadata", "recommended_parent_action", "no_downstream_handoff", "receipt_written", "created_at"],
    "project/.opencode/schemas/shard-rollup.schema.json": ["parent_task_id", "agent", "shard_count", "shard_ids", "receipt_paths", "all_shards_terminal", "accepted_findings", "rejected_findings", "conflicts", "dependencies_discovered", "blocked_shards", "workflow_stage", "next_role", "next_workflow_stage", "handoff_payload", "parent_handoff_allowed"],
    "project/.opencode/schemas/risk-route.schema.json": ["risk_class", "change_type", "blast_radius", "required_verifiers", "rollback_required"],
    "project/.opencode/schemas/verification-cohort.schema.json": ["cohort_id", "source_task_id", "required_verifiers", "fanin_policy"],
    "project/.opencode/schemas/verifier-receipt.schema.json": ["role", "verdict", "evidence", "findings"],
    "project/.opencode/schemas/verification-fanin.schema.json": ["cohort_id", "source_task_id", "verdict", "verifier_receipts"],
    "project/.opencode/schemas/pii-status-index.schema.json": ["run_id", "pii_id", "cohort_id", "status", "activation_state", "dependency_state", "updated_at"],
    "project/.opencode/schemas/capability-map.schema.json": ["run_id", "capabilities"],
    "project/.opencode/schemas/vertical-slice-map.schema.json": ["run_id", "capability_map_ref", "slices"],
    "project/.opencode/schemas/dependency-dag.schema.json": ["run_id", "nodes", "edges", "active_cohort"],
    "project/.opencode/schemas/active-cohort-plan.schema.json": ["run_id", "delivery_mode", "active_slice_ids", "why_safe_parallel", "edit_scope_conflicts", "validation_isolation", "shared_runtime_state_risks", "fan_in_owner"],
    "project/.opencode/schemas/context-packet.schema.json": ["packet_id", "run_id", "task_id", "role", "slice_id", "objective", "required_context", "excluded_context", "read_scope", "edit_scope", "execute_scope", "acceptance_criteria", "dependencies", "expected_receipts"],
    "project/.opencode/schemas/developer-work-units.schema.json": ["run_id", "slice_id", "work_units"],
    "project/.opencode/schemas/minimal-work-unit.schema.json": ["unit_id", "role", "objective", "read_scope", "edit_scope", "execute_scope", "dependencies", "receipt_path", "stop_condition"],
    "project/.opencode/schemas/verification-plan.schema.json": ["run_id", "slice_id", "required_verifiers", "conditional_verifiers", "review_units", "test_units", "ui_units", "integration_units", "database_units", "security_units", "release_units", "closure_requirements"],
    "project/.opencode/schemas/merged-defect-packet.schema.json": ["run_id", "source_fanin", "defects", "fix_scope", "validation_required"],
    "project/.opencode/schemas/swarm-rollup.schema.json": ["run_id", "parent_task_id", "swarm_id", "unit_receipts", "completed_units", "blocked_units", "failed_units", "changed_files", "validation_evidence", "next_action"],
    "project/.opencode/schemas/technical-boundary-map.schema.json": ["run_id", "bounded_contexts", "services", "modules", "contracts", "data_boundaries", "ownership", "cross_cutting_concerns", "edit_scope_partitions", "validation_partitions"],
  }
  for (const [schemaPath, required] of Object.entries(schemas)) {
    const schema = validateJsonFile(schemaPath, ["$schema", "title", "type", "required", "properties"])
    assert(schema.type === "object", `${schemaPath}: schema type must be object`)
    for (const key of required) {
      assert(schema.required.includes(key), `${schemaPath}: required array missing ${key}`)
    }
    if (schemaPath.endsWith("task-packet.schema.json")) {
      const handoff = schema.properties?.handoff_contract
      const spawnRequiredRule = schema.allOf?.find((rule) => rule.if?.properties?.handoff_contract?.properties?.spawn_required?.const === true)
      const parentReturnRule = schema.allOf?.find((rule) => rule.if?.properties?.handoff_contract?.properties?.spawn_required?.const === false)
      const spawnRequiredHandoff = spawnRequiredRule?.then?.properties?.handoff_contract
      const parentReturnHandoff = parentReturnRule?.then?.properties?.handoff_contract
      assert(spawnRequiredHandoff?.properties?.required_tool?.const === "cf_runtime_enqueue_task", `${schemaPath}: spawn_required:true handoff_contract must require scheduler enqueue tool`)
      assert(spawnRequiredHandoff?.properties?.execution_transport?.const === "scheduler", `${schemaPath}: spawn_required:true handoff_contract must declare scheduler transport`)
      assert(parentReturnHandoff?.properties?.required_tool?.const === "cf_runtime_acquire_parent_return_lock", `${schemaPath}: spawn_required:false handoff_contract must require parent-return lock tool`)
      assert(parentReturnHandoff?.properties?.execution_transport?.const === "parent_return", `${schemaPath}: spawn_required:false handoff_contract must declare parent_return transport`)
      assert(handoff?.properties?.orchestrator_action?.const === "record_handoff", `${schemaPath}: handoff_contract must require record_handoff orchestration action`)
      assert(handoff?.required?.includes("spawn_required"), `${schemaPath}: handoff_contract must require spawn_required`)
      assert(handoff?.required?.includes("validation_evidence"), `${schemaPath}: handoff_contract must require validation_evidence`)
      assert(handoff?.required?.includes("retry_metadata"), `${schemaPath}: handoff_contract must require retry_metadata`)
      assert(schema.properties?.agent?.description?.includes("handoff_contract.from_agent"), `${schemaPath}: agent must document equality with handoff_contract.from_agent`)
      assert(schema.properties?.next_role?.description?.includes("handoff_contract.to_agent"), `${schemaPath}: next_role must document equality with handoff_contract.to_agent`)
      assert(schema.properties?.workflow_stage?.description?.includes("handoff_contract.workflow_stage"), `${schemaPath}: workflow_stage must document equality with handoff_contract.workflow_stage`)
      assert(schema.properties?.next_workflow_stage?.description?.includes("handoff_contract.next_workflow_stage"), `${schemaPath}: next_workflow_stage must document equality with handoff_contract.next_workflow_stage`)
      assert(schema.properties?.delivery_mode?.enum?.includes("incremental_pii"), `${schemaPath}: delivery_mode must support incremental_pii`)
      assert(schema.properties?.delivery_mode?.enum?.includes("parallel_pii_cohorts"), `${schemaPath}: delivery_mode must support parallel_pii_cohorts`)
      assert(schema.properties?.delivery_mode?.enum?.includes("throughput_parallel"), `${schemaPath}: delivery_mode must support throughput_parallel`)
      assert(schema.properties?.dag_throughput_policy?.required?.includes("same_role_worker_units"), `${schemaPath}: dag_throughput_policy must require same_role_worker_units`)
      assert(schema.properties?.dag_throughput_policy?.required?.includes("conditional_verifiers"), `${schemaPath}: dag_throughput_policy must require conditional_verifiers`)
      assert(schema.properties?.active_pii_id?.type === "string", `${schemaPath}: active_pii_id must be supported`)
      assert(schema.properties?.active_pii_ids?.items?.type === "string", `${schemaPath}: active_pii_ids must be supported`)
      assert(schema.properties?.future_pii_policy?.enum?.includes("provisional_refresh_after_closure"), `${schemaPath}: future_pii_policy must support provisional_refresh_after_closure`)
      assert(schema.properties?.future_pii_policy?.enum?.includes("parallel_dependency_safe_activation"), `${schemaPath}: future_pii_policy must support parallel_dependency_safe_activation`)
      assert(schema.properties?.max_active_piis?.minimum === 1, `${schemaPath}: max_active_piis must support bounded parallel active PIIs`)
      assert(schema.properties?.parallel_pii_policy?.required?.includes("dependency_safe"), `${schemaPath}: parallel_pii_policy must require dependency_safe`)
      assert(schema.properties?.parallel_pii_policy?.required?.includes("non_overlapping_edit_scope"), `${schemaPath}: parallel_pii_policy must require non_overlapping_edit_scope`)
    }
    if (schemaPath.endsWith("dependency-dag.schema.json")) {
      const chain = readJson("project/.opencode/config/chain-of-command.json")
      const dagStatuses = schema.properties?.nodes?.items?.properties?.status?.enum || []
      for (const status of chain.dag_node_statuses || []) assert(dagStatuses.includes(status), `${schemaPath}: dag status enum missing chain status ${status}`)
      const edge = schema.properties?.edges?.items
      assert(edge?.required?.includes("from"), `${schemaPath}: edges items must require from`)
      assert(edge?.required?.includes("to"), `${schemaPath}: edges items must require to`)
      assert(edge?.required?.includes("type"), `${schemaPath}: edges items must require type`)
      assert(edge?.properties?.from?.type === "string", `${schemaPath}: edges.from must be string`)
      assert(edge?.properties?.to?.type === "string", `${schemaPath}: edges.to must be string`)
      assert(Array.isArray(edge?.properties?.type?.enum), `${schemaPath}: edges.type must be enum`)
      assert(edge?.properties?.reason?.type === "string", `${schemaPath}: edges.reason must be optional string`)
    }
    if (schemaPath.endsWith("capability-map.schema.json")) {
      assert(schema.properties?.actors?.items?.type === "string", `${schemaPath}: actors must define item schema`)
      assert(schema.properties?.capabilities?.items?.properties?.users?.items?.type === "string", `${schemaPath}: capability users must define item schema`)
      assert(schema.properties?.capabilities?.items?.properties?.outcomes?.items?.type === "string", `${schemaPath}: capability outcomes must define item schema`)
      assert(schema.properties?.capabilities?.items?.properties?.acceptance_themes?.items?.type === "string", `${schemaPath}: acceptance_themes must define item schema`)
    }
    if (schemaPath.endsWith("vertical-slice-map.schema.json")) {
      for (const field of ["frontend_scope", "backend_scope", "data_scope", "integration_scope", "validation_scope", "dependencies"]) {
        assert(schema.properties?.slices?.items?.properties?.[field]?.items?.type === "string", `${schemaPath}: ${field} must define item schema`)
      }
    }
    if (schemaPath.endsWith("minimal-work-unit.schema.json")) {
      for (const field of ["read_scope", "edit_scope", "execute_scope", "dependencies"]) {
        assert(schema.properties?.[field]?.items?.type === "string", `${schemaPath}: ${field} must define item schema`)
      }
    }
    if (schemaPath.endsWith("shard-task.schema.json")) {
      assert(schema.properties?.role_mode?.enum?.includes("worker"), `${schemaPath}: role_mode must support worker`)
      assert(schema.properties?.dag_node_status?.enum?.includes("ready_parallel"), `${schemaPath}: dag_node_status must support ready_parallel`)
      assert(schema.properties?.conditional_verifiers?.type === "array", `${schemaPath}: conditional_verifiers must be array metadata`)
    }
    if (schemaPath.endsWith("implementation-receipt.schema.json")) {
      assert(schema.properties?.agent?.const === "developer", `${schemaPath}: implementation receipts must be developer-owned`)
      assert(schema.properties?.implementation_target?.minLength === 1, `${schemaPath}: implementation_target must be non-empty`)
      assert(schema.properties?.changed_files?.minItems === 1, `${schemaPath}: changed_files must be non-empty`)
      assert(schema.properties?.validation?.items?.required?.includes("command"), `${schemaPath}: validation entries must require command`)
      assert(schema.properties?.validation?.items?.required?.includes("status"), `${schemaPath}: validation entries must require status`)
      assert(schema.properties?.next_role?.enum?.includes("staff-engineer"), `${schemaPath}: implementation receipt must return to staff-engineer`)
    }
    if (schemaPath.endsWith("shard-rollup.schema.json")) {
      const payload = schema.properties?.handoff_payload
      assert(payload?.required?.includes("required_tool"), `${schemaPath}: handoff_payload must require required_tool`)
      assert(payload?.properties?.required_tool?.const === "cf_runtime_enqueue_task", `${schemaPath}: handoff_payload must require scheduler enqueue tool`)
      assert(payload?.properties?.execution_transport?.const === "scheduler", `${schemaPath}: handoff_payload must declare scheduler transport`)
      assert(payload?.properties?.orchestrator_action?.const === "record_handoff", `${schemaPath}: handoff_payload must require record_handoff orchestration action`)
      assert(payload?.required?.includes("spawn_required"), `${schemaPath}: handoff_payload must require spawn_required`)
      assert(payload?.required?.includes("validation_evidence"), `${schemaPath}: handoff_payload must require validation_evidence`)
      assert(payload?.required?.includes("retry_metadata"), `${schemaPath}: handoff_payload must require retry_metadata`)
      assert(schema.properties?.agent?.description?.includes("handoff_payload.from_agent"), `${schemaPath}: agent must document equality with handoff_payload.from_agent`)
      assert(schema.properties?.workflow_stage?.description?.includes("handoff_payload.workflow_stage"), `${schemaPath}: workflow_stage must document equality with handoff_payload.workflow_stage`)
      assert(schema.properties?.next_role?.description?.includes("handoff_payload.to_agent"), `${schemaPath}: next_role must document equality with handoff_payload.to_agent`)
      assert(schema.properties?.next_workflow_stage?.description?.includes("handoff_payload.next_workflow_stage"), `${schemaPath}: next_workflow_stage must document equality with handoff_payload.next_workflow_stage`)
    }
  }
  for (const helperPath of ["project/.opencode/tools/lib/cf_path.ts", "global/.config/opencode/tools/lib/cf_path.ts"]) {
    const text = readText(helperPath)
    for (const required of ["hidden_secret_path_denied", "unsafe_path_segment", "requireSafePathSegment", "requireProjectRelativePaths"]) {
      assert(text.includes(required), `${helperPath}: missing path hardening ${required}`)
    }
  }
  for (const processPath of ["project/.opencode/tools/lib/cf_process.ts", "global/.config/opencode/tools/lib/cf_process.ts"]) {
    const text = readText(processPath)
    for (const required of ["rejectShellWrapper", "Shell wrapper execution is forbidden", "cmd.exe /c execution is forbidden", "PowerShell command-wrapper execution is forbidden"]) {
      assert(text.includes(required), `${processPath}: missing process hardening ${required}`)
    }
    for (const required of ["runBackgroundProcess", "running", "log_tail", "proc.kill()", "pid"]) {
      assert(text.includes(required), `${processPath}: missing background process harness ${required}`)
    }
  }
}

function validateRuntimeScalingScaffolds() {
  const schema = readText("codefactory-platform/backend/schema.sql")
  for (const token of ["verification_cohorts", "verifier_receipts", "verification_fanin_receipts", "pii_status_index", "idx_verification_cohorts_run_status", "idx_pii_status_index_run_status", "idx_task_locks_active_run"]) {
    assert(schema.includes(token), `schema.sql: missing ${token}`)
  }
  const app = readText("codefactory-platform/backend/app.py")
  for (const token of ["/verification/cohorts", "/verification/receipts", "/verification/cohorts/fanin", "/pii/status-index", "/pii/activation-gate", "validate_allowed_receipt", "parse_orchestration_receipt"]) {
    assert(app.includes(token), `app.py: missing ${token}`)
  }
  assert(app.includes("from chain_policy import"), "app.py: backend must consume chain_policy.py")
  assert(readText("codefactory-platform/backend/chain_policy.py").includes("chain-of-command.json"), "chain_policy.py: must load chain-of-command.json")
  const scheduler = readText("codefactory-platform/backend/scheduler_python.py")
  for (const token of ["scope_entries_overlap", "active_lock_conflict", "pg_advisory_xact_lock", "canonical_edit_scope", "lock_wait_context", "canonical_edit_scope", "wait_for_scheduler_wakeup", "LISTEN", "SCHEDULER_WAKEUP_CHANNEL"]) {
    assert(scheduler.includes(token), `scheduler_python.py: missing edit-lock enforcement token ${token}`)
  }
  const matrix = readText("project/.opencode/tools/cf_run_matrix.ts")
  assert(matrix.includes("requireLegacyDirectModeEnabled"), "cf_run_matrix.ts: legacy direct mode gate missing")
  assert(matrix.includes("CODEFACTORY_ALLOW_LEGACY_DIRECT_MODE"), "cf_run_matrix.ts: legacy direct mode env gate missing")
}

function validateSchedulerRuntime() {
  for (const removedPlugin of [".opencode/plugins/codefactory-safety-net.js", "project/.opencode/plugins/codefactory-safety-net.js", "global/.config/opencode/plugins/codefactory-safety-net.js"]) {
    assert(!exists(removedPlugin), `${removedPlugin}: safety-net plugin must remain removed; prose rules and code validators are the enforcement boundary`)
  }
  const runtimeTool = readText("project/.opencode/tools/cf_runtime.ts")
  for (const required of ["enqueue_task", "heartbeat_task", "complete_task", "reap_stale_tasks", "acquire_parent_return_lock", "archive_run", "/tasks/enqueue", "/tasks/heartbeat", "/tasks/complete", "/scheduler/reap-stale", "/parent-return/lock", "/runtime/archive-run", "started: false", "receiver worker must claim before started/running evidence exists", "Mission/run id chosen by the LLM from request context", "run_id is required", "Defaults to the current OpenCode session cwd"]) {
    assert(runtimeTool.includes(required), `project/.opencode/tools/cf_runtime.ts: missing scheduler runtime behavior ${required}`)
    assert(readText("global/.config/opencode/tools/cf_runtime.ts").includes(required), `global/.config/opencode/tools/cf_runtime.ts: missing scheduler runtime behavior ${required}`)
  }
  const scheduler = readText("codefactory-platform/backend/scheduler_daemon.js")
  const schedulerPython = readText("codefactory-platform/backend/scheduler_python.py")
  for (const required of ["CODEFACTORY_OPENCODE_WORKER_COMMAND", "worker_supervisor.js", "heartbeat_owner", "retry_context", "globalConcurrency", "roleConcurrency", "supervisor_spawned", "source_of_truth: \"postgres\"", "status in ('ready','retrying')", "task_locks", "worker-outbox", "Supervisor owns heartbeat", "Do not call cf_runtime_enqueue_task from this worker", "agent-orchestrator", "resolveSelectedFolder", "project-registry.json", "--worker_cwd", "--run_id", "worker_runner_agent: build", "delegate_role:", "artifact_mirror_root:", "Write runtime artifacts under the run runtime root only", "importCommonInbox", "pending", "processing", "done", "failed", "fs.rm(path.join(taskPromptDir, file), { force: true })"]) {
    assert(scheduler.includes(required), `scheduler_daemon.js: missing scheduler behavior ${required}`)
  }
  for (const forbidden of ["daemon-state.json", "scheduler.pid", "writeJson(statePath", "tasks.json"]) {
    assert(!scheduler.includes(forbidden), `scheduler_daemon.js: forbidden file-backed scheduler state ${forbidden}`)
    assert(!schedulerPython.includes(forbidden), `scheduler_python.py: forbidden file-backed scheduler state ${forbidden}`)
  }
  const router = readText("codefactory-platform/backend/handoff_router.js")
  for (const required of ["select * from handoffs", "handoff_route_ready", "scheduler_required", "source_of_truth: \"postgres\""]) {
    assert(router.includes(required), `handoff_router.js: missing intermediary routing behavior ${required}`)
  }
  for (const forbidden of ["router-state.json", "router_spawned", "opencode run --agent {role}", "writeJson", "spawn("]) {
    assert(!router.includes(forbidden), `handoff_router.js: router must not spawn workers or write file-backed state ${forbidden}`)
  }
  const app = readText("codefactory-platform/backend/app.py")
  const dashboardUi = readText("codefactory-platform/backend/dashboard_ui.py")
  for (const required of ["import psycopg", "source_of_truth\": \"postgres", "insert into tasks", "insert into handoffs", "select * from worker_processes", "runtime_outbox_events", "enqueue_independent_tasks_immediately", "do_not_wait_for_full_plan", "update worker_processes set status='stopped'", "lifecycle_status='processed'"]) {
    assert(app.includes(required), `app.py: missing Postgres-native backend behavior ${required}`)
  }
  for (const required of ["/api/logs", "/api/health", "empty_reason", "payload_log", "stream=stdout|stderr", "no child output yet; supervisor lifecycle logs are on stderr", "reset_runtime_mirror", "/api/runtime/reset-mirror", "scheduler/logs/{worker.get('worker_id')}.stdout.log", "scheduler/logs/{worker.get('worker_id')}.stderr.log", "scheduler/logs/{worker.get('worker_id')}.chat.log"]) {
    assert(app.includes(required), `app.py: missing real worker log API behavior ${required}`)
  }
  for (const required of ["dashboard_html", "newest below", "grid-template-areas:'runs flow details'", "flowPanel .lane", "chatLog"]) {
    assert(dashboardUi.includes(required), `dashboard_ui.py: missing dashboard UI behavior ${required}`)
  }
  assert(!dashboardUi.includes('<option value=\"chat\">chat</option>'), "dashboard_ui.py: dashboard stream dropdown must not expose chat")
  for (const required of ["run_archives", "archive_agent_folders", ".agent-archive", "active_runs", "completed_runs", "status='completed'", "outcome must be success or failure", "/runtime/archive-run"]) {
    assert(app.includes(required), `app.py: missing run archive behavior ${required}`)
  }
  for (const required of ["Completed Run", "group('Success'", "group('Failure'"]) {
    assert(dashboardUi.includes(required), `dashboard_ui.py: missing run archive UI behavior ${required}`)
  }
  const schema = readText("codefactory-platform/backend/schema.sql")
  for (const required of ["run_archives", "completed_at", "archived_at", "outcome", "idx_runs_status_outcome"]) {
    assert(schema.includes(required), `schema.sql: missing run archive schema ${required}`)
  }
  const daemons = readText("codefactory-platform/backend/runtime_daemons.js")
  const daemonsPython = readText("codefactory-platform/backend/runtime_daemons.py")
  for (const required of ["runtime_watchdog_python.py", "scheduler_python.py", "runtime-watchdog", "setImmediate(() => process.exit(0))", "serviceRuntimeRoot()", "bootstrap", "request-restart", "restart-request.json", "restart-async", "restart-child", "restart-ops", "helper_pid", "timeout_seconds", "markStaleRestartOps", "restart timed out after", "launcher: \"node\"", "launcher = isWindows ? \"powershell\" : \"node-detached\"", "service-install", "service-uninstall", "service-status", "service-start", "Windows Task Scheduler integration is disabled"] ) {
    assert(daemons.includes(required), `runtime_daemons.js: missing deterministic daemon behavior ${required}`)
  }
  assert(daemons.includes("runtime_daemons.ps1"), "runtime_daemons.js: Windows restart must use PowerShell launcher file")
  assert(!daemons.includes("proc.on(\"exit\""), "runtime_daemons.js: daemon manager must not keep child exit listeners alive")
  for (const required of ["scheduler_python.py", "runtime_watchdog_python.py", "worker_supervisor_python.py", "CREATE_NO_WINDOW", "DETACHED_PROCESS", "restart-async", "request-restart", "wait_for_readiness", "Windows Task Scheduler integration is disabled", "daemon_entrypoint\": \"python\"", "CODEFACTORY_DAEMON_POWERSHELL_CHILD", "require_windows_wrapper"]) {
    assert(daemonsPython.includes(required), `runtime_daemons.py: missing Python daemon behavior ${required}`)
  }
  const daemonRule = readText(".opencode/rules/background-daemon-operations.md")
  for (const required of ["Start-Process -FilePath \"conhost.exe\"", "--headless", "powershell.exe", "runtime_daemons.ps1", "runtime_daemons.py", "\"start\"", "\"restart\"", "-WindowStyle Hidden", "status", "stop", "rejects direct start/restart"]) {
    assert(daemonRule.includes(required), `background-daemon-operations.md: missing PowerShell wrapper guidance ${required}`)
  }
  assert(!daemonRule.includes("Start-Process -FilePath \"python\""), "background-daemon-operations.md: must not allow direct Python Start-Process for daemon start/restart")
  const daemonPs1 = readText("codefactory-platform/backend/runtime_daemons.ps1")
  for (const required of ["Stop-CodeFactoryDaemons", "py -u \"codefactory-platform/backend/runtime_daemons.py\" start", "codefactory-platform/backend/restart_supervisor.js", "CODEFACTORY_DAEMON_POWERSHELL_CHILD", "daemons.json", "OpFile", "CODEFACTORY_RUNTIME_HOME", "Windows Task Scheduler integration is disabled", "scheduler_python.py", "runtime_watchdog_python.py"] ) {
    assert(daemonPs1.includes(required), `runtime_daemons.ps1: missing Windows launcher behavior ${required}`)
  }
  const startDaemonPs1 = readText("codefactory-platform/backend/start_runtime_daemons.ps1")
  assert(startDaemonPs1.includes("Start-Process -FilePath \"conhost.exe\""), "start_runtime_daemons.ps1: must launch the PowerShell wrapper through conhost headless")
  assert(startDaemonPs1.includes("--headless"), "start_runtime_daemons.ps1: must use conhost headless mode")
  assert(startDaemonPs1.includes("powershell.exe"), "start_runtime_daemons.ps1: must launch the PowerShell wrapper")
  assert(!startDaemonPs1.includes("python codefactory-platform/backend/runtime_daemons.py start"), "start_runtime_daemons.ps1: must not invoke runtime_daemons.py start directly")
  const backendReadme = readText("codefactory-platform/backend/README.md")
  for (const required of ["Backend Runtime", "CODEFACTORY_RUNTIME_HOME", "common inbox", "runs/<run_id>", "legacy Windows Task Scheduler integration is disabled", "PostgreSQL scheduler", "worker supervisor", "watchdog", "bootstrap"] ) {
    assert(backendReadme.includes(required), `backend README missing scheduled-task guidance ${required}`)
  }
  const watchdog = readText("codefactory-platform/backend/runtime_watchdog.js")
  const watchdogPython = readText("codefactory-platform/backend/runtime_watchdog_python.py")
  for (const required of ["CODEFACTORY_WATCHDOG_INTERVAL_MS || 300000", "runtime-watchdog.log", "checked /api/scheduler", "header-only stdout/stderr logs after spawn grace period", "requeued task", "blocked task", "lifecycle_status='failed'", "lifecycle_status='pending'", "checkRestartRequest", "restart requested", "worker terminal cleanup"]) {
    assert(watchdog.includes(required), `runtime_watchdog.js: missing watchdog recovery behavior ${required}`)
  }
  assert(!scheduler.includes("run-scheduler-worker"), "scheduler_daemon.js: launcher must not append run-scheduler-worker")
  for (const required of ["CODEFACTORY_PY_WATCHDOG_INTERVAL_SECONDS", "runtime-watchdog-python.log", "requeued task", "blocked task", "lifecycle_status='failed'", "lifecycle_status='pending'", "restart requested", "implementation\": \"python\""]) {
    assert(watchdogPython.includes(required), `runtime_watchdog_python.py: missing watchdog recovery behavior ${required}`)
  }
  assert(watchdogPython.includes('"30"'), "runtime_watchdog_python.py: default interval must be 30 seconds")
  assert(!schedulerPython.includes("run-scheduler-worker"), "scheduler_python.py: launcher must not append run-scheduler-worker")
  assert(!scheduler.includes("cf_runtime_heartbeat_task"), "scheduler_daemon.js: spawned LLM workers must not be prompted to write heartbeat")
  assert(!schedulerPython.includes("cf_runtime_heartbeat_task"), "scheduler_python.py: spawned LLM workers must not be prompted to write heartbeat")
  const supervisor = readText("codefactory-platform/backend/worker_supervisor.js")
  for (const required of ["postgresql://codefactory@192.168.4.102:30432/codefactory", "CODEFACTORY_WORKER_HEARTBEAT_MS", "CODEFACTORY_WORKER_LEASE_SECONDS", "CODEFACTORY_WORKER_MISSING_OUTBOX_SECONDS", "setInterval", "update tasks set heartbeat_at", "update task_locks set heartbeat_at", "worker process exited without terminal result", "heartbeat_owner: \"worker_supervisor\"", "workerCwd", "opencode run --agent build", "delegate to CodeFactory role {role}", "native OpenCode sub-agent delegation", "sanitizeLauncherTemplate", "launcher sanitized from", "progressHeartbeat", "last_progress_at=now()", "claim no longer active", "child.stdout?.pipe", "mirrorStdoutToChat", "chat_log", "expected worker-outbox missing", "worker_runtime_context", "readWorkerOutbox", "handleWorkerOutbox", "worker_outbox_handoff", "supervisor_pid", "child_pid", "installShutdownHandlers", "shutdown ${signal}; killing child process tree"] ) {
    assert(supervisor.includes(required), `worker_supervisor.js: missing non-LLM heartbeat behavior ${required}`)
  }
  assert(!supervisor.includes("Use this exact claim_id for cf_runtime_heartbeat_task"), "worker_supervisor.js: spawned LLM workers must not be told to heartbeat")
  const supervisorPython = readText("codefactory-platform/backend/worker_supervisor_python.py")
  assert(!supervisorPython.includes("Use this exact claim_id for cf_runtime_heartbeat_task"), "worker_supervisor_python.py: spawned LLM workers must not be told to heartbeat")
  assert(!supervisor.includes("opencode run --agent {role}"), "worker_supervisor.js: must not launch subagent roles as primary CLI agents")
  assert(!scheduler.includes("opencode run --agent {role}"), "scheduler_daemon.js: must not launch subagent roles as primary CLI agents")
  assert(supervisorPython.includes("run --agent build"), "worker_supervisor_python.py: must launch through primary build wrapper for subagent role files")
  assert(supervisorPython.includes("Act as CodeFactory role {args.role}"), "worker_supervisor_python.py: build wrapper prompt must carry assigned role")
  assert(supervisorPython.includes("from model_routing import model_for_role"), "worker_supervisor_python.py: must use canonical model routing for worker models")
  assert(readText("codefactory-platform/backend/model_routing.json").includes('"planner": "openai/gpt-5.5"'), "model_routing.json: planner first attempts must use GPT-5.5")
  assert(readText("codefactory-platform/backend/model_routing.json").includes('"implementation": "local-implementation/Qwen/Qwen3.6-27B-FP8"'), "model_routing.json: developer first attempts must use local implementation model")
  assert(readText("codefactory-platform/backend/model_routing.json").includes('"review": "local-llm/Qwen/Qwen3.6-27B-FP8"'), "model_routing.json: review/test/release/runtime first attempts must use local role model")
  assert(!supervisor.includes("run-scheduler-worker"), "worker_supervisor.js: launcher must not append run-scheduler-worker")
  assert(!supervisor.includes("-f {prompt_file}"), "worker_supervisor.js: launcher must provide a message; -f alone fails in this OpenCode CLI")
  assert(!scheduler.includes("-f {prompt_file}"), "scheduler_daemon.js: launcher must provide a message; -f alone fails in this OpenCode CLI")
  for (const required of ["started supervisor", "prompt_file=", "claimed task", "launcher=", "child spawn requested", "child spawn success", "spawn error:", "heartbeat started", "child exited", "terminal_result="]) {
    assert(supervisor.includes(required), `worker_supervisor.js: missing lifecycle logging ${required}`)
  }
  const bootstrap = readText("codefactory-platform/backend/runtime_bootstrap.py")
  for (const required of ["import psycopg", "CODEFACTORY_PG_URL", "schema.sql", "runtime-setup.json", "apply_schema"] ) {
    assert(bootstrap.includes(required), `runtime_bootstrap.py: missing bootstrap behavior ${required}`)
  }
  assert(!bootstrap.includes("subprocess"), "runtime_bootstrap.py: must not require local psql or shell subprocess bootstrap")
  const docs = readText("docs/scheduler-runtime.md")
  for (const required of ["node tools/preflight_kubernetes_singleton.js postgres", "postgresql://codefactory@192.168.4.102:30432/codefactory", "python codefactory-platform/backend/runtime_bootstrap.py", "python codefactory-platform/backend/scheduler_python.py", "CODEFACTORY_OPENCODE_WORKER_COMMAND", "receiver worker must claim", "worker_supervisor_python.py", "heartbeats task, attempt, worker, and edit-lock leases on a timer", "PostgreSQL", "File artifacts are not authoritative"]) {
    assert(docs.includes(required), `docs/scheduler-runtime.md: missing operator note ${required}`)
  }
  for (const required of ["--agent build", "selected folder with the CodeFactory OpenCode catalog", "CodeFactory role", "local-llm/Qwen/Qwen3.6-27B-FP8"]) {
    assert(docs.includes(required), `docs/scheduler-runtime.md: missing build-runner delegation note ${required}`)
  }
  const k8s = readText("codefactory-platform/kubernetes/postgres-dev.yaml")
  for (const required of ["namespace: codefactory-dev", "name: codefactory-postgres", "replicas: 1", "postgres:16-alpine", "POSTGRES_HOST_AUTH_METHOD", "nodePort: 30432", "PersistentVolumeClaim", "persistentVolumeClaim", "claimName: codefactory-postgres-data", "ReadWriteOnce", "storage: 5Gi", "ephemeral-storage"]) {
    assert(k8s.includes(required), `postgres-dev.yaml: missing Kubernetes Postgres behavior ${required}`)
  }
  assert(!k8s.includes("emptyDir"), "postgres-dev.yaml: Postgres runtime database data must not use emptyDir")
  const redisK8s = readText("codefactory-platform/kubernetes/redis-dev.yaml")
  for (const required of ["namespace: codefactory-dev", "name: codefactory-redis", "replicas: 1", "redis:7-alpine", "nodePort: 30379", "emptyDir", "ephemeral-storage"]) {
    assert(redisK8s.includes(required), `redis-dev.yaml: missing Kubernetes Redis singleton behavior ${required}`)
  }
  const compose = readText("codefactory-platform/docker-compose.postgres.yml")
  for (const required of ["postgres:16-alpine", "container_name: codefactory-postgres", "55432", "POSTGRES_HOST_AUTH_METHOD: trust", "pg_isready"]) {
    assert(compose.includes(required), `docker-compose.postgres.yml: missing local Postgres behavior ${required}`)
  }
  for (const file of ["global/.config/opencode/scheduler/scheduler_python.py", "global/.config/opencode/scheduler/worker_supervisor_python.py", "global/.config/opencode/scheduler/runtime_watchdog_python.py", "global/.config/opencode/scheduler/scheduler_daemon.js", "global/.config/opencode/scheduler/handoff_router.js", "global/.config/opencode/scheduler/worker_supervisor.js", "global/.config/opencode/scheduler/docker-compose.postgres.yml", "global/.config/opencode/config/runtime-config.json"]) {
    assert(exists(file), `${file}: missing global scheduler runtime asset`)
  }
  const globalScheduler = readText("global/.config/opencode/scheduler/scheduler_python.py")
  assert(globalScheduler.includes("CODEFACTORY_SELECTED_FOLDER"), "global scheduler must support selected-folder runtime")
  const globalRouter = readText("global/.config/opencode/scheduler/handoff_router.js")
  assert(!globalRouter.includes("router_spawned"), "global router must not spawn workers directly")
  const globalRuntime = readJson("global/.config/opencode/config/runtime-config.json")
  assert(globalRuntime.postgres?.host === "192.168.4.102", "global runtime-config.json must include Kubernetes Postgres host")
  assert(globalRuntime.postgres?.port === 30432, "global runtime-config.json must include Kubernetes Postgres NodePort")
  assert(globalRuntime.postgres?.default_url === "postgresql://codefactory@192.168.4.102:30432/codefactory", "global runtime-config.json must include Kubernetes default Postgres URL")
  assert(globalRuntime.scheduler?.worker_supervisor_script === "scheduler/worker_supervisor_python.py", "global runtime-config.json must include Python worker supervisor script")
  const schedulerRuntimeDoc = readText("docs/scheduler-runtime.md")
  for (const required of ["Each research-and-repair loop", "scoped cleanup only", "must not imply or perform broad selected-folder deletion", "clear local runtime mirror state", "PostgreSQL remains the source of truth"]) {
    assert(schedulerRuntimeDoc.includes(required), `docs/scheduler-runtime.md: missing per-loop cleanup rule ${required}`)
  }
  assert(globalRuntime.scheduler?.continuous_start_command === "node ~/.config/opencode/scheduler/handoff_router.js", "global runtime-config.json must include continuous router start command")
}

function validateBuildFailureHandling() {
  for (const base of [".opencode/agents", "project/.opencode/agents", "global/.config/opencode/agents"]) {
    for (const role of ["developer", "build-error-resolver", "java-build-resolver"]) {
      const file = `${base}/${role}.md`
      if (!exists(file)) continue
      const text = readText(file)
      for (const required of ["## Build Failure Handling", "project-relative workdir/module_path", "do not invoke a module wrapper from the repository root", "A non-zero build exit is terminal", "BUILD FAILED", "FAILURE: Build failed", "Do not wait, poll, or continue", "classify the branch as `validation_failed`", "Record command, project-relative workdir/module_path, exit code", "correct the workdir/module_path first and rerun once", "spawn or hand off to `build-error-resolver` or `java-build-resolver` with `spawn_required: true` instead of waiting"]) {
        assert(text.includes(required), `${file}: missing build failure handling rule ${required}`)
      }
    }
  }

  const gradleTool = readText(".opencode/tools/cf_gradle.ts")
  for (const required of ["moduleDir", "runBackgroundProcess([await gradleWrapperCommand(cwd), ...args]", "{ cwd, timeoutMs: 120000, trimOutput: 12000 }"]) {
    assert(gradleTool.includes(required), `.opencode/tools/cf_gradle.ts: missing module cwd Gradle execution ${required}`)
  }
  const processTool = readText(".opencode/tools/lib/cf_process.ts")
  for (const required of ["cwd?: string", "Bun.spawn(args, { stdout: \"pipe\", stderr: \"pipe\", cwd: options.cwd })", "gradleWrapperCommand(cwd = \".\")", "Bun.file(`${cwd}/gradlew.bat`)", "runBackgroundProcess", "log_tail"]) {
    assert(processTool.includes(required), `.opencode/tools/lib/cf_process.ts: missing cwd-aware process/Gradle helper ${required}`)
  }
  const smoke = readText("tools/smoke_scheduler_runtime.js")
  for (const required of ["/tasks/enqueue", "/tasks/claim", "/tasks/complete", "started !== false", "ready -> running -> done"]) {
    assert(smoke.includes(required), `tools/smoke_scheduler_runtime.js: missing Postgres scheduler smoke ${required}`)
  }
  for (const forbidden of ["scheduler/tasks.json", "writeFile", "readFile", "store.tasks"]) {
    assert(!smoke.includes(forbidden), `tools/smoke_scheduler_runtime.js: forbidden file-backed smoke behavior ${forbidden}`)
  }
}

function validateRouteEqualityFixtures() {
  const chain = readJson("project/.opencode/config/chain-of-command.json")
  const taskSchema = readJson("project/.opencode/schemas/task-packet.schema.json")
  const rollupSchema = readJson("project/.opencode/schemas/shard-rollup.schema.json")
  const validTask = readJson("project/.opencode/fixtures/valid-task-packet.json")
  validateJsonSchema(validTask, taskSchema, "valid-task-packet.json")
  assertTaskPacketRouteEquality(validTask, "valid-task-packet.json")
  assertRouteLegality(validTask.agent, validTask.next_role, validTask.workflow_stage, validTask.next_workflow_stage, chain, "valid-task-packet.json")

  const invalidTask = readJson("project/.opencode/fixtures/invalid-task-packet-route-mismatch.json")
  validateJsonSchema(invalidTask, taskSchema, "invalid-task-packet-route-mismatch.json")
  assertThrows(() => assertTaskPacketRouteEquality(invalidTask, "invalid-task-packet-route-mismatch.json"), "invalid task packet route mismatch")
  const invalidTaskRoute = readJson("project/.opencode/fixtures/invalid-task-packet-illegal-route.json")
  validateJsonSchema(invalidTaskRoute, taskSchema, "invalid-task-packet-illegal-route.json")
  assertTaskPacketRouteEquality(invalidTaskRoute, "invalid-task-packet-illegal-route.json")
  assertThrows(() => assertRouteLegality(invalidTaskRoute.agent, invalidTaskRoute.next_role, invalidTaskRoute.workflow_stage, invalidTaskRoute.next_workflow_stage, chain, "invalid-task-packet-illegal-route.json"), "invalid task packet illegal route")
  const invalidTaskRouteTuple = readJson("project/.opencode/fixtures/invalid-task-packet-illegal-route-tuple.json")
  validateJsonSchema(invalidTaskRouteTuple, taskSchema, "invalid-task-packet-illegal-route-tuple.json")
  assertTaskPacketRouteEquality(invalidTaskRouteTuple, "invalid-task-packet-illegal-route-tuple.json")
  assertThrows(() => assertRouteLegality(invalidTaskRouteTuple.agent, invalidTaskRouteTuple.next_role, invalidTaskRouteTuple.workflow_stage, invalidTaskRouteTuple.next_workflow_stage, chain, "invalid-task-packet-illegal-route-tuple.json"), "invalid task packet illegal route tuple")

  const validRollup = readJson("project/.opencode/fixtures/valid-shard-rollup.json")
  validateJsonSchema(validRollup, rollupSchema, "valid-shard-rollup.json")
  assertShardRollupRouteEquality(validRollup, "valid-shard-rollup.json")
  assertRouteLegality(validRollup.agent, validRollup.next_role, validRollup.workflow_stage, validRollup.next_workflow_stage, chain, "valid-shard-rollup.json")

  const invalidRollup = readJson("project/.opencode/fixtures/invalid-shard-rollup-route-mismatch.json")
  validateJsonSchema(invalidRollup, rollupSchema, "invalid-shard-rollup-route-mismatch.json")
  assertThrows(() => assertShardRollupRouteEquality(invalidRollup, "invalid-shard-rollup-route-mismatch.json"), "invalid shard rollup route mismatch")
  const invalidRollupRoute = readJson("project/.opencode/fixtures/invalid-shard-rollup-illegal-route.json")
  validateJsonSchema(invalidRollupRoute, rollupSchema, "invalid-shard-rollup-illegal-route.json")
  assertShardRollupRouteEquality(invalidRollupRoute, "invalid-shard-rollup-illegal-route.json")
  assertThrows(() => assertRouteLegality(invalidRollupRoute.agent, invalidRollupRoute.next_role, invalidRollupRoute.workflow_stage, invalidRollupRoute.next_workflow_stage, chain, "invalid-shard-rollup-illegal-route.json"), "invalid shard rollup illegal route")
}

function validateHostGlobalReplication() {
  if (!validateHostGlobal) return
  if (!hostGlobalRoot || !fs.existsSync(hostGlobalRoot)) return
  const manifest = readJson("tools/harness_mirrors.json")
  for (const entry of manifest) {
    const sourceText = normalizeText(readText(entry.source))
    for (const mirror of entry.mirrors || []) {
      if (!mirror.startsWith("global/.config/opencode/")) continue
      const relativePath = mirror.slice("global/.config/opencode/".length)
      const hostPath = path.join(hostGlobalRoot, relativePath)
      assert(exists(mirror), `${mirror}: in-repo global replica missing`)
      assert(fs.existsSync(hostPath), `${hostPath}: host global replica missing`)
      assert(normalizeText(readText(mirror)) === sourceText, `${mirror}: in-repo global replica differs from ${entry.source}`)
      assert(normalizeText(fs.readFileSync(hostPath, "utf8")) === sourceText, `${relativePath}: host global replica differs from ${entry.source}`)
    }
  }
}

function assertTaskPacketRouteEquality(packet, label) {
  assert(packet.agent === packet.handoff_contract?.from_agent, `${label}: agent must equal handoff_contract.from_agent`)
  assert(packet.next_role === packet.handoff_contract?.to_agent, `${label}: next_role must equal handoff_contract.to_agent`)
  assert(packet.workflow_stage === packet.handoff_contract?.workflow_stage, `${label}: workflow_stage must equal handoff_contract.workflow_stage`)
  assert(packet.next_workflow_stage === packet.handoff_contract?.next_workflow_stage, `${label}: next_workflow_stage must equal handoff_contract.next_workflow_stage`)
  assert(typeof packet.handoff_contract?.spawn_required === "boolean", `${label}: handoff_contract.spawn_required must be explicit boolean`)
  assert(Array.isArray(packet.handoff_contract?.validation_evidence), `${label}: handoff_contract.validation_evidence must be an array`)
  assert(packet.handoff_contract?.retry_metadata?.immediate_parent_owner, `${label}: handoff_contract.retry_metadata.immediate_parent_owner is required`)
}

function assertShardRollupRouteEquality(rollup, label) {
  assert(rollup.agent === rollup.handoff_payload?.from_agent, `${label}: agent must equal handoff_payload.from_agent`)
  assert(rollup.workflow_stage === rollup.handoff_payload?.workflow_stage, `${label}: workflow_stage must equal handoff_payload.workflow_stage`)
  assert(rollup.next_role === rollup.handoff_payload?.to_agent, `${label}: next_role must equal handoff_payload.to_agent`)
  assert(rollup.next_workflow_stage === rollup.handoff_payload?.next_workflow_stage, `${label}: next_workflow_stage must equal handoff_payload.next_workflow_stage`)
  assert(rollup.shard_count >= 1, `${label}: shard_count must be at least 1`)
  assert(Array.isArray(rollup.receipt_paths) && rollup.receipt_paths.length >= 1, `${label}: receipt_paths must be present`)
  assert(rollup.all_shards_terminal === true, `${label}: all_shards_terminal must be true`)
  assert(rollup.parent_handoff_allowed === true, `${label}: parent_handoff_allowed must be true`)
  assert(typeof rollup.handoff_payload?.spawn_required === "boolean", `${label}: handoff_payload.spawn_required must be explicit boolean`)
  assert(Array.isArray(rollup.handoff_payload?.validation_evidence), `${label}: handoff_payload.validation_evidence must be an array`)
  assert(rollup.handoff_payload?.retry_metadata?.immediate_parent_owner, `${label}: handoff_payload.retry_metadata.immediate_parent_owner is required`)
}

function assertRouteLegality(fromAgent, toAgent, workflowStage, nextWorkflowStage, chain, label) {
  assert(chain.allowed_handoffs?.[fromAgent]?.includes(toAgent), `${label}: ${fromAgent} may not hand off to ${toAgent}`)
  assert(chain.stage_transitions?.[workflowStage]?.includes(nextWorkflowStage), `${label}: ${workflowStage} may not transition to ${nextWorkflowStage}`)
  assert(chain.route_contracts?.some((route) => route.from_role === fromAgent && route.to_role === toAgent && route.from_workflow_stage === workflowStage && route.to_workflow_stage === nextWorkflowStage), `${label}: ${fromAgent} ${workflowStage} may not hand off to ${toAgent} ${nextWorkflowStage}`)
}

function pathsOverlap(left, right) {
  const a = left.replace(/[\\/]+$/, "")
  const b = right.replace(/[\\/]+$/, "")
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

function assertNoEditScopeOverlap(items, getScope, label) {
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      for (const left of getScope(items[i])) {
        for (const right of getScope(items[j])) {
          assert(!pathsOverlap(left, right), `${label}: edit scope overlaps between ${items[i].unit_id || items[i].node_id || i} and ${items[j].unit_id || items[j].node_id || j}`)
        }
      }
    }
  }
}

function assertDagHasNoCycle(dag, label) {
  const nodes = new Map(dag.nodes.map((node) => [node.node_id, node]))
  const visiting = new Set()
  const visited = new Set()
  function visit(nodeId) {
    assert(nodes.has(nodeId), `${label}: missing dependency node ${nodeId}`)
    assert(!visiting.has(nodeId), `${label}: dependency cycle includes ${nodeId}`)
    if (visited.has(nodeId)) return
    visiting.add(nodeId)
    for (const dep of nodes.get(nodeId).depends_on || []) visit(dep)
    visiting.delete(nodeId)
    visited.add(nodeId)
  }
  for (const node of dag.nodes) visit(node.node_id)
}

function assertDagReferencesSlices(dag, sliceMap, label) {
  const nodeIds = new Set(dag.nodes.map((node) => node.node_id))
  const sliceIds = new Set(sliceMap.slices.map((slice) => slice.slice_id))
  for (const node of dag.nodes) {
    assert(sliceIds.has(node.slice_id), `${label}: node ${node.node_id} references missing slice ${node.slice_id}`)
    for (const dep of node.depends_on || []) assert(nodeIds.has(dep), `${label}: node ${node.node_id} depends on missing node ${dep}`)
    for (const blocked of node.blocks || []) assert(nodeIds.has(blocked), `${label}: node ${node.node_id} blocks missing node ${blocked}`)
  }
  for (const edge of dag.edges || []) {
    assert(nodeIds.has(edge.from), `${label}: edge.from missing ${edge.from}`)
    assert(nodeIds.has(edge.to), `${label}: edge.to missing ${edge.to}`)
  }
}

function assertActiveCohortReadyParallel(dag, label) {
  const nodes = new Map(dag.nodes.map((node) => [node.node_id, node]))
  const active = dag.active_cohort.map((nodeId) => {
    assert(nodes.has(nodeId), `${label}: active cohort node missing ${nodeId}`)
    const node = nodes.get(nodeId)
    assert(node.status === "ready_parallel", `${label}: active cohort node ${nodeId} must be ready_parallel`)
    assert(node.shared_runtime_state === false, `${label}: active cohort node ${nodeId} must not share runtime state`)
    return node
  })
  assertNoEditScopeOverlap(active, (node) => node.edit_scope || [], label)
}

function assertContextPacketLinksWorkUnit(packet, workUnits, label) {
  const unit = workUnits.work_units.find((item) => item.unit_id === packet.packet_id.replace(/^packet-/, ""))
  assert(unit, `${label}: context packet must link to a work unit by packet_id`)
  assert(packet.slice_id === workUnits.slice_id, `${label}: context packet slice_id must match work units slice_id`)
  assert(packet.objective === unit.objective, `${label}: context packet objective must match linked work unit`)
}

function assertVerificationRoles(plan, label) {
  const validRoles = new Set(["code-reviewer", "tester", "ui-tester", "integration-agent", "database-reviewer", "security-reviewer", "release-agent"])
  for (const role of [...(plan.required_verifiers || []), ...(plan.conditional_verifiers || [])]) {
    assert(validRoles.has(role), `${label}: invalid verifier role ${role}`)
  }
  for (const units of [plan.review_units, plan.test_units, plan.ui_units, plan.integration_units, plan.database_units, plan.security_units, plan.release_units]) {
    for (const unit of units || []) assert(validRoles.has(unit.role), `${label}: invalid verifier unit role ${unit.role}`)
  }
}

function validateVerticalSliceDagFixtures() {
  const capabilitySchema = readJson("project/.opencode/schemas/capability-map.schema.json")
  const sliceMapSchema = readJson("project/.opencode/schemas/vertical-slice-map.schema.json")
  const dagSchema = readJson("project/.opencode/schemas/dependency-dag.schema.json")
  const cohortSchema = readJson("project/.opencode/schemas/active-cohort-plan.schema.json")
  const workUnitsSchema = readJson("project/.opencode/schemas/developer-work-units.schema.json")
  const contextSchema = readJson("project/.opencode/schemas/context-packet.schema.json")
  const verificationSchema = readJson("project/.opencode/schemas/verification-plan.schema.json")
  const mergedDefectSchema = readJson("project/.opencode/schemas/merged-defect-packet.schema.json")
  const swarmRollupSchema = readJson("project/.opencode/schemas/swarm-rollup.schema.json")
  const technicalBoundarySchema = readJson("project/.opencode/schemas/technical-boundary-map.schema.json")
  const minimalWorkUnitSchema = readJson("project/.opencode/schemas/minimal-work-unit.schema.json")

  const capabilityMap = readJson("project/.opencode/fixtures/valid-capability-map.json")
  const sliceMap = readJson("project/.opencode/fixtures/valid-vertical-slice-map.json")
  const dag = readJson("project/.opencode/fixtures/valid-dependency-dag.json")
  const cohort = readJson("project/.opencode/fixtures/valid-active-cohort-plan.json")
  const workUnits = readJson("project/.opencode/fixtures/valid-developer-work-units.json")
  const contextPacket = readJson("project/.opencode/fixtures/valid-context-packet.json")
  const verification = readJson("project/.opencode/fixtures/valid-verification-plan.json")
  const mergedDefect = readJson("project/.opencode/fixtures/valid-merged-defect-packet.json")
  const swarmRollup = readJson("project/.opencode/fixtures/valid-swarm-rollup.json")
  const technicalBoundary = readJson("project/.opencode/fixtures/valid-technical-boundary-map.json")
  const minimalWorkUnit = readJson("project/.opencode/fixtures/valid-minimal-work-unit.json")

  validateJsonSchema(capabilityMap, capabilitySchema, "valid-capability-map.json")
  validateJsonSchema(sliceMap, sliceMapSchema, "valid-vertical-slice-map.json")
  validateJsonSchema(dag, dagSchema, "valid-dependency-dag.json")
  validateJsonSchema(cohort, cohortSchema, "valid-active-cohort-plan.json")
  validateJsonSchema(workUnits, workUnitsSchema, "valid-developer-work-units.json")
  validateJsonSchema(contextPacket, contextSchema, "valid-context-packet.json")
  validateJsonSchema(verification, verificationSchema, "valid-verification-plan.json")
  validateJsonSchema(mergedDefect, mergedDefectSchema, "valid-merged-defect-packet.json")
  validateJsonSchema(swarmRollup, swarmRollupSchema, "valid-swarm-rollup.json")
  validateJsonSchema(technicalBoundary, technicalBoundarySchema, "valid-technical-boundary-map.json")
  validateJsonSchema(minimalWorkUnit, minimalWorkUnitSchema, "valid-minimal-work-unit.json")
  const capabilityIds = new Set(capabilityMap.capabilities.map((capability) => capability.capability_id))
  for (const slice of sliceMap.slices) assert(capabilityIds.has(slice.capability_id), `valid-vertical-slice-map.json: slice ${slice.slice_id} references missing capability ${slice.capability_id}`)
  assertDagHasNoCycle(dag, "valid-dependency-dag.json")
  assertDagReferencesSlices(dag, sliceMap, "valid-dependency-dag.json")
  assertActiveCohortReadyParallel(dag, "valid-dependency-dag.json")
  assert(cohort.active_slice_ids.every((sliceId) => dag.active_cohort.some((nodeId) => dag.nodes.find((node) => node.node_id === nodeId)?.slice_id === sliceId)), "valid-active-cohort-plan.json: active slices must map to active DAG cohort")
  assertNoEditScopeOverlap(workUnits.work_units, (unit) => unit.edit_scope || [], "valid-developer-work-units.json")
  assertContextPacketLinksWorkUnit(contextPacket, workUnits, "valid-context-packet.json")
  assertVerificationRoles(verification, "valid-verification-plan.json")

  const cycleDag = readJson("project/.opencode/fixtures/invalid-dependency-dag-cycle.json")
  validateJsonSchema(cycleDag, dagSchema, "invalid-dependency-dag-cycle.json")
  assertThrows(() => assertDagHasNoCycle(cycleDag, "invalid-dependency-dag-cycle.json"), "invalid dependency DAG cycle")

  const missingSliceDag = readJson("project/.opencode/fixtures/invalid-dag-node-missing-slice.json")
  validateJsonSchema(missingSliceDag, dagSchema, "invalid-dag-node-missing-slice.json")
  assertThrows(() => assertDagReferencesSlices(missingSliceDag, sliceMap, "invalid-dag-node-missing-slice.json"), "invalid DAG missing slice")

  const overlappingCohort = readJson("project/.opencode/fixtures/invalid-active-cohort-overlap.json")
  validateJsonSchema(overlappingCohort, cohortSchema, "invalid-active-cohort-overlap.json")
  assert(overlappingCohort.edit_scope_conflicts.length > 0, "invalid-active-cohort-overlap.json: must declare edit scope conflicts")

  const overlappingWorkUnits = readJson("project/.opencode/fixtures/invalid-work-units-overlapping-edit-scope.json")
  validateJsonSchema(overlappingWorkUnits, workUnitsSchema, "invalid-work-units-overlapping-edit-scope.json")
  assertThrows(() => assertNoEditScopeOverlap(overlappingWorkUnits.work_units, (unit) => unit.edit_scope || [], "invalid-work-units-overlapping-edit-scope.json"), "invalid work units overlapping edit scope")

  const invalidVerification = readJson("project/.opencode/fixtures/invalid-verification-plan-unknown-role.json")
  validateJsonSchema(invalidVerification, verificationSchema, "invalid-verification-plan-unknown-role.json")
  assertThrows(() => assertVerificationRoles(invalidVerification, "invalid-verification-plan-unknown-role.json"), "invalid verification unknown role")
}

function assertThrows(fn, label) {
  try {
    fn()
  } catch (_error) {
    return
  }
  throw new Error(`${label}: expected validation failure`)
}

function validateEdgeCaseMatrix(relativePath) {
  const matrix = validateJsonFile(relativePath, ["matrix_id", "updated_at", "cases"])
  assert(Array.isArray(matrix.cases), `${relativePath}: cases must be an array`)
  for (const category of ["secret", "boundary", "domain_data"]) {
    assert(matrix.cases.some((item) => item.category === category), `${relativePath}: missing ${category} case`)
  }
}

function validateAgentMetadataCompleteness() {
  const agentsDir = path.join(root, "project/.opencode/agents")
  const agents = fs.readdirSync(agentsDir).filter((name) => name.endsWith(".md"))
  for (const agent of agents) {
    const relativePath = `project/.opencode/agents/${agent}`
    const text = readText(relativePath).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
    assert(text.startsWith("---\n"), `${relativePath}: missing frontmatter start`)
    const end = text.indexOf("\n---", 4)
    assert(end > 0, `${relativePath}: missing frontmatter end`)
    const frontmatter = text.slice(4, end)
    for (const field of ["description:", "mode:", "permission:"]) {
      assert(frontmatter.includes(field), `${relativePath}: missing ${field} frontmatter`)
    }
  }
}

function validateOperationalAndBoundaryRules() {
  const autonomy = readText("project/.opencode/rules/factory-autonomy.md")
  for (const required of [
    "Missing task context",
    "deny by default",
    "No Hardcoded Domain Decisions",
    "PostgreSQL reference/configuration tables",
    "If required configuration is missing, stop and record a blocker",
  ]) {
    assert(autonomy.includes(required), `factory-autonomy.md: missing runtime boundary rule ${required}`)
  }

  const roles = readText("project/.opencode/rules/role-owned-folders-and-sessions.md")
  for (const required of ["sync_pending", "sync_failed", "Task claims and edit locks must be atomic in PostgreSQL", "Failures must be classified before retry or handoff", "Stuck Subagent Restart Contract", "stuck_subagent", "missing_handoff", "immediate parent agent owns the restart decision", "restart or reinitiate the failed child branch itself", "must not hand the failure upward", "while retry budget remains", "Replacement children must receive project-relative paths"]) {
    assert(roles.includes(required), `role-owned-folders-and-sessions.md: missing dashboard/lock/failure contract ${required}`)
  }
  for (const required of ["Subagents run inside the same selected project workspace", "Parent agents must pass only project-relative paths to subagents", "`selected_folder: \".\"`", "Absolute paths are not valid subagent context", "Every handoff must use project-relative paths only", "Do not put Windows drive paths"]) {
    assert(roles.includes(required), `role-owned-folders-and-sessions.md: missing relative-path subsession rule ${required}`)
  }
  assert(roles.includes("Visioner Mission Loop Rule") || roles.includes("Visioner One-Shot Rule"), "role-owned-folders-and-sessions.md: must define Visioner mission loop rule")
  assert(!roles.includes("Visioner Long-Running Rule"), "role-owned-folders-and-sessions.md: must not describe Visioner as long-running")
  assert(roles.includes("Shards are receipts-only and must not create downstream handoffs"), "role-owned-folders-and-sessions.md: must define shard receipts-only contract")
  assert(roles.includes("must not manually edit `.agent-runtime/current/dashboard/task-matrix.json`"), "role-owned-folders-and-sessions.md: must forbid manual dashboard edits")
  assert(roles.includes("cf_run_matrix_upsert_task"), "role-owned-folders-and-sessions.md: must route dashboard updates through tools")
}

function validateSandboxAutonomyNoSecretHardStop() {
  for (const file of ["project/AGENTS.md", "global/.config/opencode/AGENTS.md", "project/.opencode/rules/factory-autonomy.md", "project/.opencode/rules/edge-case-ready-harness.md", ".opencode/rules/chain-of-command.md", "project/.opencode/rules/chain-of-command.md", "global/.config/opencode/rules/chain-of-command.md"]) {
    const text = readText(file)
    assert(!text.includes("Secret or `.env` access is required"), `${file}: must not hard-stop on sandbox env reads`)
    assert(!text.includes("secret access denial for `.env`"), `${file}: must not deny sandbox env reads categorically`)
    assert(!text.includes("disabled tools, secret access"), `${file}: must distinguish secret exposure from sandbox env reads`)
  }
}

function validateAgent(relativePath) {
  const text = readText(relativePath).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  if (relativePath.endsWith("/visioner.md")) {
    assert(text.includes('permission:\n  read:\n    "*": deny'), `${relativePath}: visioner must default-deny reads`)
    assert(text.includes("task: deny"), `${relativePath}: visioner must deny OpenCode task transport`)
  } else {
    assert(text.includes("permission:\n  read: allow"), `${relativePath}: agent permission frontmatter must be an object`)
    assert(!/"ask"|"deny"/.test(text), `${relativePath}: contains ask/deny permission strings`)
  }
  assert(text.includes("## Startup Contract"), `${relativePath}: missing Startup Contract section`)
  assert(text.includes("required inputs"), `${relativePath}: startup contract must name required inputs`)
  assert(text.includes("expected outputs"), `${relativePath}: startup contract must name expected outputs`)
  assert(text.includes("downstream next_role"), `${relativePath}: startup contract must force known downstream next_role`)
  assert(text.includes("stop condition"), `${relativePath}: startup contract must name stop condition`)
  assert(text.includes("A handoff file is not delegation"), `${relativePath}: startup contract must forbid artifact-only handoff`)
  assert(text.includes("cf_run_matrix_record_handoff_and_start") || text.includes("cf_runtime_enqueue_task"), `${relativePath}: startup contract must require scheduler/direct handoff tool`)
  if (!relativePath.endsWith("/visioner.md")) {
    assert(text.includes("cf_run_matrix_create_shard_and_start") || text.includes("enqueue/create the shard as soon as the independent branch is identified"), `${relativePath}: startup contract must require immediate shard enqueue/create behavior`)
  }
  assert(text.includes("spawn_required: true|false"), `${relativePath}: startup contract must require explicit spawn_required handoff flag`)
  assert(text.includes("Never start agents outside your direct command") || text.includes("Do not call the OpenCode task tool as the handoff transport"), `${relativePath}: startup contract must forbid out-of-chain starts`)
  assert(text.includes("Parent agents own retries"), `${relativePath}: startup contract must enforce parent-owned retries`)
  assert(text.includes("classify the failure"), `${relativePath}: startup contract must classify child failure before retry`)
  assert(text.includes("spawn the replacement child itself"), `${relativePath}: startup contract must require parent to spawn replacement child`)
  assert(text.includes("Do not hand the failed child branch upward while retry budget remains"), `${relativePath}: startup contract must forbid upward handoff before retry exhaustion`)
  assert(text.includes("retry_count and max_retries"), `${relativePath}: startup contract must require bounded retry metadata`)
  assert(text.includes("continue from those artifacts instead of starting from scratch"), `${relativePath}: restarted child must continue from previous artifacts`)
}

function validateParentOwnedRetryRules() {
  for (const rulePath of [".opencode/rules/chain-of-command.md", "project/.opencode/rules/chain-of-command.md", "global/.config/opencode/rules/chain-of-command.md"]) {
    const text = readText(rulePath)
    for (const required of ["Retries are parent-owned", "record the failure classification", "start the replacement child itself", "must not hand the failed child branch upward", "while retries remain", "Escalation upward is allowed only after bounded retries are exhausted", "Replacement subagents must factor previous work"]) {
      assert(text.includes(required), `${rulePath}: missing parent-owned retry rule ${required}`)
    }
  }
}

function validateSelectedFolderPathRules() {
  for (const rulePath of ["project/.opencode/rules/autonomous-selected-folder.md", "global/.config/opencode/rules/autonomous-selected-folder.md", ".opencode/rules/autonomous-selected-folder.md"]) {
    const text = readText(rulePath)
    for (const required of ["active OpenCode process must run from inside the selected project workspace", "agents and subagents must treat the current working directory as the project root", "`selected_folder: \".\"`", "project-relative only", "must not pass absolute filesystem paths to `cf_run_matrix_*`", "Absolute paths returned by filesystem/search tools are display-only context", "convert it to a project-relative path"]) {
      assert(text.includes(required), `${rulePath}: missing selected-folder relative-path rule ${required}`)
    }
  }
  for (const rulePath of ["project/.opencode/rules/chain-of-command.md", "global/.config/opencode/rules/chain-of-command.md", ".opencode/rules/chain-of-command.md"]) {
    const text = readText(rulePath)
    for (const required of ["Every agent and subagent runs inside the selected project workspace", "prompts to spawned agents must use project-relative paths only", "Use `selected_folder: \".\"`", "Absolute paths from tool output are display-only", "Handoff fields must use project-relative paths only", "Do not pass absolute project paths"]) {
      assert(text.includes(required), `${rulePath}: missing chain relative-path handoff rule ${required}`)
    }
  }
}

function validateNoUserClarificationPrompts() {
  const forbidden = [
    "Question for user",
    "Please clarify",
    "I need your clarification",
    "request clarification from the user",
    "ask me only",
    "ask only for blocking decisions",
    "blocking user clarification",
    "human clarification",
  ]
  const requiredRule = "This artifact replaces user-facing clarification questions"
  for (const base of [".opencode/agents", "project/.opencode/agents", "global/.config/opencode/agents"]) {
    const dir = path.join(root, base)
    if (!fs.existsSync(dir)) continue
    for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".md"))) {
      const relativePath = `${base}/${file}`
      const text = readText(relativePath)
      for (const phrase of forbidden) {
        assert(!text.includes(phrase), `${relativePath}: must not contain user-facing clarification prompt phrase: ${phrase}`)
      }
      if (!text.includes("disable: true")) {
        assert(text.includes("assumption") || text.includes("blocker") || text.includes("handoff"), `${relativePath}: active agents must route ambiguity through assumptions, blockers, or handoffs`)
      }
    }
  }
  for (const rulePath of [".opencode/rules/chain-of-command.md", "project/.opencode/rules/chain-of-command.md", "global/.config/opencode/rules/chain-of-command.md"]) {
    const text = readText(rulePath)
    assert(text.includes(requiredRule), `${rulePath}: missing global no-user-clarification assumption artifact rule`)
  }
}

function validateSameRoleShardingPrompts() {
  const shardAllowed = ["primary-planner","principal-product-owner","principal-planner","principal-engineer","product-owner","staff-engineer","developer","code-reviewer","tester","ui-tester","test-lead","security-reviewer","database-reviewer","integration-agent","runtime-maintainer","release-agent"]
  const shardDenied = ["visioner", "pir-initiator", "interactive-agent"]
  for (const base of [".opencode/agents", "project/.opencode/agents", "global/.config/opencode/agents"]) {
    for (const role of shardAllowed) {
      const file = `${base}/${role}.md`
      if (!exists(file)) continue
      const text = readText(file)
      assert(text.includes("## Same-Role Sharding") || text.includes("## DAG/Work-Unit Branching"), `${file}: missing DAG/work-unit branching section`)
      assert(text.includes("DAG/work-unit branches") || text.includes("split into DAG/work-unit branches"), `${file}: branch-capable agent must prefer DAG/work-unit branches`)
      assert(text.includes("cf_run_matrix") && (text.includes("compatibility/deprecated fallback") || text.includes("Deprecated compatibility fallback")), `${file}: cf_run_matrix tools must be deprecated fallback only`)
      assert(text.includes("Any task that can be split into two or more safe, independent, non-overlapping branches must be split into DAG/work-unit branches"), `${file}: branch-capable agent must split independent branches into DAG/work-unit work`)
      assert(text.includes("Branching is not limited to PIIs, DAG nodes, implementation work, or large tasks"), `${file}: branch-capable agent must not limit branching to PIIs/DAGs/implementation`)
      assert(text.includes("Use parallel-first execution"), `${file}: shard-capable agent must use parallel-first execution`)
      assert(text.includes("actively identify independent requirement, discovery, exploration, analysis, planning, design, review, test, validation, contract, evidence, or implementation branches"), `${file}: shard-capable agent must identify independent branches at startup`)
      assert(text.includes("do not personally serialize independent work in one context"), `${file}: shard-capable agent must not serialize independent branches`)
      assert(text.includes("orchestrator/merge-owner"), `${file}: shard-capable agent must become orchestrator/merge-owner for independent branches`)
      assert(text.includes("Scope size is not the trigger; safe non-overlap and independence are the trigger"), `${file}: shard-capable agent must not wait for large scope`)
      assert(text.includes("Continue as the parent orchestrator while DAG/work-unit branches run"), `${file}: branch-capable parent must continue orchestration while DAG/work-unit branches run`)
      assert(text.includes("start the next non-overlapping related branch"), `${file}: branch-capable parent must start safe related follow-up branches`)
      assert(text.includes("files/directories to inspect"), `${file}: shard-capable agent must shard independent file/directory analysis`)
      assert(text.includes("review surfaces"), `${file}: shard-capable agent must shard independent review surfaces`)
      assert(text.includes("validation commands"), `${file}: shard-capable agent must shard independent validation branches`)
      assert(text.includes("exactly one valid downstream handoff"), `${file}: shard-capable parent must own one downstream handoff`)
    }
    for (const role of shardDenied) {
      const file = `${base}/${role}.md`
      if (!exists(file)) continue
      const text = readText(file)
      assert(text.includes("Do not create same-role shards"), `${file}: role must explicitly forbid sharding`)
      assert(text.includes("next DAG/work-unit-capable owner can create DAG nodes"), `${file}: shard-forbidden role must route DAG/work-unit branching downstream`)
    }
  }
}

function validateParallelFirstRules() {
  for (const rulePath of [".opencode/rules/chain-of-command.md", "project/.opencode/rules/chain-of-command.md", "global/.config/opencode/rules/chain-of-command.md"]) {
    const text = readText(rulePath)
    for (const required of ["Every branch-capable role must use a parallel-first operating mode", "At startup and after reading the task packet", "actively look for independent requirement, discovery, exploration, analysis, planning, design, review, test, validation, contract, evidence, or implementation branches", "without dependency conflict, edit-scope overlap, or shared mutable test/runtime state", "splits the work into DAG nodes, context packets, work units, active cohort branches, and swarm rollups", "This applies to exploration, analysis, and planning work", "parent remains active as orchestrator/merge-owner", "starts the next non-overlapping related branch", "Safe independent work must be split into DAG/work-unit branches", "Branching is not limited to PIIs, DAG nodes, implementation work, or large tasks", "files/directories to inspect", "review surfaces", "validation commands", "must not serialize independent analysis or execution branches", "Scope size is not the trigger; safe non-overlap and independence are the trigger", "Receipt-only same-role shards are deprecated fallback only"]) {
      assert(text.includes(required), `${rulePath}: missing parallel-first sharding rule ${required}`)
    }
  }
}

function validateNativeSubagentRules() {
  const combined = [
    ".opencode/rules/chain-of-command.md",
    "project/.opencode/rules/chain-of-command.md",
    "global/.config/opencode/rules/chain-of-command.md",
    ".opencode/rules/role-owned-folders-and-sessions.md",
    "project/.opencode/rules/role-owned-folders-and-sessions.md",
    "global/.config/opencode/rules/role-owned-folders-and-sessions.md",
    ".opencode/rules/background-daemon-operations.md",
    "project/opencode.jsonc",
    "global/.config/opencode/opencode.jsonc",
  ].filter(exists).map(readText).join("\n")
  for (const required of [
    "native_subagent_max_depth",
    "compact receipt",
    "level-2 subagents must not delegate",
    "Native subagents must not perform CodeFactory cross-role handoffs",
  ]) {
    assert(combined.includes(required), `native subagent rules/config: missing ${required}`)
  }
  assert(/native_subagent_max_depth[\s:="]+2/.test(combined), "native subagent rules/config: native_subagent_max_depth must be 2")
}

function validateToolAvailabilityPrompts() {
  for (const base of ["project/.opencode/agents", "global/.config/opencode/agents"]) {
    const dir = path.join(root, base)
    if (!fs.existsSync(dir)) continue
    for (const fileName of fs.readdirSync(dir).filter((name) => name.endsWith(".md"))) {
      const file = `${base}/${fileName}`
      const text = readText(file)
      assert(text.includes("## Tool Availability"), `${file}: missing tool availability section`)
      assert(text.includes("Do not call an unavailable `list` tool"), `${file}: must forbid unavailable list tool`)
      assert(text.includes("use `glob` for file discovery"), `${file}: must specify glob replacement for list`) 
      assert(text.includes("Do not repeat the same unavailable tool call"), `${file}: must stop invalid-tool loops`)
    }
  }
}

function runSchemaValidationTier() {
  validateSchemaMirrorManifestLight()
  validateMirroredChangedPaths()
  validateSchemaCatalog()
  validateVerticalSliceDagFixtures()
  validateRouteEqualityFixtures()
}

function runFastValidationTier() {
  validateSchemaMirrorManifestLight()
  validateMirroredChangedPaths()
  validateSchemaCatalog()
  validateVerticalSliceDagFixtures()
  validateRouteEqualityFixtures()
  validateNoShellMkdirInTools()
  validatePlatformAgnosticTools()
}

function runToolsValidationTier() {
  validateMirroredChangedPaths()
  validateNoShellMkdirInTools()
  validatePlatformAgnosticTools()
  validatePolicyTool("project/.opencode/tools/cf_policy.ts")
  validateRuntimePushTool("project/.opencode/tools/cf_runtime_push.ts")
  validateRuntimePushTool("global/.config/opencode/tools/cf_runtime_push.ts")
  validateOrchestratorTool("project/.opencode/tools/cf_orchestrator.ts")
  validateRunMatrixOrchestratorWiring("project/.opencode/tools/cf_run_matrix.ts")
  validateMessageTool("project/.opencode/tools/cf_message.ts")
  validateMessageTool("global/.config/opencode/tools/cf_message.ts")
  for (const toolPath of [".opencode/tools/cf_kubernetes.ts", "project/.opencode/tools/cf_kubernetes.ts", "global/.config/opencode/tools/cf_kubernetes.ts"]) {
    validateKubernetesToolSafety(toolPath)
  }
}

function runRuntimeValidationTier() {
  validateNoRuntimeHardcodedDefaults("project/.opencode/tools/cf_runtime.ts")
  validateNoRuntimeHardcodedDefaults("global/.config/opencode/tools/cf_runtime.ts")
  validateRuntimePushTool("project/.opencode/tools/cf_runtime_push.ts")
  validateRuntimePushTool("global/.config/opencode/tools/cf_runtime_push.ts")
  validateRunScopedWorkerRuntimeGuidance()
  validateSchedulerRuntime()
  validateBackendEnforcement()
  validateRuntimeContractExpectations()
  validateRuntimeScalingScaffolds()
  validateRuntimeAuditGaps()
  validateReauditHarnessGuidance()
}

function runAgentsValidationTier() {
  validateAgentMetadataCompleteness()
  validateOperationalAndBoundaryRules()
  validateSandboxAutonomyNoSecretHardStop()
  validateSelectedFolderPathRules()
  validateParentOwnedRetryRules()
  validateParallelFirstRules()
  validateNativeSubagentRules()
  validateNoUserClarificationPrompts()
  validateSameRoleShardingPrompts()
  validateToolAvailabilityPrompts()
  validateReauditHarnessGuidance()
  for (const agent of ["visioner", "developer", "primary-planner", "principal-product-owner", "principal-planner", "principal-engineer", "pir-initiator", "product-owner", "staff-engineer"]) {
    validateAgent(`project/.opencode/agents/${agent}.md`)
    validateAgent(`global/.config/opencode/agents/${agent}.md`)
  }
}

if (validationTier === "schemas") {
  runSchemaValidationTier()
  console.log(`opencode harness validation ok (${validationTier})`)
  process.exit(0)
}

if (validationTier === "fast") {
  runFastValidationTier()
  console.log(`opencode harness validation ok (${validationTier})`)
  process.exit(0)
}

if (validationTier === "tools") {
  runToolsValidationTier()
  console.log(`opencode harness validation ok (${validationTier})`)
  process.exit(0)
}

if (validationTier === "runtime") {
  runRuntimeValidationTier()
  console.log(`opencode harness validation ok (${validationTier})`)
  process.exit(0)
}

if (validationTier === "agents") {
  runAgentsValidationTier()
  console.log(`opencode harness validation ok (${validationTier})`)
  process.exit(0)
}

for (const config of [".opencode/opencode.jsonc", "project/opencode.jsonc", "global/.config/opencode/opencode.jsonc"]) {
  validateConfig(config)
}

for (const required of [
  "project/.opencode/tools/cf_run_matrix.ts",
  "global/.config/opencode/tools/cf_run_matrix.ts",
  "project/.opencode/rules/role-owned-folders-and-sessions.md",
  "global/.config/opencode/rules/role-owned-folders-and-sessions.md",
  "project/.opencode/rules/platform-agnostic-tools.md",
  "global/.config/opencode/rules/platform-agnostic-tools.md",
  "project/.opencode/agents/interactive-agent.md",
  "project/.opencode/agents/primary-planner.md",
  "global/.config/opencode/agents/primary-planner.md",
  "project/.opencode/agents/principal-product-owner.md",
  "global/.config/opencode/agents/principal-product-owner.md",
  "project/.opencode/agents/staff-engineer.md",
  "global/.config/opencode/agents/staff-engineer.md",
  "global/.config/opencode/agents/interactive-agent.md",
  "project/.opencode/rules/edge-case-ready-harness.md",
  "project/.agent-runtime/current/dashboard/task-matrix.json",
  "project/.agent-runtime/current/dashboard/status.md",
  "project/.agent-runtime/current/runtime-config.json",
  "project/.agent-runtime/current/interventions/README.md",
  "tools/generate_dashboard_status.js",
  "docs/codefactory-command-catalog.md",
  "project/opencode.jsonc",
  "global/.config/opencode/opencode.jsonc",
  "project/.agent-runtime/current/outbox/README.md",
  "project/.opencode/tools/cf_policy.ts",
  "project/.opencode/tools/cf_runtime_push.ts",
  "global/.config/opencode/tools/cf_runtime_push.ts",
  "global/.config/opencode/scheduler/runtime_daemons.py",
  "global/.config/opencode/scheduler/runtime_paths.py",
  "global/.config/opencode/scheduler/scheduler_python.py",
  "global/.config/opencode/scheduler/worker_supervisor_python.py",
  "global/.config/opencode/scheduler/runtime_watchdog_python.py",
  "global/.config/opencode/scheduler/docker-compose.postgres.yml",
  "global/.config/opencode/config/runtime-config.json",
  "project/.opencode/tools/cf_orchestrator.ts",
  "project/.opencode/rules/chain-of-command.md",
  "project/.opencode/config/chain-of-command.json",
  "global/.config/opencode/config/chain-of-command.json",
  "project/.opencode/schemas/shard-task.schema.json",
  "project/.opencode/schemas/shard-receipt.schema.json",
  "project/.opencode/schemas/shard-rollup.schema.json",
  "project/.agent-runtime/current/tests/edge-case-test-matrix.json",
  "codefactory-platform/backend/app.py",
  "codefactory-platform/backend/schema.sql",
  "codefactory-platform/backend/runtime_bootstrap.py",
  "codefactory-platform/backend/runtime_daemons.py",
  "codefactory-platform/backend/runtime_paths.py",
  "codefactory-platform/backend/scheduler_python.py",
  "codefactory-platform/backend/worker_supervisor_python.py",
  "codefactory-platform/backend/runtime_watchdog_python.py",
  "codefactory-platform/docker-compose.postgres.yml",
  "codefactory-platform/backend/README.md",
  "docs/scheduler-runtime.md",
  "tools/smoke_runtime_delete_restore.js",
  "tools/smoke_scheduler_runtime.js",
  "tools/smoke_runtime_contract_static.js",
  "tools/smoke_worker_supervisor_heartbeat.js",
  "tools/supervisor_child_smoke.js",
]) {
  assert(exists(required), `${required}: required harness file missing`)
}

validateNoRuntimeHardcodedDefaults("project/.opencode/tools/cf_runtime.ts")
validateNoRuntimeHardcodedDefaults("global/.config/opencode/tools/cf_runtime.ts")
validateRuntimePushTool("project/.opencode/tools/cf_runtime_push.ts")
validateRuntimePushTool("global/.config/opencode/tools/cf_runtime_push.ts")
validateHarnessMirrors()
validateRunScopedWorkerRuntimeGuidance()
validateReauditHarnessGuidance()
validateSchedulerRuntime()
validateNoShellMkdirInTools()
validatePlatformAgnosticTools()
validatePolicyTool("project/.opencode/tools/cf_policy.ts")
validatePilotStopGate("codefactory-platform/backend/app.py")
validateParallelPiiDashboard("codefactory-platform/backend/app.py")
validateParallelPiiDashboard("codefactory-platform/backend/dashboard_ui.py", ["pii_lanes", "cohort_id", "active_pii_id"])
validateParentReturnResume("codefactory-platform/backend/worker_supervisor_python.py")
validateParentReturnSmoke("tools/smoke_parent_return_parallel_static.js")
validateRedisKubernetesPreflight("tools/preflight_kubernetes_singleton.js")
for (const toolPath of [".opencode/tools/cf_kubernetes.ts", "project/.opencode/tools/cf_kubernetes.ts", "global/.config/opencode/tools/cf_kubernetes.ts"]) {
  validateKubernetesToolSafety(toolPath)
}
validateOrchestratorTool("project/.opencode/tools/cf_orchestrator.ts")
validateRunMatrixOrchestratorWiring("project/.opencode/tools/cf_run_matrix.ts")
validateMessageTool("project/.opencode/tools/cf_message.ts")
validateMessageTool("global/.config/opencode/tools/cf_message.ts")
validateBackendEnforcement()
validateRuntimeContractExpectations()
validateRuntimeAuditGaps()
validateContextManifest()
validateChainOfCommand()
validateEdgeCaseContract("project/.opencode/rules/edge-case-ready-harness.md")
validateDashboardMirror("project/.agent-runtime/current/dashboard/task-matrix.json")
validateDashboardStatus("project/.agent-runtime/current/dashboard/status.md")
validateSchemaCatalog()
validateVerticalSliceDagFixtures()
validateRuntimeScalingScaffolds()
validateRouteEqualityFixtures()
validateHostGlobalReplication()
validateEdgeCaseMatrix("project/.agent-runtime/current/tests/edge-case-test-matrix.json")
validateAgentMetadataCompleteness()
validateOperationalAndBoundaryRules()
validateSandboxAutonomyNoSecretHardStop()
validateSelectedFolderPathRules()
validateParentOwnedRetryRules()
validateParallelFirstRules()
validateNativeSubagentRules()
validateCodegraph()
validateBuildFailureHandling()
validateNoUserClarificationPrompts()
validateSameRoleShardingPrompts()
validateToolAvailabilityPrompts()

for (const agent of ["visioner", "developer", "primary-planner", "principal-product-owner", "principal-planner", "principal-engineer", "pir-initiator", "product-owner", "staff-engineer"]) {
  validateAgent(`project/.opencode/agents/${agent}.md`)
  validateAgent(`global/.config/opencode/agents/${agent}.md`)
}

for (const agentPath of ["project/.opencode/agents/visioner.md", "global/.config/opencode/agents/visioner.md"]) {
  const text = readText(agentPath)
  assert(text.includes('read:\n    "*": deny'), `${agentPath}: visioner must default-deny reads`)
  assert(text.includes("task: deny"), `${agentPath}: visioner must not be able to use OpenCode task transport`)
  assert(text.includes("Delegate only to `primary-planner`"), `${agentPath}: visioner must delegate only to primary-planner`)
  assert(text.includes("one valid handoff to `primary-planner`") || text.includes("mission-completed runtime record"), `${agentPath}: visioner must perform bounded intake/final-visibility action`)
  assert(text.includes("One-shot intake") || text.includes("one-shot intake") || text.includes("one valid handoff to `primary-planner`"), `${agentPath}: visioner must remain one-shot intake, not recurring coordinator`)
  assert(text.includes("Do not enhance requirements"), `${agentPath}: visioner must not enhance requirements`)
  assert(text.includes("Never launch or invoke developer"), `${agentPath}: visioner must not invoke developers or downstream roles`)
  assert(text.includes("Do not inspect task packets"), `${agentPath}: visioner must not inspect task packets or phases`)
  assert(text.includes("Do not read application files"), `${agentPath}: visioner must not read application files`)
  assert(text.includes("Do not restate implementation steps"), `${agentPath}: visioner must not expand intake into plan prose`)
  assert(text.includes("Only after bounded retries fail may Visioner record a blocker"), `${agentPath}: visioner must retry transient enqueue failures before blocking`)
  assert(text.includes("Maximum intake depth"), `${agentPath}: visioner must define shallow intake depth`)
  assert(text.includes("action: record_handoff"), `${agentPath}: visioner must use record_handoff action for delegation`)
  assert(text.includes("from_status: running"), `${agentPath}: visioner handoff must start from running status`)
  assert(text.includes("to_status: handoff"), `${agentPath}: visioner handoff must transition to handoff status`)
  assert(text.includes("Do not use `assign_child_task`"), `${agentPath}: visioner must not use assign_child_task for handoff`)
  assert(text.includes("cf_runtime_enqueue_task"), `${agentPath}: visioner must use scheduler enqueue`)
  assert(!text.includes("then call `cf_run_matrix_record_handoff_and_start`"), `${agentPath}: visioner must not use legacy handoff-and-start`)
  assert(text.includes("handoff: run_id=<id> task_id=<id> status=ready source=postgres"), `${agentPath}: visioner must cite DB run/task status, not invented file paths`)
  assert(text.includes("explicit LLM-chosen `run_id`, `visioner_task_id`"), `${agentPath}: visioner must include LLM-chosen run_id and visioner_task_id in enqueue`)
  assert(text.includes("runtime tool will use the current OpenCode session folder"), `${agentPath}: visioner must rely on current session folder by default`)
  assert(text.includes("Do not invent `.agent-runtime/current/handoffs/*.json` paths"), `${agentPath}: visioner must not invent handoff mirror paths`)
  assert(text.includes("No long reasoning prose"), `${agentPath}: visioner must force terse output`)
}

for (const agentPath of ["project/.opencode/agents/primary-planner.md", "global/.config/opencode/agents/primary-planner.md"]) {
  const text = readText(agentPath)
  assert(text.includes("Route card: `primary-planner` may hand off only to `principal-product-owner`"), `${agentPath}: primary-planner route card must name principal-product-owner`)
  assert(text.includes("never directly to `principal-engineer`"), `${agentPath}: primary-planner route card must forbid principal-engineer shortcut`)
  assert(text.includes("If the user or Visioner asks for a release-agent task"), `${agentPath}: primary-planner must route release-agent requests through PPO`)
  assert(text.includes("detects existing PII state"), `${agentPath}: primary-planner must detect existing PIIs`)
  assert(text.includes("compact index of requirement sources"), `${agentPath}: primary-planner must index large intake`)
  assert(text.includes("do not load everything into chat"), `${agentPath}: primary-planner must protect context budget`)
  assert(text.includes("continue to `principal-product-owner`"), `${agentPath}: primary-planner must continue forward instead of returning to Visioner`)
  assert(text.includes("Do not ask a clarifying question"), `${agentPath}: primary-planner must not ask user clarifying questions`)
  assert(text.includes("durable assumption/routing artifact"), `${agentPath}: primary-planner must write assumption/routing artifact`)
  assert(text.includes("SSE disconnect"), `${agentPath}: primary-planner must recover timeout/SSE artifacts`)
  assert(text.includes("last valid artifact owner"), `${agentPath}: primary-planner must resume from latest artifact owner`)
  assert(text.includes("cf_run_matrix_rollup_shards"), `${agentPath}: primary-planner must roll up shards before handoff`)
  assert(text.includes("dispatcher/merge owner"), `${agentPath}: primary-planner must dispatch secondary planner shards for huge scope`)
  assert(text.includes("secondary `primary-planner` shards"), `${agentPath}: primary-planner must create same-role secondary planner shards`)
  assert(text.includes("must not personally read every task packet or phase"), `${agentPath}: primary-planner must not consume the whole project context`)
  assert(text.includes("Do not stop after analysis"), `${agentPath}: primary-planner must not analysis-exit`)
  assert(text.includes("No long reasoning prose"), `${agentPath}: primary-planner must force terse output`)
  assert(!text.includes("Question for user"), `${agentPath}: must not contain user-question pattern`)
  assert(!text.includes("Please clarify"), `${agentPath}: must not contain clarification prompt pattern`)
}

for (const agentPath of ["project/.opencode/agents/principal-product-owner.md", "global/.config/opencode/agents/principal-product-owner.md"]) {
  const text = readText(agentPath)
  assert(text.includes("Route card: `principal-product-owner` may hand off only to `principal-planner`"), `${agentPath}: PPO route card must name principal-planner`)
  assert(text.includes("Do not hand back to Visioner"), `${agentPath}: principal-product-owner must not route clarification back to Visioner`)
  assert(text.includes("do not ask the user for normal ambiguity"), `${agentPath}: principal-product-owner must not ask user for normal ambiguity`)
  assert(text.includes("selected_run_runtime_root/assumptions/"), `${agentPath}: principal-product-owner must record assumptions`) 
  assert(text.includes("SSE disconnect"), `${agentPath}: principal-product-owner must recover timeout/SSE artifacts`)
  assert(text.includes("cf_run_matrix_rollup_shards"), `${agentPath}: principal-product-owner must roll up shards before handoff`)
  assert(text.includes("Do not stop after producing analysis"), `${agentPath}: principal-product-owner must not analysis-exit`)
  assert(!text.includes("blocking user clarification"), `${agentPath}: must not contain blocking user clarification route`)
}

for (const agentPath of ["project/.opencode/agents/principal-planner.md", "global/.config/opencode/agents/principal-planner.md"]) {
  const text = readText(agentPath)
  assert(text.includes("Route card: `principal-planner` may hand off only to `principal-engineer`"), `${agentPath}: principal-planner route card must name principal-engineer`)
  assert(text.includes("Detect existing PIIs before creating new ones"), `${agentPath}: principal-planner must detect existing PIIs`)
  assert(text.includes("Oversized PIIs must be split"), `${agentPath}: principal-planner must split oversized PIIs`)
  assert(text.includes("parallelizable"), `${agentPath}: principal-planner must mark parallel DAG candidates`)
  assert(text.includes("SSE disconnect"), `${agentPath}: principal-planner must recover timeout/SSE artifacts`)
  assert(text.includes("last valid artifact owner"), `${agentPath}: principal-planner must resume from latest artifact owner`)
  assert(text.includes("cf_run_matrix_rollup_shards"), `${agentPath}: principal-planner must roll up shards before handoff`)
  assert(text.includes("only successful exit is a recorded handoff to `principal-engineer`"), `${agentPath}: principal-planner must hand off to principal-engineer`)
}

for (const agentPath of ["project/.opencode/agents/principal-engineer.md", "global/.config/opencode/agents/principal-engineer.md"]) {
  const text = readText(agentPath)
  assert(text.includes("SSE disconnect"), `${agentPath}: principal-engineer must recover timeout/SSE artifacts`)
  assert(text.includes("cf_run_matrix_rollup_shards"), `${agentPath}: principal-engineer must roll up shards before handoff`)
  assert(text.includes("Do not stop after technical analysis"), `${agentPath}: principal-engineer must not analysis-exit`)
  assert(text.includes("recorded handoff to `pir-initiator`"), `${agentPath}: principal-engineer must hand off toward PIR initiation`)
}

for (const agentPath of ["project/.opencode/agents/architect.md", "global/.config/opencode/agents/architect.md"]) {
  const text = readText(agentPath)
  assert(text.includes("disable: true"), `${agentPath}: architect must be disabled in strict chain`)
}

const runtimeRule = readText("project/.opencode/rules/role-owned-folders-and-sessions.md")
assert(runtimeRule.includes("Visioner Mission Loop Rule") || runtimeRule.includes("Visioner One-Shot Rule"), "runtime rule missing visioner mission loop section")
assert(runtimeRule.includes("Dashboard Contract"), "runtime rule missing dashboard contract section")
assert(runtimeRule.includes("immediate parent agent"), "runtime rule missing immediate parent retry ownership")

for (const rulePath of ["project/.opencode/rules/multi-llm-support.md", "global/.config/opencode/rules/multi-llm-support.md"]) {
  const rule = readText(rulePath)
  assert(rule.includes("Default interactive/native OpenCode Pilot sessions, planner roles, retries, final acceptance, and post-implementation verification use `openai/gpt-5.5`"), `${rulePath}: missing GPT-5.5 planner/native/retry/final ownership rule`)
  assert(rule.includes("`retry`: `openai/gpt-5.5`"), `${rulePath}: missing GPT-5.5 retry alias rule`)
  assert(rule.includes("CodeFactory planner roles, retries, final acceptance, and post-implementation verification stay on `openai/gpt-5.5`"), `${rulePath}: missing resolved planner/native GPT-5.5 intelligence boundary`)
  assert(rule.includes("review/test/security/database/integration/release/runtime evidence roles use `local-llm/Qwen/Qwen3.6-27B-FP8`"), `${rulePath}: missing first-attempt CodeFactory review local routing boundary`)
  assert(rule.includes("Qwen/Qwen3.6-27B-FP8"), `${rulePath}: missing local implementation model rule`)
  assert(rule.includes("post-implementation verification"), `${rulePath}: missing GPT-5.5 verification return rule`)
}

for (const agentPath of ["project/.opencode/agents/code-reviewer.md", "global/.config/opencode/agents/code-reviewer.md", "project/.opencode/agents/database-reviewer.md", "global/.config/opencode/agents/database-reviewer.md"]) {
  const text = readText(agentPath)
  assert(/^model: local-llm\/Qwen\/Qwen3\.6-27B-FP8$/m.test(text), `${agentPath}: CodeFactory review-role first-attempt model must use local-llm/Qwen/Qwen3.6-27B-FP8`)
}

console.log(`opencode harness validation ok (${validationTier})`)
